/**
 * Automated auction engine (Phases 1–4).
 *
 *  listBatch()        — Phase 1/2: find collections matching the "ebay live" title,
 *                       pick top-performing SKUs that aren't currently live, and
 *                       publish a batch of auctions at the adaptive per-cover-type floor.
 *  ingestSales()      — Phase 2/3: pull sold orders from eBay, match each to the
 *                       LISTING it belongs to, and reap closed auctions into history.
 *  reviewAndAdapt()   — Phase 3/4: judge each cover type on recent auctions run AT
 *                       its current floor, move the floor one step within hard
 *                       bounds, undo a move that earned less, and (optionally)
 *                       run an LLM review.
 *  report()           — performance snapshot + current floors + recommendations.
 *
 * Runs entirely on the server; no Claude chat required.
 */

import type { Config } from "./config.js";
import type { ShopifyClient } from "./shopify-client.js";
import type { EbayClient } from "./ebay-client.js";
import { AuctionStore, type ActiveAuction, type ClosedAuction } from "./auction-store.js";
import { buildPopularity, type Popularity } from "./popularity.js";
import { log } from "./logger.js";

const DAY_MS = 24 * 60 * 60 * 1000;
/** After the engine undoes a floor change, it leaves that floor alone this long. */
const HOLD_AFTER_UNDO_DAYS = 28;
/** A floor change is undone when it earns this fraction (or less) of what the old price earned per listing. */
const TRIAL_KEEP_RATIO = 0.95;
const round2 = (n: number): number => Math.round(n * 100) / 100;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Cover-type code from a SKU, e.g. "DS1-15RM-ebaylive" -> "RM"; base "DS1-15" -> "REG". */
export function coverTypeOf(sku: string): string {
  const s = sku.replace(/-ebaylive$/i, "");
  const m = s.match(/^[A-Za-z]+\d*-\d+([A-Za-z]+)?$/);
  const suffix = (m?.[1] ?? "").toUpperCase();
  return suffix || "REG";
}
/** Cover type for jeweled covers. They carry an ordinary SKU suffix ("P1-17M", "G1-19"), so the SKU can't identify them. */
export const JEWELED = "JWL";
/** True when a store product/variant title marks the cover as jeweled ("Jeweled", "Jewelled"). */
export function isJeweledTitle(...titles: Array<string | null | undefined>): boolean {
  return titles.some((t) => /\bjewel+ed\b/i.test(t ?? ""));
}
/** "LTD to 25" / "Limited to 25" in a store title -> " LTD to 25" for the listing title, else "". */
export function limitedNote(title: string): string {
  const m = title.match(/\b(?:ltd|limited)\.?\s+to\s+(\d{1,4})\b/i);
  return m ? ` LTD to ${m[1]}` : "";
}
const COVER_LABEL: Record<string, string> = {
  RM: "Raised Metal", GITD: "Glow in the Dark", M: "Metal", F: "Foil", REG: "Regular",
  // Physical art prints — spelled out in full (buyers don't know "MP"/"FP"/"MTC").
  MP: "Metal Art Print", FP: "Foil Art Print", MTC: "Metal Trading Card", P: "Art Print",
  // Jeweled covers are identified by the product title, not the SKU suffix.
  [JEWELED]: "Jeweled Metal",
};
export const coverLabel = (t: string): string => COVER_LABEL[t] ?? t;
/** Cover types that are physical art prints (not comic books) — listed in the Art Prints category. */
const PRINT_COVERS = new Set(["MP", "FP", "MTC", "P"]);
export const isPrintCover = (t: string): boolean => PRINT_COVERS.has(t);
/** Title label; a suffix-less print (coverType "REG") reads as "Art Print", not "Regular". */
const coverDisplayLabel = (t: string, isPrint: boolean): string => (isPrint && t === "REG" ? "Art Print" : coverLabel(t));
/** eBay "Material" aspect for a print cover type. */
const printMaterial = (t: string): string => (t === "MP" || t === "MTC" ? "Metal" : t === "FP" ? "Foil" : "Paper");

/**
 * Cover stem for popularity grouping: strip the -ebaylive suffix and any trailing
 * cover-type letters so a cover's variants + its store twin share one key, e.g.
 * "G1-07M-ebaylive" / "G1-07F" / "G1-07" all → "G1-07". Letter-only SKUs pass through.
 */
export function coverStem(sku: string): string {
  const s = sku.replace(/-ebaylive$/i, "");
  const m = s.match(/^(.*\d)[A-Za-z]*$/);
  return (m?.[1] ?? s).toUpperCase();
}

/** Words kept lowercase inside a series name ("Surrender the Booty"). */
const SMALL_WORDS = new Set(["the", "of", "and", "a", "an", "in", "to", "for"]);

/** "star-whores-1" → "Star Whores #1" (dashes are the real word boundaries). "" if no words. */
export function seriesFromSlug(src: string): string {
  const words: string[] = [];
  let num = "";
  for (const p of src.split("-").filter(Boolean)) {
    if (/^\d+$/.test(p)) num = p;
    else words.push(words.length && SMALL_WORDS.has(p.toLowerCase()) ? p.toLowerCase() : p.charAt(0).toUpperCase() + p.slice(1));
  }
  const name = words.join(" ").trim();
  return name ? (num ? `${name} #${num}` : name) : "";
}

/** A store series tag: "<slug>-<n>-books" (also -digitals / -merch / -prints on sibling products). */
const SERIES_TAG = /^(.+)-(\d+)-(?:books?|prints?|digitals?|merch)$/i;

/**
 * Series name from what a product itself carries: a "Dead-sexy-1-books" tag
 * → "Dead Sexy #1", else a specific collection slug ("book-deadsexy-1-ebaylive"
 * → "Deadsexy #1"). Returns "" when neither exists (e.g. the master "EBAYLIVE"
 * collection) — the engine then resolves it from the SKU prefix.
 */
export function deriveSeries(tags: string[], collectionTitle: string): string {
  const bookTag = (tags ?? []).find((t) => /-\d+-books$/i.test(t));
  if (bookTag) return seriesFromSlug(bookTag.replace(/-books$/i, ""));
  const m = collectionTitle.match(/^(?:books?|prints?)-(.+)-ebaylive$/i);
  return m ? seriesFromSlug(m[1] ?? "") : "";
}

/** Print size from the store product title ("DS2-04P Art 11x17 Metal Art Print" → "11x17"), or "". */
export function printSize(productTitle: string): string {
  const m = productTitle.match(/\b(\d{1,2})\s?x\s?(\d{1,2})\b/i);
  return m ? `${m[1]}x${m[2]}` : "";
}

const cleanImage = (url: string): string => { const q = url.indexOf("?"); return q === -1 ? url : url.slice(0, q); };
const stripSuffix = (sku: string): string => sku.replace(/-ebaylive$/i, "");

const COLLECTIONS_Q = /* GraphQL */ `
  query AuctionCollections($first: Int!, $after: String) {
    collections(first: $first, after: $after, query: "collection_type:smart OR collection_type:custom") {
      pageInfo { hasNextPage endCursor }
      nodes { id title }
    }
  }`;
const SERIES_TAG_Q = /* GraphQL */ `
  query AuctionSeriesTag($q: String!) {
    productVariants(first: 15, query: $q) { nodes { sku product { tags } } }
  }`;
const PRODUCTS_Q = /* GraphQL */ `
  query AuctionProducts($id: ID!, $first: Int!, $after: String) {
    collection(id: $id) {
      products(first: $first, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { title vendor tags featuredImage { url } variants(first: 1) { nodes { sku title price } } }
      }
    }
  }`;

interface Candidate { sku: string; title: string; series: string; vendor: string; artist: string; imageUrl: string; coverType: string; isPrint: boolean; }

/** Shape of an eBay offer as returned by GET /sell/inventory/v1/offer?sku=. */
interface RawOffer {
  offerId?: string;
  format?: string;
  pricingSummary?: { auctionStartPrice?: { value?: string } };
  listing?: { listingId?: string; listingStatus?: string };
}

/** One sold line item from an eBay order, tied to the listing it was bought from. */
interface SoldLine { itemId: string; sku: string; price: number; atMs: number; }

interface Perf { listed: number; sold: number; sellThrough: number; avgSold: number; score: number; }

function summarize(rows: Iterable<ClosedAuction>): Perf {
  let listed = 0, sold = 0, sum = 0;
  for (const h of rows) {
    listed++;
    if (h.sold && h.soldPrice != null) { sold++; sum += h.soldPrice; }
  }
  const sellThrough = listed ? sold / listed : 0;
  const avgSold = sold ? sum / sold : 0;
  return { listed, sold, sellThrough, avgSold, score: sellThrough * avgSold };
}

export class AuctionEngine {
  constructor(
    private readonly config: Config,
    private readonly shopify: ShopifyClient,
    private readonly ebay: EbayClient,
    readonly store: AuctionStore,
  ) {
    store.seedFloors(config.auction.initialFloors);
  }

  /** Cached blended popularity (cover stem -> 0..1), refreshed on the review cycle. */
  private popularity: Popularity | null = null;

  private nowMs(): number { return Date.now(); }

  /** Rebuild the blended store-sales + auction-results popularity model. */
  async refreshPopularity(): Promise<void> {
    try {
      this.popularity = await buildPopularity(this.shopify, this.store, coverStem);
    } catch (err) {
      log.warn("auction_popularity_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  /**
   * Per-cover-type performance over auctions closed in the trailing window
   * (config.perfWindowDays). All-time totals hide what a price change did.
   */
  performance(windowDays = this.config.auction.perfWindowDays): Record<string, Perf> {
    const since = this.nowMs() - windowDays * DAY_MS;
    const byType: Record<string, ClosedAuction[]> = {};
    for (const h of this.store.get().history) {
      if (h.closedAtMs < since) continue;
      (byType[h.coverType] ??= []).push(h);
    }
    const out: Record<string, Perf> = {};
    for (const [t, rows] of Object.entries(byType)) out[t] = summarize(rows);
    return out;
  }

  /**
   * Results for one cover type at ONE price: recent closed auctions whose start
   * price was within 4% of `floor`. This is what a floor decision is judged on,
   * so results from an older price never count for or against the current one.
   * The band must stay narrower than one floor step (10%), or the price just
   * left would still count as "this price".
   */
  private cohortAt(coverType: string, floor: number, now: number): Perf {
    const since = now - this.config.auction.perfWindowDays * DAY_MS;
    const tol = Math.max(0.25, floor * 0.04);
    const rows = this.store.get().history.filter((h) =>
      h.coverType === coverType && h.closedAtMs >= since && Math.abs(h.startPrice - floor) <= tol);
    return summarize(rows);
  }

  private async matchingCollections(): Promise<Array<{ id: string; title: string }>> {
    const match = this.config.auction.collectionMatch;
    const out: Array<{ id: string; title: string }> = [];
    // Paginate ALL collections — the store has 300+, and the *-ebaylive ones have
    // the highest ids, so a single first:250 page silently drops most of them.
    let after: string | null = null;
    for (let page = 0; page < 40; page++) {
      const res: { data: { collections: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ id: string; title: string }> } } } =
        await this.shopify.request(COLLECTIONS_Q, { first: 250, after });
      const c = res.data.collections;
      for (const n of c.nodes) if (n.title.toLowerCase().includes(match)) out.push(n);
      if (!c.pageInfo.hasNextPage) break;
      after = c.pageInfo.endCursor;
    }
    return out;
  }

  /** SKU prefix ("SW1") → series name, resolved once per process from the base store products' tags. */
  private readonly seriesByPrefix = new Map<string, string>();

  /**
   * The -ebaylive products carry no series tag, but their store twins do
   * ("SW1-17" → tag "star-whores-1-books"). Look one up by SKU prefix.
   */
  private async seriesForPrefix(prefix: string): Promise<string> {
    if (!/^[A-Za-z]+\d+$/.test(prefix)) return "";
    const hit = this.seriesByPrefix.get(prefix);
    if (hit !== undefined) return hit;
    const num = prefix.match(/(\d+)$/)?.[1] ?? "";
    let series = "";
    try {
      const res: { data: { productVariants: { nodes: Array<{ sku: string | null; product: { tags: string[] } }> } } } =
        await this.shopify.request(SERIES_TAG_Q, { q: `sku:${prefix}-* AND tag_not:ebaylive` });
      outer: for (const v of res.data.productVariants.nodes) {
        for (const t of v.product.tags ?? []) {
          const m = t.match(SERIES_TAG);
          if (m && m[2] === num) { series = seriesFromSlug(`${m[1]}-${m[2]}`); break outer; }
        }
      }
    } catch (err) {
      // Transient failure: don't cache, so the next cycle retries.
      log.warn("auction_series_lookup_failed", { prefix, error: err instanceof Error ? err.message : String(err) });
      return "";
    }
    this.seriesByPrefix.set(prefix, series);
    return series;
  }

  /** Series name safe to print in a title/aspect: "" if unknown or it trips a blocked word. */
  private titleSeries(c: Candidate): string {
    const flat = c.series.toLowerCase();
    return this.config.auction.titleBlockedWords.some((w) => flat.includes(w)) ? "" : c.series;
  }

  private async gatherCandidates(): Promise<Candidate[]> {
    // Specific "book-*/prints-*" collections first, so a SKU that is also in the
    // master collection gets its print flag + slug from the specific one.
    const specific = (t: string): boolean => /^(books?|prints?)-/i.test(t);
    const cols = (await this.matchingCollections()).sort((a, b) => Number(specific(b.title)) - Number(specific(a.title)));
    const out: Candidate[] = [];
    const seen = new Set<string>();
    /** sku → true when the series came from the product's own tag (most trustworthy). */
    const ownTagged = new Set<string>();
    for (const col of cols) {
      // A "prints-*" collection (or a print cover type) lists in the Art Prints category.
      const colIsPrint = /print/i.test(col.title);
      let after: string | null = null;
      // Cap paging per collection to keep a cycle bounded (80 × 100 = 8000, enough
      // for the ~4,716-item master collection; dedup across collections is cheap).
      for (let page = 0; page < 80; page++) {
        const r: { data: { collection: { products: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: Array<{ title: string; vendor: string | null; tags: string[]; featuredImage: { url: string } | null; variants: { nodes: Array<{ sku: string | null; title?: string | null; price: string | null }> } }> } } | null } } =
          await this.shopify.request(PRODUCTS_Q, { id: col.id, first: 100, after });
        const pc = r.data.collection;
        if (!pc) break;
        for (const p of pc.products.nodes) {
          const v = p.variants.nodes[0];
          const sku = v?.sku ?? "";
          const img = p.featuredImage?.url ?? "";
          if (!sku || !img || seen.has(sku)) continue;
          seen.add(sku);
          const artist = (p.tags ?? []).find((t) => /\s/.test(t) && !/-books$/i.test(t) && t.toLowerCase() !== "ebaylive") ?? "";
          // A jeweled cover is its own type with its own (much higher) floor.
          const ct = isJeweledTitle(p.title, v?.title) ? JEWELED : coverTypeOf(sku);
          if ((p.tags ?? []).some((t) => /-\d+-books$/i.test(t))) ownTagged.add(sku);
          out.push({ sku, title: p.title, series: deriveSeries(p.tags ?? [], col.title), vendor: p.vendor ?? "Divinity Comics", artist, imageUrl: cleanImage(img), coverType: ct, isPrint: colIsPrint || isPrintCover(ct) });
        }
        if (!pc.products.pageInfo.hasNextPage) break;
        after = pc.products.pageInfo.endCursor;
      }
    }
    // Resolve the real series name by SKU prefix; the collection slug (run-together
    // words, e.g. "Deadsexy") is only the fallback.
    for (const c of out) {
      if (ownTagged.has(c.sku)) continue;
      const looked = await this.seriesForPrefix(stripSuffix(c.sku).split("-")[0] ?? "");
      if (looked) c.series = looked;
    }
    return out;
  }

  private buildTitle(c: Candidate): string {
    const s = stripSuffix(c.sku);
    const label = coverDisplayLabel(c.coverType, c.isPrint);
    const series = this.titleSeries(c);
    let base: string;
    if (c.isPrint) {
      // "<series> 11x17 Metal Art Print - <vendor>"; no usable series → vendor-led generic title.
      const what = [printSize(c.title), label].filter(Boolean).join(" ");
      base = series ? `${series} ${what} - ${c.vendor}` : `${c.vendor} ${what} - Exclusive Cover Art`;
    } else {
      const ltd = c.coverType === JEWELED ? limitedNote(c.title) : "";
      base = series ? `${series} ${label} Variant${ltd} - ${c.vendor}` : `${c.vendor} ${label} Variant${ltd} Cover Comic Book`;
    }
    const withArtist = c.artist ? `${base} (${c.artist}) [${s}]` : `${base} [${s}]`;
    if (withArtist.length <= 80) return withArtist;
    const noArtist = `${base} [${s}]`;
    return noArtist.length <= 80 ? noArtist : noArtist.slice(0, 80).trim();
  }

  /**
   * Publish a single auction at the given start price. Returns {itemId, offerId}.
   * With `existingOfferId` (an unpublished/ended offer for this SKU) the item and
   * that offer are rebuilt from current data first — a stored offer still carries
   * the title, category and start price it was created with.
   */
  private async publishOne(c: Candidate, startPrice: number, existingOfferId?: string): Promise<{ itemId: string; offerId: string }> {
    const seriesLabel = this.titleSeries(c);
    const title = this.buildTitle(c);
    const d = this.config.ebayListing;
    let image = c.imageUrl;
    try { image = await this.ebay.uploadHostedPicture(c.imageUrl, c.sku); } catch { /* fall back to raw */ }

    // Prints are listed in the Art Prints category with art-print aspects/wording;
    // comics keep the Comic Book category and aspects.
    const aspects: Record<string, string[]> = c.isPrint
      ? { Publisher: [c.vendor], Type: [c.coverType === "MTC" ? "Trading Card" : "Print"], Theme: ["Comics"], Material: [printMaterial(c.coverType)] }
      : { "Series Title": [seriesLabel || c.vendor], Publisher: [c.vendor], Type: ["Comic Book"], Language: ["English"] };
    if (c.isPrint && seriesLabel) aspects["Series Title"] = [seriesLabel];
    const description = c.isPrint
      ? `${title}. Published by ${c.vendor}. Brand new, mint condition — shipped rigid & protected.`
      : `${title}. Published by ${c.vendor}. Brand new, unread, ungraded — shipped bagged & boarded.`;
    const categoryId = c.isPrint ? d.artPrintsCategoryId : d.categoryId;

    await this.ebay.request("PUT", `/sell/inventory/v1/inventory_item/${encodeURIComponent(c.sku)}`, {
      body: {
        product: { title, description, imageUrls: [image], aspects },
        condition: "NEW",
        availability: { shipToLocationAvailability: { quantity: 1 } },
        packageWeightAndSize: { weight: { value: 0.5, unit: "POUND" }, packageType: "PACKAGE_THICK_ENVELOPE", dimensions: { length: 10, width: 7, height: 1, unit: "INCH" } },
      },
    });
    const offerBody = {
      categoryId,
      merchantLocationKey: d.locationKey, listingDuration: `DAYS_${this.config.auction.durationDays}`,
      listingPolicies: { fulfillmentPolicyId: d.fulfillmentPolicyId, paymentPolicyId: d.paymentPolicyId, returnPolicyId: d.returnPolicyId },
      pricingSummary: { auctionStartPrice: { value: startPrice.toFixed(2), currency: "USD" } },
    };
    let offerId = existingOfferId;
    if (offerId) {
      // Full replace of the stored offer (category + start price), then publish it.
      await this.ebay.request("PUT", `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}`, { body: offerBody });
    } else {
      const offerRes = await this.ebay.request("POST", "/sell/inventory/v1/offer", {
        body: { sku: c.sku, marketplaceId: this.config.ebayMarketplaceId, format: "AUCTION", ...offerBody },
      });
      offerId = (offerRes.data as { offerId?: string }).offerId;
    }
    if (!offerId) throw new Error("no offerId");
    const pub = await this.ebay.request("POST", `/sell/inventory/v1/offer/${encodeURIComponent(offerId)}/publish`, {});
    return { itemId: (pub.data as { listingId?: string }).listingId ?? "", offerId };
  }

  /**
   * Turn an existing eBay offer (from GET /offer?sku=) into an ActiveAuction we
   * can track. Only live AUCTION offers are adopted. eBay's offer payload carries
   * no start/end timestamps, so the window is approximated as now + durationDays;
   * a sale still closes it immediately on the next ingest (the sale match is
   * time-independent), and an unsold one reaps when the approximate window ends.
   */
  private offerToActive(sku: string, offer: RawOffer, now: number, coverType = coverTypeOf(sku)): ActiveAuction | null {
    if (offer.format && offer.format !== "AUCTION") return null;
    const status = offer.listing?.listingStatus;
    if (status && status !== "ACTIVE") return null;
    const offerId = offer.offerId ?? "";
    if (!offerId) return null;
    const startPrice = Number(offer.pricingSummary?.auctionStartPrice?.value) || this.store.floor(coverType, this.config.auction.initialFloors[coverType] ?? 5);
    return { sku, itemId: offer.listing?.listingId ?? "", offerId, coverType, startPrice, listedAtMs: now, endsAtMs: now + this.config.auction.durationDays * DAY_MS };
  }

  /**
   * Start price for a cover type: its current floor, never under its hard
   * minimum. The clamp matters for jeweled covers, whose minimum is a fixed rule.
   */
  private startPriceFor(coverType: string): number {
    const a = this.config.auction;
    const floor = this.store.floor(coverType, a.initialFloors[coverType] ?? 5);
    return Math.max(floor, a.hardMinFloors[coverType] ?? 0);
  }

  /** Phase 1/2: list a batch, best performers first, skipping SKUs already live. */
  async listBatch(limit = this.config.auction.batchSize, dryRun = false): Promise<{ listed: Array<{ sku: string; itemId: string; startPrice: number }>; adopted: number; relisted: number; skippedActive: number; skippedExistingOffer: number; failed: Array<{ sku: string; error: string }>; candidates: number }> {
    const now = this.nowMs();
    const perf = this.performance();
    const all = await this.gatherCandidates();
    // Smart order: proven money-makers first (blended store + auction popularity),
    // with per-cover-type performance as the tie-breaker. Build it on the first
    // run so even the initial cycle is ordered, not just later ones.
    if (!this.popularity && !dryRun) await this.refreshPopularity();
    const pop = this.popularity?.byStem ?? {};
    const candidates = all
      .filter((c) => !this.store.isActive(c.sku, now))
      .sort((a, b) =>
        ((pop[coverStem(b.sku)] ?? 0) - (pop[coverStem(a.sku)] ?? 0)) ||
        ((perf[b.coverType]?.score ?? 0) - (perf[a.coverType]?.score ?? 0)));
    const skippedActive = all.length - candidates.length;

    const listed: Array<{ sku: string; itemId: string; startPrice: number }> = [];
    const failed: Array<{ sku: string; error: string }> = [];
    let adopted = 0;
    let relisted = 0;
    let skippedExistingOffer = 0;
    for (const c of candidates.slice(0, limit)) {
      const startPrice = this.startPriceFor(c.coverType);
      if (dryRun) { listed.push({ sku: c.sku, itemId: "(dry-run)", startPrice }); continue; }
      try {
        // Check eBay for an existing offer on this SKU.
        const existing = await this.ebay.request("GET", "/sell/inventory/v1/offer", { query: { sku: c.sku } }).catch(() => null);
        const off = (existing?.data as { offers?: RawOffer[] } | undefined)?.offers?.[0];
        if (off) {
          const isAuction = !off.format || off.format === "AUCTION";
          // Already a LIVE auction? Adopt it so we track it; don't republish.
          if (off.listing?.listingStatus === "ACTIVE") {
            skippedExistingOffer++;
            if (!this.store.get().active[c.sku]) {
              const a = this.offerToActive(c.sku, off, now, c.coverType);
              if (a) { this.store.addActive(a); adopted++; }
            }
            continue;
          }
          // Offer exists but isn't live (unpublished / ended) — refresh it and
          // publish. The item title/aspects, the offer's category and its start
          // price are all rebuilt at the CURRENT floor; republishing the stored
          // offer as-is would relist at whatever price/category it had before.
          if (isAuction && off.offerId) {
            const { itemId } = await this.publishOne(c, startPrice, off.offerId);
            this.store.addActive({ sku: c.sku, itemId: itemId || off.listing?.listingId || "", offerId: off.offerId, coverType: c.coverType, startPrice, listedAtMs: now, endsAtMs: now + this.config.auction.durationDays * DAY_MS });
            listed.push({ sku: c.sku, itemId, startPrice });
            relisted++;
            await sleep(150);
            continue;
          }
          // Non-auction offer — leave it.
          skippedExistingOffer++;
          continue;
        }
        const { itemId, offerId } = await this.publishOne(c, startPrice);
        this.store.addActive({ sku: c.sku, itemId, offerId, coverType: c.coverType, startPrice, listedAtMs: now, endsAtMs: now + this.config.auction.durationDays * DAY_MS });
        listed.push({ sku: c.sku, itemId, startPrice });
        await sleep(150);
      } catch (err) {
        failed.push({ sku: c.sku, error: err instanceof Error ? err.message : String(err) });
      }
    }
    this.store.setMeta({ lastListAtMs: now });
    log.info("auction_list_batch", { listed: listed.length, relisted, adopted, skippedExistingOffer, skippedActive, failed: failed.length, candidates: candidates.length });
    return { listed, adopted, relisted, skippedActive, skippedExistingOffer, failed, candidates: candidates.length };
  }

  /**
   * Backfill: scan every candidate in the ebaylive collections and adopt any that
   * already have a live eBay auction into the store, so performance + sales ingest
   * start working against listings created outside the engine (manual, bulk tool,
   * or a prior run whose state was lost to the /data permission bug). Bounded,
   * paced, and idempotent — SKUs already tracked are skipped without an API call.
   */
  async adoptExisting(maxScan = 2000): Promise<{ scanned: number; adopted: number; alreadyActive: number; noLiveOffer: number; failed: number }> {
    const now = this.nowMs();
    const candidates = await this.gatherCandidates();
    let scanned = 0, adopted = 0, alreadyActive = 0, noLiveOffer = 0, failed = 0;
    for (const c of candidates.slice(0, maxScan)) {
      scanned++;
      if (this.store.get().active[c.sku]) { alreadyActive++; continue; }
      try {
        const res = await this.ebay.request("GET", "/sell/inventory/v1/offer", { query: { sku: c.sku } }).catch(() => null);
        const offers = (res?.data as { offers?: RawOffer[] } | undefined)?.offers ?? [];
        const a = offers.length ? this.offerToActive(c.sku, offers[0]!, now, c.coverType) : null;
        if (a) { this.store.addActive(a); adopted++; } else noLiveOffer++;
        await sleep(80);
      } catch { failed++; }
    }
    log.info("auction_adopt_existing", { scanned, adopted, alreadyActive, noLiveOffer, failed });
    return { scanned, adopted, alreadyActive, noLiveOffer, failed };
  }

  /**
   * Sold line items from eBay orders created since `sinceMs`. With `strict`, any
   * failed page returns null (callers that DELETE on missing data must not act on
   * a partial list); otherwise a failure just ends the scan with what was read.
   */
  private async fetchSoldLines(sinceMs: number, maxPages: number, strict: boolean): Promise<SoldLine[] | null> {
    const since = new Date(sinceMs).toISOString();
    const out: SoldLine[] = [];
    let offset = 0;
    for (let page = 0; page < maxPages; page++) {
      let data: { orders?: Array<{ creationDate?: string; lineItems?: Array<{ sku?: string; legacyItemId?: string; lineItemCost?: { value?: string } }> }> } | undefined;
      try {
        const res = await this.ebay.request("GET", "/sell/fulfillment/v1/order", { query: { filter: `creationdate:[${since}..]`, limit: 200, offset } });
        data = res.data as typeof data;
      } catch (err) {
        log.warn("auction_orders_fetch_failed", { page, error: err instanceof Error ? err.message : String(err) });
        if (strict) return null;
        break;
      }
      const orders = data?.orders ?? [];
      for (const o of orders) {
        const atMs = o.creationDate ? Date.parse(o.creationDate) : 0;
        for (const li of o.lineItems ?? []) {
          const price = Number(li.lineItemCost?.value);
          if (!li.sku || !Number.isFinite(price)) continue;
          out.push({ itemId: li.legacyItemId ?? "", sku: li.sku, price, atMs: Number.isFinite(atMs) ? atMs : 0 });
        }
      }
      if (orders.length < 200) break;
      offset += 200;
    }
    return out;
  }

  /** Phase 2/3: pull recent sold orders, mark the matching LISTINGS sold, reap closed auctions. */
  async ingestSales(sinceDays = 30): Promise<{ soldMatched: number; lateSales: number; closed: ClosedAuction[] }> {
    const now = this.nowMs();
    await this.repairHistoryOnce();
    const sinceMs = now - sinceDays * DAY_MS;
    const lines = (await this.fetchSoldLines(sinceMs, 20, false)) ?? [];
    const priceByItem = new Map<string, number>();
    const bySku = new Map<string, SoldLine[]>();
    for (const l of lines) {
      if (l.itemId) priceByItem.set(l.itemId, l.price);
      const arr = bySku.get(l.sku);
      if (arr) arr.push(l); else bySku.set(l.sku, [l]);
    }
    // A sale belongs to the listing it was bought from. Matching on SKU alone
    // counted one old order against every later relist of that SKU, forever.
    const soldPriceFor = (a: ActiveAuction): number | undefined => {
      if (a.itemId) return priceByItem.get(a.itemId);
      // No listing id on record: only an order placed after tracking began counts.
      return bySku.get(a.sku)?.find((l) => l.atMs >= a.listedAtMs)?.price;
    };
    let matched = 0;
    for (const a of Object.values(this.store.get().active)) if (soldPriceFor(a) !== undefined) matched++;
    const closed = this.store.reapClosed(now, soldPriceFor);
    const lateSales = this.store.markLateSales(priceByItem, sinceMs);
    this.store.setMeta({ lastIngestAtMs: now });
    log.info("auction_ingest_sales", { soldLines: lines.length, matched, lateSales, closed: closed.length });
    return { soldMatched: matched, lateSales, closed };
  }

  /** Run repairHistory() the first time only (retries each ingest until it succeeds). */
  private async repairHistoryOnce(): Promise<void> {
    if (this.store.get().meta.historyRepair) return;
    try { await this.repairHistory(); }
    catch (err) { log.error("auction_history_repair_failed", { error: err instanceof Error ? err.message : String(err) }); }
  }

  /**
   * One-time cleanup of the sales history. Until sales were matched by listing
   * id, every ingest re-recorded old orders as fresh sales, so history holds
   * many "sold" rows no order backs. Rebuild it against eBay's own orders:
   *   - one row per listing (later repeats dropped);
   *   - a sold row inside the order lookback survives only if an order exists for
   *     that listing, and takes that order's real price;
   *   - rows older than the lookback can't be checked and are kept as-is.
   * The state file is copied aside first; nothing is rewritten without order data.
   */
  async repairHistory(): Promise<{ before: number; after: number; dropped: number; repriced: number; lookbackDays: number } | null> {
    const now = this.nowMs();
    let lines: SoldLine[] | null = null;
    let lookbackDays = 0;
    for (const days of [89, 30]) {
      lines = await this.fetchSoldLines(now - days * DAY_MS, 100, true);
      if (lines) { lookbackDays = days; break; }
    }
    if (!lines || !lines.length) { log.warn("auction_history_repair_skipped", { reason: "no order data from eBay" }); return null; }
    const sinceMs = now - lookbackDays * DAY_MS;
    const priceByItem = new Map<string, number>();
    const ordersBySku = new Map<string, number>();
    for (const l of lines) {
      if (l.itemId) priceByItem.set(l.itemId, l.price);
      ordersBySku.set(l.sku, (ordersBySku.get(l.sku) ?? 0) + 1);
    }
    const history = this.store.get().history;
    const seen = new Set<string>();
    const usedBySku = new Map<string, number>();
    const kept: ClosedAuction[] = [];
    let repriced = 0;
    for (const h of history) {
      if (h.itemId) {
        const key = `${h.sold ? "s" : "u"}:${h.itemId}`;
        if (seen.has(key)) continue; // the same listing recorded again
        seen.add(key);
      }
      if (!h.sold || h.closedAtMs < sinceMs) { kept.push(h); continue; }
      if (h.itemId) {
        const real = priceByItem.get(h.itemId);
        if (real === undefined) continue; // no order for this listing: it never sold
        if (real !== h.soldPrice) { repriced++; kept.push({ ...h, soldPrice: real }); } else kept.push(h);
        continue;
      }
      // No listing id: allow at most as many sold rows as the SKU has real orders.
      const used = usedBySku.get(h.sku) ?? 0;
      if (used >= (ordersBySku.get(h.sku) ?? 0)) continue;
      usedBySku.set(h.sku, used + 1);
      kept.push(h);
    }
    const result = { before: history.length, after: kept.length, dropped: history.length - kept.length, repriced, lookbackDays };
    if (result.dropped || repriced) {
      if (!this.store.backup(`pre-repair-${now}`)) { log.warn("auction_history_repair_skipped", { reason: "could not back up state file" }); return null; }
      this.store.replaceHistory(kept);
    }
    this.store.setMeta({ historyRepair: { atMs: now, ...result } });
    log.info("auction_history_repair", result);
    return result;
  }

  /**
   * Standing check: scan recent orders for line items with NO SKU — manual/lot
   * sales that can't auto-sync to Shopify — and record them so they're not
   * missed. Logs a warning when any are found and stores the findings in meta
   * (surfaced on the /status dashboard).
   */
  async checkNoSkuSales(sinceDays = 1): Promise<{ findings: Array<{ orderId: string; buyer: string | null; title: string; total: string | null }> }> {
    const now = this.nowMs();
    const since = new Date(now - sinceDays * DAY_MS).toISOString();
    const findings: Array<{ orderId: string; buyer: string | null; title: string; total: string | null }> = [];
    let offset = 0;
    for (let page = 0; page < 20; page++) {
      const res = await this.ebay.request("GET", "/sell/fulfillment/v1/order", { query: { filter: `creationdate:[${since}..]`, limit: 200, offset } }).catch(() => null);
      const orders = (res?.data as { orders?: Array<{ orderId?: string; buyer?: { username?: string }; pricingSummary?: { total?: { value?: string } }; lineItems?: Array<{ sku?: string; title?: string }> }> } | undefined)?.orders ?? [];
      for (const o of orders) {
        for (const li of o.lineItems ?? []) {
          if (!li.sku) findings.push({ orderId: o.orderId ?? "", buyer: o.buyer?.username ?? null, title: li.title ?? "(untitled)", total: o.pricingSummary?.total?.value ?? null });
        }
      }
      if (orders.length < 200) break;
      offset += 200;
    }
    this.store.setMeta({ lastNoSkuCheckAtMs: now, noSkuFindings: findings });
    if (findings.length) log.warn("auction_nosku_sales_found", { count: findings.length, orders: [...new Set(findings.map((f) => f.orderId))] });
    else log.info("auction_nosku_check_clear");
    return { findings };
  }

  /**
   * Phase 3: adapt floors; Phase 4: optional LLM review.
   *
   * Each cover type is judged only on recent auctions that ran AT its current
   * floor, and only once enough of them have closed (config.minSample). So after
   * any change the engine waits for results at the new price before moving again.
   *   - sells nearly everything (>=90%)  -> raise one step to test a higher price
   *   - sells under 30%                  -> lower one step, never below the hard min
   *   - the last change earned less per listing than the price before it
   *                                      -> undo it and leave that floor alone for a while
   * "Earned per listing" = sell-through x average sold price.
   */
  async reviewAndAdapt(apply = this.config.auction.autoApplyFloors): Promise<{ changes: Array<{ coverType: string; from: number; to: number; reason: string }>; review: string | null }> {
    const now = this.nowMs();
    // Refresh the blended popularity model so the next list cycle orders by it.
    await this.refreshPopularity();
    const perf = this.performance();
    const a = this.config.auction;
    const st = this.store.get();
    const changes: Array<{ coverType: string; from: number; to: number; reason: string }> = [];
    for (const t of new Set([...Object.keys(st.floors), ...Object.keys(perf)])) {
      const cur = this.store.floor(t, a.initialFloors[t] ?? 5);
      // Safety net for any cover type without an explicit hard-min: never let the
      // adaptive logic cut a floor below half its initial (seed) floor.
      const hardMin = a.hardMinFloors[t] ?? Math.max(1, (a.initialFloors[t] ?? 5) * 0.5);
      const clamp = (n: number): number => round2(Math.min(a.hardMaxFloor, Math.max(hardMin, n)));
      const c = this.cohortAt(t, cur, now);
      if (c.listed < a.minSample) continue; // not enough results at this price yet
      const step = Math.max(0.5, cur * 0.1);
      const pct = `${(c.sellThrough * 100).toFixed(0)}%`;
      const trial = st.trials[t];
      let next = cur;
      let reason = "hold";
      let opts: { trial?: { prevFloor: number; prevScore: number; atMs: number }; holdUntilMs?: number } = {};
      if (trial && trial.prevFloor !== cur && c.score < trial.prevScore * TRIAL_KEEP_RATIO) {
        next = clamp(trial.prevFloor);
        reason = `undo: $${cur.toFixed(2)} earned $${c.score.toFixed(2)}/listing vs $${trial.prevScore.toFixed(2)} at $${trial.prevFloor.toFixed(2)}`;
        opts = { holdUntilMs: now + HOLD_AFTER_UNDO_DAYS * DAY_MS };
      } else {
        if (trial && apply) this.store.clearTrial(t); // the last change held up
        const newTrial = { prevFloor: cur, prevScore: c.score, atMs: now };
        if (now < (st.holdUntil[t] ?? 0)) reason = "hold: recently undone";
        else if (a.probeUp && c.sellThrough >= 0.9) {
          next = clamp(Math.max(cur + step, c.avgSold > cur * 1.5 ? c.avgSold * 0.6 : 0));
          reason = `strong: ${pct} of ${c.listed} sold at $${cur.toFixed(2)}, avg $${c.avgSold.toFixed(2)}`;
          opts = { trial: newTrial };
        } else if (!a.probeUp && c.sellThrough >= 0.8 && c.avgSold > cur * 1.5) {
          next = clamp(Math.max(cur * 1.1, c.avgSold * 0.6));
          reason = `strong: ${pct} sell-through, avg $${c.avgSold.toFixed(2)}`;
          opts = { trial: newTrial };
        } else if (c.sellThrough < 0.3) {
          next = clamp(cur - step);
          reason = `weak: ${pct} of ${c.listed} sold at $${cur.toFixed(2)}`;
          opts = { trial: newTrial };
        }
      }
      if (Math.abs(next - cur) >= 0.25) {
        changes.push({ coverType: t, from: cur, to: next, reason });
        if (apply) this.store.applyFloor(t, next, opts);
      }
    }
    let review: string | null = null;
    if (a.anthropicApiKey) { review = await this.llmReview(perf, changes).catch((e) => `LLM review failed: ${e instanceof Error ? e.message : String(e)}`); }
    this.store.setMeta({ lastReviewAtMs: now, lastReview: review });
    log.info("auction_review", { changes: changes.length, applied: apply, llm: Boolean(review) });
    return { changes, review };
  }

  /** Phase 4: narrative strategy review via the Anthropic API (optional). */
  private async llmReview(perf: Record<string, Perf>, changes: Array<{ coverType: string; from: number; to: number; reason: string }>): Promise<string> {
    const body = {
      model: "claude-sonnet-5",
      // Thinking is on by default and is paid for out of max_tokens; a small cap
      // was spent entirely on thinking and came back with no text at all.
      max_tokens: 16000,
      messages: [{ role: "user", content: `You are the pricing strategist for an automated eBay comic-auction system. Per cover-type performance (auctions closed in the last ${this.config.auction.perfWindowDays} days):\n${JSON.stringify(perf, null, 2)}\nCurrent floors, with results at exactly that price:\n${JSON.stringify(this.learningSnapshot(), null, 2)}\nProposed floor changes this cycle: ${JSON.stringify(changes)}\n\nIn 5 concise bullets: what's selling best, what's underperforming, whether the proposed floor moves look right, and one concrete experiment to try next. Be specific and numeric.` }],
    };
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": this.config.auction.anthropicApiKey!, "anthropic-version": "2023-06-01" },
      body: JSON.stringify(body),
    });
    const json = (await res.json()) as { content?: Array<{ type?: string; text?: string }>; stop_reason?: string; error?: { message?: string } };
    if (json.error) throw new Error(json.error.message ?? "anthropic error");
    // The reply mixes thinking and text blocks; only text blocks are the answer.
    const text = (json.content ?? []).filter((b) => b.type === "text").map((b) => b.text ?? "").join("\n").trim();
    if (!text) throw new Error(`no text in reply (stop_reason: ${json.stop_reason ?? "unknown"})`);
    return text;
  }

  /** Per cover type: the floor, how auctions at that exact price have done, and any change under evaluation. */
  private learningSnapshot(): Record<string, { floor: number; atThisPrice: Perf; needed: number; trial: { prevFloor: number; prevScore: number; atMs: number } | null; holdUntil: string | null }> {
    const now = this.nowMs();
    const st = this.store.get();
    const out: Record<string, { floor: number; atThisPrice: Perf; needed: number; trial: { prevFloor: number; prevScore: number; atMs: number } | null; holdUntil: string | null }> = {};
    for (const [t, floor] of Object.entries(st.floors)) {
      const hold = st.holdUntil[t] ?? 0;
      out[t] = { floor, atThisPrice: this.cohortAt(t, floor, now), needed: this.config.auction.minSample, trial: st.trials[t] ?? null, holdUntil: hold > now ? new Date(hold).toISOString() : null };
    }
    return out;
  }

  report() {
    const s = this.store.get();
    return {
      enabled: this.config.auction.enabled,
      activeCount: Object.keys(s.active).length,
      historyCount: s.history.length,
      floors: s.floors,
      performanceWindowDays: this.config.auction.perfWindowDays,
      performance: this.performance(),
      learning: this.learningSnapshot(),
      historyRepair: s.meta.historyRepair ? { ...s.meta.historyRepair, at: new Date(s.meta.historyRepair.atMs).toISOString() } : null,
      lastListAt: s.meta.lastListAtMs ? new Date(s.meta.lastListAtMs).toISOString() : null,
      lastIngestAt: s.meta.lastIngestAtMs ? new Date(s.meta.lastIngestAtMs).toISOString() : null,
      lastReviewAt: s.meta.lastReviewAtMs ? new Date(s.meta.lastReviewAtMs).toISOString() : null,
      lastReview: s.meta.lastReview,
      popularity: this.popularity
        ? {
            builtAt: new Date(this.popularity.builtAtMs).toISOString(),
            auctionWeight: this.popularity.auctionWeight,
            auctionSales: this.popularity.auctionSales,
            storeRevenue: Math.round(this.popularity.storeRevenue),
            coversRanked: Object.keys(this.popularity.byStem).length,
            topCovers: this.popularity.topStems,
          }
        : null,
    };
  }
}

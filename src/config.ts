/**
 * Environment configuration + startup validation.
 * Exits the process with a clear message if a required var is missing.
 */

/**
 * How the server authenticates to the Shopify Admin API.
 * - "client_credentials": Dev Dashboard app — exchange client id/secret for a
 *   short-lived (~24h) access token that the client fetches and auto-refreshes.
 *   This is the supported path since legacy custom apps were discontinued
 *   (Jan 1 2026).
 * - "static": a pre-2026 legacy custom app token (shpat_...), used as-is.
 */
export type ShopifyAuthMode = "client_credentials" | "static";

export interface Config {
  shopifyStoreDomain: string;
  shopifyApiVersion: string;
  authMode: ShopifyAuthMode;
  /** Set when authMode === "static". */
  shopifyAccessToken: string | undefined;
  /** Set when authMode === "client_credentials". */
  shopifyClientId: string | undefined;
  shopifyClientSecret: string | undefined;
  mcpPathSecret: string;
  mcpAuthToken: string | undefined;
  enableWrites: boolean;
  port: number;
  logLevel: LogLevel;

  // ─── eBay (optional second backend) ──────────────────────────────────────
  /** True when eBay client id + secret are configured; gates the eBay tools. */
  ebayEnabled: boolean;
  ebayEnv: "production" | "sandbox";
  ebayClientId: string | undefined;
  ebayClientSecret: string | undefined;
  /** Refresh token → user access token (required for Sell APIs). If absent, the client falls back to a client-credentials app token. */
  ebayRefreshToken: string | undefined;
  /** Space-separated OAuth scopes used when minting/refreshing the token. */
  ebayScopes: string | undefined;
  /** Default marketplace, e.g. EBAY_US, sent as X-EBAY-C-MARKETPLACE-ID. */
  ebayMarketplaceId: string;
  /** IANA timezone of the seller's eBay dashboard ("Date sold" display), used to interpret local date ranges. */
  ebaySellerTimezone: string;
  /** True when the eBay tools should be registered (client creds + a usable grant: refresh token or scopes). */
  ebayToolsEnabled: boolean;
  /** eBay OAuth RuName (redirect_uri value) for the built-in refresh-token setup wizard at /ebay/oauth/start. */
  ebayOauthRuName: string | undefined;
  /**
   * eBay Marketplace Account Deletion/Closure: the verification token you enter
   * in eBay's Alerts & Notifications form (32–80 chars, [A-Za-z0-9_-]). Enables
   * the unauthenticated challenge/notification endpoint that eBay requires before
   * a production keyset activates.
   */
  ebayDeletionVerificationToken: string | undefined;
  /** The exact public HTTPS URL registered with eBay for that endpoint; used in the challenge hash and to mount the route. */
  ebayDeletionEndpointUrl: string | undefined;
  /** Baked-in defaults for building eBay listings (ship-from, policies, comic defaults). */
  ebayListing: EbayListingDefaults;
  /** Automated auction engine (scheduler + adaptive pricing). */
  auction: AuctionAutomationConfig;
  /** Scheduled Shopify→eBay tracking sync. */
  trackingSync: TrackingSyncConfig;
  /** Scheduled eBay→Shopify order import (twice-daily + optional frequent). */
  orderSync: OrderSyncConfig;

  // ─── IndieCrowdfund Agent API (optional third backend) ───────────────────
  /** True when ICF_API_KEY + ICF_API_SECRET are configured; gates the icf_ tools. */
  icfEnabled: boolean;
  /** Base URL of the IndieCrowdfund Agent API, no trailing slash. */
  icfApiUrl: string;
  icfApiKey: string | undefined;
  icfApiSecret: string | undefined;

  // ─── Extra Agent-API backends (ImpositionPDF, ComicBistro, LetterMyComic, …)
  /** Every configured extra Agent-API backend; each registers its tools under its own prefix. */
  agentBackends: AgentBackendConfig[];
}

/** One additional Agent-API site (same protocol as IndieCrowdfund). */
export interface AgentBackendConfig {
  /** Stable id for logs, e.g. "imppdf". */
  id: string;
  /** Tool-name prefix, ending in "_", e.g. "imppdf_". */
  prefix: string;
  /** Human label for error/log text, e.g. "ImpositionPDF". */
  label: string;
  /** Base URL, no trailing slash. */
  url: string;
  apiKey: string;
  apiSecret: string;
}

export interface TrackingSyncConfig {
  /** Whether the background tracking-sync scheduler runs. */
  enabled: boolean;
  /** Minutes between sync runs. */
  intervalMin: number;
  /** Directory for the watermark/state file. */
  stateDir: string;
}

export interface OrderSyncConfig {
  /** Whether the scheduled eBay→Shopify order-import job runs. */
  enabled: boolean;
  /** IANA timezone the fixed run times are expressed in (DST-aware). */
  timezone: string;
  /** Hours-of-day (0-23, in `timezone`) to run the comprehensive sweep. */
  times: number[];
  /** How many days back each run covers (order-level dedup keeps overlap safe). */
  lookbackDays: number;
  /** Optional extra sweep every N minutes to catch brand-new sales (0 = off). */
  frequentIntervalMin: number;
  /** Directory for the state file. */
  stateDir: string;
}

/**
 * Baked-in defaults for building eBay listings, so the seller's ship-from
 * address, business policies, and preferred listing settings are applied
 * consistently without re-entering them each time. Every field is env-overridable.
 */
export interface EbayListingDefaults {
  /** merchantLocationKey used for offers + create-location. */
  locationKey: string;
  /** Ship-from address (required by eBay inventory locations + calculated shipping). */
  shipFrom: { addressLine1?: string; city: string; stateOrProvince: string; postalCode: string; country: string };
  fulfillmentPolicyId?: string;
  paymentPolicyId?: string;
  returnPolicyId?: string;
  /** Default leaf category (259104 = Comics & Graphic Novels). */
  categoryId?: string;
  /** Leaf category for physical art prints (360 = Art > Art Prints). */
  artPrintsCategoryId: string;
  /** Condition enum for inventory items (NEW = Brand New). */
  condition: string;
  /** Offer format (AUCTION | FIXED_PRICE). */
  format: string;
  /** Auction/fixed listing duration (e.g. DAYS_7, GTC). */
  listingDuration: string;
  /** How the agent should build listing titles ("reader" = buyer-friendly from code+series+variant). */
  titleStyle: string;
}

/**
 * Automated auction engine: a self-hosted scheduler that periodically lists
 * batches of eBay-Live books, ingests sold data, and adapts per-cover-type
 * auction floors. Runs on the server itself (no Claude chat required).
 */
export interface AuctionAutomationConfig {
  /** Master switch — the scheduler only runs when true. */
  enabled: boolean;
  /** Directory for the persistent state file (mount a docker volume here). */
  stateDir: string;
  /** Case-insensitive substring a collection title must contain to be auto-listed. */
  collectionMatch: string;
  /** Lowercase substrings that keep a series name OUT of eBay titles/aspects. Empty (default) = every name allowed. */
  titleBlockedWords: string[];
  /** Max new auctions to publish per listing cycle. */
  batchSize: number;
  /** Minutes between listing cycles / sales-ingest cycles / floor-update (review) cycles. */
  listIntervalMin: number;
  ingestIntervalMin: number;
  reviewIntervalMin: number;
  /** Minutes between standing "did anything sell without a SKU?" checks (default daily). */
  noSkuCheckIntervalMin: number;
  /** Auction duration in days. */
  durationDays: number;
  /** Initial start-price floor per cover type (seeds the persisted, adapting floors). */
  initialFloors: Record<string, number>;
  /** Absolute minimum floor per cover type (fee/cost-aware; adaptation never goes below). */
  hardMinFloors: Record<string, number>;
  /** Absolute maximum any floor may adapt to. */
  hardMaxFloor: number;
  /** Optional Anthropic API key enabling the Phase-4 nightly LLM strategy review. */
  anthropicApiKey: string | undefined;
  /** When true, the engine applies its own adaptive floor changes; when false it only recommends. */
  autoApplyFloors: boolean;
  /** Minimum start price for any cover whose store title says "Jeweled" (cover type JWL). */
  jeweledFloor: number;
  /** Only auctions closed within this many days count toward performance and floor decisions. */
  perfWindowDays: number;
  /** Closed auctions needed AT the current floor before the engine will move that floor. */
  minSample: number;
  /** When true, a type that sells almost everything at its floor gets its floor raised a step to test a higher price. */
  probeUp: boolean;
}

export type LogLevel = "debug" | "info" | "warn" | "error";

const LOG_LEVELS: LogLevel[] = ["debug", "info", "warn", "error"];

function required(name: string, errors: string[]): string {
  const value = process.env[name];
  if (!value || value.trim() === "") {
    errors.push(`  - ${name} is required but not set`);
    return "";
  }
  return value.trim();
}

function optional(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Reads and validates configuration from process.env.
 * Throws with an aggregated message listing every problem found.
 */
export function loadConfig(): Config {
  const errors: string[] = [];

  const shopifyStoreDomain = required("SHOPIFY_STORE_DOMAIN", errors);
  const shopifyApiVersion = required("SHOPIFY_API_VERSION", errors);
  const mcpPathSecret = required("MCP_PATH_SECRET", errors);

  // Auth: prefer client-credentials (Dev Dashboard app), fall back to a static
  // legacy token. Exactly one mode must be fully configured.
  const shopifyClientId = optional("SHOPIFY_CLIENT_ID");
  const shopifyClientSecret = optional("SHOPIFY_CLIENT_SECRET");
  const shopifyAccessToken = optional("SHOPIFY_ACCESS_TOKEN");

  let authMode: ShopifyAuthMode = "client_credentials";
  if (shopifyClientId || shopifyClientSecret) {
    authMode = "client_credentials";
    if (!shopifyClientId) errors.push("  - SHOPIFY_CLIENT_ID is required when using client credentials");
    if (!shopifyClientSecret) errors.push("  - SHOPIFY_CLIENT_SECRET is required when using client credentials");
  } else if (shopifyAccessToken) {
    authMode = "static";
  } else {
    errors.push(
      "  - No Shopify credentials set. Provide SHOPIFY_CLIENT_ID + SHOPIFY_CLIENT_SECRET " +
        "(Dev Dashboard app, recommended) or a SHOPIFY_ACCESS_TOKEN (pre-2026 legacy custom app).",
    );
  }

  if (shopifyStoreDomain && !/^[a-z0-9-]+\.myshopify\.com$/i.test(shopifyStoreDomain)) {
    errors.push(
      `  - SHOPIFY_STORE_DOMAIN "${shopifyStoreDomain}" does not look like a *.myshopify.com domain ` +
        `(no protocol, no path, e.g. "yourstore.myshopify.com")`,
    );
  }

  if (mcpPathSecret && mcpPathSecret.length < 32) {
    errors.push(
      `  - MCP_PATH_SECRET must be at least 32 characters (got ${mcpPathSecret.length})`,
    );
  }

  if (shopifyApiVersion && !/^\d{4}-\d{2}$/.test(shopifyApiVersion)) {
    errors.push(
      `  - SHOPIFY_API_VERSION "${shopifyApiVersion}" should look like "2026-04"`,
    );
  }

  const rawLogLevel = (process.env.LOG_LEVEL ?? "info").trim().toLowerCase();
  const logLevel = (LOG_LEVELS as string[]).includes(rawLogLevel)
    ? (rawLogLevel as LogLevel)
    : "info";

  const rawPort = (process.env.PORT ?? "3000").trim();
  const port = Number.parseInt(rawPort, 10);
  if (Number.isNaN(port) || port < 1 || port > 65535) {
    errors.push(`  - PORT "${rawPort}" is not a valid port number`);
  }

  const mcpAuthTokenRaw = (process.env.MCP_AUTH_TOKEN ?? "").trim();
  const mcpAuthToken = mcpAuthTokenRaw === "" ? undefined : mcpAuthTokenRaw;

  const enableWrites = (process.env.ENABLE_WRITES ?? "false").trim().toLowerCase() === "true";

  // ─── eBay ────────────────────────────────────────────────────────────────
  const ebayClientId = optional("EBAY_CLIENT_ID");
  const ebayClientSecret = optional("EBAY_CLIENT_SECRET");
  const ebayRefreshToken = optional("EBAY_REFRESH_TOKEN");
  const ebayScopes = optional("EBAY_SCOPES");
  const ebayMarketplaceId = optional("EBAY_MARKETPLACE_ID") ?? "EBAY_US";
  const ebaySellerTimezone = optional("EBAY_SELLER_TIMEZONE") ?? "America/Los_Angeles";
  const ebayEnvRaw = (optional("EBAY_ENV") ?? "production").toLowerCase();
  const ebayEnv: "production" | "sandbox" = ebayEnvRaw === "sandbox" ? "sandbox" : "production";
  const ebayOauthRuName = optional("EBAY_OAUTH_RUNAME");
  const ebayEnabled = Boolean(ebayClientId && ebayClientSecret);
  if ((ebayClientId || ebayClientSecret) && !ebayEnabled) {
    errors.push("  - eBay needs BOTH EBAY_CLIENT_ID and EBAY_CLIENT_SECRET (or neither).");
  }
  // The tools need a usable grant (a user refresh token, or scopes for an app
  // token). Lacking one is NOT fatal: the server still boots (so the Shopify
  // tools and the OAuth setup wizard keep working) — the eBay tools just stay
  // unregistered until a refresh token is supplied.
  const ebayToolsEnabled = ebayEnabled && Boolean(ebayRefreshToken || ebayScopes);

  // eBay Marketplace Account Deletion/Closure notification endpoint. Independent
  // of the tools — eBay requires it (or an exemption) to activate a production keyset.
  const ebayDeletionVerificationToken = optional("EBAY_DELETION_VERIFICATION_TOKEN");
  // Default to the registered public endpoint URL (not secret; must EXACTLY match
  // what's registered with eBay, since it's part of the challenge hash). Baking it
  // means a redeploy that drops this env var can't silently take the endpoint down
  // or crash the whole server — only the secret token is required in .env.
  const ebayDeletionEndpointUrl = optional("EBAY_DELETION_ENDPOINT_URL") ?? "https://dvc-cloud.swordfish-walleye.ts.net/ebay/deletion";
  if (ebayDeletionVerificationToken && !/^[A-Za-z0-9_-]{32,80}$/.test(ebayDeletionVerificationToken)) {
    errors.push("  - EBAY_DELETION_VERIFICATION_TOKEN must be 32–80 chars of letters, digits, _ or - (eBay's rule).");
  }
  if (ebayDeletionEndpointUrl && !/^https:\/\/.+/i.test(ebayDeletionEndpointUrl)) {
    errors.push("  - EBAY_DELETION_ENDPOINT_URL must be a full https:// URL (the exact one you register with eBay).");
  }

  // eBay listing defaults. Baked in for Divinity Comics so listings are built
  // consistently without re-entering ship-from/policies each time; all env-overridable.
  const ebayListing: EbayListingDefaults = {
    locationKey: optional("EBAY_LOCATION_KEY") ?? "DIVINITY_MAIN",
    shipFrom: {
      addressLine1: optional("EBAY_SHIP_FROM_ADDRESS1"),
      city: optional("EBAY_SHIP_FROM_CITY") ?? "Portage",
      stateOrProvince: optional("EBAY_SHIP_FROM_STATE") ?? "IN",
      postalCode: optional("EBAY_SHIP_FROM_POSTAL_CODE") ?? "46368",
      country: optional("EBAY_SHIP_FROM_COUNTRY") ?? "US",
    },
    fulfillmentPolicyId: optional("EBAY_FULFILLMENT_POLICY_ID") ?? "112672138015",
    paymentPolicyId: optional("EBAY_PAYMENT_POLICY_ID") ?? "294948746015",
    returnPolicyId: optional("EBAY_RETURN_POLICY_ID") ?? "98247945015",
    categoryId: optional("EBAY_DEFAULT_CATEGORY_ID") ?? "259104",
    artPrintsCategoryId: optional("EBAY_ART_PRINTS_CATEGORY_ID") ?? "360",
    condition: optional("EBAY_DEFAULT_CONDITION") ?? "NEW",
    format: optional("EBAY_DEFAULT_LISTING_FORMAT") ?? "AUCTION",
    listingDuration: optional("EBAY_DEFAULT_LISTING_DURATION") ?? "DAYS_7",
    titleStyle: optional("EBAY_TITLE_STYLE") ?? "reader",
  };

  // ─── Automated auction engine ──────────────────────────────────────────────
  const parseFloors = (name: string, fallback: Record<string, number>): Record<string, number> => {
    const raw = optional(name);
    if (!raw) return fallback;
    try {
      const parsed = JSON.parse(raw) as Record<string, number>;
      return { ...fallback, ...parsed };
    } catch {
      errors.push(`  - ${name} must be JSON like {"RM":20,"GITD":30,"M":20,"F":15,"REG":5}`);
      return fallback;
    }
  };
  const jeweledFloor = Number.parseFloat(optional("AUTO_AUCTION_JEWELED_FLOOR") ?? "75") || 75;
  const auction: AuctionAutomationConfig = {
    enabled: (optional("AUTO_AUCTION_ENABLED") ?? "false").toLowerCase() === "true",
    stateDir: optional("AUTO_AUCTION_STATE_DIR") ?? "/data",
    collectionMatch: (optional("AUTO_AUCTION_COLLECTION_MATCH") ?? "ebaylive").toLowerCase(),
    titleBlockedWords: (process.env.AUTO_AUCTION_TITLE_BLOCKED_WORDS ?? "").split(",").map((w) => w.trim().toLowerCase()).filter(Boolean),
    batchSize: Number.parseInt(optional("AUTO_AUCTION_BATCH_SIZE") ?? "20", 10) || 20,
    listIntervalMin: Number.parseInt(optional("AUTO_AUCTION_LIST_INTERVAL_MIN") ?? "360", 10) || 360,
    ingestIntervalMin: Number.parseInt(optional("AUTO_AUCTION_INGEST_INTERVAL_MIN") ?? "120", 10) || 120,
    reviewIntervalMin: Number.parseInt(optional("AUTO_AUCTION_REVIEW_INTERVAL_MIN") ?? "1440", 10) || 1440,
    noSkuCheckIntervalMin: Number.parseInt(optional("AUTO_AUCTION_NOSKU_CHECK_INTERVAL_MIN") ?? "1440", 10) || 1440,
    durationDays: Number.parseInt(optional("AUTO_AUCTION_DURATION_DAYS") ?? "7", 10) || 7,
    // Premium PHYSICAL prints (MP = metal print, FP = foil print, MTC) cost far
    // more to make than a paper print, so they carry their own cost-protecting
    // floors — the adaptive engine must never auto-drop them toward the paper
    // minimum (that sold metal prints at ~$5). Override with real costs via env.
    // JWL = jeweled covers (matched by title): start and hard minimum are both the jeweled floor.
    initialFloors: { ...parseFloors("AUTO_AUCTION_FLOORS", { RM: 20, GITD: 30, M: 20, F: 15, REG: 5, MP: 30, FP: 30, MTC: 15, P: 5 }), JWL: jeweledFloor },
    hardMinFloors: { ...parseFloors("AUTO_AUCTION_HARD_MIN_FLOORS", { RM: 10, GITD: 15, M: 10, F: 7, REG: 3, MP: 20, FP: 20, MTC: 10, P: 3 }), JWL: jeweledFloor },
    jeweledFloor,
    hardMaxFloor: Number.parseInt(optional("AUTO_AUCTION_HARD_MAX_FLOOR") ?? "250", 10) || 250,
    anthropicApiKey: optional("AUTO_AUCTION_ANTHROPIC_API_KEY") ?? optional("ANTHROPIC_API_KEY"),
    autoApplyFloors: (optional("AUTO_AUCTION_AUTO_APPLY_FLOORS") ?? "true").toLowerCase() === "true",
    perfWindowDays: Number.parseInt(optional("AUTO_AUCTION_PERF_WINDOW_DAYS") ?? "30", 10) || 30,
    minSample: Number.parseInt(optional("AUTO_AUCTION_MIN_SAMPLE") ?? "12", 10) || 12,
    probeUp: (optional("AUTO_AUCTION_PROBE_UP") ?? "true").toLowerCase() === "true",
  };

  const trackingSync: TrackingSyncConfig = {
    enabled: (optional("EBAY_TRACKING_SYNC_ENABLED") ?? "true").toLowerCase() === "true",
    intervalMin: Number.parseInt(optional("EBAY_TRACKING_SYNC_INTERVAL_MIN") ?? "5", 10) || 5,
    stateDir: optional("EBAY_TRACKING_SYNC_STATE_DIR") ?? optional("AUTO_AUCTION_STATE_DIR") ?? "/data",
  };

  const parseTimes = (raw: string | undefined, fallback: number[]): number[] => {
    if (!raw) return fallback;
    const nums = raw.split(",").map((s) => Number.parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n >= 0 && n <= 23);
    return nums.length ? nums : fallback;
  };
  const orderSync: OrderSyncConfig = {
    enabled: (optional("EBAY_ORDER_SYNC_ENABLED") ?? "true").toLowerCase() === "true",
    timezone: optional("EBAY_ORDER_SYNC_TIMEZONE") ?? "America/Chicago",
    times: parseTimes(optional("EBAY_ORDER_SYNC_TIMES"), [8, 14]), // 8 AM & 2 PM CDT
    lookbackDays: Number.parseInt(optional("EBAY_ORDER_SYNC_LOOKBACK_DAYS") ?? "2", 10) || 2,
    frequentIntervalMin: Number.parseInt(optional("EBAY_ORDER_SYNC_FREQUENT_INTERVAL_MIN") ?? "0", 10) || 0,
    stateDir: optional("EBAY_ORDER_SYNC_STATE_DIR") ?? optional("AUTO_AUCTION_STATE_DIR") ?? "/data",
  };

  // ─── IndieCrowdfund Agent API ──────────────────────────────────────────────
  // Optional third backend. Both key and secret are needed (or neither). Lacking
  // them is not fatal — the Shopify/eBay tools keep working; the icf_ tools just
  // stay unregistered.
  const icfApiKey = optional("ICF_API_KEY");
  const icfApiSecret = optional("ICF_API_SECRET");
  const icfApiUrl = (optional("ICF_API_URL") ?? "https://indiecrowdfund.com").replace(/\/+$/, "");
  const icfEnabled = Boolean(icfApiKey && icfApiSecret);
  if ((icfApiKey || icfApiSecret) && !icfEnabled) {
    errors.push("  - IndieCrowdfund needs BOTH ICF_API_KEY and ICF_API_SECRET (or neither).");
  }
  if (icfEnabled && !/^https:\/\/.+/i.test(icfApiUrl)) {
    errors.push("  - ICF_API_URL must be a full https:// URL (default https://indiecrowdfund.com).");
  }

  // ─── Extra Agent-API backends ──────────────────────────────────────────────
  // Each known site reads <ENV>_API_URL / <ENV>_API_KEY / <ENV>_API_SECRET. A
  // backend is enabled only when BOTH key and secret are set (url has a default);
  // supplying just one is a config error. Lacking them is not fatal — the other
  // tools keep working and that backend's tools just stay unregistered.
  const KNOWN_BACKENDS: Array<{ env: string; id: string; prefix: string; label: string; defaultUrl: string }> = [
    { env: "IMPPDF", id: "imppdf", prefix: "imppdf_", label: "ImpositionPDF", defaultUrl: "https://impositionpdf.com" },
    { env: "COMICBISTRO", id: "comicbistro", prefix: "comicbistro_", label: "ComicBistro", defaultUrl: "https://comicbistro.com" },
    { env: "LETTERMYCOMIC", id: "lettermycomic", prefix: "lettermycomic_", label: "LetterMyComic", defaultUrl: "https://lettermycomic.com" },
    { env: "PRINTINGCOMICS", id: "printingcomics", prefix: "printingcomics_", label: "PrintingComics", defaultUrl: "https://printingcomics.com" },
    { env: "FOREVERCOMICCON", id: "forevercomiccon", prefix: "forevercomiccon_", label: "ForeverComicCon", defaultUrl: "https://forevercomiccon.com" },
    { env: "NSFWCOMIX", id: "nsfwcomix", prefix: "nsfwcomix_", label: "NSFWComix", defaultUrl: "https://nsfwcomix.com" },
  ];
  const agentBackends: AgentBackendConfig[] = [];
  for (const b of KNOWN_BACKENDS) {
    const apiKey = optional(`${b.env}_API_KEY`);
    const apiSecret = optional(`${b.env}_API_SECRET`);
    const url = (optional(`${b.env}_API_URL`) ?? b.defaultUrl).replace(/\/+$/, "");
    if (!apiKey && !apiSecret) continue;
    if (!apiKey || !apiSecret) {
      errors.push(`  - ${b.label} needs BOTH ${b.env}_API_KEY and ${b.env}_API_SECRET (or neither).`);
      continue;
    }
    if (!/^https:\/\/.+/i.test(url)) {
      errors.push(`  - ${b.env}_API_URL must be a full https:// URL (default ${b.defaultUrl}).`);
      continue;
    }
    agentBackends.push({ id: b.id, prefix: b.prefix, label: b.label, url, apiKey, apiSecret });
  }

  if (errors.length > 0) {
    throw new Error(
      `Invalid configuration. Fix the following environment variables:\n${errors.join("\n")}`,
    );
  }

  return {
    shopifyStoreDomain,
    shopifyApiVersion,
    authMode,
    shopifyAccessToken,
    shopifyClientId,
    shopifyClientSecret,
    mcpPathSecret,
    mcpAuthToken,
    enableWrites,
    port,
    logLevel,
    ebayEnabled,
    ebayEnv,
    ebayClientId,
    ebayClientSecret,
    ebayRefreshToken,
    ebayScopes,
    ebayMarketplaceId,
    ebaySellerTimezone,
    ebayToolsEnabled,
    ebayOauthRuName,
    ebayDeletionVerificationToken,
    ebayDeletionEndpointUrl,
    ebayListing,
    auction,
    trackingSync,
    orderSync,
    icfEnabled,
    icfApiUrl,
    icfApiKey,
    icfApiSecret,
    agentBackends,
  };
}

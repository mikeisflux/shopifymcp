/**
 * Persistent state for the automated auction engine. JSON-file backed (atomic
 * writes) so it survives container restarts — mount a docker volume at
 * config.auction.stateDir. Single Node process, so in-memory + write-through is
 * safe without locking.
 *
 * Tracks:
 *  - active[sku]  : the auction currently live for a SKU (dedup / no double-listing)
 *  - history[]    : every closed auction (sold or not) for performance analysis
 *  - floors{}     : the current (adapting) start-price floor per cover type
 *  - meta         : last-run timestamps + the latest strategy review
 */

import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, copyFileSync } from "node:fs";
import { join } from "node:path";
import { log } from "./logger.js";

export interface ActiveAuction {
  sku: string;
  itemId: string;
  offerId: string;
  coverType: string;
  startPrice: number;
  listedAtMs: number;
  endsAtMs: number;
}

export interface ClosedAuction extends ActiveAuction {
  sold: boolean;
  soldPrice: number | null;
  closedAtMs: number;
}

/**
 * A floor change the engine is still evaluating: what the floor was before, and
 * how much each listing earned at that old price (sell-through × avg sold).
 */
export interface FloorTrial {
  prevFloor: number;
  prevScore: number;
  atMs: number;
}

export interface AuctionState {
  active: Record<string, ActiveAuction>;
  history: ClosedAuction[];
  floors: Record<string, number>;
  /** Per cover type: the floor change currently under evaluation. */
  trials: Record<string, FloorTrial>;
  /** Per cover type: no further automatic floor change before this time. */
  holdUntil: Record<string, number>;
  meta: {
    lastListAtMs: number;
    lastIngestAtMs: number;
    lastReviewAtMs: number;
    lastReview: string | null;
    seededFloors: boolean;
    lastNoSkuCheckAtMs?: number;
    noSkuFindings?: Array<{ orderId: string; buyer: string | null; title: string; total: string | null }>;
    /** One-time cleanup of sold records that no eBay order backs (see AuctionEngine.repairHistory). */
    historyRepair?: { atMs: number; before: number; after: number; dropped: number; repriced: number; lookbackDays: number };
  };
}

const EMPTY: AuctionState = {
  active: {},
  history: [],
  floors: {},
  trials: {},
  holdUntil: {},
  meta: { lastListAtMs: 0, lastIngestAtMs: 0, lastReviewAtMs: 0, lastReview: null, seededFloors: false },
};

export class AuctionStore {
  private readonly file: string;
  private state: AuctionState;

  constructor(stateDir: string) {
    try { mkdirSync(stateDir, { recursive: true }); } catch { /* may already exist */ }
    this.file = join(stateDir, "auction-state.json");
    this.state = this.load();
  }

  private load(): AuctionState {
    try {
      if (existsSync(this.file)) {
        const parsed = JSON.parse(readFileSync(this.file, "utf8")) as Partial<AuctionState>;
        return {
          active: parsed.active ?? {},
          history: parsed.history ?? [],
          floors: parsed.floors ?? {},
          trials: parsed.trials ?? {},
          holdUntil: parsed.holdUntil ?? {},
          meta: { ...EMPTY.meta, ...(parsed.meta ?? {}) },
        };
      }
    } catch (err) {
      log.error("auction_state_load_failed", { error: err instanceof Error ? err.message : String(err) });
    }
    return structuredClone(EMPTY);
  }

  private save(): void {
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state));
      renameSync(tmp, this.file); // atomic replace
    } catch (err) {
      log.error("auction_state_save_failed", { error: err instanceof Error ? err.message : String(err) });
    }
  }

  get(): AuctionState { return this.state; }

  /** Seed floors from config the first time only (afterwards they adapt and persist). */
  seedFloors(initial: Record<string, number>): void {
    if (this.state.meta.seededFloors) return;
    this.state.floors = { ...initial, ...this.state.floors };
    this.state.meta.seededFloors = true;
    this.save();
  }

  floor(coverType: string, fallback: number): number {
    return this.state.floors[coverType] ?? fallback;
  }
  /** Manual floor override: also drops any trial/hold so the engine re-learns from this price. */
  setFloor(coverType: string, value: number): void {
    this.state.floors[coverType] = value;
    delete this.state.trials[coverType];
    delete this.state.holdUntil[coverType];
    this.save();
  }
  /** Engine floor change: records what it is being compared against, and/or a hold. */
  applyFloor(coverType: string, value: number, opts: { trial?: FloorTrial; holdUntilMs?: number } = {}): void {
    this.state.floors[coverType] = value;
    if (opts.trial) this.state.trials[coverType] = opts.trial; else delete this.state.trials[coverType];
    if (opts.holdUntilMs) this.state.holdUntil[coverType] = opts.holdUntilMs; else delete this.state.holdUntil[coverType];
    this.save();
  }
  /** A trial that passed: keep the floor, stop comparing against the old price. */
  clearTrial(coverType: string): void {
    if (!(coverType in this.state.trials)) return;
    delete this.state.trials[coverType];
    this.save();
  }

  /** Is a SKU currently live (unexpired active auction)? */
  isActive(sku: string, nowMs: number): boolean {
    const a = this.state.active[sku];
    return !!a && a.endsAtMs > nowMs;
  }

  addActive(a: ActiveAuction): void {
    this.state.active[a.sku] = a;
    this.save();
  }

  /**
   * Move finished auctions into history. `soldPriceFor` says whether THIS listing
   * sold (the caller matches orders to the listing id — a SKU-only match would
   * re-count an older order for the same SKU against every relist). An auction
   * with no sale closes as unsold once its window has ended.
   */
  reapClosed(nowMs: number, soldPriceFor: (a: ActiveAuction) => number | undefined): ClosedAuction[] {
    const closed: ClosedAuction[] = [];
    for (const [sku, a] of Object.entries(this.state.active)) {
      const soldPrice = soldPriceFor(a);
      const ended = a.endsAtMs <= nowMs;
      if (soldPrice !== undefined || ended) {
        const rec: ClosedAuction = {
          ...a,
          sold: soldPrice !== undefined,
          soldPrice: soldPrice ?? null,
          closedAtMs: nowMs,
        };
        this.state.history.push(rec);
        closed.push(rec);
        delete this.state.active[sku];
      }
    }
    if (closed.length) this.save();
    return closed;
  }

  /**
   * A buyer can pay after the auction window closed, by which time the listing
   * was already recorded as unsold. Flip those records to sold. Returns how many.
   */
  markLateSales(soldPriceByItemId: Map<string, number>, sinceMs: number): number {
    let n = 0;
    for (const h of this.state.history) {
      if (h.sold || !h.itemId || h.closedAtMs < sinceMs) continue;
      const price = soldPriceByItemId.get(h.itemId);
      if (price === undefined) continue;
      h.sold = true;
      h.soldPrice = price;
      n++;
    }
    if (n) this.save();
    return n;
  }

  /** Copy the state file aside before a bulk rewrite. Returns the backup path (or null). */
  backup(tag: string): string | null {
    try {
      if (!existsSync(this.file)) return null;
      const dest = `${this.file}.${tag}.bak`;
      copyFileSync(this.file, dest);
      return dest;
    } catch (err) {
      log.error("auction_state_backup_failed", { error: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  replaceHistory(history: ClosedAuction[]): void {
    this.state.history = history;
    this.save();
  }

  setMeta(patch: Partial<AuctionState["meta"]>): void {
    this.state.meta = { ...this.state.meta, ...patch };
    this.save();
  }
}

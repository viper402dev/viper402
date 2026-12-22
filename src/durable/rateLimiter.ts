import { DurableObject } from "cloudflare:workers";

export interface StoredCaughtItem {
  chain: "solana" | "base";
  address: string;
  symbol: string | null;
  name: string | null;
  verdict: "BLOCK";
  riskScore: number;
  reasons: string[];
  flags: string[];
  sellability?: {
    checked: boolean;
    canSell: boolean | null;
    estimatedRoundtripLossPct: number | null;
    sellTaxPct?: number | null;
  } | null;
  caughtAt: string;
  explorerUrl: string;
  dexUrl: string;
}

/**
 * SQLite-backed Durable Object (works on the Workers Free plan).
 *  - One instance per client IP ("ip:<addr>") for the daily free-tier counter.
 *  - One instance per nonce shard ("nonce:<hex>") for replay / idempotency claims.
 *  - Singleton instance ("feed:caught:v1") for the live "Caught in the Wild" public rug feed.
 */
export class RateLimiterDO extends DurableObject {
  private sql: SqlStorage;

  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS counter (day TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS nonces (k TEXT PRIMARY KEY, exp INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, updated_at TEXT NOT NULL)");
  }

  private static utcDay(now = new Date()): string {
    return now.toISOString().slice(0, 10);
  }

  /** Read today's count without incrementing. */
  async peek(limit: number): Promise<{ used: number; remaining: number }> {
    const day = RateLimiterDO.utcDay();
    const row = this.sql.exec<{ n: number }>("SELECT n FROM counter WHERE day = ?", day).toArray()[0];
    const used = row?.n ?? 0;
    return { used, remaining: Math.max(0, limit - used) };
  }

  /** Atomically consume one free call if under the limit (UTC-day rollover). */
  async checkAndIncrement(limit: number): Promise<{ allowed: boolean; used: number; remaining: number; resetAt: string }> {
    const now = new Date();
    const day = RateLimiterDO.utcDay(now);
    const resetAt = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString();
    this.sql.exec("DELETE FROM counter WHERE day <> ?", day);
    const row = this.sql.exec<{ n: number }>("SELECT n FROM counter WHERE day = ?", day).toArray()[0];
    const used = row?.n ?? 0;
    if (used >= limit) return { allowed: false, used, remaining: 0, resetAt };
    this.sql.exec("INSERT INTO counter (day, n) VALUES (?, 1) ON CONFLICT(day) DO UPDATE SET n = n + 1", day);
    return { allowed: true, used: used + 1, remaining: Math.max(0, limit - used - 1), resetAt };
  }

  /** Claim a nonce once. Returns true on first sight, false on replay. */
  async checkNonce(nonce: string, ttlSeconds = 600): Promise<boolean> {
    const now = Date.now();
    this.sql.exec("DELETE FROM nonces WHERE exp < ?", now);
    const seen = this.sql.exec("SELECT 1 FROM nonces WHERE k = ?", nonce).toArray().length > 0;
    if (seen) return false;
    this.sql.exec("INSERT INTO nonces (k, exp) VALUES (?, ?)", nonce, now + ttlSeconds * 1000);
    return true;
  }

  /** Read the stored caught-in-the-wild feed list. */
  async getFeed(key = "feed:caught:v1"): Promise<{ updatedAt: string | null; items: StoredCaughtItem[] }> {
    const row = this.sql.exec<{ v: string; updated_at: string }>("SELECT v, updated_at FROM kv WHERE k = ?", key).toArray()[0];
    if (!row) return { updatedAt: null, items: [] };
    try {
      const items = JSON.parse(row.v) as StoredCaughtItem[];
      return { updatedAt: row.updated_at, items: Array.isArray(items) ? items : [] };
    } catch {
      return { updatedAt: row.updated_at, items: [] };
    }
  }

  /** Upsert and deduplicate caught BLOCK items, keeping newest first up to maxItems. */
  async upsertFeedItems(
    incoming: StoredCaughtItem[],
    maxItems = 50,
    key = "feed:caught:v1",
  ): Promise<{ updatedAt: string; count: number; added: number; items: StoredCaughtItem[] }> {
    const existing = await this.getFeed(key);
    const map = new Map<string, StoredCaughtItem>();
    const itemKey = (it: StoredCaughtItem) => it.chain + ":" + (it.chain === "base" ? it.address.toLowerCase() : it.address);

    for (const it of existing.items) {
      map.set(itemKey(it), it);
    }
    let added = 0;
    for (const it of incoming) {
      const k = itemKey(it);
      const prev = map.get(k);
      if (!prev) added++;
      map.set(k, {
        ...it,
        symbol: it.symbol ?? prev?.symbol ?? null,
        name: it.name ?? prev?.name ?? null,
      });
    }
    const sorted = [...map.values()]
      .sort((a, b) => Date.parse(b.caughtAt) - Date.parse(a.caughtAt))
      .slice(0, maxItems);
    const updatedAt = new Date().toISOString();
    this.sql.exec(
      "INSERT INTO kv (k, v, updated_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, updated_at = excluded.updated_at",
      key,
      JSON.stringify(sorted),
      updatedAt,
    );
    return { updatedAt, count: sorted.length, added, items: sorted };
  }
}

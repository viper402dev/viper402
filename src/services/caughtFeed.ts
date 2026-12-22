/**
 * Live "Caught in the Wild" public rug & honeypot feed.
 * Stores real BLOCK verdicts from Viper402's preflight engines (cron-scanned from freshly
 * launched DexScreener tokens + opportunistic recording from live preflight calls) in the
 * existing SQLite-backed RateLimiterDO singleton ("feed:caught:v1").
 * Never stores caller IPs, wallets, or private transaction data — only public token addresses.
 */
import { withPublicRpcs, type Config, type Env } from "../config.js";
import type { StoredCaughtItem } from "../durable/rateLimiter.js";
import { runBasePreflight, BASE_CANONICAL, type BasePreflightReport } from "./basePreflight.js";
import { runPreflight, SOL_MINT, type PreflightResult } from "./preflight.js";
import type { SellabilityProbe } from "./sellability.js";
import { deadline, fetchJson } from "./upstream.js";

export type CaughtFeedItem = StoredCaughtItem;

export interface CaughtFeedResponse {
  updatedAt: string;
  count: number;
  items: CaughtFeedItem[];
}

export const FEED_DO_NAME = "feed:caught:v1";
export const FEED_KEY = "feed:caught:v1";
export const FEED_MAX_ITEMS = 50;

const SOL_SKIP = new Set([
  SOL_MINT,
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA",  // USDS
]);

const FLAG_LABELS: Record<string, string> = {
  // Sellability & honeypot
  UNSELLABLE_HONEYPOT: "Unsellable honeypot (buy route exists, sell fails)",
  HONEYPOT: "Confirmed honeypot trap",
  CANNOT_SELL_ALL: "Cannot sell full balance (sell restriction)",
  CANNOT_BUY: "Trading disabled (cannot buy)",
  ROUNDTRIP_LOSS_EXTREME: "Extreme buy→sell roundtrip loss (> 50%)",
  ROUNDTRIP_LOSS_HIGH: "Severe buy→sell roundtrip loss (> 35%)",
  SELL_TAX_EXTREME: "Extreme sell tax (>= 25%)",
  SELL_TAX_GTE_15: "High sell tax (>= 15%)",
  BUY_TAX_GTE_15: "High buy tax (>= 15%)",

  // Solana mint & Token-2022 traps
  FREEZE_AUTHORITY_ACTIVE: "Active freeze authority (can freeze holder wallets)",
  MINT_AUTHORITY_ACTIVE: "Active mint authority (unlimited supply dilution)",
  PERMANENT_DELEGATE: "Token-2022 permanent delegate (can drain wallets)",
  TRANSFER_FEE_HIGH: "High Token-2022 transfer fee (> 5%)",
  DEFAULT_ACCOUNT_FROZEN: "Default account state frozen (honeypot)",
  TRANSFER_HOOK: "Custom Token-2022 transfer hook",
  PAUSABLE: "Token transfers can be paused",
  ZERO_SUPPLY: "Zero circulating token supply",

  // Base contract & privilege traps
  OWNER_CAN_CHANGE_BALANCE: "Owner can arbitrarily modify holder balances",
  SELFDESTRUCT: "Contract contains selfdestruct",
  HIDDEN_OWNER: "Hidden contract owner",
  CAN_TAKE_BACK_OWNERSHIP: "Owner can reclaim renounced ownership",
  TAX_MODIFIABLE: "Owner can change buy/sell tax at any time",
  CREATOR_DEPLOYED_HONEYPOT: "Deployer previously launched a honeypot",
  UNVERIFIED_SOURCE: "Unverified smart contract source",
  UPGRADEABLE_PROXY: "Upgradeable proxy contract",
  MINTABLE: "Token supply is mintable",
  TRANSFER_PAUSABLE: "Transfers are pausable by owner",
  BLACKLIST: "Contract includes wallet blacklist",

  // Liquidity, routing, concentration
  NO_ROUTE: "No active DEX swap route",
  NO_LIQUIDITY: "Zero DEX liquidity",
  LIQUIDITY_LT_1K: "Near-zero DEX liquidity (< $1,000)",
  PRICE_IMPACT_EXTREME: "Extreme price impact (> 15%)",
  PRICE_IMPACT_HIGH: "High price impact (> 5%)",
  TOP10_CONCENTRATION_EXTREME: "Extreme top-10 holder concentration",
  TOP10_CONCENTRATION_HIGH: "High top-10 holder concentration",
  HIGH_HOLDER_CONCENTRATION: "Top-10 EOA wallets hold > 40% supply",
  SLOT0_BUNDLE: "Creation-slot sniper bundle detected",
  TOKEN_NOT_FOUND: "Token not found on Base DEXs or security indexes",
};

const NOISE_FLAGS = new Set([
  "METADATA_IMMUTABLE",
  "METADATA_UNKNOWN",
  "BUNDLE_SCAN_SKIPPED_MATURE",
  "NATIVE_SOL_MINT",
]);

export function humanizeFlag(flag: string): string {
  if (FLAG_LABELS[flag]) return FLAG_LABELS[flag];
  return flag
    .toLowerCase()
    .split("_")
    .map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w))
    .join(" ");
}

export function topReasonsFromFlags(flags: string[], max = 3): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of flags) {
    if (NOISE_FLAGS.has(f) || f.endsWith("_UNAVAILABLE")) continue;
    const label = humanizeFlag(f);
    if (seen.has(label)) continue;
    seen.add(label);
    out.push(label);
    if (out.length >= max) break;
  }
  return out.length > 0 ? out : ["Blocked by Viper402 risk scoring"];
}

function summarizeSellability(s?: SellabilityProbe | null): CaughtFeedItem["sellability"] {
  if (!s) return null;
  return {
    checked: s.checked,
    canSell: s.canSell,
    estimatedRoundtripLossPct: s.estimatedRoundtripLossPct,
    ...(s.sellTaxPct !== undefined ? { sellTaxPct: s.sellTaxPct } : {}),
  };
}

export function buildSolanaCaughtItem(
  res: PreflightResult,
  meta?: { symbol?: string | null; name?: string | null; dexUrl?: string | null; caughtAt?: string },
): CaughtFeedItem | null {
  if (res.verdict !== "BLOCK") return null;
  if (SOL_SKIP.has(res.mint)) return null;
  const meaningfulFlags = res.flags.filter((f) => !NOISE_FLAGS.has(f) && !f.endsWith("_UNAVAILABLE"));
  if (meaningfulFlags.length === 0) return null;
  return {
    chain: "solana",
    address: res.mint,
    symbol: meta?.symbol ?? null,
    name: meta?.name ?? null,
    verdict: "BLOCK",
    riskScore: res.riskScore,
    reasons: topReasonsFromFlags(res.flags, 3),
    flags: meaningfulFlags.slice(0, 5),
    sellability: summarizeSellability(res.sellability),
    caughtAt: meta?.caughtAt ?? new Date().toISOString(),
    explorerUrl: "https://solscan.io/token/" + res.mint,
    dexUrl: meta?.dexUrl ?? "https://dexscreener.com/solana/" + res.mint,
  };
}

export function buildBaseCaughtItem(
  res: BasePreflightReport,
  meta?: { symbol?: string | null; name?: string | null; dexUrl?: string | null; caughtAt?: string },
): CaughtFeedItem | null {
  if (res.verdict !== "BLOCK") return null;
  const addrLower = res.address.toLowerCase();
  if (BASE_CANONICAL[addrLower]) return null;
  const meaningfulFlags = res.flags.filter((f) => !NOISE_FLAGS.has(f) && !f.endsWith("_UNAVAILABLE") && f !== "TOKEN_NOT_FOUND");
  if (meaningfulFlags.length === 0) return null;
  return {
    chain: "base",
    address: res.address,
    symbol: res.token.symbol ?? meta?.symbol ?? null,
    name: res.token.name ?? meta?.name ?? null,
    verdict: "BLOCK",
    riskScore: res.riskScore,
    reasons: topReasonsFromFlags(res.flags, 3),
    flags: meaningfulFlags.slice(0, 5),
    sellability: summarizeSellability(res.sellability),
    caughtAt: meta?.caughtAt ?? new Date().toISOString(),
    explorerUrl: "https://basescan.org/token/" + res.address,
    dexUrl: res.liquidity.topPair?.url ?? meta?.dexUrl ?? "https://dexscreener.com/base/" + res.address,
  };
}

/** Pure deduplication & newest-first merge helper (used in tests and DO). */
export function dedupeAndMergeFeedItems(
  existing: CaughtFeedItem[],
  incoming: CaughtFeedItem[],
  maxItems = FEED_MAX_ITEMS,
): CaughtFeedItem[] {
  const map = new Map<string, CaughtFeedItem>();
  const keyOf = (it: CaughtFeedItem) => it.chain + ":" + (it.chain === "base" ? it.address.toLowerCase() : it.address);
  for (const it of existing) map.set(keyOf(it), it);
  for (const it of incoming) {
    const k = keyOf(it);
    const prev = map.get(k);
    map.set(k, {
      ...it,
      symbol: it.symbol ?? prev?.symbol ?? null,
      name: it.name ?? prev?.name ?? null,
    });
  }
  return [...map.values()]
    .sort((a, b) => Date.parse(b.caughtAt) - Date.parse(a.caughtAt))
    .slice(0, maxItems);
}

function feedStub(env: Env) {
  return env.RATE_LIMITER?.get(env.RATE_LIMITER.idFromName(FEED_DO_NAME));
}

export async function getCaughtFeed(env: Env): Promise<CaughtFeedResponse> {
  try {
    const stub = feedStub(env);
    if (stub && typeof stub.getFeed === "function") {
      const data = await stub.getFeed(FEED_KEY);
      return {
        updatedAt: data.updatedAt ?? new Date().toISOString(),
        count: data.items.length,
        items: data.items,
      };
    }
  } catch (e) {
    console.warn("[caught-feed] read failed:", (e as Error).message);
  }
  return { updatedAt: new Date().toISOString(), count: 0, items: [] };
}

export async function recordCaughtItems(env: Env, items: CaughtFeedItem[]): Promise<void> {
  if (!items.length) return;
  try {
    const stub = feedStub(env);
    if (stub && typeof stub.upsertFeedItems === "function") {
      await stub.upsertFeedItems(items, FEED_MAX_ITEMS, FEED_KEY);
    }
  } catch (e) {
    console.warn("[caught-feed] write failed:", (e as Error).message);
  }
}

export async function recordCaughtFromSolanaPreflight(env: Env, res: PreflightResult): Promise<void> {
  const item = buildSolanaCaughtItem(res);
  if (item) await recordCaughtItems(env, [item]);
}

export async function recordCaughtFromBasePreflight(env: Env, res: BasePreflightReport): Promise<void> {
  const item = buildBaseCaughtItem(res);
  if (item) await recordCaughtItems(env, [item]);
}

interface DexProfileEntry {
  chainId?: string;
  tokenAddress?: string;
  url?: string;
  description?: string;
}

interface DexPairLite {
  baseToken?: { address?: string; name?: string; symbol?: string };
  url?: string;
}

/**
 * Scheduled scanner: pulls freshly profiled/boosted Solana + Base tokens from DexScreener,
 * runs them through Viper402's own preflight engines (using public RPCs only so paid RPC
 * quotas are untouched), and stores every real BLOCK catch into the feed.
 */
export async function scanFreshTokensForFeed(
  cfg: Config,
  env: Env,
  opts: { maxSolana?: number; maxBase?: number } = {},
): Promise<{ scanned: number; caught: number }> {
  const publicCfg = withPublicRpcs(cfg);
  const maxSolana = opts.maxSolana ?? 3;
  const maxBase = opts.maxBase ?? 4;

  const [profilesR, boostsR] = await Promise.allSettled([
    fetchJson<DexProfileEntry[]>("https://api.dexscreener.com/token-profiles/latest/v1", { signal: deadline(4000) }, "dexscreener:profiles"),
    fetchJson<DexProfileEntry[]>("https://api.dexscreener.com/token-boosts/latest/v1", { signal: deadline(4000) }, "dexscreener:boosts"),
  ]);

  const combined: DexProfileEntry[] = [
    ...(profilesR.status === "fulfilled" && Array.isArray(profilesR.value) ? profilesR.value : []),
    ...(boostsR.status === "fulfilled" && Array.isArray(boostsR.value) ? boostsR.value : []),
  ];

  const solCandidates: DexProfileEntry[] = [];
  const baseCandidates: DexProfileEntry[] = [];
  const seenSol = new Set<string>(SOL_SKIP);
  const seenBase = new Set<string>(Object.keys(BASE_CANONICAL));

  for (const entry of combined) {
    const addr = entry.tokenAddress?.trim();
    if (!addr) continue;
    if (entry.chainId === "solana" && !seenSol.has(addr) && solCandidates.length < maxSolana) {
      seenSol.add(addr);
      solCandidates.push(entry);
    } else if (entry.chainId === "base" && /^0x[0-9a-fA-F]{40}$/.test(addr)) {
      const lower = addr.toLowerCase();
      if (!seenBase.has(lower) && baseCandidates.length < maxBase) {
        seenBase.add(lower);
        baseCandidates.push(entry);
      }
    }
    if (solCandidates.length >= maxSolana && baseCandidates.length >= maxBase) break;
  }

  // If DexScreener profiles/boosts had fewer than maxBase Base tokens, pull fresh Base pools from GeckoTerminal (public, keyless)
  if (baseCandidates.length < maxBase) {
    try {
      const gt = await fetchJson<{ data?: { relationships?: { base_token?: { data?: { id?: string } } } }[] }>(
        "https://api.geckoterminal.com/api/v2/networks/base/new_pools?page=1",
        { headers: { accept: "application/json" }, signal: deadline(4000) },
        "geckoterminal:base-new-pools",
      );
      for (const pool of gt?.data ?? []) {
        const id = pool?.relationships?.base_token?.data?.id ?? "";
        const addr = id.startsWith("base_") ? id.slice(5) : "";
        if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) continue;
        const lower = addr.toLowerCase();
        if (seenBase.has(lower)) continue;
        seenBase.add(lower);
        baseCandidates.push({ chainId: "base", tokenAddress: addr, url: "https://dexscreener.com/base/" + addr });
        if (baseCandidates.length >= maxBase) break;
      }
    } catch { /* fallback is best-effort */ }
  }

  // Enrich Solana candidates with symbol/name in a single batch DexScreener call if any exist
  const solMeta = new Map<string, { symbol: string | null; name: string | null; url: string | null }>();
  if (solCandidates.length > 0) {
    try {
      const addrs = solCandidates.map((c) => c.tokenAddress!).join(",");
      const pairs = await fetchJson<DexPairLite[]>(
        "https://api.dexscreener.com/tokens/v1/solana/" + addrs,
        { signal: deadline(3500) },
        "dexscreener:sol-meta",
      );
      if (Array.isArray(pairs)) {
        for (const p of pairs) {
          const a = p.baseToken?.address;
          if (a && !solMeta.has(a)) {
            solMeta.set(a, {
              symbol: p.baseToken?.symbol ?? null,
              name: p.baseToken?.name ?? null,
              url: p.url ?? null,
            });
          }
        }
      }
    } catch { /* metadata enrichment is best-effort */ }
  }

  const caught: CaughtFeedItem[] = [];
  let scanned = 0;

  // Run Solana & Base checks with small concurrency to keep CPU/subrequests clean
  for (const entry of solCandidates) {
    scanned++;
    try {
      const res = await runPreflight(publicCfg, { mint: entry.tokenAddress!, amountSol: 0.5, side: "buy" });
      const meta = solMeta.get(entry.tokenAddress!);
      const item = buildSolanaCaughtItem(res, {
        symbol: meta?.symbol ?? null,
        name: meta?.name ?? null,
        dexUrl: meta?.url ?? entry.url ?? null,
      });
      if (item) caught.push(item);
    } catch { /* ignore individual token upstream failure */ }
  }

  for (const entry of baseCandidates) {
    scanned++;
    try {
      const res = await runBasePreflight(publicCfg, { address: entry.tokenAddress! });
      const item = buildBaseCaughtItem(res, { dexUrl: entry.url ?? null });
      if (item) caught.push(item);
    } catch { /* ignore individual token upstream failure */ }
  }

  if (caught.length > 0) {
    await recordCaughtItems(env, caught);
  }
  return { scanned, caught: caught.length };
}

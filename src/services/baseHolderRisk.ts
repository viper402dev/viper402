/**
 * POST /v1/base/holder-risk: Base (eip155:8453) ERC-20 top-holder, whale & LP concentration risk.
 * Sources (fetched in parallel):
 *   - GoPlus token_security (chain 8453: top 10, lp_holders + lock status, creator/owner %)
 *   - Honeypot.is v1 TopHolders (top 50 holders + totalSupply + isContract + alias)
 *   - DexScreener tokens/v1/base/<addr> (pair addresses to label DEX pools)
 *   - Optional Base RPC eth_getCode batch when contract status is missing
 */
import type { Config } from "../config.js";
import { BASE_CANONICAL, EVM_ADDRESS_RE, type GoPlusToken } from "./basePreflight.js";
import { baseRpcBatch } from "./baseRpc.js";
import { cacheGet, cacheKey, cacheSet } from "./cache.js";
import { fetchJson, UpstreamError } from "./upstream.js";
import { type ClusterRisk, type DeployerRisk } from "./holderRiskSignals.js";
export type { ClusterRisk, DeployerRisk } from "./holderRiskSignals.js";

const UPSTREAM_TIMEOUT_MS = 4500;
const UA = { "user-agent": "Viper402/1.6 (+https://viper402.dev)", accept: "application/json" };
const BURN_ADDRS = new Set([
  "0x0000000000000000000000000000000000000000",
  "0x000000000000000000000000000000000000dead",
  "0x0000000000000000000000000000000000000001",
]);

export class BaseHolderRiskInputError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

type HolderCategory = "burn" | "dex_pool" | "locked" | "contract" | "creator" | "owner" | "eoa";

export interface BaseHolderEntry {
  address: string;
  balance: string;
  pct: number;
  category: HolderCategory;
  label: string | null;
  isContract: boolean | null;
  isLocked: boolean;
}

export interface BaseLpHolderEntry {
  address: string;
  pct: number;
  isLocked: boolean;
  isContract: boolean | null;
  tag: string | null;
}

export interface BaseHolderRiskResult {
  chain: "base";
  address: string;
  name: string | null;
  symbol: string | null;
  verdict: "SAFE" | "CAUTION" | "BLOCK";
  riskScore: number;
  flags: string[];
  totalSupply: string | null;
  holderCount: number | null;
  concentration: {
    top1Pct: number;
    top5Pct: number;
    top10Pct: number;
    top20Pct: number;
    eoaTop1Pct: number;
    eoaTop5Pct: number;
    eoaTop10Pct: number;
    eoaTop20Pct: number;
    hhi: number;
    eoaHhi: number;
  };
  whales: {
    over1Pct: number;
    over5Pct: number;
    over10Pct: number;
    eoaOver1Pct: number;
    eoaOver5Pct: number;
    eoaOver10Pct: number;
  };
  lp: {
    holderCount: number | null;
    totalLpPct: number | null;
    lockedLpPct: number | null;
    largestUnlockedLpPct: number | null;
    topLpHolders: BaseLpHolderEntry[];
  };
  creatorPct: number | null;
  ownerPct: number | null;
  burnPct: number;
  deployerRisk: DeployerRisk;
  clusterRisk: ClusterRisk;
  holders: BaseHolderEntry[];
  sources: {
    goplus: "ok" | "not_found" | "error";
    honeypotIs: "ok" | "error";
    dexscreener: "ok" | "error";
    rpcCodeCheck: "ok" | "skipped" | "error";
  };
  cached: boolean;
  latencyMs: number;
}

interface HoneypotTopHoldersResp {
  totalSupply?: string;
  holders?: { address?: string; balance?: string; alias?: string; isContract?: boolean }[];
}

interface DexScreenerPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
}

type GoPlusResp = { code?: number; message?: string; result?: Record<string, GoPlusToken> };

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10_000) / 10_000;
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

let gpTokenCache: { value: string; exp: number; key: string } | null = null;
async function goplusHeaders(cfg: Config): Promise<Record<string, string>> {
  const creds = cfg.goplus;
  if (!creds) return UA;
  if (gpTokenCache && gpTokenCache.key === creds.appKey && gpTokenCache.exp > Date.now() + 60_000) {
    return { ...UA, authorization: gpTokenCache.value };
  }
  try {
    const time = Math.floor(Date.now() / 1000);
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(creds.appKey + time + creds.appSecret));
    const sign = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    const r = await fetchJson<{ code?: number; result?: { access_token?: string; expires_in?: number } }>(
      "https://api.gopluslabs.io/api/v1/token",
      { method: "POST", headers: { ...UA, "content-type": "application/json" }, body: JSON.stringify({ app_key: creds.appKey, sign, time }), signal: AbortSignal.timeout(2500) },
      "goplus:token",
    );
    const tok = r.result?.access_token;
    if (r.code === 1 && tok) {
      gpTokenCache = { value: tok, exp: Date.now() + Math.max(300, Math.min(r.result?.expires_in ?? 3600, 86400)) * 1000, key: creds.appKey };
      return { ...UA, authorization: tok };
    }
  } catch { /* fall back to unauthenticated */ }
  return UA;
}

async function fetchGoPlusToken(cfg: Config, addr: string): Promise<{ status: "ok" | "not_found"; data: GoPlusToken | null }> {
  const headers = await goplusHeaders(cfg);
  const run = async () => {
    const r = await fetchJson<GoPlusResp>(
      "https://api.gopluslabs.io/api/v1/token_security/8453?contract_addresses=" + addr,
      { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
      "goplus:token_security",
    );
    if (r.code !== 1) throw new UpstreamError("goplus:token_security", "code " + r.code + " " + (r.message ?? ""), r.code === 4029 ? 429 : undefined);
    const rec = r.result ?? {};
    const token = rec[addr] ?? Object.values(rec)[0] ?? null;
    return token ? { status: "ok" as const, data: token } : { status: "not_found" as const, data: null };
  };
  try {
    return await run();
  } catch (e) {
    if (e instanceof UpstreamError && e.status === 429) {
      await new Promise((r) => setTimeout(r, 350));
      return await run();
    }
    throw e;
  }
}

async function fetchHoneypotTopHolders(addr: string): Promise<HoneypotTopHoldersResp> {
  return fetchJson<HoneypotTopHoldersResp>(
    "https://api.honeypot.is/v1/TopHolders?address=" + addr + "&chainID=8453",
    { headers: UA, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
    "honeypot:TopHolders",
  );
}

async function fetchDexScreenerPairs(addr: string): Promise<DexScreenerPair[]> {
  const r = await fetchJson<DexScreenerPair[]>(
    "https://api.dexscreener.com/tokens/v1/base/" + addr,
    { headers: UA, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
    "dexscreener:tokens",
  );
  return Array.isArray(r) ? r.filter((p) => p?.chainId === "base") : [];
}

function pctFromBigInt(balanceStr: string, totalSupplyStr: string): number {
  try {
    const b = BigInt(balanceStr);
    const s = BigInt(totalSupplyStr);
    if (s <= 0n || b <= 0n) return 0;
    return Number((b * 1_000_000n) / s) / 10_000;
  } catch {
    const b = Number(balanceStr);
    const s = Number(totalSupplyStr);
    return Number.isFinite(b) && Number.isFinite(s) && s > 0 ? (b / s) * 100 : 0;
  }
}

const POOL_TAG_RE = /pool|pair|uniswap|aerodrome|pancake|sushi|velodrome|balancer|curve|kyber|lp\b|liquidity/i;
const LOCK_TAG_RE = /lock|vesting|unicrypt|pinklock|team\s*finance|sablier|hedgey|streamflow|timelock|escrow/i;

export async function runBaseHolderRisk(cfg: Config, input: unknown): Promise<BaseHolderRiskResult> {
  const started = performance.now();
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new BaseHolderRiskInputError("INVALID_REQUEST", "request body must be a JSON object with an address field");
  }
  const rawAddr = (input as { address?: unknown }).address;
  if (typeof rawAddr !== "string" || !EVM_ADDRESS_RE.test(rawAddr.trim())) {
    throw new BaseHolderRiskInputError("INVALID_ADDRESS", "address must be a 0x-prefixed 40-hex Base EVM address");
  }
  const addr = rawAddr.trim().toLowerCase();

  const ck = cacheKey("base-holder-risk", addr);
  const hit = await cacheGet<BaseHolderRiskResult>(ck);
  if (hit) return { ...hit, cached: true, latencyMs: Math.round(performance.now() - started) };

  const [gpSettled, hpSettled, dsSettled] = await Promise.allSettled([
    fetchGoPlusToken(cfg, addr),
    fetchHoneypotTopHolders(addr),
    fetchDexScreenerPairs(addr),
  ]);

  const gpStatus: "ok" | "not_found" | "error" =
    gpSettled.status === "fulfilled" ? gpSettled.value.status : "error";
  const gp = gpSettled.status === "fulfilled" ? gpSettled.value.data : null;

  const hpStatus: "ok" | "error" =
    hpSettled.status === "fulfilled" && Array.isArray(hpSettled.value?.holders) ? "ok" : "error";
  const hp = hpStatus === "ok" ? (hpSettled as PromiseFulfilledResult<HoneypotTopHoldersResp>).value : null;

  const dsStatus: "ok" | "error" = dsSettled.status === "fulfilled" ? "ok" : "error";
  const dsPairs = dsSettled.status === "fulfilled" ? dsSettled.value : [];

  if (gpStatus === "error" && hpStatus === "error") {
    throw new UpstreamError("base-holder-risk", "GoPlus and Honeypot.is TopHolders both unavailable", 502);
  }

  // Index DEX pair addresses from DexScreener
  const dexPools = new Map<string, string>();
  for (const p of dsPairs) {
    if (p.pairAddress && EVM_ADDRESS_RE.test(p.pairAddress)) {
      dexPools.set(p.pairAddress.toLowerCase(), (p.dexId ? p.dexId + " pool" : "DEX pool"));
    }
  }

  // Index GoPlus holders for enrichment
  const gpHolderMap = new Map<string, { pct: number; isContract: boolean | null; isLocked: boolean; tag: string | null; balance: string }>();
  for (const h of gp?.holders ?? []) {
    if (!h?.address) continue;
    const a = h.address.toLowerCase();
    const p = num(h.percent);
    gpHolderMap.set(a, {
      pct: p !== null ? p * 100 : 0,
      isContract: h.is_contract === 1 ? true : h.is_contract === 0 ? false : null,
      isLocked: h.is_locked === 1,
      tag: h.tag?.trim() || null,
      balance: String((h as { balance?: string }).balance ?? "0"),
    });
  }

  // Also index GoPlus LP holders as known pools if their addresses appear in token holders
  const lpHoldersRaw = gp?.lp_holders ?? [];
  const topLpHolders: BaseLpHolderEntry[] = lpHoldersRaw.slice(0, 10).map((lh) => {
    const p = num(lh.percent);
    const pct = p !== null ? round2(p * 100) : 0;
    const a = (lh.address ?? "").toLowerCase();
    const isBurn = BURN_ADDRS.has(a);
    return {
      address: a,
      pct,
      isLocked: lh.is_locked === 1 || isBurn,
      isContract: lh.is_contract === 1 ? true : lh.is_contract === 0 ? false : null,
      tag: lh.tag?.trim() || (isBurn ? "Burn address" : null),
    };
  });

  // Build merged holder list (Honeypot.is top 50 primary, GoPlus top 10 fallback)
  interface RawMerged {
    address: string;
    balance: string;
    pct: number;
    isContract: boolean | null;
    isLocked: boolean;
    label: string | null;
  }

  const mergedMap = new Map<string, RawMerged>();
  const hpSupply = hp?.totalSupply && /^\d+$/.test(hp.totalSupply) ? hp.totalSupply : null;

  if (hp && hp.holders && hp.holders.length > 0 && hpSupply) {
    for (const h of hp.holders.slice(0, 50)) {
      if (!h?.address || !EVM_ADDRESS_RE.test(h.address)) continue;
      const a = h.address.toLowerCase();
      const gpInfo = gpHolderMap.get(a);
      const pct = pctFromBigInt(String(h.balance ?? "0"), hpSupply);
      mergedMap.set(a, {
        address: a,
        balance: String(h.balance ?? "0"),
        pct,
        isContract: typeof h.isContract === "boolean" ? h.isContract : (gpInfo?.isContract ?? null),
        isLocked: gpInfo?.isLocked ?? false,
        label: dexPools.get(a) ?? gpInfo?.tag ?? (h.alias?.trim() || null),
      });
    }
  } else {
    for (const [a, g] of gpHolderMap) {
      mergedMap.set(a, {
        address: a,
        balance: g.balance,
        pct: g.pct,
        isContract: g.isContract,
        isLocked: g.isLocked,
        label: dexPools.get(a) ?? g.tag,
      });
    }
  }

  // Optional eth_getCode check if any top-10 holders have unknown isContract
  const rawList = [...mergedMap.values()].sort((a, b) => b.pct - a.pct);
  const needCode = rawList.slice(0, 10).filter((h) => h.isContract === null && !BURN_ADDRS.has(h.address) && !dexPools.has(h.address));
  let rpcCodeCheck: "ok" | "skipped" | "error" = "skipped";
  if (needCode.length > 0) {
    try {
      const { responses } = await baseRpcBatch(
        cfg,
        needCode.map((h, i) => ({ id: i + 1, method: "eth_getCode", params: [h.address, "latest"] })),
        3000,
      );
      for (let i = 0; i < needCode.length; i++) {
        const res = responses.get(i + 1)?.result;
        if (typeof res === "string") needCode[i].isContract = res !== "0x" && res !== "0x0" && res.length > 2;
      }
      rpcCodeCheck = "ok";
    } catch {
      rpcCodeCheck = "error";
    }
  }

  const creatorAddr = typeof gp?.creator_address === "string" && EVM_ADDRESS_RE.test(gp.creator_address)
    ? gp.creator_address.toLowerCase()
    : null;
  const ownerAddr = typeof gp?.owner_address === "string" && EVM_ADDRESS_RE.test(gp.owner_address) && !BURN_ADDRS.has(gp.owner_address.toLowerCase())
    ? gp.owner_address.toLowerCase()
    : null;

  const classified: BaseHolderEntry[] = rawList.map((h) => {
    let category: HolderCategory = "eoa";
    let label = h.label;
    if (BURN_ADDRS.has(h.address)) {
      category = "burn";
      label = label ?? "Burn address";
    } else if (dexPools.has(h.address) || (label && POOL_TAG_RE.test(label))) {
      category = "dex_pool";
    } else if (h.isLocked || (label && LOCK_TAG_RE.test(label))) {
      category = "locked";
    } else if (creatorAddr && h.address === creatorAddr && !h.isContract) {
      category = "creator";
      label = label ?? "Creator";
    } else if (ownerAddr && h.address === ownerAddr && !h.isContract) {
      category = "owner";
      label = label ?? "Owner";
    } else if (h.isContract === true) {
      category = "contract";
    }
    return {
      address: h.address,
      balance: h.balance,
      pct: round4(h.pct),
      category,
      label,
      isContract: h.isContract,
      isLocked: h.isLocked,
    };
  });

  const excludedCats = new Set<HolderCategory>(["burn", "dex_pool", "locked", "contract"]);
  const eoaList = classified.filter((h) => !excludedCats.has(h.category));

  const sumTop = (list: BaseHolderEntry[], n: number) =>
    round2(Math.min(100, list.slice(0, n).reduce((acc, h) => acc + h.pct, 0)));
  const calcHhi = (list: BaseHolderEntry[]) =>
    Math.round(list.reduce((acc, h) => acc + h.pct * h.pct, 0));

  const concentration = {
    top1Pct: sumTop(classified, 1),
    top5Pct: sumTop(classified, 5),
    top10Pct: sumTop(classified, 10),
    top20Pct: sumTop(classified, 20),
    eoaTop1Pct: sumTop(eoaList, 1),
    eoaTop5Pct: sumTop(eoaList, 5),
    eoaTop10Pct: sumTop(eoaList, 10),
    eoaTop20Pct: sumTop(eoaList, 20),
    hhi: calcHhi(classified),
    eoaHhi: calcHhi(eoaList),
  };

  const whales = {
    over1Pct: classified.filter((h) => h.pct >= 1).length,
    over5Pct: classified.filter((h) => h.pct >= 5).length,
    over10Pct: classified.filter((h) => h.pct >= 10).length,
    eoaOver1Pct: eoaList.filter((h) => h.pct >= 1).length,
    eoaOver5Pct: eoaList.filter((h) => h.pct >= 5).length,
    eoaOver10Pct: eoaList.filter((h) => h.pct >= 10).length,
  };

  const totalLpPct = topLpHolders.length > 0 ? round2(Math.min(100, topLpHolders.reduce((s, l) => s + l.pct, 0))) : null;
  const lockedLpPct = topLpHolders.length > 0
    ? round2(Math.min(100, topLpHolders.filter((l) => l.isLocked).reduce((s, l) => s + l.pct, 0)))
    : null;
  const unlockedLps = topLpHolders.filter((l) => !l.isLocked && !l.isContract);
  const largestUnlockedLpPct = unlockedLps.length > 0 ? round2(Math.max(...unlockedLps.map((l) => l.pct))) : (topLpHolders.length > 0 ? 0 : null);

  const creatorPctRaw = num(gp?.creator_percent);
  const creatorPct = creatorPctRaw !== null ? round2(creatorPctRaw * 100) : null;
  const ownerPctRaw = num(gp?.owner_percent);
  const ownerPct = ownerPctRaw !== null ? round2(ownerPctRaw * 100) : null;
  const burnPct = round2(classified.filter((h) => h.category === "burn").reduce((s, h) => s + h.pct, 0));

  const canonical = BASE_CANONICAL[addr];
  const flags: string[] = [];
  let risk = 0;

  if (canonical) {
    flags.push("BASE_CANONICAL_TOKEN");
  } else {
    if (concentration.eoaTop1Pct >= 20) { flags.push("SINGLE_WHALE_DOMINANCE"); risk += 35; }
    else if (concentration.eoaTop1Pct >= 10) { flags.push("TOP1_EOA_CONCENTRATED"); risk += 18; }

    if (concentration.eoaTop10Pct >= 60) { flags.push("EOA_TOP10_CRITICAL"); risk += 35; }
    else if (concentration.eoaTop10Pct >= 40) { flags.push("EOA_TOP10_HIGH"); risk += 20; }
    else if (concentration.eoaTop10Pct >= 25) { flags.push("EOA_TOP10_ELEVATED"); risk += 10; }

    if (creatorPct !== null && creatorPct >= 10) { flags.push("CREATOR_HOLDS_HIGH_SHARE"); risk += 25; }
    else if (creatorPct !== null && creatorPct >= 5) { flags.push("CREATOR_HOLDS_SHARE"); risk += 12; }

    if (ownerPct !== null && ownerPct >= 10) { flags.push("OWNER_HOLDS_HIGH_SHARE"); risk += 25; }

    if (largestUnlockedLpPct !== null && largestUnlockedLpPct >= 50) { flags.push("UNLOCKED_LP_RUG_RISK"); risk += 30; }
    else if (largestUnlockedLpPct !== null && largestUnlockedLpPct >= 20) { flags.push("UNLOCKED_LP_ELEVATED"); risk += 15; }

    if (whales.eoaOver5Pct >= 3) { flags.push("MULTIPLE_WHALES_OVER_5PCT"); risk += 12; }
  }

  // ---- deployer & cluster/bundle signals (1:1 parity with Solana /v1/holder-risk) ----
  const deployerFlags: string[] = [];
  const clusterFlags: string[] = [];
  const ruggedFlag = gp?.is_honeypot === "1" || gp?.cannot_sell_all === "1" || gp?.selfdestruct === "1";
  const hiddenOrReclaimableOwner =
    gp?.hidden_owner === "1" || gp?.can_take_back_ownership === "1" || gp?.owner_change_balance === "1";

  const launchpadMatch = dsPairs
    .map((p) => p.dexId?.toLowerCase() ?? "")
    .find((d) => /clanker|virtuals|zora|fomo|wow/i.test(d));

  const priorRugCount = num(gp?.honeypot_with_same_creator);
  if (!canonical) {
    if (ruggedFlag) { deployerFlags.push("HONEYPOT_OR_RUG_CONTRACT"); flags.push("HONEYPOT_OR_RUG_CONTRACT"); risk += 30; }
    if (hiddenOrReclaimableOwner) { deployerFlags.push("HIDDEN_OR_RECLAIMABLE_OWNER"); flags.push("HIDDEN_OR_RECLAIMABLE_OWNER"); risk += 20; }
    if (priorRugCount !== null && priorRugCount > 0) { deployerFlags.push("SERIAL_RUG_DEPLOYER"); flags.push("SERIAL_RUG_DEPLOYER"); risk += 25; }
    if (flags.includes("CREATOR_HOLDS_HIGH_SHARE")) deployerFlags.push("CREATOR_HOLDS_HIGH_SHARE");
    else if (flags.includes("CREATOR_HOLDS_SHARE")) deployerFlags.push("CREATOR_HOLDS_SHARE");
    if (flags.includes("OWNER_HOLDS_HIGH_SHARE")) deployerFlags.push("OWNER_HOLDS_HIGH_SHARE");
  }

  const deployerRisk: DeployerRisk = {
    deployerAddress: creatorAddr,
    deployerPct: creatorPct,
    ownerAddress: ownerAddr,
    ownerPct,
    priorTokensDeployed: priorRugCount !== null ? Math.round(priorRugCount) : null,
    ruggedFlag,
    hiddenOrReclaimableOwner,
    launchpad: launchpadMatch ?? null,
    flags: deployerFlags,
    source: gpStatus === "ok" ? "goplus" : "unavailable",
  };

  // Detect sniper/bundle equal-balance EOA clusters (3+ EOAs >= 1% within 5% relative size)
  const significantEoas = eoaList.filter((h) => h.pct >= 1);
  const sniperGroups: BaseHolderEntry[][] = [];
  const used = new Set<string>();
  for (let i = 0; i < significantEoas.length; i++) {
    const anchor = significantEoas[i]!;
    if (used.has(anchor.address)) continue;
    const grp = [anchor];
    for (let j = i + 1; j < significantEoas.length; j++) {
      const cand = significantEoas[j]!;
      if (used.has(cand.address)) continue;
      if (Math.abs(cand.pct - anchor.pct) / anchor.pct <= 0.05) grp.push(cand);
    }
    if (grp.length >= 3) {
      sniperGroups.push(grp);
      for (const g of grp) used.add(g.address);
    }
  }

  const distinctCreatorOwner = Boolean(creatorAddr && ownerAddr && creatorAddr !== ownerAddr);
  const creatorOwnerCombinedPct =
    distinctCreatorOwner && (creatorPct ?? 0) + (ownerPct ?? 0) >= 15
      ? round2(Math.min(100, (creatorPct ?? 0) + (ownerPct ?? 0)))
      : null;

  const isInDex = gp?.is_in_dex === "1" || dsPairs.length > 0;
  const groupPcts = sniperGroups.map((g) => round2(Math.min(100, g.reduce((s, h) => s + h.pct, 0))));
  if (creatorOwnerCombinedPct !== null) groupPcts.push(creatorOwnerCombinedPct);

  const networkCount = groupPcts.length;
  const insiderAccountCount =
    sniperGroups.reduce((s, g) => s + g.length, 0) + (creatorOwnerCombinedPct !== null ? 2 : 0);
  const clusteredSupplyPct = groupPcts.length > 0 ? round2(Math.min(100, groupPcts.reduce((s, p) => s + p, 0))) : null;
  const largestClusterPct = groupPcts.length > 0 ? round2(Math.max(...groupPcts)) : null;

  if (!canonical) {
    if (sniperGroups.length > 0) { clusterFlags.push("SNIPER_BUNDLE_PATTERN"); flags.push("SNIPER_BUNDLE_PATTERN"); risk += 18; }
    if (creatorOwnerCombinedPct !== null) { clusterFlags.push("DEPLOYER_OWNER_CLUSTER"); flags.push("DEPLOYER_OWNER_CLUSTER"); risk += 15; }
    if (gp?.is_in_dex === "0" && dsPairs.length === 0) { clusterFlags.push("NOT_IN_DEX"); flags.push("NOT_IN_DEX"); risk += 15; }
    if (flags.includes("UNLOCKED_LP_RUG_RISK")) clusterFlags.push("UNLOCKED_LP_RUG_RISK");
    else if (flags.includes("UNLOCKED_LP_ELEVATED")) clusterFlags.push("UNLOCKED_LP_ELEVATED");
  }

  const clusterRisk: ClusterRisk = {
    detected: networkCount > 0 || (gp?.is_in_dex === "0" && dsPairs.length === 0),
    networkCount,
    insiderAccountCount,
    clusteredSupplyPct,
    largestClusterPct,
    lpLockedPct: lockedLpPct,
    flags: clusterFlags,
    source: gpStatus === "ok" ? "goplus" : (hpStatus === "ok" ? "heuristic" : "unavailable"),
  };

  if (gpStatus === "error" || hpStatus === "error") {
    flags.push("PARTIAL_SOURCE_COVERAGE");
    risk += 8;
  }

  const riskScore = Math.min(100, Math.max(0, Math.round(risk)));
  const verdict: "SAFE" | "CAUTION" | "BLOCK" = canonical
    ? "SAFE"
    : riskScore >= 60 || flags.includes("SINGLE_WHALE_DOMINANCE") && flags.includes("EOA_TOP10_CRITICAL")
      ? "BLOCK"
      : riskScore >= 25
        ? "CAUTION"
        : "SAFE";

  const holderCountNum = num(gp?.holder_count);
  const lpHolderCountNum = num(gp?.lp_holder_count);
  const dsBaseToken = dsPairs.find((p) => p.baseToken?.address?.toLowerCase() === addr)?.baseToken;

  const result: BaseHolderRiskResult = {
    chain: "base",
    address: addr,
    name: gp?.token_name?.trim() || dsBaseToken?.name?.trim() || null,
    symbol: gp?.token_symbol?.trim() || dsBaseToken?.symbol?.trim() || canonical?.symbol || null,
    verdict,
    riskScore,
    flags,
    totalSupply: gp?.total_supply ?? hpSupply ?? null,
    holderCount: holderCountNum !== null ? Math.round(holderCountNum) : null,
    concentration,
    whales,
    lp: {
      holderCount: lpHolderCountNum !== null ? Math.round(lpHolderCountNum) : (topLpHolders.length || null),
      totalLpPct,
      lockedLpPct,
      largestUnlockedLpPct,
      topLpHolders,
    },
    creatorPct,
    ownerPct,
    burnPct,
    deployerRisk,
    clusterRisk,
    holders: classified.slice(0, 20),
    sources: {
      goplus: gpStatus,
      honeypotIs: hpStatus,
      dexscreener: dsStatus,
      rpcCodeCheck,
    },
    cached: false,
    latencyMs: Math.round(performance.now() - started),
  };

  if (gpStatus !== "error" && hpStatus !== "error") {
    await cacheSet(ck, result, cfg.cacheTtlSeconds);
  }
  return result;
}

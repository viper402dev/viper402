import { z } from "zod";
import { address as solAddress, isAddress, isOffCurveAddress } from "@solana/kit";
import type { Config } from "../config.js";
import { cacheGet, cacheKey, cacheSet } from "./cache.js";
import { deadline, rpc } from "./upstream.js";
import { SOL_MINT, VERIFIED_LST_MINT_AUTHORITIES } from "./preflight.js";
import { emptyClusterRisk, emptyDeployerRisk, type ClusterRisk, type DeployerRisk } from "./holderRiskSignals.js";
export type { ClusterRisk, DeployerRisk } from "./holderRiskSignals.js";

/**
 * POST /v1/holder-risk: top-holder, whale and LP concentration for a Solana SPL / Token-2022 mint.
 * RPC budget: 3 sequential round trips, 4 JSON-RPC requests total:
 *   1) getAccountInfo(mint, jsonParsed) [supply, decimals, authorities] + getTokenLargestAccounts(mint), in parallel
 *   2) getMultipleAccounts(top-20 token accounts, jsonParsed) -> each account's owner wallet / PDA
 *   3) getMultipleAccounts(unique owners, dataSlice 0) -> the program that owns each owner + executable bit
 * The mint's jsonParsed account already carries supply + decimals, so a separate getTokenSupply is not needed.
 */

export const HolderRiskRequest = z.object({
  mint: z
    .string({ error: "mint is required (base58 Solana mint address)" })
    .trim()
    .refine((m) => isAddress(m), "mint must be a valid base58 Solana address (32 bytes)"),
});
export type HolderRiskInput = z.input<typeof HolderRiskRequest>;

export type HolderRiskVerdict = "SAFE" | "CAUTION" | "BLOCK";
export type HolderKind = "lp" | "program" | "treasury" | "multisig" | "pda" | "eoa";
export type HolderCategory = "lp" | "vesting" | "staking" | "governance" | "bridge" | "multisig" | "treasury" | "protocol";

export interface ExcludedHolding {
  tokenAccount: string;
  owner: string | null;
  pct: number;
  category: HolderCategory;
  label: string;
  source?: string;
}

export interface HolderRow {
  tokenAccount: string;
  owner: string | null;
  uiAmount: number;
  pct: number;
  isPoolOrProgram: boolean;
  label: string | null;
}

export interface HolderRiskResult {
  mint: string;
  verdict: HolderRiskVerdict;
  riskScore: number;
  flags: string[];
  tokenProgram: "spl-token" | "token-2022";
  mintAuthority: string | null;
  freezeAuthority: string | null;
  supply: { raw: string; uiAmount: number; decimals: number };
  concentration: {
    top1Pct: number | null;
    top5Pct: number | null;
    top10Pct: number | null;
    top20Pct: number | null;
    top1EoaPct: number | null;
    top5EoaPct: number | null;
    top10EoaPct: number | null;
    hhiEoa: number | null;
  };
  whales: { eoaOver2Pct: number; eoaOver5Pct: number; eoaOver10Pct: number };
  lp: { detectedInTop20: number; totalLpPct: number; accounts: { tokenAccount: string; owner: string | null; label: string; pct: number }[] };
  knownHoldings?: { totalPct: number; accounts: ExcludedHolding[] };
  deployerRisk: DeployerRisk;
  clusterRisk: ClusterRisk;
  topHolders: HolderRow[];
  holdersAnalyzed: number;
  /**
   * Where the top-holder list came from: "rpc" (getTokenLargestAccounts on the configured Solana RPC, default)
   * or "rugcheck" (graceful fallback to the RugCheck report's topHolders when the Solana RPC failed, e.g. the
   * free-tier public RPC blocking getTokenLargestAccounts). Absent on results cached before v1.6.1.
   */
  holdersSource?: "rpc" | "rugcheck";
  cached: boolean;
  latencyMs: number;
}

const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/** Stablecoins whose mint + freeze authority are an expected issuer control. */
const ISSUER_STABLECOINS = new Set([
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", // USDC
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB", // USDT
  "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo", // PYUSD
  "USDSwr9ApdHk5bvJKMjzff41FfuX8bSxdKcR81vTwcA",  // USDS
]);

/** Programs whose accounts (PDAs) hold pool / bonding-curve liquidity. Owner wallet owned by one of these => LP. */
export const LP_PROGRAMS: Record<string, string> = {
  "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8": "Raydium AMM v4",
  "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C": "Raydium CPMM",
  "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK": "Raydium CLMM",
  "5quBtoiQqxF9Jv6KYKctB59NT3gtJD2Y65kdnB1Uev3h": "Raydium Stable AMM",
  "LanMV9sAd7wArD4vJFi2qDdfnVhFxYSUg6eADduJ3uj": "Raydium LaunchLab",
  "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc": "Orca Whirlpool",
  "9W959DqEETiGZocYWCQPaJ6sBmUzgfxXfqGeTEdp3aQP": "Orca Token Swap v2",
  "DjVE6JNiYqPL2QXyCUUh8rNjHrbz9hXHNYt99MQ59qw1": "Orca Token Swap v1",
  "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo": "Meteora DLMM",
  "Eo7WjKq67rjJQSZxS6z3YkapzY3eMj6Xy8X5EQVn5UaB": "Meteora Pools (DAMM v1)",
  "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG": "Meteora DAMM v2",
  "dbcij3LWUppWqq96dh6gJWwBifmcGfLSB5D4DuSMaqN": "Meteora Dynamic Bonding Curve",
  "24Uqj9JCLxUeoC3hGfh5W3s9FM9uCHDS2SG3LYwBpyTi": "Meteora Vault",
  "6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P": "Pump.fun bonding curve",
  "pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA": "PumpSwap AMM",
  "MoonCVVNZFSYkqNXP6bxHLPL6QQJiMagDL3qcqUQTrG": "Moonshot bonding curve",
  "2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c": "Lifinity v2",
  "PhoeNiXZ8ByJGLkxNfZRnkUfjvmuYqLR89jjFHGqdXY": "Phoenix",
  "opnb2LAfJYbRMAHHvqjCwQxanZn7ReEHp1k81EohpZb": "OpenBook v2",
  "srmqPvymJeFKQ4zGQed1GFppgkRHL9kaELCbyksJtPX": "OpenBook / Serum",
  "6LtLpnUFNByNXLyCoK9wA2MykKAmQNZKBdY8s47dehDc": "Kamino Liquidity",
  "5ocnV1qiCgaQR8Jb8xWnVbApfaygJ8tNoZfgPwsgx9kx": "Sanctum Infinity",
};

/** Non-LP protocol programs (lending, staking, perps, vesting, bridges, aggregators). Excluded from EOA metrics. */
export const PROTOCOL_PROGRAMS: Record<string, string> = {
  "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4": "Jupiter Aggregator",
  "j1o2qRpjcyUwEvwtcfhEQefh773ZgjxcVRry7LDqg5X": "Jupiter Limit Order",
  "DCA265Vj8a9CEuX1eb1LWRnDT7uK6q1xMipnNyatn23M": "Jupiter DCA",
  "PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu": "Jupiter Perps",
  "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn": "Jupiter Lock (vesting)",
  "voTpe3tHQ7AjQHMapgSue2HJFAh2cGsdokqN3XqmVSj": "Jupiter Governance (vote escrow)",
  "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD": "Kamino Lend",
  "MFv2hWf31Z9kbCa1snEPYctwafyhdvnV7FZnsebVacA": "marginfi",
  "So1endDq2YkqhipRh3WViPa8hdiSpxWy6z3Z6tMCpAo": "Solend / Save",
  "dRiftyHA39MWEi3m9aunc5MzRF1JYuBsbn6VPcn33UH": "Drift",
  "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD": "Marinade",
  "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy": "SPL Stake Pool (Jito / others)",
  "SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY": "Sanctum SPL Stake Pool",
  "SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn": "Sanctum Multi-Validator Stake Pool",
  "wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb": "Wormhole Token Bridge",
  "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth": "Wormhole Core",
  "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m": "Streamflow (vesting)",
  "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf": "Squads v4",
};

/** Category classification for known PROTOCOL_PROGRAMS (used for separate disclosure in preflight & holder-risk). */
export const PROTOCOL_PROGRAM_CATEGORIES: Record<string, HolderCategory> = {
  "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn": "vesting",
  "strmRqUCoQUgGUan5YhzUZa6KqdzwX5L6FpUxfmKg5m": "vesting",
  "voTpe3tHQ7AjQHMapgSue2HJFAh2cGsdokqN3XqmVSj": "governance",
  "MarBmsSgKXdrN1egZf5sqe1TMai9K1rChYNDJgjq7aD": "staking",
  "SPoo1Ku8WFXoNDMHPsrGSTSG1Y47rzgn41SLUNakuHy": "staking",
  "SP12tWFxD9oJsVWNavTTBZvMbA6gkAmxtVgxdqvyvhY": "staking",
  "SPMBzsVUuoHA4Jm6KunbsotaahvVikZs1JyTW6iJvbn": "staking",
  "wormDTUJ6AWPNvk59vGQbDvGJmqbDTdgWgAqcLBCgUb": "bridge",
  "worm2ZoG2kUd4vFXhvjh93UUH596ayRfgQ2MgjNMTth": "bridge",
  "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf": "multisig",
};

export interface KnownWalletEntry {
  label: string;
  kind: "lp" | "program" | "treasury" | "multisig";
  category: HolderCategory;
  /** Optional mint scope: when set, this wallet is only treated as known treasury/multisig for that mint. */
  mint?: string;
  /** Public reference confirming the wallet's role. */
  source?: string;
}

const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const JUP_ACCOUNTABILITY_URL = "https://discuss.jup.ag/t/jup-minting-and-accountability/464";

/** Well-known pool / protocol authority wallets and project-published treasury/multisig wallets. */
export const KNOWN_WALLETS: Record<string, KnownWalletEntry> = {
  "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1": { label: "Raydium Authority V4", kind: "lp", category: "lp" },
  "GpMZbSM2GgvTKHJirzeGfMFoaZ8UR2X7F4v8vHTvxFbL": { label: "Raydium CPMM Authority", kind: "lp", category: "lp" },
  "WLHv2UAZm6z4KyaaELi5pjdbJh6RESMva1Rnn8pJVVh": { label: "Raydium LaunchLab Authority", kind: "lp", category: "lp" },
  "GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMJ": { label: "Wormhole Custody Authority", kind: "program", category: "bridge" },
  // Official Jupiter $JUP distribution multisigs (4-of-7), published by Jupiter Research
  "EXJHiMkj6NRFDfhWBMKccHNwdSpCT7tdvQeRf87yHm6T": { label: "Jupiter Community Cold Multisig (4/7)", kind: "multisig", category: "multisig", mint: JUP_MINT, source: JUP_ACCOUNTABILITY_URL },
  "61aq585V8cR2sZBeawJFt2NPqmN7zDi1sws4KLs5xHXV": { label: "Jupiter Team Cold Multisig (4/7)", kind: "multisig", category: "multisig", mint: JUP_MINT, source: JUP_ACCOUNTABILITY_URL },
  "FVhQ3QHvXudWSdGix2sdcG47YmrmUxRhf3KCBmiKfekf": { label: "Jupiter Community Hot Multisig (4/7)", kind: "multisig", category: "multisig", mint: JUP_MINT, source: JUP_ACCOUNTABILITY_URL },
  "CbU4oSFCk8SVgW23NLvb5BwctvWcZZHfxRD6HudP8gAo": { label: "Jupiter Team Hot Multisig (4/7)", kind: "multisig", category: "multisig", mint: JUP_MINT, source: JUP_ACCOUNTABILITY_URL },
};

export interface RugCheckKnownAccount {
  name?: string;
  type?: string;
}

/**
 * Fallback-only refinement: when a holder was classified as a plain EOA / unrecognized PDA (owner program unknown),
 * use RugCheck's knownAccounts labels (keyed by owner wallet or token account) to recognize AMM pools and lockers.
 */
export function classifyWithKnownAccounts(
  h: ClassifiedHolder,
  known: Record<string, RugCheckKnownAccount> | null,
  _mint?: string,
): ClassifiedHolder {
  if (!known) return h;
  if (h.kind !== "eoa" && !(h.kind === "pda" && (h.label ?? "").includes("unrecognized"))) return h;
  const k = (h.owner ? known[h.owner] : undefined) ?? known[h.tokenAccount];
  if (!k || typeof k !== "object") return h;
  const type = String(k.type ?? "").toUpperCase();
  const name = typeof k.name === "string" && k.name.trim() ? k.name.trim() : null;
  if (type === "AMM") return { ...h, kind: "lp", category: "lp", label: name ?? "AMM pool" };
  if (type === "LOCKER") return { ...h, kind: "program", category: "vesting", label: name ?? "Locker" };
  return h;
}

export interface RawHolder { tokenAccount: string; amount: bigint; owner: string | null; ownerProgram: string | null; ownerExecutable: boolean; }
export interface ClassifiedHolder extends RawHolder { kind: HolderKind; category: HolderCategory | null; label: string | null; source?: string; }

function safeOffCurve(addr: string): boolean {
  try { return isOffCurveAddress(solAddress(addr)); } catch { return false; }
}

/** Classify a holder by its owner wallet: known LP / treasury / multisig / protocol wallet, owner-program match, executable, off-curve PDA, else EOA. */
export function classifyHolder(h: RawHolder, mint?: string): ClassifiedHolder {
  const o = h.owner;
  if (!o) return { ...h, kind: "eoa", category: null, label: null };
  const known = KNOWN_WALLETS[o];
  if (known && (!known.mint || !mint || known.mint === mint)) {
    return { ...h, kind: known.kind, category: known.category, label: known.label, ...(known.source ? { source: known.source } : {}) };
  }
  if (LP_PROGRAMS[o]) return { ...h, kind: "lp", category: "lp", label: LP_PROGRAMS[o] };
  if (PROTOCOL_PROGRAMS[o]) return { ...h, kind: "program", category: PROTOCOL_PROGRAM_CATEGORIES[o] ?? "protocol", label: PROTOCOL_PROGRAMS[o] };
  const prog = h.ownerProgram;
  if (prog && LP_PROGRAMS[prog]) return { ...h, kind: "lp", category: "lp", label: LP_PROGRAMS[prog] };
  if (prog && PROTOCOL_PROGRAMS[prog]) return { ...h, kind: "program", category: PROTOCOL_PROGRAM_CATEGORIES[prog] ?? "protocol", label: PROTOCOL_PROGRAMS[prog] };
  if (h.ownerExecutable) return { ...h, kind: "program", category: "protocol", label: "Program account" };
  if (safeOffCurve(o)) {
    // Owner is a PDA (no private key). If it holds data for a program we don't know, it's program-controlled.
    const label = prog && prog !== SYSTEM_PROGRAM ? "Program PDA (unrecognized program)" : "PDA (unrecognized)";
    return { ...h, kind: "pda", category: null, label };
  }
  return { ...h, kind: "eoa", category: null, label: null };
}

const pctOf = (amount: bigint, total: bigint) => (total > 0n ? Number((amount * 1_000_000n) / total) / 10_000 : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;
const sum = (xs: bigint[]) => xs.reduce((s, x) => s + x, 0n);

export interface RugCheckInsiderNetwork {
  id?: string;
  size?: number;
  activeAccounts?: number;
  type?: string;
  tokenAmount?: number | string;
  currentHolding?: number | string;
}

export interface RugCheckEnrichment {
  creator: string | null;
  creatorBalanceRaw: bigint | null;
  creatorTokensCount: number | null;
  graphInsidersDetected: number;
  insiderNetworks: RugCheckInsiderNetwork[];
  rugged: boolean;
  launchpad: string | null;
  lpLockedPct: number | null;
  riskNames: string[];
  /** Top holders from the same report (used as a fallback when the Solana RPC cannot list largest accounts). */
  topHolders: RugCheckTopHolder[];
  /** token.supply / token.decimals from the report, when present. */
  tokenSupplyRaw: bigint | null;
  tokenDecimals: number | null;
  tokenProgram: string | null;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  knownAccounts: Record<string, RugCheckKnownAccount>;
}

export interface RugCheckTopHolder {
  address?: string | null;
  owner?: string | null;
  amount?: number | string | null;
  decimals?: number | null;
  uiAmountString?: string | null;
  pct?: number | null;
  insider?: boolean | null;
}

export interface AnalyzeInput {
  mint: string;
  supplyRaw: bigint;
  decimals: number;
  mintAuthority: string | null;
  freezeAuthority: string | null;
  tokenProgram: "spl-token" | "token-2022";
  holders: RawHolder[];
  ownerResolutionPartial?: boolean;
  rugcheck?: RugCheckEnrichment | null;
  holdersSource?: "rpc" | "rugcheck";
  /** RugCheck knownAccounts (pool / locker labels), used to classify holders when owner programs were not resolved on-chain. */
  knownAccounts?: Record<string, RugCheckKnownAccount> | null;
}

/** Deterministic metrics + scoring (pure; unit-tested). */
export function analyzeHolders(inp: AnalyzeInput): Omit<HolderRiskResult, "cached" | "latencyMs"> {
  const flags: string[] = [];
  const hard: string[] = [];
  let score = 0;
  const { mint, supplyRaw: total, decimals } = inp;

  // ---- authorities ----
  const lst = VERIFIED_LST_MINT_AUTHORITIES[mint];
  const isIssuer = ISSUER_STABLECOINS.has(mint);
  if (inp.mintAuthority) {
    if (lst && inp.mintAuthority === lst.mintAuthority) flags.push("VERIFIED_LST_MINT");
    else if (isIssuer) flags.push("MINT_AUTHORITY_ISSUER");
    else { flags.push("MINT_AUTHORITY_ACTIVE"); score += 20; if (lst) flags.push("LST_MINT_AUTHORITY_MISMATCH"); }
  }
  if (inp.freezeAuthority) {
    if (isIssuer) flags.push("FREEZE_AUTHORITY_ISSUER");
    else { flags.push("FREEZE_AUTHORITY_ACTIVE"); score += 20; }
  }

  const classified = inp.holders
    .map((h) => classifyWithKnownAccounts(classifyHolder(h, mint), inp.knownAccounts ?? null, mint))
    .sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0));
  const div = 10 ** decimals;
  const ui = (amt: bigint) => Number(amt) / div;
  const topHolders: HolderRow[] = classified.slice(0, 10).map((h) => ({
    tokenAccount: h.tokenAccount,
    owner: h.owner,
    uiAmount: ui(h.amount),
    pct: round2(pctOf(h.amount, total)),
    isPoolOrProgram: h.kind !== "eoa",
    label: h.label,
  }));
  const supply = { raw: total.toString(), uiAmount: ui(total), decimals };
  const lpAccts = classified.filter((h) => h.kind === "lp");
  const emptyConc = { top1Pct: null, top5Pct: null, top10Pct: null, top20Pct: null, top1EoaPct: null, top5EoaPct: null, top10EoaPct: null, hhiEoa: null };
  const base = {
    mint,
    tokenProgram: inp.tokenProgram,
    mintAuthority: inp.mintAuthority,
    freezeAuthority: inp.freezeAuthority,
    supply,
    holdersAnalyzed: classified.length,
  };

  if (mint === SOL_MINT) {
    // Native mint (wSOL) reports supply 0 by design; there is no issuer or holder-rug risk to score.
    return {
      ...base,
      verdict: "SAFE",
      riskScore: 0,
      flags: ["NATIVE_SOL_MINT"],
      concentration: emptyConc,
      whales: { eoaOver2Pct: 0, eoaOver5Pct: 0, eoaOver10Pct: 0 },
      lp: { detectedInTop20: lpAccts.length, totalLpPct: 0, accounts: lpAccts.map((h) => ({ tokenAccount: h.tokenAccount, owner: h.owner, label: h.label ?? "LP", pct: 0 })) },
      deployerRisk: emptyDeployerRisk("onchain"),
      clusterRisk: emptyClusterRisk("unavailable"),
      topHolders: topHolders.map((t) => ({ ...t, pct: 0 })),
      holdersSource: inp.holdersSource ?? "rpc",
    };
  }
  if (total === 0n) {
    hard.push("ZERO_SUPPLY");
    return {
      ...base,
      verdict: "BLOCK",
      riskScore: 100,
      flags: [...hard, ...flags],
      concentration: emptyConc,
      whales: { eoaOver2Pct: 0, eoaOver5Pct: 0, eoaOver10Pct: 0 },
      lp: { detectedInTop20: lpAccts.length, totalLpPct: 0, accounts: [] },
      deployerRisk: emptyDeployerRisk("onchain"),
      clusterRisk: emptyClusterRisk("unavailable"),
      topHolders,
      holdersSource: inp.holdersSource ?? "rpc",
    };
  }

  const amounts = classified.map((h) => h.amount);
  const eoa = classified.filter((h) => h.kind === "eoa");
  const eoaAmts = eoa.map((h) => h.amount);
  const topPct = (xs: bigint[], n: number) => round2(pctOf(sum(xs.slice(0, n)), total));
  const eoaPcts = eoaAmts.map((a) => pctOf(a, total));
  const concentration = {
    top1Pct: topPct(amounts, 1),
    top5Pct: topPct(amounts, 5),
    top10Pct: topPct(amounts, 10),
    top20Pct: topPct(amounts, 20),
    top1EoaPct: topPct(eoaAmts, 1),
    top5EoaPct: topPct(eoaAmts, 5),
    top10EoaPct: topPct(eoaAmts, 10),
    hhiEoa: Math.round(eoaPcts.reduce((s, p) => s + p * p, 0)),
  };
  const whales = {
    eoaOver2Pct: eoaPcts.filter((p) => p > 2).length,
    eoaOver5Pct: eoaPcts.filter((p) => p > 5).length,
    eoaOver10Pct: eoaPcts.filter((p) => p > 10).length,
  };
  const lp = {
    detectedInTop20: lpAccts.length,
    totalLpPct: round2(pctOf(sum(lpAccts.map((h) => h.amount)), total)),
    accounts: lpAccts.map((h) => ({ tokenAccount: h.tokenAccount, owner: h.owner, label: h.label ?? "LP", pct: round2(pctOf(h.amount, total)) })),
  };
  const nonLpKnown = classified.filter((h) => h.kind === "program" || h.kind === "treasury" || h.kind === "multisig");
  const knownHoldings = {
    totalPct: round2(pctOf(sum(nonLpKnown.map((h) => h.amount)), total)),
    accounts: nonLpKnown.map((h) => ({
      tokenAccount: h.tokenAccount,
      owner: h.owner,
      pct: round2(pctOf(h.amount, total)),
      category: h.category ?? "protocol",
      label: h.label ?? "Protocol account",
      ...(h.source ? { source: h.source } : {}),
    })),
  };

  // ---- holder scoring (EOA-only, so DEX pools / protocol vaults aren't treated as whales) ----
  const top1 = concentration.top1EoaPct;
  if (top1 > 50) { hard.push("SINGLE_EOA_OVER_50PCT"); }
  else if (top1 > 25) { flags.push("SINGLE_EOA_OVER_25PCT"); score += 40; }
  else if (top1 > 10) { flags.push("SINGLE_EOA_OVER_10PCT"); score += 20; }
  if (concentration.top5EoaPct > 70) { flags.push("EXTREME_TOP5_EOA_CONCENTRATION"); score += 30; }
  if (concentration.top10EoaPct > 50) { flags.push("HIGH_TOP10_EOA_CONCENTRATION"); score += 20; }
  else if (concentration.top10EoaPct > 30) { flags.push("ELEVATED_TOP10_EOA_CONCENTRATION"); score += 10; }
  if (whales.eoaOver5Pct >= 3) { flags.push("MULTIPLE_WHALES_OVER_5PCT"); score += 10; }
  const bigPda = classified.find((h) => h.kind === "pda" && pctOf(h.amount, total) > 10);
  if (bigPda) { flags.push("LARGE_UNRECOGNIZED_PDA_HOLDER"); score += 10; }
  // Unrecognized PDAs (e.g. multisig / treasury / lock vaults) are excluded from EOA metrics, but a large
  // combined share is still controlled supply, so surface it.
  const pdaPct = pctOf(sum(classified.filter((h) => h.kind === "pda").map((h) => h.amount)), total);
  if (pdaPct > 40) { flags.push("HIGH_UNRECOGNIZED_PDA_CONCENTRATION"); score += 15; }
  if (lp.detectedInTop20 === 0 && !lst && !isIssuer) { flags.push("NO_RECOGNIZED_LP_IN_TOP20"); score += 10; }
  else if (lp.detectedInTop20 > 0) flags.push("LP_DETECTED");
  // ---- deployer & insider cluster signals (RugCheck enrichment + on-chain authorities) ----
  const rc = inp.rugcheck ?? null;
  const deployerFlags: string[] = [];
  const clusterFlags: string[] = [];

  const creatorAddr = rc?.creator ?? null;
  let deployerPct: number | null = null;
  if (rc?.creatorBalanceRaw !== null && rc?.creatorBalanceRaw !== undefined && total > 0n) {
    deployerPct = round2(Math.min(100, pctOf(rc.creatorBalanceRaw, total)));
  }
  if (creatorAddr) {
    const matchedCreatorAmt = sum(classified.filter((h) => h.owner === creatorAddr).map((h) => h.amount));
    if (matchedCreatorAmt > 0n) {
      const onchainCreatorPct = round2(Math.min(100, pctOf(matchedCreatorAmt, total)));
      deployerPct = deployerPct === null ? onchainCreatorPct : Math.max(deployerPct, onchainCreatorPct);
    }
  }
  const activeOwnerAddr = inp.mintAuthority ?? inp.freezeAuthority ?? null;
  let ownerPct: number | null = null;
  if (activeOwnerAddr) {
    const matchedOwnerAmt = sum(classified.filter((h) => h.owner === activeOwnerAddr).map((h) => h.amount));
    if (matchedOwnerAmt > 0n) ownerPct = round2(Math.min(100, pctOf(matchedOwnerAmt, total)));
  }
  const hiddenOrReclaimableOwner = Boolean(inp.mintAuthority && !lst && !isIssuer);
  const ruggedFlag = Boolean(rc?.rugged);
  const priorTokensDeployed = rc ? rc.creatorTokensCount : null;

  if (!isIssuer) {
    if (ruggedFlag) { deployerFlags.push("RUGCHECK_RUGGED"); hard.push("RUGCHECK_RUGGED"); }
    if (deployerPct !== null && deployerPct >= 20) { deployerFlags.push("DEPLOYER_HOLDING_CRITICAL"); score += 25; }
    else if (deployerPct !== null && deployerPct >= 5) { deployerFlags.push("DEPLOYER_HOLDING_HIGH"); score += 12; }
    if (priorTokensDeployed !== null && priorTokensDeployed >= 5) { deployerFlags.push("SERIAL_DEPLOYER"); score += 12; }
    else if (priorTokensDeployed !== null && priorTokensDeployed >= 2) { deployerFlags.push("REPEAT_DEPLOYER"); score += 5; }
  }

  const deployerRisk: DeployerRisk = {
    deployerAddress: creatorAddr,
    deployerPct,
    ownerAddress: activeOwnerAddr,
    ownerPct,
    priorTokensDeployed,
    ruggedFlag,
    hiddenOrReclaimableOwner,
    launchpad: rc?.launchpad ?? null,
    flags: deployerFlags,
    source: rc ? "rugcheck" : (activeOwnerAddr ? "onchain" : "unavailable"),
  };

  let clusterRisk: ClusterRisk;
  if (rc) {
    const nets = rc.insiderNetworks ?? [];
    const networkCount = nets.length;
    const netAccts = nets.reduce((acc, n) => acc + Math.max(Number(n.size) || 0, Number(n.activeAccounts) || 0), 0);
    const insiderAccountCount = Math.max(rc.graphInsidersDetected || 0, netAccts);
    const toBigIntSafe = (v: number | string | undefined): bigint => {
      if (v === undefined || v === null) return 0n;
      try {
        if (typeof v === "string" && /^\d+$/.test(v.trim())) return BigInt(v.trim());
        if (typeof v === "number" && Number.isFinite(v) && v >= 0) return BigInt(Math.trunc(v));
      } catch { /* ignore */ }
      return 0n;
    };
    const netHoldings = nets.map((n) => toBigIntSafe(n.currentHolding ?? n.tokenAmount));
    const totalClusterRaw = sum(netHoldings);
    const maxClusterRaw = netHoldings.reduce((m, x) => (x > m ? x : m), 0n);
    const clusteredSupplyPct = networkCount > 0 && total > 0n ? round2(Math.min(100, pctOf(totalClusterRaw, total))) : null;
    const largestClusterPct = networkCount > 0 && total > 0n ? round2(Math.min(100, pctOf(maxClusterRaw, total))) : null;
    const hasRiskCluster = (rc.riskNames ?? []).some((n) => /insider|bundle|sniper|cluster/i.test(n));
    const hasScamRisk = (rc.riskNames ?? []).some((n) => /copycat|fake|honeypot/i.test(n));
    const detected = networkCount > 0 || insiderAccountCount > 0 || hasRiskCluster;

    if (!isIssuer) {
      if (clusteredSupplyPct !== null && clusteredSupplyPct >= 25) { clusterFlags.push("INSIDER_CLUSTER_CRITICAL"); score += 25; }
      else if (clusteredSupplyPct !== null && clusteredSupplyPct >= 10) { clusterFlags.push("INSIDER_CLUSTER_HIGH"); score += 15; }
      else if (detected) { clusterFlags.push("INSIDER_NETWORK_DETECTED"); score += 8; }
      if (hasScamRisk) { clusterFlags.push("RUGCHECK_SCAM_PATTERN"); score += 15; }
    }

    clusterRisk = {
      detected,
      networkCount,
      insiderAccountCount,
      clusteredSupplyPct,
      largestClusterPct,
      lpLockedPct: rc.lpLockedPct,
      flags: clusterFlags,
      source: "rugcheck",
    };
  } else {
    clusterRisk = emptyClusterRisk("unavailable");
  }

  for (const f of [...deployerFlags, ...clusterFlags]) {
    if (f !== "RUGCHECK_RUGGED" && !flags.includes(f)) flags.push(f);
  }

  if (isIssuer) {
    // Fiat-backed issuer stablecoins are redeemable 1:1; holder concentration (exchanges, issuer treasury)
    // doesn't create dump risk, so concentration flags stay informational and are not scored.
    flags.push("ISSUER_STABLECOIN");
    score = 0;
  }
  if (inp.ownerResolutionPartial) { flags.push("OWNER_RESOLUTION_PARTIAL"); score += 10; }
  if (inp.holdersSource === "rugcheck" && !flags.includes("HOLDERS_FROM_RUGCHECK_FALLBACK")) flags.push("HOLDERS_FROM_RUGCHECK_FALLBACK");

  score += hard.length * 50;
  const riskScore = Math.min(100, score);
  const verdict: HolderRiskVerdict = hard.length > 0 || riskScore >= 70 ? "BLOCK" : riskScore >= 30 ? "CAUTION" : "SAFE";
  return { ...base, verdict, riskScore, flags: [...hard, ...flags], concentration, whales, lp, knownHoldings, deployerRisk, clusterRisk, topHolders, holdersSource: inp.holdersSource ?? "rpc" };
}

export class HolderRiskInputError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

type ParsedMint = { value: null | { owner: string; data: { parsed?: { type: string; info: { supply?: string; decimals?: number; mintAuthority?: string | null; freezeAuthority?: string | null } } } | [string, string] } };
type Largest = { value: { address: string; amount: string }[] };
type MultiParsed = { value: (null | { owner: string; data: { parsed?: { info?: { owner?: string } } } | [string, string] })[] };
type MultiRaw = { value: (null | { owner: string; executable: boolean })[] };

const RUGCHECK_MAX_BYTES = 4_500_000;
const RUGCHECK_TIMEOUT_MS = 2800;

interface RugCheckRawReport {
  creator?: string | null;
  creatorBalance?: number | string | null;
  creatorTokens?: unknown[] | null;
  graphInsidersDetected?: number | null;
  insiderNetworks?: RugCheckInsiderNetwork[] | null;
  rugged?: boolean | null;
  launchpad?: string | { name?: string } | null;
  lpLockedPct?: number | null;
  markets?: { lp?: { lpLockedPct?: number | null } | null }[] | null;
  risks?: { name?: string }[] | null;
  topHolders?: RugCheckTopHolder[] | null;
  token?: { supply?: number | string | null; decimals?: number | null; mintAuthority?: string | null; freezeAuthority?: string | null } | null;
  tokenProgram?: string | null;
  knownAccounts?: Record<string, RugCheckKnownAccount> | null;
}

export async function fetchRugCheckEnrichment(mint: string, timeoutMs = RUGCHECK_TIMEOUT_MS): Promise<RugCheckEnrichment | null> {
  try {
    const res = await fetch(`https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`, {
      headers: { "user-agent": "Viper402/1.6 (+https://viper402.dev)", accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const lenHdr = res.headers.get("content-length");
    if (lenHdr && Number(lenHdr) > RUGCHECK_MAX_BYTES) return null;
    const data = (await res.json()) as RugCheckRawReport;
    if (!data || typeof data !== "object") return null;

    let creatorBalanceRaw: bigint | null = null;
    if (data.creatorBalance !== undefined && data.creatorBalance !== null) {
      try {
        if (typeof data.creatorBalance === "string" && /^\d+$/.test(data.creatorBalance.trim())) {
          creatorBalanceRaw = BigInt(data.creatorBalance.trim());
        } else if (typeof data.creatorBalance === "number" && Number.isFinite(data.creatorBalance) && data.creatorBalance >= 0) {
          creatorBalanceRaw = BigInt(Math.trunc(data.creatorBalance));
        }
      } catch { creatorBalanceRaw = null; }
    }

    const launchpad = typeof data.launchpad === "string"
      ? data.launchpad
      : (data.launchpad && typeof data.launchpad === "object" && typeof data.launchpad.name === "string" ? data.launchpad.name : null);

    let lpLockedPct: number | null = typeof data.lpLockedPct === "number" && Number.isFinite(data.lpLockedPct)
      ? round2(data.lpLockedPct)
      : null;
    if (lpLockedPct === null && Array.isArray(data.markets)) {
      const locked = data.markets
        .map((m) => m?.lp?.lpLockedPct)
        .filter((v): v is number => typeof v === "number" && Number.isFinite(v));
      if (locked.length > 0) lpLockedPct = round2(Math.max(...locked));
    }

    return {
      creator: typeof data.creator === "string" && data.creator.trim() ? data.creator.trim() : null,
      creatorBalanceRaw,
      creatorTokensCount: Array.isArray(data.creatorTokens) ? data.creatorTokens.length : null,
      graphInsidersDetected: typeof data.graphInsidersDetected === "number" && Number.isFinite(data.graphInsidersDetected) ? data.graphInsidersDetected : 0,
      insiderNetworks: Array.isArray(data.insiderNetworks) ? data.insiderNetworks.slice(0, 25) : [],
      rugged: Boolean(data.rugged),
      launchpad,
      lpLockedPct,
      riskNames: Array.isArray(data.risks) ? data.risks.map((r) => r?.name).filter((n): n is string => typeof n === "string") : [],
      topHolders: Array.isArray(data.topHolders) ? data.topHolders.filter((h) => h && typeof h === "object").slice(0, 20) : [],
      tokenSupplyRaw: toBigIntLoose(data.token?.supply),
      tokenDecimals: typeof data.token?.decimals === "number" && Number.isInteger(data.token.decimals) ? data.token.decimals : null,
      tokenProgram: typeof data.tokenProgram === "string" ? data.tokenProgram : null,
      mintAuthority: typeof data.token?.mintAuthority === "string" ? data.token.mintAuthority : null,
      freezeAuthority: typeof data.token?.freezeAuthority === "string" ? data.token.freezeAuthority : null,
      knownAccounts: data.knownAccounts && typeof data.knownAccounts === "object" && !Array.isArray(data.knownAccounts) ? data.knownAccounts : {},
    };
  } catch {
    return null;
  }
}

function toBigIntLoose(v: unknown): bigint | null {
  try {
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return BigInt(v.trim());
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return BigInt(Math.round(v));
  } catch { /* ignore */ }
  return null;
}

/** Raw token amount from a RugCheck topHolders row: prefer the exact uiAmountString (JSON numbers lose precision above 2^53). */
export function rugCheckHolderAmountRaw(h: RugCheckTopHolder, decimals: number): bigint | null {
  const ui = typeof h.uiAmountString === "string" ? h.uiAmountString.trim() : "";
  const m = /^(\d+)(?:\.(\d+))?$/.exec(ui);
  if (m) {
    const frac = (m[2] ?? "").slice(0, decimals).padEnd(decimals, "0");
    try { return BigInt(m[1] + frac); } catch { /* fall through */ }
  }
  return toBigIntLoose(h.amount);
}

/** Map RugCheck topHolders into the internal holder rows (owners come from the report; owner programs resolved later when possible). */
export function holdersFromRugCheck(rc: RugCheckEnrichment, decimals: number): RawHolder[] {
  const out: RawHolder[] = [];
  for (const h of rc.topHolders) {
    if (typeof h.address !== "string" || !isAddress(h.address)) continue;
    const amount = rugCheckHolderAmountRaw(h, decimals);
    if (amount === null || amount <= 0n) continue;
    const owner = typeof h.owner === "string" && isAddress(h.owner) ? h.owner : null;
    out.push({ tokenAccount: h.address, amount, owner, ownerProgram: null, ownerExecutable: false });
  }
  return out.sort((a, b) => (b.amount > a.amount ? 1 : b.amount < a.amount ? -1 : 0)).slice(0, 20);
}

export async function runHolderRisk(cfg: Config, input: HolderRiskInput): Promise<HolderRiskResult> {
  const started = performance.now();
  const req = HolderRiskRequest.parse(input);
  const key = cacheKey("holder-risk", cfg.network, req.mint);
  const hit = await cacheGet<HolderRiskResult>(key);
  if (hit) return { ...hit, cached: true, latencyMs: Math.round(performance.now() - started) };

  const signal = deadline(Math.max(cfg.preflightBudgetMs * 4, 4000));
  // Start RugCheck enrichment in parallel (graceful degradation if slow/unavailable; skipped for native SOL)
  const rcPromise = req.mint === SOL_MINT
    ? Promise.resolve(null)
    : fetchRugCheckEnrichment(req.mint, Math.min(Math.max(cfg.preflightBudgetMs * 2, 2200), RUGCHECK_TIMEOUT_MS));

  // Round trip 1. Failures are captured (not thrown) so we can fall back to the RugCheck report below.
  const [mintInfoRes, largest] = await Promise.all([
    rpc<ParsedMint>(cfg, "getAccountInfo", [req.mint, { encoding: "jsonParsed", commitment: "confirmed" }], signal)
      .then((r) => ({ ok: r, error: undefined as Error | undefined }))
      .catch((e: Error) => ({ ok: null as ParsedMint | null, error: e })),
    rpc<Largest>(cfg, "getTokenLargestAccounts", [req.mint, { commitment: "confirmed" }], signal).catch((e: Error) => {
      // invalid / non-mint accounts make this call error out; decide after we see the account
      return { value: [], error: e } as Largest & { error?: Error };
    }),
  ]);

  let supplyRaw: bigint;
  let decimals: number;
  let mintAuthority: string | null;
  let freezeAuthority: string | null;
  let tokenProgram: "spl-token" | "token-2022";
  let holdersSource: "rpc" | "rugcheck" = "rpc";
  let rugcheck: RugCheckEnrichment | null = null;
  let holders: RawHolder[] = [];
  let ownerResolutionPartial = false;

  const mintInfoErr = mintInfoRes.error;
  const mintInfo = mintInfoRes.ok;
  const v = mintInfo?.value ?? null;
  const parsed = v && !Array.isArray(v.data) ? v.data.parsed : undefined;

  if (!mintInfoErr) {
    if (!v || !parsed || parsed.type !== "mint") throw new HolderRiskInputError("NOT_A_MINT", "Address is not an SPL / Token-2022 mint account on " + cfg.network);
    const largestErr = (largest as Largest & { error?: Error }).error;
    const info = parsed.info;
    supplyRaw = BigInt(info.supply ?? "0");
    decimals = info.decimals ?? 0;
    mintAuthority = info.mintAuthority ?? null;
    freezeAuthority = info.freezeAuthority ?? null;
    tokenProgram = v.owner === TOKEN_2022_PROGRAM ? "token-2022" : "spl-token";

    if (!largestErr) {
      const top = largest.value.slice(0, 20).filter((a) => a.amount !== "0");
      holders = top.map((a) => ({ tokenAccount: a.address, amount: BigInt(a.amount), owner: null, ownerProgram: null, ownerExecutable: false }));
      if (top.length) {
        try {
          // Round trip 2: token accounts -> owner wallets
          const tok = await rpc<MultiParsed>(cfg, "getMultipleAccounts", [top.map((a) => a.address), { encoding: "jsonParsed", commitment: "confirmed" }], signal);
          tok.value.forEach((acc, i) => {
            const d = acc && !Array.isArray(acc.data) ? acc.data : undefined;
            holders[i].owner = d?.parsed?.info?.owner ?? null;
          });
          await resolveOwnerPrograms(cfg, holders, signal);
          if (holders.some((h) => !h.owner)) ownerResolutionPartial = true;
        } catch (e) {
          console.warn("[holder-risk] owner resolution failed:", (e as Error).message?.slice(0, 200));
          ownerResolutionPartial = true;
        }
      }
      rugcheck = await rcPromise;
    } else {
      // getTokenLargestAccounts failed (e.g. HTTP 403 "Request blocked" on the free-tier public RPC):
      // fall back to the RugCheck report's topHolders, fetched in parallel above.
      rugcheck = await rcPromise;
      const fb = rugcheck ? holdersFromRugCheck(rugcheck, decimals) : [];
      if (!fb.length) throw largestErr;
      console.warn("[holder-risk] getTokenLargestAccounts failed, using RugCheck topHolders:", largestErr.message?.slice(0, 200));
      holders = fb;
      holdersSource = "rugcheck";
      ownerResolutionPartial = await resolveFallbackOwnerPrograms(cfg, holders, signal);
    }
  } else {
    // getAccountInfo failed (e.g. HTTP 429 rate limited on the free-tier public RPC): use the RugCheck report for
    // mint metadata + topHolders when available; otherwise surface the original RPC error (502).
    rugcheck = await rcPromise;
    if (!rugcheck || rugcheck.tokenSupplyRaw === null || rugcheck.tokenDecimals === null) throw mintInfoErr;
    decimals = rugcheck.tokenDecimals;
    const fb = holdersFromRugCheck(rugcheck, decimals);
    if (!fb.length) throw mintInfoErr;
    console.warn("[holder-risk] getAccountInfo failed, using RugCheck report:", mintInfoErr.message?.slice(0, 200));
    supplyRaw = rugcheck.tokenSupplyRaw;
    mintAuthority = rugcheck.mintAuthority;
    freezeAuthority = rugcheck.freezeAuthority;
    tokenProgram = rugcheck.tokenProgram === TOKEN_2022_PROGRAM ? "token-2022" : "spl-token";
    holders = fb;
    holdersSource = "rugcheck";
    ownerResolutionPartial = await resolveFallbackOwnerPrograms(cfg, holders, signal);
  }

  const analysis = analyzeHolders({
    mint: req.mint,
    supplyRaw,
    decimals,
    mintAuthority,
    freezeAuthority,
    tokenProgram,
    holders,
    ownerResolutionPartial,
    rugcheck,
    holdersSource,
    knownAccounts: holdersSource === "rugcheck" ? (rugcheck?.knownAccounts ?? null) : null,
  });
  const result: HolderRiskResult = { ...analysis, cached: false, latencyMs: 0 };
  // Don't cache degraded fallback results, so the next call retries the on-chain holder list.
  if (!ownerResolutionPartial && holdersSource === "rpc") await cacheSet(key, result, cfg.cacheTtlSeconds);
  result.latencyMs = Math.round(performance.now() - started);
  return result;
}

/** Round trip 3: owners -> owning program + executable (zero-length data slice keeps it tiny). Throws on RPC failure. */
async function resolveOwnerPrograms(cfg: Config, holders: RawHolder[], signal: AbortSignal): Promise<void> {
  const uniq = [...new Set(holders.map((h) => h.owner).filter((o): o is string => Boolean(o)))];
  if (!uniq.length) return;
  const own = await rpc<MultiRaw>(cfg, "getMultipleAccounts", [uniq, { encoding: "base64", dataSlice: { offset: 0, length: 0 }, commitment: "confirmed" }], signal);
  const byOwner = new Map(uniq.map((o, i) => [o, own.value[i]] as const));
  for (const h of holders) {
    const a = h.owner ? byOwner.get(h.owner) : null;
    h.ownerProgram = a?.owner ?? null;
    h.ownerExecutable = Boolean(a?.executable);
  }
}

/**
 * Fallback path: owners are already known from RugCheck; try to resolve their owning programs on-chain (1 RPC call).
 * Returns true when owner programs could not be resolved (RugCheck knownAccounts labels are then used instead).
 */
async function resolveFallbackOwnerPrograms(cfg: Config, holders: RawHolder[], signal: AbortSignal): Promise<boolean> {
  try {
    await resolveOwnerPrograms(cfg, holders, signal);
    return holders.some((h) => !h.owner);
  } catch (e) {
    console.warn("[holder-risk] fallback owner program resolution failed:", (e as Error).message?.slice(0, 200));
    return true;
  }
}

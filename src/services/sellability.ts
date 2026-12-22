/**
 * Roundtrip buy -> sell sellability & honeypot tax probes for Solana and Base.
 * Uses short bounded timeouts (~2.5s) and degrades gracefully (checked: false) when
 * upstream aggregators time out or are unavailable so legitimate tokens are never
 * falsely blocked.
 */
import type { Config } from "../config.js";
import { deadline, fetchJson, jupiterHeaders } from "./upstream.js";

export const SOL_MINT = "So11111111111111111111111111111111111111112";
const SOL_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const BASE_WETH = "0x4200000000000000000000000000000000000006";

const KYBER_BASE = "https://aggregator-api.kyberswap.com/base/api/v1";
const PARASWAP_BASE = "https://api.paraswap.io";

export const DEFAULT_SELLABILITY_TIMEOUT_MS = 2500;

export interface SellabilityProbe {
  checked: boolean;
  canSell: boolean | null;
  buyTaxPct?: number | null;
  sellTaxPct?: number | null;
  estimatedRoundtripLossPct: number | null;
  source: string;
  reason?: string;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

const NO_ROUTE_RE = /no route|COULD_NOT_FIND|TOKEN_NOT_TRADABLE|route not found|NO_ROUTES_FOUND|HTTP 400|HTTP 404/i;

interface JupQuoteLite {
  outAmount?: string;
}

async function jupQuote(
  cfg: Config,
  inputMint: string,
  outputMint: string,
  amount: string,
  signal: AbortSignal,
): Promise<JupQuoteLite> {
  const qs = new URLSearchParams({
    inputMint,
    outputMint,
    amount,
    swapMode: "ExactIn",
    slippageBps: "500",
    restrictIntermediateTokens: "true",
  });
  return fetchJson<JupQuoteLite>(
    cfg.jupiterApiUrl + "/quote?" + qs.toString(),
    { headers: jupiterHeaders(cfg), signal },
    "jupiter:sellability",
  );
}

/**
 * Solana roundtrip sellability probe via Jupiter:
 *   1. Quote a small buy (0.05 SOL -> token; or 10 USDC -> SOL for native SOL).
 *   2. Immediately quote the reverse sell (bought token amount -> base).
 *   3. If buy succeeds but sell returns no route / zero output => canSell: false (honeypot).
 *   4. Compute estimatedRoundtripLossPct = ((probeIn - sellOut) / probeIn) * 100.
 */
export async function probeSolanaSellability(
  cfg: Config,
  mint: string,
  timeoutMs = DEFAULT_SELLABILITY_TIMEOUT_MS,
): Promise<SellabilityProbe> {
  const baseMint = mint === SOL_MINT ? SOL_USDC_MINT : SOL_MINT;
  // 0.05 SOL (50_000_000 lamports, ~$7-$10) or 10 USDC (10_000_000 base units)
  const probeAmount = mint === SOL_MINT ? "10000000" : "50000000";
  const signal = deadline(timeoutMs);

  let boughtRaw: string;
  try {
    const buyQ = await jupQuote(cfg, baseMint, mint, probeAmount, signal);
    boughtRaw = String(buyQ?.outAmount ?? "0");
  } catch (err) {
    const msg = String((err as Error)?.message ?? "");
    return {
      checked: false,
      canSell: null,
      estimatedRoundtripLossPct: null,
      source: "jupiter",
      reason: NO_ROUTE_RE.test(msg)
        ? "No buy route available for roundtrip probe"
        : "Buy quote probe timed out or unavailable",
    };
  }

  let bought: bigint;
  try {
    bought = BigInt(boughtRaw);
  } catch {
    bought = 0n;
  }
  if (bought <= 0n) {
    return {
      checked: false,
      canSell: null,
      estimatedRoundtripLossPct: null,
      source: "jupiter",
      reason: "Buy quote returned zero output",
    };
  }

  let returnedRaw: string;
  try {
    const sellQ = await jupQuote(cfg, mint, baseMint, bought.toString(), signal);
    returnedRaw = String(sellQ?.outAmount ?? "0");
  } catch (err) {
    const msg = String((err as Error)?.message ?? "");
    if (NO_ROUTE_RE.test(msg)) {
      return {
        checked: true,
        canSell: false,
        estimatedRoundtripLossPct: 100,
        source: "jupiter",
        reason: "Buy route exists but reverse sell quote returned no route (unsellable / honeypot)",
      };
    }
    return {
      checked: false,
      canSell: null,
      estimatedRoundtripLossPct: null,
      source: "jupiter",
      reason: "Reverse sell quote timed out or unavailable",
    };
  }

  let returned: bigint;
  try {
    returned = BigInt(returnedRaw);
  } catch {
    returned = 0n;
  }
  if (returned <= 0n) {
    return {
      checked: true,
      canSell: false,
      estimatedRoundtripLossPct: 100,
      source: "jupiter",
      reason: "Reverse sell quote returned zero output",
    };
  }

  const probeInNum = Number(probeAmount);
  const returnedNum = Number(returned);
  const lossPct = probeInNum > 0 ? Math.max(0, ((probeInNum - returnedNum) / probeInNum) * 100) : 0;
  return {
    checked: true,
    canSell: true,
    estimatedRoundtripLossPct: round2(Math.min(100, lossPct)),
    source: "jupiter",
  };
}

interface KyberRouteLite {
  code?: number;
  message?: string;
  data?: { routeSummary?: { amountOut?: string } };
}

interface ParaSwapPriceLite {
  priceRoute?: { destAmount?: string };
  error?: string;
}

async function kyberQuote(tokenIn: string, tokenOut: string, amountIn: string, signal: AbortSignal): Promise<string> {
  const qs = new URLSearchParams({ tokenIn, tokenOut, amountIn });
  const r = await fetchJson<KyberRouteLite>(
    KYBER_BASE + "/routes?" + qs.toString(),
    { headers: { "x-client-id": "viper402" }, signal },
    "kyberswap:sellability",
  );
  const out = r?.data?.routeSummary?.amountOut;
  if (r?.code !== 0 || !out) {
    throw new Error(r?.message || "route not found");
  }
  return out;
}

async function paraswapQuote(tokenIn: string, tokenOut: string, amountIn: string, signal: AbortSignal): Promise<string> {
  const qs = new URLSearchParams({
    srcToken: tokenIn,
    destToken: tokenOut,
    amount: amountIn,
    side: "SELL",
    network: "8453",
  });
  const r = await fetchJson<ParaSwapPriceLite>(
    PARASWAP_BASE + "/prices?" + qs.toString(),
    { signal },
    "paraswap:sellability",
  );
  const out = r?.priceRoute?.destAmount;
  if (!out) {
    throw new Error(r?.error || "NO_ROUTES_FOUND");
  }
  return out;
}

export interface BaseQuoteRoundtrip {
  checked: boolean;
  canSell: boolean | null;
  estimatedRoundtripLossPct: number | null;
  source: "kyberswap" | "paraswap" | null;
  reason?: string;
}

/**
 * Base real-time reverse-quote sellability check (KyberSwap primary, ParaSwap fallback).
 * Probes 10 USDC -> token -> USDC (or 0.005 WETH -> USDC -> WETH when probing USDC).
 */
export async function probeBaseQuoteRoundtrip(
  addressLower: string,
  timeoutMs = DEFAULT_SELLABILITY_TIMEOUT_MS,
): Promise<BaseQuoteRoundtrip> {
  const baseToken = addressLower === BASE_USDC ? BASE_WETH : BASE_USDC;
  const probeAmount = addressLower === BASE_USDC ? "5000000000000000" : "10000000";
  const signal = deadline(timeoutMs);

  const runAggregator = async (
    name: "kyberswap" | "paraswap",
    quoteFn: (tIn: string, tOut: string, amt: string, s: AbortSignal) => Promise<string>,
  ): Promise<BaseQuoteRoundtrip | null> => {
    let boughtRaw: string;
    try {
      boughtRaw = await quoteFn(baseToken, addressLower, probeAmount, signal);
    } catch {
      return null; // buy failed or timed out; try fallback aggregator
    }
    let bought: bigint;
    try {
      bought = BigInt(boughtRaw);
    } catch {
      bought = 0n;
    }
    if (bought <= 0n) return null;

    let returnedRaw: string;
    try {
      returnedRaw = await quoteFn(addressLower, baseToken, bought.toString(), signal);
    } catch (err) {
      const msg = String((err as Error)?.message ?? "");
      if (NO_ROUTE_RE.test(msg)) {
        return {
          checked: true,
          canSell: false,
          estimatedRoundtripLossPct: 100,
          source: name,
          reason: "Buy route exists on " + name + " but reverse sell quote returned no route (unsellable / honeypot)",
        };
      }
      return null;
    }

    let returned: bigint;
    try {
      returned = BigInt(returnedRaw);
    } catch {
      returned = 0n;
    }
    if (returned <= 0n) {
      return {
        checked: true,
        canSell: false,
        estimatedRoundtripLossPct: 100,
        source: name,
        reason: "Reverse sell quote returned zero output",
      };
    }

    const inNum = Number(probeAmount);
    const outNum = Number(returned);
    const lossPct = inNum > 0 ? Math.max(0, ((inNum - outNum) / inNum) * 100) : 0;
    return {
      checked: true,
      canSell: true,
      estimatedRoundtripLossPct: round2(Math.min(100, lossPct)),
      source: name,
    };
  };

  const kyber = await runAggregator("kyberswap", kyberQuote);
  if (kyber) return kyber;
  if (signal.aborted) {
    return { checked: false, canSell: null, estimatedRoundtripLossPct: null, source: null, reason: "Base roundtrip quote timed out" };
  }
  const para = await runAggregator("paraswap", paraswapQuote);
  if (para) return para;
  return { checked: false, canSell: null, estimatedRoundtripLossPct: null, source: null, reason: "Base roundtrip quote unavailable" };
}

/**
 * Combine GoPlus + Honeypot.is tax/honeypot signals with the live Base reverse-quote probe
 * into a single structured SellabilityProbe.
 */
export function mergeBaseSellability(params: {
  buyTaxPct: number | null;
  sellTaxPct: number | null;
  isHoneypot: boolean;
  cannotSellAll: boolean;
  hpSimulationSuccess: boolean | null;
  quote: BaseQuoteRoundtrip | null;
}): SellabilityProbe {
  const { buyTaxPct, sellTaxPct, isHoneypot, cannotSellAll, hpSimulationSuccess, quote } = params;
  const sources: string[] = [];
  if (quote?.checked && quote.source) sources.push(quote.source);
  if (buyTaxPct !== null || sellTaxPct !== null || isHoneypot || cannotSellAll) sources.push("goplus/honeypot.is");

  // Hard unsellable signals from GoPlus / Honeypot.is or reverse quote
  if (isHoneypot || cannotSellAll) {
    const reason = isHoneypot
      ? "Token flagged as honeypot by security simulation"
      : "Contract restricts selling full balance (cannot_sell_all)";
    const loss = quote?.checked && quote.estimatedRoundtripLossPct !== null
      ? Math.max(quote.estimatedRoundtripLossPct, 100)
      : 100;
    return {
      checked: true,
      canSell: false,
      buyTaxPct,
      sellTaxPct,
      estimatedRoundtripLossPct: loss,
      source: sources.join("+") || "goplus/honeypot.is",
      reason,
    };
  }

  if (quote?.checked && quote.canSell === false) {
    return {
      checked: true,
      canSell: false,
      buyTaxPct,
      sellTaxPct,
      estimatedRoundtripLossPct: quote.estimatedRoundtripLossPct ?? 100,
      source: sources.join("+") || quote.source || "kyberswap",
      reason: quote.reason ?? "Reverse sell quote failed (unsellable)",
    };
  }

  // Compute roundtrip loss from live quote, or estimate from buy+sell taxes if quote unavailable
  const taxSum = buyTaxPct !== null && sellTaxPct !== null
    ? round2(Math.min(100, Math.max(0, buyTaxPct) + Math.max(0, sellTaxPct)))
    : null;

  if (quote?.checked && quote.canSell === true) {
    const estLoss = quote.estimatedRoundtripLossPct !== null && taxSum !== null
      ? round2(Math.max(quote.estimatedRoundtripLossPct, taxSum))
      : (quote.estimatedRoundtripLossPct ?? taxSum);
    return {
      checked: true,
      canSell: true,
      buyTaxPct,
      sellTaxPct,
      estimatedRoundtripLossPct: estLoss,
      source: sources.join("+") || quote.source || "kyberswap",
    };
  }

  // Fallback to GoPlus / Honeypot.is when live quote timed out or had no aggregator route
  if (hpSimulationSuccess === true || (buyTaxPct !== null && sellTaxPct !== null)) {
    return {
      checked: true,
      canSell: true,
      buyTaxPct,
      sellTaxPct,
      estimatedRoundtripLossPct: taxSum,
      source: "goplus/honeypot.is",
      ...(quote?.reason ? { reason: quote.reason } : {}),
    };
  }

  return {
    checked: false,
    canSell: null,
    buyTaxPct,
    sellTaxPct,
    estimatedRoundtripLossPct: null,
    source: quote?.source ?? "kyberswap",
    reason: quote?.reason ?? "Sellability probe unavailable",
  };
}

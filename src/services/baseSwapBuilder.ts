/**
 * POST /v1/base/build-safe-swap: Preflight-gated Base (eip155:8453) swap builder.
 *   1. Preflights non-canonical ERC-20 tokens via runBasePreflight (BLOCK -> 422 TOKEN_BLOCKED).
 *   2. Fetches quote + unsigned swap tx from KyberSwap (primary) with ParaSwap/Velora fallback.
 *   3. Checks ERC-20 allowance(sender, router) and builds an approvalTransaction if needed.
 *   4. Simulates approval (if needed) + swap sequentially with eth_simulateV1 and verifies output
 *      lands with sender (failure -> 422 SIMULATION_FAILED).
 */
import { z } from "zod";
import type { Config } from "../config.js";
import { BASE_CANONICAL, EVM_ADDRESS_RE, runBasePreflight, type BasePreflightReport } from "./basePreflight.js";
import {
  baseRpcBatch,
  baseRpcCall,
  baseSimulateV1,
  NATIVE_ETH_SENTINEL,
  parseSimLogs,
  type ParsedTokenDelta,
  type SimCallInput,
} from "./baseRpc.js";
import { SwapBlockedError } from "./swapBuilder.js";
import { fetchJson, UpstreamError } from "./upstream.js";

const EIP7528_ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
const KYBER_BASE = "https://aggregator-api.kyberswap.com/base/api/v1";
const PARASWAP_BASE = "https://api.paraswap.io";
const AGG_TIMEOUT_MS = 5000;

const KNOWN_DECIMALS: Record<string, number> = {
  [NATIVE_ETH_SENTINEL]: 18,
  "0x4200000000000000000000000000000000000006": 18, // WETH
  "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913": 6,  // USDC
  "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca": 6,  // USDbC
  "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf": 8,  // cbBTC
  "0x50c5725949a6f0c72e6c4a641f24049a917db0cb": 18, // DAI
  "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22": 18, // cbETH
  "0xc1cba3fcea344f92d9239c08c0568f6f2f0ee452": 18, // wstETH
  "0x60a3e35cc302bfa44cb288bc5a4f316fdb1adb42": 6,  // EURC
};

export const BaseSwapRequest = z
  .object({
    sender: z.string().trim().regex(EVM_ADDRESS_RE, "sender must be a 0x-prefixed 40-hex EVM address"),
    tokenIn: z.string().trim().regex(EVM_ADDRESS_RE, "tokenIn must be a 0x-prefixed 40-hex EVM address"),
    tokenOut: z.string().trim().regex(EVM_ADDRESS_RE, "tokenOut must be a 0x-prefixed 40-hex EVM address"),
    amount: z.string().trim().regex(/^[1-9]\d{0,38}$/, "amount must be a positive base-units integer string"),
    slippageBps: z.number().int().min(1).max(5000).optional().default(50),
  })
  .strict()
  .refine((v) => v.tokenIn.toLowerCase() !== v.tokenOut.toLowerCase(), {
    message: "tokenIn and tokenOut must be different",
    path: ["tokenOut"],
  });

export type BaseSwapInput = z.input<typeof BaseSwapRequest>;

export interface BaseUnsignedTx {
  chainId: 8453;
  from: string;
  to: string;
  data: string;
  value: string;
  gas: string;
}

export interface BaseSafeSwapResult {
  chain: "base";
  verdict: "SAFE" | "CAUTION";
  swapTransaction: BaseUnsignedTx;
  approvalTransaction?: BaseUnsignedTx;
  needsApproval: boolean;
  slippageBps: number;
  quote: {
    inAmount: string;
    outAmount: string;
    minOut: string;
    priceImpactPct: number | null;
    routeLabels: string[];
    aggregator: "kyberswap" | "paraswap";
  };
  simulation: {
    success: true;
    gasUsed: string;
    tokenDeltas: ParsedTokenDelta[];
  };
  preflight: BasePreflightReport[];
  latencyMs: number;
}

function isNativeEth(addrLower: string): boolean {
  return addrLower === NATIVE_ETH_SENTINEL;
}

function pad32(hexNo0x: string): string {
  return hexNo0x.toLowerCase().padStart(64, "0");
}

function encodeAllowance(owner: string, spender: string): string {
  return "0xdd62ed3e" + pad32(owner.slice(2)) + pad32(spender.slice(2));
}

function encodeApprove(spender: string, amount: bigint): string {
  return "0x095ea7b3" + pad32(spender.slice(2)) + pad32(amount.toString(16));
}

function toHexWei(decOrHex: string | undefined): string {
  if (!decOrHex || decOrHex === "0" || decOrHex === "0x0") return "0x0";
  try {
    return "0x" + BigInt(decOrHex).toString(16);
  } catch {
    return "0x0";
  }
}

interface AggregatorBuild {
  aggregator: "kyberswap" | "paraswap";
  routerAddress: string;
  spenderAddress: string;
  data: string;
  valueHex: string;
  gas: string;
  inAmount: string;
  outAmount: string;
  priceImpactPct: number | null;
  routeLabels: string[];
}

interface KyberRouteResp {
  code?: number;
  message?: string;
  data?: {
    routerAddress?: string;
    routeSummary?: {
      amountIn?: string;
      amountOut?: string;
      amountInUsd?: string;
      amountOutUsd?: string;
      gas?: string;
      route?: { exchange?: string }[][];
    };
  };
}

interface KyberBuildResp {
  code?: number;
  message?: string;
  data?: {
    routerAddress?: string;
    data?: string;
    transactionValue?: string;
    amountIn?: string;
    amountOut?: string;
    amountInUsd?: string;
    amountOutUsd?: string;
    gas?: string;
  };
}

async function buildViaKyberSwap(
  sender: string,
  tokenInLower: string,
  tokenOutLower: string,
  amount: string,
  slippageBps: number,
): Promise<AggregatorBuild> {
  const tin = isNativeEth(tokenInLower) ? EIP7528_ETH : tokenInLower;
  const tout = isNativeEth(tokenOutLower) ? EIP7528_ETH : tokenOutLower;
  const headers = { "x-client-id": "viper402", accept: "application/json" };

  const routeUrl = KYBER_BASE + "/routes?" + new URLSearchParams({ tokenIn: tin, tokenOut: tout, amountIn: amount }).toString();
  const routeResp = await fetchJson<KyberRouteResp>(routeUrl, { headers, signal: AbortSignal.timeout(AGG_TIMEOUT_MS) }, "kyberswap:routes");
  if (routeResp.code !== 0 || !routeResp.data?.routeSummary) {
    throw new UpstreamError("kyberswap:routes", routeResp.message ?? "no route returned", 502);
  }

  const rs = routeResp.data.routeSummary;
  const buildResp = await fetchJson<KyberBuildResp>(
    KYBER_BASE + "/route/build",
    {
      method: "POST",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify({
        routeSummary: rs,
        sender,
        recipient: sender,
        slippageTolerance: slippageBps,
        enableGasEstimation: false,
      }),
      signal: AbortSignal.timeout(AGG_TIMEOUT_MS),
    },
    "kyberswap:build",
  );
  if (buildResp.code !== 0 || !buildResp.data?.data) {
    throw new UpstreamError("kyberswap:build", buildResp.message ?? "route build failed", 502);
  }

  const d = buildResp.data;
  const router = (d.routerAddress ?? routeResp.data.routerAddress ?? "").toLowerCase();
  if (!EVM_ADDRESS_RE.test(router)) throw new UpstreamError("kyberswap:build", "missing routerAddress", 502);

  const inUsd = Number(d.amountInUsd ?? rs.amountInUsd);
  const outUsd = Number(d.amountOutUsd ?? rs.amountOutUsd);
  const priceImpactPct = Number.isFinite(inUsd) && Number.isFinite(outUsd) && inUsd > 0
    ? Math.round(Math.max(0, ((inUsd - outUsd) / inUsd) * 100) * 100) / 100
    : null;

  const labels = new Set<string>();
  for (const leg of rs.route ?? []) {
    for (const hop of leg ?? []) {
      if (hop?.exchange) labels.add(hop.exchange);
    }
  }

  const valueHex = isNativeEth(tokenInLower) ? toHexWei(d.transactionValue ?? amount) : toHexWei(d.transactionValue ?? "0");
  return {
    aggregator: "kyberswap",
    routerAddress: router,
    spenderAddress: router,
    data: d.data!,
    valueHex,
    gas: String(d.gas ?? rs.gas ?? "350000"),
    inAmount: String(d.amountIn ?? amount),
    outAmount: String(d.amountOut ?? rs.amountOut ?? "0"),
    priceImpactPct,
    routeLabels: [...labels],
  };
}

interface ParaSwapPriceResp {
  priceRoute?: {
    srcAmount?: string;
    destAmount?: string;
    srcUSD?: string;
    destUSD?: string;
    gasCost?: string;
    tokenTransferProxy?: string;
    bestRoute?: { swaps?: { swapExchanges?: { exchange?: string }[] }[] }[];
  };
  error?: string;
}

interface ParaSwapTxResp {
  from?: string;
  to?: string;
  value?: string;
  data?: string;
  gas?: string;
  error?: string;
}

async function resolveDecimals(cfg: Config, tokens: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const missing: string[] = [];
  for (const t of tokens) {
    if (KNOWN_DECIMALS[t] !== undefined) out.set(t, KNOWN_DECIMALS[t]);
    else missing.push(t);
  }
  if (missing.length > 0) {
    try {
      const { responses } = await baseRpcBatch(
        cfg,
        missing.map((t, i) => ({ id: i + 1, method: "eth_call", params: [{ to: t, data: "0x313ce567" }, "latest"] })),
        2500,
      );
      for (let i = 0; i < missing.length; i++) {
        const res = responses.get(i + 1)?.result;
        if (typeof res === "string" && /^0x[0-9a-fA-F]{64}$/.test(res)) {
          const dec = Number(BigInt(res));
          if (dec >= 0 && dec <= 36) out.set(missing[i], dec);
        }
      }
    } catch { /* default to 18 below */ }
  }
  for (const t of tokens) if (!out.has(t)) out.set(t, 18);
  return out;
}

async function buildViaParaSwap(
  cfg: Config,
  sender: string,
  tokenInLower: string,
  tokenOutLower: string,
  amount: string,
  slippageBps: number,
): Promise<AggregatorBuild> {
  const decMap = await resolveDecimals(cfg, [tokenInLower, tokenOutLower]);
  const srcToken = isNativeEth(tokenInLower) ? EIP7528_ETH : tokenInLower;
  const destToken = isNativeEth(tokenOutLower) ? EIP7528_ETH : tokenOutLower;

  const priceUrl = PARASWAP_BASE + "/prices?" + new URLSearchParams({
    srcToken,
    destToken,
    amount,
    srcDecimals: String(decMap.get(tokenInLower) ?? 18),
    destDecimals: String(decMap.get(tokenOutLower) ?? 18),
    side: "SELL",
    network: "8453",
    version: "6.2",
  }).toString();

  const priceResp = await fetchJson<ParaSwapPriceResp>(priceUrl, { signal: AbortSignal.timeout(AGG_TIMEOUT_MS) }, "paraswap:prices");
  if (!priceResp.priceRoute) {
    throw new UpstreamError("paraswap:prices", priceResp.error ?? "no priceRoute returned", 502);
  }
  const pr = priceResp.priceRoute;

  const txResp = await fetchJson<ParaSwapTxResp>(
    PARASWAP_BASE + "/transactions/8453?ignoreChecks=true&ignoreGasEstimate=true",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        srcToken,
        destToken,
        srcAmount: amount,
        slippage: slippageBps,
        priceRoute: pr,
        userAddress: sender,
        partner: "viper402",
        ignoreChecks: true,
      }),
      signal: AbortSignal.timeout(AGG_TIMEOUT_MS),
    },
    "paraswap:tx",
  );
  if (!txResp.to || !txResp.data) {
    throw new UpstreamError("paraswap:tx", txResp.error ?? "transaction build failed", 502);
  }

  const router = txResp.to.toLowerCase();
  const spender = (pr.tokenTransferProxy && EVM_ADDRESS_RE.test(pr.tokenTransferProxy) ? pr.tokenTransferProxy : router).toLowerCase();
  const inUsd = Number(pr.srcUSD);
  const outUsd = Number(pr.destUSD);
  const priceImpactPct = Number.isFinite(inUsd) && Number.isFinite(outUsd) && inUsd > 0
    ? Math.round(Math.max(0, ((inUsd - outUsd) / inUsd) * 100) * 100) / 100
    : null;

  const labels = new Set<string>();
  for (const br of pr.bestRoute ?? []) {
    for (const sw of br.swaps ?? []) {
      for (const ex of sw.swapExchanges ?? []) {
        if (ex.exchange) labels.add(ex.exchange);
      }
    }
  }

  return {
    aggregator: "paraswap",
    routerAddress: router,
    spenderAddress: spender,
    data: txResp.data,
    valueHex: isNativeEth(tokenInLower) ? toHexWei(txResp.value ?? amount) : toHexWei(txResp.value ?? "0"),
    gas: String(txResp.gas ?? pr.gasCost ?? "350000"),
    inAmount: String(pr.srcAmount ?? amount),
    outAmount: String(pr.destAmount ?? "0"),
    priceImpactPct,
    routeLabels: [...labels],
  };
}

export async function buildBaseSafeSwap(cfg: Config, input: unknown): Promise<BaseSafeSwapResult> {
  const started = performance.now();
  const req = BaseSwapRequest.parse(input);
  const sender = req.sender.toLowerCase();
  const tokenIn = req.tokenIn.toLowerCase();
  const tokenOut = req.tokenOut.toLowerCase();
  const amountBig = BigInt(req.amount);

  // 1) Preflight non-canonical, non-native tokens
  const toCheck = [...new Set([tokenIn, tokenOut])].filter((t) => !isNativeEth(t) && !BASE_CANONICAL[t]);
  const preflight = await Promise.all(
    toCheck.map((address) => runBasePreflight(cfg, { address, side: address === tokenIn ? "sell" : "buy" })),
  );
  const blocked = preflight.find((p) => p.verdict === "BLOCK");
  if (blocked) {
    throw new SwapBlockedError(422, {
      error: "TOKEN_BLOCKED",
      message: "Token " + blocked.address + " failed Base preflight safety checks.",
      address: blocked.address,
      verdict: blocked.verdict,
      riskScore: blocked.riskScore,
      flags: blocked.flags,
      preflight,
    });
  }
  const verdict: "SAFE" | "CAUTION" = preflight.some((p) => p.verdict === "CAUTION") ? "CAUTION" : "SAFE";

  // 2) Quote & build unsigned swap tx: KyberSwap primary, ParaSwap/Velora fallback
  let built: AggregatorBuild;
  try {
    built = await buildViaKyberSwap(sender, tokenIn, tokenOut, req.amount, req.slippageBps);
  } catch (kyberErr) {
    console.warn("[base-swap] KyberSwap failed, falling back to ParaSwap:", (kyberErr as Error).message?.slice(0, 200));
    built = await buildViaParaSwap(cfg, sender, tokenIn, tokenOut, req.amount, req.slippageBps);
  }

  // 3) Check ERC-20 allowance for non-native tokenIn
  let approvalTransaction: BaseUnsignedTx | undefined;
  let needsApproval = false;
  if (!isNativeEth(tokenIn)) {
    let currentAllowance = 0n;
    try {
      const { result } = await baseRpcCall<string>(
        cfg,
        "eth_call",
        [{ to: tokenIn, data: encodeAllowance(sender, built.spenderAddress) }, "latest"],
        3000,
      );
      if (typeof result === "string" && /^0x[0-9a-fA-F]{64}$/.test(result)) {
        currentAllowance = BigInt(result);
      }
    } catch {
      currentAllowance = 0n;
    }
    if (currentAllowance < amountBig) {
      needsApproval = true;
      approvalTransaction = {
        chainId: 8453,
        from: sender,
        to: tokenIn,
        data: encodeApprove(built.spenderAddress, amountBig),
        value: "0x0",
        gas: "65000",
      };
    }
  }

  const swapTransaction: BaseUnsignedTx = {
    chainId: 8453,
    from: sender,
    to: built.routerAddress,
    data: built.data,
    value: built.valueHex,
    gas: built.gas,
  };

  // 4) Simulate approval (if needed) + swap sequentially via eth_simulateV1
  const simCalls: SimCallInput[] = [];
  if (approvalTransaction) {
    simCalls.push({ from: sender, to: approvalTransaction.to, data: approvalTransaction.data, value: "0x0" });
  }
  simCalls.push({ from: sender, to: swapTransaction.to, data: swapTransaction.data, value: swapTransaction.value });

  let simResult: Awaited<ReturnType<typeof baseSimulateV1>>;
  try {
    simResult = await baseSimulateV1(cfg, simCalls, 6000);
  } catch (e) {
    throw new SwapBlockedError(422, {
      error: "SIMULATION_FAILED",
      message: "Base swap simulation RPC failed; transaction not returned.",
      revertReason: (e as Error).message?.slice(0, 200),
      preflight: preflight.map((p) => ({ address: p.address, verdict: p.verdict, riskScore: p.riskScore, flags: p.flags })),
    });
  }

  if (simResult.calls.length < simCalls.length) {
    throw new SwapBlockedError(422, {
      error: "SIMULATION_FAILED",
      message: "Incomplete eth_simulateV1 response; transaction not returned.",
      preflight: preflight.map((p) => ({ address: p.address, verdict: p.verdict, riskScore: p.riskScore, flags: p.flags })),
    });
  }

  const failedCall = simResult.calls.find((c) => !c.success);
  if (failedCall) {
    throw new SwapBlockedError(422, {
      error: "SIMULATION_FAILED",
      message: "Swap transaction reverted during simulation; not returned.",
      revertReason: failedCall.revertReason ?? failedCall.errorMessage ?? "execution reverted",
      preflight: preflight.map((p) => ({ address: p.address, verdict: p.verdict, riskScore: p.riskScore, flags: p.flags })),
    });
  }

  const swapOutcome = simResult.calls[simResult.calls.length - 1];
  const parsed = parseSimLogs(swapOutcome.logs, sender);

  // Verify output lands with sender
  let outputLanded = false;
  if (isNativeEth(tokenOut)) {
    outputLanded = parsed.ethDeltaWei > 0n;
  } else {
    const outDelta = parsed.tokenDeltas.find((d) => d.token === tokenOut);
    outputLanded = Boolean(outDelta && BigInt(outDelta.deltaRaw) > 0n);
  }
  if (!outputLanded) {
    throw new SwapBlockedError(422, {
      error: "SIMULATION_FAILED",
      message: "Simulated swap did not credit tokenOut to sender; transaction not returned.",
      tokenDeltas: parsed.tokenDeltas,
      preflight: preflight.map((p) => ({ address: p.address, verdict: p.verdict, riskScore: p.riskScore, flags: p.flags })),
    });
  }

  const totalGas = simResult.calls.reduce((s, c) => s + c.gasUsed, 0n);
  const outBig = BigInt(built.outAmount || "0");
  const minOut = ((outBig * BigInt(10_000 - req.slippageBps)) / 10_000n).toString();

  return {
    chain: "base",
    verdict,
    swapTransaction,
    ...(approvalTransaction ? { approvalTransaction } : {}),
    needsApproval,
    slippageBps: req.slippageBps,
    quote: {
      inAmount: built.inAmount,
      outAmount: built.outAmount,
      minOut,
      priceImpactPct: built.priceImpactPct,
      routeLabels: built.routeLabels,
      aggregator: built.aggregator,
    },
    simulation: {
      success: true,
      gasUsed: totalGas.toString(),
      tokenDeltas: parsed.tokenDeltas,
    },
    preflight,
    latencyMs: Math.round(performance.now() - started),
  };
}

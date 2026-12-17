import { type Config, VERSION } from "./config.js";

export const preflightInputSchema = {
  type: "object",
  required: ["mint"],
  properties: {
    mint: { type: "string", description: "SPL or Token-2022 mint address (base58)" },
    amountSol: { type: "number", default: 1.0, description: "Trade size in SOL used for the live quote" },
    side: { type: "string", enum: ["buy", "sell"], default: "buy" },
  },
  additionalProperties: false,
} as const;

export const preflightOutputSchema = {
  type: "object",
  required: ["mint", "verdict", "riskScore", "flags", "token2022Extensions", "holderMetrics", "execution", "cached", "latencyMs"],
  properties: {
    mint: { type: "string" },
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "BLOCK"] },
    riskScore: { type: "integer", minimum: 0, maximum: 100 },
    flags: { type: "array", items: { type: "string" } },
    token2022Extensions: { type: "array", items: { type: "string" } },
    holderMetrics: {
      type: "object",
      properties: { top10ConcentrationPct: { type: ["number", "null"] }, slot0BundleDetected: { type: "boolean" } },
    },
    execution: {
      type: "object",
      properties: {
        priceImpactPct: { type: ["number", "null"] },
        recommendedSlippageBps: { type: "integer" },
        recommendedPriorityFeeMicroLamports: { type: "integer" },
        liquidityDepthSolEst: { type: ["number", "null"] },
        routeLabels: { type: "array", items: { type: "string" } },
      },
    },
    cached: { type: "boolean" },
    latencyMs: { type: "integer" },
  },
} as const;

export const preflightExample = {
  mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  verdict: "SAFE",
  riskScore: 10,
  flags: ["MINT_REVOKED", "FREEZE_REVOKED", "METADATA_MUTABLE"],
  token2022Extensions: [],
  holderMetrics: { top10ConcentrationPct: 21.4, slot0BundleDetected: false },
  execution: { priceImpactPct: 0.02, recommendedSlippageBps: 60, recommendedPriorityFeeMicroLamports: 50000, liquidityDepthSolEst: 5000, routeLabels: ["Meteora DLMM"] },
  cached: false,
  latencyMs: 142,
};

export const swapInputSchema = {
  type: "object",
  required: ["userPublicKey", "inputMint", "outputMint", "amountLamports"],
  properties: {
    userPublicKey: { type: "string", description: "Agent wallet public key (fee payer & signer)" },
    inputMint: { type: "string" },
    outputMint: { type: "string" },
    amountLamports: { type: "string", description: "Input amount in base units (lamports for SOL)" },
  },
  additionalProperties: false,
} as const;

export const swapOutputSchema = {
  type: "object",
  required: ["verdict", "swapTransactionBase64", "lastValidBlockHeight", "simulationUnitsConsumed", "preflight"],
  properties: {
    verdict: { type: "string", enum: ["SAFE", "CAUTION"] },
    swapTransactionBase64: { type: "string", description: "Unsigned versioned transaction; sign and send it yourself" },
    lastValidBlockHeight: { type: "integer" },
    simulationUnitsConsumed: { type: ["integer", "null"] },
    slippageBps: { type: "integer" },
    quote: { type: "object" },
    preflight: { type: "array", items: preflightOutputSchema },
    latencyMs: { type: "integer" },
  },
} as const;

export const swapExample = {
  verdict: "SAFE",
  swapTransactionBase64: "AQAAAA...",
  lastValidBlockHeight: 123456,
  simulationUnitsConsumed: 84200,
  slippageBps: 60,
  quote: { inAmount: "100000000", outAmount: "123456789", priceImpactPct: 0.02, routeLabels: ["Meteora DLMM"] },
  preflight: [preflightExample],
  latencyMs: 640,
};

export function discoveryDocument(config: Config) {
  const base = config.publicBaseUrl;
  const endpoints = [
    {
      resource: base + "/v1/preflight",
      method: "POST",
      description: "Pre-execution Solana token safety + execution check: mint/freeze authority, Token-2022 extensions, holder concentration, creation-slot bundles, Jupiter price impact, recommended slippage & priority fee.",
      price: config.priceUsd.preflight,
      inputSchema: preflightInputSchema,
      outputSchema: preflightOutputSchema,
      example: { input: { mint: preflightExample.mint, amountSol: 1, side: "buy" }, output: preflightExample },
    },
    {
      resource: base + "/v1/build-safe-swap",
      method: "POST",
      description: "Runs the preflight gate (rejects BLOCK tokens with 422), builds a Jupiter swap with computed slippage and priority fee, and simulates it via Helius before returning the unsigned transaction.",
      price: config.priceUsd.buildSafeSwap,
      inputSchema: swapInputSchema,
      outputSchema: swapOutputSchema,
      example: { output: swapExample },
    },
  ];
  return {
    version: 1,
    x402Version: 2,
    name: config.serviceName,
    serviceVersion: VERSION,
    description: "Headless pre-trade safety & swap-routing intelligence for autonomous Solana trading agents. Pay per call in USDC via x402 V2. No accounts, no API keys.",
    resources: endpoints.map((e) => e.resource),
    payment: {
      scheme: "exact",
      network: config.network,
      asset: config.usdcMint,
      assetSymbol: "USDC",
      payTo: config.payTo || null,
      facilitator: config.facilitatorUrl,
      paymentHeader: "PAYMENT-SIGNATURE",
      paymentRequiredHeader: "PAYMENT-REQUIRED",
      paymentResponseHeader: "PAYMENT-RESPONSE",
    },
    freeTier: { callsPerDayPerIp: config.freeTierDailyLimit, resetsAt: "00:00 UTC" },
    endpoints,
    free: [{ resource: base + "/health", method: "GET" }, { resource: base + "/.well-known/x402", method: "GET" }],
    mcp: { package: "viper402-mcp", command: "npx -y viper402-mcp", env: ["VIPER402_API_URL", "SOLANA_PRIVATE_KEY (optional)"] },
  };
}

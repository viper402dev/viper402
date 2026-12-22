import { z } from "zod";

const solanaAddress = z
  .string()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "Must be a valid base58 Solana address");

const evmAddress = z
  .string()
  .regex(/^0x[0-9a-fA-F]{40}$/, "Must be a valid 0x-prefixed 40-hex EVM address");

const tradeSide = z.enum(["buy", "sell"]).describe("Trade direction (default: buy)");

export const solanaPreflightSchema = z
  .object({
    mint: solanaAddress.describe("Base58 Solana SPL or Token-2022 mint address"),
    amountSol: z
      .number()
      .gt(0)
      .max(100000)
      .optional()
      .describe("Trade size in SOL used for the price-impact quote (default: 1)"),
    side: tradeSide.optional(),
  })
  .strict();

export const solanaBatchPreflightSchema = z
  .object({
    mints: z
      .array(solanaAddress.describe("Base58 Solana SPL or Token-2022 mint address"))
      .min(1)
      .max(10)
      .describe("1 to 10 Solana token mint addresses to screen in one $0.04 call"),
    amountSol: z
      .number()
      .gt(0)
      .max(100000)
      .optional()
      .describe("Trade size in SOL used for price-impact quotes (default: 1)"),
    side: tradeSide.optional(),
  })
  .strict();

export const solanaHolderRiskSchema = z
  .object({
    mint: solanaAddress.describe("Base58 Solana SPL or Token-2022 mint address"),
  })
  .strict();

export const solanaSimulateTxSchema = z
  .object({
    transaction: z
      .string()
      .min(1)
      .describe("Base64-encoded unsigned or partially-signed Solana transaction (legacy or v0)"),
    signer: solanaAddress
      .optional()
      .describe("Wallet public key to evaluate impact for (default: fee payer)"),
    expectedProgramIds: z
      .array(solanaAddress.describe("Expected Solana program ID (base58)"))
      .max(64)
      .optional()
      .describe("Programs you expect the transaction to invoke; any unexpected program triggers BLOCK"),
    maxSolOut: z
      .number()
      .gt(0)
      .optional()
      .describe("Maximum SOL the signer may lose; exceeding it triggers BLOCK"),
  })
  .strict();

export const solanaBuildSafeSwapSchema = z
  .object({
    userPublicKey: solanaAddress.describe("Agent wallet public key (base58) that will sign the transaction"),
    inputMint: solanaAddress.describe(
      "Mint being sold (So11111111111111111111111111111111111111112 for SOL)",
    ),
    outputMint: solanaAddress.describe("Mint being bought"),
    amountLamports: z
      .string()
      .regex(/^[1-9][0-9]{0,19}$/, "Must be a positive integer string in smallest base units")
      .describe("Input amount in smallest base units (lamports for SOL) as an integer string"),
    slippageBps: z
      .number()
      .int()
      .min(1)
      .max(10000)
      .optional()
      .describe("Optional slippage ceiling in basis points; refuses if required slippage is higher"),
    maxRiskScore: z
      .number()
      .int()
      .min(0)
      .max(100)
      .optional()
      .describe("Optional risk ceiling (0-100); refuses if any gated token scores higher"),
  })
  .strict();

export const basePreflightSchema = z
  .object({
    address: evmAddress.describe("Base (eip155:8453) ERC-20 contract address"),
    amountUsd: z
      .number()
      .gt(0)
      .optional()
      .describe("Optional trade size in USD for the price-impact estimate"),
    side: tradeSide.optional(),
  })
  .strict();

export const baseBatchPreflightSchema = z
  .object({
    addresses: z
      .array(evmAddress.describe("Base (eip155:8453) ERC-20 contract address"))
      .min(1)
      .max(10)
      .describe("1 to 10 Base ERC-20 contract addresses to screen in one $0.04 call"),
    amountUsd: z
      .number()
      .gt(0)
      .optional()
      .describe("Optional trade size in USD for price-impact estimates"),
    side: tradeSide.optional(),
  })
  .strict();

export const baseHolderRiskSchema = z
  .object({
    address: evmAddress.describe("Base (eip155:8453) ERC-20 contract address"),
  })
  .strict();

export const baseSimulateTxSchema = z
  .object({
    from: evmAddress.describe("Sender Base EVM address"),
    to: evmAddress.describe("Target contract or recipient Base EVM address"),
    data: z
      .string()
      .regex(/^0x([0-9a-fA-F]{2})*$/, "Must be 0x-prefixed hex calldata")
      .describe("0x-prefixed hex calldata"),
    value: z
      .string()
      .optional()
      .describe("Optional ETH value in wei (decimal string or 0x-hex)"),
    maxEthOut: z
      .number()
      .min(0)
      .optional()
      .describe("Maximum ETH the sender may spend; exceeding it triggers BLOCK"),
    expectedRecipient: evmAddress
      .optional()
      .describe("Expected recipient address; mismatch triggers BLOCK"),
  })
  .strict();

export const baseBuildSafeSwapSchema = z
  .object({
    sender: evmAddress.describe("Sender Base EVM address"),
    tokenIn: evmAddress.describe(
      "Input ERC-20 address or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH",
    ),
    tokenOut: evmAddress.describe(
      "Output ERC-20 address or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH",
    ),
    amount: z
      .string()
      .regex(/^[1-9][0-9]{0,38}$/, "Must be a positive integer string in smallest base units")
      .describe("Input amount in smallest base units as an integer string"),
    slippageBps: z
      .number()
      .int()
      .min(1)
      .max(5000)
      .optional()
      .describe("Optional slippage ceiling in basis points (1-5000)"),
  })
  .strict();

export const VIPER402_ACTIONS = [
  "viper402_solana_preflight",
  "viper402_solana_batch_preflight",
  "viper402_solana_holder_risk",
  "viper402_solana_simulate_tx",
  "viper402_solana_build_safe_swap",
  "viper402_base_preflight",
  "viper402_base_batch_preflight",
  "viper402_base_holder_risk",
  "viper402_base_simulate_tx",
  "viper402_base_build_safe_swap",
] as const;

export type Viper402ActionName = (typeof VIPER402_ACTIONS)[number];

export interface Viper402ActionSpec {
  name: Viper402ActionName;
  path: string;
  priceUsd: string;
  description: string;
  schema: z.ZodTypeAny;
}

export const VIPER402_ACTION_SPECS: readonly Viper402ActionSpec[] = [
  {
    name: "viper402_solana_preflight",
    path: "/v1/preflight",
    priceUsd: "$0.01",
    description:
      "Pre-trade safety check for one Solana SPL / Token-2022 token ($0.01 USDC via x402). Returns SAFE / CAUTION / BLOCK verdict, 0-100 risk score, mint/freeze authority, Token-2022 extensions, holder concentration, honeypot route check, and recommended slippage + priority fee. Call BEFORE any Solana swap and refuse BLOCK tokens.",
    schema: solanaPreflightSchema,
  },
  {
    name: "viper402_solana_batch_preflight",
    path: "/v1/batch-preflight",
    priceUsd: "$0.04",
    description:
      "Batch pre-trade safety check for 1-10 Solana tokens in a single $0.04 USDC settlement (60% cheaper per token than single preflight). Returns per-mint SAFE / CAUTION / BLOCK verdicts plus summary counts. Preferred when screening multiple Solana tokens.",
    schema: solanaBatchPreflightSchema,
  },
  {
    name: "viper402_solana_holder_risk",
    path: "/v1/holder-risk",
    priceUsd: "$0.025",
    description:
      "Deep Solana top-holder, whale, LP concentration, and v1.6 deployerRisk + clusterRisk analysis ($0.025 USDC). Flags serial rug deployers, creator holdings, insider networks/clusters, and EOA whale concentration. Call BEFORE sizing into a Solana token.",
    schema: solanaHolderRiskSchema,
  },
  {
    name: "viper402_solana_simulate_tx",
    path: "/v1/simulate-tx",
    priceUsd: "$0.02",
    description:
      "Fail-closed pre-sign Solana transaction firewall ($0.02 USDC). Decodes base64 legacy/v0 transactions, flags wallet drainers (System Assign, SPL SetAuthority, delegate approvals, foreign CloseAccount, unexpected programs), simulates on mainnet, and returns balance deltas with SAFE / CAUTION / BLOCK. Call BEFORE signing and never sign BLOCK.",
    schema: solanaSimulateTxSchema,
  },
  {
    name: "viper402_solana_build_safe_swap",
    path: "/v1/build-safe-swap",
    priceUsd: "$0.025",
    description:
      "Preflight-gated Solana Jupiter swap builder ($0.025 USDC). Refuses BLOCK tokens and returns an unsigned, simulated swapTransactionBase64 for the agent wallet to sign and broadcast. Never signs or sends.",
    schema: solanaBuildSafeSwapSchema,
  },
  {
    name: "viper402_base_preflight",
    path: "/v1/base/preflight",
    priceUsd: "$0.01",
    description:
      "Pre-trade safety check for one Base (eip155:8453) ERC-20 token ($0.01 USDC via x402). Returns SAFE / CAUTION / BLOCK verdict, 0-100 risk score, honeypot/tax/proxy/mintable/blacklist/pausable/owner-control flags, Base DEX liquidity, holder concentration, and price-impact hint. Call BEFORE any Base swap and refuse BLOCK tokens.",
    schema: basePreflightSchema,
  },
  {
    name: "viper402_base_batch_preflight",
    path: "/v1/base/batch-preflight",
    priceUsd: "$0.04",
    description:
      "Batch pre-trade safety check for 1-10 Base (eip155:8453) ERC-20 tokens in a single $0.04 USDC settlement (60% cheaper per token than single preflight). Returns per-token SAFE / CAUTION / BLOCK verdicts plus summary counts. Preferred when screening multiple Base tokens.",
    schema: baseBatchPreflightSchema,
  },
  {
    name: "viper402_base_holder_risk",
    path: "/v1/base/holder-risk",
    priceUsd: "$0.025",
    description:
      "Deep Base (eip155:8453) ERC-20 top-holder, whale, LP lock, and v1.6 deployerRisk + clusterRisk analysis ($0.025 USDC). Flags honeypot_with_same_creator serial ruggers, hidden/reclaimable owners, sniper bundles, deployer-owner clusters, and EOA whale concentration. Call BEFORE sizing into a Base token.",
    schema: baseHolderRiskSchema,
  },
  {
    name: "viper402_base_simulate_tx",
    path: "/v1/base/simulate-tx",
    priceUsd: "$0.02",
    description:
      "Fail-closed pre-sign Base (eip155:8453) transaction firewall ($0.02 USDC). Decodes ERC-20 / ERC-721 / Permit2 / Multicall / router calldata, screens targets & spenders via GoPlus + Sourcify v2, and simulates with eth_simulateV1. Call BEFORE signing and never sign BLOCK.",
    schema: baseSimulateTxSchema,
  },
  {
    name: "viper402_base_build_safe_swap",
    path: "/v1/base/build-safe-swap",
    priceUsd: "$0.025",
    description:
      "Preflight-gated Base (eip155:8453) swap builder ($0.025 USDC). Refuses BLOCK tokens, quotes & builds via KyberSwap (ParaSwap fallback), adds ERC-20 approvalTransaction when needed, and simulates via eth_simulateV1. Returns unsigned transaction(s) only.",
    schema: baseBuildSafeSwapSchema,
  },
] as const;

export const VIPER402_ENDPOINTS: Record<Viper402ActionName, string> = Object.fromEntries(
  VIPER402_ACTION_SPECS.map((s) => [s.name, "POST " + s.path]),
) as Record<Viper402ActionName, string>;

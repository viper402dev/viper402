import { z } from "zod";
import type { ActionExample } from "solana-agent-kit";

const solanaAddress = z
  .string()
  .regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "Must be a valid base58 Solana address");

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
    userPublicKey: solanaAddress
      .optional()
      .describe("Agent wallet public key (base58) that will sign the transaction (defaults to connected SolanaAgentKit wallet)"),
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

export type SolanaPreflightInput = z.infer<typeof solanaPreflightSchema>;
export type SolanaBatchPreflightInput = z.infer<typeof solanaBatchPreflightSchema>;
export type SolanaHolderRiskInput = z.infer<typeof solanaHolderRiskSchema>;
export type SolanaSimulateTxInput = z.infer<typeof solanaSimulateTxSchema>;
export type SolanaBuildSafeSwapInput = z.infer<typeof solanaBuildSafeSwapSchema>;

export const VIPER402_ACTIONS = [
  "viper402Preflight",
  "viper402BatchPreflight",
  "viper402HolderRisk",
  "viper402SimulateTx",
  "viper402BuildSafeSwap",
] as const;

export type Viper402ActionName = (typeof VIPER402_ACTIONS)[number];

export interface Viper402ActionSpec {
  name: Viper402ActionName;
  actionId: string;
  path: string;
  priceUsd: string;
  similes: string[];
  description: string;
  examples: ActionExample[][];
  schema: z.ZodTypeAny;
}

const BONK_MINT = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WSOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

export const VIPER402_ACTION_SPECS: readonly Viper402ActionSpec[] = [
  {
    name: "viper402Preflight",
    actionId: "VIPER402_PREFLIGHT",
    path: "/v1/preflight",
    priceUsd: "$0.01",
    similes: [
      "check solana token safety",
      "preflight solana mint",
      "rug check solana token",
      "viper402 preflight",
      "screen token before buying",
    ],
    description:
      "Pre-trade safety check for a Solana SPL or Token-2022 mint ($0.01 USDC via x402). Returns SAFE / CAUTION / BLOCK verdict, riskScore (0-100), Token-2022 traps (permanent delegate, freeze/mint authority, high transfer fee), holder concentration, and live Jupiter price impact. Call BEFORE buying any Solana token; refuse on BLOCK.",
    examples: [
      [
        {
          input: { mint: BONK_MINT, amountSol: 1, side: "buy" },
          output: {
            status: "success",
            verdict: "SAFE",
            decision: "PROCEED",
            blocked: false,
            riskScore: 10,
          },
          explanation: "Run a Solana pre-trade safety check on BONK before buying 1 SOL.",
        },
      ],
    ],
    schema: solanaPreflightSchema,
  },
  {
    name: "viper402BatchPreflight",
    actionId: "VIPER402_BATCH_PREFLIGHT",
    path: "/v1/batch-preflight",
    priceUsd: "$0.04",
    similes: [
      "batch check solana tokens",
      "screen multiple solana mints",
      "viper402 batch preflight",
      "bulk rug check solana",
    ],
    description:
      "Batch pre-trade safety check for 1-10 Solana mints in a single $0.04 USDC settlement (60% cheaper per token than single preflight). Returns per-token SAFE / CAUTION / BLOCK verdicts plus summary counts. Preferred when screening multiple Solana candidates.",
    examples: [
      [
        {
          input: { mints: [BONK_MINT, USDC_MINT], amountSol: 1 },
          output: {
            status: "success",
            count: 2,
            safeCount: 2,
            cautionCount: 0,
            blockCount: 0,
            decision: "PROCEED",
            blocked: false,
          },
          explanation: "Screen multiple Solana token mints in one batch call.",
        },
      ],
    ],
    schema: solanaBatchPreflightSchema,
  },
  {
    name: "viper402HolderRisk",
    actionId: "VIPER402_HOLDER_RISK",
    path: "/v1/holder-risk",
    priceUsd: "$0.025",
    similes: [
      "check solana holder risk",
      "analyze token whales and deployer",
      "viper402 holder risk",
      "detect sniper bundles and clusters",
    ],
    description:
      "Deep Solana top-20 holder, whale, sniper-bundle, and v1.6 deployerRisk + clusterRisk analysis ($0.025 USDC). Flags serial ruggers, coordinated funding clusters, creator dumps, and non-LP whale concentration. Call BEFORE sizing into a Solana token.",
    examples: [
      [
        {
          input: { mint: BONK_MINT },
          output: {
            status: "success",
            verdict: "SAFE",
            decision: "PROCEED",
            blocked: false,
            riskScore: 15,
          },
          explanation: "Inspect top-holder concentration, deployerRisk, and clusterRisk for BONK.",
        },
      ],
    ],
    schema: solanaHolderRiskSchema,
  },
  {
    name: "viper402SimulateTx",
    actionId: "VIPER402_SIMULATE_TX",
    path: "/v1/simulate-tx",
    priceUsd: "$0.02",
    similes: [
      "simulate solana transaction",
      "firewall solana tx before signing",
      "viper402 simulate tx",
      "check transaction for drainer",
    ],
    description:
      "Fail-closed pre-sign Solana transaction firewall ($0.02 USDC). Simulates legacy or v0 transactions, computes net SOL/SPL balance deltas for the signer, and detects hidden SetAuthority, Approve, CloseAccount, drainers, and unexpected programs. Call BEFORE signing and never sign BLOCK.",
    examples: [
      [
        {
          input: { transaction: "<base64-encoded-tx>", maxSolOut: 0.5 },
          output: {
            status: "success",
            verdict: "SAFE",
            safeToSign: true,
            decision: "PROCEED",
            blocked: false,
          },
          explanation: "Simulate an unsigned Solana transaction with a 0.5 SOL outflow cap before signing.",
        },
      ],
    ],
    schema: solanaSimulateTxSchema,
  },
  {
    name: "viper402BuildSafeSwap",
    actionId: "VIPER402_BUILD_SAFE_SWAP",
    path: "/v1/build-safe-swap",
    priceUsd: "$0.025",
    similes: [
      "build safe solana swap",
      "preflight gated jupiter swap",
      "viper402 build safe swap",
      "create safe unsigned swap transaction",
    ],
    description:
      "Preflight-gated Solana swap builder ($0.025 USDC). Refuses BLOCK tokens, computes safe slippage & priority fee, builds a simulated unsigned Jupiter v0 transaction, and enforces optional slippageBps / maxRiskScore ceilings. Returns unsigned swapTransactionBase64 only.",
    examples: [
      [
        {
          input: {
            inputMint: WSOL_MINT,
            outputMint: BONK_MINT,
            amountLamports: "100000000",
            slippageBps: 150,
          },
          output: {
            status: "success",
            verdict: "SAFE",
            decision: "PROCEED",
            blocked: false,
            swapTransactionBase64: "<unsigned-v0-tx>",
          },
          explanation: "Build a preflight-gated unsigned swap from 0.1 SOL to BONK.",
        },
      ],
    ],
    schema: solanaBuildSafeSwapSchema,
  },
] as const;

export const VIPER402_ENDPOINTS: Record<Viper402ActionName, string> = Object.fromEntries(
  VIPER402_ACTION_SPECS.map((s) => [s.name, "POST " + s.path]),
) as Record<Viper402ActionName, string>;

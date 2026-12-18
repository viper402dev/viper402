import type { Viper402Client, BuildSafeSwapParams, BatchPreflightParams, PreflightParams, SimulateTxParams, BasePreflightParams, BaseBatchPreflightParams, BaseHolderRiskParams, BaseSimulateTxParams, BaseBuildSafeSwapParams } from "./index.js";

export type JsonSchema = Record<string, unknown>;

/**
 * Framework-neutral tool definition. The shape (name, description, JSON Schema parameters, async execute)
 * maps directly onto Solana Agent Kit actions, Vercel AI SDK tool({ description, parameters: jsonSchema(...), execute }),
 * OpenAI function calling and LangChain DynamicStructuredTool({ name, description, schema, func }).
 */
export interface Viper402Tool<A = any, R = unknown> {
  name: string;
  description: string;
  parameters: JsonSchema;
  execute: (args: A) => Promise<R>;
}

const mint = { type: "string", description: "Base58 Solana SPL or Token-2022 mint address", pattern: "^[1-9A-HJ-NP-Za-km-z]{32,44}$" };
const amountSol = { type: "number", exclusiveMinimum: 0, maximum: 100000, description: "Trade size in SOL used for the price-impact quote (default 1)" };
const side = { type: "string", enum: ["buy", "sell"], description: "Trade direction (default buy)" };

/** Create the six Viper402 tools (5 Solana + 1 Base) bound to a client. */
export function createViper402Tools(client: Viper402Client): Viper402Tool[] {
  const preflight: Viper402Tool<PreflightParams> = {
    name: "viper402_preflight",
    description: "Pre-trade safety check for one Solana token before buying or selling it. Returns a SAFE / CAUTION / BLOCK verdict, 0-100 risk score, flags (mint/freeze authority, Token-2022 extensions, holder concentration, honeypot route), and recommended slippage and priority fee. Do not trade BLOCK tokens.",
    parameters: { type: "object", properties: { mint, amountSol, side }, required: ["mint"], additionalProperties: false },
    execute: (args) => client.preflight(args),
  };
  const batch: Viper402Tool<BatchPreflightParams> = {
    name: "viper402_batch_preflight",
    description: "Pre-trade safety check for a watchlist of 1-10 Solana tokens in one call. Returns per-mint verdicts plus safeCount / cautionCount / blockCount / errorCount.",
    parameters: { type: "object", properties: { mints: { type: "array", items: mint, minItems: 1, maxItems: 10 }, amountSol, side }, required: ["mints"], additionalProperties: false },
    execute: (args) => client.batchPreflight(args),
  };
  const holders: Viper402Tool<{ mint: string }> = {
    name: "viper402_holder_risk",
    description: "Top-holder, whale and LP concentration risk for one Solana token. Resolves the top 20 holders on-chain, separates DEX pools / protocol vaults from wallets, and returns top1/5/10 EOA concentration, whale counts, LP share, the top 10 holders and a SAFE / CAUTION / BLOCK verdict. Use before sizing into a token.",
    parameters: { type: "object", properties: { mint }, required: ["mint"], additionalProperties: false },
    execute: (args) => client.holderRisk(args.mint),
  };
  const simulate: Viper402Tool<SimulateTxParams> = {
    name: "viper402_simulate_tx",
    description: "Fail-closed pre-sign firewall: call this BEFORE signing any Solana transaction. Decodes the base64 tx (legacy or v0), flags wallet-drainer and takeover instructions (System Assign, SPL SetAuthority, delegate approvals, foreign CloseAccount, unknown programs), simulates it on mainnet and returns the signer's SOL / token balance changes with a SAFE / CAUTION / BLOCK verdict. Never sign BLOCK.",
    parameters: {
      type: "object",
      properties: {
        transaction: { type: "string", description: "Base64-encoded unsigned or partially-signed Solana transaction" },
        signer: { ...mint, description: "Wallet to evaluate impact for (default: fee payer)" },
        expectedProgramIds: { type: "array", items: { ...mint, description: "Program id (base58)" }, maxItems: 64, description: "Programs you expect the tx to invoke; anything else => BLOCK" },
        maxSolOut: { type: "number", exclusiveMinimum: 0, description: "Max SOL the signer may lose; above it => BLOCK" },
      },
      required: ["transaction"],
      additionalProperties: false,
    },
    execute: (args) => client.simulateTx(args),
  };
  const swap: Viper402Tool<BuildSafeSwapParams> = {
    name: "viper402_build_safe_swap",
    description: "Build an unsigned, simulated Jupiter swap transaction that only builds if the tokens pass the Viper402 safety gate (BLOCK is refused). Returns swapTransactionBase64 for the agent wallet to sign and send; it never signs or sends.",
    parameters: {
      type: "object",
      properties: {
        userPublicKey: { ...mint, description: "Agent wallet public key (base58) that will sign the transaction" },
        inputMint: { ...mint, description: "Mint being sold (So11111111111111111111111111111111111111112 for SOL)" },
        outputMint: { ...mint, description: "Mint being bought" },
        amountLamports: { type: "string", pattern: "^[1-9][0-9]{0,19}$", description: "Input amount in base units, as an integer string" },
        slippageBps: { type: "integer", minimum: 1, maximum: 10000, description: "Optional slippage ceiling; refuse if the required slippage is higher" },
        maxRiskScore: { type: "integer", minimum: 0, maximum: 100, description: "Optional risk ceiling; refuse if any gated token scores higher" },
      },
      required: ["userPublicKey", "inputMint", "outputMint", "amountLamports"],
      additionalProperties: false,
    },
    execute: (args) => client.buildSafeSwap(args),
  };
  const basePreflight: Viper402Tool<BasePreflightParams> = {
    name: "viper402_base_preflight_token",
    description: "Pre-trade safety check for one Base (eip155:8453) ERC-20 token before buying or selling it (Uniswap, Aerodrome, Clanker, Virtuals, Base memecoins). Returns a SAFE / CAUTION / BLOCK verdict, 0-100 risk score, flags (honeypot, buy/sell tax, proxy, mintable, blacklist, pausable, owner balance control), Base DEX liquidity, holder concentration and an optional price-impact / slippage hint. Do not buy BLOCK tokens.",
    parameters: {
      type: "object",
      properties: {
        address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Base ERC-20 contract address (0x + 40 hex)" },
        amountUsd: { type: "number", exclusiveMinimum: 0, description: "Optional trade size in USD for the price-impact estimate" },
      },
      required: ["address"],
      additionalProperties: false,
    },
    execute: (args) => client.basePreflight(args),
  };
  const evm = { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" };
  const baseBatch: Viper402Tool<BaseBatchPreflightParams> = {
    name: "viper402_base_batch_preflight_tokens",
    description: "Pre-trade safety check for 1 to 10 Base (eip155:8453) ERC-20 token addresses in one call. Returns per-token SAFE / CAUTION / BLOCK verdicts plus summary counts.",
    parameters: {
      type: "object",
      properties: {
        addresses: { type: "array", items: { ...evm, description: "Base ERC-20 contract address" }, minItems: 1, maxItems: 10 },
        amountUsd: { type: "number", exclusiveMinimum: 0 },
        side: { type: "string", enum: ["buy", "sell"] },
      },
      required: ["addresses"],
      additionalProperties: false,
    },
    execute: (args) => client.baseBatchPreflight(args),
  };
  const baseHolders: Viper402Tool<BaseHolderRiskParams> = {
    name: "viper402_base_holder_risk",
    description: "Base (eip155:8453) ERC-20 top-holder, whale & LP concentration risk: raw and EOA top1/5/10/20 concentration, HHI, LP lock %, creator/owner share and SAFE / CAUTION / BLOCK verdict.",
    parameters: {
      type: "object",
      properties: { address: { ...evm, description: "Base ERC-20 contract address" } },
      required: ["address"],
      additionalProperties: false,
    },
    execute: (args) => client.baseHolderRisk(args),
  };
  const baseSimulate: Viper402Tool<BaseSimulateTxParams> = {
    name: "viper402_base_simulate_tx",
    description: "Fail-closed Base (eip155:8453) pre-sign transaction firewall: decodes ERC-20 / ERC-721 / Permit2 / Multicall / router calldata, screens targets & spenders via GoPlus + Sourcify v2, and simulates with eth_simulateV1.",
    parameters: {
      type: "object",
      properties: {
        from: { ...evm, description: "Sender Base EVM address" },
        to: { ...evm, description: "Target contract or recipient address" },
        data: { type: "string", pattern: "^0x([0-9a-fA-F]{2})*$", description: "0x-prefixed hex calldata" },
        value: { type: "string", description: "Optional ETH value in wei (decimal or 0x-hex)" },
        maxEthOut: { type: "number", minimum: 0 },
        expectedRecipient: { ...evm },
      },
      required: ["from", "to", "data"],
      additionalProperties: false,
    },
    execute: (args) => client.baseSimulateTx(args),
  };
  const baseSwap: Viper402Tool<BaseBuildSafeSwapParams> = {
    name: "viper402_base_build_safe_swap",
    description: "Preflight-gated Base (eip155:8453) swap builder: preflights non-canonical tokens, quotes & builds via KyberSwap (ParaSwap fallback), adds ERC-20 approvalTransaction if needed, and simulates via eth_simulateV1.",
    parameters: {
      type: "object",
      properties: {
        sender: { ...evm, description: "Sender Base EVM address" },
        tokenIn: { ...evm, description: "Input ERC-20 or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH" },
        tokenOut: { ...evm, description: "Output ERC-20 or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH" },
        amount: { type: "string", pattern: "^[1-9][0-9]{0,38}$", description: "Input amount in smallest base units" },
        slippageBps: { type: "integer", minimum: 1, maximum: 5000 },
      },
      required: ["sender", "tokenIn", "tokenOut", "amount"],
      additionalProperties: false,
    },
    execute: (args) => client.baseBuildSafeSwap(args),
  };
  return [preflight, batch, holders, simulate, swap, basePreflight, baseBatch, baseHolders, baseSimulate, baseSwap];
}

import type { ToolDef, ToolResult } from "./rpc.js";

/** Tiny schema-driven validator for the JSON Schemas below (no runtime deps). */
type Prop =
  | { type: "string"; description?: string; pattern?: string; minLength?: number; maxLength?: number; enum?: string[] }
  | { type: "number"; description?: string; exclusiveMinimum?: number; minimum?: number; maximum?: number }
  | { type: "array"; description?: string; items: Prop; minItems?: number; maxItems?: number }
  | ObjSchema;
interface ObjSchema { type: "object"; description?: string; properties: Record<string, Prop>; required: string[]; additionalProperties: false }

function checkValue(path: string, v: unknown, p: Prop): string | null {
  if (p.type === "string") {
    if (typeof v !== "string") return path + " must be a string";
    if (p.minLength !== undefined && v.length < p.minLength) return path + " is too short";
    if (p.maxLength !== undefined && v.length > p.maxLength) return path + " is too long";
    if (p.pattern && !new RegExp(p.pattern).test(v)) return path + " has an invalid format" + (p.description ? " (" + p.description + ")" : "");
    if (p.enum && !p.enum.includes(v)) return path + " must be one of " + p.enum.join(", ");
    return null;
  }
  if (p.type === "number") {
    if (typeof v !== "number" || !Number.isFinite(v)) return path + " must be a finite number";
    if (p.exclusiveMinimum !== undefined && !(v > p.exclusiveMinimum)) return path + " must be > " + p.exclusiveMinimum;
    if (p.minimum !== undefined && !(v >= p.minimum)) return path + " must be >= " + p.minimum;
    if (p.maximum !== undefined && !(v <= p.maximum)) return path + " must be <= " + p.maximum;
    return null;
  }
  if (p.type === "object") {
    if (!v || typeof v !== "object" || Array.isArray(v)) return path + " must be an object";
    const err = validateAgainst(p, v as Record<string, unknown>);
    return err ? path + "." + err : null;
  }
  if (!Array.isArray(v)) return path + " must be an array";
  if (p.minItems !== undefined && v.length < p.minItems) return path + " needs at least " + p.minItems + " item(s)";
  if (p.maxItems !== undefined && v.length > p.maxItems) return path + " allows at most " + p.maxItems + " item(s)";
  for (let i = 0; i < v.length; i++) { const e = checkValue(path + "[" + i + "]", v[i], p.items); if (e) return e; }
  return null;
}

export function validateAgainst(schema: ObjSchema, args: Record<string, unknown>): string | null {
  for (const k of schema.required) if (args[k] === undefined) return k + " is required";
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties[k];
    if (!p) return "unknown argument " + k;
    if (v === undefined) continue;
    const e = checkValue(k, v, p);
    if (e) return e;
  }
  return null;
}

const B58 = "^[1-9A-HJ-NP-Za-km-z]{32,44}$";
const EVM = "^0x[0-9a-fA-F]{40}$";
const addr = (description: string): Prop => ({ type: "string", pattern: B58, description });
const amountSol: Prop = { type: "number", exclusiveMinimum: 0, description: "Trade size in SOL used for the quote (default 1.0)" };
const side: Prop = { type: "string", enum: ["buy", "sell"], description: "Trade direction (default buy)" };
const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

export type Caller = (path: string, body: Record<string, unknown>) => Promise<ToolResult>;

interface Spec { name: string; title: string; description: string; path: string; schema: ObjSchema }

const SPECS: Spec[] = [
  {
    name: "preflight_token",
    title: "Solana token preflight safety check",
    description: "Before buying or selling a single Solana token, get a SAFE/CAUTION/BLOCK verdict, risk score and flags (mint/freeze authority, Token-2022 extensions, holder concentration, launch bundles), plus live Jupiter price impact, recommended slippage and priority fee. Scanning 2+ mints? Prefer batch_preflight_tokens ($0.04 for up to 10 mints in one settlement). Costs $0.01 USDC per call via x402 (15 free/day).",
    path: "/v1/preflight",
    schema: { type: "object", properties: { mint: addr("SPL or Token-2022 mint address (base58)"), amountSol, side }, required: ["mint"], additionalProperties: false },
  },
  {
    name: "batch_preflight_tokens",
    title: "Batch Solana token preflight (up to 10 mints)",
    description: "PREFERRED whenever scanning 2+ Solana tokens: preflight a whole watchlist of 1-10 Solana mints in ONE x402 settlement ($0.04 USDC total = $0.004/token, saving up to 60% in fees and round trips vs single calls). Returns per-mint SAFE/CAUTION/BLOCK verdicts, risk scores, flags, execution hints and summary counts (duplicates removed; failed mints isolated as ERROR). Counts as 1 of the 15 free calls/day.",
    path: "/v1/batch-preflight",
    schema: { type: "object", properties: { mints: { type: "array", items: addr("SPL or Token-2022 mint address (base58)"), minItems: 1, maxItems: 10, description: "1 to 10 SPL or Token-2022 mint addresses" }, amountSol, side }, required: ["mints"], additionalProperties: false },
  },
  {
    name: "holder_risk",
    title: "Solana top-holder, whale & LP concentration risk",
    description: "Who really holds a Solana token + deployer & insider-cluster risk: resolves the top 20 holders on-chain, labels DEX pools / bonding curves / protocol vaults (Raydium, Orca, Meteora, Pump.fun, Jupiter, Kamino...), enriches with RugCheck deployerRisk (creator share, prior tokens deployed, rugged flag, launchpad) and clusterRisk (insider networks, clustered supply %, LP lock %), and returns concentration, HHI, whale counts, top 10 holders and a SAFE/CAUTION/BLOCK verdict. Costs $0.025 USDC per call via x402 (15 free/day).",
    path: "/v1/holder-risk",
    schema: { type: "object", properties: { mint: addr("SPL or Token-2022 mint address (base58)") }, required: ["mint"], additionalProperties: false },
  },
  {
    name: "simulate_tx",
    title: "Pre-sign Solana transaction firewall (fail-closed)",
    description: "Call this BEFORE signing any Solana transaction. Decodes the base64 unsigned / partially-signed tx (legacy or v0, lookup tables resolved), flags wallet-drainer and takeover instructions (System Assign, SPL SetAuthority, token delegate approvals, CloseAccount to a foreign destination, burns, unknown or unexpected programs), simulates it on Solana mainnet and returns the signer's exact SOL and token balance changes with a SAFE/CAUTION/BLOCK verdict. Any simulation error returns BLOCK. Never sign a BLOCK transaction. Costs $0.02 USDC per call via x402 (counts as 1 of the 15 free calls/day).",
    path: "/v1/simulate-tx",
    schema: {
      type: "object",
      properties: {
        transaction: { type: "string", minLength: 4, maxLength: 4096, description: "Base64-encoded unsigned or partially-signed Solana transaction (legacy or v0)" },
        signer: addr("Wallet to evaluate impact for (default: fee payer)"),
        expectedProgramIds: { type: "array", items: addr("Program id (base58)"), maxItems: 64, description: "Programs you expect the tx to invoke; any other program except ComputeBudget / Memo => UNEXPECTED_PROGRAM (BLOCK)" },
        maxSolOut: { type: "number", exclusiveMinimum: 0, description: "Max SOL the signer may lose in simulation; above it => EXCEEDS_MAX_SOL_OUT (BLOCK)" },
      },
      required: ["transaction"],
      additionalProperties: false,
    },
  },
  {
    name: "build_safe_swap",
    title: "Build a preflight-gated, simulated Jupiter swap",
    description: "Runs the safety gate (refuses BLOCK tokens), builds a Jupiter swap with computed slippage and priority fee, simulates it, and returns an UNSIGNED base64 transaction for your wallet to sign and send. Costs $0.015 USDC per call via x402.",
    path: "/v1/build-safe-swap",
    schema: {
      type: "object",
      properties: {
        userPublicKey: addr("Wallet that will sign and pay for the swap"),
        inputMint: addr("Mint being sold (So11111111111111111111111111111111111111112 for SOL)"),
        outputMint: addr("Mint being bought"),
        amountLamports: { type: "string", pattern: "^[1-9][0-9]{0,19}$", description: "Input amount in base units (lamports for SOL)" },
      },
      required: ["userPublicKey", "inputMint", "outputMint", "amountLamports"],
      additionalProperties: false,
    },
  },
  {
    name: "base_preflight_token",
    title: "Base ERC-20 token preflight safety check",
    description: "Before buying or selling a single Base (eip155:8453) ERC-20 token, get a SAFE/CAUTION/BLOCK verdict and 0-100 risk score from GoPlus contract permissions, Honeypot.is live buy/sell simulation and DexScreener Base liquidity, plus holder concentration and slippage hint. Scanning 2+ Base tokens? Prefer base_batch_preflight_tokens ($0.04 for up to 10 tokens in one settlement). Never buy BLOCK. Costs $0.01 USDC per call via x402 (15 free/day).",
    path: "/v1/base/preflight",
    schema: {
      type: "object",
      properties: {
        address: { type: "string", pattern: EVM, description: "Base ERC-20 contract address (0x + 40 hex characters)" },
        amountUsd: { type: "number", exclusiveMinimum: 0, description: "Optional intended trade size in USD for the price-impact estimate" },
      },
      required: ["address"],
      additionalProperties: false,
    },
  },
  {
    name: "base_batch_preflight_tokens",
    title: "Batch Base ERC-20 token preflight (up to 10 tokens — $0.04)",
    description: "PREFERRED whenever scanning 2+ Base ERC-20 tokens: preflight 1-10 Base addresses in ONE x402 settlement ($0.04 USDC total = $0.004/token, saving up to 60% in fees and round trips vs single calls). Returns per-token SAFE/CAUTION/BLOCK verdicts, risk scores, flags and summary counts (duplicates removed; failed tokens isolated as ERROR). Counts as 1 of the 15 free calls/day.",
    path: "/v1/base/batch-preflight",
    schema: {
      type: "object",
      properties: {
        addresses: { type: "array", items: { type: "string", pattern: EVM, description: "Base ERC-20 contract address (0x + 40 hex)" }, minItems: 1, maxItems: 10, description: "1 to 10 Base ERC-20 token addresses" },
        amountUsd: { type: "number", exclusiveMinimum: 0, description: "Optional trade size in USD (default 100)" },
        side,
      },
      required: ["addresses"],
      additionalProperties: false,
    },
  },
  {
    name: "base_holder_risk",
    title: "Base ERC-20 holder, deployer & sniper-bundle cluster risk",
    description: "Who really holds a Base (eip155:8453) ERC-20 token + deployer & sniper-bundle cluster risk: combines GoPlus token_security, Honeypot.is top-50 holders, DexScreener pair labeling and Base RPC eth_getCode into raw/EOA concentration, HHI, LP lock %, deployerRisk (creator/owner share, hidden/reclaimable owner, serial rugger) and clusterRisk (equal-balance sniper bundles, deployer/owner clusters) with 1:1 Solana parity and a SAFE/CAUTION/BLOCK verdict. Costs $0.025 USDC per call via x402 (15 free/day).",
    path: "/v1/base/holder-risk",
    schema: {
      type: "object",
      properties: {
        address: { type: "string", pattern: EVM, description: "Base ERC-20 contract address (0x + 40 hex characters)" },
      },
      required: ["address"],
      additionalProperties: false,
    },
  },
  {
    name: "base_simulate_tx",
    title: "Pre-sign Base transaction firewall (fail-closed)",
    description: "Call this BEFORE signing any Base (eip155:8453) transaction. Decodes ERC-20 / ERC-721 / Permit2 / Multicall / Base router calldata, screens targets and spenders via GoPlus address_security + approval_security and Sourcify v2, and simulates with eth_simulateV1 to return ETH/token deltas and a SAFE/CAUTION/BLOCK verdict. Any revert or RPC failure returns BLOCK. Costs $0.02 USDC per call via x402 (15 free/day).",
    path: "/v1/base/simulate-tx",
    schema: {
      type: "object",
      properties: {
        from: { type: "string", pattern: EVM, description: "Sender Base EVM address (0x + 40 hex)" },
        to: { type: "string", pattern: EVM, description: "Target contract or recipient address (0x + 40 hex)" },
        data: { type: "string", pattern: "^0x([0-9a-fA-F]{2})*$", description: "0x-prefixed hex calldata (use 0x for plain ETH transfer)" },
        value: { type: "string", description: "Optional ETH value in wei (decimal or 0x-hex string)" },
        approvals: {
          type: "array",
          maxItems: 10,
          items: {
            type: "object",
            properties: {
              token: { type: "string", pattern: EVM, description: "ERC-20 token address" },
              spender: { type: "string", pattern: EVM, description: "Spender address" },
            },
            required: ["token", "spender"],
            additionalProperties: false,
          },
          description: "Optional additional { token, spender } pairs to screen via GoPlus",
        },
        maxEthOut: { type: "number", minimum: 0, description: "Optional max ETH outflow allowed before BLOCK" },
        expectedRecipient: { type: "string", pattern: EVM, description: "Optional expected recipient of swap/transfer output" },
      },
      required: ["from", "to", "data"],
      additionalProperties: false,
    },
  },
  {
    name: "base_build_safe_swap",
    title: "Build a preflight-gated, simulated Base swap",
    description: "Preflights non-canonical Base ERC-20 tokens (refuses BLOCK tokens), quotes and builds an unsigned swap via KyberSwap (ParaSwap/Velora fallback), builds an ERC-20 approvalTransaction if allowance is low, and simulates sequentially with eth_simulateV1 before returning. Costs $0.015 USDC per call via x402.",
    path: "/v1/base/build-safe-swap",
    schema: {
      type: "object",
      properties: {
        sender: { type: "string", pattern: EVM, description: "Sender Base EVM address (0x + 40 hex)" },
        tokenIn: { type: "string", pattern: EVM, description: "Input ERC-20 address or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH" },
        tokenOut: { type: "string", pattern: EVM, description: "Output ERC-20 address or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH" },
        amount: { type: "string", pattern: "^[1-9][0-9]{0,38}$", description: "Input amount in smallest base units (wei / token decimals)" },
        slippageBps: { type: "number", minimum: 1, maximum: 5000, description: "Max slippage in basis points (default 50 = 0.5%)" },
      },
      required: ["sender", "tokenIn", "tokenOut", "amount"],
      additionalProperties: false,
    },
  },
];

export function buildTools(call: Caller): ToolDef[] {
  return SPECS.map((s) => ({
    name: s.name,
    title: s.title,
    description: s.description,
    inputSchema: s.schema as unknown as Record<string, unknown>,
    annotations: READ_ONLY,
    validate: (args) => validateAgainst(s.schema, args),
    run: (args) => call(s.path, args),
  }));
}

#!/usr/bin/env node
/**
 * viper402-mcp — MCP server exposing Viper402 tools to AI agents (Claude Code,
 * Cursor, elizaOS, Codex). Pays per call with x402 V2 (exact scheme, Solana USDC)
 * when SOLANA_PRIVATE_KEY is set; otherwise uses the opt-in 15/day free tier
 * (sends X-Viper402-Free-Tier: 1 on every /v1/* request).
 *
 * Env:
 *   VIPER402_API_URL     API base URL (default https://api.viper402.dev)
 *   SOLANA_PRIVATE_KEY   optional; base58 64-byte secret key or JSON byte array
 *   SOLANA_RPC_URL       optional; RPC used by the x402 client to build payments
 *   VIPER402_MAX_PRICE_USDC optional per-call spend cap (default 0.05)
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { x402Client, wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import type { PaymentRequirements } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { toClientSvmSigner } from "@x402/svm";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";
import { z } from "zod";

const API = (process.env.VIPER402_API_URL ?? "https://api.viper402.dev").replace(/\/+$/, "");
const MAX_ATOMIC = BigInt(Math.round(Number(process.env.VIPER402_MAX_PRICE_USDC ?? "0.05") * 1e6));
const log = (...a: unknown[]) => console.error("[viper402-mcp]", ...a); // stdout is the MCP channel

function parseSecret(raw: string): Uint8Array {
  const s = raw.trim();
  if (s.startsWith("[")) return new Uint8Array(JSON.parse(s) as number[]);
  return new Uint8Array(getBase58Encoder().encode(s));
}

async function makeFetch(): Promise<{ fetch: typeof fetch; payer: string | null }> {
  const raw = process.env.SOLANA_PRIVATE_KEY;
  if (!raw) return { fetch: globalThis.fetch, payer: null };
  const bytes = parseSecret(raw);
  if (bytes.length !== 64) throw new Error("SOLANA_PRIVATE_KEY must be a 64-byte secret key (base58 or JSON array)");
  const signer = toClientSvmSigner(await createKeyPairSignerFromBytes(bytes));
  // V2 only: register the exact SVM scheme for Solana CAIP-2 networks (no V1 registrations).
  const client = new x402Client((_v: number, reqs: PaymentRequirements[]) => {
    const ok = reqs.filter((r) => r.network.startsWith("solana:") && BigInt(r.amount) <= MAX_ATOMIC);
    if (!ok.length) throw new Error("No acceptable Solana payment option under the per-call cap");
    return ok[0]!;
  }).register("solana:*", new ExactSvmScheme(signer, process.env.SOLANA_RPC_URL ? { rpcUrl: process.env.SOLANA_RPC_URL } : undefined));
  return { fetch: wrapFetchWithPayment(globalThis.fetch, client), payer: signer.address };
}

async function call(f: typeof fetch, path: string, body: unknown, paid: boolean) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  // No payment wallet configured: opt in to the 15/day free tier (unpaid calls otherwise get HTTP 402).
  if (!paid) headers["X-Viper402-Free-Tier"] = "1";
  const res = await f(API + path, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await res.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = { raw: text.slice(0, 500) }; }
  const meta: Record<string, unknown> = { status: res.status };
  const remaining = res.headers.get("x-ratelimit-remaining");
  if (remaining !== null) meta.freeTierRemaining = Number(remaining);
  const pr = res.headers.get("payment-response");
  if (pr) { try { meta.payment = decodePaymentResponseHeader(pr); } catch { /* ignore */ } }
  if (res.status === 402 && !paid) meta.hint = "Free tier exhausted. Set SOLANA_PRIVATE_KEY (wallet holding USDC) to pay per call via x402.";
  return { content: [{ type: "text" as const, text: JSON.stringify({ ...meta, result: json }, null, 2) }], isError: !res.ok };
}

const base58 = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "base58 Solana address");

async function main() {
  const { fetch: f, payer } = await makeFetch();
  const paid = payer !== null;
  log("API=" + API + " mode=" + (paid ? "x402-paid payer=" + payer : "free-tier"));

  const server = new McpServer({ name: "viper402", version: "0.3.0" });

  server.registerTool("preflight_token", {
    title: "Solana token preflight safety check",
    description: "Before buying or selling a Solana token, get a SAFE/CAUTION/BLOCK verdict, risk score and flags (mint/freeze authority, Token-2022 extensions, holder concentration, launch bundles), plus live Jupiter price impact, recommended slippage and priority fee. Costs $0.01 USDC per call via x402 (15 free/day).",
    inputSchema: {
      mint: base58.describe("SPL or Token-2022 mint address"),
      amountSol: z.number().positive().optional().describe("Trade size in SOL (default 1.0)"),
      side: z.enum(["buy", "sell"]).optional().describe("Default buy"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (args) => call(f, "/v1/preflight", args, paid));

  server.registerTool("batch_preflight_tokens", {
    title: "Batch Solana token preflight (up to 10 mints)",
    description: "Preflight a whole watchlist in one call: returns a SAFE/CAUTION/BLOCK verdict, risk score, flags and execution hints for each of 1-10 Solana mints (duplicates removed), plus safeCount/cautionCount/blockCount/errorCount totals. A mint that fails is reported with verdict ERROR without failing the batch. Costs $0.04 USDC per call via x402 (counts as 1 of the 15 free calls/day).",
    inputSchema: {
      mints: z.array(base58).min(1).max(10).describe("1 to 10 SPL or Token-2022 mint addresses"),
      amountSol: z.number().positive().optional().describe("Trade size in SOL used for each quote (default 1.0)"),
      side: z.enum(["buy", "sell"]).optional().describe("Default buy"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (args) => call(f, "/v1/batch-preflight", args, paid));

  server.registerTool("holder_risk", {
    title: "Solana top-holder, whale & LP concentration risk",
    description: "Who really holds a Solana token: resolves the top 20 holders on-chain, labels DEX pools / bonding curves / protocol vaults (Raydium, Orca, Meteora, Pump.fun, Jupiter, Kamino...) so they aren't counted as whales, and returns top1/5/10/20 concentration (raw and EOA-only), HHI, whale counts (>2/5/10% of supply), LP share, the top 10 holders and a SAFE/CAUTION/BLOCK verdict with flags. Costs $0.025 USDC per call via x402 (counts as 1 of the 15 free calls/day).",
    inputSchema: {
      mint: base58.describe("SPL or Token-2022 mint address"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (args) => call(f, "/v1/holder-risk", args, paid));

  server.registerTool("build_safe_swap", {
    title: "Build a preflight-gated, simulated Jupiter swap",
    description: "Runs the safety gate (refuses BLOCK tokens), builds a Jupiter swap with computed slippage and priority fee, simulates it, and returns an UNSIGNED base64 transaction for your wallet to sign and send. Costs $0.015 USDC per call via x402.",
    inputSchema: {
      userPublicKey: base58.describe("Wallet that will sign and pay for the swap"),
      inputMint: base58,
      outputMint: base58,
      amountLamports: z.string().regex(/^[1-9][0-9]*$/).describe("Input amount in base units (lamports for SOL)"),
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  }, async (args) => call(f, "/v1/build-safe-swap", args, paid));

  await server.connect(new StdioServerTransport());
}

main().catch((e) => { log("fatal:", (e as Error).message); process.exit(1); });

#!/usr/bin/env node
/**
 * viper402-mcp — MCP server exposing Viper402 tools to AI agents (Claude Code,
 * Cursor, elizaOS, Codex). Pays per call with x402 V2 (exact scheme) in Solana USDC
 * when SOLANA_PRIVATE_KEY is set and/or Base USDC when EVM_PRIVATE_KEY (alias
 * BASE_PRIVATE_KEY) is set; with neither, it uses the opt-in 15/day free tier
 * (sends X-Viper402-Free-Tier: 1 on every /v1/* request).
 *
 * Env:
 *   VIPER402_API_URL     API base URL (default https://api.viper402.dev)
 *   SOLANA_PRIVATE_KEY   optional; base58 64-byte secret key or JSON byte array (Solana USDC)
 *   EVM_PRIVATE_KEY      optional; 32-byte hex key, with or without 0x (Base USDC)
 *   BASE_PRIVATE_KEY     optional alias for EVM_PRIVATE_KEY
 *   VIPER402_NETWORK     optional; 'base' or 'solana' preference when both keys are set
 *   SOLANA_RPC_URL       optional; RPC used by the x402 client to build Solana payments
 *   VIPER402_MAX_PRICE_USDC optional per-call spend cap (default 0.05)
 */
import { wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createMcpServer, type ToolResult } from "./rpc.js";
import { buildTools } from "./tools.js";
import { createPaymentSetup } from "./payment.js";

const VERSION = "0.8.0";

const API = (process.env.VIPER402_API_URL ?? "https://api.viper402.dev").replace(/\/+$/, "");
const MAX_ATOMIC = BigInt(Math.round(Number(process.env.VIPER402_MAX_PRICE_USDC ?? "0.05") * 1e6));
const log = (...a: unknown[]) => console.error("[viper402-mcp]", ...a); // stdout is the MCP channel

async function call(f: typeof fetch, path: string, body: unknown, paid: boolean): Promise<ToolResult> {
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
  if (res.status === 402) meta.hint = paid ? "x402 payment was not settled (check the USDC balance of the configured wallet(s): SOLANA_PRIVATE_KEY for Solana USDC, EVM_PRIVATE_KEY for Base USDC, and the VIPER402_MAX_PRICE_USDC cap, default $0.05). Tip: use batch_preflight_tokens ($0.04 for up to 10 tokens) to minimize settlements." : "Free tier exhausted (15/day per IP, resets 00:00 UTC). Set EVM_PRIVATE_KEY (Base wallet holding USDC) or SOLANA_PRIVATE_KEY (Solana wallet holding USDC) to pay per call via x402, or use the free tier (15/day) for testing; you can also call https://api.viper402.dev directly with Base or Solana USDC.";
  return { content: [{ type: "text" as const, text: JSON.stringify({ ...meta, result: json }, null, 2) }], isError: !res.ok };
}

async function main() {
  const setup = await createPaymentSetup(process.env, MAX_ATOMIC);
  const f: typeof fetch = setup.client ? wrapFetchWithPayment(globalThis.fetch, setup.client) : globalThis.fetch;
  const payer = setup.payer;
  const paid = payer !== null;
  log("v" + VERSION + " API=" + API + " mode=" + (paid ? "x402-paid payer=" + payer : "free-tier"));
  const tools = buildTools((path, body) => call(f, path, body, paid));
  createMcpServer({ name: "viper402-mcp", version: VERSION }, tools, log).start();
}

main().catch((e) => { log("fatal:", (e as Error).message); process.exit(1); });

import { test } from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { loadConfig, withPublicRpcs, PUBLIC_SOLANA_RPC, PUBLIC_BASE_RPC } from "../src/config.js";
import { resolveBaseRpcs } from "../src/services/baseRpc.js";

const SOL_PAY_TO = "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF";
const BASE_PAY_TO = "0x45E1fF583b212444f95bce73aCd1F6ec33EC7FCB";
const BASE_NET = "eip155:8453";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

// Fake "paid" RPC endpoints standing in for the configured Alchemy URLs.
const PAID_SOL = "https://solana-mainnet.paid-rpc.example/v2/fake-key";
const PAID_BASE = "https://base-mainnet.paid-rpc.example/v2/fake-key";

const mkEnv = (extra: Record<string, unknown> = {}) => ({
  SOLANA_PAY_TO: SOL_PAY_TO,
  BASE_PAY_TO,
  PUBLIC_BASE_URL: "https://api.viper402.dev",
  SOLANA_NETWORK: "mainnet",
  SOLANA_RPC_URL: PAID_SOL,
  BASE_RPC_URL: PAID_BASE,
  RATE_LIMITER: {
    idFromName: (n: string) => n,
    get: () => ({ checkAndIncrement: async (limit: number) => ({ allowed: true, remaining: limit - 1 }), claim: async () => true, checkNonce: async () => true }),
  },
  ...extra,
}) as never;
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;

const hostOf = (u: string) => { try { return new URL(u).host; } catch { return u; } };
const PAID_HOSTS = [hostOf(PAID_SOL), hostOf(PAID_BASE)];

/** Records every outbound URL host; facilitator verify/settle succeed; RPC calls fail fast (handlers degrade). */
function recordFetch() {
  const hosts: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    hosts.push(hostOf(url));
    if (url.includes("/supported") && url.includes("facilitator")) return real(input as never, init);
    if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: "0x1111111111111111111111111111111111111111" });
    if (url.endsWith("/settle")) return Response.json({ success: true, transaction: "0x" + "ab".repeat(32), network: BASE_NET, payer: "0x1111111111111111111111111111111111111111" });
    throw new Error("mocked upstream failure: " + hostOf(url));
  }) as typeof fetch;
  return { hosts, restore: () => { globalThis.fetch = real; } };
}

const post = (path: string, body: unknown, headers: Record<string, string> = {}, env = mkEnv()) =>
  app.fetch(new Request("https://api.viper402.dev" + path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.91", ...headers }, body: JSON.stringify(body) }), env, ctx);

async function basePaymentHeader(path: string, body: unknown): Promise<string> {
  const r = await post(path, body);
  const hdr = r.headers.get("PAYMENT-REQUIRED");
  assert.ok(hdr, "PAYMENT-REQUIRED header");
  const pr = JSON.parse(atob(hdr!)) as { accepts: { network: string; amount: string; payTo: string }[] };
  const accepted = pr.accepts.find((a) => a.network === BASE_NET)!;
  return btoa(JSON.stringify({
    x402Version: 2,
    accepted,
    payload: {
      signature: "0x" + "11".repeat(65),
      authorization: { from: "0x1111111111111111111111111111111111111111", to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 60), nonce: "0x" + crypto.getRandomValues(new Uint8Array(16)).reduce((s, b) => s + b.toString(16).padStart(2, "0"), "") + "00".repeat(16) },
    },
  }));
}

// ---------- withPublicRpcs ----------
test("withPublicRpcs: replaces paid Solana + Base RPC URLs with free public RPCs and leaves the paid cfg intact", () => {
  const cfg = loadConfig({ SOLANA_RPC_URL: PAID_SOL, BASE_RPC_URL: PAID_BASE, SOLANA_NETWORK: "mainnet", HELIUS_API_KEY: "fake" } as never);
  assert.equal(cfg.rpcUrl, PAID_SOL);
  assert.equal(cfg.baseRpcUrl, PAID_BASE);
  const free = withPublicRpcs(cfg);
  assert.notEqual(free, cfg);
  assert.equal(free.rpcUrl, "https://solana-rpc.publicnode.com");
  assert.equal(free.rpcUrl, PUBLIC_SOLANA_RPC.mainnet);
  assert.equal(free.baseRpcUrl, PUBLIC_BASE_RPC);
  assert.equal(free.rpcProvider, "public");
  assert.equal(free.hasHeliusDas, false, "no Helius DAS calls on the free tier");
  // Base fallback chain for free-tier cfg contains only free public endpoints.
  assert.deepEqual(resolveBaseRpcs(free), ["https://base-rpc.publicnode.com", "https://mainnet.base.org"]);
  // Original (paid) cfg untouched, including the memoized object.
  assert.equal(cfg.rpcUrl, PAID_SOL);
  assert.equal(cfg.baseRpcUrl, PAID_BASE);
  assert.equal(cfg.rpcProvider, "custom");
  assert.ok(resolveBaseRpcs(cfg).includes(PAID_BASE));
  assert.equal(free.payTo, cfg.payTo);
  assert.equal(free.jupiterApiUrl, cfg.jupiterApiUrl);
});

test("withPublicRpcs: Helius key URL and devnet use the matching free public Solana RPC", () => {
  const hel = loadConfig({ HELIUS_API_KEY: "fake-key", SOLANA_NETWORK: "mainnet" } as never);
  assert.equal(hel.hasHeliusDas, true);
  const freeHel = withPublicRpcs(hel);
  assert.equal(freeHel.rpcUrl, PUBLIC_SOLANA_RPC.mainnet);
  assert.equal(freeHel.hasHeliusDas, false);
  assert.match(hel.rpcUrl, /helius/);
  const dev = loadConfig({ SOLANA_RPC_URL: PAID_SOL, SOLANA_NETWORK: "devnet" } as never);
  assert.equal(withPublicRpcs(dev).rpcUrl, "https://api.devnet.solana.com");
  assert.equal(dev.rpcUrl, PAID_SOL);
});

// ---------- /v1/* ----------
test("free-tier /v1/preflight and /v1/base/preflight never call the paid Alchemy RPCs", async () => {
  for (const headers of [{ "X-Viper402-Free-Tier": "1" }, {}] as Record<string, string>[]) {
    const qs = Object.keys(headers).length ? "" : "?free=1";
    const m = recordFetch();
    try {
      const r1 = await post("/v1/preflight" + qs, { mint: SOL_MINT }, headers);
      assert.equal(r1.status, 200);
      assert.equal(r1.headers.get("X-Viper402-Tier"), "free");
      const r2 = await post("/v1/base/simulate-tx" + qs, { from: "0x1111111111111111111111111111111111111111", to: USDC, data: "0x095ea7b3" + "0".repeat(24) + "6131b5fae19ea4f9d964eac0408e4408b66337b5" + "0".repeat(59) + "f4240" }, headers);
      assert.ok(r2.status !== 402 && r2.status !== 429, "base simulate-tx served on free tier, got " + r2.status);
      assert.equal(r2.headers.get("X-Viper402-Tier"), "free");
      for (const h of PAID_HOSTS) assert.ok(!m.hosts.includes(h), "paid RPC " + h + " must not be called on free tier; saw " + m.hosts.join(","));
      assert.ok(m.hosts.includes("solana-rpc.publicnode.com"), "Solana free tier uses publicnode; saw " + m.hosts.join(","));
      assert.ok(m.hosts.some((h) => h === "base-rpc.publicnode.com" || h === "mainnet.base.org"), "Base free tier uses public Base RPC; saw " + m.hosts.join(","));
    } finally { m.restore(); }
  }
});

test("paid x402 /v1/preflight and /v1/base/preflight keep the configured paid RPC URLs", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  for (const [path, body] of [["/v1/preflight", { mint: SOL_MINT }], ["/v1/base/simulate-tx", { from: "0x1111111111111111111111111111111111111111", to: USDC, data: "0x095ea7b3" + "0".repeat(24) + "6131b5fae19ea4f9d964eac0408e4408b66337b5" + "0".repeat(59) + "f4240" }]] as [string, unknown][]) {
    const header = await basePaymentHeader(path, body);
    const m = recordFetch();
    try {
      const r = await post(path, body, { "PAYMENT-SIGNATURE": header });
      assert.notEqual(r.headers.get("X-Viper402-Tier"), "free", path);
      const paid = path.includes("base") ? hostOf(PAID_BASE) : hostOf(PAID_SOL);
      assert.ok(m.hosts.includes(paid), path + " paid call should use configured RPC " + paid + "; saw " + m.hosts.join(","));
    } finally { m.restore(); }
  }
});

// ---------- /mcp ----------
test("MCP tools/call (free tier) never calls the paid Alchemy RPCs", async () => {
  const m = recordFetch();
  try {
    for (const [name, args] of [["preflight_token", { mint: SOL_MINT }], ["base_simulate_tx", { from: "0x1111111111111111111111111111111111111111", to: USDC, data: "0x095ea7b3" + "0".repeat(24) + "6131b5fae19ea4f9d964eac0408e4408b66337b5" + "0".repeat(59) + "f4240" }]] as [string, unknown][]) {
      const res = await app.fetch(new Request("https://api.viper402.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "cf-connecting-ip": "203.0.113.92" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }), mkEnv(), ctx);
      assert.equal(res.status, 200, name);
      assert.equal(res.headers.get("X-Viper402-Tier"), "free", name);
    }
    for (const h of PAID_HOSTS) assert.ok(!m.hosts.includes(h), "paid RPC " + h + " must not be called by MCP; saw " + m.hosts.join(","));
    assert.ok(m.hosts.includes("solana-rpc.publicnode.com"), "MCP Solana uses publicnode; saw " + m.hosts.join(","));
    assert.ok(m.hosts.some((h) => h === "base-rpc.publicnode.com" || h === "mainnet.base.org"), "MCP Base uses public Base RPC; saw " + m.hosts.join(","));
  } finally { m.restore(); }
});

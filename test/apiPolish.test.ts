import { test } from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";

const SOL_PAY_TO = "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF";
const BASE_PAY_TO = "0x45E1fF583b212444f95bce73aCd1F6ec33EC7FCB";
const SOL_NET = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BASE_NET = "eip155:8453";
const SOL_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const EVM = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const mkEnv = (extra: Record<string, unknown> = {}) => ({
  SOLANA_PAY_TO: SOL_PAY_TO,
  BASE_PAY_TO,
  PUBLIC_BASE_URL: "https://api.viper402.dev",
  SOLANA_RPC_URL: "https://rpc.invalid.example",
  RATE_LIMITER: {
    idFromName: (n: string) => n,
    get: () => ({ checkAndIncrement: async (limit: number) => ({ allowed: true, remaining: limit - 1 }), claim: async () => true, checkNonce: async () => true }),
  },
  ...extra,
}) as never;
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;

type Call = { url: string };
/** Facilitator mock: records /verify and /settle calls; every other upstream fails fast. */
function mockFacilitator() {
  const calls: Call[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith("https://facilitator.payai.network/supported")) return real(input as never, init);
    if (url.includes("facilitator") && (url.endsWith("/verify") || url.endsWith("/settle"))) {
      calls.push({ url });
      if (url.endsWith("/verify")) return Response.json({ isValid: true, payer: "0x1111111111111111111111111111111111111111" });
      return Response.json({ success: true, transaction: "0x" + "ab".repeat(32), network: BASE_NET });
    }
    throw new Error("unexpected fetch in test: " + url);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const req = (method: string, path: string, body?: string, headers: Record<string, string> = {}, env = mkEnv()) =>
  app.fetch(new Request("https://api.viper402.dev" + path, { method, headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.78", ...headers }, body }), env, ctx);

type Accept = { network: string; amount: string; payTo: string };
const decodePR = (r: Response) => JSON.parse(atob(r.headers.get("PAYMENT-REQUIRED")!)) as { accepts: Accept[] };

async function paymentHeader(path: string, validBody: unknown): Promise<string> {
  const r = await req("POST", path, JSON.stringify(validBody));
  assert.equal(r.status, 402);
  const accepted = decodePR(r).accepts.find((a) => a.network === BASE_NET)!;
  return btoa(JSON.stringify({
    x402Version: 2,
    accepted,
    payload: {
      signature: "0x" + "11".repeat(65),
      authorization: { from: "0x1111111111111111111111111111111111111111", to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 60), nonce: "0x" + "33".repeat(32) },
    },
  }));
}

const ROUTES: { path: string; valid: unknown; missing: unknown }[] = [
  { path: "/v1/preflight", valid: { mint: MINT }, missing: {} },
  { path: "/v1/batch-preflight", valid: { mints: [MINT] }, missing: {} },
  { path: "/v1/holder-risk", valid: { mint: MINT }, missing: {} },
  { path: "/v1/simulate-tx", valid: { transaction: "AAAA" }, missing: {} },
  { path: "/v1/build-safe-swap", valid: { userPublicKey: SOL_PAY_TO, inputMint: SOL_USDC, outputMint: MINT, amountLamports: "1000000" }, missing: {} },
  { path: "/v1/base/preflight", valid: { address: EVM }, missing: {} },
  { path: "/v1/base/batch-preflight", valid: { addresses: [EVM] }, missing: {} },
  { path: "/v1/base/holder-risk", valid: { address: EVM }, missing: {} },
  { path: "/v1/base/simulate-tx", valid: { from: EVM, to: EVM }, missing: {} },
  { path: "/v1/base/build-safe-swap", valid: { sender: "0x1111111111111111111111111111111111111111", tokenIn: EVM, tokenOut: "0x4200000000000000000000000000000000000006", amount: "1000" }, missing: {} },
];

// ---------- 1. pre-payment validation ----------
test("validation: malformed JSON on paid POST routes => 400 INVALID_REQUEST (unpaid, no body, free tier)", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  for (const { path } of ROUTES) {
    for (const p of [path, path + "?free=1"]) {
      const r = await req("POST", p, "{bad_json");
      assert.equal(r.status, 400, p);
      assert.equal(((await r.json()) as { error: string }).error, "INVALID_REQUEST", p);
      assert.equal(r.headers.get("PAYMENT-REQUIRED"), null, p + " no 402 challenge");
    }
  }
});

test("validation: malformed JSON sent with a PAYMENT-SIGNATURE / X-PAYMENT => 400 before verify/settle", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  const m = mockFacilitator();
  try {
    for (const { path, valid } of ROUTES) {
      const header = await paymentHeader(path, valid);
      for (const h of ["PAYMENT-SIGNATURE", "X-PAYMENT"]) {
        const r = await req("POST", path, "{bad_json", { [h]: header });
        assert.equal(r.status, 400, path + " " + h);
        assert.equal(((await r.json()) as { error: string }).error, "INVALID_REQUEST");
      }
    }
    assert.equal(m.calls.length, 0, "facilitator never called");
  } finally { m.restore(); }
});

test("validation: missing required fields with a payment header => 400 before verify/settle; empty body with payment => 400", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  const m = mockFacilitator();
  try {
    for (const { path, valid, missing } of ROUTES) {
      const header = await paymentHeader(path, valid);
      for (const h of ["PAYMENT-SIGNATURE", "X-PAYMENT"]) {
        const r = await req("POST", path, JSON.stringify(missing), { [h]: header });
        assert.equal(r.status, 400, path + " " + h + " {}");
        const empty = await req("POST", path, undefined, { [h]: header });
        assert.equal(empty.status, 400, path + " " + h + " empty body");
        const arr = await req("POST", path, "[]", { [h]: header });
        assert.equal(arr.status, 400, path + " " + h + " []");
      }
    }
    assert.equal(m.calls.length, 0, "facilitator never called for invalid payloads");
  } finally { m.restore(); }
});

test("validation: invalid field values with a payment header => 400 before verify", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  const m = mockFacilitator();
  try {
    const cases: [string, unknown, unknown][] = [
      ["/v1/preflight", { mint: MINT }, { mint: "not-a-mint" }],
      ["/v1/base/preflight", { address: EVM }, { address: "0x123" }],
      ["/v1/base/holder-risk", { address: EVM }, { address: "nope" }],
      ["/v1/base/simulate-tx", { from: EVM, to: EVM }, { from: EVM }],
      ["/v1/batch-preflight", { mints: [MINT] }, { mints: [] }],
    ];
    for (const [path, valid, bad] of cases) {
      const r = await req("POST", path, JSON.stringify(bad), { "PAYMENT-SIGNATURE": await paymentHeader(path, valid) });
      assert.equal(r.status, 400, path);
    }
    assert.equal(m.calls.length, 0);
  } finally { m.restore(); }
});

test("validation: a valid body with a payment header still reaches verification and settlement", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  const m = mockFacilitator();
  try {
    const r = await req("POST", "/v1/preflight", JSON.stringify({ mint: MINT }), { "PAYMENT-SIGNATURE": await paymentHeader("/v1/preflight", { mint: MINT }) });
    assert.equal(r.status, 200);
    assert.equal(m.calls.filter((c) => c.url.endsWith("/verify")).length, 1);
    assert.equal(m.calls.filter((c) => c.url.endsWith("/settle")).length, 1);
  } finally { m.restore(); }
});

test("discovery compatibility: unpaid POST {} / no body with valid-or-empty JSON still returns the 402 challenge", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  for (const { path, missing } of ROUTES) {
    const r = await req("POST", path, JSON.stringify(missing));
    assert.equal(r.status, 402, path + " {}");
    assert.ok(r.headers.get("PAYMENT-REQUIRED"), path);
    const none = await req("POST", path, undefined);
    assert.equal(none.status, 402, path + " no body");
  }
});

// ---------- 2. discovery manifest ----------
test("discovery: /.well-known/x402.json is an alias of /.well-known/x402; version 1 (manifest) + x402Version 2 (protocol)", async () => {
  const a = await req("GET", "/.well-known/x402");
  const b = await req("GET", "/.well-known/x402.json");
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  const ta = await a.text();
  assert.equal(await b.text(), ta);
  const doc = JSON.parse(ta) as { version: number; x402Version: number };
  assert.equal(doc.version, 1);
  assert.equal(doc.x402Version, 2);
});

test("discovery: payment.network / payment.networks order matches live 402 accepts[] (Base first)", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  const wk = (await (await req("GET", "/.well-known/x402.json")).json()) as { payment: { network: string; payTo: string; networks: { network: string }[] } };
  for (const { path, valid } of ROUTES) {
    const accepts = decodePR(await req("POST", path, JSON.stringify(valid))).accepts.map((a) => a.network);
    assert.deepEqual(wk.payment.networks.map((n) => n.network), accepts, path);
    assert.equal(wk.payment.network, accepts[0], path);
  }
  assert.equal(wk.payment.network, BASE_NET);
  assert.equal(wk.payment.payTo, BASE_PAY_TO);
  const h = (await (await req("GET", "/health")).json()) as { paymentNetworks: { network: string }[] };
  assert.deepEqual(h.paymentNetworks.map((n) => n.network), [BASE_NET, SOL_NET]);
});

test("discovery: without BASE_PAY_TO the manifest stays Solana-only", async () => {
  const wk = (await (await req("GET", "/.well-known/x402", undefined, {}, mkEnv({ BASE_PAY_TO: undefined }))).json()) as { payment: { network: string; networks: { network: string }[] } };
  assert.equal(wk.payment.network, SOL_NET);
  assert.deepEqual(wk.payment.networks.map((n) => n.network), [SOL_NET]);
});

// ---------- 3. OpenAPI securitySchemes + 405 ----------
test("openapi: components.securitySchemes defines the PAYMENT-SIGNATURE header and paid operations reference it", async () => {
  const r = await req("GET", "/openapi.json");
  assert.equal(r.status, 200);
  const oa = (await r.json()) as { components: { securitySchemes: Record<string, { type: string; in: string; name: string }> }; paths: Record<string, { post?: { security?: unknown }; get?: { security?: unknown } }> };
  const s = oa.components.securitySchemes.x402PaymentSignature;
  assert.equal(s.type, "apiKey");
  assert.equal(s.in, "header");
  assert.equal(s.name, "PAYMENT-SIGNATURE");
  for (const { path } of ROUTES) assert.deepEqual(oa.paths[path].post!.security, [{ x402PaymentSignature: [] }], path);
  assert.deepEqual(oa.paths["/health"].get!.security, []);
});

test("405: unsupported methods on known routes return 405 with Allow; unknown routes stay 404", async () => {
  for (const { path } of ROUTES) {
    for (const method of ["GET", "PUT", "DELETE", "PATCH"]) {
      const r = await req(method, path);
      assert.equal(r.status, 405, method + " " + path);
      assert.equal(r.headers.get("Allow"), "POST, OPTIONS", method + " " + path);
      assert.equal(((await r.json()) as { error: string }).error, "METHOD_NOT_ALLOWED");
    }
  }
  for (const path of ["/health", "/openapi.json", "/.well-known/x402", "/.well-known/x402.json", "/"]) {
    const r = await req("POST", path, "{}");
    assert.equal(r.status, 405, "POST " + path);
    assert.equal(r.headers.get("Allow"), "GET, HEAD, OPTIONS");
  }
  assert.equal((await req("GET", "/v1/nope")).status, 404);
  assert.equal((await req("GET", "/nope")).status, 404);
  assert.equal((await req("HEAD", "/health")).status, 200);
});

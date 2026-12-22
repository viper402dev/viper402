import { test } from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { loadConfig } from "../src/config.js";
import { mergeBaseSellability, probeBaseQuoteRoundtrip, probeSolanaSellability } from "../src/services/sellability.js";
import { scoreBaseToken } from "../src/services/basePreflight.js";
import { runPreflight } from "../src/services/preflight.js";
import {
  buildBaseCaughtItem,
  buildSolanaCaughtItem,
  dedupeAndMergeFeedItems,
  humanizeFlag,
  type CaughtFeedItem,
} from "../src/services/caughtFeed.js";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const BASE_TOKEN = "0x1111111111111111111111111111111111111111";
const BASE_USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";

const baseCfg = () =>
  loadConfig({
    RATE_LIMITER: {} as never,
    SOLANA_NETWORK: "mainnet",
    JUPITER_API_URL: "https://mock-jup.example/swap/v1",
    SOLANA_RPC_URL: "https://mock-rpc.example",
    PREFLIGHT_BUDGET_MS: "1500",
  });

// ---------- Solana Sellability Probe ----------

test("solana sellability: normal token roundtrip => checked=true, canSell=true, low loss", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const inputMint = u.searchParams.get("inputMint");
    if (inputMint === SOL_MINT) return Response.json({ outAmount: "1000000000" }); // buy 0.05 SOL -> 1B token
    return Response.json({ outAmount: "49600000" }); // sell 1B token -> 0.0496 SOL (0.8% loss)
  }) as typeof fetch;
  try {
    const res = await probeSolanaSellability(baseCfg(), BONK, 2000);
    assert.equal(res.checked, true);
    assert.equal(res.canSell, true);
    assert.equal(res.estimatedRoundtripLossPct, 0.8);
    assert.equal(res.source, "jupiter");
  } finally {
    globalThis.fetch = real;
  }
});

test("solana sellability: buy succeeds but reverse sell returns no route => canSell=false (honeypot)", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const inputMint = u.searchParams.get("inputMint");
    if (inputMint === SOL_MINT) return Response.json({ outAmount: "500000000" });
    return new Response(JSON.stringify({ errorCode: "COULD_NOT_FIND_ANY_ROUTE" }), { status: 400 });
  }) as typeof fetch;
  try {
    const res = await probeSolanaSellability(baseCfg(), BONK, 2000);
    assert.equal(res.checked, true);
    assert.equal(res.canSell, false);
    assert.equal(res.estimatedRoundtripLossPct, 100);
    assert.match(res.reason ?? "", /no route|honeypot/i);
  } finally {
    globalThis.fetch = real;
  }
});

test("solana sellability: upstream timeout / 503 => graceful checked=false (never falsely blocks)", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async () => new Response("Service Unavailable", { status: 503 })) as typeof fetch;
  try {
    const res = await probeSolanaSellability(baseCfg(), BONK, 2000);
    assert.equal(res.checked, false);
    assert.equal(res.canSell, null);
    assert.equal(res.estimatedRoundtripLossPct, null);
  } finally {
    globalThis.fetch = real;
  }
});

test("solana runPreflight: unsellable honeypot and >50% roundtrip loss both escalate to BLOCK", async () => {
  const runWithSellOut = async (sellStatus: number, sellOut: string, mint: string) => {
    const real = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith("https://mock-jup.example")) {
        const u = new URL(url);
        const inMint = u.searchParams.get("inputMint");
        const amt = u.searchParams.get("amount");
        if (inMint === SOL_MINT) {
          return Response.json({
            inputMint: SOL_MINT, outputMint: mint, inAmount: amt, outAmount: "1000000000",
            otherAmountThreshold: "990000000", swapMode: "ExactIn", slippageBps: 100,
            priceImpactPct: "0.002", routePlan: [{ swapInfo: { label: "Raydium", ammKey: "amm1" } }],
          });
        }
        if (sellStatus !== 200) return new Response("COULD_NOT_FIND_ANY_ROUTE", { status: sellStatus });
        return Response.json({ outAmount: sellOut });
      }
      // Minimal clean Solana RPC responses
      const body = JSON.parse(String(init?.body ?? "{}")) as { method?: string };
      if (body.method === "getAccountInfo") {
        return Response.json({
          jsonrpc: "2.0", id: 1,
          result: { value: { owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", data: { parsed: { type: "mint", info: { mintAuthority: null, freezeAuthority: null, decimals: 6 } } } } },
        });
      }
      if (body.method === "getTokenSupply") return Response.json({ jsonrpc: "2.0", id: 1, result: { value: { amount: "1000000000000" } } });
      if (body.method === "getTokenLargestAccounts") return Response.json({ jsonrpc: "2.0", id: 1, result: { value: [{ address: "acc1", amount: "50000000000", uiAmount: 50000 }] } });
      if (body.method === "getMultipleAccounts") return Response.json({ jsonrpc: "2.0", id: 1, result: { value: [{ owner: "11111111111111111111111111111111", data: { parsed: { info: { owner: "owner1" } } } }] } });
      if (body.method === "getSignaturesForAddress") return Response.json({ jsonrpc: "2.0", id: 1, result: [] });
      if (body.method === "getRecentPrioritizationFees") return Response.json({ jsonrpc: "2.0", id: 1, result: [] });
      return Response.json({ jsonrpc: "2.0", id: 1, result: null });
    }) as typeof fetch;
    try {
      return await runPreflight(baseCfg(), { mint, amountSol: 1, side: "buy" });
    } finally {
      globalThis.fetch = real;
    }
  };

  // 1) Unsellable honeypot => BLOCK
  const honey = await runWithSellOut(400, "0", "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr");
  assert.equal(honey.verdict, "BLOCK");
  assert.ok(honey.flags.includes("UNSELLABLE_HONEYPOT"));
  assert.equal(honey.sellability.checked, true);
  assert.equal(honey.sellability.canSell, false);

  // 2) >50% roundtrip loss (0.05 SOL in -> 0.02 SOL out = 60% loss) => BLOCK
  const highTax = await runWithSellOut(200, "20000000", "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
  assert.equal(highTax.verdict, "BLOCK");
  assert.ok(highTax.flags.includes("ROUNDTRIP_LOSS_EXTREME"));
  assert.equal(highTax.sellability.estimatedRoundtripLossPct, 60);

  // 3) Normal token (0.05 SOL in -> 0.0495 SOL out = 1% loss) => SAFE
  const clean = await runWithSellOut(200, "49500000", BONK);
  assert.equal(clean.verdict, "SAFE");
  assert.equal(clean.sellability.canSell, true);
  assert.equal(clean.sellability.estimatedRoundtripLossPct, 1);
});

// ---------- Base Sellability Probe ----------

test("base sellability: KyberSwap roundtrip & ParaSwap fallback", async () => {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("kyberswap")) {
      const u = new URL(url);
      if (u.searchParams.get("tokenIn")?.toLowerCase() === BASE_USDC) {
        return Response.json({ code: 0, data: { routeSummary: { amountOut: "5000000000000000000" } } });
      }
      return Response.json({ code: 0, data: { routeSummary: { amountOut: "9850000" } } }); // 1.5% roundtrip loss
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    const r = await probeBaseQuoteRoundtrip(BASE_TOKEN, 2000);
    assert.equal(r.checked, true);
    assert.equal(r.canSell, true);
    assert.equal(r.source, "kyberswap");
    assert.equal(r.estimatedRoundtripLossPct, 1.5);
  } finally {
    globalThis.fetch = real;
  }

  // ParaSwap fallback when KyberSwap errors
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("kyberswap")) return new Response("503", { status: 503 });
    if (url.includes("paraswap")) {
      const u = new URL(url);
      if (u.searchParams.get("srcToken")?.toLowerCase() === BASE_USDC) {
        return Response.json({ priceRoute: { destAmount: "5000000000000000000" } });
      }
      return Response.json({ priceRoute: { destAmount: "9900000" } }); // 1% loss
    }
    throw new Error("unexpected " + url);
  }) as typeof fetch;
  try {
    const r = await probeBaseQuoteRoundtrip(BASE_TOKEN, 2000);
    assert.equal(r.checked, true);
    assert.equal(r.canSell, true);
    assert.equal(r.source, "paraswap");
    assert.equal(r.estimatedRoundtripLossPct, 1);
  } finally {
    globalThis.fetch = real;
  }
});

test("base scoreBaseToken: unsellable reverse quote and >=25% sell tax escalate to BLOCK", () => {
  const gpBase = {
    token_name: "TrapToken", token_symbol: "TRAP", is_open_source: "1",
    is_honeypot: "0", buy_tax: "0.01", sell_tax: "0.01", cannot_sell_all: "0",
    holder_count: "500", lp_holder_count: "5",
  };
  const pairs = [{
    chainId: "base", dexId: "uniswap", pairAddress: "0xpair",
    baseToken: { address: BASE_TOKEN, name: "TrapToken", symbol: "TRAP" },
    quoteToken: { address: BASE_USDC, symbol: "USDC" },
    liquidity: { usd: 100_000 }, volume: { h24: 50_000 }, pairCreatedAt: Date.now() - 10 * 86400_000,
  }];

  // Unsellable reverse quote => BLOCK UNSELLABLE_HONEYPOT
  const unsellable = scoreBaseToken(BASE_TOKEN, gpBase, "ok", null, "not_found", pairs, "ok", "dexscreener", null, null, {
    checked: true, canSell: false, estimatedRoundtripLossPct: 100, source: "kyberswap", reason: "No sell route",
  });
  assert.equal(unsellable.verdict, "BLOCK");
  assert.ok(unsellable.flags.includes("UNSELLABLE_HONEYPOT"));
  assert.equal(unsellable.sellability.canSell, false);

  // >= 25% sell tax => BLOCK SELL_TAX_EXTREME
  const highTax = scoreBaseToken(BASE_TOKEN, { ...gpBase, sell_tax: "0.30" }, "ok", null, "not_found", pairs, "ok", "dexscreener", null, null, null);
  assert.equal(highTax.verdict, "BLOCK");
  assert.ok(highTax.flags.includes("SELL_TAX_EXTREME"));
  assert.equal(highTax.sellability.sellTaxPct, 30);

  // Upstream quote unavailable => graceful fallback (does NOT block clean token)
  const mergedFallback = mergeBaseSellability({
    buyTaxPct: 0, sellTaxPct: 0, isHoneypot: false, cannotSellAll: false, hpSimulationSuccess: true,
    quote: { checked: false, canSell: null, estimatedRoundtripLossPct: null, source: null, reason: "timeout" },
  });
  assert.equal(mergedFallback.checked, true);
  assert.equal(mergedFallback.canSell, true);
});

// ---------- Caught in the Wild Feed ----------

test("caughtFeed: deduplication, newest-first sorting, capping, and formatting", () => {
  const mkItem = (overrides: Partial<CaughtFeedItem>): CaughtFeedItem => ({
    chain: "base",
    address: "0xAaBbCcDdEeFf0011223344556677889900112233",
    symbol: "RUG",
    name: "Rug Coin",
    verdict: "BLOCK",
    riskScore: 100,
    reasons: ["Confirmed honeypot trap"],
    flags: ["HONEYPOT"],
    sellability: { checked: true, canSell: false, estimatedRoundtripLossPct: 100, sellTaxPct: 100 },
    caughtAt: "2026-12-22T10:00:00.000Z",
    explorerUrl: "https://basescan.org/token/0xAaBbCcDdEeFf0011223344556677889900112233",
    dexUrl: "https://dexscreener.com/base/0xAaBbCcDdEeFf0011223344556677889900112233",
    ...overrides,
  });

  const merged = dedupeAndMergeFeedItems(
    [mkItem({ caughtAt: "2026-12-22T09:00:00.000Z" })],
    [
      // Same Base address with different casing => deduped, preserves symbol when incoming is null
      mkItem({ address: "0xaabbccddeeff0011223344556677889900112233", symbol: null, caughtAt: "2026-12-22T11:00:00.000Z" }),
      mkItem({ chain: "solana", address: "SoLRuG1111111111111111111111111111111111111", symbol: "SOLRUG", caughtAt: "2026-12-22T12:00:00.000Z" }),
    ],
    2,
  );
  assert.equal(merged.length, 2);
  assert.equal(merged[0].chain, "solana");
  assert.equal(merged[1].chain, "base");
  assert.equal(merged[1].symbol, "RUG");
  assert.equal(humanizeFlag("FREEZE_AUTHORITY_ACTIVE"), "Active freeze authority (can freeze holder wallets)");

  // buildSolanaCaughtItem ignores SAFE and canonical tokens
  const safeSol = buildSolanaCaughtItem({
    mint: BONK, verdict: "SAFE", riskScore: 0, flags: [], token2022Extensions: [],
    holderMetrics: { top10ConcentrationPct: 10, slot0BundleDetected: false },
    execution: { priceImpactPct: 0.1, recommendedSlippageBps: 50, recommendedPriorityFeeMicroLamports: 50000, liquidityDepthSolEst: 1000, routeLabels: [] },
    sellability: { checked: true, canSell: true, estimatedRoundtripLossPct: 0.5, source: "jupiter" },
    cached: false, latencyMs: 50,
  });
  assert.equal(safeSol, null);

  // buildBaseCaughtItem formats real BLOCK
  const blockedBase = buildBaseCaughtItem({
    verdict: "BLOCK", riskScore: 100, chain: "base", chainId: 8453, address: BASE_TOKEN,
    token: { name: "Scam", symbol: "SCAM", decimals: 18, totalSupply: "1000", priceUsd: 0.01, fdvUsd: 10, marketCapUsd: 10, canonical: false },
    flags: ["HONEYPOT", "SELL_TAX_EXTREME", "UNVERIFIED_SOURCE", "MINTABLE"], notes: [],
    sellability: { checked: true, canSell: false, buyTaxPct: 5, sellTaxPct: 99, estimatedRoundtripLossPct: 100, source: "goplus/honeypot.is" },
    taxes: { buyPct: 5, sellPct: 99, transferPct: null, source: "goplus", goplus: { buyPct: 5, sellPct: 99 }, honeypotIs: { buyPct: null, sellPct: null, transferPct: null } },
    contract: {}, liquidity: { totalUsd: 500, topPairUsd: 500, volume24hUsd: 100, pairCount: 1, primaryDex: "uniswap", topPair: null, lpHolderCount: 1, lpLockedOrBurnedPct: 0, source: "dexscreener" },
    holders: { source: "goplus", count: 10, top10Pct: 99, top10EoaPct: 99, ownerPct: 50, creatorPct: 50, top: [] },
    execution: { simulationSuccess: false, honeypot: true, honeypotReason: "Execution reverted", buyGas: null, sellGas: null, router: null, amountUsd: null, estPriceImpactPct: null, recommendedSlippageBps: null },
    sources: { goplus: { status: "ok", ms: 100 }, honeypotIs: { status: "ok", ms: 100 }, dexscreener: { status: "ok", ms: 100 } },
    latencyMs: 200, cached: false,
  });
  assert.ok(blockedBase);
  assert.equal(blockedBase!.reasons.length, 3);
  assert.equal(blockedBase!.explorerUrl, "https://basescan.org/token/" + BASE_TOKEN);
});

test("HTTP GET /v1/feed/caught is free, CORS-enabled, cached, and returns stored items; POST => 405", async () => {
  const sampleItem: CaughtFeedItem = {
    chain: "solana",
    address: "RuGToKeN11111111111111111111111111111111111",
    symbol: "RUGME",
    name: "Rug Me",
    verdict: "BLOCK",
    riskScore: 100,
    reasons: ["Active freeze authority (can freeze holder wallets)", "Unsellable honeypot (buy route exists, sell fails)"],
    flags: ["FREEZE_AUTHORITY_ACTIVE", "UNSELLABLE_HONEYPOT"],
    sellability: { checked: true, canSell: false, estimatedRoundtripLossPct: 100 },
    caughtAt: "2026-12-22T14:00:00.000Z",
    explorerUrl: "https://solscan.io/token/RuGToKeN11111111111111111111111111111111111",
    dexUrl: "https://dexscreener.com/solana/RuGToKeN11111111111111111111111111111111111",
  };
  const env = {
    SOLANA_PAY_TO: "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF",
    BASE_PAY_TO: "0x45E1fF583b212444f95bce73aCd1F6ec33EC7FCB",
    PUBLIC_BASE_URL: "https://api.viper402.dev",
    SOLANA_NETWORK: "mainnet",
    RATE_LIMITER: {
      idFromName: (n: string) => n,
      get: () => ({
        getFeed: async () => ({ updatedAt: "2026-12-22T14:05:00.000Z", items: [sampleItem] }),
        upsertFeedItems: async () => ({ updatedAt: "2026-12-22T14:05:00.000Z", count: 1, added: 0, items: [sampleItem] }),
      }),
    },
  } as never;
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never;

  const res = await app.fetch(new Request("https://api.viper402.dev/v1/feed/caught", { method: "GET" }), env, ctx);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "public, max-age=300");
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const body = (await res.json()) as { updatedAt: string; count: number; items: CaughtFeedItem[] };
  assert.equal(body.count, 1);
  assert.equal(body.items[0].symbol, "RUGME");

  const postRes = await app.fetch(new Request("https://api.viper402.dev/v1/feed/caught", { method: "POST" }), env, ctx);
  assert.equal(postRes.status, 405);
});

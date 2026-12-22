import test from "node:test";
import assert from "node:assert/strict";
import app from "../src/index.js";
import { loadConfig, type Env } from "../src/config.js";
import { runBaseBatchPreflight } from "../src/services/baseBatchPreflight.js";
import { runBaseHolderRisk } from "../src/services/baseHolderRisk.js";
import { decodeBaseCalldata, runBaseSimulateTx } from "../src/services/baseSimulateTx.js";
import { buildBaseSafeSwap } from "../src/services/baseSwapBuilder.js";
import { decodeRevertReason, APPROVAL_TOPIC, TRANSFER_TOPIC, NATIVE_ETH_SENTINEL } from "../src/services/baseRpc.js";

const USDC = "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913";
const BRETT = "0x532f27101965dd16442e59d40670faf5ebb142e4";
const SCAM = "0xdead000000000000000000000000000000000001";
const SENDER = "0x1111111111111111111111111111111111111111";
const KYBER_ROUTER = "0x6131b5fae19ea4f9d964eac0408e4408b66337b5";
const PARASWAP_ROUTER = "0x6a000f20005980200259b80c5102003040001068";
const UNKNOWN_SPENDER = "0x9999999999999999999999999999999999999999";
const ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;
const mkEnv = (): Env => ({
  RATE_LIMITER: {
    idFromName: () => ({} as DurableObjectId),
    get: () => ({ checkAndIncrement: async () => ({ allowed: true, remaining: 14 }), claimNonce: async () => true }),
  } as unknown as Env["RATE_LIMITER"],
  SOLANA_NETWORK: "mainnet",
  SOLANA_PAY_TO: "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF",
  BASE_PAY_TO: "0x45E1fF583b212444f95bce73aCd1F6ec33EC7FCB",
  PUBLIC_BASE_URL: "https://api.viper402.dev",
  FREE_TIER_DAILY_LIMIT: "15",
});

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function pad32(hex: string): string {
  return hex.replace(/^0x/, "").toLowerCase().padStart(64, "0");
}

async function withMockFetch<T>(handler: (url: string, init?: RequestInit) => Promise<Response> | Response, fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

function cleanGoPlusToken(addr: string, overrides: Record<string, unknown> = {}) {
  return {
    code: 1,
    message: "OK",
    result: {
      [addr]: {
        token_name: "Brett",
        token_symbol: "BRETT",
        total_supply: "10000000000",
        holder_count: "500000",
        lp_holder_count: "4",
        is_open_source: "1",
        is_honeypot: "0",
        buy_tax: "0",
        sell_tax: "0",
        is_mintable: "0",
        is_proxy: "0",
        is_blacklisted: "0",
        transfer_pausable: "0",
        owner_change_balance: "0",
        selfdestruct: "0",
        hidden_owner: "0",
        creator_address: "0x2222222222222222222222222222222222222222",
        creator_percent: "0.01",
        owner_address: "0x0000000000000000000000000000000000000000",
        owner_percent: "0",
        holders: [
          { address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", percent: "0.05", is_contract: 0, is_locked: 0, tag: "" },
          { address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", percent: "0.08", is_contract: 1, is_locked: 0, tag: "Uniswap V3 Pool" },
        ],
        lp_holders: [
          { address: "0x000000000000000000000000000000000000dead", percent: "0.95", is_contract: 0, is_locked: 1, tag: "Burn" },
          { address: "0xcccccccccccccccccccccccccccccccccccccccc", percent: "0.05", is_contract: 0, is_locked: 0, tag: "" },
        ],
        ...overrides,
      },
    },
  };
}

// ---------- 1. /v1/base/batch-preflight ----------
test("base batch-preflight: dedupes addresses, isolates single-token error, counts verdicts", async () => {
  const cfg = loadConfig(mkEnv());
  await withMockFetch(async (url) => {
    if (url.includes("token_security/8453")) {
      if (url.includes(SCAM)) return new Response("err", { status: 500 });
      const addr = url.includes(USDC) ? USDC : BRETT;
      return jsonRes(cleanGoPlusToken(addr));
    }
    if (url.includes("IsHoneypot")) {
      if (url.includes(SCAM)) return new Response("err", { status: 500 });
      return jsonRes({ honeypotResult: { isHoneypot: false }, simulationSuccess: true, simulationResult: { buyTax: 0, sellTax: 0, transferTax: 0 } });
    }
    if (url.includes("dexscreener")) {
      const pair = { chainId: "base", dexId: "uniswap", pairAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", liquidity: { usd: 5000000 }, volume: { h24: 1200000 }, fdv: 100000000, priceUsd: "0.05", pairCreatedAt: Date.now() - 100 * 86400_000 };
      return jsonRes(url.includes("/latest/dex/") ? { pairs: [pair] } : [pair]);
    }
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await runBaseBatchPreflight(cfg, { addresses: ["0x" + USDC.slice(2).toUpperCase(), USDC, BRETT, SCAM], amountUsd: 250 });
    assert.equal(res.chain, "base");
    assert.equal(res.count, 3); // USDC deduped
    assert.equal(res.errorCount, 1);
    assert.equal(res.results[2].verdict, "ERROR");
    assert.ok(res.safeCount >= 1);
  });
});

test("base batch-preflight: returns 502 when every token fails", async () => {
  await withMockFetch(async () => new Response("down", { status: 503 }), async () => {
    const res = await app.fetch(
      new Request("https://api.viper402.dev/v1/base/batch-preflight", {
        method: "POST",
        headers: { "content-type": "application/json", "x-viper402-free-tier": "1" },
        body: JSON.stringify({ addresses: [BRETT] }),
      }),
      mkEnv(),
      ctx,
    );
    assert.equal(res.status, 502);
  });
});

test("base batch-preflight: invalid address -> 400; unpaid -> 402 (40000 atomic USDC)", async () => {
  const r400 = await app.fetch(
    new Request("https://api.viper402.dev/v1/base/batch-preflight", {
      method: "POST",
      headers: { "content-type": "application/json", "x-viper402-free-tier": "1" },
      body: JSON.stringify({ addresses: ["not-an-address"] }),
    }),
    mkEnv(),
    ctx,
  );
  assert.equal(r400.status, 400);

  const r402 = await app.fetch(
    new Request("https://api.viper402.dev/v1/base/batch-preflight", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ addresses: [USDC] }),
    }),
    mkEnv(),
    ctx,
  );
  assert.equal(r402.status, 402);
  const pr = JSON.parse(atob(r402.headers.get("payment-required")!));
  assert.equal(pr.accepts[0].amount, "40000");
});

// ---------- 2. /v1/base/holder-risk ----------
test("base holder-risk: combines GoPlus, Honeypot TopHolders & DexScreener, excludes pools/burns from EOA", async () => {
  const cfg = loadConfig(mkEnv());
  await withMockFetch(async (url) => {
    if (url.includes("token_security/8453")) return jsonRes(cleanGoPlusToken(BRETT));
    if (url.includes("TopHolders")) {
      return jsonRes({
        totalSupply: "10000",
        holders: [
          { address: "0x000000000000000000000000000000000000dead", balance: "2000", alias: "", isContract: false }, // 20% burn
          { address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", balance: "3000", alias: "", isContract: true },  // 30% DEX pool
          { address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", balance: "500", alias: "", isContract: false },  // 5% EOA
          { address: "0xdddddddddddddddddddddddddddddddddddddddd", balance: "300", alias: "", isContract: false },  // 3% EOA
        ],
      });
    }
    if (url.includes("dexscreener")) {
      return jsonRes([{ chainId: "base", dexId: "uniswap", pairAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", baseToken: { address: BRETT, name: "Brett", symbol: "BRETT" } }]);
    }
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await runBaseHolderRisk(cfg, { address: BRETT });
    assert.equal(res.verdict, "SAFE");
    assert.equal(res.burnPct, 20);
    assert.equal(res.concentration.top1Pct, 30); // pool is top raw holder
    assert.equal(res.concentration.eoaTop1Pct, 5); // EOA top1 excludes pool & burn
    assert.equal(res.concentration.eoaTop10Pct, 8);
    assert.equal(res.lp.lockedLpPct, 95);
    assert.equal(res.holders.find((h) => h.address === "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")?.category, "dex_pool");
  });
});

test("base holder-risk: high EOA concentration + unlocked LP -> BLOCK; invalid address -> 400; unpaid -> 402", async () => {
  const cfg = loadConfig(mkEnv());
  await withMockFetch(async (url) => {
    if (url.includes("token_security/8453")) {
      return jsonRes(cleanGoPlusToken(SCAM, {
        creator_percent: "0.25",
        lp_holders: [{ address: "0xcccccccccccccccccccccccccccccccccccccccc", percent: "0.90", is_contract: 0, is_locked: 0, tag: "" }],
      }));
    }
    if (url.includes("TopHolders")) {
      return jsonRes({
        totalSupply: "1000",
        holders: [
          { address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", balance: "400", alias: "", isContract: false },
          { address: "0xdddddddddddddddddddddddddddddddddddddddd", balance: "300", alias: "", isContract: false },
        ],
      });
    }
    if (url.includes("dexscreener")) return jsonRes([]);
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await runBaseHolderRisk(cfg, { address: SCAM });
    assert.equal(res.verdict, "BLOCK");
    assert.ok(res.flags.includes("SINGLE_WHALE_DOMINANCE"));
    assert.ok(res.flags.includes("EOA_TOP10_CRITICAL"));
    assert.ok(res.flags.includes("UNLOCKED_LP_RUG_RISK"));
  });

  const r400 = await app.fetch(
    new Request("https://api.viper402.dev/v1/base/holder-risk", {
      method: "POST",
      headers: { "content-type": "application/json", "x-viper402-free-tier": "1" },
      body: JSON.stringify({ address: "0x1234" }),
    }),
    mkEnv(),
    ctx,
  );
  assert.equal(r400.status, 400);

  const r402 = await app.fetch(
    new Request("https://api.viper402.dev/v1/base/holder-risk", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ address: BRETT }),
    }),
    mkEnv(),
    ctx,
  );
  assert.equal(r402.status, 402);
  const pr = JSON.parse(atob(r402.headers.get("payment-required")!));
  assert.equal(pr.accepts[0].amount, "25000");
});

// ---------- 3. /v1/base/simulate-tx ----------
test("base simulate-tx: benign bounded approve to KyberSwap => SAFE", async () => {
  const cfg = loadConfig(mkEnv());
  const approveData = "0x095ea7b3" + pad32(KYBER_ROUTER) + pad32((1_000_000n).toString(16));
  await withMockFetch(async (url, init) => {
    if (url.includes("publicnode") || url.includes("mainnet.base.org")) {
      return jsonRes({
        jsonrpc: "2.0", id: 1,
        result: [{ calls: [{ status: "0x1", gasUsed: "0xd874", returnData: "0x" + pad32("1"), logs: [
          { address: USDC, topics: [APPROVAL_TOPIC, "0x" + pad32(SENDER), "0x" + pad32(KYBER_ROUTER)], data: "0x" + pad32((1_000_000n).toString(16)) },
        ] }] }],
      });
    }
    if (url.includes("address_security")) return jsonRes({ code: 1, result: { phishing_activities: "0", stealing_attack: "0" } });
    if (url.includes("approval_security")) return jsonRes({ code: 1, result: { doubt_list: 0, malicious_behavior: [] } });
    if (url.includes("sourcify.dev")) return jsonRes({ match: "match" });
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await runBaseSimulateTx(cfg, { from: SENDER, to: USDC, data: approveData });
    assert.equal(res.verdict, "SAFE");
    assert.equal(res.simulation.success, true);
    assert.equal(res.decodedCalls[0].signature, "approve(address,uint256)");
    assert.equal(res.approvals[0].spender, KYBER_ROUTER);
    assert.equal(res.approvals[0].unlimited, false);
  });
});

test("base simulate-tx: unlimited approve to unknown malicious spender => BLOCK", async () => {
  const cfg = loadConfig(mkEnv());
  const maxUint = "f".repeat(64);
  const approveData = "0x095ea7b3" + pad32(UNKNOWN_SPENDER) + maxUint;
  await withMockFetch(async (url) => {
    if (url.includes("publicnode") || url.includes("mainnet.base.org")) {
      return jsonRes({ jsonrpc: "2.0", id: 1, result: [{ calls: [{ status: "0x1", gasUsed: "0xb000", returnData: "0x", logs: [] }] }] });
    }
    if (url.includes("address_security")) {
      if (url.includes(UNKNOWN_SPENDER)) return jsonRes({ code: 1, result: { phishing_activities: "1", stealing_attack: "1" } });
      return jsonRes({ code: 1, result: { phishing_activities: "0" } });
    }
    if (url.includes("approval_security")) return jsonRes({ code: 1, result: { doubt_list: 0, malicious_behavior: [] } });
    if (url.includes("sourcify.dev")) return jsonRes({ match: "match" });
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await runBaseSimulateTx(cfg, { from: SENDER, to: USDC, data: approveData });
    assert.equal(res.verdict, "BLOCK");
    assert.ok(res.flags.includes("UNLIMITED_APPROVAL"));
    assert.ok(res.flags.includes("MALICIOUS_SPENDER"));
  });
});

test("base simulate-tx: fail-closed on simulation revert + decodes Error(string) + maxEthOut breach", async () => {
  const cfg = loadConfig(mkEnv());
  // Error("ERC20: insufficient balance")
  const msgHex = Buffer.from("ERC20: insufficient balance").toString("hex").padEnd(64, "0");
  const revertHex = "0x08c379a0" + pad32("20") + pad32((27).toString(16)) + msgHex;
  assert.equal(decodeRevertReason(revertHex), "ERC20: insufficient balance");

  await withMockFetch(async (url) => {
    if (url.includes("publicnode") || url.includes("mainnet.base.org")) {
      return jsonRes({ jsonrpc: "2.0", id: 1, result: [{ calls: [{ status: "0x0", gasUsed: "0x5208", returnData: revertHex, logs: [] }] }] });
    }
    if (url.includes("address_security")) return jsonRes({ code: 1, result: {} });
    if (url.includes("sourcify.dev")) return new Response("not found", { status: 404 });
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await runBaseSimulateTx(cfg, { from: SENDER, to: USDC, data: "0x", value: "2000000000000000000", maxEthOut: 0.5 });
    assert.equal(res.verdict, "BLOCK");
    assert.equal(res.simulation.success, false);
    assert.equal(res.simulation.revertReason, "ERC20: insufficient balance");
    assert.ok(res.flags.includes("SIMULATION_REVERTED"));
    assert.ok(res.flags.includes("EXCEEDS_MAX_ETH_OUT"));
  });
});

test("base simulate-tx: decodes setApprovalForAll & Permit2 approve; invalid input -> 400; unpaid -> 402", async () => {
  const sfa = "0xa22cb465" + pad32(UNKNOWN_SPENDER) + pad32("1");
  const d1 = decodeBaseCalldata(sfa, SCAM);
  assert.equal(d1[0].signature, "setApprovalForAll(address,bool)");
  assert.equal(d1[0].approved, true);

  const p2 = "0x87517c45" + pad32(USDC) + pad32(KYBER_ROUTER) + pad32("f".repeat(40)) + pad32("ffffffffffff");
  const d2 = decodeBaseCalldata(p2, "0x000000000022d473030f116ddee9f6b43ac78ba3");
  assert.equal(d2[0].protocol, "Permit2");
  assert.equal(d2[0].unlimited, true);

  const r400 = await app.fetch(
    new Request("https://api.viper402.dev/v1/base/simulate-tx", {
      method: "POST",
      headers: { "content-type": "application/json", "x-viper402-free-tier": "1" },
      body: JSON.stringify({ from: "bad", to: USDC, data: "0x" }),
    }),
    mkEnv(),
    ctx,
  );
  assert.equal(r400.status, 400);

  const r402 = await app.fetch(
    new Request("https://api.viper402.dev/v1/base/simulate-tx", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from: SENDER, to: USDC, data: "0x" }),
    }),
    mkEnv(),
    ctx,
  );
  assert.equal(r402.status, 402);
  const pr = JSON.parse(atob(r402.headers.get("payment-required")!));
  assert.equal(pr.accepts[0].amount, "20000");
});

// ---------- 4. /v1/base/build-safe-swap ----------
test("base build-safe-swap: ERC-20 -> USDC with low allowance builds approvalTransaction and simulates both", async () => {
  const cfg = loadConfig(mkEnv());
  await withMockFetch(async (url, init) => {
    if (url.includes("token_security/8453")) return jsonRes(cleanGoPlusToken(BRETT));
    if (url.includes("IsHoneypot")) return jsonRes({ honeypotResult: { isHoneypot: false }, simulationSuccess: true, simulationResult: { buyTax: 0, sellTax: 0, transferTax: 0 } });
    if (url.includes("dexscreener")) {
      const pair = { chainId: "base", dexId: "uniswap", pairAddress: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", liquidity: { usd: 5000000 }, volume: { h24: 1000000 }, fdv: 100000000, priceUsd: "0.05", pairCreatedAt: Date.now() - 100 * 86400_000 };
      return jsonRes(url.includes("/latest/dex/") ? { pairs: [pair] } : [pair]);
    }
    if (url.includes("kyberswap.com") && url.includes("/routes")) {
      const u = new URL(url);
      const tIn = (u.searchParams.get("tokenIn") ?? "").toLowerCase();
      const amtIn = u.searchParams.get("amountIn") ?? "";
      // Support both the 10 USDC sellability roundtrip probe and the 1e18 BRETT -> USDC swap quote
      if (tIn === USDC.toLowerCase() && amtIn === "10000000") {
        return jsonRes({ code: 0, data: { routerAddress: KYBER_ROUTER, routeSummary: { amountIn: amtIn, amountOut: "200000000000000000000", amountInUsd: "10", amountOutUsd: "9.98", gas: "250000", route: [[{ exchange: "uniswap-v3" }]] } } });
      }
      if (tIn === BRETT.toLowerCase() && amtIn === "200000000000000000000") {
        return jsonRes({ code: 0, data: { routerAddress: KYBER_ROUTER, routeSummary: { amountIn: amtIn, amountOut: "9950000", amountInUsd: "9.98", amountOutUsd: "9.95", gas: "250000", route: [[{ exchange: "uniswap-v3" }]] } } });
      }
      return jsonRes({ code: 0, data: { routerAddress: KYBER_ROUTER, routeSummary: { amountIn: "1000000000000000000", amountOut: "50000", amountInUsd: "0.05", amountOutUsd: "0.0499", gas: "250000", route: [[{ exchange: "uniswap-v3" }]] } } });
    }
    if (url.includes("kyberswap.com") && url.includes("/route/build")) {
      return jsonRes({ code: 0, data: { routerAddress: KYBER_ROUTER, data: "0xe21fd0e9deadbeef", transactionValue: "0", amountIn: "1000000000000000000", amountOut: "50000", amountInUsd: "0.05", amountOutUsd: "0.0499", gas: "250000" } });
    }
    if (url.includes("publicnode") || url.includes("mainnet.base.org")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "eth_call") {
        return jsonRes({ jsonrpc: "2.0", id: 1, result: "0x" + pad32("0") }); // zero allowance
      }
      if (body.method === "eth_simulateV1") {
        assert.equal(body.params[0].blockStateCalls[0].calls.length, 2); // approval + swap!
        return jsonRes({
          jsonrpc: "2.0", id: 1,
          result: [{
            calls: [
              { status: "0x1", gasUsed: "0xb000", returnData: "0x" + pad32("1"), logs: [] },
              {
                status: "0x1", gasUsed: "0x30000", returnData: "0x",
                logs: [{ address: USDC, topics: [TRANSFER_TOPIC, "0x" + pad32(KYBER_ROUTER), "0x" + pad32(SENDER)], data: "0x" + pad32((50000n).toString(16)) }],
              },
            ],
          }],
        });
      }
    }
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await buildBaseSafeSwap(cfg, { sender: SENDER, tokenIn: BRETT, tokenOut: USDC, amount: "1000000000000000000", slippageBps: 50 });
    assert.equal(res.chain, "base");
    assert.equal(res.needsApproval, true);
    assert.ok(res.approvalTransaction);
    assert.equal(res.approvalTransaction!.to, BRETT);
    assert.equal(res.swapTransaction.to, KYBER_ROUTER);
    assert.equal(res.quote.aggregator, "kyberswap");
    assert.equal(res.simulation.success, true);
  });
});

test("base build-safe-swap: KyberSwap down -> falls back to ParaSwap; ETH -> USDC needsApproval=false", async () => {
  const cfg = loadConfig(mkEnv());
  await withMockFetch(async (url, init) => {
    if (url.includes("kyberswap.com")) return new Response("503", { status: 503 });
    if (url.includes("api.paraswap.io/prices")) {
      return jsonRes({ priceRoute: { srcAmount: "10000000000000000", destAmount: "15000000", srcUSD: "15", destUSD: "14.98", gasCost: "220000", tokenTransferProxy: PARASWAP_ROUTER, bestRoute: [{ swaps: [{ swapExchanges: [{ exchange: "Aerodrome" }] }] }] } });
    }
    if (url.includes("api.paraswap.io/transactions/8453")) {
      return jsonRes({ from: SENDER, to: PARASWAP_ROUTER, value: "10000000000000000", data: "0xe3ead59e1234", gas: "220000" });
    }
    if (url.includes("publicnode") || url.includes("mainnet.base.org")) {
      const body = JSON.parse(String(init?.body ?? "{}"));
      if (body.method === "eth_simulateV1") {
        assert.equal(body.params[0].blockStateCalls[0].calls.length, 1); // no approval for native ETH
        return jsonRes({
          jsonrpc: "2.0", id: 1,
          result: [{
            calls: [{
              status: "0x1", gasUsed: "0x30000", returnData: "0x",
              logs: [
                { address: NATIVE_ETH_SENTINEL, topics: [TRANSFER_TOPIC, "0x" + pad32(SENDER), "0x" + pad32(PARASWAP_ROUTER)], data: "0x" + pad32((10000000000000000n).toString(16)) },
                { address: USDC, topics: [TRANSFER_TOPIC, "0x" + pad32(PARASWAP_ROUTER), "0x" + pad32(SENDER)], data: "0x" + pad32((15000000n).toString(16)) },
              ],
            }],
          }],
        });
      }
    }
    return new Response("not found", { status: 404 });
  }, async () => {
    const res = await buildBaseSafeSwap(cfg, { sender: SENDER, tokenIn: ETH, tokenOut: USDC, amount: "10000000000000000", slippageBps: 50 });
    assert.equal(res.needsApproval, false);
    assert.equal(res.approvalTransaction, undefined);
    assert.equal(res.quote.aggregator, "paraswap");
    assert.equal(res.swapTransaction.to, PARASWAP_ROUTER);
  });
});

test("base build-safe-swap: BLOCK token -> 422 TOKEN_BLOCKED; simulation revert -> 422 SIMULATION_FAILED; unpaid -> 402", async () => {
  await withMockFetch(async (url) => {
    if (url.includes("token_security/8453")) return jsonRes(cleanGoPlusToken(SCAM, { is_honeypot: "1", sell_tax: "1" }));
    if (url.includes("IsHoneypot")) return jsonRes({ honeypotResult: { isHoneypot: true }, simulationSuccess: false });
    if (url.includes("dexscreener")) return jsonRes([]);
    return new Response("not found", { status: 404 });
  }, async () => {
    const r = await app.fetch(
      new Request("https://api.viper402.dev/v1/base/build-safe-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "x-viper402-free-tier": "1" },
        body: JSON.stringify({ sender: SENDER, tokenIn: ETH, tokenOut: SCAM, amount: "10000000000000000" }),
      }),
      mkEnv(),
      ctx,
    );
    assert.equal(r.status, 422);
    const body = (await r.json()) as { error: string };
    assert.equal(body.error, "TOKEN_BLOCKED");
  });

  await withMockFetch(async (url) => {
    if (url.includes("kyberswap.com") && url.includes("/routes")) {
      return jsonRes({ code: 0, data: { routerAddress: KYBER_ROUTER, routeSummary: { amountIn: "10000000000000000", amountOut: "15000000", gas: "250000" } } });
    }
    if (url.includes("kyberswap.com") && url.includes("/route/build")) {
      return jsonRes({ code: 0, data: { routerAddress: KYBER_ROUTER, data: "0xe21fd0e9", transactionValue: "10000000000000000", amountIn: "10000000000000000", amountOut: "15000000", gas: "250000" } });
    }
    if (url.includes("publicnode") || url.includes("mainnet.base.org")) {
      return jsonRes({ jsonrpc: "2.0", id: 1, result: [{ calls: [{ status: "0x0", gasUsed: "0x5208", returnData: "0x", logs: [] }] }] });
    }
    return new Response("not found", { status: 404 });
  }, async () => {
    const r = await app.fetch(
      new Request("https://api.viper402.dev/v1/base/build-safe-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "x-viper402-free-tier": "1" },
        body: JSON.stringify({ sender: SENDER, tokenIn: ETH, tokenOut: USDC, amount: "10000000000000000" }),
      }),
      mkEnv(),
      ctx,
    );
    assert.equal(r.status, 422);
    const body = (await r.json()) as { error: string };
    assert.equal(body.error, "SIMULATION_FAILED");
  });

  const r402 = await app.fetch(
    new Request("https://api.viper402.dev/v1/base/build-safe-swap", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sender: SENDER, tokenIn: ETH, tokenOut: USDC, amount: "10000000000000000" }),
    }),
    mkEnv(),
    ctx,
  );
  assert.equal(r402.status, 402);
  const pr = JSON.parse(atob(r402.headers.get("payment-required")!));
  assert.equal(pr.accepts[0].amount, "15000");
});


test("base holder-risk: deployerRisk, sniper-bundle clusterRisk, serial rugger & 1:1 schema parity with Solana", async () => {
  const TEST_TOKEN = "0xabcdef0000000000000000000000000000001234";
  const CREATOR = "0x2222222222222222222222222222222222222222";
  const OWNER = "0x3333333333333333333333333333333333333333";
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes("gopluslabs.io")) {
      return jsonRes({
        code: 1,
        result: {
          [TEST_TOKEN]: {
            token_name: "BundleRug",
            token_symbol: "BRUG",
            total_supply: "1000000",
            holder_count: "40",
            creator_address: CREATOR,
            creator_percent: "0.08",
            owner_address: OWNER,
            owner_percent: "0.09",
            hidden_owner: "1",
            honeypot_with_same_creator: "3",
            is_in_dex: "0",
            holders: [],
            lp_holders: [],
          },
        },
      });
    }
    if (u.includes("honeypot.is")) {
      return jsonRes({
        totalSupply: "1000000",
        holders: [
          { address: "0x4444444444444444444444444444444444444441", balance: "40000", isContract: false }, // 4.0%
          { address: "0x4444444444444444444444444444444444444442", balance: "40500", isContract: false }, // 4.05%
          { address: "0x4444444444444444444444444444444444444443", balance: "39800", isContract: false }, // 3.98%
          { address: CREATOR, balance: "80000", isContract: false }, // 8%
          { address: OWNER, balance: "90000", isContract: false }, // 9%
        ],
      });
    }
    if (u.includes("dexscreener.com")) {
      return jsonRes([]);
    }
    return jsonRes({}, 404);
  }) as typeof fetch;

  try {
    const cfg = loadConfig(mkEnv());
    const res = await runBaseHolderRisk(cfg, { address: TEST_TOKEN });
    assert.equal(res.deployerRisk.source, "goplus");
    assert.equal(res.deployerRisk.deployerAddress, CREATOR);
    assert.equal(res.deployerRisk.ownerAddress, OWNER);
    assert.equal(res.deployerRisk.priorTokensDeployed, 3);
    assert.equal(res.deployerRisk.hiddenOrReclaimableOwner, true);
    assert.ok(res.deployerRisk.flags.includes("HIDDEN_OR_RECLAIMABLE_OWNER"));
    assert.ok(res.deployerRisk.flags.includes("SERIAL_RUG_DEPLOYER"));

    assert.equal(res.clusterRisk.detected, true);
    assert.equal(res.clusterRisk.networkCount, 2); // sniper bundle + creator/owner cluster
    assert.equal(res.clusterRisk.insiderAccountCount, 5); // 3 snipers + creator + owner
    assert.ok(res.clusterRisk.flags.includes("SNIPER_BUNDLE_PATTERN"));
    assert.ok(res.clusterRisk.flags.includes("DEPLOYER_OWNER_CLUSTER"));
    assert.ok(res.clusterRisk.flags.includes("NOT_IN_DEX"));
    assert.equal(res.verdict, "BLOCK");

    // Verify 1:1 schema parity keys
    const expectedDeployerKeys = [
      "deployerAddress", "deployerPct", "flags", "hiddenOrReclaimableOwner",
      "launchpad", "ownerAddress", "ownerPct", "priorTokensDeployed", "ruggedFlag", "source",
    ];
    const expectedClusterKeys = [
      "clusteredSupplyPct", "detected", "flags", "insiderAccountCount",
      "largestClusterPct", "lpLockedPct", "networkCount", "source",
    ];
    assert.deepEqual(Object.keys(res.deployerRisk).sort(), expectedDeployerKeys);
    assert.deepEqual(Object.keys(res.clusterRisk).sort(), expectedClusterKeys);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("base holder-risk: graceful fallback when GoPlus fails (Honeypot.is only)", async () => {
  const TEST_TOKEN2 = "0xabcdef0000000000000000000000000000005678";
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL) => {
    const u = String(url);
    if (u.includes("gopluslabs.io")) return jsonRes({}, 500);
    if (u.includes("honeypot.is")) {
      return jsonRes({
        totalSupply: "1000000",
        holders: [
          { address: "0x5555555555555555555555555555555555555551", balance: "20000", isContract: false },
          { address: "0x5555555555555555555555555555555555555552", balance: "15000", isContract: false },
        ],
      });
    }
    return jsonRes([]);
  }) as typeof fetch;

  try {
    const cfg = loadConfig(mkEnv());
    const res = await runBaseHolderRisk(cfg, { address: TEST_TOKEN2 });
    assert.equal(res.deployerRisk.source, "unavailable");
    assert.equal(res.clusterRisk.source, "heuristic");
    assert.equal(res.clusterRisk.detected, false);
  } finally {
    globalThis.fetch = origFetch;
  }
});

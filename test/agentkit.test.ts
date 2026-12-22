import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import {
  viper402ActionProvider,
  Viper402ActionProvider,
  VIPER402_ACTIONS,
  VIPER402_ENDPOINTS,
  decide,
  createPaymentSetup,
  selectRequirement,
  resolveMaxAtomicUsdc,
} from "../agentkit/src/index.js";

// Public Hardhat/Anvil test key #1 (not a real wallet).
const DUMMY_EVM_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_SOL = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const BASE_TOKEN = "0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b";
const BASE_USER = "0x1111111111111111111111111111111111111111";
const BASE_ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

function makeDummySolanaSecretJson(): string {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const privDer = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const pubDer = publicKey.export({ format: "der", type: "spki" }) as Buffer;
  const privRaw = privDer.subarray(privDer.length - 32);
  const pubRaw = pubDer.subarray(pubDer.length - 32);
  return JSON.stringify([...privRaw, ...pubRaw]);
}

function makeMockFetch(
  handler: (url: string, init?: RequestInit) => Promise<Response> | Response,
): typeof globalThis.fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    return handler(url, init);
  }) as typeof globalThis.fetch;
}

test("viper402ActionProvider registers all 10 Solana + Base actions with valid Zod schemas", () => {
  const provider = viper402ActionProvider({ env: {} });
  assert.ok(provider instanceof Viper402ActionProvider);
  assert.equal(provider.name, "viper402");
  assert.equal(provider.freeTier, true);
  assert.equal(provider.supportsNetwork({ protocolFamily: "evm", networkId: "base-mainnet" }), true);
  assert.equal(provider.supportsNetwork({ protocolFamily: "svm", networkId: "solana-mainnet" }), true);

  const actions = provider.getActions();
  assert.equal(actions.length, 10);
  assert.deepEqual(
    actions.map((a) => a.name),
    [...VIPER402_ACTIONS],
  );

  // Batch preflight descriptions highlight $0.04 & 60% cheaper; holder-risk mentions deployerRisk + clusterRisk
  const byName = new Map(actions.map((a) => [a.name, a]));
  assert.match(byName.get("viper402_solana_batch_preflight")!.description, /\$0\.04.*60%/);
  assert.match(byName.get("viper402_base_batch_preflight")!.description, /\$0\.04.*60%/);
  assert.match(byName.get("viper402_solana_holder_risk")!.description, /deployerRisk.*clusterRisk/);
  assert.match(byName.get("viper402_base_holder_risk")!.description, /deployerRisk.*clusterRisk/);

  // Schemas reject invalid inputs
  assert.equal(byName.get("viper402_solana_preflight")!.schema.safeParse({ mint: "not-a-mint" }).success, false);
  assert.equal(byName.get("viper402_base_preflight")!.schema.safeParse({ address: "0x123" }).success, false);
  assert.equal(byName.get("viper402_solana_batch_preflight")!.schema.safeParse({ mints: [] }).success, false);
  assert.equal(byName.get("viper402_base_batch_preflight")!.schema.safeParse({ addresses: [] }).success, false);
});

test("all 10 actions hit the exact /v1/* and /v1/base/* endpoints with expected payloads", async () => {
  const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = [];
  const mockFetch = makeMockFetch((url, init) => {
    calls.push({
      url,
      method: init?.method ?? "GET",
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : null,
    });
    return new Response(JSON.stringify({ verdict: "SAFE", riskScore: 5 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  const provider = viper402ActionProvider({
    baseUrl: "https://api.viper402.dev/",
    free: true,
    fetch: mockFetch,
    env: {},
  });
  const byName = new Map(provider.getActions().map((a) => [a.name, a]));

  const payloads: Record<string, Record<string, unknown>> = {
    viper402_solana_preflight: { mint: USDC_SOL, amountSol: 1, side: "buy" },
    viper402_solana_batch_preflight: { mints: [USDC_SOL, SOL_MINT] },
    viper402_solana_holder_risk: { mint: USDC_SOL },
    viper402_solana_simulate_tx: { transaction: "AQIDBA==" },
    viper402_solana_build_safe_swap: {
      userPublicKey: USDC_SOL,
      inputMint: SOL_MINT,
      outputMint: USDC_SOL,
      amountLamports: "100000000",
    },
    viper402_base_preflight: { address: BASE_TOKEN, amountUsd: 500 },
    viper402_base_batch_preflight: { addresses: [BASE_TOKEN] },
    viper402_base_holder_risk: { address: BASE_TOKEN },
    viper402_base_simulate_tx: { from: BASE_USER, to: BASE_TOKEN, data: "0x095ea7b3" },
    viper402_base_build_safe_swap: {
      sender: BASE_USER,
      tokenIn: BASE_ETH,
      tokenOut: BASE_TOKEN,
      amount: "10000000000000000",
    },
  };

  for (const name of VIPER402_ACTIONS) {
    const raw = await byName.get(name)!.invoke(payloads[name]);
    const parsed = JSON.parse(raw);
    assert.equal(parsed.verdict, "SAFE");
    assert.equal(parsed.decision, "PROCEED");
    assert.equal(parsed.blocked, false);
  }

  assert.equal(calls.length, 10);
  for (let i = 0; i < VIPER402_ACTIONS.length; i++) {
    const name = VIPER402_ACTIONS[i]!;
    const expectedPath = VIPER402_ENDPOINTS[name].replace(/^POST /, "");
    assert.equal(calls[i]!.method, "POST");
    assert.equal(calls[i]!.url, "https://api.viper402.dev" + expectedPath + "?free=1");
    assert.equal(calls[i]!.headers["X-Viper402-Free-Tier"], "1");
    assert.deepEqual(calls[i]!.body, payloads[name]);
  }
});

test("fail-closed: BLOCK verdict, 402, 502, invalid args, and network errors always return decision REFUSE", async () => {
  const providerBlock = viper402ActionProvider({
    free: true,
    fetch: makeMockFetch(
      () =>
        new Response(JSON.stringify({ verdict: "BLOCK", riskScore: 95, flags: ["HONEYPOT"] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    ),
    env: {},
  });
  const blockRes = JSON.parse(
    await providerBlock
      .getActions()
      .find((a) => a.name === "viper402_base_preflight")!
      .invoke({ address: BASE_TOKEN }),
  );
  assert.equal(blockRes.verdict, "BLOCK");
  assert.equal(blockRes.decision, "REFUSE");
  assert.equal(blockRes.blocked, true);

  // 402 Payment Required includes helpful hint and fails closed
  const provider402 = viper402ActionProvider({
    free: false,
    fetch: makeMockFetch(() => new Response(JSON.stringify({ error: "Payment required" }), { status: 402 })),
    env: {},
  });
  const res402 = JSON.parse(
    await provider402
      .getActions()
      .find((a) => a.name === "viper402_solana_preflight")!
      .invoke({ mint: USDC_SOL }),
  );
  assert.equal(res402.verdict, "ERROR");
  assert.equal(res402.decision, "REFUSE");
  assert.equal(res402.blocked, true);
  assert.equal(res402.status, 402);
  assert.match(res402.hint, /EVM_PRIVATE_KEY.*SOLANA_PRIVATE_KEY/);

  // 502 upstream error fails closed
  const provider502 = viper402ActionProvider({
    free: true,
    fetch: makeMockFetch(() => new Response("Bad Gateway", { status: 502 })),
    env: {},
  });
  const res502 = JSON.parse(
    await provider502
      .getActions()
      .find((a) => a.name === "viper402_solana_holder_risk")!
      .invoke({ mint: USDC_SOL }),
  );
  assert.equal(res502.verdict, "ERROR");
  assert.equal(res502.decision, "REFUSE");
  assert.equal(res502.blocked, true);
  assert.equal(res502.status, 502);

  // Network error fails closed
  const providerNetErr = viper402ActionProvider({
    free: true,
    fetch: makeMockFetch(() => {
      throw new Error("ECONNRESET");
    }),
    env: {},
  });
  const resNet = JSON.parse(
    await providerNetErr
      .getActions()
      .find((a) => a.name === "viper402_base_holder_risk")!
      .invoke({ address: BASE_TOKEN }),
  );
  assert.equal(resNet.verdict, "ERROR");
  assert.equal(resNet.decision, "REFUSE");
  assert.equal(resNet.blocked, true);
  assert.equal(resNet.code, "NETWORK_ERROR");

  // Invalid arguments fail closed
  const resBadArgs = JSON.parse(
    await providerBlock
      .getActions()
      .find((a) => a.name === "viper402_base_preflight")!
      .invoke({ address: "not-an-address" }),
  );
  assert.equal(resBadArgs.verdict, "ERROR");
  assert.equal(resBadArgs.decision, "REFUSE");
  assert.equal(resBadArgs.code, "INVALID_ARGUMENTS");

  // decide() helper
  assert.equal(decide("SAFE"), "PROCEED");
  assert.equal(decide("CAUTION"), "PROCEED_WITH_CAUTION");
  assert.equal(decide("BLOCK"), "REFUSE");
  assert.equal(decide(undefined), "REFUSE");
});

test("dual-rail EVM + Solana payment setup, rail preference, spending cap, and free-tier fallback", async () => {
  // No keys => freeTier true
  const freeProvider = viper402ActionProvider({ env: {} });
  assert.equal(freeProvider.freeTier, true);
  assert.deepEqual((await freeProvider.getPaymentSetup()).rails, []);

  // EVM key => freeTier false, Base rail registered
  const evmProvider = viper402ActionProvider({
    evmPrivateKey: DUMMY_EVM_KEY,
    maxPriceUsd: 0.05,
    env: {},
  });
  assert.equal(evmProvider.freeTier, false);
  const evmSetup = await evmProvider.getPaymentSetup();
  assert.deepEqual(evmSetup.rails, ["base"]);
  assert.ok(evmSetup.evmPayer?.startsWith("0x"));
  assert.equal(evmSetup.solanaPayer, null);
  assert.equal(evmSetup.maxAtomicUsdc, 50_000n);

  // Explicit free: true overrides keys for testing
  const forcedFree = viper402ActionProvider({
    evmPrivateKey: DUMMY_EVM_KEY,
    free: true,
    env: {},
  });
  assert.equal(forcedFree.freeTier, true);

  // Dual-rail (both EVM + Solana keys)
  const solKey = makeDummySolanaSecretJson();
  const dualSetup = await createPaymentSetup({
    evmPrivateKey: DUMMY_EVM_KEY,
    solanaPrivateKey: solKey,
    preferredNetwork: "solana",
    maxAtomicUsdc: 60_000n,
    env: {},
  });
  assert.deepEqual(dualSetup.rails, ["base", "solana"]);
  assert.ok(dualSetup.evmPayer);
  assert.ok(dualSetup.solanaPayer);
  assert.equal(dualSetup.maxAtomicUsdc, 60_000n);

  // selectRequirement respects preferredNetwork and spending cap
  const baseReq = { scheme: "exact", network: "eip155:8453", amount: "10000", asset: "usdc", payTo: BASE_USER, maxTimeoutSeconds: 60, extra: {} } as any;
  const solReq = { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "10000", asset: "usdc", payTo: USDC_SOL, maxTimeoutSeconds: 60, extra: {} } as any;
  assert.equal(selectRequirement([baseReq, solReq], { rails: ["base", "solana"], maxAtomic: 50_000n, preferred: null }).network, "eip155:8453");
  assert.equal(selectRequirement([baseReq, solReq], { rails: ["base", "solana"], maxAtomic: 50_000n, preferred: "solana" }).network, "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp");
  assert.throws(
    () => selectRequirement([{ ...baseReq, amount: "200000" }], { rails: ["base"], maxAtomic: 50_000n, preferred: "base" }),
    /No acceptable Base payment option/,
  );

  // resolveMaxAtomicUsdc
  assert.equal(resolveMaxAtomicUsdc({ maxPriceUsd: 0.04 }), 40_000n);
  assert.equal(resolveMaxAtomicUsdc({ maxAtomicUsdc: "25000" }), 25_000n);
  assert.throws(() => resolveMaxAtomicUsdc({ maxPriceUsd: -1 }));
});

test("multiple provider instances stay isolated (no shared prototype collision)", async () => {
  const p1 = viper402ActionProvider({
    free: true,
    fetch: makeMockFetch(() => new Response(JSON.stringify({ verdict: "SAFE", tag: "p1" }), { status: 200 })),
    env: {},
  });
  const p2 = viper402ActionProvider({
    free: true,
    fetch: makeMockFetch(() => new Response(JSON.stringify({ verdict: "BLOCK", tag: "p2" }), { status: 200 })),
    env: {},
  });

  const r1 = JSON.parse(await p1.getActions()[0]!.invoke({ mint: USDC_SOL }));
  const r2 = JSON.parse(await p2.getActions()[0]!.invoke({ mint: USDC_SOL }));
  assert.equal(r1.tag, "p1");
  assert.equal(r1.decision, "PROCEED");
  assert.equal(r2.tag, "p2");
  assert.equal(r2.decision, "REFUSE");
});

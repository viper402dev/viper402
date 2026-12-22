import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { Keypair, PublicKey } from "@solana/web3.js";
import { SolanaAgentKit, KeypairWallet } from "solana-agent-kit";
import Viper402Plugin, {
  createViper402Plugin,
  decide,
  selectRequirement,
  VIPER402_ACTIONS,
  VIPER402_ENDPOINTS,
  solanaPreflightSchema,
  solanaBatchPreflightSchema,
  solanaHolderRiskSchema,
  solanaSimulateTxSchema,
  solanaBuildSafeSwapSchema,
} from "../src/index.js";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const WSOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TEST_EVM_KEY = "0x" + "11".repeat(32);

function makeFakeFetch(responder: (url: string, init?: RequestInit) => { status?: number; body: unknown }) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
  const fn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ url, headers, body });
    const resp = responder(url, init);
    const status = resp.status ?? 200;
    const text = typeof resp.body === "string" ? resp.body : JSON.stringify(resp.body);
    return new Response(text, {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof globalThis.fetch;
  return { fetch: fn, calls };
}

describe("viper402-solana-agent-kit", () => {
  it("exports default Viper402Plugin and all 5 Solana endpoints", () => {
    assert.equal(Viper402Plugin.name, "viper402");
    assert.equal(Viper402Plugin.actions.length, 5);
    assert.deepEqual(Object.keys(Viper402Plugin.methods), [...VIPER402_ACTIONS]);
    assert.equal(VIPER402_ENDPOINTS.viper402Preflight, "POST /v1/preflight");
    assert.equal(VIPER402_ENDPOINTS.viper402BatchPreflight, "POST /v1/batch-preflight");
    assert.equal(VIPER402_ENDPOINTS.viper402HolderRisk, "POST /v1/holder-risk");
    assert.equal(VIPER402_ENDPOINTS.viper402SimulateTx, "POST /v1/simulate-tx");
    assert.equal(VIPER402_ENDPOINTS.viper402BuildSafeSwap, "POST /v1/build-safe-swap");
  });

  it("registers cleanly with SolanaAgentKit.use(plugin) and binds methods + actions", async () => {
    const kp = Keypair.generate();
    const wallet = new KeypairWallet(kp, "https://api.mainnet-beta.solana.com");
    const { fetch, calls } = makeFakeFetch((url) => {
      if (url.includes("/v1/build-safe-swap")) {
        return {
          body: {
            verdict: "SAFE",
            swapTransactionBase64: "AQAAAA==",
            slippageBps: 100,
          },
        };
      }
      return { body: { verdict: "SAFE", riskScore: 8, mint: BONK } };
    });

    const plugin = createViper402Plugin({ fetch, env: {} });
    const agent = new SolanaAgentKit(wallet, "https://api.mainnet-beta.solana.com", {}).use(plugin);

    assert.equal(agent.actions.length, 5);
    assert.equal(typeof agent.methods.viper402Preflight, "function");
    assert.equal(typeof agent.methods.viper402BuildSafeSwap, "function");

    const pre = await agent.methods.viper402Preflight({ mint: BONK, amountSol: 1 });
    assert.equal(pre.status, "success");
    assert.equal(pre.decision, "PROCEED");
    assert.equal(pre.blocked, false);

    // Build-safe-swap automatically falls back to agent.wallet.publicKey when userPublicKey is omitted
    const swap = await agent.methods.viper402BuildSafeSwap({
      inputMint: WSOL,
      outputMint: BONK,
      amountLamports: "100000000",
    });
    assert.equal(swap.status, "success");
    assert.equal(swap.decision, "PROCEED");
    assert.equal((calls[1]?.body as Record<string, unknown>).userPublicKey, kp.publicKey.toBase58());
  });

  it("routes all 5 actions through their exact POST endpoints and returns typed decisions", async () => {
    const { fetch, calls } = makeFakeFetch((url) => {
      if (url.includes("/v1/batch-preflight")) {
        return { body: { count: 2, safeCount: 1, cautionCount: 1, blockCount: 0, errorCount: 0, results: [] } };
      }
      if (url.includes("/v1/holder-risk")) {
        return {
          body: {
            verdict: "CAUTION",
            riskScore: 48,
            deployerRisk: { creator: BONK, ruggedCount: 0 },
            clusterRisk: { clusterCount: 1 },
          },
        };
      }
      if (url.includes("/v1/simulate-tx")) {
        return { body: { verdict: "SAFE", safeToSign: true, solDelta: -0.1 } };
      }
      if (url.includes("/v1/build-safe-swap")) {
        return { body: { verdict: "SAFE", swapTransactionBase64: "AQAAAA==" } };
      }
      return { body: { verdict: "SAFE", riskScore: 12 } };
    });

    const plugin = createViper402Plugin({ fetch, env: {} });
    const fakeAgent = { wallet: { publicKey: new PublicKey(BONK) } } as unknown as SolanaAgentKit;

    const r1 = await plugin.methods.viper402Preflight({ mint: BONK });
    const r2 = await plugin.methods.viper402BatchPreflight({ mints: [BONK, USDC] });
    const r3 = await plugin.methods.viper402HolderRisk({ mint: BONK });
    const r4 = await plugin.methods.viper402SimulateTx({ transaction: "AQAAAA==", maxSolOut: 0.5 });
    const r5 = await plugin.actions[4]!.handler(fakeAgent, {
      inputMint: WSOL,
      outputMint: BONK,
      amountLamports: "50000000",
    });

    assert.equal(r1.decision, "PROCEED");
    assert.equal(r2.decision, "PROCEED_WITH_CAUTION");
    assert.equal(r3.decision, "PROCEED_WITH_CAUTION");
    assert.equal(r4.decision, "PROCEED");
    assert.equal(r5.decision, "PROCEED");

    assert.deepEqual(
      calls.map((c) => new URL(c.url).pathname),
      [
        "/v1/preflight",
        "/v1/batch-preflight",
        "/v1/holder-risk",
        "/v1/simulate-tx",
        "/v1/build-safe-swap",
      ],
    );
  });

  it("fails closed with decision: REFUSE and blocked: true on BLOCK verdicts, HTTP errors, 402, and invalid args", async () => {
    const { fetch: blockFetch } = makeFakeFetch(() => ({
      body: { verdict: "BLOCK", riskScore: 95, flags: ["PERMANENT_DELEGATE"] },
    }));
    const blockPlugin = createViper402Plugin({ fetch: blockFetch, env: {} });
    const blocked = await blockPlugin.methods.viper402Preflight({ mint: BONK });
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.decision, "REFUSE");
    assert.equal(blocked.blocked, true);

    const { fetch: payFetch } = makeFakeFetch(() => ({
      status: 402,
      body: { error: "Payment Required" },
    }));
    const payPlugin = createViper402Plugin({ fetch: payFetch, env: {} });
    const unpaid = await payPlugin.methods.viper402Preflight({ mint: BONK });
    assert.equal(unpaid.status, "error");
    assert.equal(unpaid.decision, "REFUSE");
    assert.equal(unpaid.blocked, true);
    assert.equal(unpaid.code, "PAYMENT_REQUIRED");

    const invalid = await payPlugin.methods.viper402Preflight({ mint: "not-a-valid-mint" });
    assert.equal(invalid.status, "error");
    assert.equal(invalid.decision, "REFUSE");
    assert.equal(invalid.blocked, true);
    assert.equal(invalid.code, "INVALID_ARGUMENTS");

    const networkPlugin = createViper402Plugin({
      fetch: (async () => {
        throw new Error("socket hang up");
      }) as typeof globalThis.fetch,
      env: {},
    });
    const netErr = await networkPlugin.methods.viper402HolderRisk({ mint: BONK });
    assert.equal(netErr.status, "error");
    assert.equal(netErr.decision, "REFUSE");
    assert.equal(netErr.blocked, true);
    assert.equal(netErr.code, "NETWORK_ERROR");
  });

  it("uses free tier automatically when no keys and no custom fetch are set, and paid mode when keys are set", async () => {
    const defaultFree = createViper402Plugin({ env: {} });
    assert.equal(defaultFree.freeTier, true);

    const { fetch: freeFetch, calls: freeCalls } = makeFakeFetch(() => ({
      body: { verdict: "SAFE", riskScore: 5 },
    }));
    const explicitFree = createViper402Plugin({ free: true, fetch: freeFetch, env: {} });
    await explicitFree.methods.viper402Preflight({ mint: BONK });
    assert.ok(freeCalls[0]!.url.endsWith("/v1/preflight?free=1"));
    assert.equal(freeCalls[0]!.headers["X-Viper402-Free-Tier"], "1");

    const solKey = JSON.stringify(Array.from(Keypair.generate().secretKey));
    const dualPaid = createViper402Plugin({
      solanaPrivateKey: solKey,
      evmPrivateKey: TEST_EVM_KEY,
      env: {},
    });
    assert.equal(dualPaid.freeTier, false);
    const setup = await dualPaid.getPaymentSetup();
    assert.deepEqual(setup.rails, ["solana", "base"]);
    assert.ok(setup.solanaPayer);
    assert.ok(setup.evmPayer);

    // Dual-rail selector prefers Solana by default for Solana Agent Kit
    const chosen = selectRequirement(
      [
        { scheme: "exact", network: "eip155:8453", amount: "10000", asset: "usdc", payTo: "0x1", maxTimeoutSeconds: 60, extra: {} },
        { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", amount: "10000", asset: "usdc", payTo: "So1", maxTimeoutSeconds: 60, extra: {} },
      ],
      { rails: ["solana", "base"], maxAtomic: 100_000n, preferred: null },
    );
    assert.ok(chosen.network.startsWith("solana:"));
  });

  it("validates all 5 Zod schemas and decide() mapping strictly", () => {
    assert.equal(decide("SAFE"), "PROCEED");
    assert.equal(decide("CAUTION"), "PROCEED_WITH_CAUTION");
    assert.equal(decide("BLOCK"), "REFUSE");
    assert.equal(decide(undefined), "REFUSE");
    assert.equal(decide("UNKNOWN"), "REFUSE");

    assert.ok(solanaPreflightSchema.safeParse({ mint: BONK }).success);
    assert.ok(!solanaPreflightSchema.safeParse({ mint: "bad" }).success);
    assert.ok(solanaBatchPreflightSchema.safeParse({ mints: [BONK, USDC] }).success);
    assert.ok(!solanaBatchPreflightSchema.safeParse({ mints: [] }).success);
    assert.ok(solanaHolderRiskSchema.safeParse({ mint: BONK }).success);
    assert.ok(solanaSimulateTxSchema.safeParse({ transaction: "AQAAAA==" }).success);
    assert.ok(
      solanaBuildSafeSwapSchema.safeParse({
        inputMint: WSOL,
        outputMint: BONK,
        amountLamports: "100000000",
      }).success,
    );
    assert.ok(
      !solanaBuildSafeSwapSchema.safeParse({
        inputMint: WSOL,
        outputMint: BONK,
        amountLamports: "-5",
      }).success,
    );
  });
});

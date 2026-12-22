import { test } from "node:test";
import assert from "node:assert/strict";
import { privateKeyToAccount } from "viem/accounts";
import {
  createPaymentSetup,
  normalizeEvmPrivateKey,
  parsePreferredNetwork,
  resolveEvmKey,
  selectRequirement,
} from "../mcp-server/src/payment.js";
import type { PaymentRequirements } from "@x402/fetch";

// Public Hardhat/Anvil test key #1 (not a real wallet).
const EVM_KEY = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const EVM_ADDR = privateKeyToAccount(("0x" + EVM_KEY) as `0x${string}`).address;
const MAX = 50_000n;

const req = (network: string, amount = "10000"): PaymentRequirements =>
  ({ scheme: "exact", network, amount, asset: "x", payTo: "y", maxTimeoutSeconds: 60, extra: {} }) as unknown as PaymentRequirements;

test("normalizeEvmPrivateKey: accepts with / without 0x, 0X, whitespace, mixed case", () => {
  assert.equal(normalizeEvmPrivateKey(EVM_KEY), "0x" + EVM_KEY);
  assert.equal(normalizeEvmPrivateKey("0x" + EVM_KEY), "0x" + EVM_KEY);
  assert.equal(normalizeEvmPrivateKey("  0X" + EVM_KEY.toUpperCase() + "\n"), "0x" + EVM_KEY);
});

test("normalizeEvmPrivateKey: rejects invalid keys without echoing them", () => {
  for (const bad of ["", "0x1234", "zz" + EVM_KEY.slice(2), EVM_KEY + "00", "0" .repeat(64)]) {
    assert.throws(() => normalizeEvmPrivateKey(bad), (e: Error) => {
      assert.match(e.message, /EVM_PRIVATE_KEY/);
      if (bad.trim().length > 8) assert.ok(!e.message.includes(bad.trim()), "error must not leak the key");
      return true;
    });
  }
});

test("resolveEvmKey: EVM_PRIVATE_KEY primary, BASE_PRIVATE_KEY alias", () => {
  assert.equal(resolveEvmKey({}), null);
  assert.deepEqual(resolveEvmKey({ BASE_PRIVATE_KEY: EVM_KEY }), { key: EVM_KEY, name: "BASE_PRIVATE_KEY" });
  assert.deepEqual(resolveEvmKey({ EVM_PRIVATE_KEY: EVM_KEY, BASE_PRIVATE_KEY: "ff" }), { key: EVM_KEY, name: "EVM_PRIVATE_KEY" });
});

test("parsePreferredNetwork", () => {
  assert.equal(parsePreferredNetwork(undefined), null);
  assert.equal(parsePreferredNetwork("Base"), "base");
  assert.equal(parsePreferredNetwork("eip155:8453"), "base");
  assert.equal(parsePreferredNetwork("solana"), "solana");
  assert.throws(() => parsePreferredNetwork("ethereum"), /VIPER402_NETWORK/);
});

test("createPaymentSetup: no keys => free tier (no client)", async () => {
  const s = await createPaymentSetup({}, MAX);
  assert.equal(s.client, null);
  assert.equal(s.payer, null);
  assert.deepEqual(s.rails, []);
});

test("createPaymentSetup: EVM_PRIVATE_KEY only => Base rail registered", async () => {
  const s = await createPaymentSetup({ EVM_PRIVATE_KEY: EVM_KEY }, MAX);
  assert.ok(s.client);
  assert.deepEqual(s.rails, ["base"]);
  assert.equal(s.evmPayer, EVM_ADDR);
  assert.equal(s.solanaPayer, null);
  assert.equal(s.payer, "base=" + EVM_ADDR);
});

test("createPaymentSetup: BASE_PRIVATE_KEY alias without 0x => Base rail registered", async () => {
  const s = await createPaymentSetup({ BASE_PRIVATE_KEY: "0x" + EVM_KEY }, MAX);
  assert.deepEqual(s.rails, ["base"]);
  assert.equal(s.evmPayer, EVM_ADDR);
});

test("createPaymentSetup: invalid EVM key => startup error naming the variable", async () => {
  await assert.rejects(createPaymentSetup({ EVM_PRIVATE_KEY: "0xdeadbeef" }, MAX), /EVM_PRIVATE_KEY must be a 32-byte hex/);
  await assert.rejects(createPaymentSetup({ BASE_PRIVATE_KEY: "nope" }, MAX), /BASE_PRIVATE_KEY must be a 32-byte hex/);
});

test("createPaymentSetup: both keys => dual-rail registration", async () => {
  const sol = JSON.stringify([49,71,6,150,133,237,203,114,179,59,25,226,199,148,71,35,194,163,237,174,24,251,26,28,14,73,26,219,99,118,74,195,236,140,132,199,250,38,139,198,227,249,83,168,176,213,200,69,246,34,50,225,25,13,213,230,95,90,132,38,149,187,123,128]); // throwaway test keypair
  const s = await createPaymentSetup({ SOLANA_PRIVATE_KEY: sol, EVM_PRIVATE_KEY: EVM_KEY }, MAX);
  assert.deepEqual(s.rails, ["solana", "base"]);
  assert.ok(s.solanaPayer && s.evmPayer === EVM_ADDR);
  assert.match(s.payer ?? "", /^solana=\S+ base=0x/);
});

test("selectRequirement: picks the rail that is configured and offered", () => {
  const both = [req("eip155:8453"), req("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")];
  assert.equal(selectRequirement(both, { rails: ["base"], maxAtomic: MAX, preferred: null }).network, "eip155:8453");
  assert.equal(selectRequirement(both, { rails: ["solana"], maxAtomic: MAX, preferred: null }).network.startsWith("solana:"), true);
  // dual: Solana-first by default (0.7.x behaviour), Base when preferred
  assert.equal(selectRequirement(both, { rails: ["solana", "base"], maxAtomic: MAX, preferred: null }).network.startsWith("solana:"), true);
  assert.equal(selectRequirement(both, { rails: ["solana", "base"], maxAtomic: MAX, preferred: "base" }).network, "eip155:8453");
  // preferred rail not offered => falls back to the other configured rail
  assert.equal(selectRequirement([req("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")], { rails: ["solana", "base"], maxAtomic: MAX, preferred: "base" }).network.startsWith("solana:"), true);
  // cap enforced
  assert.throws(() => selectRequirement([req("eip155:8453", "90000")], { rails: ["base"], maxAtomic: MAX, preferred: null }), /No acceptable Base payment option/);
  // Base-only wallet offered only Solana => error
  assert.throws(() => selectRequirement([req("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp")], { rails: ["base"], maxAtomic: MAX, preferred: null }), /No acceptable Base/);
});

test("EVM exact scheme signs a Base USDC (EIP-3009) V2 payment payload", async () => {
  const s = await createPaymentSetup({ EVM_PRIVATE_KEY: EVM_KEY }, MAX);
  const client = s.client!;
  const accepted = {
    scheme: "exact",
    network: "eip155:8453",
    amount: "10000",
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    payTo: "0x45E1fF583b212444f95bce73aCd1F6ec33EC7FCB",
    maxTimeoutSeconds: 300,
    extra: { name: "USD Coin", version: "2" },
  };
  const payload = await client.createPaymentPayload({
    x402Version: 2,
    resource: { url: "https://api.viper402.dev/v1/base/preflight", description: "t", mimeType: "application/json" },
    accepts: [accepted, { ...accepted, network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v" }],
  } as never);
  assert.equal(payload.x402Version, 2);
  assert.equal((payload.accepted as { network: string }).network, "eip155:8453");
  const p = payload.payload as { signature: string; authorization: { from: string; to: string; value: string } };
  assert.match(p.signature, /^0x[0-9a-fA-F]{130}$/);
  assert.equal(p.authorization.from.toLowerCase(), EVM_ADDR.toLowerCase());
  assert.equal(p.authorization.value, "10000");
});

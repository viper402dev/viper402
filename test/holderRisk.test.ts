import { test } from "node:test";
import assert from "node:assert/strict";
import { analyzeHolders, classifyHolder, HolderRiskRequest, KNOWN_WALLETS, type RawHolder } from "../src/services/holderRisk.js";
import { scorePreflightHolders } from "../src/services/preflight.js";
import app from "../src/index.js";

const MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const SUPPLY = 1_000_000_000n;
// Random on-curve-looking EOA wallets (real wallet keys are on the ed25519 curve).
const EOAS = [
  "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", "5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9",
  "2AQdpHJ2JpcEgPiATUXjQxA8QmafFegfQwSLWSprPicm", "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  "HN7cABqLq46Es1jh92dQQisAq662SmxELLLsHHe4YWrH", "BQcdHdAQW1hczDbBi9hiegXAR7A98Q9jx3X3iBBBDiq4",
];
const POOL_OWNER_WHIRLPOOL = "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"; // a Whirlpool pool account
const ACC = (i: number) => "Acct" + "1".repeat(40 - String(i).length) + i;

const eoa = (i: number, amount: bigint): RawHolder => ({ tokenAccount: ACC(i), amount, owner: EOAS[i % EOAS.length], ownerProgram: "11111111111111111111111111111111", ownerExecutable: false });

const base = { mint: MINT, supplyRaw: SUPPLY, decimals: 6, mintAuthority: null, freezeAuthority: null, tokenProgram: "spl-token" as const };

test("classifyHolder: known LP authority, LP program owner, protocol program, executable and EOA", () => {
  assert.equal(classifyHolder({ tokenAccount: "a", amount: 1n, owner: "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", ownerProgram: "11111111111111111111111111111111", ownerExecutable: false }).kind, "lp");
  const w = classifyHolder({ tokenAccount: "a", amount: 1n, owner: POOL_OWNER_WHIRLPOOL, ownerProgram: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", ownerExecutable: false });
  assert.equal(w.kind, "lp"); assert.equal(w.label, "Orca Whirlpool");
  assert.equal(classifyHolder({ tokenAccount: "a", amount: 1n, owner: POOL_OWNER_WHIRLPOOL, ownerProgram: "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD", ownerExecutable: false }).kind, "program");
  assert.equal(classifyHolder({ tokenAccount: "a", amount: 1n, owner: POOL_OWNER_WHIRLPOOL, ownerProgram: "BPFLoaderUpgradeab1e11111111111111111111111", ownerExecutable: true }).kind, "program");
  assert.equal(classifyHolder(eoa(0, 1n)).kind, "eoa");
});

test("LP exclusion: a DEX pool holding 40% is not a single-whale flag", () => {
  const holders: RawHolder[] = [
    { tokenAccount: ACC(99), amount: 400_000_000n, owner: "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", ownerProgram: "11111111111111111111111111111111", ownerExecutable: false },
    ...[0, 1, 2, 3, 4].map((i) => eoa(i, 20_000_000n)),
  ];
  const r = analyzeHolders({ ...base, holders });
  assert.equal(r.concentration.top1Pct, 40);
  assert.equal(r.concentration.top1EoaPct, 2);
  assert.equal(r.lp.detectedInTop20, 1);
  assert.equal(r.lp.totalLpPct, 40);
  assert.equal(r.lp.accounts[0].label, "Raydium Authority V4");
  assert.ok(!r.flags.some((f) => f.startsWith("SINGLE_EOA")));
  assert.ok(r.flags.includes("LP_DETECTED"));
  assert.equal(r.topHolders[0].isPoolOrProgram, true);
  assert.equal(r.verdict, "SAFE");
});

test("scoring: single EOA over 25% + extreme top5 => BLOCK", () => {
  const holders = [eoa(0, 300_000_000n), eoa(1, 200_000_000n), eoa(2, 150_000_000n), eoa(3, 100_000_000n), eoa(4, 50_000_000n)];
  const r = analyzeHolders({ ...base, holders });
  assert.equal(r.concentration.top5EoaPct, 80);
  assert.ok(r.flags.includes("SINGLE_EOA_OVER_25PCT"));
  assert.ok(r.flags.includes("EXTREME_TOP5_EOA_CONCENTRATION"));
  assert.ok(r.flags.includes("HIGH_TOP10_EOA_CONCENTRATION"));
  assert.ok(r.flags.includes("NO_RECOGNIZED_LP_IN_TOP20"));
  assert.equal(r.verdict, "BLOCK");
  assert.equal(r.whales.eoaOver10Pct, 3); // 30, 20, 15 (10 is not > 10)
  assert.equal(r.concentration.hhiEoa, 900 + 400 + 225 + 100 + 25);
});

test("scoring: single EOA over 10% => SINGLE_EOA_OVER_10PCT; >50% is hard BLOCK", () => {
  const r1 = analyzeHolders({ ...base, holders: [eoa(0, 120_000_000n), { ...eoa(1, 50_000_000n), owner: "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1" }] });
  assert.ok(r1.flags.includes("SINGLE_EOA_OVER_10PCT"));
  assert.equal(r1.verdict, "SAFE"); // 20 points
  const r2 = analyzeHolders({ ...base, holders: [eoa(0, 600_000_000n)] });
  assert.ok(r2.flags.includes("SINGLE_EOA_OVER_50PCT"));
  assert.equal(r2.verdict, "BLOCK");
});

test("authorities: active mint + freeze => CAUTION; issuer stablecoin and verified LST are exempt", () => {
  const r = analyzeHolders({ ...base, mintAuthority: EOAS[0], freezeAuthority: EOAS[1], holders: [{ ...eoa(1, 10_000_000n), owner: "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1" }] });
  assert.ok(r.flags.includes("MINT_AUTHORITY_ACTIVE") && r.flags.includes("FREEZE_AUTHORITY_ACTIVE"));
  assert.equal(r.verdict, "CAUTION");
  const usdc = analyzeHolders({ ...base, mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", mintAuthority: EOAS[0], freezeAuthority: EOAS[1], holders: [eoa(0, 10_000_000n)] });
  assert.ok(usdc.flags.includes("MINT_AUTHORITY_ISSUER") && usdc.flags.includes("FREEZE_AUTHORITY_ISSUER"));
  assert.ok(!usdc.flags.includes("NO_RECOGNIZED_LP_IN_TOP20"));
  assert.equal(usdc.verdict, "SAFE");
  const usdcWhale = analyzeHolders({ ...base, mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", holders: [eoa(0, 200_000_000n), eoa(1, 150_000_000n)] });
  assert.ok(usdcWhale.flags.includes("SINGLE_EOA_OVER_10PCT") && usdcWhale.flags.includes("ISSUER_STABLECOIN"));
  assert.equal(usdcWhale.riskScore, 0);
  const msol = analyzeHolders({ ...base, mint: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So", mintAuthority: "3JLPCS1qM2zRw3Dp6V4hZnYHd4toMNPkNesXdX9tg6KM", holders: [eoa(0, 10_000_000n)] });
  assert.ok(msol.flags.includes("VERIFIED_LST_MINT"));
  assert.ok(!msol.flags.includes("MINT_AUTHORITY_ACTIVE"));
  assert.equal(msol.verdict, "SAFE");
});

test("unrecognized PDAs: excluded from EOA metrics but large combined share is flagged", () => {
  const pda = (i: number, amount: bigint): RawHolder => ({ tokenAccount: ACC(50 + i), amount, owner: "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j2".slice(0, 0) + ["GThUX1Atko4tqhN2NaiTazWSeFWMuiUvfFnyJyUghFMK", "Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE"][i], ownerProgram: "11111111111111111111111111111111", ownerExecutable: false });
  const holders = [pda(1, 250_000_000n), pda(1, 200_000_000n), eoa(0, 20_000_000n)];
  const r = analyzeHolders({ ...base, holders });
  assert.equal(r.topHolders[0].isPoolOrProgram, true);
  assert.equal(r.concentration.top1EoaPct, 2);
  assert.ok(r.flags.includes("LARGE_UNRECOGNIZED_PDA_HOLDER") && r.flags.includes("HIGH_UNRECOGNIZED_PDA_CONCENTRATION"));
  assert.equal(r.verdict, "CAUTION");
});

test("native SOL mint and zero supply", () => {
  const sol = analyzeHolders({ ...base, mint: "So11111111111111111111111111111111111111112", supplyRaw: 0n, decimals: 9, holders: [eoa(0, 10n)] });
  assert.deepEqual(sol.flags, ["NATIVE_SOL_MINT"]);
  assert.equal(sol.verdict, "SAFE");
  const zero = analyzeHolders({ ...base, supplyRaw: 0n, holders: [] });
  assert.ok(zero.flags.includes("ZERO_SUPPLY"));
  assert.equal(zero.verdict, "BLOCK");
});

test("input validation: missing / invalid mint rejected, valid mint accepted", () => {
  assert.equal(HolderRiskRequest.safeParse({}).success, false);
  assert.equal(HolderRiskRequest.safeParse({ mint: "not-a-mint" }).success, false);
  assert.equal(HolderRiskRequest.safeParse({ mint: "0OIl" + "1".repeat(36) }).success, false);
  assert.equal(HolderRiskRequest.safeParse({ mint: MINT }).success, true);
});

// ---------- HTTP-level tests through the Hono app ----------
const env = {
  SOLANA_PAY_TO: "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF",
  PUBLIC_BASE_URL: "https://api.viper402.dev",
  SOLANA_RPC_URL: "https://rpc.invalid.example", // never reached by these tests
  RATE_LIMITER: {
    idFromName: (n: string) => n,
    get: () => ({ checkAndIncrement: async (limit: number) => ({ allowed: true, remaining: limit - 1 }), claim: async () => true }),
  },
} as never;
const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.fetch(new Request("https://api.viper402.dev" + path, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", ...headers }, body: JSON.stringify(body) }), env, ctx);

test("free tier: invalid / missing mint => HTTP 400", async () => {
  const r1 = await post("/v1/holder-risk?free=1", { mint: "nope" });
  assert.equal(r1.status, 400);
  assert.equal(((await r1.json()) as { error: string }).error, "INVALID_REQUEST");
  const r2 = await post("/v1/holder-risk", {}, { "X-Viper402-Free-Tier": "1" });
  assert.equal(r2.status, 400);
});

test("discovery: /openapi.json, /.well-known/x402 and /health list all 10 paid endpoints (5 Solana + 5 Base)", async () => {
  const get = (p: string) => app.fetch(new Request("https://api.viper402.dev" + p), env, ctx);
  const oa = (await (await get("/openapi.json")).json()) as { paths: Record<string, { post?: { "x-payment-info": { price: { amount: string } } } }> };
  assert.equal(oa.paths["/v1/holder-risk"].post?.["x-payment-info"].price.amount, "0.025");
  const paid = Object.values(oa.paths).filter((p) => p.post).length;
  assert.equal(paid, 10);
  const wk = (await (await get("/.well-known/x402")).json()) as { resources: string[] };
  assert.equal(wk.resources.length, 10);
  assert.ok(wk.resources.includes("https://api.viper402.dev/v1/holder-risk"));
  const h = (await (await get("/health")).json()) as { paidEndpoints: { path: string }[] };
  assert.equal(h.paidEndpoints.length, 10);
});

test("x402: unpaid POST /v1/holder-risk => 402 with V2 PAYMENT-REQUIRED (25000 atomic USDC, payTo, bazaar)", { skip: process.env.SKIP_NETWORK_TESTS === "1" }, async () => {
  const r = await post("/v1/holder-risk", { mint: MINT });
  assert.equal(r.status, 402);
  const hdr = r.headers.get("PAYMENT-REQUIRED");
  assert.ok(hdr, "PAYMENT-REQUIRED header present");
  const pr = JSON.parse(atob(hdr!)) as { x402Version: number; accepts: { amount: string; payTo: string; asset: string; network: string }[]; extensions?: Record<string, unknown> };
  assert.equal(pr.x402Version, 2);
  assert.equal(pr.accepts[0].amount, "25000");
  assert.equal(pr.accepts[0].payTo, "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF");
  assert.equal(pr.accepts[0].asset, "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v");
  assert.ok(pr.extensions && "bazaar" in pr.extensions, "bazaar discovery extension present");
});

test("JUP classification: official Jupiter multisigs + vesting/governance counted in preflight concentration and labeled", () => {
  const jupHolders: RawHolder[] = [
    { tokenAccount: ACC(1), amount: 247_800_000n, owner: "EXJHiMkj6NRFDfhWBMKccHNwdSpCT7tdvQeRf87yHm6T", ownerProgram: "11111111111111111111111111111111", ownerExecutable: false },
    { tokenAccount: ACC(2), amount: 245_200_000n, owner: "61aq585V8cR2sZBeawJFt2NPqmN7zDi1sws4KLs5xHXV", ownerProgram: "11111111111111111111111111111111", ownerExecutable: false },
    { tokenAccount: ACC(3), amount: 25_300_000n, owner: "FVhQ3QHvXudWSdGix2sdcG47YmrmUxRhf3KCBmiKfekf", ownerProgram: "11111111111111111111111111111111", ownerExecutable: false },
    { tokenAccount: ACC(4), amount: 18_400_000n, owner: "CbU4oSFCk8SVgW23NLvb5BwctvWcZZHfxRD6HudP8gAo", ownerProgram: "11111111111111111111111111111111", ownerExecutable: false },
    { tokenAccount: ACC(5), amount: 13_800_000n, owner: "6wsjaQTidXNqmPDw4st2yMtFmTk7yyBEox5SydFQeJe7", ownerProgram: "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn", ownerExecutable: false },
    { tokenAccount: ACC(6), amount: 7_200_000n, owner: "DRAuGJnQXKiViJpGV6SEReLd4bYaR1c9swqnF9cKvZzn", ownerProgram: "voTpe3tHQ7AjQHMapgSue2HJFAh2cGsdokqN3XqmVSj", ownerExecutable: false },
    eoa(7, 29_600_000n),
    eoa(8, 23_300_000n),
    eoa(9, 18_900_000n),
    eoa(10, 15_100_000n),
    eoa(11, 9_800_000n),
  ];

  // Preflight holder scoring: multisig / vesting / governance holdings count like ordinary holders
  const pf = scorePreflightHolders(MINT, SUPPLY, jupHolders);
  assert.equal(pf.rawTop10Pct, 64.46);
  assert.equal(pf.top10Pct, 64.46);
  assert.equal(pf.excludedHoldingsPct, 0);
  assert.equal(pf.excludedHoldings.length, 0);
  assert.equal(pf.score, 25);
  assert.ok(pf.flags.includes("TOP10_CONCENTRATION_HIGH"));
  assert.ok(!pf.flags.includes("TOP10_CONCENTRATION_ELEVATED"));
  assert.ok(pf.flags.includes("KNOWN_HOLDINGS_LABELED"));
  assert.ok(!pf.flags.includes("KNOWN_HOLDINGS_EXCLUDED"));
  // ...but they stay labeled
  assert.equal(pf.knownHoldings.length, 6);
  assert.equal(pf.knownHoldingsPct, 55.77);
  assert.ok(pf.knownHoldings.every((h) => h.excludedFromConcentration === false));
  assert.equal(pf.knownHoldings[0].category, "multisig");
  assert.equal(pf.knownHoldings[0].label, "Jupiter Community Cold Multisig (4/7)");
  assert.ok(pf.knownHoldings[0].source?.includes("discuss.jup.ag"));
  assert.equal(pf.knownHoldings[4].category, "vesting");
  assert.equal(pf.knownHoldings[4].label, "Jupiter Lock (vesting)");
  assert.equal(pf.knownHoldings[5].category, "governance");
  assert.equal(pf.knownHoldings[5].label, "Jupiter Governance (vote escrow)");

  // Holder-risk scoring is unchanged: it still excludes Jupiter multisigs from EOA metrics and discloses them in knownHoldings
  const hr = analyzeHolders({ ...base, holders: jupHolders });
  assert.equal(hr.concentration.top10EoaPct, 9.67);
  assert.equal(hr.knownHoldings?.accounts.length, 6);
  assert.equal(hr.knownHoldings?.totalPct, 55.77);
  assert.ok(!hr.flags.includes("SINGLE_EOA_OVER_25PCT"));

  // Mint-scoping: Jupiter's multisigs are not labeled as known holdings when holding an unrelated mint (still counted)
  const otherMint = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
  const other = scorePreflightHolders(otherMint, SUPPLY, jupHolders.slice(0, 2));
  assert.equal(other.knownHoldings.length, 0);
  assert.equal(other.excludedHoldings.length, 0);
  assert.equal(other.top10Pct, 49.3);
  assert.ok(other.flags.includes("TOP10_CONCENTRATION_ELEVATED"));
});

test("preflight holder concentration: Squads v4 and protocol-owned accounts count as ordinary holders", () => {
  const holders: RawHolder[] = [
    { tokenAccount: ACC(1), amount: 300_000_000n, owner: "SquadsVault1111111111111111111111111111111", ownerProgram: "SQDS4ep65T869zMMBKyuUq6aD6EgTu8psMjkvj52pCf", ownerExecutable: false },
    { tokenAccount: ACC(2), amount: 150_000_000n, owner: "KaminoReserve111111111111111111111111111111", ownerProgram: "KLend2g3cP87fffoy8q1mQqGKjrxjC8boSyAYavgmjD", ownerExecutable: false },
    { tokenAccount: ACC(3), amount: 60_000_000n, owner: "ExecutableProgramAccount1111111111111111111", ownerProgram: "BPFLoaderUpgradeab1e11111111111111111111111", ownerExecutable: true },
    eoa(4, 50_000_000n),
  ];
  const squads = classifyHolder(holders[0], MINT);
  assert.equal(squads.label, "Squads v4");
  const pf = scorePreflightHolders(MINT, SUPPLY, holders);
  assert.equal(pf.top10Pct, 56);
  assert.equal(pf.rawTop10Pct, 56);
  assert.equal(pf.excludedHoldings.length, 0);
  assert.ok(pf.flags.includes("TOP10_CONCENTRATION_HIGH"));
  assert.equal(pf.score, 25);
  assert.equal(pf.knownHoldings.length, 3);
  assert.equal(pf.knownHoldings[0].category, "multisig");
  assert.equal(pf.knownHoldings[0].label, "Squads v4");
  assert.ok(pf.knownHoldings.every((h) => h.excludedFromConcentration === false));
});

test("preflight holder concentration: LP / bonding-curve vaults stay excluded", () => {
  const holders: RawHolder[] = [
    { tokenAccount: ACC(99), amount: 450_000_000n, owner: "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1", ownerProgram: "11111111111111111111111111111111", ownerExecutable: false },
    { tokenAccount: ACC(98), amount: 200_000_000n, owner: POOL_OWNER_WHIRLPOOL, ownerProgram: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", ownerExecutable: false },
    eoa(1, 120_000_000n),
    eoa(2, 100_000_000n),
    eoa(3, 50_000_000n),
  ];
  const pf = scorePreflightHolders(MINT, SUPPLY, holders);
  assert.equal(pf.rawTop10Pct, 92);
  assert.equal(pf.top10Pct, 27);
  assert.equal(pf.score, 0);
  assert.ok(pf.flags.includes("LP_VAULTS_EXCLUDED"));
  assert.equal(pf.excludedHoldings.length, 2);
  assert.ok(pf.excludedHoldings.every((h) => h.category === "lp"));
  assert.equal(pf.excludedHoldingsPct, 65);
  assert.equal(pf.knownHoldings.length, 0);
});

test("preflight holder concentration: LP exclusion matches production (holder-risk-only LP labels are counted)", () => {
  const holders: RawHolder[] = [
    // Lifinity v2 is an LP label in holder-risk, but production preflight counted it.
    { tokenAccount: ACC(97), amount: 400_000_000n, owner: "LifinityVaultOwner1111111111111111111111111", ownerProgram: "2wT8Yq49kHgDzXuPxZSaeLaH1qbmGXtEyPy64bL7aD3c", ownerExecutable: false },
    eoa(1, 100_000_000n),
    eoa(2, 50_000_000n),
  ];
  assert.equal(classifyHolder(holders[0], MINT).kind, "lp");
  const pf = scorePreflightHolders(MINT, SUPPLY, holders);
  assert.equal(pf.top10Pct, 55);
  assert.equal(pf.excludedHoldings.length, 0);
  assert.ok(!pf.flags.includes("LP_VAULTS_EXCLUDED"));
  assert.ok(pf.flags.includes("TOP10_CONCENTRATION_HIGH"));
});

test("preflight holder concentration: known treasury holdings stay excluded and listed separately", () => {
  const treasury = EOAS[5];
  KNOWN_WALLETS[treasury] = { label: "Test Project Treasury", kind: "treasury", category: "treasury" };
  try {
    const holders: RawHolder[] = [
      { tokenAccount: ACC(1), amount: 400_000_000n, owner: treasury, ownerProgram: "11111111111111111111111111111111", ownerExecutable: false },
      { tokenAccount: ACC(2), amount: 200_000_000n, owner: "6wsjaQTidXNqmPDw4st2yMtFmTk7yyBEox5SydFQeJe7", ownerProgram: "LocpQgucEQHbqNABEYvBvwoxCPsSbG91A1QaQhQQqjn", ownerExecutable: false },
      eoa(1, 100_000_000n),
      eoa(2, 50_000_000n),
    ];
    const pf = scorePreflightHolders(MINT, SUPPLY, holders);
    assert.equal(pf.rawTop10Pct, 75);
    assert.equal(pf.top10Pct, 35); // treasury 40% excluded; vesting 20% counted
    assert.ok(pf.flags.includes("KNOWN_TREASURY_EXCLUDED"));
    assert.ok(pf.flags.includes("TOP10_CONCENTRATION_ELEVATED"));
    assert.equal(pf.score, 12);
    assert.equal(pf.excludedHoldings.length, 1);
    assert.equal(pf.excludedHoldings[0].category, "treasury");
    assert.equal(pf.excludedHoldingsPct, 40);
    assert.equal(pf.knownHoldings.length, 2);
    assert.equal(pf.knownHoldings.find((h) => h.category === "treasury")?.excludedFromConcentration, true);
    assert.equal(pf.knownHoldings.find((h) => h.category === "vesting")?.excludedFromConcentration, false);
  } finally {
    delete KNOWN_WALLETS[treasury];
  }
});

test("preflight holder concentration: unknown whales still flagged HIGH (>50%) and ELEVATED (>30%)", () => {
  const highWhales = [eoa(0, 350_000_000n), eoa(1, 200_000_000n), eoa(2, 50_000_000n)];
  const rHigh = scorePreflightHolders(MINT, SUPPLY, highWhales);
  assert.equal(rHigh.top10Pct, 60);
  assert.equal(rHigh.excludedHoldings.length, 0);
  assert.ok(rHigh.flags.includes("TOP10_CONCENTRATION_HIGH"));
  assert.equal(rHigh.score, 25);

  const elevWhales = [eoa(0, 200_000_000n), eoa(1, 150_000_000n)];
  const rElev = scorePreflightHolders(MINT, SUPPLY, elevWhales);
  assert.equal(rElev.top10Pct, 35);
  assert.ok(rElev.flags.includes("TOP10_CONCENTRATION_ELEVATED"));
  assert.equal(rElev.score, 12);
});


test("analyzeHolders: RugCheck deployerRisk & clusterRisk signals score and flag accurately", () => {
  const res = analyzeHolders({
    ...base,
    holders: [
      { tokenAccount: ACC(1), amount: 150_000_000n, owner: POOL_OWNER_WHIRLPOOL, ownerProgram: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", ownerExecutable: false },
      eoa(2, 40_000_000n),
      eoa(3, 30_000_000n),
    ],
    rugcheck: {
      creator: EOAS[0],
      creatorBalanceRaw: 220_000_000n, // 22%
      creatorTokensCount: 6,
      graphInsidersDetected: 42,
      insiderNetworks: [
        { id: "net-1", size: 30, type: "transfer", currentHolding: 180_000_000n.toString() }, // 18%
        { id: "net-2", size: 12, type: "trade", currentHolding: 90_000_000n.toString() }, // 9%
      ],
      rugged: false,
      launchpad: "pump.fun",
      lpLockedPct: 88.5,
      riskNames: ["Copycat token"],
    },
  });
  assert.equal(res.deployerRisk.source, "rugcheck");
  assert.equal(res.deployerRisk.deployerAddress, EOAS[0]);
  assert.equal(res.deployerRisk.deployerPct, 22);
  assert.equal(res.deployerRisk.priorTokensDeployed, 6);
  assert.equal(res.deployerRisk.launchpad, "pump.fun");
  assert.ok(res.deployerRisk.flags.includes("DEPLOYER_HOLDING_CRITICAL"));
  assert.ok(res.deployerRisk.flags.includes("SERIAL_DEPLOYER"));

  assert.equal(res.clusterRisk.source, "rugcheck");
  assert.equal(res.clusterRisk.detected, true);
  assert.equal(res.clusterRisk.networkCount, 2);
  assert.equal(res.clusterRisk.insiderAccountCount, 42);
  assert.equal(res.clusterRisk.clusteredSupplyPct, 27);
  assert.equal(res.clusterRisk.largestClusterPct, 18);
  assert.equal(res.clusterRisk.lpLockedPct, 88.5);
  assert.ok(res.clusterRisk.flags.includes("INSIDER_CLUSTER_CRITICAL"));
  assert.ok(res.clusterRisk.flags.includes("RUGCHECK_SCAM_PATTERN"));
  assert.equal(res.verdict, "BLOCK");
});

test("analyzeHolders: RugCheck rugged flag forces BLOCK; missing RugCheck degrades gracefully", () => {
  const rugged = analyzeHolders({
    ...base,
    holders: [eoa(1, 20_000_000n)],
    rugcheck: {
      creator: EOAS[1],
      creatorBalanceRaw: 0n,
      creatorTokensCount: 1,
      graphInsidersDetected: 0,
      insiderNetworks: [],
      rugged: true,
      launchpad: null,
      lpLockedPct: 0,
      riskNames: [],
    },
  });
  assert.equal(rugged.deployerRisk.ruggedFlag, true);
  assert.ok(rugged.flags.includes("RUGCHECK_RUGGED"));
  assert.equal(rugged.verdict, "BLOCK");

  const fallback = analyzeHolders({
    ...base,
    holders: [
      { tokenAccount: ACC(1), amount: 200_000_000n, owner: POOL_OWNER_WHIRLPOOL, ownerProgram: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc", ownerExecutable: false },
      eoa(2, 20_000_000n),
    ],
    rugcheck: null,
  });
  assert.equal(fallback.deployerRisk.source, "unavailable");
  assert.equal(fallback.clusterRisk.source, "unavailable");
  assert.equal(fallback.clusterRisk.detected, false);
  assert.equal(fallback.verdict, "SAFE");
});

test("analyzeHolders: issuer stablecoin (USDC) stays SAFE score 0 even with RugCheck fields", () => {
  const usdc = analyzeHolders({
    mint: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
    supplyRaw: SUPPLY,
    decimals: 6,
    mintAuthority: EOAS[0],
    freezeAuthority: EOAS[0],
    tokenProgram: "spl-token",
    holders: [eoa(1, 300_000_000n)],
    rugcheck: {
      creator: EOAS[0],
      creatorBalanceRaw: 300_000_000n,
      creatorTokensCount: 10,
      graphInsidersDetected: 50,
      insiderNetworks: [{ id: "n1", size: 50, currentHolding: "250000000" }],
      rugged: false,
      launchpad: null,
      lpLockedPct: null,
      riskNames: [],
    },
  });
  assert.equal(usdc.verdict, "SAFE");
  assert.equal(usdc.riskScore, 0);
  assert.equal(usdc.deployerRisk.flags.length, 0);
  assert.equal(usdc.clusterRisk.flags.length, 0);
});

// ---------- RugCheck topHolders fallback (free-tier public RPC blocks getTokenLargestAccounts) ----------
import { runHolderRisk } from "../src/services/holderRisk.js";
import { loadConfig, withPublicRpcs } from "../src/config.js";

const BONK = "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263";
const TOKENKEG = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const POOL_OWNER = "5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1"; // Raydium Authority V4 (known LP wallet)
const TA = (i: number) => EOAS[(i + 2) % EOAS.length].slice(0, 40) + "Ab" + i; // token-account-ish valid base58

const rcReport = {
  creator: EOAS[5],
  creatorBalance: 20_000_000,
  creatorTokens: [1, 2, 3],
  graphInsidersDetected: 0,
  insiderNetworks: [],
  rugged: false,
  risks: [],
  tokenProgram: TOKENKEG,
  token: { supply: 1_000_000_000_000_000, decimals: 6, mintAuthority: null, freezeAuthority: null },
  topHolders: [
    { address: EOAS[0].slice(0, 41) + "TA1", owner: POOL_OWNER, amount: 300_000_000_000, decimals: 6, pct: 30, uiAmountString: "300000000.000000", insider: false },
    { address: EOAS[1].slice(0, 41) + "TA2", owner: EOAS[1], amount: 150_000_000_000, decimals: 6, pct: 15, uiAmountString: "150000000.000000", insider: false },
    { address: EOAS[2].slice(0, 41) + "TA3", owner: EOAS[2], amount: 50_000_000_000, decimals: 6, pct: 5, uiAmountString: "50000000.000000", insider: false },
    { address: EOAS[3].slice(0, 41) + "TA4", owner: EOAS[3], amount: 10_000_000_000, decimals: 6, pct: 1, uiAmountString: "10000000.000000", insider: true },
  ],
  knownAccounts: { [POOL_OWNER]: { name: "Raydium Pool", type: "AMM" } },
};

interface RpcMockOpts { largest?: "403" | "ok"; accountInfo?: "429" | "ok"; owners?: "403" | "ok"; rugcheck?: "ok" | "fail" | "noholders"; mint?: string }

function mockUpstream(o: RpcMockOpts) {
  const real = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("api.rugcheck.xyz")) {
      calls.push("rugcheck");
      if (o.rugcheck === "fail") return new Response("nope", { status: 503 });
      if (o.rugcheck === "noholders") return Response.json({ ...rcReport, topHolders: null });
      return Response.json(rcReport);
    }
    const body = JSON.parse(String(init?.body ?? "{}")) as { method: string; params: unknown[]; id: number };
    calls.push(body.method);
    const ok = (result: unknown) => Response.json({ jsonrpc: "2.0", id: body.id, result });
    if (body.method === "getAccountInfo") {
      if (o.accountInfo === "429") return new Response('{"jsonrpc":"2.0","error":{"code":-32005,"message":"Rate limit exceeded"}}', { status: 429 });
      return ok({ value: { owner: TOKENKEG, data: { parsed: { type: "mint", info: { supply: "1000000000000000", decimals: 6, mintAuthority: null, freezeAuthority: null } } } } });
    }
    if (body.method === "getTokenLargestAccounts") {
      if (o.largest !== "ok") return new Response('{"jsonrpc":"2.0","error":{"code":-32602,"message":"Request blocked"},"id":2}', { status: 403 });
      return ok({ value: rcReport.topHolders.map((h) => ({ address: h.address, amount: String(h.amount) })) });
    }
    if (body.method === "getMultipleAccounts") {
      if (o.owners === "403") return new Response("blocked", { status: 403 });
      const addrs = body.params[0] as string[];
      const enc = (body.params[1] as { encoding: string }).encoding;
      if (enc === "jsonParsed") {
        return ok({ value: addrs.map((a) => { const h = rcReport.topHolders.find((x) => x.address === a); return h ? { owner: TOKENKEG, data: { parsed: { info: { owner: h.owner } } } } : null; }) });
      }
      return ok({ value: addrs.map(() => ({ owner: "11111111111111111111111111111111", executable: false })) });
    }
    throw new Error("unexpected fetch " + url);
  }) as typeof fetch;
  return { calls, restore: () => { globalThis.fetch = real; } };
}

const freeCfg = (mint: string) => ({ ...withPublicRpcs(loadConfig({ SOLANA_PAY_TO: "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF", SOLANA_NETWORK: "mainnet", SOLANA_RPC_URL: "https://paid-rpc.example/" } as never)) , _m: mint });

// distinct mints per test to avoid any cross-test cache hits
const M_A = BONK;
const M_B = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
const M_C = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const M_D = "So11111111111111111111111111111111111111112".replace(/^So/, "So");

test("holder-risk fallback: getTokenLargestAccounts 403 + valid RugCheck report => result from RugCheck topHolders", async () => {
  const m = mockUpstream({ largest: "403" });
  try {
    const r = await runHolderRisk(freeCfg(M_A), { mint: M_A });
    assert.equal(r.holdersSource, "rugcheck");
    assert.equal(r.topHolders.length, 4);
    assert.equal(r.topHolders[0].owner, POOL_OWNER);
    assert.equal(r.topHolders[0].pct, 30);
    assert.equal(r.topHolders[0].isPoolOrProgram, true, "known LP wallet classified as pool");
    assert.equal(r.concentration.top1Pct, 30);
    assert.equal(r.concentration.top1EoaPct, 15);
    assert.ok(r.flags.includes("HOLDERS_FROM_RUGCHECK_FALLBACK"));
    assert.equal(r.deployerRisk.source, "rugcheck");
    assert.equal(r.deployerRisk.deployerAddress, EOAS[5]);
    assert.equal(r.deployerRisk.priorTokensDeployed, 3);
    assert.equal(r.clusterRisk.source, "rugcheck");
    assert.ok(["SAFE", "CAUTION", "BLOCK"].includes(r.verdict));
    assert.equal(typeof r.riskScore, "number");
    assert.equal(r.supply.raw, "1000000000000000");
  } finally { m.restore(); }
});

test("holder-risk fallback: getAccountInfo 429 + valid RugCheck report => result from RugCheck token metadata + topHolders", async () => {
  const m = mockUpstream({ accountInfo: "429", largest: "403" });
  try {
    const r = await runHolderRisk(freeCfg(M_B), { mint: M_B });
    assert.equal(r.holdersSource, "rugcheck");
    assert.equal(r.supply.decimals, 6);
    assert.equal(r.topHolders.length, 4);
    assert.equal(r.deployerRisk.source, "rugcheck");
    assert.ok(r.clusterRisk);
  } finally { m.restore(); }
});

test("holder-risk fallback: owner-program lookup blocked => still returns, uses RugCheck knownAccounts for pool labels", async () => {
  const m = mockUpstream({ largest: "403", owners: "403" });
  try {
    const r = await runHolderRisk(freeCfg("orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE"), { mint: "orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE" });
    assert.equal(r.holdersSource, "rugcheck");
    assert.equal(r.topHolders[0].isPoolOrProgram, true);
    assert.ok(r.flags.includes("OWNER_RESOLUTION_PARTIAL"));
  } finally { m.restore(); }
});

test("holder-risk: RPC healthy => on-chain holders, holdersSource rpc (no regression)", async () => {
  const m = mockUpstream({ largest: "ok" });
  try {
    const r = await runHolderRisk(freeCfg("4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R"), { mint: "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R" });
    assert.equal(r.holdersSource, "rpc");
    assert.ok(!r.flags.includes("HOLDERS_FROM_RUGCHECK_FALLBACK"));
    assert.ok(m.calls.includes("getTokenLargestAccounts"));
  } finally { m.restore(); }
});

test("holder-risk fallback: RPC 403 + RugCheck unavailable => throws upstream error (502 as before)", async () => {
  const m = mockUpstream({ largest: "403", rugcheck: "fail" });
  try {
    await assert.rejects(runHolderRisk(freeCfg(M_C), { mint: M_C }), /getTokenLargestAccounts/);
  } finally { m.restore(); }
});

test("holder-risk fallback: RPC 403 + RugCheck report without topHolders => throws upstream error", async () => {
  const m = mockUpstream({ largest: "403", rugcheck: "noholders" });
  try {
    await assert.rejects(runHolderRisk(freeCfg("mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So"), { mint: "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So" }), /getTokenLargestAccounts/);
  } finally { m.restore(); }
});

test("holder-risk fallback: route-level free-tier POST /v1/holder-risk?free=1 with RPC 403 => 200", async () => {
  const m = mockUpstream({ largest: "403" });
  try {
    const env = {
      SOLANA_PAY_TO: "3ZgozBEjwvHKdDQPvZicG9Nwzr64iamB6iaZzmm3wfpF",
      BASE_PAY_TO: "0x45E1fF583b212444f95bce73aCd1F6ec33EC7FCB",
      PUBLIC_BASE_URL: "https://api.viper402.dev",
      SOLANA_NETWORK: "mainnet",
      RATE_LIMITER: { idFromName: (n: string) => n, get: () => ({ checkAndIncrement: async (l: number) => ({ allowed: true, remaining: l - 1 }) }) },
    } as never;
    const res = await app.fetch(new Request("https://api.viper402.dev/v1/holder-risk?free=1", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.77" }, body: JSON.stringify({ mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3" }) }), env, { waitUntil() {}, passThroughOnException() {} } as never);
    assert.equal(res.status, 200);
    const j = (await res.json()) as { holdersSource: string; topHolders: unknown[]; deployerRisk: unknown; clusterRisk: unknown };
    assert.equal(j.holdersSource, "rugcheck");
    assert.equal(j.topHolders.length, 4);
    assert.ok(j.deployerRisk && j.clusterRisk);
  } finally { m.restore(); }
});

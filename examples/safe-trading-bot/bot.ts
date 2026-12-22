import { createViper402Client } from "./x402.js";

const [chain, token] = process.argv.slice(2);
if ((chain !== "solana" && chain !== "base") || !token) {
  console.error("Usage: npm start -- <solana|base> <token-address>");
  process.exit(1);
}

const isSolana = chain === "solana";
const { post, freeTier } = await createViper402Client();
console.log(`[Viper402] Screening ${chain.toUpperCase()} token ${token} (${freeTier ? "free demo mode" : "x402 USDC"})`);

// 1. Pre-trade safety check (rug traps, authorities, liquidity, price impact)
const preflight = await post(
  isSolana ? "/v1/preflight" : "/v1/base/preflight",
  isSolana ? { mint: token, amountSol: 0.1, side: "buy" } : { address: token, amountUsd: 50, side: "buy" },
);
console.log(`[1/3] Preflight:   ${preflight.verdict} (riskScore: ${preflight.riskScore}/100)`);
if (preflight.flags?.length) console.log(`      Flags:       ${preflight.flags.join(", ")}`);

// 2. Deep holder, whale, deployer & cluster risk analysis
const holders = await post(
  isSolana ? "/v1/holder-risk" : "/v1/base/holder-risk",
  isSolana ? { mint: token } : { address: token },
);
console.log(`[2/3] Holder risk: ${holders.verdict} (riskScore: ${holders.riskScore}/100)`);

// 3. Fail-closed gate — NEVER trade on BLOCK or unknown verdicts
const verdicts = [preflight.verdict, holders.verdict];
if (verdicts.some((v) => v !== "SAFE" && v !== "CAUTION")) {
  console.error("[REFUSE] Token failed Viper402 safety gate. Aborting trade.");
  process.exit(2);
}
if (verdicts.includes("CAUTION")) {
  console.warn("[WARN] CAUTION verdict detected — reduce position size or review flags before signing.");
}

// 4. Build an unsigned, simulated safe swap when WALLET_ADDRESS is configured
const wallet = process.env.WALLET_ADDRESS?.trim();
if (!wallet) {
  console.log("[3/3] SAFE TO PROCEED. Set WALLET_ADDRESS in .env to build an unsigned swap transaction.");
  process.exit(0);
}

const swap = await post(
  isSolana ? "/v1/build-safe-swap" : "/v1/base/build-safe-swap",
  isSolana
    ? { userPublicKey: wallet, inputMint: "So11111111111111111111111111111111111111112", outputMint: token, amountLamports: "100000000" }
    : { sender: wallet, tokenIn: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", tokenOut: token, amount: "10000000000000000" },
);
console.log(`[3/3] Unsigned swap built (${swap.verdict}) — ready to sign & broadcast.`);

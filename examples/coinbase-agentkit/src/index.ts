import "reflect-metadata";
import "./suppressAgentKitAnalytics.js";
import { AgentKit, type Action } from "@coinbase/agentkit";
import { ReadOnlyBaseWalletProvider } from "./readOnlyBaseWallet.js";
import {
  VIPER402_ACTIONS,
  VIPER402_ENDPOINTS,
  decide,
  viper402ActionProvider,
  type Viper402ActionName,
} from "./viper402Provider.js";

/**
 * Demo: a Coinbase AgentKit agent with all 10 Viper402 actions registered
 * (5 Solana + 5 Base, 1:1 parity). It walks through every action on the free tier:
 *
 *   Solana                                   Base
 *   viper402_preflight                       viper402_base_preflight_token
 *   viper402_batch_preflight                 viper402_base_batch_preflight_tokens
 *   viper402_holder_risk                     viper402_base_holder_risk
 *   viper402_simulate_tx                     viper402_base_simulate_tx
 *   viper402_build_safe_swap                 viper402_base_build_safe_swap
 *
 * Before each "buy" it applies the SAFE / CAUTION / BLOCK policy and refuses BLOCK
 * (or a failed check). The build-safe-swap results are then passed through the
 * matching pre-sign simulate action, exactly as an agent should before signing.
 *
 * No LLM is required: the loop below plays the agent's tool-calling role and
 * invokes the AgentKit actions exactly as an LLM framework adapter would.
 * Nothing is signed, sent, or paid. One full run uses 10 free-tier calls.
 */

const SOL_MINTS = {
  token: "AR7pbWyfRg22TDKrmzLkuDUxLk5HMSfJEZdc2vXGUP3Q",
  usdc: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  sol: "So11111111111111111111111111111111111111112",
};
// Demo Solana wallet (a public address only; nothing is signed with it).
const SOL_WALLET = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";

const BASE_TOKENS = {
  brett: "0x532f27101965dd16442E59d40670FaF5eBB142E4",
  aero: "0x940181a94A35A4569E4529A3CDfB74e38FD98631",
  virtual: "0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b",
  usdc: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
};
// Demo Base wallet (a public address only; nothing is signed with it).
const BASE_WALLET = "0x000000000000000000000000000000000000dEaD";
const NATIVE_ETH = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";

// Allow CAUTION trades only with --allow-caution (stands in for a human confirming).
const allowCaution = process.argv.includes("--allow-caution");

type Json = Record<string, any>;

const called = new Set<string>();
const summary: { chain: string; action: string; result: string }[] = [];

async function main() {
  const walletProvider = new ReadOnlyBaseWalletProvider();
  const agentKit = await AgentKit.from({
    walletProvider,
    actionProviders: [viper402ActionProvider()],
  });

  const actions = agentKit.getActions();
  console.log("AgentKit ready on", JSON.stringify(walletProvider.getNetwork()), "with wallet:", walletProvider.getName());
  console.log("Registered Viper402 actions (" + actions.filter((a) => a.name.includes("viper402")).length + "):");
  for (const name of VIPER402_ACTIONS) {
    const a = findAction(actions, name);
    console.log("  " + a.name.padEnd(58) + VIPER402_ENDPOINTS[name]);
  }

  await solanaTour(actions);
  await baseTour(actions);

  console.log("\n=== Summary ===");
  for (const s of summary) console.log(s.chain.padEnd(7), s.action.padEnd(40), s.result);
  const missed = VIPER402_ACTIONS.filter((n) => !called.has(n));
  console.log(
    "\nActions exercised: " + called.size + "/" + VIPER402_ACTIONS.length +
      (missed.length ? " (not exercised: " + missed.join(", ") + ")" : " (all 10, Solana + Base)"),
  );
  console.log("No transactions were signed or sent, and no USDC was spent (free tier, read-only wallet).");
}

function findAction(actions: Action[], name: Viper402ActionName): Action {
  // AgentKit prefixes custom action names with the provider class, e.g. CustomActionProvider_<name>.
  const a = actions.find((x) => x.name === name || x.name.endsWith("_" + name));
  if (!a) throw new Error("Viper402 action was not registered: " + name);
  return a;
}

async function call(actions: Action[], name: Viper402ActionName, args: Json): Promise<Json> {
  const action = findAction(actions, name);
  called.add(name);
  console.log("Agent -> calls " + action.name + "(" + JSON.stringify(args) + ")");
  try {
    const raw = await action.invoke(args);
    return JSON.parse(raw) as Json;
  } catch (err) {
    // e.g. AgentKit's schema rejects malformed arguments before the action runs. Fail closed.
    return { verdict: "ERROR", decision: "REFUSE", error: describeError(err) };
  }
}

function verdictOf(r: Json): string {
  return typeof r.verdict === "string" ? r.verdict : r.error ? "ERROR" : "UNKNOWN";
}

function policy(verdict: string): string {
  const d = decide(verdict);
  if (d === "REFUSE") return "REFUSED: agent will not buy (" + verdict + ")";
  if (d === "PROCEED_WITH_CAUTION" && !allowCaution) return "HELD: CAUTION needs confirmation (re-run with --allow-caution)";
  return "WOULD SWAP: " + verdict + " passed the safety gate (simulated only, nothing signed)";
}

function flags(r: Json): string {
  return Array.isArray(r.flags) ? " flags [" + r.flags.join(", ") + "]" : "";
}

function score(r: Json): string {
  return r.riskScore == null ? "" : ", risk score " + r.riskScore;
}

async function solanaTour(actions: Action[]) {
  const chain = "Solana";
  console.log("\n########## Solana ##########");

  console.log("\n=== Agent wants to buy " + SOL_MINTS.token + " on Solana ===");
  const pre = await call(actions, "viper402_preflight", { mint: SOL_MINTS.token, amountSol: 1 });
  const v = verdictOf(pre);
  console.log(pre.error ? "Viper402 -> check failed: " + pre.error : "Viper402 -> verdict " + v + score(pre) + flags(pre));
  console.log("Agent -> " + policy(v));
  summary.push({ chain, action: "viper402_preflight", result: v + " -> " + policy(v) });

  console.log("\n=== Agent screens a Solana watchlist ===");
  const batch = await call(actions, "viper402_batch_preflight", { mints: [SOL_MINTS.token, SOL_MINTS.usdc] });
  const items: Json[] = Array.isArray(batch.results) ? batch.results : [];
  const batchLine = batch.error
    ? "check failed: " + batch.error
    : items.map((i) => (i.mint ?? "?").slice(0, 6) + "...=" + (i.verdict ?? i.error ?? "?")).join(", ") +
      " (safe " + (batch.safeCount ?? "?") + ", caution " + (batch.cautionCount ?? "?") + ", block " + (batch.blockCount ?? "?") + ")";
  console.log("Viper402 -> " + batchLine);
  summary.push({ chain, action: "viper402_batch_preflight", result: batchLine });

  console.log("\n=== Agent checks holder concentration before sizing in ===");
  const hr = await call(actions, "viper402_holder_risk", { mint: SOL_MINTS.token });
  const hv = verdictOf(hr);
  console.log(hr.error ? "Viper402 -> check failed: " + hr.error : "Viper402 -> verdict " + hv + score(hr) + flags(hr));
  summary.push({ chain, action: "viper402_holder_risk", result: hv + score(hr) });

  console.log("\n=== Agent asks Viper402 to build a safety-gated Jupiter swap (0.1 SOL -> USDC) ===");
  const swap = await call(actions, "viper402_build_safe_swap", {
    userPublicKey: SOL_WALLET,
    inputMint: SOL_MINTS.sol,
    outputMint: SOL_MINTS.usdc,
    amountLamports: "100000000",
  });
  const tx: string | undefined = typeof swap.swapTransactionBase64 === "string" ? swap.swapTransactionBase64 : undefined;
  const swapLine = swap.error
    ? "no transaction: " + swap.error + (swap.verdict ? " (verdict " + swap.verdict + ")" : "")
    : tx
      ? "unsigned swap tx returned (" + tx.length + " base64 chars), verdict " + (swap.verdict ?? swap.safety?.verdict ?? "n/a")
      : "response without swapTransactionBase64: " + (swap.verdict ?? swap.decision ?? JSON.stringify(swap).slice(0, 120));
  console.log("Viper402 -> " + swapLine);
  summary.push({ chain, action: "viper402_build_safe_swap", result: swapLine });

  console.log("\n=== Agent runs the pre-sign firewall before signing ===");
  const toSimulate = tx ?? memoTransactionBase64(SOL_WALLET, "viper402 agentkit demo");
  if (!tx) console.log("(no swap tx available; simulating a harmless unsigned memo transaction instead)");
  const sim = await call(actions, "viper402_simulate_tx", { transaction: toSimulate, signer: SOL_WALLET });
  const sv = verdictOf(sim);
  const simLine = sim.error ? "check failed: " + sim.error : "verdict " + sv + flags(sim) + (sv === "BLOCK" ? " -> DO NOT SIGN" : " -> ok to review and sign");
  console.log("Viper402 -> " + simLine);
  summary.push({ chain, action: "viper402_simulate_tx", result: simLine });
}

async function baseTour(actions: Action[]) {
  const chain = "Base";
  console.log("\n########## Base ##########");

  for (const [label, address] of [["BRETT", BASE_TOKENS.brett], ["VIRTUAL", BASE_TOKENS.virtual]] as const) {
    console.log("\n=== Agent wants to buy " + label + " (" + address + ") on Base ===");
    const pre = await call(actions, "viper402_base_preflight_token", { address, amountUsd: 100 });
    const v = verdictOf(pre);
    console.log(
      pre.error
        ? "Viper402 -> check failed: " + pre.error
        : "Viper402 -> " + (pre.token?.symbol ?? label) + ": verdict " + v + score(pre) + flags(pre) +
            ", honeypot " + (pre.execution?.honeypot ?? null) + ", sell tax " + (pre.taxes?.sellPct ?? null) + "%",
    );
    console.log("Agent -> " + policy(v));
    summary.push({ chain, action: "viper402_base_preflight_token", result: label + ": " + v + " -> " + policy(v) });
  }

  console.log("\n=== Agent screens a Base watchlist ===");
  const batch = await call(actions, "viper402_base_batch_preflight_tokens", {
    addresses: [BASE_TOKENS.brett, BASE_TOKENS.aero, BASE_TOKENS.virtual],
  });
  const items: Json[] = Array.isArray(batch.results) ? batch.results : [];
  const batchLine = batch.error
    ? "check failed: " + batch.error
    : items.map((i) => (i.token?.symbol ?? (i.address ?? "?").slice(0, 8)) + "=" + (i.verdict ?? i.error ?? "?")).join(", ") +
      (batch.safeCount != null ? " (safe " + batch.safeCount + ", caution " + (batch.cautionCount ?? "?") + ", block " + (batch.blockCount ?? "?") + ")" : "");
  console.log("Viper402 -> " + batchLine);
  summary.push({ chain, action: "viper402_base_batch_preflight_tokens", result: batchLine });

  console.log("\n=== Agent checks Base holder concentration before sizing in ===");
  const hr = await call(actions, "viper402_base_holder_risk", { address: BASE_TOKENS.brett });
  const hv = verdictOf(hr);
  console.log(hr.error ? "Viper402 -> check failed: " + hr.error : "Viper402 -> BRETT: verdict " + hv + score(hr) + flags(hr));
  summary.push({ chain, action: "viper402_base_holder_risk", result: "BRETT: " + hv + score(hr) });

  console.log("\n=== Agent asks Viper402 to build a safety-gated KyberSwap swap (0.01 ETH -> USDC) ===");
  const swap = await call(actions, "viper402_base_build_safe_swap", {
    sender: BASE_WALLET,
    tokenIn: NATIVE_ETH,
    tokenOut: BASE_TOKENS.usdc,
    amount: "10000000000000000",
  });
  const swapTx: Json | undefined = swap.transaction ?? swap.swapTransaction ?? undefined;
  const swapLine = swap.error
    ? "no transaction: " + swap.error + (swap.verdict ? " (verdict " + swap.verdict + ")" : "")
    : swapTx
      ? "unsigned swap tx returned (to " + (swapTx.to ?? "?") + ")" + (swap.approvalTransaction ? " plus ERC-20 approval tx" : "") +
        ", verdict " + (swap.verdict ?? swap.safety?.verdict ?? "n/a")
      : "response: " + (swap.verdict ?? swap.decision ?? JSON.stringify(swap).slice(0, 160));
  console.log("Viper402 -> " + swapLine);
  summary.push({ chain, action: "viper402_base_build_safe_swap", result: swapLine });

  console.log("\n=== Agent runs the Base pre-sign firewall before signing ===");
  const simArgs: Json =
    swapTx && typeof swapTx.to === "string" && typeof swapTx.data === "string"
      ? { from: BASE_WALLET, to: swapTx.to, data: swapTx.data, ...(swapTx.value != null ? { value: String(swapTx.value) } : {}) }
      : {
          // Fallback: USDC approve(spender = BRETT contract is NOT used); approve a well-known router instead.
          from: BASE_WALLET,
          to: BASE_TOKENS.usdc,
          data: approveCalldata("0x6131B5fae19EA4f9D964eAc0408E4408b66337b5", 1_000_000n),
        };
  if (!(swapTx && typeof swapTx.data === "string")) console.log("(no swap tx available; simulating a USDC approve transaction instead)");
  const sim = await call(actions, "viper402_base_simulate_tx", simArgs);
  const sv = verdictOf(sim);
  const simLine = sim.error ? "check failed: " + sim.error : "verdict " + sv + flags(sim) + (sv === "BLOCK" ? " -> DO NOT SIGN" : " -> ok to review and sign");
  console.log("Viper402 -> " + simLine);
  summary.push({ chain, action: "viper402_base_simulate_tx", result: simLine });
}

// ---- Small encoders for fallback demo transactions (no extra dependencies) ----

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58Decode(s: string): number[] {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("bad base58: " + s);
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const c of s) {
    if (c !== "1") break;
    bytes.unshift(0);
  }
  return bytes;
}

/** Unsigned legacy Solana transaction with a single Memo instruction, base64. */
function memoTransactionBase64(signer: string, memo: string): string {
  const memoProgram = base58Decode("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  const data = Array.from(new TextEncoder().encode(memo));
  const msg = [
    1, 0, 1, // header: 1 required signature, 0 readonly signed, 1 readonly unsigned (memo program)
    2, // 2 account keys
    ...base58Decode(signer),
    ...memoProgram,
    ...new Array(32).fill(0), // recent blockhash (placeholder; simulation does not need a live one)
    1, // 1 instruction
    1, // program id index (memo program)
    1, 0, // 1 account: index 0 (signer)
    data.length, ...data,
  ];
  const wire = [1, ...new Array(64).fill(0), ...msg];
  return Buffer.from(wire).toString("base64");
}

/** ERC-20 approve(spender, amount) calldata. */
function approveCalldata(spender: string, amount: bigint): string {
  return "0x095ea7b3" + spender.slice(2).toLowerCase().padStart(64, "0") + amount.toString(16).padStart(64, "0");
}

function describeError(err: unknown): string {
  const issues = (err as { issues?: { message?: string }[] })?.issues;
  if (Array.isArray(issues) && issues.length) return issues.map((i) => i.message).join("; ");
  return err instanceof Error ? err.message : String(err);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

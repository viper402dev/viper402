---
name: viper402
description: Pre-trade safety gate for Solana swaps. Use before an AI agent buys, sells or swaps any Solana SPL / Token-2022 token (Jupiter, Raydium, Orca, pump.fun, memecoins) to get a SAFE / CAUTION / BLOCK verdict, risk score and flags (mint/freeze authority, honeypot, liquidity, holder concentration, launch bundles), to check top-holder / whale / LP concentration with DEX pools excluded, or to build a swap transaction that is refused when the token is BLOCK. Pay per call in USDC over x402 on Solana; no account or API key.
---

# Viper402: check a Solana token before you swap it

Viper402 (https://api.viper402.dev) is a pay-per-call pre-trade safety API for autonomous Solana trading agents.
Every call returns a verdict for a token mint:

- `SAFE`: no blocking risk found; proceed with your normal limits.
- `CAUTION`: tradable but risky (for example active mint authority, thin liquidity, concentrated holders). Reduce size, use the returned slippage, or ask the user.
- `BLOCK`: do not trade (for example freeze authority, honeypot / no sell route, Token-2022 transfer hooks, rug-pattern holders).

## When to use

- Before signing **any** Solana swap, buy or sell for a token mint you have not just checked.
- When a user or another agent hands you a mint address ("is this safe?", "ape into X", "buy 1 SOL of ...").
- When screening many candidate tokens (new launches, trending lists, a wallet's holdings): batch up to 10 mints per call.
- Before sizing into a token, or when asked "who holds this?" / "any whales?": use `/v1/holder-risk` (MCP `holder_risk`) for top-holder, whale and LP concentration with DEX pools and protocol vaults excluded.

## Decision rule (required)

1. **Never sign or send a swap whose token verdict is `BLOCK`.** Report the `flags` to the user instead.
2. Prefer `/v1/build-safe-swap` (MCP `build_safe_swap`) to build the transaction: it runs the preflight first and **fails closed with HTTP 422 (`TOKEN_BLOCKED`)** on BLOCK, so no transaction is ever returned for a blocked token.
3. On `CAUTION`, use `execution.recommendedSlippageBps` and `recommendedPriorityFeeMicroLamports` from the response and keep position size small, or confirm with the user.
4. If Viper402 errors or times out, treat the token as unverified: do not trade automatically.
5. Results are cached ~15 s; re-check right before executing if more time has passed.

## Option A: MCP server (Claude Code, Cursor, Claude Desktop, OpenClaw, any MCP client)

```bash
claude mcp add viper402 -- npx -y viper402-mcp
```

Generic MCP config:

```json
{ "mcpServers": { "viper402": { "command": "npx", "args": ["-y", "viper402-mcp"] } } }
```

Tools:

| Tool | Price | Input |
|---|---|---|
| `preflight_token` | $0.01 | `mint`, optional `amountSol`, `side` (`buy`/`sell`) |
| `batch_preflight_tokens` | $0.04 | `mints` (1-10), optional `amountSol`, `side` |
| `holder_risk` | $0.025 | `mint` |
| `build_safe_swap` | $0.015 | `userPublicKey`, `inputMint`, `outputMint`, `amountLamports` |

Without `SOLANA_PRIVATE_KEY` the server uses the free tier (15 calls/day per IP). To pay in USDC automatically, set env
`SOLANA_PRIVATE_KEY` (a dedicated low-balance hot wallet holding a little USDC) and optionally `VIPER402_MAX_PRICE_USDC` (default 0.05).
`build_safe_swap` returns an **unsigned**, simulated transaction; your agent signs and sends it.

## Option B: TypeScript SDK

```bash
npm i viper402-sdk
```

```ts
import { Viper402Client } from "viper402-sdk";

const viper = new Viper402Client(); // free tier; pass { fetch: wrapFetchWithPayment(fetch, x402Client) } from @x402/fetch to pay in USDC
const r = await viper.preflight({ mint, amountSol: 1, side: "buy" });
if (r.verdict === "BLOCK") throw new Error("Blocked: " + r.flags.join(", "));

// Or let the API gate the build (throws on BLOCK / HTTP 422):
const swap = await viper.buildSafeSwap({ userPublicKey, inputMint: "So11111111111111111111111111111111111111112", outputMint: mint, amountLamports: 100_000_000n, maxRiskScore: 60 });
```

Framework adapters:

- `viper402-sdk/tools`: `createViper402Tools(client)` returns `viper402_preflight`, `viper402_batch_preflight`, `viper402_holder_risk`, `viper402_build_safe_swap` tools for Solana Agent Kit, Vercel AI SDK and LangChain.
- `viper402-sdk/eliza`: `createViper402ElizaPlugin(client)` returns an ElizaOS plugin with the `VIPER402_PREFLIGHT` action.

## Option C: plain HTTP

Base URL `https://api.viper402.dev`. All `/v1/*` calls are `POST` with `content-type: application/json`.

| Endpoint | Price (USDC) | Body |
|---|---|---|
| `/v1/preflight` | $0.01 | `{"mint":"<MINT>","amountSol":1,"side":"buy"}` |
| `/v1/batch-preflight` | $0.04 | `{"mints":["<MINT1>","<MINT2>"],"amountSol":1,"side":"buy"}` (1-10 mints) |
| `/v1/holder-risk` | $0.025 | `{"mint":"<MINT>"}` |
| `/v1/build-safe-swap` | $0.015 | `{"userPublicKey":"<WALLET>","inputMint":"So11111111111111111111111111111111111111112","outputMint":"<MINT>","amountLamports":"100000000"}` |

Free, no payment: `GET /health`, `GET /.well-known/x402` (discovery catalog with schemas and prices), `GET /openapi.json`.

Testing (free tier, 15 calls/day per IP): add header `X-Viper402-Free-Tier: 1`.

```bash
curl -s -X POST https://api.viper402.dev/v1/preflight \
  -H 'content-type: application/json' -H 'X-Viper402-Free-Tier: 1' \
  -d '{"mint":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","amountSol":1,"side":"buy"}'
```

Paid calls: without the free-tier header the API answers **HTTP 402** with an x402 V2 `PAYMENT-REQUIRED` header
(scheme `exact`, USDC on Solana mainnet `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`). Retry with a `PAYMENT-SIGNATURE` header,
for example via `wrapFetchWithPayment` from `@x402/fetch` with an `ExactSvmScheme` signer from `@x402/svm`.
Failed calls (4xx/5xx, including a 422 BLOCK) are not settled, so you are not charged for them.

Key response fields: `verdict`, `riskScore` (0-100, higher is riskier), `flags`, `token2022Extensions`,
`holderMetrics.top10ConcentrationPct`, `execution.priceImpactPct`, `execution.recommendedSlippageBps`,
`execution.recommendedPriorityFeeMicroLamports`. Batch responses add `safeCount`, `cautionCount`, `blockCount`, `errorCount` and per-mint `results` (an item with `verdict: "ERROR"` means unverified: do not trade it).
Holder-risk responses return `concentration` (`top1Pct`…`top20Pct` raw, `top1EoaPct`/`top5EoaPct`/`top10EoaPct` excluding pools and vaults, `hhiEoa`), `whales` (`eoaOver2Pct`/`eoaOver5Pct`/`eoaOver10Pct`), `lp` (`detectedInTop20`, `totalLpPct`, `accounts`), `topHolders` (top 10 with `owner`, `pct`, `isPoolOrProgram`, `label`) and its own `verdict` / `riskScore` / `flags` (e.g. `SINGLE_EOA_OVER_25PCT`, `HIGH_TOP10_EOA_CONCENTRATION`, `NO_RECOGNIZED_LP_IN_TOP20`). Treat a holder-risk `BLOCK` (e.g. `SINGLE_EOA_OVER_50PCT`) like a preflight BLOCK.

## Safety notes

- Viper402 never needs or receives a private key. `build_safe_swap` returns an unsigned transaction.
- Only give the MCP server a dedicated hot wallet with a small USDC balance for x402 payments.
- A `SAFE` verdict lowers risk; it is not a guarantee. Keep the user's position limits.

Source and docs: https://github.com/viper402dev/viper402 · Site: https://viper402.dev

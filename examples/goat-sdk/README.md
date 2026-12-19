# Viper402 + GOAT SDK (Solana + Base, 10 tools)

[Viper402](https://viper402.dev) gives trading agents pre-trade safety checks on Solana and Base,
paid per call in USDC via x402. It exposes 10 tools with 1:1 parity across both chains:

| Check | Solana | Base |
| --- | --- | --- |
| Single-token preflight (SAFE / CAUTION / BLOCK) | `viper402_preflight` (`POST /v1/preflight`) | `viper402_base_preflight_token` (`POST /v1/base/preflight`) |
| Batch preflight (up to 10 tokens) | `viper402_batch_preflight` (`POST /v1/batch-preflight`) | `viper402_base_batch_preflight_tokens` (`POST /v1/base/batch-preflight`) |
| Holder / whale / LP concentration | `viper402_holder_risk` (`POST /v1/holder-risk`) | `viper402_base_holder_risk` (`POST /v1/base/holder-risk`) |
| Fail-closed pre-sign transaction firewall | `viper402_simulate_tx` (`POST /v1/simulate-tx`) | `viper402_base_simulate_tx` (`POST /v1/base/simulate-tx`) |
| Safety-gated swap builder (unsigned tx) | `viper402_build_safe_swap` (`POST /v1/build-safe-swap`, Jupiter) | `viper402_base_build_safe_swap` (`POST /v1/base/build-safe-swap`, KyberSwap) |

[GOAT SDK](https://ohmygoat.dev) loads tools from plugins. `src/viper402Plugin.ts` is a GOAT plugin
(`Viper402Plugin extends PluginBase`) whose `Viper402Service` exposes all 10 Viper402 tools as
`@Tool` methods, in the same style as GOAT's own plugins (`@goat-sdk/plugin-coingecko`,
`@goat-sdk/plugin-dexscreener`).

```typescript
import { getTools } from "@goat-sdk/core";
import { viper402 } from "./viper402Plugin.js";

const tools = await getTools({
  wallet, // any GOAT wallet client (viem, Solana, ...)
  plugins: [viper402()], // all 10 Viper402 tools, free tier
});
```

With a framework adapter, the same plugin becomes Vercel AI SDK or LangChain tools:

```typescript
import { getOnChainTools } from "@goat-sdk/adapter-vercel-ai"; // or "@goat-sdk/adapter-langchain"

const tools = await getOnChainTools({ wallet, plugins: [viper402()] });
```

Each tool reuses the name, description and JSON Schema parameters from `viper402-sdk/tools`
(converted to zod and wrapped with GOAT's `createToolParameters`), and calls the API through
`viper402-sdk` at `https://api.viper402.dev` with the free-tier header `X-Viper402-Free-Tier: 1`.
Every tool fails closed: if the arguments are invalid or the call errors, it returns
`verdict: "ERROR"` and `decision: "REFUSE"`.

## What `npm start` does

`src/index.ts` runs an agent walkthrough of all 10 tools:

1. Loads the plugin with GOAT's `getTools({ wallet, plugins })` once with a read-only Base wallet
   and once with a read-only Solana wallet, and checks that all 10 tools are registered on both.
2. On Solana: preflight, batch preflight and holder risk for a token, then builds a safety-gated
   Jupiter swap (0.1 SOL to USDC) and runs the returned unsigned transaction through the
   pre-sign firewall. A malformed mint shows the fail-closed rejection.
3. On Base: preflight for BRETT and VIRTUAL, batch preflight and holder risk, then builds a
   safety-gated KyberSwap swap (0.01 ETH to USDC) and runs it through the Base pre-sign firewall.
4. Applies this policy to each buy candidate:

   | Verdict | Agent behavior |
   | --- | --- |
   | `SAFE` | proceeds (the swap is simulated only) |
   | `CAUTION` | holds until confirmed; `--allow-caution` stands in for that confirmation |
   | `BLOCK` | refuses to buy |
   | `ERROR` (check failed or bad input) | refuses to buy (fail closed) |

If a swap builder cannot return a transaction (for example an upstream rate limit), the firewall
step falls back to a harmless unsigned demo transaction: a Memo transaction on Solana, or a USDC
`approve` on Base.

It needs no wallet private key, no LLM API key, and spends no USDC. One full run uses
11 free-tier calls (the free tier allows 15 calls per day per IP).

No LLM is used. The loop in `src/index.ts` plays the agent's tool-calling role and calls the
GOAT tools the same way a framework adapter (Vercel AI SDK, LangChain, ...) would.

## Requirements

- Node.js 20 or newer
- Internet access to `https://api.viper402.dev`

## Install and run

```bash
cd examples/goat-sdk
npm install
npm run typecheck
npm start          # compiles with tsc, then walks an agent through all 10 tools on the free tier
```

Options for `npm start`:

```bash
# Treat CAUTION as confirmed and let those trades proceed (BLOCK is still refused)
npm start -- --allow-caution
```

`npm start` compiles with `tsc` before running because GOAT's `@Tool` decorator reads the
parameter types from TypeScript's `emitDecoratorMetadata` output, which `tsx` / esbuild do not emit.

## Example output

Live run (verdicts, liquidity and upstream RPC availability change over time). Full log:
[sample-output.txt](sample-output.txt).

```text
> viper402-goat-sdk-example@0.1.0 start
> tsc -p tsconfig.build.json && node dist/index.js

########## Base ##########

=== Agent wants to buy BRETT (0x532f27101965dd16442E59d40670FaF5eBB142E4) on Base ===
Agent -> calls viper402_base_preflight_token({"address":"0x532f27101965dd16442E59d40670FaF5eBB142E4","amountUsd":100})
Viper402 -> BRETT: verdict SAFE, risk score 0 flags [], honeypot false, sell tax 0%
Agent -> WOULD SWAP: SAFE passed the safety gate (simulated only, nothing signed)

=== Agent wants to buy VIRTUAL (0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b) on Base ===
Agent -> calls viper402_base_preflight_token({"address":"0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b","amountUsd":100})
Viper402 -> VIRTUAL: verdict BLOCK, risk score 100 flags [OWNER_CAN_CHANGE_BALANCE, MINTABLE, HIDDEN_OWNER], honeypot false, sell tax 0%
Agent -> REFUSED: agent will not buy (BLOCK)

=== Agent screens a Base watchlist ===
```

In this run the Solana demo token returned `CAUTION` (some upstream audit and holder scans were unavailable on the
free public RPC, so the agent holds), BRETT on Base returned `SAFE`, and VIRTUAL on Base returned `BLOCK`
(`OWNER_CAN_CHANGE_BALANCE`, `MINTABLE`, `HIDDEN_OWNER`), which the agent refuses. The Solana `build_safe_swap`
returned an unsigned Jupiter transaction, and the Base `build_safe_swap` returned an unsigned KyberSwap transaction
that the Base pre-sign firewall then rated `SAFE`.

When an upstream public RPC rate-limits Viper402 (HTTP 502 / 429, as Solana `holder_risk` and `simulate_tx` did in
this run), the tool returns `verdict: "ERROR"` and `decision: "REFUSE"`, so the agent does not proceed on a check
that could not run.

## Why no wallet private key is needed

GOAT's `getTools()` always needs a wallet client. The Viper402 checks are read-only HTTP calls that never sign or
send anything, so `src/readOnlyWallet.ts` provides a `ReadOnlyWalletClient` for Base and for Solana. It holds no
private key and throws if anything asks it to sign. To let the agent execute the trades this check approves,
replace it with a real GOAT wallet client.

## Free tier vs paid x402

The SDK client is created with `{ freeTier: true }`, which sends `X-Viper402-Free-Tier: 1`.
The free tier allows 15 calls per day per IP. For production, pass a `Viper402Client` built with a payment-wrapped
fetch (for example `wrapFetchWithPayment` from `@x402/fetch`) to `viper402(client)`, which pays per call in USDC.
This example never does that.

## Notes and limitations

- The swaps are built but never signed or sent. The example does not execute transactions.
- `@goat-sdk/adapter-vercel-ai` and `@goat-sdk/adapter-langchain` currently depend on `@goat-sdk/core` 0.4.9, while
  this example uses `@goat-sdk/core` 0.5.0. The plugin was checked against both adapters in a scratch install and
  all 10 tools loaded through each of them.

## Files

- `src/index.ts`: loads the plugin through GOAT's `getTools()` and runs the agent's pre-trade loop and policy
- `src/viper402Plugin.ts`: the Viper402 GOAT plugin (`viper402()`), with all 10 tools as `@Tool` methods
- `src/readOnlyWallet.ts`: keyless GOAT wallet clients for Base and Solana
- `sample-output.txt`: output of a live run

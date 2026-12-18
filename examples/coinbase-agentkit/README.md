# Viper402 + Coinbase AgentKit (Solana + Base, 10 tools)

[Viper402](https://viper402.dev) gives trading agents pre-trade safety checks on Solana and Base,
paid per call in USDC via x402. It exposes 10 tools with 1:1 parity across both chains:

| Check | Solana | Base |
| --- | --- | --- |
| Single-token preflight (SAFE / CAUTION / BLOCK) | `viper402_preflight` (`POST /v1/preflight`) | `viper402_base_preflight_token` (`POST /v1/base/preflight`) |
| Batch preflight (up to 10 tokens) | `viper402_batch_preflight` (`POST /v1/batch-preflight`) | `viper402_base_batch_preflight_tokens` (`POST /v1/base/batch-preflight`) |
| Holder / whale / LP concentration | `viper402_holder_risk` (`POST /v1/holder-risk`) | `viper402_base_holder_risk` (`POST /v1/base/holder-risk`) |
| Fail-closed pre-sign transaction firewall | `viper402_simulate_tx` (`POST /v1/simulate-tx`) | `viper402_base_simulate_tx` (`POST /v1/base/simulate-tx`) |
| Safety-gated swap builder (unsigned tx) | `viper402_build_safe_swap` (`POST /v1/build-safe-swap`, Jupiter) | `viper402_base_build_safe_swap` (`POST /v1/base/build-safe-swap`, KyberSwap) |

There are two ways to use Viper402 from [Coinbase AgentKit](https://www.coinbase.com/developer-platform/products/agentkit).
Both cover all 10 routes.

## Route A: AgentKit's built-in `x402ActionProvider` (paid, zero custom glue)

AgentKit ships a generic x402 provider. Allowlist the Viper402 origin and the agent can discover
and pay any of the 10 routes itself:

```typescript
import { AgentKit, x402ActionProvider } from "@coinbase/agentkit";

const agentKit = await AgentKit.from({
  walletProvider, // a wallet that can pay USDC on Base or Solana
  actionProviders: [
    x402ActionProvider({
      registeredServices: ["https://api.viper402.dev"],
      maxPaymentUsdc: 0.05, // optional cap per request
    }),
  ],
});
```

All 10 Viper402 routes are listed in the Coinbase CDP x402 Bazaar, and each one accepts USDC on
Solana and on Base. The agent then:

1. Calls `make_http_request` with the route URL, `method: "POST"` and the JSON body.
2. Gets HTTP 402 back with the payment options and the route's Bazaar input/output schema.
3. Pays with `retry_http_request_with_x402` (or uses `make_http_request_with_x402` in one step)
   and receives the Viper402 result.

No Viper402 SDK or custom action provider is needed for this route.

`npm run x402:check` (`src/x402BazaarDiscovery.ts`) demonstrates this route **without paying**:
it registers the built-in provider, runs `discover_x402_services`, checks the CDP x402 Bazaar
directly for all 10 routes, and sends an unpaid `make_http_request` to each route to show its
402 payment options. It never calls the payment actions, and the read-only wallet holds no key.

Version notes:

- `registeredServices` is available in AgentKit 0.11 and later. The current npm release,
  `@coinbase/agentkit` 0.10.4, has the same x402 actions (`make_http_request`,
  `retry_http_request_with_x402`, `make_http_request_with_x402`, `discover_x402_services`) but
  `x402ActionProvider()` takes no config. The check script passes `registeredServices` only when
  the installed version accepts it.
- As of Dec 18, 2026, AgentKit's `discover_x402_services` does not return Viper402's routes:
  AgentKit reads v2 Bazaar descriptions from `metadata.description`, while the Bazaar serves them
  as a top-level `description`, so these entries are filtered out as "no description". The routes
  are listed in the Bazaar (the script confirms 10/10 directly), and calling them by URL through
  `make_http_request` works. Give the agent the route table above in its instructions.

## Route B: custom action provider on the free tier (runnable, no payment)

`src/viper402Provider.ts` registers all 10 Viper402 tools as AgentKit actions through
`customActionProvider`. Each action reuses the name, description and JSON Schema parameters from
`viper402-sdk/tools` (converted to zod), and calls the API through `viper402-sdk` with the free-tier
header `X-Viper402-Free-Tier: 1`. Every action fails closed: if a call errors it returns
`verdict: "ERROR"` and `decision: "REFUSE"`.

`npm start` (`src/index.ts`) runs an agent walkthrough of all 10 actions:

1. Builds an `AgentKit` instance with a read-only wallet provider (see below) and registers the
   10 Viper402 actions.
2. On Solana: preflight, batch preflight and holder risk for a token, then builds a safety-gated
   Jupiter swap (0.1 SOL to USDC) and runs the returned unsigned transaction through the
   pre-sign firewall.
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

It needs no wallet private key, no CDP keys, no LLM API key, and spends no USDC. One full run uses
11 free-tier calls (the free tier allows 15 calls per day per IP).

No LLM is used. The loop in `src/index.ts` plays the agent's tool-calling role and invokes the
AgentKit actions the same way a framework adapter (LangChain, Vercel AI SDK, ...) would.

```typescript
import { AgentKit } from "@coinbase/agentkit";
import { viper402ActionProvider } from "./viper402Provider.js";

const agentKit = await AgentKit.from({
  walletProvider,
  actionProviders: [viper402ActionProvider()], // all 10 actions, free tier
});
```

## Requirements

- Node.js 20 or newer
- Internet access to `https://api.viper402.dev` (and `api.cdp.coinbase.com` for `x402:check`)

## Install and run

```bash
cd examples/coinbase-agentkit
npm install
npm run typecheck
npm start          # Route B: all 10 actions on the free tier
npm run x402:check # Route A: built-in x402 provider, Bazaar listing and unpaid 402 probes
```

Options for `npm start`:

```bash
# Treat CAUTION as confirmed and let those trades proceed (BLOCK is still refused)
npm start -- --allow-caution
```

## Example output

Live runs (verdicts and liquidity change over time). Full logs: [sample-output.txt](sample-output.txt)
and [sample-output-x402.txt](sample-output-x402.txt).

`npm start`:

```text
> viper402-coinbase-agentkit-example@0.1.0 start
> tsx src/index.ts

AgentKit ready on {"protocolFamily":"evm","networkId":"base-mainnet","chainId":"8453"} with wallet: read-only-base-demo
Registered Viper402 actions (10):
  CustomActionProvider_viper402_preflight                   POST /v1/preflight
  CustomActionProvider_viper402_batch_preflight             POST /v1/batch-preflight
  CustomActionProvider_viper402_holder_risk                 POST /v1/holder-risk
  CustomActionProvider_viper402_simulate_tx                 POST /v1/simulate-tx
  CustomActionProvider_viper402_build_safe_swap             POST /v1/build-safe-swap
  CustomActionProvider_viper402_base_preflight_token        POST /v1/base/preflight
  CustomActionProvider_viper402_base_batch_preflight_tokens POST /v1/base/batch-preflight
  CustomActionProvider_viper402_base_holder_risk            POST /v1/base/holder-risk
  CustomActionProvider_viper402_base_simulate_tx            POST /v1/base/simulate-tx
  CustomActionProvider_viper402_base_build_safe_swap        POST /v1/base/build-safe-swap

########## Solana ##########

=== Agent wants to buy AR7pbWyfRg22TDKrmzLkuDUxLk5HMSfJEZdc2vXGUP3Q on Solana ===
Agent -> calls CustomActionProvider_viper402_preflight({"mint":"AR7pbWyfRg22TDKrmzLkuDUxLk5HMSfJEZdc2vXGUP3Q","amountSol":1})
Viper402 -> verdict SAFE, risk score 12 flags [MINT_REVOKED, FREEZE_REVOKED, TOKEN_2022, METADATA_IMMUTABLE, LP_VAULTS_EXCLUDED, TOP10_CONCENTRATION_ELEVATED]
Agent -> WOULD SWAP: SAFE passed the safety gate (simulated only, nothing signed)

=== Agent screens a Solana watchlist ===
Agent -> calls CustomActionProvider_viper402_batch_preflight({"mints":["AR7pbWyfRg22TDKrmzLkuDUxLk5HMSfJEZdc2vXGUP3Q","EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"]})
Viper402 -> AR7pbW...=SAFE, EPjFWd...=CAUTION (safe 1, caution 1, block 0)

=== Agent checks holder concentration before sizing in ===
Agent -> calls CustomActionProvider_viper402_holder_risk({"mint":"AR7pbWyfRg22TDKrmzLkuDUxLk5HMSfJEZdc2vXGUP3Q"})
Viper402 -> verdict SAFE, risk score 25 flags [LARGE_UNRECOGNIZED_PDA_HOLDER, HIGH_UNRECOGNIZED_PDA_CONCENTRATION, LP_DETECTED]

=== Agent asks Viper402 to build a safety-gated Jupiter swap (0.1 SOL -> USDC) ===
Agent -> calls CustomActionProvider_viper402_build_safe_swap({"userPublicKey":"9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM","inputMint":"So11111111111111111111111111111111111111112","outputMint":"EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v","amountLamports":"100000000"})
Viper402 -> unsigned swap tx returned (812 base64 chars), verdict SAFE

=== Agent runs the pre-sign firewall before signing ===
Agent -> calls CustomActionProvider_viper402_simulate_tx({"transaction":"AQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAACAAQAFC36MCIdgv94d3c8ywX8gm4JC7lKq8TH6zYjQ6ixtCwbyY36LSFsjakENz6Tc39dEktXt3wJ+HmWmB4f6K0poygptD9983z0ozNLWagqvfEP55ouMUsP3dS7v/p8IKGhFb7W5EOzUE6QSJHLBjy7gRa3d0aXdgzq4KYQ+qI+pODey0+qM9aysqM0FIHUSF1xDzvVKXdme3iCha1UlNzjzl9z4+FJH0P4si9RfkdZ+cXjaVvMcZnpIOjHlR21YTE8R7gAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAwZGb+UhFzL/7K26csOb57yM5bvF9xJrLEObOkAAAAAEedVb8jHAbu50xW7OaBUH/bGy3qP0jlECsc2iVrwTjwbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCptD/6J/XX9kp0wJsfKVh53ksJqzbfyd1RSzIap7OM5ehUJly4ZnQ6zMM/KRo2bFTGlODMYGtdFvVH4+C8xLw57QYHAAUCEP8AAAcACQNNdAAAAAAAAAYCAAIMAgAAAADh9QUAAAAACQECAREIGAkAAgQIEggKCBEAEA0CBAsODAkBDwUDCCPlF8uXeuOtKgEAAAAaZAABAOH1BQAAAACx2VcAAAAAADIAAAkDAgAAAQkBeOhLn1e32PYaSB1BwFkKC5Kwc7Xc9pu1+CL3HQledwkFTlVMUFEDTUtU","signer":"9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM"})
Viper402 -> verdict SAFE flags [] -> ok to review and sign

########## Base ##########

=== Agent wants to buy BRETT (0x532f27101965dd16442E59d40670FaF5eBB142E4) on Base ===
Agent -> calls CustomActionProvider_viper402_base_preflight_token({"address":"0x532f27101965dd16442E59d40670FaF5eBB142E4","amountUsd":100})
Viper402 -> BRETT: verdict SAFE, risk score 0 flags [], honeypot false, sell tax 0%
Agent -> WOULD SWAP: SAFE passed the safety gate (simulated only, nothing signed)

=== Agent wants to buy VIRTUAL (0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b) on Base ===
Agent -> calls CustomActionProvider_viper402_base_preflight_token({"address":"0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b","amountUsd":100})
Viper402 -> VIRTUAL: verdict CAUTION, risk score 37 flags [STANDARD_BRIDGE_MINT_BURN, MINTABLE, HIDDEN_OWNER], honeypot false, sell tax 0%
Agent -> HELD: CAUTION needs confirmation (re-run with --allow-caution)

=== Agent screens a Base watchlist ===
Agent -> calls CustomActionProvider_viper402_base_batch_preflight_tokens({"addresses":["0x532f27101965dd16442E59d40670FaF5eBB142E4","0x940181a94A35A4569E4529A3CDfB74e38FD98631","0x0b3e328455c4059EEb9e3f84b5543F74E24e7E1b"]})
Viper402 -> BRETT=SAFE, AERO=CAUTION, VIRTUAL=CAUTION (safe 1, caution 2, block 0)

=== Agent checks Base holder concentration before sizing in ===
Agent -> calls CustomActionProvider_viper402_base_holder_risk({"address":"0x532f27101965dd16442E59d40670FaF5eBB142E4"})
Viper402 -> BRETT: verdict CAUTION, risk score 58 flags [TOP1_EOA_CONCENTRATED, EOA_TOP10_ELEVATED, UNLOCKED_LP_RUG_RISK]

=== Agent asks Viper402 to build a safety-gated KyberSwap swap (0.01 ETH -> USDC) ===
Agent -> calls CustomActionProvider_viper402_base_build_safe_swap({"sender":"0x000000000000000000000000000000000000dEaD","tokenIn":"0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE","tokenOut":"0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913","amount":"10000000000000000"})
Viper402 -> unsigned swap tx returned (to 0x6a000f20005980200259b80c5102003040001068), verdict SAFE

=== Agent runs the Base pre-sign firewall before signing ===
Agent -> calls CustomActionProvider_viper402_base_simulate_tx({"from":"0x000000000000000000000000000000000000dEaD","to":"0x6a000f20005980200259b80c5102003040001068","data":"0xe3ead59e000000000000000000000000006d0e0d006109f0020f3050000a713780b7b000000000000000000000000000eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee000000000000000000000000833589fcd6edb6e08f4c7c32d4f71b54bda02913000000000000000000000000000000000000000000000000002386f26fc100000000000000000000000000000000000000000000000000000000000000e3b3840000000000000000000000000000000000000000000000000000000000e4d8716373284d42994519a387c675b5be8530000000000000000000000000044d3d980000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000000000000000000000001600000000000000000000000000000000000000000000000000000000000000180000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000001e0000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000001e042000000000000000000000000000000000000060000002000040000ff00000900000000000000000000000000000000000000000000000000000000d0e30db01b81d678ffb9c0263b24a97847620c99d213eb1400000140008400000000000300000000000000000000000000000000000000000000000000000000c04b8d59000000000000000000000000000000000000000000000000000000000000002000000000000000000000000000000000000000000000000000000000000000a00000000000000000000000006a000f20005980200259b80c5102003040001068000000000000000000000000000000000000000000000000000000006b2ecd6c000000000000000000000000000000000000000000000000002386f26fc100000000000000000000000000000000000000000000000000000000000000000001000000000000000000000000000000000000000000000000000000000000002b4200000000000000000000000000000000000006000064833589fcd6edb6e08f4c7c32d4f71b54bda0291300000000000000000000000000000000000000000062635f686d363471346a6d0b0080218021802180218021802180218021","value":"0x2386f26fc10000"})
Viper402 -> verdict SAFE flags [] -> ok to review and sign

=== Summary ===
Solana  viper402_preflight                       SAFE -> WOULD SWAP: SAFE passed the safety gate (simulated only, nothing signed)
Solana  viper402_batch_preflight                 AR7pbW...=SAFE, EPjFWd...=CAUTION (safe 1, caution 1, block 0)
Solana  viper402_holder_risk                     SAFE, risk score 25
Solana  viper402_build_safe_swap                 unsigned swap tx returned (812 base64 chars), verdict SAFE
Solana  viper402_simulate_tx                     verdict SAFE flags [] -> ok to review and sign
Base    viper402_base_preflight_token            BRETT: SAFE -> WOULD SWAP: SAFE passed the safety gate (simulated only, nothing signed)
Base    viper402_base_preflight_token            VIRTUAL: CAUTION -> HELD: CAUTION needs confirmation (re-run with --allow-caution)
Base    viper402_base_batch_preflight_tokens     BRETT=SAFE, AERO=CAUTION, VIRTUAL=CAUTION (safe 1, caution 2, block 0)
Base    viper402_base_holder_risk                BRETT: CAUTION, risk score 58
Base    viper402_base_build_safe_swap            unsigned swap tx returned (to 0x6a000f20005980200259b80c5102003040001068), verdict SAFE
Base    viper402_base_simulate_tx                verdict SAFE flags [] -> ok to review and sign

Actions exercised: 10/10 (all 10, Solana + Base)
No transactions were signed or sent, and no USDC was spent (free tier, read-only wallet).
```

`npm run x402:check`:

```text
@coinbase/agentkit version: 0.10.4
x402ActionProvider created without config (this AgentKit version takes none; registeredServices arrived in 0.11)
Built-in x402 actions: X402ActionProvider_discover_x402_services, X402ActionProvider_make_http_request, X402ActionProvider_retry_http_request_with_x402, X402ActionProvider_make_http_request_with_x402

discover_x402_services({ keyword: "viper402" }) returned 0/10 Viper402 routes (Bazaar resources scanned: 53263)

CDP x402 Bazaar listing (direct check): 10/10 Viper402 routes
  listed   https://api.viper402.dev/v1/preflight
  listed   https://api.viper402.dev/v1/batch-preflight
  listed   https://api.viper402.dev/v1/holder-risk
  listed   https://api.viper402.dev/v1/simulate-tx
  listed   https://api.viper402.dev/v1/build-safe-swap
  listed   https://api.viper402.dev/v1/base/preflight
  listed   https://api.viper402.dev/v1/base/batch-preflight
  listed   https://api.viper402.dev/v1/base/holder-risk
  listed   https://api.viper402.dev/v1/base/simulate-tx
  listed   https://api.viper402.dev/v1/base/build-safe-swap

Unpaid make_http_request to each route (expect HTTP 402 with payment options):
  error_402_payment_required  /v1/preflight  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.010 USDC, eip155:8453 0.010 USDC]
  error_402_payment_required  /v1/batch-preflight  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.040 USDC, eip155:8453 0.040 USDC]
  error_402_payment_required  /v1/holder-risk  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.025 USDC, eip155:8453 0.025 USDC]
  error_402_payment_required  /v1/simulate-tx  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.020 USDC, eip155:8453 0.020 USDC]
  error_402_payment_required  /v1/build-safe-swap  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.015 USDC, eip155:8453 0.015 USDC]
  error_402_payment_required  /v1/base/preflight  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.010 USDC, eip155:8453 0.010 USDC]
  error_402_payment_required  /v1/base/batch-preflight  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.040 USDC, eip155:8453 0.040 USDC]
  error_402_payment_required  /v1/base/holder-risk  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.025 USDC, eip155:8453 0.025 USDC]
  error_402_payment_required  /v1/base/simulate-tx  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.020 USDC, eip155:8453 0.020 USDC]
  error_402_payment_required  /v1/base/build-safe-swap  [solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp 0.015 USDC, eip155:8453 0.015 USDC]

10/10 routes answered with the x402 payment challenge. No payment was made (read-only wallet).
```

AgentKit prefixes custom action names with the provider class, so actions show up as
`CustomActionProvider_viper402_...` and `X402ActionProvider_...`.

## Why no wallet private key is needed

`AgentKit.from()` always needs a wallet provider. If you pass none, it requires CDP API keys
(`cdpApiKeyId`, `cdpApiKeySecret`, `cdpWalletSecret`). The Viper402 checks in these scripts are
read-only HTTP calls that never sign, send or pay anything, so `src/readOnlyBaseWallet.ts` provides a
`ReadOnlyBaseWalletProvider`. It reports Base mainnet, holds no key, and throws if anything
asks it to transfer. To let the agent pay x402 calls (Route A) or execute the trades it approves,
replace it with a real provider such as `CdpEvmWalletProvider` or `ViemWalletProvider`.

## Free tier vs paid x402

In Route B the SDK client is created with `{ freeTier: true }`, which sends
`X-Viper402-Free-Tier: 1` (15 calls per day per IP). When the free tier is used up, calls return
HTTP 402 and the actions fail closed with `verdict: "ERROR"`. For production, pass a
payment-wrapped fetch (for example `wrapFetchWithPayment` from `@x402/fetch`) to `Viper402Client`
and hand that client to `viper402ActionProvider(client)`, or use Route A. These scripts never pay.

## Notes and limitations

- `@coinbase/agentkit` 0.10.4 sends a usage-analytics event to `cca-lite.coinbase.com` on every
  action call and does not catch failures. That endpoint currently returns HTTP 400, and the
  unhandled rejection crashes Node. `src/suppressAgentKitAnalytics.ts` answers only that
  analytics request locally and passes every other request through unchanged.
- A `bigint` native-bindings warning from AgentKit's dependencies is harmless; the pure JS fallback is used.
- Swap transactions are returned unsigned. The examples do not sign or send transactions.

## Files

- `src/index.ts`: Route B walkthrough of all 10 Viper402 actions on Solana and Base
- `src/viper402Provider.ts`: the Viper402 AgentKit action provider (all 10 tools) and JSON Schema to zod conversion
- `src/x402BazaarDiscovery.ts`: Route A check using AgentKit's built-in `x402ActionProvider`
- `src/readOnlyBaseWallet.ts`: keyless wallet provider
- `src/suppressAgentKitAnalytics.ts`: workaround for the AgentKit analytics crash
- `sample-output.txt`, `sample-output-x402.txt`: live run logs

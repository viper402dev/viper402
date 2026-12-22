# viper402-agentkit

Coinbase AgentKit `ActionProvider` for the **[Viper402](https://viper402.dev)** x402 Solana + Base pre-trade safety API.

Wraps all **10 Viper402 routes** (5 Solana + 5 Base, 1:1 parity) with automatic **x402 V2 dual-rail USDC payments** (Base EIP-3009 or Solana SPL), a zero-config free tier for testing, and **fail-closed** safety decisions (`BLOCK` and errors always return `decision: "REFUSE"`).

## Install

```bash
npm install viper402-agentkit @coinbase/agentkit zod
```

## Quickstart (Base & Solana)

```ts
import { AgentKit } from "@coinbase/agentkit";
import { viper402ActionProvider } from "viper402-agentkit";

// 1) Zero-config free tier (15 calls/day/IP) when no payment key is set:
const agentKitFree = await AgentKit.from({
  walletProvider,
  actionProviders: [viper402ActionProvider()],
});

// 2) Production x402 V2 USDC payments (Base and/or Solana):
const agentKit = await AgentKit.from({
  walletProvider,
  actionProviders: [
    viper402ActionProvider({
      evmPrivateKey: process.env.EVM_PRIVATE_KEY,       // Base USDC (offline EIP-3009)
      solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY, // Solana USDC (64-byte base58 or JSON array)
      preferredNetwork: "base",                         // "base" | "solana"
      maxPriceUsd: 0.10,                                // per-call spending cap (default $0.10)
    }),
  ],
});
```

If you omit `evmPrivateKey` / `solanaPrivateKey` in options, `viper402ActionProvider()` automatically reads them from environment variables.

## Environment Variables

| Variable | Description |
| --- | --- |
| `EVM_PRIVATE_KEY` | 32-byte hex private key for Base USDC (`eip155:8453`) x402 V2 payments (`BASE_PRIVATE_KEY` alias also supported). |
| `SOLANA_PRIVATE_KEY` | 64-byte Solana secret key (base58 or JSON byte array) for Solana USDC x402 V2 payments. |
| `VIPER402_NETWORK` | Optional preferred rail when both keys are set: `base` or `solana`. |
| `SOLANA_RPC_URL` | Optional custom Solana RPC URL for SVM payment signing. |

## All 10 Actions

| Action | Route | Price (USDC) | What it does |
| --- | --- | --- | --- |
| `viper402_solana_preflight` | `POST /v1/preflight` | `$0.01` | Single Solana SPL / Token-2022 pre-trade safety gate + slippage & priority fee |
| `viper402_solana_batch_preflight` | `POST /v1/batch-preflight` | `$0.04` | Screen 1–10 Solana tokens in one call (**60% cheaper per token**) |
| `viper402_solana_holder_risk` | `POST /v1/holder-risk` | `$0.025` | Top-holder/whale/LP concentration + **v1.6 `deployerRisk` & `clusterRisk`** |
| `viper402_solana_simulate_tx` | `POST /v1/simulate-tx` | `$0.02` | Fail-closed pre-sign Solana transaction firewall (drainer & takeover detection) |
| `viper402_solana_build_safe_swap` | `POST /v1/build-safe-swap` | `$0.025` | Preflight-gated unsigned Jupiter swap builder (refuses `BLOCK` tokens) |
| `viper402_base_preflight` | `POST /v1/base/preflight` | `$0.01` | Single Base (`eip155:8453`) ERC-20 honeypot, tax, proxy & liquidity safety gate |
| `viper402_base_batch_preflight` | `POST /v1/base/batch-preflight` | `$0.04` | Screen 1–10 Base ERC-20 tokens in one call (**60% cheaper per token**) |
| `viper402_base_holder_risk` | `POST /v1/base/holder-risk` | `$0.025` | Base whale/LP lock + **v1.6 `deployerRisk` & `clusterRisk`** (serial ruggers, sniper bundles) |
| `viper402_base_simulate_tx` | `POST /v1/base/simulate-tx` | `$0.02` | Fail-closed Base pre-sign transaction firewall (Permit2/ERC-20/router + `eth_simulateV1`) |
| `viper402_base_build_safe_swap` | `POST /v1/base/build-safe-swap` | `$0.025` | Preflight-gated unsigned Base swap builder (KyberSwap / ParaSwap + approval tx) |

## Fail-Closed Safety

Every action returns JSON containing `decision` (`"PROCEED"`, `"PROCEED_WITH_CAUTION"`, or `"REFUSE"`) and `blocked` (`boolean`):
- `SAFE` → `decision: "PROCEED"`
- `CAUTION` → `decision: "PROCEED_WITH_CAUTION"`
- `BLOCK` or any HTTP/network/payment/validation error → `decision: "REFUSE"`, `blocked: true`

## Links

- Website & Live Checker: [https://viper402.dev](https://viper402.dev)
- API Discovery Catalog: [https://api.viper402.dev/.well-known/x402](https://api.viper402.dev/.well-known/x402)
- OpenAPI Spec: [https://api.viper402.dev/openapi.json](https://api.viper402.dev/openapi.json)
- Source: [https://github.com/viper402dev/viper402](https://github.com/viper402dev/viper402)

# viper402-solana-agent-kit

SendAI **Solana Agent Kit v2** plugin for [**Viper402**](https://viper402.dev) — pay-per-call Solana pre-trade safety, holder/deployer risk, transaction firewall, and safe swap routing over **x402 V2** (Solana USDC & Base USDC).

Every action is **fail-closed**: `BLOCK` verdicts and API/network/payment errors always return `{ decision: "REFUSE", blocked: true }` so your agent never buys a rug or signs a drainer.

## Install

```bash
npm install viper402-solana-agent-kit solana-agent-kit zod
```

## Quickstart (10 lines)

```ts
import { Keypair } from "@solana/web3.js";
import { SolanaAgentKit, KeypairWallet } from "solana-agent-kit";
import Viper402Plugin from "viper402-solana-agent-kit";

const wallet = new KeypairWallet(Keypair.fromSecretKey(secretBytes), process.env.SOLANA_RPC_URL!);
const agent = new SolanaAgentKit(wallet, process.env.SOLANA_RPC_URL!, {}).use(Viper402Plugin);

const check = await agent.methods.viper402Preflight({
  mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263", // BONK
  amountSol: 1,
});
console.log(check.verdict, check.decision); // SAFE PROCEED
```

With no private key configured, `Viper402Plugin` automatically uses the rate-limited Viper402 free tier (`15 calls/day/IP`) so you can test immediately. Set `SOLANA_PRIVATE_KEY` (Solana USDC) or `EVM_PRIVATE_KEY` (Base USDC) to switch seamlessly to unlimited pay-per-call x402 V2 settlement.

## Included Solana Routes (5 Methods & 5 Actions)

| Method | Action Name | Route | Price (USDC) | What it checks |
| --- | --- | --- | --- | --- |
| `viper402Preflight` | `VIPER402_PREFLIGHT` | `POST /v1/preflight` | `$0.01` | Mint/freeze authority, Token-2022 traps, LP depth, Jupiter price impact |
| `viper402BatchPreflight` | `VIPER402_BATCH_PREFLIGHT` | `POST /v1/batch-preflight` | `$0.04` | Screen 1–10 mints in one settlement (60% cheaper per token) |
| `viper402HolderRisk` | `VIPER402_HOLDER_RISK` | `POST /v1/holder-risk` | `$0.025` | Top-20 whales, sniper bundles, v1.6 `deployerRisk` & `clusterRisk` |
| `viper402SimulateTx` | `VIPER402_SIMULATE_TX` | `POST /v1/simulate-tx` | `$0.02` | Pre-sign tx firewall: balance deltas, drainers, unexpected programs |
| `viper402BuildSafeSwap` | `VIPER402_BUILD_SAFE_SWAP` | `POST /v1/build-safe-swap` | `$0.025` | Preflight-gated unsigned Jupiter v0 swap (defaults to agent wallet) |

## Custom Configuration

```ts
import { createViper402Plugin } from "viper402-solana-agent-kit";

const viper402 = createViper402Plugin({
  solanaPrivateKey: process.env.SOLANA_PRIVATE_KEY, // base58 or JSON byte array
  evmPrivateKey: process.env.EVM_PRIVATE_KEY,       // optional Base USDC fallback rail
  preferredNetwork: "solana",                       // "solana" | "base"
  maxPriceUsd: 0.05,                                // per-call USDC spending cap
});

const agent = new SolanaAgentKit(wallet, rpcUrl, {}).use(viper402);
```

## Links

- Website & Live Checker: [viper402.dev](https://viper402.dev)
- Core SDK: [`viper402-sdk`](https://www.npmjs.com/package/viper402-sdk)
- MCP Server: [`viper402-mcp`](https://www.npmjs.com/package/viper402-mcp)
- Coinbase AgentKit Provider: [`viper402-agentkit`](https://www.npmjs.com/package/viper402-agentkit)
- 40-Line Safe Bot Starter: [viper402dev/viper402-safe-bot-starter](https://github.com/viper402dev/viper402-safe-bot-starter)
- Contact: `dev@viper402.dev`

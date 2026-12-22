# viper402-mcp


> **Tip — Save 60% on multi-token scans:** When checking 2+ tokens, use `batch_preflight_tokens` or `base_batch_preflight_tokens` (**$0.04 USDC** for up to 10 tokens in one x402 settlement = $0.004/token). Both `holder_risk` and `base_holder_risk` now return 1:1 `deployerRisk` and `clusterRisk` (insider networks, serial ruggers, sniper bundles).

MCP server for the [Viper402](https://viper402.dev) x402 Solana + Base pre-trade safety, holder-risk, pre-sign transaction firewall & safe-swap API. It exposes ten tools to AI agents over stdio, and the same ten tools are available with zero install from the hosted remote Streamable HTTP endpoint at `https://api.viper402.dev/mcp`: `preflight_token`, `batch_preflight_tokens`, `holder_risk`, `simulate_tx`, `build_safe_swap` (Solana) and `base_preflight_token`, `base_batch_preflight_tokens`, `base_holder_risk`, `base_simulate_tx`, `base_build_safe_swap` (Base ERC-20).

- Website: https://viper402.dev
- Source: https://github.com/viper402dev/viper402
- npm: https://www.npmjs.com/package/viper402-mcp

## Try it on Glama

[![viper402dev/viper402 MCP server](https://glama.ai/mcp/servers/viper402dev/viper402/badges/score.svg)](https://glama.ai/mcp/servers/viper402dev/viper402)
[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-viper402dev-viper402-bf8f42bd/badge.svg)](https://www.tensorblock.co/mcp/servers/github-viper402dev-viper402-bf8f42bd)
[![x402-list](https://x402-list.com/badge/viper402.svg)](https://x402-list.com/services/viper402)
[![mcptry](https://mcptry.com/badge/dev.viper402/viper402-mcp)](https://mcptry.com/servers/dev.viper402/viper402-mcp)

Viper402 is listed in the [Glama MCP directory](https://glama.ai/mcp/servers). There you can:

- browse the server's tools and check its quality score
- test the server online using [MCP Inspector](https://glama.ai/mcp/inspector)

## Hosted remote MCP (zero install, Streamable HTTP)

Prefer not to run anything locally? Connect directly to the hosted Streamable HTTP endpoint:

- **https://api.viper402.dev/mcp**
- **https://viper402.dev/mcp** (same server, proxied from the website)

It exposes the same ten tools listed below (5 Solana + 5 Base).

**Remote config** (Claude Code, Cursor, and other clients that support remote MCP servers)

```json
{
  "mcpServers": {
    "viper402": {
      "url": "https://api.viper402.dev/mcp"
    }
  }
}
```

**Claude Code**

```bash
claude mcp add --transport http viper402 https://api.viper402.dev/mcp
```

- `initialize`, `ping` and `tools/list` are free.
- `tools/call` automatically uses the 15 free calls/day per IP free tier. No API key or wallet is needed.
- When the daily free tier is used up, the hosted endpoint returns payment instructions. For more calls, pay per call with x402 V2 USDC on Solana or Base through the REST API, or run the local stdio server below with `EVM_PRIVATE_KEY` (Base USDC) or `SOLANA_PRIVATE_KEY` (Solana USDC) set so it can pay per call.
- Discovery: [`https://api.viper402.dev/.well-known/mcp.json`](https://api.viper402.dev/.well-known/mcp.json) (also at [`https://viper402.dev/.well-known/mcp.json`](https://viper402.dev/.well-known/mcp.json)).

The costs in the Tools table are the per-call x402 prices of the underlying API endpoints; on the hosted endpoint, tool calls draw from the free tier instead.

## Install / run (local stdio)

No install needed. Run it straight from npm:

```bash
npx -y viper402-mcp
```

Requires Node.js 22 or newer.

## Configure your MCP client

Works with Claude Code, Cursor, Codex, elizaOS, and any MCP-compatible host.

**Claude Code**

```bash
claude mcp add viper402 -e VIPER402_API_URL=https://api.viper402.dev -- npx -y viper402-mcp
```

**Claude Desktop / Cursor** (`mcp.json`)

```json
{
  "mcpServers": {
    "viper402": {
      "command": "npx",
      "args": ["-y", "viper402-mcp"],
      "env": {
        "VIPER402_API_URL": "https://api.viper402.dev",
        "SOLANA_PRIVATE_KEY": "<optional: Solana agent wallet secret key, base58 or JSON array>",
        "EVM_PRIVATE_KEY": "<optional: Base agent wallet private key, 0x hex>"
      }
    }
  }
}
```

**Codex** (`~/.codex/config.toml`)

```toml
[mcp_servers.viper402]
command = "npx"
args = ["-y", "viper402-mcp"]

[mcp_servers.viper402.env]
VIPER402_API_URL = "https://api.viper402.dev"
```

## Tools

| Tool | Cost | What it does |
| --- | --- | --- |
| `preflight_token` | $0.01 USDC | Before buying or selling a Solana token, get a SAFE / CAUTION / BLOCK verdict, risk score and flags (mint/freeze authority, Token-2022 extensions, holder concentration, launch bundles), plus live Jupiter price impact, recommended slippage and priority fee. |
| `batch_preflight_tokens` | $0.04 USDC | Preflight a whole watchlist of 1-10 Solana mints in one call (`POST /v1/batch-preflight`). Returns a full preflight result per mint plus `safeCount` / `cautionCount` / `blockCount` / `errorCount`. A mint that fails comes back as verdict `ERROR` without failing the batch. |
| `holder_risk` | $0.025 USDC | Top-holder, whale and LP concentration for one mint (`POST /v1/holder-risk`). Resolves the top 20 holders on-chain, labels DEX pools / bonding curves / protocol vaults so they are not counted as whales, and returns top1/5/10/20 concentration (raw and EOA-only), HHI, whale counts, LP share, the top 10 holders and a SAFE / CAUTION / BLOCK verdict. |
| `simulate_tx` | $0.02 USDC | Fail-closed pre-sign transaction firewall (`POST /v1/simulate-tx`). Send the base64 unsigned transaction (optional `signer`, `expectedProgramIds`, `maxSolOut`); returns drainer / takeover instruction flags (System Assign, SPL SetAuthority, delegate approvals, foreign CloseAccount), labeled programs, mainnet-simulated signer SOL & token deltas and a SAFE / CAUTION / BLOCK verdict. Any simulation error => BLOCK. Never sign BLOCK. |
| `build_safe_swap` | $0.015 USDC | Runs the safety gate (refuses BLOCK tokens), builds a Jupiter swap with computed slippage and priority fee, simulates it, and returns an **unsigned** base64 transaction. It never signs or sends swaps. |
| `base_preflight_token` | $0.01 USDC | **Base (eip155:8453) ERC-20** pre-trade safety (`POST /v1/base/preflight`). Send `{ address: "0x...", amountUsd? }`; returns a SAFE / CAUTION / BLOCK verdict and risk score from GoPlus contract permissions (honeypot, buy/sell tax, proxy, mintable, blacklist, pausable, owner balance control), Honeypot.is live buy/sell simulation and DexScreener Base liquidity, plus holder concentration and a price-impact / slippage hint. Paid in Solana USDC by this server (the API also accepts Base USDC). Never buy BLOCK. |
| `base_batch_preflight_tokens` | $0.04 USDC | Batch Base ERC-20 preflight for 1-10 addresses in one call (`POST /v1/base/batch-preflight`). Returns per-token verdicts plus `safeCount` / `cautionCount` / `blockCount` / `errorCount`. |
| `base_holder_risk` | $0.025 USDC | Base ERC-20 top-holder, whale & LP concentration (`POST /v1/base/holder-risk`). Combines GoPlus, Honeypot.is top-50 holders, DexScreener pool labeling and `eth_getCode` into raw & EOA concentration, HHI, LP lock %, creator/owner share and SAFE/CAUTION/BLOCK verdict. |
| `base_simulate_tx` | $0.02 USDC | Fail-closed Base pre-sign transaction firewall (`POST /v1/base/simulate-tx`). Decodes ERC-20 / ERC-721 / Permit2 / Multicall / router calldata, screens target & spenders via GoPlus + Sourcify v2, and simulates with `eth_simulateV1`. Any revert/failure => BLOCK. |
| `base_build_safe_swap` | $0.015 USDC | Preflight-gated Base swap builder (`POST /v1/base/build-safe-swap`). Preflights non-canonical tokens, quotes/builds via KyberSwap (ParaSwap fallback), adds ERC-20 `approvalTransaction` if allowance is low, and simulates sequentially with `eth_simulateV1`. |

## Environment variables

| Variable | Default | Description |
| --- | --- | --- |
| `VIPER402_API_URL` | `https://api.viper402.dev` | Viper402 API base URL. |
| `SOLANA_PRIVATE_KEY` | unset | Optional Solana agent wallet secret key (base58 or JSON byte array) holding USDC. Pays in Solana USDC. |
| `EVM_PRIVATE_KEY` | unset | Optional Base (EVM) agent wallet private key (32-byte hex, with or without `0x`) holding USDC on Base. Pays in Base USDC. |
| `BASE_PRIVATE_KEY` | unset | Optional alias for `EVM_PRIVATE_KEY` (used only when `EVM_PRIVATE_KEY` is unset). |
| `VIPER402_NETWORK` | unset | Optional preference, `base` or `solana`, used when both wallets are configured and the 402 challenge offers both. Default: Solana when a Solana key is set, otherwise Base. |
| `VIPER402_MAX_PRICE_USDC` | `0.05` | Per-call spend cap for x402 payments. |
| `SOLANA_RPC_URL` | x402 default | Optional RPC used by the x402 client to build payments. |

Payments use x402 V2 (exact scheme) in Solana USDC and/or Base USDC and only happen when `SOLANA_PRIVATE_KEY` and/or `EVM_PRIVATE_KEY` (alias `BASE_PRIVATE_KEY`) is set. With both set, the server signs whichever rail the `PAYMENT-REQUIRED` `accepts[]` offers. With neither, the server opts in to the 15 calls/day free tier (sends `X-Viper402-Free-Tier: 1`). Unpaid `/v1/*` requests get HTTP 402 by default; the free tier is opt-in via `X-Viper402-Free-Tier: 1` or `?free=1`, which this server sends automatically when no wallet is configured.

## License

MIT

# Viper402 Safe Trading Bot Starter (Solana + Base)

A clean, **~50-line** fail-closed trading bot starter for **Solana** and **Base** powered by [**Viper402**](https://viper402.dev) x402 pre-trade safety.

- **Zero wallet setup to try:** Runs immediately on the Viper402 free tier (`15 calls/day/IP`).
- **One env var to scale:** Drop `SOLANA_PRIVATE_KEY` or `EVM_PRIVATE_KEY` in `.env` to switch automatically to pay-per-call **x402 V2 USDC** settlement.
- **Fail-closed by default:** Runs `preflight` → `holder-risk` → refuses on `BLOCK` (or any error), warns on `CAUTION`, and only builds an unsigned swap via `build-safe-swap` when safe.

## Quickstart

Click **"Use this template"** on GitHub (or clone directly):

```bash
git clone https://github.com/viper402dev/viper402-safe-bot-starter.git
cd viper402-safe-bot-starter
npm install

# Screen BONK on Solana (zero setup, free demo mode)
npm start -- solana DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263

# Screen AERO on Base (zero setup, free demo mode)
npm start -- base 0x940181a94A35A4569E4529A3CDfB74e38FD98631
```

To also build an unsigned simulated swap transaction, copy `.env.example` to `.env` and set `WALLET_ADDRESS` (and optionally `SOLANA_PRIVATE_KEY` or `EVM_PRIVATE_KEY` for unlimited x402 USDC calls).

## Sample Output

### Safe token (BONK on Solana)

```text
[Viper402] Screening SOLANA token DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263 (free demo mode)
[1/3] Preflight:   SAFE (riskScore: 10/100)
[2/3] Holder risk: SAFE (riskScore: 15/100)
[3/3] SAFE TO PROCEED. Set WALLET_ADDRESS in .env to build an unsigned swap transaction.
```

### Blocked rug / honeypot (fail-closed)

```text
[Viper402] Screening SOLANA token <rug-mint> (free demo mode)
[1/3] Preflight:   BLOCK (riskScore: 95/100)
      Flags:       PERMANENT_DELEGATE, FREEZE_AUTHORITY_ACTIVE, HIGH_TOP10_CONCENTRATION
[2/3] Holder risk: BLOCK (riskScore: 90/100)
[REFUSE] Token failed Viper402 safety gate. Aborting trade.
```

## Project Structure

- `bot.ts` — ~50 lines: CLI entrypoint, `preflight` → `holder-risk` → fail-closed gate → `build-safe-swap`.
- `x402.ts` — Dual-rail x402 V2 USDC payment wrapper (Solana + Base) with automatic free-tier fallback.
- `.env.example` — Optional keys for paid x402 USDC calls and swap building.

## Viper402 Ecosystem

- Website & Live Token Checker: [viper402.dev](https://viper402.dev)
- Core SDK: [`viper402-sdk`](https://www.npmjs.com/package/viper402-sdk)
- MCP Server: [`viper402-mcp`](https://www.npmjs.com/package/viper402-mcp)
- Coinbase AgentKit Provider: [`viper402-agentkit`](https://www.npmjs.com/package/viper402-agentkit)
- SendAI Solana Agent Kit Plugin: [`viper402-solana-agent-kit`](https://www.npmjs.com/package/viper402-solana-agent-kit)
- Contact: `dev@viper402.dev`

# Viper402

Pay-per-call (x402 V2, Solana USDC) pre-trade safety & swap-routing API for autonomous Solana trading agents, running on **Cloudflare Workers**, plus an installable MCP server.

Default URL: **https://api.viper402.dev**

| Endpoint | Price | What it does |
|---|---|---|
| GET /health | free | status, network, paywall mode |
| GET /, GET /.well-known/x402 | free | discovery catalog (schemas, pricing, CAIP-2 network, facilitator) |
| POST /v1/preflight | $0.01 | SAFE/CAUTION/BLOCK verdict, risk score, flags, Token-2022 extensions, holder concentration, launch bundle, price impact, slippage & priority fee |
| POST /v1/batch-preflight | $0.04 | /v1/preflight for 1-10 mints in one call (deduped, bounded concurrency, per-mint ERROR isolation) + safe/caution/block/error counts |
| POST /v1/build-safe-swap | $0.015 | preflight gate (422 on BLOCK) -> Jupiter swap -> Helius simulation -> unsigned tx |

- Unpaid `/v1/*` calls return HTTP 402 by default, with x402 V2 headers (PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE), settled by PayAI (https://facilitator.payai.network) on solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp (devnet: solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1).
- Optional free tier, **opt-in**: send header `X-Viper402-Free-Tier: 1` (or `true`) or query `?free=1` (or `?free=true`) to get 15 free calls/day per IP (Durable Object RateLimiterDO, SQLite, UTC-day reset). Once used up, those calls also get HTTP 402. `viper402-mcp` 0.1.2+ sends the opt-in header automatically when no `SOLANA_PRIVATE_KEY` is set.
- IPv6 clients are bucketed per /64 (FREE_TIER_IPV6_PREFIX) so rotating privacy-relay addresses can't reset the free tier.
- Hot mints cached 15s with the Workers Cache API. Replayed payment payloads get 409.
- Failed calls (4xx/5xx) are not settled, so callers aren't charged for them.
- Only the **public** treasury address (SOLANA_PAY_TO) is configured. No private key ever touches the Worker.

## Layout
```
src/index.ts                 Hono app, free-tier gate, x402 paywall, routes, DO export
src/config.ts                typed config from c.env bindings
src/catalog.ts               discovery doc + JSON schemas
src/durable/rateLimiter.ts   RateLimiterDO (checkAndIncrement / checkNonce)
src/services/preflight.ts    Solana RPC + Jupiter parallel risk & quote engine
src/services/batchPreflight.ts  /v1/batch-preflight: up to 10 mints, bounded concurrency, per-mint error isolation
src/services/swapBuilder.ts  Jupiter swap build + simulateTransaction via the configured RPC
src/services/cache.ts        caches.default wrapper
src/services/limiter.ts      client IP + DO helpers
src/services/upstream.ts     fetch/RPC helpers with timeouts
mcp-server/                  viper402-mcp (stdio MCP server)
sdk/                         viper402-sdk (zero-dependency TypeScript client + agent framework adapters)
wrangler.jsonc, deploy-cf.sh
```

## Deploy (Cloudflare Workers, Free plan is enough)
```bash
export CLOUDFLARE_API_TOKEN=...           # Cloudflare API token (or run: npx wrangler login)
./deploy-cf.sh                            # prompts for SOLANA_RPC_URL (hidden), optional Helius key, public SOLANA_PAY_TO
```
Manual equivalent:
```bash
npm ci
npx wrangler secret put SOLANA_RPC_URL     # any standard RPC (Alchemy/QuickNode/Shyft/...); Helius key optional
npx wrangler deploy --var SOLANA_PAY_TO:<PUBLIC_ADDRESS>
```
Custom domain: api.viper402.dev is enabled in wrangler.jsonc (custom_domain route on the viper402.dev zone).

## Local dev
```bash
npm ci
cp .dev.vars.example .dev.vars   # add SOLANA_RPC_URL (or optional HELIUS_API_KEY)
npx wrangler dev                 # http://localhost:8787
```

## Examples
```bash
curl -s https://api.viper402.dev/health
curl -s https://api.viper402.dev/.well-known/x402 | jq
curl -s -X POST https://api.viper402.dev/v1/preflight -H 'content-type: application/json' \
  -d '{"mint":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","amountSol":1,"side":"buy"}' | jq
curl -s -X POST https://api.viper402.dev/v1/batch-preflight -H 'content-type: application/json' \
  -d '{"mints":["JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263"],"amountSol":1}' | jq
curl -s -X POST https://api.viper402.dev/v1/build-safe-swap -H 'content-type: application/json' \
  -d '{"userPublicKey":"<WALLET>","inputMint":"So11111111111111111111111111111111111111112","outputMint":"JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN","amountLamports":"100000000"}' | jq
```

## MCP (Claude Code / Cursor / elizaOS)
```bash
claude mcp add viper402 -e VIPER402_API_URL=https://api.viper402.dev -e SOLANA_PRIVATE_KEY=... -- npx -y viper402-mcp
```
Tools: `preflight_token` ($0.01), `batch_preflight_tokens` ($0.04, up to 10 mints) and `build_safe_swap` ($0.015). Live on npm: [`viper402-mcp`](https://www.npmjs.com/package/viper402-mcp) (`npx -y viper402-mcp`). Source: https://github.com/viper402dev/viper402. See mcp-server/README.md; to run from source: cd mcp-server && npm ci && npm run build && node dist/index.js

## TypeScript SDK

```bash
npm i viper402-sdk
```

```ts
import { Viper402Client } from "viper402-sdk";
const viper = new Viper402Client(); // free tier; pass { fetch: wrapFetchWithPayment(...) } from @x402/fetch to pay in USDC
const r = await viper.batchPreflight({ mints: ["So11111111111111111111111111111111111111112", "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So"] });
```

[`viper402-sdk`](https://www.npmjs.com/package/viper402-sdk) has zero runtime dependencies and exposes `preflight`, `batchPreflight`, `buildSafeSwap` and `health`, plus `createViper402Tools` (`viper402-sdk/tools`, for Solana Agent Kit / Vercel AI SDK / LangChain) and `createViper402ElizaPlugin` (`viper402-sdk/eliza`). See sdk/README.md.

## Notes
- Cold calls run three upstream branches in parallel, each capped by PREFLIGHT_BUDGET_MS; cache hits are typically well under 100ms.
- The creation-slot bundle check is decisive only for young tokens (<1000 signatures); mature tokens get BUNDLE_SCAN_SKIPPED_MATURE.
- RPC selection: SOLANA_RPC_URL (any standard provider) > HELIUS_API_KEY (builds the Helius URL) > free PublicNode RPC (keyless fallback). api.mainnet-beta.solana.com returns HTTP 403 to Cloudflare Workers, and PublicNode refuses getTokenLargestAccounts / getTokenSupply, so holder concentration shows HOLDER_SCAN_UNAVAILABLE there. Set SOLANA_RPC_URL to a free-tier Alchemy/QuickNode/Shyft URL for full results.
- Helius-only APIs (DAS getAsset, getPriorityFeeEstimate) are used only when the RPC is Helius. Otherwise: mutable metadata comes from Token-2022 metadata extensions or the Metaplex metadata PDA, and priority fees from getRecentPrioritizationFees (~75th percentile, clamped 10k-250k micro-lamports).
- lite-api.jup.ag is Jupiter's free tier; set JUPITER_API_URL=https://api.jup.ag/swap/v1 + secret JUPITER_API_KEY for higher limits.

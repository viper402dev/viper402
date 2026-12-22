import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { ExactEvmScheme } from "@x402/evm/exact/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { ZodError } from "zod";
import { buildFacilitatorClients } from "./facilitator.js";
import { BASE_MAINNET, BASE_USDC, loadConfig, VERSION, withPublicRpcs, type Config, type Env } from "./config.js";
import { baseBatchExample, baseBatchInputSchema, baseBatchOutputSchema, baseHolderRiskExample, baseHolderRiskInputSchema, baseHolderRiskOutputSchema, basePreflightExample, basePreflightInputSchema, basePreflightOutputSchema, baseSimulateTxExample, baseSimulateTxInputSchema, baseSimulateTxOutputSchema, baseSwapExample, baseSwapInputSchema, baseSwapOutputSchema, batchExample, batchInputSchema, batchOutputSchema, discoveryDocument, holderRiskExample, holderRiskInputSchema, holderRiskOutputSchema, openApiDocument, simulateTxExample, simulateTxInputSchema, simulateTxOutputSchema, preflightExample, preflightInputSchema, preflightOutputSchema, swapExample, swapInputSchema, swapOutputSchema } from "./catalog.js";
import { claimNonce, clientIp, freeTierKey, freeTierStub } from "./services/limiter.js";
import { runPreflight } from "./services/preflight.js";
import { runBatchPreflight } from "./services/batchPreflight.js";
import { HolderRiskInputError, runHolderRisk } from "./services/holderRisk.js";
import { runSimulateTx, SimulateTxInputError } from "./services/simulateTx.js";
import { BasePreflightInputError, runBasePreflight } from "./services/basePreflight.js";
import { runBaseBatchPreflight } from "./services/baseBatchPreflight.js";
import { BaseHolderRiskInputError, runBaseHolderRisk } from "./services/baseHolderRisk.js";
import { BaseSimulateTxInputError, runBaseSimulateTx } from "./services/baseSimulateTx.js";
import { buildBaseSafeSwap } from "./services/baseSwapBuilder.js";
import { buildSafeSwap, SwapBlockedError } from "./services/swapBuilder.js";
import { UpstreamError } from "./services/upstream.js";
import { handleMcp, mcpDiscoveryDocument } from "./mcpHttp.js";
import { PAID_ROUTE_VALIDATORS } from "./validation.js";
import { getCaughtFeed, recordCaughtFromBasePreflight, recordCaughtFromSolanaPreflight, scanFreshTokensForFeed } from "./services/caughtFeed.js";

/** True if the header is base64 (standard or URL-safe) decoding to a JSON object. */
function isWellFormedPaymentHeader(value: string): boolean {
  const v = value.trim();
  if (!v || v.length > 16384 || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) return false;
  try {
    const b64 = v.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/**
 * Runs the x402 paywall. The @x402 middleware initializes the facilitator once per isolate and caches that
 * promise; on Workers a later request awaiting it can fail with a cross-request promise error and surface as
 * HTTP 500 "Internal Server Error" before the route handler runs. In that case (handler not yet entered),
 * rebuild the paywall for this request and retry once.
 */
async function runPaywall(paywall: MiddlewareHandler, c: Parameters<MiddlewareHandler>[0], next: Parameters<MiddlewareHandler>[1]): Promise<Response | void> {
  let handlerEntered = false;
  const guardedNext = (async () => {
    handlerEntered = true;
    await next();
  }) as typeof next;
  const isInitFailure = async (res: Response | void) => {
    if (handlerEntered || !res || res.status !== 500) return false;
    const body = await res.clone().text().catch(() => "");
    return body.includes("Internal Server Error");
  };
  let res: Response | void;
  try {
    res = (await paywall(c as never, guardedNext)) as Response | void;
  } catch (e) {
    if (handlerEntered) throw e;
    res = undefined;
    console.warn("[paywall] threw before handler:", (e as Error).message);
  }
  if (res === undefined ? !handlerEntered : await isInitFailure(res)) {
    const cfg = (c as unknown as { get(k: "cfg"): Config }).get("cfg");
    paywalls.clear();
    const fresh = getPaywall(cfg);
    if (fresh) return (await fresh(c as never, next)) as Response | void;
  }
  return res;
}

export { RateLimiterDO } from "./durable/rateLimiter.js";

type AppEnv = { Bindings: Env; Variables: { cfg: Config } };
const app = new Hono<AppEnv>();
let bootedAt = 0; // Workers freeze Date.now() at module scope; set on first request

// Config from per-request bindings (never process.env at module scope).
app.use("*", async (c, next) => {
  if (!bootedAt) bootedAt = Date.now();
  c.set("cfg", loadConfig(c.env, c.req.url));
  await next();
});

// ---------- CORS (public API, callable from browsers e.g. https://viper402.dev) ----------
// Registered before the free-tier gate so OPTIONS preflights never consume free-tier calls.
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "HEAD", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Accept", "Authorization", "PAYMENT-SIGNATURE", "X-PAYMENT", "Idempotency-Key", "X-Viper402-Free-Tier", "MCP-Protocol-Version", "Mcp-Session-Id", "Last-Event-ID"],
    exposeHeaders: [
      "MCP-Protocol-Version",
      "PAYMENT-REQUIRED",
      "PAYMENT-RESPONSE",
      "X-PAYMENT-RESPONSE",
      "X-RateLimit-Limit",
      "X-RateLimit-Remaining",
      "X-Viper402-Tier",
    ],
    maxAge: 86400,
  }),
);

// ---------- free routes ----------
app.get("/health", (c) => {
  const cfg = c.get("cfg");
  return c.json({
    status: "ok",
    service: cfg.serviceName,
    version: VERSION,
    uptime: Math.round((Date.now() - bootedAt) / 1000), // isolate uptime (Workers recycle isolates)
    network: cfg.network,
    paymentNetworks: paymentNetworks(cfg),
    paywall: cfg.payTo ? "x402-v2" : "free-tier-only",
    facilitator: cfg.facilitator.provider,
    rpc: cfg.rpcProvider,
    heliusApis: cfg.hasHeliusDas ? "enabled" : "off",
    paidEndpoints: [
      { method: "POST", path: "/v1/preflight", price: cfg.priceUsd.preflight },
      { method: "POST", path: "/v1/batch-preflight", price: cfg.priceUsd.batchPreflight },
      { method: "POST", path: "/v1/holder-risk", price: cfg.priceUsd.holderRisk },
      { method: "POST", path: "/v1/simulate-tx", price: cfg.priceUsd.simulateTx },
      { method: "POST", path: "/v1/build-safe-swap", price: cfg.priceUsd.buildSafeSwap },
      { method: "POST", path: "/v1/base/preflight", price: cfg.priceUsd.basePreflight, chain: "base" },
      { method: "POST", path: "/v1/base/batch-preflight", price: cfg.priceUsd.baseBatchPreflight, chain: "base" },
      { method: "POST", path: "/v1/base/holder-risk", price: cfg.priceUsd.baseHolderRisk, chain: "base" },
      { method: "POST", path: "/v1/base/simulate-tx", price: cfg.priceUsd.baseSimulateTx, chain: "base" },
      { method: "POST", path: "/v1/base/build-safe-swap", price: cfg.priceUsd.baseBuildSafeSwap, chain: "base" },
    ],
    scannedChains: ["solana", "base"],
  });
});
app.get("/", (c) => c.json(discoveryDocument(c.get("cfg"))));
app.get("/.well-known/x402", (c) => c.json(discoveryDocument(c.get("cfg"))));
// Alias used by some x402 directories / scanners; identical document.
app.get("/.well-known/x402.json", (c) => c.json(discoveryDocument(c.get("cfg"))));
// Hosted Streamable HTTP MCP (stateless). Not under /v1/*, so the x402 paywall never applies here;
// tools/call uses the IP-based free tier inside the handler (see src/mcpHttp.ts).
app.all("/mcp", (c) => handleMcp(c));
app.get("/.well-known/mcp.json", (c) => c.json(mcpDiscoveryDocument(c.get("cfg"))));
// x402-list.com ownership verification token for the pending listing update (public, one-time; expires 72h after issue).
app.get("/.well-known/x402list.txt", (c) => c.text("x402list-verify-6TFSeFJgqvUm8HjnRX3bXSoSW6jUEaVy-HwwfCP2AqU\n"));
app.get("/openapi.json", (c) => c.json(openApiDocument(c.get("cfg"))));
// Browsers and directory scanners request /favicon.ico on the API host; point them at the site icon.
app.get("/favicon.ico", (c) => c.redirect("https://viper402.dev/favicon-192x192.png", 302));

// ---------- x402 V2 paywall, memoized per config key ----------
/**
 * Payment rails advertised in 402 challenges, in the same order as the live PAYMENT-REQUIRED accepts[] array and
 * /.well-known/x402 payment.networks: Base USDC first when BASE_PAY_TO is set (some directories, e.g. PayAPI
 * Market, require the Base accept first), then Solana USDC.
 */
function paymentNetworks(cfg: Config) {
  const nets: { network: string; asset: string; assetSymbol: string; payTo: string }[] = [];
  if (cfg.payTo && cfg.basePayTo) nets.push({ network: BASE_MAINNET, asset: BASE_USDC, assetSymbol: "USDC", payTo: cfg.basePayTo });
  if (cfg.payTo) nets.push({ network: cfg.network, asset: cfg.usdcMint, assetSymbol: "USDC", payTo: cfg.payTo });
  return nets;
}

const paywalls = new Map<string, MiddlewareHandler>();
function getPaywall(cfg: Config): MiddlewareHandler | null {
  if (!cfg.payTo) return null;
  const key = [cfg.network, cfg.payTo, cfg.basePayTo, cfg.facilitator.provider, ...cfg.facilitatorUrls, cfg.facilitator.cdpApiKeyId ?? "", cfg.serviceName].join("|");
  const cached = paywalls.get(key);
  if (cached) return cached;
  const resourceServer = new x402ResourceServer(buildFacilitatorClients(cfg.facilitator))
    .register(cfg.network, new ExactSvmScheme({ rpcUrl: cfg.rpcUrl }));
  // Base USDC (eip155:8453): the EVM exact scheme fills asset (Base USDC) and extra { name: "USD Coin", version: "2" }.
  if (cfg.basePayTo) resourceServer.register(BASE_MAINNET, new ExactEvmScheme());
  resourceServer.registerExtension(bazaarResourceServerExtension);
  // Base USDC is the first accepts entry when BASE_PAY_TO is set (some directories, e.g. PayAPI Market, require
  // the Base accept first); Solana USDC follows. Clients pick the entry matching their supported network.
  const accept = (price: string) => [
    ...(cfg.basePayTo ? [{ scheme: "exact", price, network: BASE_MAINNET, payTo: cfg.basePayTo, maxTimeoutSeconds: 60 }] : []),
    { scheme: "exact", price, network: cfg.network, payTo: cfg.payTo, maxTimeoutSeconds: 60 },
  ];
  const mw = paymentMiddleware(
    {
      "POST /v1/preflight": {
        accepts: accept(cfg.priceUsd.preflight),
        description: "Solana pre-trade token safety + execution preflight (verdict, risk score, slippage, priority fee)",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["solana", "trading", "safety", "agents"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { mint: preflightExample.mint, amountSol: 1, side: "buy" },
          inputSchema: preflightInputSchema as unknown as Record<string, unknown>,
          output: { example: preflightExample, schema: preflightOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/batch-preflight": {
        accepts: accept(cfg.priceUsd.batchPreflight),
        description: "Batch Solana pre-trade token safety preflight for up to 10 mints in one call (per-mint verdicts + SAFE/CAUTION/BLOCK summary)",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["solana", "trading", "safety", "agents", "batch"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { mints: batchExample.results.map((r) => r.mint), amountSol: 1, side: "buy" },
          inputSchema: batchInputSchema as unknown as Record<string, unknown>,
          output: { example: batchExample, schema: batchOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/holder-risk": {
        accepts: accept(cfg.priceUsd.holderRisk),
        description: "Solana top-holder, whale & LP concentration risk: top 20 holders resolved on-chain, DEX pools / vaults excluded, EOA concentration, HHI, LP % and SAFE/CAUTION/BLOCK verdict",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["solana", "trading", "safety", "agents", "holders", "whales"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { mint: holderRiskExample.mint },
          inputSchema: holderRiskInputSchema as unknown as Record<string, unknown>,
          output: { example: holderRiskExample, schema: holderRiskOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/simulate-tx": {
        accepts: accept(cfg.priceUsd.simulateTx),
        description: "Fail-closed Solana pre-sign transaction firewall: decodes a base64 legacy/v0 tx (ALTs resolved), flags drainer & takeover instructions (System Assign, SPL SetAuthority, delegate approvals, foreign CloseAccount), simulates on mainnet and returns SOL/token deltas with a SAFE/CAUTION/BLOCK verdict",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["solana", "security", "simulation", "wallet", "agents", "firewall"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { transaction: "<base64 unsigned Solana transaction>", maxSolOut: 0.5 },
          inputSchema: simulateTxInputSchema as unknown as Record<string, unknown>,
          output: { example: simulateTxExample, schema: simulateTxOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/build-safe-swap": {
        accepts: accept(cfg.priceUsd.buildSafeSwap),
        description: "Preflight-gated Jupiter swap transaction, simulated via Helius before it is returned",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["solana", "swap", "jupiter", "agents"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { userPublicKey: "<agent pubkey>", inputMint: "So11111111111111111111111111111111111111112", outputMint: preflightExample.mint, amountLamports: "100000000" },
          inputSchema: swapInputSchema as unknown as Record<string, unknown>,
          output: { example: swapExample, schema: swapOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/base/preflight": {
        accepts: accept(cfg.priceUsd.basePreflight),
        description: "Base (eip155:8453) ERC-20 pre-trade safety preflight: GoPlus contract permissions (proxy, mint, blacklist, pause, owner balance control, selfdestruct), Honeypot.is live buy/sell simulation and taxes, DexScreener Base liquidity / volume / pair age, holder concentration, SAFE/CAUTION/BLOCK verdict",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["base", "evm", "erc20", "trading", "safety", "honeypot", "agents"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { address: basePreflightExample.address, amountUsd: 100 },
          inputSchema: basePreflightInputSchema as unknown as Record<string, unknown>,
          output: { example: basePreflightExample, schema: basePreflightOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/base/batch-preflight": {
        accepts: accept(cfg.priceUsd.baseBatchPreflight),
        description: "Batch Base (eip155:8453) ERC-20 pre-trade safety preflight for up to 10 tokens in one call (per-token verdicts + SAFE/CAUTION/BLOCK/ERROR summary)",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["base", "evm", "erc20", "trading", "safety", "agents", "batch"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { addresses: ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x532f27101965dd16442e59d40670faf5ebb142e4"], amountUsd: 100, side: "buy" },
          inputSchema: baseBatchInputSchema as unknown as Record<string, unknown>,
          output: { example: baseBatchExample, schema: baseBatchOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/base/holder-risk": {
        accepts: accept(cfg.priceUsd.baseHolderRisk),
        description: "Base (eip155:8453) top-holder, whale & LP concentration risk: top 50 holders, DEX pool / burn / lock / contract exclusions, EOA concentration, HHI, LP lock %, creator/owner share and SAFE/CAUTION/BLOCK verdict",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["base", "evm", "erc20", "trading", "safety", "agents", "holders", "whales"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { address: baseHolderRiskExample.address },
          inputSchema: baseHolderRiskInputSchema as unknown as Record<string, unknown>,
          output: { example: baseHolderRiskExample, schema: baseHolderRiskOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/base/simulate-tx": {
        accepts: accept(cfg.priceUsd.baseSimulateTx),
        description: "Fail-closed Base (eip155:8453) pre-sign transaction firewall: decodes ERC-20 / ERC-721 / Permit2 / Multicall / Base router calldata, checks target & spenders via GoPlus + Sourcify v2, simulates with eth_simulateV1 and returns ETH/token deltas with SAFE/CAUTION/BLOCK verdict",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["base", "evm", "security", "simulation", "wallet", "agents", "firewall"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { from: baseSimulateTxExample.from, to: baseSimulateTxExample.to, data: "0x095ea7b30000000000000000000000006131b5fae19ea4f9d964eac0408e4408b66337b500000000000000000000000000000000000000000000000000000000000f4240" },
          inputSchema: baseSimulateTxInputSchema as unknown as Record<string, unknown>,
          output: { example: baseSimulateTxExample, schema: baseSimulateTxOutputSchema as unknown as Record<string, unknown> },
        }),
      },
      "POST /v1/base/build-safe-swap": {
        accepts: accept(cfg.priceUsd.baseBuildSafeSwap),
        description: "Preflight-gated Base (eip155:8453) swap transaction via KyberSwap (ParaSwap/Velora fallback), with ERC-20 approvalTransaction when needed and sequential eth_simulateV1 verification",
        mimeType: "application/json",
        serviceName: cfg.serviceName,
        tags: ["base", "evm", "swap", "kyberswap", "agents"],
        extensions: declareDiscoveryExtension({
          bodyType: "json",
          input: { sender: baseSwapExample.swapTransaction.from, tokenIn: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", tokenOut: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000000000000000", slippageBps: 50 },
          inputSchema: baseSwapInputSchema as unknown as Record<string, unknown>,
          output: { example: baseSwapExample, schema: baseSwapOutputSchema as unknown as Record<string, unknown> },
        }),
      },
    },
    resourceServer,
  );
  paywalls.set(key, mw as unknown as MiddlewareHandler);
  return mw as unknown as MiddlewareHandler;
}

// ---------- paywall by default; opt-in free tier (Durable Object) ----------
const isTruthyOptIn = (v: string | undefined) => v !== undefined && ["1", "true"].includes(v.trim().toLowerCase());
/** The 15/day free tier is opt-in: header X-Viper402-Free-Tier: 1|true or query ?free=1|true. */
function wantsFreeTier(c: { req: { header(n: string): string | undefined; query(n: string): string | undefined } }): boolean {
  return isTruthyOptIn(c.req.header("x-viper402-free-tier")) || isTruthyOptIn(c.req.query("free"));
}

// ---------- pre-payment request validation for paid POST routes ----------
// Malformed JSON always gets 400 before the 402 challenge. A request that carries a payment
// (PAYMENT-SIGNATURE, or the legacy X-PAYMENT) is fully schema-validated before the x402 middleware runs, so an
// invalid payload is never verified or settled. Unpaid requests with a well-formed but schema-invalid body
// (e.g. POST {}) still get the 402 challenge: discovery probes and x402 clients fetch PAYMENT-REQUIRED that way,
// and the bazaar extension in the challenge already describes the input schema.
// Public, free live rug/honeypot feed (registered before the /v1/* paywall middleware).
app.get("/v1/feed/caught", async (c) => {
  let feed = await getCaughtFeed(c.env);
  if (feed.items.length === 0 && c.req.query("seed") !== "0") {
    try {
      await scanFreshTokensForFeed(c.get("cfg"), c.env, { maxSolana: 3, maxBase: 3 });
      feed = await getCaughtFeed(c.env);
    } catch (e) {
      console.warn("[caught-feed] initial seed failed:", (e as Error).message);
    }
  }
  c.header("Cache-Control", "public, max-age=300");
  return c.json(feed);
});

app.use("/v1/*", async (c, next) => {
  const validate = c.req.method === "POST" ? PAID_ROUTE_VALIDATORS[new URL(c.req.url).pathname.replace(/\/+$/, "")] : undefined;
  if (!validate) return next();
  const raw = await c.req.text();
  let body: unknown;
  let parsed = false;
  if (raw.trim() !== "") {
    try {
      body = JSON.parse(raw);
      parsed = true;
    } catch {
      return c.json({ error: "INVALID_REQUEST", message: "Request body is not valid JSON." }, 400);
    }
  }
  const hasPayment = !!(c.req.header("payment-signature") || c.req.header("x-payment"));
  if (hasPayment) {
    if (!parsed) return c.json({ error: "INVALID_REQUEST", message: "Request body must be a JSON object." }, 400);
    const failure = validate(body);
    if (failure) return c.json(failure, 400);
  }
  return next();
});

app.use("/v1/*", async (c, next) => {
  const cfg = c.get("cfg");
  const paywall = getPaywall(cfg);
  const payment = c.req.header("payment-signature");
  if (payment) {
    // Reject malformed PAYMENT-SIGNATURE headers up front so they never reach the x402 middleware.
    if (!isWellFormedPaymentHeader(payment)) {
      return c.json({ error: "INVALID_PAYMENT_HEADER", message: "PAYMENT-SIGNATURE must be base64-encoded JSON of an x402 payment payload." }, 400);
    }
    if (!(await claimNonce(c.env, "payment", payment))) {
      return c.json({ error: "PAYMENT_REPLAYED", message: "This payment payload was already submitted." }, 409);
    }
    if (paywall) return runPaywall(paywall, c, next); // verified payment: keep paid cfg (Alchemy RPCs)
    c.set("cfg", withPublicRpcs(cfg)); // unpaid (no paywall configured): public RPCs only
    return next();
  }
  // Unpaid requests go straight to the x402 paywall (HTTP 402) unless they opt in to the free tier.
  if (!wantsFreeTier(c)) {
    if (paywall) return runPaywall(paywall, c, next);
    c.set("cfg", withPublicRpcs(cfg)); // unpaid (no paywall configured): public RPCs only
    return next();
  }
  const limit = cfg.freeTierDailyLimit;
  let allowed = false;
  let remaining = 0;
  try {
    const r = await freeTierStub(c.env, freeTierKey(clientIp(c), cfg.freeTierIpv6Prefix)).checkAndIncrement(limit);
    allowed = r.allowed;
    remaining = r.remaining;
  } catch (e) {
    console.warn("[free-tier] limiter unavailable:", (e as Error).message);
  }
  c.header("X-RateLimit-Limit", String(limit));
  c.header("X-RateLimit-Remaining", String(remaining));
  if (allowed) {
    c.header("X-Viper402-Tier", "free");
    // Free-tier calls use free public RPCs only; paid Alchemy RPCs are reserved for verified x402 payments.
    c.set("cfg", withPublicRpcs(cfg));
    return next();
  }
  if (paywall) return runPaywall(paywall, c, next);
  return c.json({ error: "FREE_TIER_EXHAUSTED", message: "Daily free tier used up; resets at 00:00 UTC." }, 429);
});

// ---------- paid routes ----------
app.post("/v1/preflight", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "INVALID_JSON" }, 400);
  const res = await runPreflight(c.get("cfg"), body);
  if (res.verdict === "BLOCK") {
    try { c.executionCtx.waitUntil(recordCaughtFromSolanaPreflight(c.env, res)); } catch { /* test env without executionCtx */ }
  }
  return c.json(res);
});

app.post("/v1/batch-preflight", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "INVALID_JSON" }, 400);
  return c.json(await runBatchPreflight(c.get("cfg"), body));
});

app.post("/v1/holder-risk", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "INVALID_JSON" }, 400);
  return c.json(await runHolderRisk(c.get("cfg"), body));
});

app.post("/v1/simulate-tx", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "INVALID_JSON" }, 400);
  return c.json(await runSimulateTx(c.get("cfg"), body));
});

app.post("/v1/build-safe-swap", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "INVALID_JSON" }, 400);
  const idem = c.req.header("idempotency-key");
  if (idem && !(await claimNonce(c.env, "swap-idem", idem, 120))) return c.json({ error: "DUPLICATE_REQUEST" }, 409);
  return c.json(await buildSafeSwap(c.get("cfg"), body));
});

app.post("/v1/base/preflight", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "INVALID_JSON" }, 400);
  const res = await runBasePreflight(c.get("cfg"), body);
  if (res.verdict === "BLOCK") {
    try { c.executionCtx.waitUntil(recordCaughtFromBasePreflight(c.env, res)); } catch { /* test env without executionCtx */ }
  }
  return c.json(res);
});

app.post("/v1/base/batch-preflight", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "INVALID_JSON" }, 400);
  return c.json(await runBaseBatchPreflight(c.get("cfg"), body));
});

app.post("/v1/base/holder-risk", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "INVALID_JSON" }, 400);
  return c.json(await runBaseHolderRisk(c.get("cfg"), body));
});

app.post("/v1/base/simulate-tx", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "INVALID_JSON" }, 400);
  return c.json(await runBaseSimulateTx(c.get("cfg"), body));
});

app.post("/v1/base/build-safe-swap", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) return c.json({ error: "INVALID_JSON" }, 400);
  const idem = c.req.header("idempotency-key");
  if (idem && !(await claimNonce(c.env, "base-swap-idem", idem, 120))) return c.json({ error: "DUPLICATE_REQUEST" }, 409);
  return c.json(await buildBaseSafeSwap(c.get("cfg"), body));
});

// Known routes and the methods they serve (used to answer 405 instead of 404 for unsupported methods).
const POST_ONLY_ROUTES = new Set(Object.keys(PAID_ROUTE_VALIDATORS));
const GET_ONLY_ROUTES = new Set(["/", "/health", "/.well-known/x402", "/.well-known/x402.json", "/.well-known/mcp.json", "/.well-known/x402list.txt", "/openapi.json", "/favicon.ico", "/v1/feed/caught"]);

app.notFound((c) => {
  const path = new URL(c.req.url).pathname;
  const norm = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const method = c.req.method.toUpperCase();
  let allow: string | null = null;
  if (POST_ONLY_ROUTES.has(norm) && method !== "POST") allow = "POST, OPTIONS";
  else if (GET_ONLY_ROUTES.has(norm) && method !== "GET" && method !== "HEAD") allow = "GET, HEAD, OPTIONS";
  if (allow) {
    c.header("Allow", allow);
    return c.json({ error: "METHOD_NOT_ALLOWED", message: method + " is not supported on " + norm + "; allowed: " + allow, allow: allow.split(", ") }, 405);
  }
  return c.json({ error: "NOT_FOUND", catalog: new URL(c.req.url).origin + "/.well-known/x402" }, 404);
});

// Errors return 4xx/5xx; the x402 middleware only settles on 2xx, so failed calls aren't charged.
app.onError((err, c) => {
  if (err instanceof ZodError) return c.json({ error: "INVALID_REQUEST", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  if (err instanceof SwapBlockedError) return c.json(err.body, err.status);
  if (err instanceof SimulateTxInputError) return c.json({ error: err.code, message: err.message }, 400);
  if (err instanceof BasePreflightInputError) return c.json({ error: err.code, message: err.message }, 400);
  if (err instanceof BaseHolderRiskInputError) return c.json({ error: err.code, message: err.message }, 400);
  if (err instanceof BaseSimulateTxInputError) return c.json({ error: err.code, message: err.message }, 400);
  if (err instanceof HolderRiskInputError) return c.json({ error: err.code, message: err.message }, 400);
  if (err instanceof UpstreamError) {
    console.warn("[upstream]", err.source, err.status ?? "");
    return c.json({ error: "UPSTREAM_ERROR", source: err.source, message: err.message.slice(0, 300) }, 502);
  }
  console.error("[error]", (err as Error).message);
  return c.json({ error: "INTERNAL_ERROR" }, 500);
});

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext) {
    const cfg = loadConfig(env);
    ctx.waitUntil(scanFreshTokensForFeed(cfg, env, { maxSolana: 3, maxBase: 4 }));
  },
} satisfies ExportedHandler<Env>;

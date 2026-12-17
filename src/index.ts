import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { HTTPFacilitatorClient } from "@x402/core/server";
import { paymentMiddleware, x402ResourceServer } from "@x402/hono";
import { ExactSvmScheme } from "@x402/svm/exact/server";
import { bazaarResourceServerExtension, declareDiscoveryExtension } from "@x402/extensions/bazaar";
import { ZodError } from "zod";
import { loadConfig, VERSION, type Config, type Env } from "./config.js";
import { discoveryDocument, preflightExample, preflightInputSchema, preflightOutputSchema, swapExample, swapInputSchema, swapOutputSchema } from "./catalog.js";
import { claimNonce, clientIp, freeTierKey, freeTierStub } from "./services/limiter.js";
import { runPreflight } from "./services/preflight.js";
import { buildSafeSwap, SwapBlockedError } from "./services/swapBuilder.js";
import { UpstreamError } from "./services/upstream.js";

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
    allowHeaders: ["Content-Type", "Accept", "Authorization", "PAYMENT-SIGNATURE", "X-PAYMENT", "Idempotency-Key"],
    exposeHeaders: [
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
    paywall: cfg.payTo ? "x402-v2" : "free-tier-only",
    rpc: cfg.rpcProvider,
    heliusApis: cfg.hasHeliusDas ? "enabled" : "off",
  });
});
app.get("/", (c) => c.json(discoveryDocument(c.get("cfg"))));
app.get("/.well-known/x402", (c) => c.json(discoveryDocument(c.get("cfg"))));

// ---------- x402 V2 paywall, memoized per config key ----------
const paywalls = new Map<string, MiddlewareHandler>();
function getPaywall(cfg: Config): MiddlewareHandler | null {
  if (!cfg.payTo) return null;
  const key = [cfg.network, cfg.payTo, cfg.facilitatorUrl, cfg.serviceName].join("|");
  const cached = paywalls.get(key);
  if (cached) return cached;
  const resourceServer = new x402ResourceServer(new HTTPFacilitatorClient({ url: cfg.facilitatorUrl }))
    .register(cfg.network, new ExactSvmScheme({ rpcUrl: cfg.rpcUrl }))
    .registerExtension(bazaarResourceServerExtension);
  const accept = (price: string) => ({ scheme: "exact", price, network: cfg.network, payTo: cfg.payTo, maxTimeoutSeconds: 60 });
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
    },
    resourceServer,
  );
  paywalls.set(key, mw as unknown as MiddlewareHandler);
  return mw as unknown as MiddlewareHandler;
}

// ---------- free tier gate (Durable Object), then paywall ----------
app.use("/v1/*", async (c, next) => {
  const cfg = c.get("cfg");
  const paywall = getPaywall(cfg);
  const payment = c.req.header("payment-signature");
  if (payment) {
    if (!(await claimNonce(c.env, "payment", payment))) {
      return c.json({ error: "PAYMENT_REPLAYED", message: "This payment payload was already submitted." }, 409);
    }
    return paywall ? paywall(c, next) : next();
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
    return next();
  }
  if (paywall) return paywall(c, next);
  return c.json({ error: "FREE_TIER_EXHAUSTED", message: "Daily free tier used up; resets at 00:00 UTC." }, 429);
});

// ---------- paid routes ----------
app.post("/v1/preflight", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "INVALID_JSON" }, 400);
  return c.json(await runPreflight(c.get("cfg"), body));
});

app.post("/v1/build-safe-swap", async (c) => {
  const body = await c.req.json().catch(() => null);
  if (!body) return c.json({ error: "INVALID_JSON" }, 400);
  const idem = c.req.header("idempotency-key");
  if (idem && !(await claimNonce(c.env, "swap-idem", idem, 120))) return c.json({ error: "DUPLICATE_REQUEST" }, 409);
  return c.json(await buildSafeSwap(c.get("cfg"), body));
});

app.notFound((c) => c.json({ error: "NOT_FOUND", catalog: new URL(c.req.url).origin + "/.well-known/x402" }, 404));

// Errors return 4xx/5xx; the x402 middleware only settles on 2xx, so failed calls aren't charged.
app.onError((err, c) => {
  if (err instanceof ZodError) return c.json({ error: "INVALID_REQUEST", issues: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) }, 400);
  if (err instanceof SwapBlockedError) return c.json(err.body, err.status);
  if (err instanceof UpstreamError) {
    console.warn("[upstream]", err.source, err.status ?? "");
    return c.json({ error: "UPSTREAM_ERROR", source: err.source, message: err.message.slice(0, 300) }, 502);
  }
  console.error("[error]", (err as Error).message);
  return c.json({ error: "INTERNAL_ERROR" }, 500);
});

export default { fetch: app.fetch } satisfies ExportedHandler<Env>;

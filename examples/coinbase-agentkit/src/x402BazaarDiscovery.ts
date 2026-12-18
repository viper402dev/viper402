import "reflect-metadata";
import "./suppressAgentKitAnalytics.js";
import { readFileSync } from "node:fs";
import { AgentKit, x402ActionProvider, type ActionProvider } from "@coinbase/agentkit";
import { ReadOnlyBaseWalletProvider } from "./readOnlyBaseWallet.js";
import { VIPER402_ACTIONS, VIPER402_ENDPOINTS } from "./viper402Provider.js";

/**
 * Route (a): Coinbase AgentKit's built-in x402ActionProvider.
 *
 * AgentKit ships a generic x402 provider, so an agent can call Viper402's paid endpoints
 * without any Viper402-specific code:
 *
 *   import { AgentKit, x402ActionProvider } from "@coinbase/agentkit";
 *
 *   const agentKit = await AgentKit.from({
 *     walletProvider, // a wallet that can pay USDC on Base or Solana
 *     actionProviders: [
 *       x402ActionProvider({ registeredServices: ["https://api.viper402.dev"] }),
 *     ],
 *   });
 *
 * `registeredServices` (AgentKit 0.11+) allowlists the Viper402 origin, so the agent may call
 * every path under https://api.viper402.dev, i.e. all 10 paid routes. The published npm release
 * 0.10.4 has the same x402 actions but takes no config, so this script passes the config only
 * when the installed AgentKit supports it.
 *
 * What this script does, without paying anything:
 *   1. Lists the built-in x402 actions.
 *   2. Runs `discover_x402_services` (reads the Coinbase CDP x402 Bazaar) and reports which
 *      Viper402 routes it returns.
 *   3. Checks the CDP x402 Bazaar directly for all 10 Viper402 routes.
 *   4. Sends an unpaid `make_http_request` to each of the 10 routes and prints the HTTP 402
 *      payment options (USDC on Solana and on Base). It never calls
 *      `retry_http_request_with_x402` or `make_http_request_with_x402`, so no payment is made.
 */

const VIPER402_SERVICE = "https://api.viper402.dev";
const BAZAAR_URL = "https://api.cdp.coinbase.com/platform/v2/x402/discovery/resources";

const ROUTES = VIPER402_ACTIONS.map((name) => ({
  name,
  url: VIPER402_SERVICE + VIPER402_ENDPOINTS[name].replace(/^POST /, ""),
}));

function agentKitVersion(): string {
  try {
    const pkg = new URL("../node_modules/@coinbase/agentkit/package.json", import.meta.url);
    return (JSON.parse(readFileSync(pkg, "utf8")) as { version: string }).version;
  } catch {
    return "unknown";
  }
}

/** Passes registeredServices only if the installed x402ActionProvider accepts a config. */
function buildX402Provider(): { provider: ActionProvider; configured: boolean } {
  const factory = x402ActionProvider as unknown as (config?: unknown) => ActionProvider;
  if (factory.length > 0) {
    return {
      provider: factory({ registeredServices: [VIPER402_SERVICE], maxPaymentUsdc: 0.05 }),
      configured: true,
    };
  }
  return { provider: factory(), configured: false };
}

async function main() {
  const walletProvider = new ReadOnlyBaseWalletProvider();
  const { provider, configured } = buildX402Provider();
  const agentKit = await AgentKit.from({ walletProvider, actionProviders: [provider] });
  const actions = agentKit.getActions();

  console.log("@coinbase/agentkit version:", agentKitVersion());
  console.log(
    configured
      ? 'x402ActionProvider configured with registeredServices: ["' + VIPER402_SERVICE + '"]'
      : "x402ActionProvider created without config (this AgentKit version takes none; registeredServices arrived in 0.11)",
  );
  console.log("Built-in x402 actions:", actions.map((a) => a.name).join(", "));

  // 2. AgentKit discovery action
  const discover = actions.find((a) => a.name.endsWith("discover_x402_services"));
  if (discover) {
    const raw = await discover.invoke({ keyword: "viper402", facilitator: "cdp" });
    const urls = extractUrls(raw).filter((u) => u.startsWith(VIPER402_SERVICE + "/v1/"));
    let meta = "";
    try {
      const j = JSON.parse(raw);
      meta = j.error ? " (error: " + (j.details ?? j.message) + ")" : " (Bazaar resources scanned: " + j.total + ")";
    } catch {
      /* ignore */
    }
    console.log("\ndiscover_x402_services({ keyword: \"viper402\" }) returned " + new Set(urls).size + "/10 Viper402 routes" + meta);
  }

  // 3. Direct Bazaar check
  const listed = await bazaarViperRoutes();
  console.log("\nCDP x402 Bazaar listing (direct check): " + listed.size + "/10 Viper402 routes");
  for (const r of ROUTES) console.log("  " + (listed.has(r.url) ? "listed " : "MISSING") + "  " + r.url);

  // 4. Unpaid probes through make_http_request
  const makeRequest = actions.find((a) => a.name.endsWith("make_http_request"));
  if (!makeRequest) throw new Error("make_http_request not available");
  console.log("\nUnpaid make_http_request to each route (expect HTTP 402 with payment options):");
  let challenged = 0;
  for (const r of ROUTES) {
    const raw = await makeRequest.invoke({ url: r.url, method: "POST", body: {} });
    let status = "?";
    let options = "";
    try {
      const j = JSON.parse(raw);
      status = String(j.status ?? "?");
      const opts: { network?: string; amount?: string }[] = j.acceptablePaymentOptions ?? [];
      options = opts.map((o) => o.network + " " + (Number(o.amount) / 1e6).toFixed(3) + " USDC").join(", ");
    } catch {
      status = raw.slice(0, 60);
    }
    if (status.includes("402")) challenged++;
    console.log("  " + status.padEnd(28) + r.url.replace(VIPER402_SERVICE, "") + (options ? "  [" + options + "]" : ""));
  }
  console.log("\n" + challenged + "/10 routes answered with the x402 payment challenge. No payment was made (read-only wallet).");
  if (challenged !== 10 || listed.size !== 10) process.exitCode = 1;
}

async function bazaarViperRoutes(): Promise<Set<string>> {
  const found = new Set<string>();
  let offset = 0;
  for (;;) {
    const res = await fetch(BAZAAR_URL + "?limit=1000&offset=" + offset);
    if (!res.ok) throw new Error("Bazaar HTTP " + res.status);
    const page = (await res.json()) as { items?: { resource?: string }[]; pagination?: { total?: number } };
    const items = page.items ?? [];
    for (const it of items) if (it.resource?.startsWith(VIPER402_SERVICE + "/v1/")) found.add(it.resource);
    offset += items.length;
    if (!items.length || offset >= (page.pagination?.total ?? 0)) break;
  }
  return found;
}

function extractUrls(raw: string): string[] {
  return [...raw.matchAll(/https:\/\/[^\s"',]+/g)].map((m) => m[0]);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

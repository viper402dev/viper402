import {
  ActionProvider,
  type Action,
  type Network,
  type WalletProvider,
} from "@coinbase/agentkit";
import {
  createPaidFetch,
  DEFAULT_MAX_ATOMIC_USDC,
  resolveEvmKey,
  resolveSolanaKey,
  type EnvLike,
  type PaymentSetup,
  type Rail,
} from "./payment.js";
import {
  VIPER402_ACTION_SPECS,
  VIPER402_ACTIONS,
  VIPER402_ENDPOINTS,
  type Viper402ActionName,
  type Viper402ActionSpec,
} from "./schemas.js";

export {
  DEFAULT_MAX_ATOMIC_USDC,
  createPaidFetch,
  createPaymentSetup,
  normalizeEvmPrivateKey,
  parsePreferredNetwork,
  parseSolanaSecret,
  resolveMaxAtomicUsdc,
  selectRequirement,
  type EnvLike,
  type PaymentSetup,
  type PaymentSetupOptions,
  type Rail,
} from "./payment.js";
export {
  VIPER402_ACTIONS,
  VIPER402_ACTION_SPECS,
  VIPER402_ENDPOINTS,
  baseBatchPreflightSchema,
  baseBuildSafeSwapSchema,
  baseHolderRiskSchema,
  basePreflightSchema,
  baseSimulateTxSchema,
  solanaBatchPreflightSchema,
  solanaBuildSafeSwapSchema,
  solanaHolderRiskSchema,
  solanaPreflightSchema,
  solanaSimulateTxSchema,
  type Viper402ActionName,
  type Viper402ActionSpec,
} from "./schemas.js";

export const DEFAULT_BASE_URL = "https://api.viper402.dev";
export const PACKAGE_VERSION = "0.1.0";

export type Decision = "PROCEED" | "PROCEED_WITH_CAUTION" | "REFUSE";

/**
 * Fail-closed verdict-to-decision mapping:
 *   SAFE -> PROCEED
 *   CAUTION -> PROCEED_WITH_CAUTION
 *   BLOCK or anything else -> REFUSE
 */
export function decide(verdict: string | null | undefined): Decision {
  if (verdict === "SAFE") return "PROCEED";
  if (verdict === "CAUTION") return "PROCEED_WITH_CAUTION";
  return "REFUSE";
}

export interface Viper402ActionProviderOptions {
  /** Base API URL (default: https://api.viper402.dev). */
  baseUrl?: string;
  /** Base EVM 32-byte hex private key for x402 Base USDC payments (falls back to EVM_PRIVATE_KEY / BASE_PRIVATE_KEY). */
  evmPrivateKey?: string;
  /** Solana 64-byte secret key (base58 or JSON byte array) for x402 Solana USDC payments (falls back to SOLANA_PRIVATE_KEY). */
  solanaPrivateKey?: string;
  /** Optional Solana RPC URL for SVM payment signing (falls back to SOLANA_RPC_URL). */
  solanaRpcUrl?: string;
  /** Preferred x402 payment rail when both keys are configured ("base" | "solana"). Falls back to VIPER402_NETWORK. */
  preferredNetwork?: Rail;
  /** Per-call USDC spending cap in USD (default: 0.10). Ignored if maxAtomicUsdc is set. */
  maxPriceUsd?: number;
  /** Per-call USDC spending cap in 6-decimal atomic units (default: 100_000n = $0.10). */
  maxAtomicUsdc?: bigint | number | string;
  /**
   * Use the rate-limited Viper402 free tier (X-Viper402-Free-Tier: 1, 15 calls/day/IP).
   * Defaults to true ONLY when no payment key is configured and no custom fetch is passed;
   * otherwise defaults to false so x402 payments run automatically.
   */
  free?: boolean;
  /** Custom fetch implementation (e.g. an already payment-wrapped fetch or test stub). */
  fetch?: typeof globalThis.fetch;
  /** Request timeout in milliseconds (default: 30000). */
  timeoutMs?: number;
  /** Optional environment map override (defaults to process.env). */
  env?: EnvLike;
}

function classifyResponse(data: unknown): { decision: Decision; blocked: boolean } {
  if (!data || typeof data !== "object") {
    return { decision: "REFUSE", blocked: true };
  }
  const obj = data as Record<string, unknown>;
  if (typeof obj.verdict === "string") {
    const decision = decide(obj.verdict);
    return { decision, blocked: decision === "REFUSE" };
  }
  if (obj.blocked === true || obj.safeToSign === false) {
    return { decision: "REFUSE", blocked: true };
  }
  // Batch preflight summary shape: { count, safeCount, cautionCount, blockCount, errorCount }
  if (typeof obj.count === "number" && typeof obj.blockCount === "number") {
    const count = obj.count;
    const safeCount = typeof obj.safeCount === "number" ? obj.safeCount : 0;
    const cautionCount = typeof obj.cautionCount === "number" ? obj.cautionCount : 0;
    const blockCount = obj.blockCount;
    const errorCount = typeof obj.errorCount === "number" ? obj.errorCount : 0;
    if (count === 0 || (safeCount === 0 && (blockCount > 0 || errorCount > 0))) {
      return { decision: "REFUSE", blocked: true };
    }
    if (blockCount > 0 || cautionCount > 0 || errorCount > 0) {
      return { decision: "PROCEED_WITH_CAUTION", blocked: blockCount > 0 };
    }
    return { decision: "PROCEED", blocked: false };
  }
  // Build-safe-swap success shape: { swapTransactionBase64 } or { transaction }
  if (typeof obj.swapTransactionBase64 === "string" || (obj.transaction && typeof obj.transaction === "object")) {
    return { decision: "PROCEED", blocked: false };
  }
  return { decision: "REFUSE", blocked: true };
}

function buildFailClosedError(
  spec: Viper402ActionSpec,
  error: string,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    action: spec.name,
    endpoint: "POST " + spec.path,
    verdict: "ERROR",
    decision: "REFUSE" as Decision,
    blocked: true,
    error,
    ...extra,
  });
}

/**
 * Coinbase AgentKit ActionProvider exposing all 10 Viper402 Solana + Base pre-trade safety routes.
 *
 * Compatible with @coinbase/agentkit 0.10.x and 0.11.x. Each instance is isolated (no global
 * prototype mutation) and fails closed on BLOCK verdicts or any API/network/payment error.
 */
export class Viper402ActionProvider extends ActionProvider<WalletProvider> {
  readonly baseUrl: string;
  readonly freeTier: boolean;
  private readonly options: Viper402ActionProviderOptions;
  private readonly env: EnvLike;
  private readonly timeoutMs: number;
  private fetchPromise: Promise<{ fetchImpl: typeof globalThis.fetch; setup: PaymentSetup }> | null = null;

  constructor(options: Viper402ActionProviderOptions = {}) {
    super("viper402", []);
    this.options = options;
    this.env = options.env ?? (typeof process !== "undefined" ? process.env : {});
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 30_000;

    const hasEvmKey = resolveEvmKey({ evmPrivateKey: options.evmPrivateKey, env: this.env }) !== null;
    const hasSolKey = resolveSolanaKey({ solanaPrivateKey: options.solanaPrivateKey, env: this.env }) !== null;
    const hasAnyKey = hasEvmKey || hasSolKey;

    if (options.free !== undefined) {
      this.freeTier = options.free;
    } else {
      // Effortless to try (free tier when no keys and no custom fetch), effortless to pay when keys or custom fetch are given.
      this.freeTier = !hasAnyKey && !options.fetch;
    }
  }

  /** Supported on all networks (both Base and Solana routes are exposed over HTTPS + x402). */
  supportsNetwork(_network: Network): boolean {
    return true;
  }

  /** Inspect resolved payment setup (useful for diagnostics and tests). */
  async getPaymentSetup(): Promise<PaymentSetup> {
    const { setup } = await this.resolveFetch();
    return setup;
  }

  private resolveFetch(): Promise<{ fetchImpl: typeof globalThis.fetch; setup: PaymentSetup }> {
    if (!this.fetchPromise) {
      if (this.freeTier) {
        const baseFetch = this.options.fetch ?? globalThis.fetch;
        this.fetchPromise = Promise.resolve({
          fetchImpl: baseFetch,
          setup: {
            client: null,
            rails: [],
            evmPayer: null,
            solanaPayer: null,
            maxAtomicUsdc: DEFAULT_MAX_ATOMIC_USDC,
          },
        });
      } else {
        this.fetchPromise = createPaidFetch({
          evmPrivateKey: this.options.evmPrivateKey,
          solanaPrivateKey: this.options.solanaPrivateKey,
          solanaRpcUrl: this.options.solanaRpcUrl,
          preferredNetwork: this.options.preferredNetwork,
          maxPriceUsd: this.options.maxPriceUsd,
          maxAtomicUsdc: this.options.maxAtomicUsdc,
          env: this.env,
          baseFetch: this.options.fetch,
        });
      }
    }
    return this.fetchPromise;
  }

  private async invokeSpec(spec: Viper402ActionSpec, rawArgs: unknown): Promise<string> {
    let parsed: unknown;
    try {
      parsed = spec.schema.parse(rawArgs);
    } catch (err) {
      return buildFailClosedError(spec, err instanceof Error ? err.message : String(err), {
        code: "INVALID_ARGUMENTS",
      });
    }

    let fetchImpl: typeof globalThis.fetch;
    try {
      ({ fetchImpl } = await this.resolveFetch());
    } catch (err) {
      return buildFailClosedError(spec, err instanceof Error ? err.message : String(err), {
        code: "PAYMENT_SETUP_ERROR",
      });
    }

    const url = this.baseUrl + spec.path + (this.freeTier ? "?free=1" : "");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "viper402-agentkit/" + PACKAGE_VERSION,
    };
    if (this.freeTier) {
      headers["X-Viper402-Free-Tier"] = "1";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const res = await fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(parsed),
        signal: controller.signal,
      });

      const text = await res.text();
      let json: unknown = null;
      if (text) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }

      if (!res.ok) {
        const extra: Record<string, unknown> = { status: res.status };
        if (res.status === 402) {
          extra.code = "PAYMENT_REQUIRED";
          extra.hint =
            "This Viper402 route costs " +
            spec.priceUsd +
            " USDC via x402 V2. Set EVM_PRIVATE_KEY (Base USDC) or SOLANA_PRIVATE_KEY (Solana USDC), or pass { free: true } for the rate-limited free tier.";
        }
        if (json && typeof json === "object") {
          extra.details = json;
        }
        const msg =
          json && typeof json === "object" && typeof (json as Record<string, unknown>).error === "string"
            ? String((json as Record<string, unknown>).error)
            : "HTTP " + res.status + " from Viper402 API";
        return buildFailClosedError(spec, msg, extra);
      }

      if (!json || typeof json !== "object") {
        return buildFailClosedError(spec, "Non-JSON response from Viper402 API", {
          status: res.status,
        });
      }

      const { decision, blocked } = classifyResponse(json);
      return JSON.stringify({
        ...(json as Record<string, unknown>),
        decision,
        blocked,
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.name === "AbortError"
          ? "Viper402 API request timed out after " + this.timeoutMs + "ms"
          : err instanceof Error
            ? err.message
            : String(err);
      return buildFailClosedError(spec, msg, { code: "NETWORK_ERROR" });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Returns all 10 Viper402 Solana + Base safety actions bound to this provider instance. */
  override getActions(_walletProvider?: WalletProvider): Action[] {
    return VIPER402_ACTION_SPECS.map((spec) => ({
      name: spec.name,
      description: spec.description,
      schema: spec.schema,
      invoke: (args: unknown) => this.invokeSpec(spec, args),
    }));
  }
}

/**
 * Create a Coinbase AgentKit ActionProvider for all 10 Viper402 Solana + Base pre-trade safety routes.
 */
export function viper402ActionProvider(
  options: Viper402ActionProviderOptions = {},
): Viper402ActionProvider {
  return new Viper402ActionProvider(options);
}

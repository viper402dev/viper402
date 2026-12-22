import type { Action, Plugin, SolanaAgentKit } from "solana-agent-kit";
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
  VIPER402_ACTIONS,
  VIPER402_ACTION_SPECS,
  VIPER402_ENDPOINTS,
  type SolanaBatchPreflightInput,
  type SolanaBuildSafeSwapInput,
  type SolanaHolderRiskInput,
  type SolanaPreflightInput,
  type SolanaSimulateTxInput,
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
  solanaBatchPreflightSchema,
  solanaBuildSafeSwapSchema,
  solanaHolderRiskSchema,
  solanaPreflightSchema,
  solanaSimulateTxSchema,
  type SolanaBatchPreflightInput,
  type SolanaBuildSafeSwapInput,
  type SolanaHolderRiskInput,
  type SolanaPreflightInput,
  type SolanaSimulateTxInput,
  type Viper402ActionName,
  type Viper402ActionSpec,
} from "./schemas.js";

export const DEFAULT_BASE_URL = "https://api.viper402.dev";
export const PACKAGE_VERSION = "0.1.0";

export type Decision = "PROCEED" | "PROCEED_WITH_CAUTION" | "REFUSE";

export interface Viper402ActionResult extends Record<string, unknown> {
  status: "success" | "blocked" | "error";
  decision: Decision;
  blocked: boolean;
  verdict?: string;
  error?: string;
}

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

export interface Viper402PluginOptions {
  /** Base API URL (default: https://api.viper402.dev). */
  baseUrl?: string;
  /** Solana 64-byte secret key (base58 or JSON byte array) for x402 Solana USDC payments (falls back to SOLANA_PRIVATE_KEY). */
  solanaPrivateKey?: string;
  /** Base EVM 32-byte hex private key for x402 Base USDC payments (falls back to EVM_PRIVATE_KEY / BASE_PRIVATE_KEY). */
  evmPrivateKey?: string;
  /** Optional Solana RPC URL for SVM payment signing (falls back to SOLANA_RPC_URL). */
  solanaRpcUrl?: string;
  /** Preferred x402 payment rail when both keys are configured ("solana" | "base"). Falls back to VIPER402_NETWORK. */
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

export interface Viper402Methods {
  viper402Preflight(input: SolanaPreflightInput): Promise<Viper402ActionResult>;
  viper402BatchPreflight(input: SolanaBatchPreflightInput): Promise<Viper402ActionResult>;
  viper402HolderRisk(input: SolanaHolderRiskInput): Promise<Viper402ActionResult>;
  viper402SimulateTx(input: SolanaSimulateTxInput): Promise<Viper402ActionResult>;
  viper402BuildSafeSwap(input: SolanaBuildSafeSwapInput): Promise<Viper402ActionResult>;
}

export interface Viper402PluginInstance extends Plugin {
  readonly name: "viper402";
  readonly baseUrl: string;
  readonly freeTier: boolean;
  methods: Viper402Methods;
  actions: Action[];
  initialize(agent: SolanaAgentKit): void;
  getPaymentSetup(): Promise<PaymentSetup>;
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
  // Build-safe-swap success shape: { swapTransactionBase64 }
  if (typeof obj.swapTransactionBase64 === "string") {
    return { decision: "PROCEED", blocked: false };
  }
  return { decision: "REFUSE", blocked: true };
}

function buildFailClosedError(
  spec: Viper402ActionSpec,
  error: string,
  extra: Record<string, unknown> = {},
): Viper402ActionResult {
  return {
    status: "error",
    action: spec.name,
    endpoint: "POST " + spec.path,
    verdict: "ERROR",
    decision: "REFUSE",
    blocked: true,
    error,
    ...extra,
  };
}

function getAgentWalletPublicKey(agent: SolanaAgentKit | null): string | undefined {
  try {
    const pk = agent?.wallet?.publicKey;
    if (pk && typeof pk.toBase58 === "function") {
      return pk.toBase58();
    }
  } catch {
    // Ignore wallet read errors; schema validation will handle missing key.
  }
  return undefined;
}

/**
 * Create a SendAI Solana Agent Kit v2 Plugin wrapping all 5 Solana Viper402 pre-trade safety routes.
 *
 * Compatible with `solana-agent-kit` v2 (`agent.use(createViper402Plugin(...))`).
 * Supports dual-rail Solana/Base USDC x402 V2 payments, automatic free-tier fallback when no key is
 * configured, and fail-closed `decision: "REFUSE"` on `BLOCK` verdicts or any error.
 */
export function createViper402Plugin(
  options: Viper402PluginOptions = {},
): Viper402PluginInstance {
  const env = options.env ?? (typeof process !== "undefined" ? process.env : {});
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 30_000;

  const hasSolKey = resolveSolanaKey({ solanaPrivateKey: options.solanaPrivateKey, env }) !== null;
  const hasEvmKey = resolveEvmKey({ evmPrivateKey: options.evmPrivateKey, env }) !== null;
  const hasAnyKey = hasSolKey || hasEvmKey;

  const freeTier = options.free !== undefined ? options.free : !hasAnyKey && !options.fetch;

  let boundAgent: SolanaAgentKit | null = null;
  let fetchPromise: Promise<{ fetchImpl: typeof globalThis.fetch; setup: PaymentSetup }> | null = null;

  function resolveFetch(): Promise<{ fetchImpl: typeof globalThis.fetch; setup: PaymentSetup }> {
    if (!fetchPromise) {
      if (freeTier) {
        const baseFetch = options.fetch ?? globalThis.fetch;
        fetchPromise = Promise.resolve({
          fetchImpl: baseFetch,
          setup: {
            client: null,
            rails: [],
            solanaPayer: null,
            evmPayer: null,
            maxAtomicUsdc: DEFAULT_MAX_ATOMIC_USDC,
          },
        });
      } else {
        fetchPromise = createPaidFetch({
          solanaPrivateKey: options.solanaPrivateKey,
          evmPrivateKey: options.evmPrivateKey,
          solanaRpcUrl: options.solanaRpcUrl,
          preferredNetwork: options.preferredNetwork,
          maxPriceUsd: options.maxPriceUsd,
          maxAtomicUsdc: options.maxAtomicUsdc,
          env,
          baseFetch: options.fetch,
        });
      }
    }
    return fetchPromise;
  }

  async function invokeSpec(
    spec: Viper402ActionSpec,
    rawArgs: unknown,
    agentOverride?: SolanaAgentKit | null,
  ): Promise<Viper402ActionResult> {
    let inputToValidate: unknown = rawArgs;
    if (spec.name === "viper402BuildSafeSwap" && rawArgs && typeof rawArgs === "object") {
      const obj = rawArgs as Record<string, unknown>;
      if (!obj.userPublicKey) {
        const fallbackPk = getAgentWalletPublicKey(agentOverride ?? boundAgent);
        if (fallbackPk) {
          inputToValidate = { ...obj, userPublicKey: fallbackPk };
        }
      }
    }

    let parsed: Record<string, unknown>;
    try {
      parsed = spec.schema.parse(inputToValidate) as Record<string, unknown>;
    } catch (err) {
      return buildFailClosedError(spec, err instanceof Error ? err.message : String(err), {
        code: "INVALID_ARGUMENTS",
      });
    }

    if (spec.name === "viper402BuildSafeSwap" && !parsed.userPublicKey) {
      return buildFailClosedError(
        spec,
        "userPublicKey is required when no SolanaAgentKit wallet is attached",
        { code: "INVALID_ARGUMENTS" },
      );
    }

    let fetchImpl: typeof globalThis.fetch;
    try {
      ({ fetchImpl } = await resolveFetch());
    } catch (err) {
      return buildFailClosedError(spec, err instanceof Error ? err.message : String(err), {
        code: "PAYMENT_SETUP_ERROR",
      });
    }

    const url = baseUrl + spec.path + (freeTier ? "?free=1" : "");
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": "viper402-solana-agent-kit/" + PACKAGE_VERSION,
    };
    if (freeTier) {
      headers["X-Viper402-Free-Tier"] = "1";
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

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
        const extra: Record<string, unknown> = { statusCode: res.status };
        if (res.status === 402) {
          extra.code = "PAYMENT_REQUIRED";
          extra.hint =
            "This Viper402 route costs " +
            spec.priceUsd +
            " USDC via x402 V2. Set SOLANA_PRIVATE_KEY (Solana USDC) or EVM_PRIVATE_KEY (Base USDC), or pass { free: true } for the rate-limited free tier.";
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
          statusCode: res.status,
        });
      }

      const { decision, blocked } = classifyResponse(json);
      return {
        ...(json as Record<string, unknown>),
        status: decision === "REFUSE" ? "blocked" : "success",
        decision,
        blocked,
      };
    } catch (err) {
      const msg =
        err instanceof Error && err.name === "AbortError"
          ? "Viper402 API request timed out after " + timeoutMs + "ms"
          : err instanceof Error
            ? err.message
            : String(err);
      return buildFailClosedError(spec, msg, { code: "NETWORK_ERROR" });
    } finally {
      clearTimeout(timer);
    }
  }

  const specByName = Object.fromEntries(
    VIPER402_ACTION_SPECS.map((s) => [s.name, s]),
  ) as Record<Viper402ActionName, Viper402ActionSpec>;

  const methods: Viper402Methods = {
    viper402Preflight(input: SolanaPreflightInput) {
      return invokeSpec(specByName.viper402Preflight, input);
    },
    viper402BatchPreflight(input: SolanaBatchPreflightInput) {
      return invokeSpec(specByName.viper402BatchPreflight, input);
    },
    viper402HolderRisk(input: SolanaHolderRiskInput) {
      return invokeSpec(specByName.viper402HolderRisk, input);
    },
    viper402SimulateTx(input: SolanaSimulateTxInput) {
      return invokeSpec(specByName.viper402SimulateTx, input);
    },
    viper402BuildSafeSwap(input: SolanaBuildSafeSwapInput) {
      return invokeSpec(specByName.viper402BuildSafeSwap, input);
    },
  };

  const actions: Action[] = VIPER402_ACTION_SPECS.map((spec) => ({
    name: spec.actionId,
    similes: [...spec.similes],
    description: spec.description,
    examples: spec.examples,
    schema: spec.schema,
    handler: (agent: SolanaAgentKit, input: Record<string, unknown>) =>
      invokeSpec(spec, input, agent),
  }));

  return {
    name: "viper402",
    baseUrl,
    freeTier,
    methods,
    actions,
    initialize(agent: SolanaAgentKit) {
      boundAgent = agent;
    },
    async getPaymentSetup(): Promise<PaymentSetup> {
      const { setup } = await resolveFetch();
      return setup;
    },
  };
}

/**
 * Default pre-configured Viper402 plugin instance for zero-boilerplate `agent.use(Viper402Plugin)`.
 * Reads `SOLANA_PRIVATE_KEY` / `EVM_PRIVATE_KEY` from `process.env`, or automatically falls back
 * to the rate-limited Viper402 free tier when no key is set.
 */
export const Viper402Plugin: Viper402PluginInstance = createViper402Plugin();
export default Viper402Plugin;

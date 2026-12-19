import "reflect-metadata";
import { PluginBase, Tool, createToolParameters, type Chain } from "@goat-sdk/core";
import { Viper402Client } from "viper402-sdk";
import { createViper402Tools, type Viper402Tool } from "viper402-sdk/tools";
import { z } from "zod";

/**
 * The 10 Viper402 tools, 5 on Solana and the same 5 on Base (1:1 parity), in SDK order.
 */
export const VIPER402_TOOLS = [
  "viper402_preflight",
  "viper402_batch_preflight",
  "viper402_holder_risk",
  "viper402_simulate_tx",
  "viper402_build_safe_swap",
  "viper402_base_preflight_token",
  "viper402_base_batch_preflight_tokens",
  "viper402_base_holder_risk",
  "viper402_base_simulate_tx",
  "viper402_base_build_safe_swap",
] as const;

export type Viper402ToolName = (typeof VIPER402_TOOLS)[number];

/** Maps each GOAT tool to the HTTP endpoint it calls. */
export const VIPER402_ENDPOINTS: Record<Viper402ToolName, string> = {
  viper402_preflight: "POST /v1/preflight",
  viper402_batch_preflight: "POST /v1/batch-preflight",
  viper402_holder_risk: "POST /v1/holder-risk",
  viper402_simulate_tx: "POST /v1/simulate-tx",
  viper402_build_safe_swap: "POST /v1/build-safe-swap",
  viper402_base_preflight_token: "POST /v1/base/preflight",
  viper402_base_batch_preflight_tokens: "POST /v1/base/batch-preflight",
  viper402_base_holder_risk: "POST /v1/base/holder-risk",
  viper402_base_simulate_tx: "POST /v1/base/simulate-tx",
  viper402_base_build_safe_swap: "POST /v1/base/build-safe-swap",
};

export type Decision = "PROCEED" | "PROCEED_WITH_CAUTION" | "REFUSE";

/** SAFE -> proceed, CAUTION -> proceed only with explicit confirmation, BLOCK / anything else -> refuse. */
export function decide(verdict: string | null | undefined): Decision {
  if (verdict === "SAFE") return "PROCEED";
  if (verdict === "CAUTION") return "PROCEED_WITH_CAUTION";
  return "REFUSE";
}

type JsonSchema = Record<string, any>;
type Params = Record<string, any>;

/**
 * Converts the small JSON Schema subset used by viper402-sdk/tools (objects, strings with
 * pattern, numbers / integers with bounds, enums, arrays) into a zod schema, so each GOAT
 * tool validates its arguments exactly like the SDK tool definition describes them.
 */
export function jsonSchemaToZod(schema: JsonSchema): z.ZodTypeAny {
  let out: z.ZodTypeAny;
  if (Array.isArray(schema.enum)) {
    out = z.enum(schema.enum as [string, ...string[]]);
  } else if (schema.type === "object") {
    const required: string[] = schema.required ?? [];
    const shape: Record<string, z.ZodTypeAny> = {};
    for (const [key, prop] of Object.entries<JsonSchema>(schema.properties ?? {})) {
      const field = jsonSchemaToZod(prop);
      shape[key] = required.includes(key) ? field : field.optional();
    }
    const obj = z.object(shape);
    out = schema.additionalProperties === false ? obj.strict() : obj;
  } else if (schema.type === "array") {
    let arr = z.array(jsonSchemaToZod(schema.items ?? {}));
    if (typeof schema.minItems === "number") arr = arr.min(schema.minItems);
    if (typeof schema.maxItems === "number") arr = arr.max(schema.maxItems);
    out = arr;
  } else if (schema.type === "string") {
    let s = z.string();
    if (schema.pattern) {
      s = s.regex(new RegExp(schema.pattern), schema.description ? "must match: " + schema.description : undefined);
    }
    out = s;
  } else if (schema.type === "number" || schema.type === "integer") {
    let n = z.number();
    if (schema.type === "integer") n = n.int();
    if (typeof schema.minimum === "number") n = n.min(schema.minimum);
    if (typeof schema.exclusiveMinimum === "number") n = n.gt(schema.exclusiveMinimum);
    if (typeof schema.maximum === "number") n = n.max(schema.maximum);
    out = n;
  } else if (schema.type === "boolean") {
    out = z.boolean();
  } else {
    out = z.any();
  }
  return schema.description ? out.describe(schema.description) : out;
}

function hint(name: string): string {
  if (name.endsWith("simulate_tx")) return " Call this BEFORE signing any transaction and never sign when the verdict is BLOCK.";
  if (name.endsWith("build_safe_swap")) return " Returns unsigned transaction(s) only; the agent wallet signs and sends them itself.";
  return " Call this BEFORE any swap or token purchase and follow the returned decision.";
}

function describeError(err: unknown): string {
  const issues = (err as { issues?: { message?: string }[] })?.issues;
  if (Array.isArray(issues) && issues.length) return issues.map((i) => i.message).join("; ");
  return err instanceof Error ? err.message : String(err);
}

/**
 * Shared behavior of every Viper402 GOAT tool: validate the arguments against the SDK schema,
 * call the API, and add a "decision" next to the verdict. Fails closed: if anything errors,
 * the result is verdict "ERROR" and decision "REFUSE".
 */
async function runTool(tool: Viper402Tool, schema: z.ZodTypeAny, parameters: unknown): Promise<Params> {
  try {
    const parsed = schema.safeParse(parameters ?? {});
    if (!parsed.success) throw parsed.error;
    const result = (await tool.execute(parsed.data)) as Params;
    if (result && typeof result === "object" && typeof result.verdict === "string" && result.decision == null) {
      return { ...result, decision: decide(result.verdict) };
    }
    return result;
  } catch (err) {
    return { tool: tool.name, verdict: "ERROR", decision: "REFUSE", error: describeError(err) };
  }
}

// GOAT reads each @Tool method's parameter schema from a class created with createToolParameters().
// The schemas come from the framework-neutral definitions in viper402-sdk/tools.
const sdkTools = new Map<string, Viper402Tool>(
  createViper402Tools(new Viper402Client({ freeTier: true })).map((t) => [t.name, t]),
);
function sdkSchema(name: Viper402ToolName): z.ZodTypeAny {
  const t = sdkTools.get(name);
  if (!t) throw new Error("viper402-sdk did not expose " + name + " (viper402-sdk >= 0.5.0 is required)");
  return jsonSchemaToZod(t.parameters as JsonSchema);
}

class PreflightParameters extends createToolParameters(sdkSchema("viper402_preflight")) {}
class BatchPreflightParameters extends createToolParameters(sdkSchema("viper402_batch_preflight")) {}
class HolderRiskParameters extends createToolParameters(sdkSchema("viper402_holder_risk")) {}
class SimulateTxParameters extends createToolParameters(sdkSchema("viper402_simulate_tx")) {}
class BuildSafeSwapParameters extends createToolParameters(sdkSchema("viper402_build_safe_swap")) {}
class BasePreflightParameters extends createToolParameters(sdkSchema("viper402_base_preflight_token")) {}
class BaseBatchPreflightParameters extends createToolParameters(sdkSchema("viper402_base_batch_preflight_tokens")) {}
class BaseHolderRiskParameters extends createToolParameters(sdkSchema("viper402_base_holder_risk")) {}
class BaseSimulateTxParameters extends createToolParameters(sdkSchema("viper402_base_simulate_tx")) {}
class BaseBuildSafeSwapParameters extends createToolParameters(sdkSchema("viper402_base_build_safe_swap")) {}

const DESCRIPTIONS = Object.fromEntries(
  VIPER402_TOOLS.map((n) => [n, (sdkTools.get(n)?.description ?? "") + hint(n)]),
) as Record<Viper402ToolName, string>;

/**
 * GOAT tool provider: one @Tool method per Viper402 tool, bound to a Viper402 client.
 */
export class Viper402Service {
  private readonly tools: Map<string, Viper402Tool>;
  private readonly schemas: Map<string, z.ZodTypeAny>;

  constructor(client: Viper402Client) {
    const tools = createViper402Tools(client);
    this.tools = new Map(tools.map((t) => [t.name, t]));
    this.schemas = new Map(tools.map((t) => [t.name, jsonSchemaToZod(t.parameters as JsonSchema)]));
  }

  private run(name: Viper402ToolName, parameters: unknown): Promise<Params> {
    return runTool(this.tools.get(name)!, this.schemas.get(name)!, parameters);
  }

  // ---- Solana ----

  @Tool({ name: "viper402_preflight", description: DESCRIPTIONS.viper402_preflight })
  async preflight(parameters: PreflightParameters) {
    return this.run("viper402_preflight", parameters);
  }

  @Tool({ name: "viper402_batch_preflight", description: DESCRIPTIONS.viper402_batch_preflight })
  async batchPreflight(parameters: BatchPreflightParameters) {
    return this.run("viper402_batch_preflight", parameters);
  }

  @Tool({ name: "viper402_holder_risk", description: DESCRIPTIONS.viper402_holder_risk })
  async holderRisk(parameters: HolderRiskParameters) {
    return this.run("viper402_holder_risk", parameters);
  }

  @Tool({ name: "viper402_simulate_tx", description: DESCRIPTIONS.viper402_simulate_tx })
  async simulateTx(parameters: SimulateTxParameters) {
    return this.run("viper402_simulate_tx", parameters);
  }

  @Tool({ name: "viper402_build_safe_swap", description: DESCRIPTIONS.viper402_build_safe_swap })
  async buildSafeSwap(parameters: BuildSafeSwapParameters) {
    return this.run("viper402_build_safe_swap", parameters);
  }

  // ---- Base ----

  @Tool({ name: "viper402_base_preflight_token", description: DESCRIPTIONS.viper402_base_preflight_token })
  async basePreflight(parameters: BasePreflightParameters) {
    return this.run("viper402_base_preflight_token", parameters);
  }

  @Tool({ name: "viper402_base_batch_preflight_tokens", description: DESCRIPTIONS.viper402_base_batch_preflight_tokens })
  async baseBatchPreflight(parameters: BaseBatchPreflightParameters) {
    return this.run("viper402_base_batch_preflight_tokens", parameters);
  }

  @Tool({ name: "viper402_base_holder_risk", description: DESCRIPTIONS.viper402_base_holder_risk })
  async baseHolderRisk(parameters: BaseHolderRiskParameters) {
    return this.run("viper402_base_holder_risk", parameters);
  }

  @Tool({ name: "viper402_base_simulate_tx", description: DESCRIPTIONS.viper402_base_simulate_tx })
  async baseSimulateTx(parameters: BaseSimulateTxParameters) {
    return this.run("viper402_base_simulate_tx", parameters);
  }

  @Tool({ name: "viper402_base_build_safe_swap", description: DESCRIPTIONS.viper402_base_build_safe_swap })
  async baseBuildSafeSwap(parameters: BaseBuildSafeSwapParameters) {
    return this.run("viper402_base_build_safe_swap", parameters);
  }
}

/**
 * GOAT SDK plugin that registers all 10 Viper402 tools (Solana + Base, 1:1 parity).
 *
 * Each tool reuses the framework-neutral tool definition from viper402-sdk/tools
 * (name, description, JSON Schema parameters), so the agent sees the same guidance
 * as in the Coinbase AgentKit / Solana Agent Kit / Vercel AI SDK / LangChain / ElizaOS examples.
 *
 * The default client uses the Viper402 free tier (X-Viper402-Free-Tier: 1, 15 calls/day/IP),
 * so no x402 payment and no wallet are involved. Pass a client built with a payment-wrapped
 * fetch to pay per call in USDC instead.
 *
 * Usage:
 *   const tools = await getTools({ wallet, plugins: [viper402()] });
 */
export class Viper402Plugin extends PluginBase {
  constructor(client: Viper402Client = new Viper402Client({ freeTier: true })) {
    super("viper402", [new Viper402Service(client)]);
  }

  /** Viper402 covers Solana and Base (an EVM chain); the tools themselves are plain HTTP calls. */
  supportsChain(chain: Chain): boolean {
    return chain.type === "solana" || chain.type === "evm";
  }
}

export function viper402(client?: Viper402Client): Viper402Plugin {
  return new Viper402Plugin(client);
}

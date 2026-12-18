import "reflect-metadata";
import { customActionProvider, type CustomActionProvider } from "@coinbase/agentkit";
import { Viper402Client } from "viper402-sdk";
import { createViper402Tools, type Viper402Tool } from "viper402-sdk/tools";
import { z } from "zod";

/**
 * The 10 Viper402 tools, 5 on Solana and the same 5 on Base (1:1 parity), in SDK order.
 */
export const VIPER402_ACTIONS = [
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

export type Viper402ActionName = (typeof VIPER402_ACTIONS)[number];

/** Kept for backwards compatibility with the earlier Base-only example. */
export const BASE_PREFLIGHT_ACTION = "viper402_base_preflight_token";

/** Maps each action to the HTTP endpoint it calls. */
export const VIPER402_ENDPOINTS: Record<Viper402ActionName, string> = {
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

type JsonSchema = Record<string, any>;

/**
 * Converts the small JSON Schema subset used by viper402-sdk/tools (objects, strings with
 * pattern, numbers / integers with bounds, enums, arrays) into a zod schema, so each AgentKit
 * action validates its arguments exactly like the SDK tool definition describes them.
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
    if (schema.pattern) s = s.regex(new RegExp(schema.pattern));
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

/**
 * Registers all 10 Viper402 tools (Solana + Base, 1:1 parity) as AgentKit actions through
 * AgentKit's customActionProvider.
 *
 * Each action reuses the framework-neutral tool definition from viper402-sdk/tools
 * (name, description, JSON Schema parameters, execute), so the agent sees the same guidance
 * as in the Solana Agent Kit / Vercel AI SDK / LangChain / ElizaOS adapters.
 *
 * The default client uses the Viper402 free tier (X-Viper402-Free-Tier: 1, 15 calls/day/IP),
 * so no x402 payment and no wallet are involved. Pass a client built with a payment-wrapped
 * fetch to pay per call in USDC instead.
 *
 * Every action fails closed: if the call errors, it returns verdict "ERROR" and decision "REFUSE".
 */
export function viper402ActionProvider(
  client: Viper402Client = new Viper402Client({ freeTier: true }),
): CustomActionProvider<any> {
  const tools = createViper402Tools(client);
  const byName = new Map<string, Viper402Tool>(tools.map((t) => [t.name, t]));
  const missing = VIPER402_ACTIONS.filter((n) => !byName.has(n));
  if (missing.length) {
    throw new Error("viper402-sdk did not expose: " + missing.join(", ") + " (viper402-sdk >= 0.5.0 is required)");
  }

  return customActionProvider<any>(
    VIPER402_ACTIONS.map((name) => {
      const tool = byName.get(name)!;
      return {
        name,
        description: tool.description + hint(name),
        schema: jsonSchemaToZod(tool.parameters as JsonSchema),
        // One argument => AgentKit treats this as a wallet-less action.
        invoke: async (args: Record<string, unknown>): Promise<string> => {
          try {
            const result = await tool.execute(args);
            return JSON.stringify(result);
          } catch (err) {
            return JSON.stringify({
              tool: name,
              verdict: "ERROR",
              decision: "REFUSE",
              error: err instanceof Error ? err.message : String(err),
            });
          }
        },
      };
    }),
  );
}

/** SAFE -> proceed, CAUTION -> proceed only with explicit confirmation, BLOCK / anything else -> refuse. */
export function decide(verdict: string | null | undefined): "PROCEED" | "PROCEED_WITH_CAUTION" | "REFUSE" {
  if (verdict === "SAFE") return "PROCEED";
  if (verdict === "CAUTION") return "PROCEED_WITH_CAUTION";
  return "REFUSE";
}

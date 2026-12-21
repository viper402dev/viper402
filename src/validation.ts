import { ZodError } from "zod";
import { PreflightRequest } from "./services/preflight.js";
import { BatchPreflightRequest } from "./services/batchPreflight.js";
import { HolderRiskRequest } from "./services/holderRisk.js";
import { SimulateTxRequest } from "./services/simulateTx.js";
import { BuildSafeSwapRequest } from "./services/swapBuilder.js";
import { BaseBatchPreflightRequest } from "./services/baseBatchPreflight.js";
import { BaseSwapRequest } from "./services/baseSwapBuilder.js";
import { EVM_ADDRESS_RE } from "./services/basePreflight.js";

/** A 400 error body, shaped like the route handler's own validation error for the same input. */
export type ValidationFailure = Record<string, unknown>;

const zodFailure = (e: unknown): ValidationFailure | null =>
  e instanceof ZodError ? { error: "INVALID_REQUEST", issues: e.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } : null;

function zodCheck(schema: { parse(v: unknown): unknown }) {
  return (body: unknown): ValidationFailure | null => {
    try {
      schema.parse(body);
      return null;
    } catch (e) {
      const f = zodFailure(e);
      if (f) return f;
      throw e;
    }
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Mirrors runBasePreflight's input checks (address | token, optional amountUsd). */
function checkBasePreflight(body: unknown): ValidationFailure | null {
  const b = isObj(body) ? body : {};
  const raw = typeof b.address === "string" ? b.address : typeof b.token === "string" ? b.token : "";
  if (!EVM_ADDRESS_RE.test(raw.trim())) return { error: "INVALID_ADDRESS", message: "address must be a 0x-prefixed 40-hex-character Base (EVM) token contract address." };
  if (b.amountUsd !== undefined && b.amountUsd !== null) {
    const a = Number(b.amountUsd);
    if (!Number.isFinite(a) || a <= 0 || a > 1e9) return { error: "INVALID_AMOUNT", message: "amountUsd must be a positive number." };
  }
  return null;
}

/** Mirrors runBaseHolderRisk's input checks. */
function checkBaseHolderRisk(body: unknown): ValidationFailure | null {
  if (!isObj(body)) return { error: "INVALID_REQUEST", message: "request body must be a JSON object with an address field" };
  const rawAddr = body.address;
  if (typeof rawAddr !== "string" || !EVM_ADDRESS_RE.test(rawAddr.trim())) return { error: "INVALID_ADDRESS", message: "address must be a 0x-prefixed 40-hex Base EVM address" };
  return null;
}

/**
 * Mirrors runBaseSimulateTx's required-field checks (body object, from, to). Optional-field checks are left
 * to the handler, which answers 400 (never settled) for invalid input.
 */
function checkBaseSimulateTx(body: unknown): ValidationFailure | null {
  if (!isObj(body)) return { error: "INVALID_REQUEST", message: "request body must be a JSON object" };
  if (typeof body.from !== "string" || !EVM_ADDRESS_RE.test(body.from.trim())) return { error: "INVALID_ADDRESS", message: "from must be a 0x-prefixed 40-hex EVM address" };
  if (typeof body.to !== "string" || !EVM_ADDRESS_RE.test(body.to.trim())) return { error: "INVALID_ADDRESS", message: "to must be a 0x-prefixed 40-hex EVM address" };
  return null;
}

/** Per paid POST route: returns a 400 body when the parsed JSON body is invalid, else null. */
export const PAID_ROUTE_VALIDATORS: Record<string, (body: unknown) => ValidationFailure | null> = {
  "/v1/preflight": zodCheck(PreflightRequest),
  "/v1/batch-preflight": zodCheck(BatchPreflightRequest),
  "/v1/holder-risk": zodCheck(HolderRiskRequest),
  "/v1/simulate-tx": zodCheck(SimulateTxRequest),
  "/v1/build-safe-swap": zodCheck(BuildSafeSwapRequest),
  "/v1/base/preflight": checkBasePreflight,
  "/v1/base/batch-preflight": zodCheck(BaseBatchPreflightRequest),
  "/v1/base/holder-risk": checkBaseHolderRisk,
  "/v1/base/simulate-tx": checkBaseSimulateTx,
  "/v1/base/build-safe-swap": zodCheck(BaseSwapRequest),
};

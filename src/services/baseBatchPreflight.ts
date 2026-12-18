/**
 * POST /v1/base/batch-preflight: Batch Base (eip155:8453) ERC-20 pre-trade safety preflight
 * for up to 10 token addresses in one call. Mirrors Solana /v1/batch-preflight.
 */
import { z } from "zod";
import type { Config } from "../config.js";
import { EVM_ADDRESS_RE, runBasePreflight, type BasePreflightReport } from "./basePreflight.js";
import { UpstreamError } from "./upstream.js";

export const BASE_BATCH_MAX_ADDRESSES = 10;
const BASE_BATCH_CONCURRENCY = 3;

export const BaseBatchPreflightRequest = z
  .object({
    addresses: z
      .array(z.string().trim().regex(EVM_ADDRESS_RE, "each address must be a 0x-prefixed 40-hex EVM address"))
      .min(1, "addresses must contain at least 1 address"),
    amountUsd: z.number().positive().max(10_000_000).optional().default(100),
    side: z.enum(["buy", "sell"]).optional().default("buy"),
  })
  .strict()
  .transform((v) => ({ ...v, addresses: [...new Set(v.addresses.map((a) => a.toLowerCase()))] }))
  .refine((v) => v.addresses.length <= BASE_BATCH_MAX_ADDRESSES, {
    message: "at most " + BASE_BATCH_MAX_ADDRESSES + " unique addresses per batch",
    path: ["addresses"],
  });

export type BaseBatchPreflightInput = z.input<typeof BaseBatchPreflightRequest>;

export interface BaseBatchPreflightError {
  address: string;
  verdict: "ERROR";
  error: string;
  message: string;
}

export type BaseBatchItem = BasePreflightReport | BaseBatchPreflightError;

export interface BaseBatchPreflightResult {
  chain: "base";
  count: number;
  safeCount: number;
  cautionCount: number;
  blockCount: number;
  errorCount: number;
  amountUsd: number;
  side: "buy" | "sell";
  results: BaseBatchItem[];
  latencyMs: number;
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

export async function runBaseBatchPreflight(cfg: Config, input: unknown): Promise<BaseBatchPreflightResult> {
  const started = performance.now();
  const req = BaseBatchPreflightRequest.parse(input);
  const results = await mapLimit<string, BaseBatchItem>(req.addresses, BASE_BATCH_CONCURRENCY, async (address) => {
    try {
      return await runBasePreflight(cfg, { address, amountUsd: req.amountUsd, side: req.side });
    } catch (e) {
      const err = e as Error;
      const code = e instanceof UpstreamError ? "UPSTREAM_ERROR" : "PREFLIGHT_FAILED";
      console.warn("[base-batch-preflight]", address, err.message?.slice(0, 200));
      return { address, verdict: "ERROR", error: code, message: (err.message ?? "unknown error").slice(0, 200) };
    }
  });

  const count = (v: string) => results.filter((r) => r.verdict === v).length;
  const errorCount = count("ERROR");
  if (errorCount === results.length) {
    throw new UpstreamError("base-batch-preflight", "all " + results.length + " token preflights failed", 502);
  }

  return {
    chain: "base",
    count: results.length,
    safeCount: count("SAFE"),
    cautionCount: count("CAUTION"),
    blockCount: count("BLOCK"),
    errorCount,
    amountUsd: req.amountUsd,
    side: req.side,
    results,
    latencyMs: Math.round(performance.now() - started),
  };
}

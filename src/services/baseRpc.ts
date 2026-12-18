/**
 * Shared Base (eip155:8453) JSON-RPC helper for eth_call, eth_getCode, batch RPC and eth_simulateV1.
 * Uses base-rpc.publicnode.com as primary and mainnet.base.org as fallback, or cfg.baseRpcUrl first
 * when a custom BASE_RPC_URL is configured.
 */
import type { Config } from "../config.js";
import { UpstreamError } from "./upstream.js";

export const BASE_RPC_PUBLICNODE = "https://base-rpc.publicnode.com";
export const BASE_RPC_MAINNET = "https://mainnet.base.org";
export const NATIVE_ETH_SENTINEL = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";

export const TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
export const APPROVAL_TOPIC = "0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925";
export const APPROVAL_FOR_ALL_TOPIC = "0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31";

export function resolveBaseRpcs(cfg: Config): string[] {
  const configured = cfg.baseRpcUrl?.trim().replace(/\/+$/, "");
  const out: string[] = [];
  if (configured && configured !== BASE_RPC_PUBLICNODE && configured !== BASE_RPC_MAINNET) {
    out.push(configured);
  }
  out.push(BASE_RPC_PUBLICNODE, BASE_RPC_MAINNET);
  return [...new Set(out)];
}

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return "rpc"; }
}

export async function baseRpcCall<T>(
  cfg: Config,
  method: string,
  params: unknown[],
  timeoutMs = 4500,
): Promise<{ result: T; rpcHost: string }> {
  const rpcs = resolveBaseRpcs(cfg);
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method, params });
  let lastErr: unknown = null;
  for (const url of rpcs) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        lastErr = new UpstreamError("base-rpc:" + method, "HTTP " + res.status, res.status);
        continue;
      }
      const json = (await res.json()) as { result?: T; error?: { code?: number; message?: string; data?: string } };
      if (json.error) {
        // Method unsupported / rate limited -> try fallback RPC
        const msg = json.error.message ?? "RPC error";
        const code = json.error.code;
        if (code === -32601 || code === -32005 || code === 429 || /rate limit|method not found|not supported/i.test(msg)) {
          lastErr = new UpstreamError("base-rpc:" + method, msg, code);
          continue;
        }
        throw new UpstreamError("base-rpc:" + method, msg + (json.error.data ? " (" + json.error.data.slice(0, 140) + ")" : ""), code);
      }
      return { result: json.result as T, rpcHost: hostOf(url) };
    } catch (e) {
      if (e instanceof UpstreamError && e.status !== undefined && e.status < 0 && e.status !== -32601 && e.status !== -32005) {
        throw e;
      }
      lastErr = e;
    }
  }
  if (lastErr instanceof UpstreamError) throw lastErr;
  throw new UpstreamError("base-rpc:" + method, lastErr instanceof Error ? lastErr.message : "all Base RPCs failed", 502);
}

export async function baseRpcBatch(
  cfg: Config,
  calls: { id: number; method: string; params: unknown[] }[],
  timeoutMs = 4000,
): Promise<{ responses: Map<number, { result?: unknown; error?: { code?: number; message?: string } }>; rpcHost: string }> {
  if (calls.length === 0) return { responses: new Map(), rpcHost: "" };
  const rpcs = resolveBaseRpcs(cfg);
  const body = JSON.stringify(calls.map((c) => ({ jsonrpc: "2.0", id: c.id, method: c.method, params: c.params })));
  let lastErr: unknown = null;
  for (const url of rpcs) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        lastErr = new UpstreamError("base-rpc:batch", "HTTP " + res.status, res.status);
        continue;
      }
      const arr = await res.json();
      if (!Array.isArray(arr)) {
        lastErr = new UpstreamError("base-rpc:batch", "non-array batch response");
        continue;
      }
      const responses = new Map<number, { result?: unknown; error?: { code?: number; message?: string } }>();
      for (const item of arr as { id?: number; result?: unknown; error?: { code?: number; message?: string } }[]) {
        if (typeof item?.id === "number") responses.set(item.id, { result: item.result, error: item.error });
      }
      return { responses, rpcHost: hostOf(url) };
    } catch (e) {
      lastErr = e;
    }
  }
  if (lastErr instanceof UpstreamError) throw lastErr;
  throw new UpstreamError("base-rpc:batch", lastErr instanceof Error ? lastErr.message : "all Base RPCs failed", 502);
}

export interface SimCallInput {
  from: string;
  to: string;
  data?: string;
  value?: string;
  gas?: string;
}

export interface SimLog {
  address: string;
  topics: string[];
  data: string;
}

export interface SimCallOutcome {
  status: string;
  success: boolean;
  gasUsed: bigint;
  returnData: string;
  errorMessage: string | null;
  revertReason: string | null;
  logs: SimLog[];
}

interface RawSimCallResult {
  returnData?: string;
  logs?: SimLog[];
  gasUsed?: string;
  status?: string;
  error?: { code?: number; message?: string; data?: string };
}

interface RawSimBlock {
  calls?: RawSimCallResult[];
}

const PANIC_REASONS: Record<number, string> = {
  0x00: "generic compiler panic",
  0x01: "assert() failed",
  0x11: "arithmetic overflow/underflow",
  0x12: "division or modulo by zero",
  0x21: "invalid enum conversion",
  0x22: "incorrectly encoded storage byte array",
  0x31: "pop() on empty array",
  0x32: "array index out of bounds",
  0x41: "out of memory",
  0x51: "zero-initialized function pointer",
};

/** Decode standard Solidity Error(string), Panic(uint256), or custom 4-byte error selector. */
export function decodeRevertReason(hex: string | undefined | null): string | null {
  if (!hex || typeof hex !== "string") return null;
  const clean = hex.startsWith("0x") ? hex.slice(2).toLowerCase() : hex.toLowerCase();
  if (clean.length < 8) return null;
  const sel = clean.slice(0, 8);
  // Error(string): 0x08c379a0
  if (sel === "08c379a0" && clean.length >= 8 + 128) {
    try {
      const offset = Number(BigInt("0x" + clean.slice(8, 72))) * 2;
      const lenPos = 8 + offset;
      const strLen = Number(BigInt("0x" + clean.slice(lenPos, lenPos + 64)));
      const strHex = clean.slice(lenPos + 64, lenPos + 64 + strLen * 2);
      const bytes = new Uint8Array(strHex.length / 2);
      for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(strHex.slice(i * 2, i * 2 + 2), 16);
      const msg = new TextDecoder().decode(bytes).replace(/[\x00-\x1f]+/g, " ").trim();
      return msg || "Error()";
    } catch { /* fall through */ }
  }
  // Panic(uint256): 0x4e487b71
  if (sel === "4e487b71" && clean.length >= 72) {
    try {
      const code = Number(BigInt("0x" + clean.slice(8, 72)));
      return "Panic(0x" + code.toString(16) + "): " + (PANIC_REASONS[code] ?? "unknown panic");
    } catch { /* fall through */ }
  }
  return "custom error 0x" + sel;
}

export async function baseSimulateV1(
  cfg: Config,
  calls: SimCallInput[],
  timeoutMs = 6000,
): Promise<{ rpcHost: string; calls: SimCallOutcome[] }> {
  const formatted = calls.map((c) => ({
    from: c.from,
    to: c.to,
    ...(c.data ? { data: c.data } : {}),
    ...(c.value && c.value !== "0x0" && c.value !== "0x00" ? { value: c.value } : {}),
    ...(c.gas ? { gas: c.gas } : {}),
  }));
  const { result, rpcHost } = await baseRpcCall<RawSimBlock[]>(
    cfg,
    "eth_simulateV1",
    [
      {
        blockStateCalls: [{ calls: formatted }],
        traceTransfers: true,
        validation: false,
      },
      "latest",
    ],
    timeoutMs,
  );
  const rawCalls = Array.isArray(result) && result[0]?.calls ? result[0].calls : [];
  const outcomes: SimCallOutcome[] = rawCalls.map((rc) => {
    const status = rc.status ?? (rc.error ? "0x0" : "0x1");
    const success = status === "0x1" && !rc.error;
    let gasUsed = 0n;
    try { if (rc.gasUsed) gasUsed = BigInt(rc.gasUsed); } catch { /* ignore */ }
    const returnData = rc.returnData ?? "0x";
    const revertData = rc.error?.data ?? (!success && returnData !== "0x" ? returnData : null);
    const revertReason = !success ? (decodeRevertReason(revertData) ?? rc.error?.message ?? "execution reverted") : null;
    return {
      status,
      success,
      gasUsed,
      returnData,
      errorMessage: rc.error?.message ?? null,
      revertReason,
      logs: Array.isArray(rc.logs) ? rc.logs : [],
    };
  });
  return { rpcHost, calls: outcomes };
}

function topicAddress(topic: string | undefined): string | null {
  if (!topic || !/^0x[0-9a-fA-F]{64}$/.test(topic)) return null;
  return ("0x" + topic.slice(26)).toLowerCase();
}

function dataUint256(data: string | undefined): bigint {
  if (!data || !/^0x[0-9a-fA-F]{64,}$/.test(data)) return 0n;
  try { return BigInt("0x" + data.slice(2, 66)); } catch { return 0n; }
}

export interface ParsedTokenDelta {
  token: string;
  deltaRaw: string;
}

export interface ParsedApprovalEvent {
  token: string;
  owner: string;
  spender: string;
  amountRaw: string;
  unlimited: boolean;
  isApprovalForAll?: boolean;
}

export interface ParsedSimTransfer {
  token: string;
  from: string;
  to: string;
  amountRaw: string;
}

export const UNLIMITED_THRESHOLD = (1n << 255n);

export function parseSimLogs(logs: SimLog[], senderLower: string): {
  ethDeltaWei: bigint;
  ethTraceSeen: boolean;
  tokenDeltas: ParsedTokenDelta[];
  approvals: ParsedApprovalEvent[];
  transfers: ParsedSimTransfer[];
} {
  let ethDeltaWei = 0n;
  let ethTraceSeen = false;
  const tokenMap = new Map<string, bigint>();
  const approvals: ParsedApprovalEvent[] = [];
  const transfers: ParsedSimTransfer[] = [];

  for (const log of logs) {
    const t0 = log.topics?.[0]?.toLowerCase();
    const token = (log.address ?? "").toLowerCase();
    if (!t0 || !token) continue;

    if (t0 === TRANSFER_TOPIC && log.topics.length >= 3) {
      const from = topicAddress(log.topics[1]);
      const to = topicAddress(log.topics[2]);
      const val = dataUint256(log.data);
      if (!from || !to) continue;
      if (token === NATIVE_ETH_SENTINEL) {
        ethTraceSeen = true;
        if (from === senderLower) ethDeltaWei -= val;
        if (to === senderLower) ethDeltaWei += val;
      } else {
        transfers.push({ token, from, to, amountRaw: val.toString() });
        if (from === senderLower) tokenMap.set(token, (tokenMap.get(token) ?? 0n) - val);
        if (to === senderLower) tokenMap.set(token, (tokenMap.get(token) ?? 0n) + val);
      }
    } else if (t0 === APPROVAL_TOPIC && log.topics.length >= 3) {
      const owner = topicAddress(log.topics[1]);
      const spender = topicAddress(log.topics[2]);
      const val = dataUint256(log.data);
      if (owner && spender) {
        approvals.push({
          token,
          owner,
          spender,
          amountRaw: val.toString(),
          unlimited: val >= UNLIMITED_THRESHOLD,
        });
      }
    } else if (t0 === APPROVAL_FOR_ALL_TOPIC && log.topics.length >= 3) {
      const owner = topicAddress(log.topics[1]);
      const spender = topicAddress(log.topics[2]);
      const approved = dataUint256(log.data) !== 0n;
      if (owner && spender && approved) {
        approvals.push({
          token,
          owner,
          spender,
          amountRaw: "ALL",
          unlimited: true,
          isApprovalForAll: true,
        });
      }
    }
  }

  const tokenDeltas: ParsedTokenDelta[] = [];
  for (const [token, delta] of tokenMap) {
    if (delta !== 0n) tokenDeltas.push({ token, deltaRaw: delta.toString() });
  }
  return { ethDeltaWei, ethTraceSeen, tokenDeltas, approvals, transfers };
}

/** Normalize a decimal or hex wei string into bigint + 0x-hex string. */
export function parseWeiValue(raw: string | undefined): { wei: bigint; hex: string } | null {
  if (raw === undefined || raw === "") return { wei: 0n, hex: "0x0" };
  const s = raw.trim();
  if (/^0x[0-9a-fA-F]+$/.test(s)) {
    const wei = BigInt(s);
    return { wei, hex: "0x" + wei.toString(16) };
  }
  if (/^\d+$/.test(s)) {
    const wei = BigInt(s);
    return { wei, hex: "0x" + wei.toString(16) };
  }
  return null;
}

export function weiToEthNumber(wei: bigint): number {
  const neg = wei < 0n;
  const abs = neg ? -wei : wei;
  const whole = abs / 10n ** 18n;
  const frac = (abs % 10n ** 18n).toString().padStart(18, "0").slice(0, 8);
  const n = Number(whole.toString() + "." + frac);
  return neg ? -n : n;
}

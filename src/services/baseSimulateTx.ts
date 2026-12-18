/**
 * POST /v1/base/simulate-tx: Fail-closed Base (eip155:8453) pre-sign transaction firewall.
 * Decodes ERC-20 / ERC-721 / Permit2 / Multicall / Base router calldata, checks target & spenders
 * via GoPlus address_security + approval_security and Sourcify v2 verification, and simulates with
 * eth_simulateV1. Any simulation revert or RPC failure produces BLOCK (fail-closed).
 */
import type { Config } from "../config.js";
import { BASE_CANONICAL, EVM_ADDRESS_RE } from "./basePreflight.js";
import {
  baseSimulateV1,
  parseSimLogs,
  parseWeiValue,
  UNLIMITED_THRESHOLD,
  weiToEthNumber,
  type ParsedTokenDelta,
} from "./baseRpc.js";
import { fetchJson } from "./upstream.js";

const HEX_DATA_RE = /^0x([0-9a-fA-F]{2})*$/;
const MAX_DATA_HEX_LEN = 2 + 128 * 1024 * 2; // 128 KB
const UPSTREAM_TIMEOUT_MS = 3500;
const UA = { "user-agent": "Viper402/1.5 (+https://viper402.dev)", accept: "application/json" };

export class BaseSimulateTxInputError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}

/** Well-known Base mainnet routers, Permit2, and protocol contracts. */
export const KNOWN_BASE_CONTRACTS: Record<string, string> = {
  "0x000000000022d473030f116ddee9f6b43ac78ba3": "Permit2",
  "0x2626664c2603336e57b271c5c0b26f421741e481": "Uniswap SwapRouter02",
  "0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad": "Uniswap Universal Router",
  "0x6ff5693b99212da76ad316178a184ab56d299b43": "Uniswap Universal Router v2",
  "0xcf77a3ba9a5ca399b7c97c74d54e5b1beb874e43": "Aerodrome Router",
  "0xbe6d8f0d05cc4be24d5167a3ef062215be6d18a5": "Aerodrome Slipstream Router",
  "0x6131b5fae19ea4f9d964eac0408e4408b66337b5": "KyberSwap MetaAggregationRouterV2",
  "0xdef1c0ded9bec7f1a1670819833240f027b25eff": "0x Exchange Proxy",
  "0x0000000000001ff3684f28c67538d4d072c22734": "0x AllowanceHolder",
  "0x6a000f20005980200259b80c5102003040001068": "ParaSwap Augustus v6.2",
  "0x111111125421ca6dc452d289314280a0f8842a65": "1inch Aggregation Router v6",
  "0x4200000000000000000000000000000000000006": "Base WETH",
};

export interface DecodedBaseCall {
  selector: string;
  signature: string;
  protocol: string;
  spender?: string;
  recipient?: string;
  token?: string;
  amountRaw?: string;
  unlimited?: boolean;
  approved?: boolean;
  nestedCount?: number;
}

export interface ApprovalSummary {
  token: string;
  spender: string;
  spenderLabel: string | null;
  amountRaw: string;
  unlimited: boolean;
  isApprovalForAll?: boolean;
  source: "calldata" | "log" | "declared";
  maliciousSpender: boolean;
}

export interface BaseSimulateTxResult {
  chain: "base";
  verdict: "SAFE" | "CAUTION" | "BLOCK";
  riskScore: number;
  flags: string[];
  from: string;
  to: string;
  toLabel: string | null;
  toVerified: boolean | null;
  decodedCalls: DecodedBaseCall[];
  approvals: ApprovalSummary[];
  ethDeltaWei: string;
  ethDelta: number;
  tokenDeltas: ParsedTokenDelta[];
  simulation: {
    success: boolean;
    gasUsed: string;
    revertReason: string | null;
    logsCount: number;
  };
  sources: {
    rpc: string;
    goplusAddress: "ok" | "error";
    goplusApproval: "ok" | "skipped" | "error";
    sourcify: "ok" | "not_found" | "error";
  };
  latencyMs: number;
}

function wordAt(hexNo0x: string, index: number): string | null {
  const start = 8 + index * 64;
  if (hexNo0x.length < start + 64) return null;
  return hexNo0x.slice(start, start + 64);
}

function wordAddress(hexNo0x: string, index: number): string | null {
  const w = wordAt(hexNo0x, index);
  if (!w) return null;
  return ("0x" + w.slice(24)).toLowerCase();
}

function wordBigInt(hexNo0x: string, index: number): bigint | null {
  const w = wordAt(hexNo0x, index);
  if (!w) return null;
  try { return BigInt("0x" + w); } catch { return null; }
}

/** Decode dynamic bytes[] array at ABI offset (in bytes from start of params). */
function decodeBytesArray(hexNo0x: string, offsetWordIdx: number): string[] {
  const off = wordBigInt(hexNo0x, offsetWordIdx);
  if (off === null || off > 65536n) return [];
  const paramsStart = 8;
  const arrBase = paramsStart + Number(off) * 2;
  if (hexNo0x.length < arrBase + 64) return [];
  const count = Number(BigInt("0x" + hexNo0x.slice(arrBase, arrBase + 64)));
  if (!Number.isFinite(count) || count <= 0 || count > 32) return [];
  const out: string[] = [];
  for (let i = 0; i < count; i++) {
    const elemOffPos = arrBase + 64 + i * 64;
    if (hexNo0x.length < elemOffPos + 64) break;
    const relOff = Number(BigInt("0x" + hexNo0x.slice(elemOffPos, elemOffPos + 64)));
    const lenPos = arrBase + 64 + relOff * 2;
    if (hexNo0x.length < lenPos + 64) break;
    const byteLen = Number(BigInt("0x" + hexNo0x.slice(lenPos, lenPos + 64)));
    const dataStart = lenPos + 64;
    if (byteLen < 0 || dataStart + byteLen * 2 > hexNo0x.length) break;
    out.push("0x" + hexNo0x.slice(dataStart, dataStart + byteLen * 2));
  }
  return out;
}

const KNOWN_ROUTER_SELECTORS: Record<string, { sig: string; protocol: string }> = {
  "0x04e45aaf": { sig: "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))", protocol: "Uniswap SwapRouter02" },
  "0xb858183f": { sig: "exactInput((bytes,address,uint256,uint256))", protocol: "Uniswap SwapRouter02" },
  "0x414bf389": { sig: "exactInputSingle((address,address,uint24,address,uint256,uint256,uint256,uint160))", protocol: "Uniswap V3 Router" },
  "0x38ed1739": { sig: "swapExactTokensForTokens(uint256,uint256,address[],address,uint256)", protocol: "DEX Router" },
  "0x7ff36ab5": { sig: "swapExactETHForTokens(uint256,address[],address,uint256)", protocol: "DEX Router" },
  "0x18cbafe5": { sig: "swapExactTokensForETH(uint256,uint256,address[],address,uint256)", protocol: "DEX Router" },
  "0xcac88ea9": { sig: "swapExactTokensForTokens(uint256,uint256,Route[],address,uint256)", protocol: "Aerodrome Router" },
  "0xe21fd0e9": { sig: "swap((address,bytes,bytes))", protocol: "KyberSwap Router" },
  "0xe3ead59e": { sig: "swapExactAmountIn(...)", protocol: "ParaSwap Augustus v6.2" },
  "0x7f457675": { sig: "swapExactAmountInOnUniswapV3(...)", protocol: "ParaSwap Augustus v6.2" },
  "0x2213bc0b": { sig: "exec(address,address,uint256,address,bytes)", protocol: "0x AllowanceHolder" },
  "0x415565b0": { sig: "transformERC20(address,address,uint256,uint256,Transformation[])", protocol: "0x Exchange Proxy" },
  "0xd0e30db0": { sig: "deposit()", protocol: "WETH" },
  "0x2e1a7d4d": { sig: "withdraw(uint256)", protocol: "WETH" },
};

export function decodeBaseCalldata(data: string, toAddr: string, depth = 0): DecodedBaseCall[] {
  const clean = data.toLowerCase();
  if (clean === "0x" || clean.length < 10) {
    return [{ selector: "0x", signature: "native_eth_transfer", protocol: "ETH" }];
  }
  const hex = clean.slice(2);
  const sel = "0x" + hex.slice(0, 8);

  // ERC-20 approve(address spender, uint256 value)
  if (sel === "0x095ea7b3") {
    const spender = wordAddress(hex, 0) ?? undefined;
    const amount = wordBigInt(hex, 1);
    return [{
      selector: sel,
      signature: "approve(address,uint256)",
      protocol: "ERC-20",
      token: toAddr,
      spender,
      amountRaw: amount !== null ? amount.toString() : undefined,
      unlimited: amount !== null ? amount >= UNLIMITED_THRESHOLD : undefined,
    }];
  }
  // ERC-20 increaseAllowance(address spender, uint256 addedValue)
  if (sel === "0x39509351") {
    const spender = wordAddress(hex, 0) ?? undefined;
    const amount = wordBigInt(hex, 1);
    return [{
      selector: sel,
      signature: "increaseAllowance(address,uint256)",
      protocol: "ERC-20",
      token: toAddr,
      spender,
      amountRaw: amount !== null ? amount.toString() : undefined,
      unlimited: amount !== null ? amount >= UNLIMITED_THRESHOLD : undefined,
    }];
  }
  // ERC-20 decreaseAllowance(address spender, uint256 subtractedValue)
  if (sel === "0xa457c2d7") {
    const spender = wordAddress(hex, 0) ?? undefined;
    const amount = wordBigInt(hex, 1);
    return [{
      selector: sel,
      signature: "decreaseAllowance(address,uint256)",
      protocol: "ERC-20",
      token: toAddr,
      spender,
      amountRaw: amount !== null ? amount.toString() : undefined,
    }];
  }
  // ERC-20 transfer(address to, uint256 value)
  if (sel === "0xa9059cbb") {
    const recipient = wordAddress(hex, 0) ?? undefined;
    const amount = wordBigInt(hex, 1);
    return [{
      selector: sel,
      signature: "transfer(address,uint256)",
      protocol: "ERC-20",
      token: toAddr,
      recipient,
      amountRaw: amount !== null ? amount.toString() : undefined,
    }];
  }
  // ERC-20 transferFrom(address from, address to, uint256 value)
  if (sel === "0x23b872dd") {
    const recipient = wordAddress(hex, 1) ?? undefined;
    const amount = wordBigInt(hex, 2);
    return [{
      selector: sel,
      signature: "transferFrom(address,address,uint256)",
      protocol: "ERC-20",
      token: toAddr,
      recipient,
      amountRaw: amount !== null ? amount.toString() : undefined,
    }];
  }
  // EIP-2612 permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
  if (sel === "0xd505accf") {
    const spender = wordAddress(hex, 1) ?? undefined;
    const amount = wordBigInt(hex, 2);
    return [{
      selector: sel,
      signature: "permit(address,address,uint256,uint256,uint8,bytes32,bytes32)",
      protocol: "EIP-2612",
      token: toAddr,
      spender,
      amountRaw: amount !== null ? amount.toString() : undefined,
      unlimited: amount !== null ? amount >= UNLIMITED_THRESHOLD : undefined,
    }];
  }
  // ERC-721 / ERC-1155 setApprovalForAll(address operator, bool approved)
  if (sel === "0xa22cb465") {
    const spender = wordAddress(hex, 0) ?? undefined;
    const approvedWord = wordBigInt(hex, 1);
    const approved = approvedWord !== null && approvedWord !== 0n;
    return [{
      selector: sel,
      signature: "setApprovalForAll(address,bool)",
      protocol: "ERC-721/1155",
      token: toAddr,
      spender,
      approved,
      unlimited: approved,
    }];
  }
  // Permit2 approve(address token, address spender, uint160 amount, uint48 expiration)
  if (sel === "0x87517c45") {
    const token = wordAddress(hex, 0) ?? undefined;
    const spender = wordAddress(hex, 1) ?? undefined;
    const amount = wordBigInt(hex, 2);
    const maxUint160 = (1n << 159n);
    return [{
      selector: sel,
      signature: "approve(address,address,uint160,uint48)",
      protocol: "Permit2",
      token,
      spender,
      amountRaw: amount !== null ? amount.toString() : undefined,
      unlimited: amount !== null ? amount >= maxUint160 : undefined,
    }];
  }
  // Permit2 permit(address owner, PermitSingle, bytes)
  if (sel === "0x2b67b570") {
    const token = wordAddress(hex, 1) ?? undefined;
    const amount = wordBigInt(hex, 2);
    const spender = wordAddress(hex, 5) ?? undefined;
    return [{
      selector: sel,
      signature: "permit(address,PermitSingle,bytes)",
      protocol: "Permit2",
      token,
      spender,
      amountRaw: amount !== null ? amount.toString() : undefined,
      unlimited: amount !== null ? amount >= (1n << 159n) : undefined,
    }];
  }
  // Permit2 permitBatch / permitTransferFrom / lockdown
  if (sel === "0x2a2d80d1") return [{ selector: sel, signature: "permit(address,PermitBatch,bytes)", protocol: "Permit2" }];
  if (sel === "0x30f28b7a" || sel === "0xedd9444b") return [{ selector: sel, signature: "permitTransferFrom(...)", protocol: "Permit2" }];
  if (sel === "0xcc53287f") return [{ selector: sel, signature: "lockdown((address,address)[])", protocol: "Permit2" }];

  // Multicall: multicall(bytes[]) or multicall(uint256 deadline, bytes[])
  if ((sel === "0xac9650d8" || sel === "0x5ae401dc") && depth < 2) {
    const inner = decodeBytesArray(hex, sel === "0xac9650d8" ? 0 : 1);
    const out: DecodedBaseCall[] = [{
      selector: sel,
      signature: sel === "0xac9650d8" ? "multicall(bytes[])" : "multicall(uint256,bytes[])",
      protocol: KNOWN_BASE_CONTRACTS[toAddr] ?? "Multicall",
      nestedCount: inner.length,
    }];
    for (const sub of inner) out.push(...decodeBaseCalldata(sub, toAddr, depth + 1));
    return out;
  }

  // Universal Router execute(bytes commands, bytes[] inputs[, uint256 deadline])
  if (sel === "0x3593564c" || sel === "0x24856bc3") {
    return [{
      selector: sel,
      signature: sel === "0x3593564c" ? "execute(bytes,bytes[],uint256)" : "execute(bytes,bytes[])",
      protocol: KNOWN_BASE_CONTRACTS[toAddr] ?? "Universal Router",
    }];
  }

  // Known router selectors (extract recipient for Uniswap exactInputSingle)
  const known = KNOWN_ROUTER_SELECTORS[sel];
  if (known) {
    let recipient: string | undefined;
    if (sel === "0x04e45aaf" || sel === "0x414bf389") {
      recipient = wordAddress(hex, 3) ?? undefined;
    } else if (sel === "0x38ed1739" || sel === "0x18cbafe5") {
      recipient = wordAddress(hex, 3) ?? undefined;
    } else if (sel === "0x7ff36ab5") {
      recipient = wordAddress(hex, 2) ?? undefined;
    }
    return [{ selector: sel, signature: known.sig, protocol: known.protocol, ...(recipient ? { recipient } : {}) }];
  }

  return [{
    selector: sel,
    signature: "unknown(" + sel + ")",
    protocol: KNOWN_BASE_CONTRACTS[toAddr] ?? BASE_CANONICAL[toAddr]?.symbol ?? "unknown",
  }];
}

interface GoPlusAddressSec {
  cybercrime?: string;
  money_laundering?: string;
  phishing_activities?: string;
  stealing_attack?: string;
  blackmail_activities?: string;
  sanctioned?: string;
  malicious_mining_activities?: string;
  fake_token?: string;
  honeypot_related_address?: string;
  blacklist_doubt?: string;
  fake_standard_interface?: string;
  contract_address?: string;
}

const MALICIOUS_ADDR_FIELDS: (keyof GoPlusAddressSec)[] = [
  "phishing_activities",
  "stealing_attack",
  "honeypot_related_address",
  "cybercrime",
  "sanctioned",
  "blackmail_activities",
  "fake_token",
  "malicious_mining_activities",
  "money_laundering",
  "fake_standard_interface",
];

function isMaliciousAddressSec(sec: GoPlusAddressSec | null | undefined): string[] {
  if (!sec) return [];
  const hits: string[] = [];
  for (const k of MALICIOUS_ADDR_FIELDS) {
    if (sec[k] === "1") hits.push(k);
  }
  return hits;
}

async function fetchGoPlusAddressSecurity(addr: string): Promise<GoPlusAddressSec | null> {
  const r = await fetchJson<{ code?: number; result?: GoPlusAddressSec }>(
    "https://api.gopluslabs.io/api/v1/address_security/" + addr + "?chain_id=8453",
    { headers: UA, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
    "goplus:address_security",
  );
  return r.code === 1 ? (r.result ?? null) : null;
}

interface GoPlusApprovalSec {
  doubt_list?: number;
  malicious_behavior?: unknown[];
  contract_scan?: { approval_abuse?: number; selfdestruct?: number; privilege_withdraw?: number };
  risky_approval?: { risk?: string | null; value?: number };
}

async function fetchGoPlusApprovalSecurity(token: string): Promise<GoPlusApprovalSec | null> {
  const r = await fetchJson<{ code?: number; result?: GoPlusApprovalSec }>(
    "https://api.gopluslabs.io/api/v1/approval_security/8453?contract_addresses=" + token,
    { headers: UA, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) },
    "goplus:approval_security",
  );
  return r.code === 1 ? (r.result ?? null) : null;
}

async function fetchSourcifyVerified(addr: string): Promise<{ status: "ok" | "not_found"; verified: boolean }> {
  const res = await fetch("https://sourcify.dev/server/v2/contract/8453/" + addr, {
    headers: UA,
    signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
  });
  if (res.status === 404) return { status: "not_found", verified: false };
  if (!res.ok) throw new Error("HTTP " + res.status);
  const json = (await res.json()) as { match?: string | null };
  return { status: "ok", verified: Boolean(json?.match) };
}

export async function runBaseSimulateTx(cfg: Config, input: unknown): Promise<BaseSimulateTxResult> {
  const started = performance.now();
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new BaseSimulateTxInputError("INVALID_REQUEST", "request body must be a JSON object");
  }
  const body = input as Record<string, unknown>;
  const rawFrom = body.from;
  const rawTo = body.to;
  const rawData = body.data ?? "0x";
  const rawValue = body.value;
  const rawMaxEthOut = body.maxEthOut;
  const rawExpectedRecipient = body.expectedRecipient;
  const rawApprovals = body.approvals;

  if (typeof rawFrom !== "string" || !EVM_ADDRESS_RE.test(rawFrom.trim())) {
    throw new BaseSimulateTxInputError("INVALID_ADDRESS", "from must be a 0x-prefixed 40-hex EVM address");
  }
  if (typeof rawTo !== "string" || !EVM_ADDRESS_RE.test(rawTo.trim())) {
    throw new BaseSimulateTxInputError("INVALID_ADDRESS", "to must be a 0x-prefixed 40-hex EVM address");
  }
  if (typeof rawData !== "string" || !HEX_DATA_RE.test(rawData.trim())) {
    throw new BaseSimulateTxInputError("INVALID_DATA", "data must be a 0x-prefixed even-length hex string");
  }
  if (rawData.trim().length > MAX_DATA_HEX_LEN) {
    throw new BaseSimulateTxInputError("DATA_TOO_LARGE", "calldata exceeds 128 KB limit");
  }
  const parsedVal = parseWeiValue(rawValue === undefined ? undefined : String(rawValue));
  if (!parsedVal) {
    throw new BaseSimulateTxInputError("INVALID_VALUE", "value must be a decimal or 0x-hex wei string");
  }
  if (rawMaxEthOut !== undefined && (typeof rawMaxEthOut !== "number" || !Number.isFinite(rawMaxEthOut) || rawMaxEthOut < 0)) {
    throw new BaseSimulateTxInputError("INVALID_MAX_ETH_OUT", "maxEthOut must be a non-negative finite number");
  }
  let expectedRecipient: string | null = null;
  if (rawExpectedRecipient !== undefined) {
    if (typeof rawExpectedRecipient !== "string" || !EVM_ADDRESS_RE.test(rawExpectedRecipient.trim())) {
      throw new BaseSimulateTxInputError("INVALID_ADDRESS", "expectedRecipient must be a 0x-prefixed 40-hex EVM address");
    }
    expectedRecipient = rawExpectedRecipient.trim().toLowerCase();
  }
  const declaredApprovals: { token: string; spender: string }[] = [];
  if (rawApprovals !== undefined) {
    if (!Array.isArray(rawApprovals) || rawApprovals.length > 10) {
      throw new BaseSimulateTxInputError("INVALID_APPROVALS", "approvals must be an array of up to 10 { token, spender } items");
    }
    for (const a of rawApprovals) {
      if (!a || typeof a !== "object" || typeof (a as { token?: unknown }).token !== "string" || typeof (a as { spender?: unknown }).spender !== "string") {
        throw new BaseSimulateTxInputError("INVALID_APPROVALS", "each approval must have string token and spender");
      }
      const t = (a as { token: string }).token.trim();
      const s = (a as { spender: string }).spender.trim();
      if (!EVM_ADDRESS_RE.test(t) || !EVM_ADDRESS_RE.test(s)) {
        throw new BaseSimulateTxInputError("INVALID_ADDRESS", "approval token and spender must be valid 0x EVM addresses");
      }
      declaredApprovals.push({ token: t.toLowerCase(), spender: s.toLowerCase() });
    }
  }

  const from = rawFrom.trim().toLowerCase();
  const to = rawTo.trim().toLowerCase();
  const data = rawData.trim().toLowerCase();
  const allowedRecipient = expectedRecipient ?? from;

  // 1) Decode calldata statically
  const decodedCalls = decodeBaseCalldata(data, to);

  // Collect spenders & approved tokens from calldata + declared approvals
  const spenderSet = new Set<string>();
  const approvedTokens = new Set<string>();
  for (const dc of decodedCalls) {
    if (dc.spender && dc.signature !== "decreaseAllowance(address,uint256)") {
      if (dc.signature === "setApprovalForAll(address,bool)" && dc.approved === false) continue;
      spenderSet.add(dc.spender);
      if (dc.token) approvedTokens.add(dc.token);
    }
  }
  for (const da of declaredApprovals) {
    spenderSet.add(da.spender);
    approvedTokens.add(da.token);
  }

  // 2) Run simulation + Sourcify + GoPlus address_security + GoPlus approval_security in parallel
  const addrCheckList = [...new Set([to, ...spenderSet])].slice(0, 6);
  const tokenCheckList = [...approvedTokens].slice(0, 4);

  const [simSettled, sourcifySettled, addrSecResults, approvalSecResults] = await Promise.all([
    baseSimulateV1(cfg, [{ from, to, data, value: parsedVal.hex }]).then(
      (v) => ({ ok: true as const, value: v }),
      (e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : "simulation RPC failed" }),
    ),
    fetchSourcifyVerified(to).then(
      (v) => ({ status: v.status, verified: v.verified }),
      () => ({ status: "error" as const, verified: null as boolean | null }),
    ),
    Promise.allSettled(addrCheckList.map(async (a) => [a, await fetchGoPlusAddressSecurity(a)] as const)),
    tokenCheckList.length > 0
      ? Promise.allSettled(tokenCheckList.map(async (t) => [t, await fetchGoPlusApprovalSecurity(t)] as const))
      : Promise.resolve([]),
  ]);

  const addrSecMap = new Map<string, GoPlusAddressSec | null>();
  let goplusAddrOk = false;
  for (const r of addrSecResults) {
    if (r.status === "fulfilled") {
      goplusAddrOk = true;
      addrSecMap.set(r.value[0], r.value[1]);
    }
  }

  const approvalSecMap = new Map<string, GoPlusApprovalSec | null>();
  let goplusApprovalStatus: "ok" | "skipped" | "error" = tokenCheckList.length === 0 ? "skipped" : "error";
  for (const r of approvalSecResults) {
    if (r.status === "fulfilled") {
      goplusApprovalStatus = "ok";
      approvalSecMap.set(r.value[0], r.value[1]);
    }
  }

  // Parse simulation outcome (fail-closed)
  let simSuccess = false;
  let gasUsed = 0n;
  let revertReason: string | null = null;
  let logsCount = 0;
  let rpcHost = "error";
  let ethDeltaWei = -parsedVal.wei;
  let tokenDeltas: ParsedTokenDelta[] = [];
  let simApprovals: { token: string; spender: string; amountRaw: string; unlimited: boolean; isApprovalForAll?: boolean }[] = [];
  let simTransfers: { token: string; from: string; to: string; amountRaw: string }[] = [];

  if (simSettled.ok && simSettled.value.calls.length > 0) {
    rpcHost = simSettled.value.rpcHost;
    const c0 = simSettled.value.calls[0];
    simSuccess = c0.success;
    gasUsed = c0.gasUsed;
    revertReason = c0.revertReason;
    logsCount = c0.logs.length;
    const parsedLogs = parseSimLogs(c0.logs, from);
    ethDeltaWei = parsedLogs.ethTraceSeen ? parsedLogs.ethDeltaWei : -parsedVal.wei;
    tokenDeltas = parsedLogs.tokenDeltas;
    simApprovals = parsedLogs.approvals.filter((a) => a.owner === from);
    simTransfers = parsedLogs.transfers;
  } else if (!simSettled.ok) {
    revertReason = simSettled.error;
  } else {
    revertReason = "empty eth_simulateV1 result";
  }

  // Check any newly discovered spenders from simulation logs
  for (const sa of simApprovals) {
    if (!addrSecMap.has(sa.spender) && addrSecMap.size < 8) {
      try { addrSecMap.set(sa.spender, await fetchGoPlusAddressSecurity(sa.spender)); } catch { /* best-effort */ }
    }
  }

  // Build deduplicated approvals list
  const approvalsMap = new Map<string, ApprovalSummary>();
  const addApproval = (a: Omit<ApprovalSummary, "spenderLabel" | "maliciousSpender">) => {
    const key = a.token + ":" + a.spender;
    const malicious = isMaliciousAddressSec(addrSecMap.get(a.spender)).length > 0;
    const spenderLabel = KNOWN_BASE_CONTRACTS[a.spender] ?? BASE_CANONICAL[a.spender]?.symbol ?? null;
    const prev = approvalsMap.get(key);
    if (!prev || a.source === "log") {
      approvalsMap.set(key, { ...a, spenderLabel, maliciousSpender: malicious });
    }
  };

  for (const da of declaredApprovals) {
    addApproval({ token: da.token, spender: da.spender, amountRaw: "declared", unlimited: false, source: "declared" });
  }
  for (const dc of decodedCalls) {
    if (dc.spender && dc.signature !== "decreaseAllowance(address,uint256)") {
      if (dc.signature === "setApprovalForAll(address,bool)" && dc.approved === false) continue;
      addApproval({
        token: dc.token ?? to,
        spender: dc.spender,
        amountRaw: dc.signature === "setApprovalForAll(address,bool)" ? "ALL" : (dc.amountRaw ?? "0"),
        unlimited: Boolean(dc.unlimited),
        isApprovalForAll: dc.signature === "setApprovalForAll(address,bool)" ? true : undefined,
        source: "calldata",
      });
    }
  }
  for (const sa of simApprovals) {
    addApproval({
      token: sa.token,
      spender: sa.spender,
      amountRaw: sa.amountRaw,
      unlimited: sa.unlimited,
      isApprovalForAll: sa.isApprovalForAll,
      source: "log",
    });
  }

  const approvals = [...approvalsMap.values()];

  // 3) Risk evaluation (fail-closed)
  const flags: string[] = [];
  let risk = 0;
  let forceBlock = false;

  if (!simSuccess) {
    flags.push(simSettled.ok ? "SIMULATION_REVERTED" : "SIMULATION_FAILED");
    forceBlock = true;
    risk += 80;
  }

  // Target security
  const toMalicious = isMaliciousAddressSec(addrSecMap.get(to));
  if (toMalicious.length > 0) {
    flags.push("MALICIOUS_TARGET");
    forceBlock = true;
    risk += 90;
  }

  const toLabel = KNOWN_BASE_CONTRACTS[to] ?? BASE_CANONICAL[to]?.symbol ?? null;
  if (data !== "0x" && !toLabel && sourcifySettled.verified === false) {
    flags.push("UNVERIFIED_CONTRACT");
    risk += 18;
  }

  // Spender & approval checks
  for (const ap of approvals) {
    if (ap.maliciousSpender) {
      if (!flags.includes("MALICIOUS_SPENDER")) flags.push("MALICIOUS_SPENDER");
      forceBlock = true;
      risk += 90;
    }
    const isKnown = Boolean(ap.spenderLabel);
    if (ap.isApprovalForAll) {
      if (!flags.includes("SET_APPROVAL_FOR_ALL")) flags.push("SET_APPROVAL_FOR_ALL");
      if (!isKnown) { forceBlock = true; risk += 65; } else { risk += 25; }
    } else if (ap.unlimited) {
      if (!flags.includes("UNLIMITED_APPROVAL")) flags.push("UNLIMITED_APPROVAL");
      if (!isKnown) { forceBlock = true; risk += 60; } else { risk += 15; }
    } else if (!isKnown) {
      if (!flags.includes("UNKNOWN_SPENDER")) flags.push("UNKNOWN_SPENDER");
      risk += 20;
    }
  }

  // Token approval security (GoPlus)
  for (const [, sec] of approvalSecMap) {
    if (!sec) continue;
    const hasMal = (Array.isArray(sec.malicious_behavior) && sec.malicious_behavior.length > 0)
      || sec.contract_scan?.approval_abuse === 1
      || sec.contract_scan?.selfdestruct === 1;
    if (hasMal) {
      if (!flags.includes("RISKY_TOKEN_APPROVAL")) flags.push("RISKY_TOKEN_APPROVAL");
      forceBlock = true;
      risk += 55;
    } else if (sec.doubt_list === 1) {
      if (!flags.includes("RISKY_TOKEN_APPROVAL")) flags.push("RISKY_TOKEN_APPROVAL");
      risk += 25;
    }
  }

  // Foreign recipient check (decoded calldata recipient or swap output going elsewhere)
  for (const dc of decodedCalls) {
    if (dc.recipient && dc.recipient !== allowedRecipient && dc.recipient !== "0x0000000000000000000000000000000000000001") {
      // For direct ERC-20 transfer, only flag if expectedRecipient was explicitly set
      const isDirectTransfer = dc.signature === "transfer(address,uint256)" || dc.signature === "transferFrom(address,address,uint256)";
      if (!isDirectTransfer || expectedRecipient !== null) {
        if (!flags.includes("FOREIGN_RECIPIENT")) flags.push("FOREIGN_RECIPIENT");
        forceBlock = true;
        risk += 60;
      }
    }
  }
  // If expectedRecipient was explicitly provided and simulation succeeded with token transfers, ensure non-sender output isn't diverted
  if (simSuccess && expectedRecipient && simTransfers.length > 0) {
    const receivedByExpected = simTransfers.some((t) => t.to === expectedRecipient);
    const sentByFrom = simTransfers.some((t) => t.from === from);
    if (sentByFrom && !receivedByExpected && !flags.includes("FOREIGN_RECIPIENT")) {
      flags.push("FOREIGN_RECIPIENT");
      forceBlock = true;
      risk += 55;
    }
  }

  // maxEthOut check
  const ethDelta = weiToEthNumber(ethDeltaWei);
  const ethOut = ethDelta < 0 ? -ethDelta : 0;
  if (typeof rawMaxEthOut === "number" && ethOut > rawMaxEthOut) {
    flags.push("EXCEEDS_MAX_ETH_OUT");
    forceBlock = true;
    risk += 65;
  }

  const riskScore = Math.min(100, Math.max(0, Math.round(risk)));
  const verdict: "SAFE" | "CAUTION" | "BLOCK" = forceBlock || riskScore >= 60
    ? "BLOCK"
    : riskScore >= 20 || flags.length > 0
      ? "CAUTION"
      : "SAFE";

  return {
    chain: "base",
    verdict,
    riskScore,
    flags,
    from,
    to,
    toLabel,
    toVerified: sourcifySettled.verified,
    decodedCalls,
    approvals,
    ethDeltaWei: ethDeltaWei.toString(),
    ethDelta,
    tokenDeltas,
    simulation: {
      success: simSuccess,
      gasUsed: gasUsed.toString(),
      revertReason,
      logsCount,
    },
    sources: {
      rpc: rpcHost,
      goplusAddress: goplusAddrOk ? "ok" : "error",
      goplusApproval: goplusApprovalStatus,
      sourcify: sourcifySettled.status,
    },
    latencyMs: Math.round(performance.now() - started),
  };
}

/**
 * Dual-rail x402 V2 (exact scheme) payment setup for viper402-agentkit:
 *   - Base USDC    via evmPrivateKey / EVM_PRIVATE_KEY / BASE_PRIVATE_KEY (32-byte hex, EIP-3009 offline signing)
 *   - Solana USDC  via solanaPrivateKey / SOLANA_PRIVATE_KEY (base58 64-byte secret key or JSON byte array)
 * Either or both rails can be configured.
 */
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import type { PaymentRequirements } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { toClientSvmSigner } from "@x402/svm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";

export type Rail = "base" | "solana";
export type EnvLike = Record<string, string | undefined>;

/** Default per-call spending cap: $0.10 USDC (100,000 atomic units at 6 decimals). */
export const DEFAULT_MAX_ATOMIC_USDC = 100_000n;

export interface PaymentSetupOptions {
  evmPrivateKey?: string;
  solanaPrivateKey?: string;
  solanaRpcUrl?: string;
  preferredNetwork?: Rail;
  maxPriceUsd?: number;
  maxAtomicUsdc?: bigint | number | string;
  env?: EnvLike;
}

export interface PaymentSetup {
  client: x402Client | null;
  rails: Rail[];
  evmPayer: string | null;
  solanaPayer: string | null;
  maxAtomicUsdc: bigint;
}

export function resolveMaxAtomicUsdc(opts: {
  maxAtomicUsdc?: bigint | number | string;
  maxPriceUsd?: number;
}): bigint {
  if (opts.maxAtomicUsdc !== undefined) {
    const val = typeof opts.maxAtomicUsdc === "bigint"
      ? opts.maxAtomicUsdc
      : BigInt(opts.maxAtomicUsdc);
    if (val <= 0n) throw new Error("maxAtomicUsdc must be positive");
    return val;
  }
  if (opts.maxPriceUsd !== undefined) {
    if (!Number.isFinite(opts.maxPriceUsd) || opts.maxPriceUsd <= 0) {
      throw new Error("maxPriceUsd must be a positive finite number");
    }
    const atomic = BigInt(Math.round(opts.maxPriceUsd * 1_000_000));
    if (atomic <= 0n) throw new Error("maxPriceUsd is too small (< 1 atomic USDC unit)");
    return atomic;
  }
  return DEFAULT_MAX_ATOMIC_USDC;
}

export function parseSolanaSecret(raw: string): Uint8Array {
  const s = raw.trim();
  if (s.startsWith("[")) {
    let arr: unknown;
    try {
      arr = JSON.parse(s);
    } catch {
      throw new Error("SOLANA_PRIVATE_KEY JSON array is not valid JSON");
    }
    if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
      throw new Error("SOLANA_PRIVATE_KEY must be a 64-byte secret key (base58 or JSON array)");
    }
    return new Uint8Array(arr as number[]);
  }
  try {
    return new Uint8Array(getBase58Encoder().encode(s));
  } catch {
    throw new Error("SOLANA_PRIVATE_KEY must be a 64-byte secret key (base58 or JSON array)");
  }
}

/** Normalize an EVM private key: trims, accepts with or without 0x/0X, lowercases. Never echoes the key. */
export function normalizeEvmPrivateKey(raw: string, name = "EVM_PRIVATE_KEY"): `0x${string}` {
  let s = raw.trim();
  if (/^0x/i.test(s)) s = s.slice(2);
  if (!/^[0-9a-fA-F]{64}$/.test(s)) {
    throw new Error(name + " must be a 32-byte hex private key (64 hex characters, with or without 0x prefix)");
  }
  if (/^0{64}$/.test(s)) {
    throw new Error(name + " must not be the zero key");
  }
  return ("0x" + s.toLowerCase()) as `0x${string}`;
}

export function resolveEvmKey(opts: { evmPrivateKey?: string; env?: EnvLike }): { key: string; name: string } | null {
  const direct = opts.evmPrivateKey?.trim();
  if (direct) return { key: direct, name: "evmPrivateKey" };
  const env = opts.env ?? {};
  const primary = env.EVM_PRIVATE_KEY?.trim();
  if (primary) return { key: primary, name: "EVM_PRIVATE_KEY" };
  const alias = env.BASE_PRIVATE_KEY?.trim();
  if (alias) return { key: alias, name: "BASE_PRIVATE_KEY" };
  return null;
}

export function resolveSolanaKey(opts: { solanaPrivateKey?: string; env?: EnvLike }): string | null {
  const direct = opts.solanaPrivateKey?.trim();
  if (direct) return direct;
  const fromEnv = opts.env?.SOLANA_PRIVATE_KEY?.trim();
  return fromEnv || null;
}

export function parsePreferredNetwork(raw: string | undefined): Rail | null {
  const s = raw?.trim().toLowerCase();
  if (!s) return null;
  if (s === "base" || s === "eip155:8453" || s === "evm") return "base";
  if (s === "solana" || s.startsWith("solana:") || s === "svm") return "solana";
  throw new Error("preferredNetwork / VIPER402_NETWORK must be 'base' or 'solana'");
}

const railOf = (network: string): Rail | null =>
  network.startsWith("eip155:") ? "base" : network.startsWith("solana:") ? "solana" : null;

/**
 * Select an x402 V2 payment requirement: only configured rails, exact scheme, under maxAtomic.
 * When both rails are configured and no preferredNetwork is set, prefers Base (offline EIP-3009 signing).
 */
export function selectRequirement(
  reqs: PaymentRequirements[],
  opts: { rails: Rail[]; maxAtomic: bigint; preferred: Rail | null },
): PaymentRequirements {
  const ok = reqs.filter((r) => {
    const rail = railOf(r.network);
    return (
      rail !== null &&
      opts.rails.includes(rail) &&
      (r.scheme === undefined || r.scheme === "exact") &&
      BigInt(r.amount) <= opts.maxAtomic
    );
  });
  if (!ok.length) {
    const names = opts.rails.map((r) => (r === "base" ? "Base" : "Solana")).join(" or ");
    throw new Error("No acceptable " + names + " payment option under the per-call cap");
  }
  const pref: Rail = opts.preferred ?? (opts.rails.includes("base") ? "base" : "solana");
  return ok.find((r) => railOf(r.network) === pref) ?? ok[0]!;
}

export async function createPaymentSetup(opts: PaymentSetupOptions = {}): Promise<PaymentSetup> {
  const env = opts.env ?? (typeof process !== "undefined" ? process.env : {});
  const maxAtomicUsdc = resolveMaxAtomicUsdc(opts);
  const preferred = opts.preferredNetwork ?? parsePreferredNetwork(env.VIPER402_NETWORK);

  const evm = resolveEvmKey({ evmPrivateKey: opts.evmPrivateKey, env });
  const solRaw = resolveSolanaKey({ solanaPrivateKey: opts.solanaPrivateKey, env });

  const rails: Rail[] = [];
  let evmPayer: string | null = null;
  let solanaPayer: string | null = null;

  if (!evm && !solRaw) {
    return { client: null, rails, evmPayer, solanaPayer, maxAtomicUsdc };
  }

  const client = new x402Client((_v: number, reqs: PaymentRequirements[]) =>
    selectRequirement(reqs, { rails, maxAtomic: maxAtomicUsdc, preferred }),
  );

  if (evm) {
    const account = privateKeyToAccount(normalizeEvmPrivateKey(evm.key, evm.name));
    client.register("eip155:*", new ExactEvmScheme(account));
    rails.push("base");
    evmPayer = account.address;
  }

  if (solRaw) {
    const bytes = parseSolanaSecret(solRaw);
    if (bytes.length !== 64) {
      throw new Error("SOLANA_PRIVATE_KEY must be a 64-byte secret key (base58 or JSON array)");
    }
    const signer = toClientSvmSigner(await createKeyPairSignerFromBytes(bytes));
    const rpcUrl = opts.solanaRpcUrl?.trim() || env.SOLANA_RPC_URL?.trim();
    client.register("solana:*", new ExactSvmScheme(signer, rpcUrl ? { rpcUrl } : undefined));
    rails.push("solana");
    solanaPayer = signer.address;
  }

  return { client, rails, evmPayer, solanaPayer, maxAtomicUsdc };
}

export async function createPaidFetch(
  opts: PaymentSetupOptions & { baseFetch?: typeof globalThis.fetch } = {},
): Promise<{ fetchImpl: typeof globalThis.fetch; setup: PaymentSetup }> {
  const baseFetch = opts.baseFetch ?? globalThis.fetch;
  const setup = await createPaymentSetup(opts);
  if (!setup.client) {
    return { fetchImpl: baseFetch, setup };
  }
  return {
    fetchImpl: wrapFetchWithPayment(baseFetch, setup.client) as typeof globalThis.fetch,
    setup,
  };
}

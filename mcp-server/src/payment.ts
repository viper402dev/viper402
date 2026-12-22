/**
 * viper402-mcp payment setup: x402 V2 (exact scheme) signers for
 *   - Solana USDC  via SOLANA_PRIVATE_KEY (base58 64-byte secret key or JSON byte array)
 *   - Base USDC    via EVM_PRIVATE_KEY (primary) or BASE_PRIVATE_KEY (alias); 32-byte hex, with or without 0x
 * Either or both can be configured. When both are set, the client signs whichever rail the
 * PAYMENT-REQUIRED accepts[] offers; VIPER402_NETWORK=base|solana sets the preference when both match.
 */
import { x402Client } from "@x402/fetch";
import type { PaymentRequirements } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { toClientSvmSigner } from "@x402/svm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";

export type Rail = "solana" | "base";
export type EnvLike = Record<string, string | undefined>;

export interface PaymentSetup {
  client: x402Client | null;
  /** Human-readable payer description for the startup log (public addresses only). */
  payer: string | null;
  rails: Rail[];
  solanaPayer: string | null;
  evmPayer: string | null;
}

export function parseSolanaSecret(raw: string): Uint8Array {
  const s = raw.trim();
  if (s.startsWith("[")) {
    let arr: unknown;
    try { arr = JSON.parse(s); } catch { throw new Error("SOLANA_PRIVATE_KEY JSON array is not valid JSON"); }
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

/** Normalize an EVM private key: trims, accepts with or without 0x/0X, lowercases. Throws on invalid input (never echoes the key). */
export function normalizeEvmPrivateKey(raw: string, name = "EVM_PRIVATE_KEY"): `0x${string}` {
  let s = raw.trim();
  if (/^0x/i.test(s)) s = s.slice(2);
  if (!/^[0-9a-fA-F]{64}$/.test(s)) throw new Error(name + " must be a 32-byte hex private key (64 hex characters, with or without 0x prefix)");
  if (/^0{64}$/.test(s)) throw new Error(name + " must not be the zero key");
  return ("0x" + s.toLowerCase()) as `0x${string}`;
}

/** Resolve the EVM key env var: EVM_PRIVATE_KEY is primary, BASE_PRIVATE_KEY is an alias. */
export function resolveEvmKey(env: EnvLike): { key: string; name: string } | null {
  const primary = env.EVM_PRIVATE_KEY?.trim();
  if (primary) return { key: primary, name: "EVM_PRIVATE_KEY" };
  const alias = env.BASE_PRIVATE_KEY?.trim();
  if (alias) return { key: alias, name: "BASE_PRIVATE_KEY" };
  return null;
}

export function parsePreferredNetwork(raw: string | undefined): Rail | null {
  const s = raw?.trim().toLowerCase();
  if (!s) return null;
  if (s === "base" || s === "eip155:8453" || s === "evm") return "base";
  if (s === "solana" || s.startsWith("solana:") || s === "svm") return "solana";
  throw new Error("VIPER402_NETWORK must be 'base' or 'solana'");
}

const railOf = (network: string): Rail | null =>
  network.startsWith("solana:") ? "solana" : network.startsWith("eip155:") ? "base" : null;

/**
 * Pick a payment option: only rails we can sign for, only exact scheme, only under the per-call cap.
 * Preference: VIPER402_NETWORK when set and offered; otherwise keep Solana-first behaviour when a Solana key
 * is configured (unchanged from 0.7.x), else Base.
 */
export function selectRequirement(
  reqs: PaymentRequirements[],
  opts: { rails: Rail[]; maxAtomic: bigint; preferred: Rail | null },
): PaymentRequirements {
  const ok = reqs.filter((r) => {
    const rail = railOf(r.network);
    return rail !== null && opts.rails.includes(rail) && (r.scheme === undefined || r.scheme === "exact") && BigInt(r.amount) <= opts.maxAtomic;
  });
  if (!ok.length) {
    const names = opts.rails.map((r) => (r === "base" ? "Base" : "Solana")).join(" or ");
    throw new Error("No acceptable " + names + " payment option under the per-call cap");
  }
  const pref: Rail | null = opts.preferred ?? (opts.rails.includes("solana") ? "solana" : "base");
  return ok.find((r) => railOf(r.network) === pref) ?? ok[0]!;
}

export async function createPaymentSetup(env: EnvLike, maxAtomic: bigint): Promise<PaymentSetup> {
  const rails: Rail[] = [];
  let solanaPayer: string | null = null;
  let evmPayer: string | null = null;
  const preferred = parsePreferredNetwork(env.VIPER402_NETWORK);

  const solRaw = env.SOLANA_PRIVATE_KEY?.trim();
  const evm = resolveEvmKey(env);
  if (!solRaw && !evm) return { client: null, payer: null, rails, solanaPayer, evmPayer };

  const client = new x402Client((_v: number, reqs: PaymentRequirements[]) =>
    selectRequirement(reqs, { rails, maxAtomic, preferred }),
  );

  if (solRaw) {
    const bytes = parseSolanaSecret(solRaw);
    if (bytes.length !== 64) throw new Error("SOLANA_PRIVATE_KEY must be a 64-byte secret key (base58 or JSON array)");
    const signer = toClientSvmSigner(await createKeyPairSignerFromBytes(bytes));
    // V2 only: register the exact SVM scheme for Solana CAIP-2 networks (no V1 registrations).
    client.register("solana:*", new ExactSvmScheme(signer, env.SOLANA_RPC_URL ? { rpcUrl: env.SOLANA_RPC_URL } : undefined));
    rails.push("solana");
    solanaPayer = signer.address;
  }

  if (evm) {
    const account = privateKeyToAccount(normalizeEvmPrivateKey(evm.key, evm.name));
    // V2 exact EVM scheme (EIP-3009 USDC transferWithAuthorization); signing is offline, no Base RPC needed.
    client.register("eip155:*", new ExactEvmScheme(account));
    rails.push("base");
    evmPayer = account.address;
  }

  const parts: string[] = [];
  if (solanaPayer) parts.push("solana=" + solanaPayer);
  if (evmPayer) parts.push("base=" + evmPayer);
  return { client, payer: parts.join(" "), rails, solanaPayer, evmPayer };
}

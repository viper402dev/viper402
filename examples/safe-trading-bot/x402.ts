import "dotenv/config";
import { x402Client, wrapFetchWithPayment } from "@x402/fetch";
import { ExactSvmScheme } from "@x402/svm/exact/client";
import { toClientSvmSigner } from "@x402/svm";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";
import { createKeyPairSignerFromBytes, getBase58Encoder } from "@solana/kit";

const BASE_URL = (process.env.VIPER402_URL ?? "https://api.viper402.dev").replace(/\/+$/, "");

export async function createViper402Client() {
  const solKey = process.env.SOLANA_PRIVATE_KEY?.trim();
  const evmKey = (process.env.EVM_PRIVATE_KEY ?? process.env.BASE_PRIVATE_KEY)?.trim();
  const freeTier = !solKey && !evmKey;
  let fetchImpl: typeof globalThis.fetch = globalThis.fetch;

  if (!freeTier) {
    const client = new x402Client();
    if (solKey) {
      const bytes = solKey.startsWith("[")
        ? new Uint8Array(JSON.parse(solKey) as number[])
        : new Uint8Array(getBase58Encoder().encode(solKey));
      client.register("solana:*", new ExactSvmScheme(toClientSvmSigner(await createKeyPairSignerFromBytes(bytes))));
    }
    if (evmKey) {
      const hex = (evmKey.startsWith("0x") ? evmKey : "0x" + evmKey) as `0x${string}`;
      client.register("eip155:*", new ExactEvmScheme(privateKeyToAccount(hex)));
    }
    fetchImpl = wrapFetchWithPayment(globalThis.fetch, client) as typeof globalThis.fetch;
  }

  async function post<T = Record<string, any>>(path: string, body: Record<string, unknown>): Promise<T> {
    const url = `${BASE_URL}${path}${freeTier ? "?free=1" : ""}`;
    const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
    if (freeTier) headers["X-Viper402-Free-Tier"] = "1";
    const res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(body) });
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) throw new Error(`HTTP ${res.status} on ${path}: ${String(data.error ?? res.statusText)}`);
    return data as T;
  }

  return { post, freeTier };
}

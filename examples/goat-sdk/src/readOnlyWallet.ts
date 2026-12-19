import { WalletClientBase, type Balance, type Chain, type Signature } from "@goat-sdk/core";

/**
 * GOAT's getTools() always needs a wallet client (it reads the chain and adds the wallet's
 * core tools). The Viper402 safety checks are read-only HTTP calls that never sign or send
 * anything, so this example plugs in a wallet client that holds no key and refuses every
 * signing request. Swap it for a real client (viem, Solana, Crossmint, ...) once you want the
 * agent to execute the trades this check approves.
 */
export class ReadOnlyWalletClient extends WalletClientBase {
  constructor(private readonly chain: Chain) {
    super();
  }

  /** A GOAT wallet on Base (chain id 8453). */
  static base(): ReadOnlyWalletClient {
    return new ReadOnlyWalletClient({
      type: "evm",
      id: 8453,
      nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    });
  }

  /** A GOAT wallet on Solana. */
  static solana(): ReadOnlyWalletClient {
    return new ReadOnlyWalletClient({
      type: "solana",
      nativeCurrency: { name: "Solana", symbol: "SOL", decimals: 9 },
    });
  }

  getAddress(): string {
    return this.chain.type === "solana"
      ? "11111111111111111111111111111111"
      : "0x0000000000000000000000000000000000000000";
  }

  getChain(): Chain {
    return this.chain;
  }

  async signMessage(): Promise<Signature> {
    throw new Error("ReadOnlyWalletClient cannot sign (no private key).");
  }

  async balanceOf(_address: string): Promise<Balance> {
    const c =
      this.chain.type === "solana" || this.chain.type === "evm"
        ? this.chain.nativeCurrency
        : { name: "Unknown", symbol: "?", decimals: 0 };
    return { decimals: c.decimals, symbol: c.symbol, name: c.name, value: "0", inBaseUnits: "0" };
  }
}

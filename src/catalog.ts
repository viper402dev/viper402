import { BASE_MAINNET, BASE_USDC, type Config, VERSION } from "./config.js";

export const preflightInputSchema = {
  type: "object",
  required: ["mint"],
  properties: {
    mint: { type: "string", description: "SPL or Token-2022 mint address (base58)" },
    amountSol: { type: "number", default: 1.0, description: "Trade size in SOL used for the live quote" },
    side: { type: "string", enum: ["buy", "sell"], default: "buy" },
  },
  additionalProperties: false,
} as const;

export const preflightOutputSchema = {
  type: "object",
  required: ["mint", "verdict", "riskScore", "flags", "token2022Extensions", "holderMetrics", "execution", "cached", "latencyMs"],
  properties: {
    mint: { type: "string" },
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "BLOCK"] },
    riskScore: { type: "integer", minimum: 0, maximum: 100 },
    flags: { type: "array", items: { type: "string" } },
    token2022Extensions: { type: "array", items: { type: "string" } },
    holderMetrics: {
      type: "object",
      properties: {
        top10ConcentrationPct: { type: ["number", "null"], description: "Top-10 holder concentration used for scoring. Liquidity-pool / bonding-curve vaults and known treasury holdings are excluded; multisig (including Squads v4), vesting, governance, staking, bridge and other protocol holdings are counted like ordinary holders. >50% => TOP10_CONCENTRATION_HIGH (+25), >30% => TOP10_CONCENTRATION_ELEVATED (+12)." },
        rawTop10ConcentrationPct: { type: ["number", "null"], description: "Top-10 concentration of the largest token accounts with nothing excluded." },
        excludedHoldingsPct: { type: "number", description: "Combined share of holdings left out of top10ConcentrationPct (LP / bonding-curve vaults and known treasury holdings)." },
        excludedHoldings: {
          type: "array",
          description: "Holdings left out of top10ConcentrationPct: LP / bonding-curve vaults and known treasury holdings.",
          items: {
            type: "object",
            properties: {
              tokenAccount: { type: "string" },
              owner: { type: ["string", "null"] },
              pct: { type: "number" },
              category: { type: "string", enum: ["lp", "treasury"] },
              label: { type: "string" },
              source: { type: "string" },
            },
          },
        },
        knownHoldingsPct: { type: "number", description: "Combined share of labeled known multisig, vesting, protocol and treasury holdings among the largest token accounts." },
        knownHoldings: {
          type: "array",
          description: "Labeled known multisig (including Squads v4), vesting, governance, staking, bridge, protocol and treasury holdings. Informational: these are counted in top10ConcentrationPct except known treasury holdings, as indicated by excludedFromConcentration.",
          items: {
            type: "object",
            properties: {
              tokenAccount: { type: "string" },
              owner: { type: ["string", "null"] },
              pct: { type: "number" },
              category: { type: "string", enum: ["vesting", "staking", "governance", "bridge", "multisig", "treasury", "protocol"] },
              label: { type: "string" },
              source: { type: "string" },
              excludedFromConcentration: { type: "boolean" },
            },
          },
        },
        slot0BundleDetected: { type: "boolean" },
      },
    },
    execution: {
      type: "object",
      properties: {
        priceImpactPct: { type: ["number", "null"] },
        recommendedSlippageBps: { type: "integer" },
        recommendedPriorityFeeMicroLamports: { type: "integer" },
        liquidityDepthSolEst: { type: ["number", "null"] },
        routeLabels: { type: "array", items: { type: "string" } },
      },
    },
    cached: { type: "boolean" },
    latencyMs: { type: "integer" },
  },
} as const;

export const preflightExample = {
  mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  verdict: "SAFE",
  riskScore: 10,
  flags: ["MINT_REVOKED", "FREEZE_REVOKED", "METADATA_MUTABLE"],
  token2022Extensions: [],
  holderMetrics: { top10ConcentrationPct: 21.4, slot0BundleDetected: false },
  execution: { priceImpactPct: 0.02, recommendedSlippageBps: 60, recommendedPriorityFeeMicroLamports: 50000, liquidityDepthSolEst: 5000, routeLabels: ["Meteora DLMM"] },
  cached: false,
  latencyMs: 142,
};

export const swapInputSchema = {
  type: "object",
  required: ["userPublicKey", "inputMint", "outputMint", "amountLamports"],
  properties: {
    userPublicKey: { type: "string", description: "Agent wallet public key (fee payer & signer)" },
    inputMint: { type: "string" },
    outputMint: { type: "string" },
    amountLamports: { type: "string", description: "Input amount in base units (lamports for SOL)" },
  },
  additionalProperties: false,
} as const;

export const swapOutputSchema = {
  type: "object",
  required: ["verdict", "swapTransactionBase64", "lastValidBlockHeight", "simulationUnitsConsumed", "preflight"],
  properties: {
    verdict: { type: "string", enum: ["SAFE", "CAUTION"] },
    swapTransactionBase64: { type: "string", description: "Unsigned versioned transaction; sign and send it yourself" },
    lastValidBlockHeight: { type: "integer" },
    simulationUnitsConsumed: { type: ["integer", "null"] },
    slippageBps: { type: "integer" },
    quote: { type: "object" },
    preflight: { type: "array", items: preflightOutputSchema },
    latencyMs: { type: "integer" },
  },
} as const;

export const swapExample = {
  verdict: "SAFE",
  swapTransactionBase64: "AQAAAA...",
  lastValidBlockHeight: 123456,
  simulationUnitsConsumed: 84200,
  slippageBps: 60,
  quote: { inAmount: "100000000", outAmount: "123456789", priceImpactPct: 0.02, routeLabels: ["Meteora DLMM"] },
  preflight: [preflightExample],
  latencyMs: 640,
};

export const batchInputSchema = {
  type: "object",
  required: ["mints"],
  properties: {
    mints: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "string", description: "SPL or Token-2022 mint address (base58)" },
      description: "1 to 10 mint addresses (duplicates are removed)",
    },
    amountSol: { type: "number", default: 1.0, description: "Trade size in SOL used for each live quote" },
    side: { type: "string", enum: ["buy", "sell"], default: "buy" },
  },
  additionalProperties: false,
} as const;

export const batchOutputSchema = {
  type: "object",
  required: ["count", "safeCount", "cautionCount", "blockCount", "errorCount", "results", "latencyMs"],
  properties: {
    count: { type: "integer" },
    safeCount: { type: "integer" },
    cautionCount: { type: "integer" },
    blockCount: { type: "integer" },
    errorCount: { type: "integer" },
    amountSol: { type: "number" },
    side: { type: "string", enum: ["buy", "sell"] },
    results: {
      type: "array",
      description: "One entry per unique mint, in request order. Failed mints have verdict ERROR with error and message fields.",
      items: {
        oneOf: [
          preflightOutputSchema,
          {
            type: "object",
            required: ["mint", "verdict", "error"],
            properties: { mint: { type: "string" }, verdict: { type: "string", enum: ["ERROR"] }, error: { type: "string" }, message: { type: "string" } },
          },
        ],
      },
    },
    latencyMs: { type: "integer" },
  },
} as const;

export const batchExample = {
  count: 2,
  safeCount: 1,
  cautionCount: 1,
  blockCount: 0,
  errorCount: 0,
  amountSol: 1,
  side: "buy",
  results: [
    preflightExample,
    {
      ...preflightExample,
      mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
      verdict: "CAUTION",
      riskScore: 35,
      flags: ["MINT_REVOKED", "FREEZE_REVOKED", "METADATA_MUTABLE", "HIGH_CONCENTRATION"],
      holderMetrics: { top10ConcentrationPct: 41.2, slot0BundleDetected: false },
    },
  ],
  latencyMs: 410,
};

export const holderRiskInputSchema = {
  type: "object",
  required: ["mint"],
  properties: {
    mint: { type: "string", description: "SPL or Token-2022 mint address (base58)" },
  },
  additionalProperties: false,
} as const;

const pctOrNull = { type: ["number", "null"] } as const;
const deployerRiskSchema = {
  type: "object",
  description: "Deployer/creator concentration, prior deployment/rug history and owner privilege signals (1:1 Solana + Base parity).",
  properties: {
    deployerAddress: { type: ["string", "null"] },
    deployerPct: pctOrNull,
    ownerAddress: { type: ["string", "null"] },
    ownerPct: pctOrNull,
    priorTokensDeployed: { type: ["integer", "null"] },
    ruggedFlag: { type: "boolean" },
    hiddenOrReclaimableOwner: { type: "boolean" },
    launchpad: { type: ["string", "null"] },
    flags: { type: "array", items: { type: "string" } },
    source: { type: "string", enum: ["rugcheck", "goplus", "onchain", "unavailable"] },
  },
} as const;

const clusterRiskSchema = {
  type: "object",
  description: "Insider network, sniper-bundle and deployer/owner cluster signals (1:1 Solana + Base parity).",
  properties: {
    detected: { type: "boolean" },
    networkCount: { type: "integer" },
    insiderAccountCount: { type: "integer" },
    clusteredSupplyPct: pctOrNull,
    largestClusterPct: pctOrNull,
    lpLockedPct: pctOrNull,
    flags: { type: "array", items: { type: "string" } },
    source: { type: "string", enum: ["rugcheck", "goplus", "heuristic", "unavailable"] },
  },
} as const;

export const holderRiskOutputSchema = {
  type: "object",
  required: ["mint", "verdict", "riskScore", "flags", "supply", "concentration", "whales", "lp", "deployerRisk", "clusterRisk", "topHolders", "cached", "latencyMs"],
  properties: {
    mint: { type: "string" },
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "BLOCK"] },
    riskScore: { type: "integer", minimum: 0, maximum: 100 },
    flags: { type: "array", items: { type: "string" } },
    tokenProgram: { type: "string", enum: ["spl-token", "token-2022"] },
    mintAuthority: { type: ["string", "null"] },
    freezeAuthority: { type: ["string", "null"] },
    supply: {
      type: "object",
      properties: { raw: { type: "string" }, uiAmount: { type: "number" }, decimals: { type: "integer" } },
    },
    concentration: {
      type: "object",
      description: "Percent of total supply. *Eoa* fields exclude recognized LP pools, protocol vaults and program PDAs.",
      properties: {
        top1Pct: pctOrNull, top5Pct: pctOrNull, top10Pct: pctOrNull, top20Pct: pctOrNull,
        top1EoaPct: pctOrNull, top5EoaPct: pctOrNull, top10EoaPct: pctOrNull,
        hhiEoa: { type: ["integer", "null"], description: "Herfindahl-Hirschman index of top-20 EOA holders (0-10000)" },
      },
    },
    whales: {
      type: "object",
      properties: { eoaOver2Pct: { type: "integer" }, eoaOver5Pct: { type: "integer" }, eoaOver10Pct: { type: "integer" } },
    },
    lp: {
      type: "object",
      properties: {
        detectedInTop20: { type: "integer" },
        totalLpPct: { type: "number" },
        accounts: {
          type: "array",
          items: { type: "object", properties: { tokenAccount: { type: "string" }, owner: { type: ["string", "null"] }, label: { type: "string" }, pct: { type: "number" } } },
        },
      },
    },
    deployerRisk: deployerRiskSchema,
    clusterRisk: clusterRiskSchema,
    topHolders: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        properties: {
          tokenAccount: { type: "string" },
          owner: { type: ["string", "null"] },
          uiAmount: { type: "number" },
          pct: { type: "number" },
          isPoolOrProgram: { type: "boolean" },
          label: { type: ["string", "null"] },
        },
      },
    },
    holdersAnalyzed: { type: "integer" },
    cached: { type: "boolean" },
    latencyMs: { type: "integer" },
  },
} as const;

export const holderRiskExample = {
  mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
  verdict: "SAFE",
  riskScore: 10,
  flags: ["ELEVATED_TOP10_EOA_CONCENTRATION", "LP_DETECTED"],
  tokenProgram: "spl-token",
  mintAuthority: null,
  freezeAuthority: null,
  supply: { raw: "6999216050475844", uiAmount: 6999216050.475844, decimals: 6 },
  concentration: { top1Pct: 9.8, top5Pct: 31.2, top10Pct: 41.5, top20Pct: 52.3, top1EoaPct: 9.8, top5EoaPct: 28.4, top10EoaPct: 36.9, hhiEoa: 260 },
  whales: { eoaOver2Pct: 6, eoaOver5Pct: 2, eoaOver10Pct: 0 },
  lp: { detectedInTop20: 2, totalLpPct: 3.1, accounts: [{ tokenAccount: "<vault>", owner: "<pool>", label: "Meteora DLMM", pct: 2.2 }] },
  topHolders: [{ tokenAccount: "<token account>", owner: "<wallet>", uiAmount: 686000000, pct: 9.8, isPoolOrProgram: false, label: null }],
  holdersAnalyzed: 20,
  cached: false,
  latencyMs: 420,
};

export const simulateTxInputSchema = {
  type: "object",
  required: ["transaction"],
  properties: {
    transaction: { type: "string", description: "Base64-encoded unsigned or partially-signed Solana transaction (legacy or v0, max 1232 bytes)" },
    signer: { type: "string", description: "Base58 wallet to evaluate impact for (defaults to the transaction fee payer)" },
    expectedProgramIds: { type: "array", items: { type: "string" }, maxItems: 64, description: "Programs you expect the tx to invoke; any other program (except ComputeBudget / Memo) => UNEXPECTED_PROGRAM (BLOCK)" },
    maxSolOut: { type: "number", exclusiveMinimum: 0, description: "Max SOL the signer may lose in simulation; above it => EXCEEDS_MAX_SOL_OUT (BLOCK)" },
  },
  additionalProperties: false,
} as const;

export const simulateTxOutputSchema = {
  type: "object",
  required: ["verdict", "riskScore", "flags", "txVersion", "feePayer", "signer", "programIds", "instructionCount", "altCount", "dangerousInstructions", "simulation", "latencyMs"],
  properties: {
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "BLOCK"] },
    riskScore: { type: "integer", minimum: 0, maximum: 100 },
    flags: { type: "array", items: { type: "string" } },
    txVersion: { enum: ["legacy", 0] },
    feePayer: { type: "string" },
    signer: { type: "string" },
    programIds: { type: "array", items: { type: "object", properties: { programId: { type: "string" }, label: { type: ["string", "null"] }, known: { type: "boolean" } } } },
    instructionCount: { type: "integer" },
    altCount: { type: "integer" },
    dangerousInstructions: {
      type: "array",
      items: { type: "object", properties: { index: { type: "integer" }, programId: { type: "string" }, program: { type: "string" }, type: { type: "string" }, flag: { type: "string" }, severity: { type: "string", enum: ["info", "medium", "high", "critical"] }, details: { type: "object" } } },
    },
    solTransfers: { type: "array", items: { type: "object", properties: { index: { type: "integer" }, type: { type: "string" }, from: { type: "string" }, to: { type: "string" }, lamports: { type: "string" }, sol: { type: "number" } } } },
    simulation: {
      type: "object",
      properties: {
        ok: { type: "boolean" },
        err: {},
        unitsConsumed: { type: ["integer", "null"] },
        solDeltaLamports: { type: ["string", "null"] },
        solDelta: { type: ["number", "null"] },
        tokenDeltas: { type: "array", items: { type: "object", properties: { tokenAccount: { type: "string" }, mint: { type: "string" }, owner: { type: "string" }, preAmount: { type: "string" }, postAmount: { type: "string" }, delta: { type: "string" } } } },
        logsPreview: { type: "array", items: { type: "string" } },
      },
    },
    latencyMs: { type: "integer" },
  },
} as const;

export const simulateTxExample = {
  verdict: "BLOCK",
  riskScore: 100,
  flags: ["SPL_SET_AUTHORITY"],
  txVersion: "legacy",
  feePayer: "<wallet>",
  signer: "<wallet>",
  programIds: [{ programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", label: "SPL Token", known: true }],
  instructionCount: 1,
  altCount: 0,
  dangerousInstructions: [{ index: 0, programId: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", program: "SPL Token", type: "SetAuthority", flag: "SPL_SET_AUTHORITY", severity: "critical", details: { account: "<token account>", currentAuthority: "<wallet>", authorityType: "AccountOwner", newAuthority: "<attacker>" } }],
  solTransfers: [],
  simulation: { ok: true, err: null, unitsConsumed: 2900, solDeltaLamports: "-5000", solDelta: -0.000005, tokenDeltas: [], logsPreview: ["Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA invoke [1]", "Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA success"] },
  latencyMs: 180,
};

// ---------- POST /v1/base/preflight (Base ERC-20) ----------
export const basePreflightInputSchema = {
  type: "object",
  required: ["address"],
  properties: {
    address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Base (eip155:8453) ERC-20 token contract address. Alias: token." },
    token: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Alias of address." },
    amountUsd: { type: "number", exclusiveMinimum: 0, description: "Optional intended trade size in USD; adds estimated price impact and a recommended slippage." },
  },
  additionalProperties: false,
} as const;

const numOrNull = { type: ["number", "null"] } as const;
export const basePreflightOutputSchema = {
  type: "object",
  required: ["verdict", "riskScore", "chain", "address", "token", "flags", "taxes", "contract", "liquidity", "holders", "execution", "sources", "latencyMs", "cached"],
  properties: {
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "BLOCK"] },
    riskScore: { type: "integer", minimum: 0, maximum: 100 },
    chain: { type: "string", const: "base" },
    chainId: { type: "integer", const: 8453 },
    address: { type: "string" },
    token: { type: "object", properties: { name: { type: ["string", "null"] }, symbol: { type: ["string", "null"] }, decimals: { type: ["integer", "null"] }, totalSupply: { type: ["string", "null"] }, priceUsd: numOrNull, fdvUsd: numOrNull, marketCapUsd: numOrNull, canonical: { type: "boolean" } } },
    flags: { type: "array", items: { type: "string" }, description: "BLOCK flags first (HONEYPOT, CANNOT_SELL_ALL, OWNER_CAN_CHANGE_BALANCE, SELFDESTRUCT, BUY_TAX_GTE_15, SELL_TAX_GTE_15, NO_LIQUIDITY, LIQUIDITY_LT_1K, TOKEN_NOT_FOUND), then CAUTION flags (STANDARD_BRIDGE_MINT_BURN, UPGRADEABLE_PROXY, MINTABLE, TRANSFER_PAUSABLE, BLACKLIST, UNVERIFIED_SOURCE, MODERATE_TAX, LOW_LIQUIDITY, HIGH_HOLDER_CONCENTRATION, INCOMPLETE_COVERAGE, ...)" },
    notes: { type: "array", items: { type: "string" } },
    taxes: { type: "object", description: "Percent (0-100). Effective value is the max of GoPlus and Honeypot.is.", properties: { buyPct: numOrNull, sellPct: numOrNull, transferPct: numOrNull, source: { type: ["string", "null"] } } },
    contract: { type: "object", description: "GoPlus contract permission flags (true / false / null when unknown)." },
    bridge: { type: "object", description: "On-chain Base bridge permission classification when owner_change_balance is checked." },
    liquidity: { type: "object", properties: { totalUsd: numOrNull, topPairUsd: numOrNull, volume24hUsd: numOrNull, pairCount: { type: "integer" }, primaryDex: { type: ["string", "null"] }, topPair: { type: ["object", "null"] }, lpLockedOrBurnedPct: numOrNull } },
    holders: { type: "object", properties: { count: numOrNull, top10Pct: numOrNull, top10EoaPct: numOrNull, top: { type: "array" } } },
    execution: { type: "object", properties: { simulationSuccess: { type: ["boolean", "null"] }, honeypot: { type: ["boolean", "null"] }, amountUsd: numOrNull, estPriceImpactPct: numOrNull, recommendedSlippageBps: { type: ["integer", "null"] } } },
    sources: { type: "object", description: "Per-source status (ok / not_found / error / timeout / rate_limited) and latency." },
    latencyMs: { type: "integer" },
    cached: { type: "boolean" },
  },
} as const;

export const basePreflightExample = {
  verdict: "SAFE",
  riskScore: 0,
  chain: "base",
  chainId: 8453,
  address: "0x532f27101965dd16442e59d40670faf5ebb142e4",
  token: { name: "Brett", symbol: "BRETT", decimals: 18, totalSupply: "9999997543.97", priceUsd: 0.0026, fdvUsd: 25676914, marketCapUsd: 25676914, canonical: false },
  flags: [],
  notes: [],
  taxes: { buyPct: 0, sellPct: 0, transferPct: 0, source: "max(goplus, honeypot.is)" },
  contract: { verified: true, proxy: false, mintable: false, ownershipRenounced: true, hiddenOwner: false, ownerChangeBalance: false, selfdestruct: false, blacklist: false, transferPausable: false, cannotSellAll: false },
  liquidity: { totalUsd: 1350000, topPairUsd: 674810, volume24hUsd: 57962, pairCount: 30, primaryDex: "uniswap", topPair: { dex: "uniswap", pairAddress: "0xBA3F945812a83471d709BCe9C3CA699A19FB46f7", quoteSymbol: "WETH", ageDays: 1025 }, lpLockedOrBurnedPct: 0 },
  holders: { count: 909951, top10Pct: 31.2, top10EoaPct: 19.8, top: [] },
  execution: { simulationSuccess: true, honeypot: false, amountUsd: 100, estPriceImpactPct: 0.03, recommendedSlippageBps: 55 },
  sources: { goplus: { status: "ok", ms: 410 }, honeypotIs: { status: "ok", ms: 620 }, dexscreener: { status: "ok", ms: 180 } },
  latencyMs: 640,
  cached: false,
};


export const baseBatchInputSchema = {
  type: "object",
  required: ["addresses"],
  properties: {
    addresses: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
      description: "1 to 10 Base (eip155:8453) ERC-20 token contract addresses (deduped)",
    },
    amountUsd: { type: "number", default: 100, description: "Optional trade size in USD for price-impact estimate" },
    side: { type: "string", enum: ["buy", "sell"], default: "buy" },
  },
  additionalProperties: false,
} as const;

export const baseBatchOutputSchema = {
  type: "object",
  required: ["chain", "count", "safeCount", "cautionCount", "blockCount", "errorCount", "amountUsd", "side", "results", "latencyMs"],
  properties: {
    chain: { type: "string", enum: ["base"] },
    count: { type: "integer" },
    safeCount: { type: "integer" },
    cautionCount: { type: "integer" },
    blockCount: { type: "integer" },
    errorCount: { type: "integer" },
    amountUsd: { type: "number" },
    side: { type: "string", enum: ["buy", "sell"] },
    results: { type: "array", items: { type: "object" } },
    latencyMs: { type: "integer" },
  },
} as const;

export const baseBatchExample = {
  chain: "base",
  count: 2,
  safeCount: 2,
  cautionCount: 0,
  blockCount: 0,
  errorCount: 0,
  amountUsd: 100,
  side: "buy",
  results: [
    { chain: "base", address: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", symbol: "USDC", verdict: "SAFE", riskScore: 0, flags: ["BASE_CANONICAL_TOKEN"] },
    { chain: "base", address: "0x532f27101965dd16442e59d40670faf5ebb142e4", symbol: "BRETT", verdict: "SAFE", riskScore: 10, flags: [] },
  ],
  latencyMs: 620,
};

export const baseHolderRiskInputSchema = {
  type: "object",
  required: ["address"],
  properties: {
    address: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Base (eip155:8453) ERC-20 token contract address" },
  },
  additionalProperties: false,
} as const;

export const baseHolderRiskOutputSchema = {
  type: "object",
  required: ["chain", "address", "verdict", "riskScore", "flags", "concentration", "whales", "lp", "deployerRisk", "clusterRisk", "holders", "sources", "cached", "latencyMs"],
  properties: {
    chain: { type: "string", enum: ["base"] },
    address: { type: "string" },
    name: { type: ["string", "null"] },
    symbol: { type: ["string", "null"] },
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "BLOCK"] },
    riskScore: { type: "integer", minimum: 0, maximum: 100 },
    flags: { type: "array", items: { type: "string" } },
    totalSupply: { type: ["string", "null"] },
    holderCount: { type: ["integer", "null"] },
    concentration: { type: "object" },
    whales: { type: "object" },
    lp: { type: "object" },
    creatorPct: { type: ["number", "null"] },
    ownerPct: { type: ["number", "null"] },
    burnPct: { type: "number" },
    deployerRisk: deployerRiskSchema,
    clusterRisk: clusterRiskSchema,
    holders: { type: "array", items: { type: "object" } },
    sources: { type: "object" },
    cached: { type: "boolean" },
    latencyMs: { type: "integer" },
  },
} as const;

export const baseHolderRiskExample = {
  chain: "base",
  address: "0x532f27101965dd16442e59d40670faf5ebb142e4",
  name: "Brett",
  symbol: "BRETT",
  verdict: "SAFE",
  riskScore: 10,
  flags: [],
  totalSupply: "9999997543.97",
  holderCount: 742000,
  concentration: { top1Pct: 11.98, top5Pct: 24.5, top10Pct: 33.2, top20Pct: 44.1, eoaTop1Pct: 3.85, eoaTop5Pct: 14.1, eoaTop10Pct: 21.4, eoaTop20Pct: 29.8, hhi: 265, eoaHhi: 58 },
  whales: { over1Pct: 15, over5Pct: 1, over10Pct: 1, eoaOver1Pct: 9, eoaOver5Pct: 0, eoaOver10Pct: 0 },
  lp: { holderCount: 4, totalLpPct: 99.9, lockedLpPct: 98.5, largestUnlockedLpPct: 0.4, topLpHolders: [] },
  creatorPct: 0,
  ownerPct: 0,
  burnPct: 0,
  holders: [],
  sources: { goplus: "ok", honeypotIs: "ok", dexscreener: "ok", rpcCodeCheck: "skipped" },
  cached: false,
  latencyMs: 310,
};

export const baseSimulateTxInputSchema = {
  type: "object",
  required: ["from", "to", "data"],
  properties: {
    from: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Sender EOA or smart-account address" },
    to: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Target contract or recipient address" },
    data: { type: "string", pattern: "^0x([0-9a-fA-F]{2})*$", description: "0x-prefixed hex calldata (use 0x for plain ETH transfer)" },
    value: { type: "string", description: "Optional ETH value in wei (decimal or 0x-hex string, default 0x0)" },
    approvals: {
      type: "array",
      maxItems: 10,
      items: {
        type: "object",
        required: ["token", "spender"],
        properties: {
          token: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
          spender: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" },
        },
      },
      description: "Optional additional { token, spender } pairs to screen via GoPlus",
    },
    maxEthOut: { type: "number", minimum: 0, description: "Optional maximum ETH outflow allowed before BLOCK" },
    expectedRecipient: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Optional expected recipient of swap/transfer output" },
  },
  additionalProperties: false,
} as const;

export const baseSimulateTxOutputSchema = {
  type: "object",
  required: ["chain", "verdict", "riskScore", "flags", "from", "to", "decodedCalls", "approvals", "ethDeltaWei", "ethDelta", "tokenDeltas", "simulation", "sources", "latencyMs"],
  properties: {
    chain: { type: "string", enum: ["base"] },
    verdict: { type: "string", enum: ["SAFE", "CAUTION", "BLOCK"] },
    riskScore: { type: "integer", minimum: 0, maximum: 100 },
    flags: { type: "array", items: { type: "string" } },
    from: { type: "string" },
    to: { type: "string" },
    toLabel: { type: ["string", "null"] },
    toVerified: { type: ["boolean", "null"] },
    decodedCalls: { type: "array", items: { type: "object" } },
    approvals: { type: "array", items: { type: "object" } },
    ethDeltaWei: { type: "string" },
    ethDelta: { type: "number" },
    tokenDeltas: { type: "array", items: { type: "object" } },
    simulation: { type: "object" },
    sources: { type: "object" },
    latencyMs: { type: "integer" },
  },
} as const;

export const baseSimulateTxExample = {
  chain: "base",
  verdict: "SAFE",
  riskScore: 0,
  flags: [],
  from: "0x4200000000000000000000000000000000000006",
  to: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
  toLabel: "USDC",
  toVerified: true,
  decodedCalls: [{ selector: "0x095ea7b3", signature: "approve(address,uint256)", protocol: "ERC-20", token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", spender: "0x6131b5fae19ea4f9d964eac0408e4408b66337b5", amountRaw: "1000000", unlimited: false }],
  approvals: [{ token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", spender: "0x6131b5fae19ea4f9d964eac0408e4408b66337b5", spenderLabel: "KyberSwap MetaAggregationRouterV2", amountRaw: "1000000", unlimited: false, source: "log", maliciousSpender: false }],
  ethDeltaWei: "0",
  ethDelta: 0,
  tokenDeltas: [],
  simulation: { success: true, gasUsed: "55412", revertReason: null, logsCount: 1 },
  sources: { rpc: "base-rpc.publicnode.com", goplusAddress: "ok", goplusApproval: "ok", sourcify: "ok" },
  latencyMs: 245,
};

export const baseSwapInputSchema = {
  type: "object",
  required: ["sender", "tokenIn", "tokenOut", "amount"],
  properties: {
    sender: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Sender Base EVM address" },
    tokenIn: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Input ERC-20 address or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH" },
    tokenOut: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$", description: "Output ERC-20 address or 0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE for native ETH" },
    amount: { type: "string", pattern: "^[1-9][0-9]{0,38}$", description: "Input amount in smallest base units (wei / token decimals)" },
    slippageBps: { type: "integer", minimum: 1, maximum: 5000, default: 50, description: "Max slippage in basis points (default 50 = 0.5%)" },
  },
  additionalProperties: false,
} as const;

export const baseSwapOutputSchema = {
  type: "object",
  required: ["chain", "verdict", "swapTransaction", "needsApproval", "slippageBps", "quote", "simulation", "preflight", "latencyMs"],
  properties: {
    chain: { type: "string", enum: ["base"] },
    verdict: { type: "string", enum: ["SAFE", "CAUTION"] },
    swapTransaction: { type: "object" },
    approvalTransaction: { type: "object" },
    needsApproval: { type: "boolean" },
    slippageBps: { type: "integer" },
    quote: { type: "object" },
    simulation: { type: "object" },
    preflight: { type: "array", items: { type: "object" } },
    latencyMs: { type: "integer" },
  },
} as const;

export const baseSwapExample = {
  chain: "base",
  verdict: "SAFE",
  swapTransaction: { chainId: 8453, from: "0x4200000000000000000000000000000000000006", to: "0x6131b5fae19ea4f9d964eac0408e4408b66337b5", data: "0xe21fd0e9...", value: "0x2386f26fc10000", gas: "350843" },
  needsApproval: false,
  slippageBps: 50,
  quote: { inAmount: "10000000000000000", outAmount: "15012878", minOut: "14937813", priceImpactPct: 0.24, routeLabels: ["uniswap-v3"], aggregator: "kyberswap" },
  simulation: { success: true, gasUsed: "264730", tokenDeltas: [{ token: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", deltaRaw: "15012878" }] },
  preflight: [],
  latencyMs: 540,
};

export function discoveryDocument(config: Config) {
  const base = config.publicBaseUrl;
  const endpoints = [
    {
      resource: base + "/v1/preflight",
      method: "POST",
      description: "Pre-execution Solana token safety + execution check: mint/freeze authority, Token-2022 extensions, holder concentration, creation-slot bundles, real-time buy→sell roundtrip sellability/honeypot probe, Jupiter price impact, recommended slippage & priority fee.",
      price: config.priceUsd.preflight,
      inputSchema: preflightInputSchema,
      outputSchema: preflightOutputSchema,
      example: { input: { mint: preflightExample.mint, amountSol: 1, side: "buy" }, output: preflightExample },
    },
    {
      resource: base + "/v1/batch-preflight",
      method: "POST",
      description: "Best value for scanning 2+ tokens ($0.04 USDC for up to 10 Solana mints in one x402 settlement — $0.004/token, 60% cheaper than single calls): per-mint SAFE/CAUTION/BLOCK verdicts, risk scores and execution hints, plus summary counts. Failed mints are isolated as verdict ERROR.",
      price: config.priceUsd.batchPreflight,
      inputSchema: batchInputSchema,
      outputSchema: batchOutputSchema,
      example: { input: { mints: batchExample.results.map((r) => r.mint), amountSol: 1, side: "buy" }, output: batchExample },
    },
    {
      resource: base + "/v1/holder-risk",
      method: "POST",
      description: "Top-holder, whale, deployer/creator and insider-cluster risk for a Solana mint: resolves top 20 owners on-chain, separates DEX pools / protocol vaults / PDAs from EOAs, enriches with RugCheck deployer holdings, prior token count, rugged status and insider networks (deployerRisk + clusterRisk), and returns a SAFE/CAUTION/BLOCK verdict.",
      price: config.priceUsd.holderRisk,
      inputSchema: holderRiskInputSchema,
      outputSchema: holderRiskOutputSchema,
      example: { input: { mint: holderRiskExample.mint }, output: holderRiskExample },
    },
    {
      resource: base + "/v1/simulate-tx",
      method: "POST",
      description: "Fail-closed pre-sign transaction firewall: decodes a base64 legacy or v0 Solana transaction (Address Lookup Tables resolved), flags wallet-drainer and takeover instructions (System Assign, SPL SetAuthority, delegate approvals, foreign-destination CloseAccount, burns, unknown / unexpected programs), simulates it on mainnet and returns exact signer SOL and token deltas with a SAFE/CAUTION/BLOCK verdict. Any simulation error => BLOCK.",
      price: config.priceUsd.simulateTx,
      inputSchema: simulateTxInputSchema,
      outputSchema: simulateTxOutputSchema,
      example: { input: { transaction: "<base64 unsigned Solana transaction>", maxSolOut: 0.5 }, output: simulateTxExample },
    },
    {
      resource: base + "/v1/build-safe-swap",
      method: "POST",
      description: "Runs the preflight gate (rejects BLOCK tokens with 422), builds a Jupiter swap with computed slippage and priority fee, and simulates it via Helius before returning the unsigned transaction.",
      price: config.priceUsd.buildSafeSwap,
      inputSchema: swapInputSchema,
      outputSchema: swapOutputSchema,
      example: { output: swapExample },
    },
    {
      resource: base + "/v1/base/preflight",
      method: "POST",
      chain: "base",
      description: "Base (eip155:8453) ERC-20 pre-trade safety preflight: GoPlus contract permissions (honeypot, buy/sell tax, proxy, mintable, blacklist, pausable, owner balance control, selfdestruct, hidden owner), Honeypot.is live buy/sell simulation, DexScreener Base liquidity / 24h volume / FDV / pair age, top-holder concentration and LP lock info, with a SAFE/CAUTION/BLOCK verdict. Canonical blue chips (USDC, WETH, cbBTC, USDbC, DAI, ...) are recognized.",
      price: config.priceUsd.basePreflight,
      inputSchema: basePreflightInputSchema,
      outputSchema: basePreflightOutputSchema,
      example: { input: { address: basePreflightExample.address, amountUsd: 100 }, output: basePreflightExample },
    },
    {
      resource: base + "/v1/base/batch-preflight",
      method: "POST",
      chain: "base",
      description: "Best value for scanning 2+ Base tokens ($0.04 USDC for up to 10 Base ERC-20 addresses in one x402 settlement — $0.004/token, 60% cheaper than single calls): per-token SAFE/CAUTION/BLOCK verdicts plus summary counts. Single-token errors are isolated as verdict ERROR.",
      price: config.priceUsd.baseBatchPreflight,
      inputSchema: baseBatchInputSchema,
      outputSchema: baseBatchOutputSchema,
      example: { input: { addresses: ["0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x532f27101965dd16442e59d40670faf5ebb142e4"], amountUsd: 100, side: "buy" }, output: baseBatchExample },
    },
    {
      resource: base + "/v1/base/holder-risk",
      method: "POST",
      chain: "base",
      description: "Base (eip155:8453) top-holder, whale, deployer & sniper-bundle cluster risk: combines GoPlus token_security, Honeypot.is top-50 holders, DexScreener pair labeling and on-chain eth_getCode checks into raw/EOA concentration, HHI, LP lock %, deployerRisk (creator/owner share, hidden/reclaimable owner, serial rugger) and clusterRisk (equal-balance sniper bundles, deployer/owner clusters) with a SAFE/CAUTION/BLOCK verdict.",
      price: config.priceUsd.baseHolderRisk,
      inputSchema: baseHolderRiskInputSchema,
      outputSchema: baseHolderRiskOutputSchema,
      example: { input: { address: baseHolderRiskExample.address }, output: baseHolderRiskExample },
    },
    {
      resource: base + "/v1/base/simulate-tx",
      method: "POST",
      chain: "base",
      description: "Fail-closed Base (eip155:8453) pre-sign transaction firewall: decodes ERC-20 / ERC-721 / Permit2 / Multicall / Base router calldata, screens targets & spenders via GoPlus address_security + approval_security and Sourcify v2, and simulates with eth_simulateV1. Any revert or RPC failure => BLOCK.",
      price: config.priceUsd.baseSimulateTx,
      inputSchema: baseSimulateTxInputSchema,
      outputSchema: baseSimulateTxOutputSchema,
      example: { input: { from: baseSimulateTxExample.from, to: baseSimulateTxExample.to, data: "0x095ea7b30000000000000000000000006131b5fae19ea4f9d964eac0408e4408b66337b500000000000000000000000000000000000000000000000000000000000f4240" }, output: baseSimulateTxExample },
    },
    {
      resource: base + "/v1/base/build-safe-swap",
      method: "POST",
      chain: "base",
      description: "Preflight-gated Base (eip155:8453) swap builder: preflights non-canonical tokens (BLOCK -> 422), quotes and builds an unsigned swap via KyberSwap (ParaSwap/Velora fallback), builds an ERC-20 approvalTransaction if allowance is low, and simulates both sequentially via eth_simulateV1.",
      price: config.priceUsd.baseBuildSafeSwap,
      inputSchema: baseSwapInputSchema,
      outputSchema: baseSwapOutputSchema,
      example: { input: { sender: baseSwapExample.swapTransaction.from, tokenIn: "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE", tokenOut: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "10000000000000000", slippageBps: 50 }, output: baseSwapExample },
    },
  ];
  return {
    // "version" is the discovery manifest format version (x402scan document schema v1); "x402Version" is the
    // x402 payment protocol version. They are intentionally different; do not change "version" to 2.
    version: 1,
    x402Version: 2,
    name: config.serviceName,
    serviceVersion: VERSION,
    description: "Headless pre-trade safety & swap-routing intelligence for autonomous Solana and Base trading agents. " + (config.basePayTo ? "Pay per call in USDC on Solana or Base via x402 V2." : "Pay per call in USDC via x402 V2.") + " No accounts, no API keys.",
    resources: endpoints.map((e) => e.resource),
    payment: {
      scheme: "exact",
      // Primary rail = accepts[0] of the live PAYMENT-REQUIRED challenge: Base USDC when BASE_PAY_TO is set.
      network: config.basePayTo ? BASE_MAINNET : config.network,
      asset: config.basePayTo ? BASE_USDC : config.usdcMint,
      assetSymbol: "USDC",
      payTo: (config.basePayTo || config.payTo) || null,
      facilitator: config.facilitatorUrls[0],
      ...(config.facilitatorUrls.length > 1 ? { facilitators: config.facilitatorUrls } : {}),
      // All accepted payment rails, in the same order as the live PAYMENT-REQUIRED accepts[] array
      // (Base USDC first when BASE_PAY_TO is configured, then Solana USDC).
      networks: [
        ...(config.basePayTo ? [{ network: BASE_MAINNET, asset: BASE_USDC, assetSymbol: "USDC", payTo: config.basePayTo }] : []),
        { network: config.network, asset: config.usdcMint, assetSymbol: "USDC", payTo: config.payTo || null },
      ],
      paymentHeader: "PAYMENT-SIGNATURE",
      paymentRequiredHeader: "PAYMENT-REQUIRED",
      paymentResponseHeader: "PAYMENT-RESPONSE",
    },
    freeTier: {
      callsPerDayPerIp: config.freeTierDailyLimit,
      resetsAt: "00:00 UTC",
      optIn: true,
      howToOptIn: "Send header X-Viper402-Free-Tier: 1 (or true), or add query parameter ?free=1 (or ?free=true).",
      default: "Unpaid /v1/* requests without the opt-in return HTTP 402 with the x402 V2 PAYMENT-REQUIRED challenge.",
    },
    endpoints,
    free: [{ resource: base + "/health", method: "GET" }, { resource: base + "/.well-known/x402", method: "GET" }, { resource: base + "/.well-known/x402.json", method: "GET" }],
    mcp: { package: "viper402-mcp", command: "npx -y viper402-mcp", env: ["VIPER402_API_URL", "SOLANA_PRIVATE_KEY (optional)"] },
  };
}

// ---------- OpenAPI 3.1 discovery document (x402scan-compatible) ----------
const usd = (price: string) => price.replace(/^\$/, "");

export function openApiDocument(config: Config) {
  const base = config.publicBaseUrl;
  const free = (operationId: string, summary: string) => ({
    get: {
      operationId,
      summary,
      security: [],
      responses: { "200": { description: "OK", content: { "application/json": { schema: { type: "object" } } } } },
    },
  });
  const paid = (
    operationId: string,
    summary: string,
    description: string,
    price: string,
    inputSchema: unknown,
    outputSchema: unknown,
    example: unknown,
    extraResponses: Record<string, unknown> = {},
  ) => ({
    post: {
      operationId,
      summary,
      description,
      tags: ["x402"],
      security: [{ x402PaymentSignature: [] }],
      "x-payment-info": {
        price: { mode: "fixed", currency: "USD", amount: usd(price) },
        protocols: [{ x402: {} }],
      },
      requestBody: { required: true, content: { "application/json": { schema: inputSchema } } },
      responses: {
        "200": { description: "Successful response", content: { "application/json": { schema: outputSchema, example } } },
        "400": { description: "Invalid request body" },
        "402": { description: config.basePayTo ? "Payment Required (x402 V2; challenge in the PAYMENT-REQUIRED header, accepts Solana USDC or Base USDC)" : "Payment Required (x402 V2; challenge in the PAYMENT-REQUIRED header)" },
        ...extraResponses,
      },
    },
  });
  return {
    openapi: "3.1.0",
    info: {
      title: config.serviceName,
      version: VERSION,
      contact: { name: "Viper402", url: "https://viper402.dev", email: "dev@viper402.dev" },
      description:
        "Headless pre-trade safety & swap-routing intelligence for autonomous Solana and Base trading agents. " + (config.basePayTo ? "Pay per call in USDC on Solana or Base via x402 V2." : "Pay per call in USDC on Solana via x402 V2.") + " No accounts, no API keys.",
      "x-guidance":
        "POST /v1/preflight with a JSON body {\"mint\":\"<SPL or Token-2022 mint>\"} to get a SAFE/CAUTION/BLOCK verdict, risk score, flags, and recommended slippage and priority fee ($0.01 USDC). " +
        "POST /v1/batch-preflight with {\"mints\":[\"<mint>\", ...]} (1 to 10 mints) to preflight a whole watchlist in one call and get per-mint verdicts plus SAFE/CAUTION/BLOCK/ERROR counts ($0.04 USDC). " +
        "POST /v1/holder-risk with {\"mint\":\"<mint>\"} to get top-holder, whale and LP concentration (raw and excluding DEX pools / protocol vaults), top 10 holders with labels, and a SAFE/CAUTION/BLOCK verdict ($0.025 USDC). " +
        "POST /v1/simulate-tx with {\"transaction\":\"<base64 unsigned Solana tx>\"} (optional signer, expectedProgramIds, maxSolOut) BEFORE signing any transaction to get a fail-closed SAFE/CAUTION/BLOCK verdict: drainer / takeover instruction flags, invoked programs with labels, and mainnet-simulated signer SOL and token deltas ($0.02 USDC). " +
        "POST /v1/base/preflight with {\"address\":\"0x<Base ERC-20 contract>\"} (optional amountUsd) to get a Base token SAFE/CAUTION/BLOCK verdict: honeypot and live buy/sell simulation, buy/sell tax, proxy / mintable / blacklist / pausable / owner-balance-control flags, Base DEX liquidity, volume and pair age, and holder concentration ($0.01 USDC). " +
        "POST /v1/build-safe-swap with {\"userPublicKey\",\"inputMint\",\"outputMint\",\"amountLamports\"} to get a preflight-gated, simulated unsigned Jupiter swap transaction ($0.015 USDC). " +
        "By default, unpaid /v1/* calls receive HTTP 402 with a base64 x402 V2 challenge in the PAYMENT-REQUIRED header. Retry with the signed payment in the PAYMENT-SIGNATURE header. " +
        "An optional free tier of 15 calls/day per IP is opt-in: send the header X-Viper402-Free-Tier: 1 (or true), or add ?free=1 (or ?free=true); once it is used up, those calls also receive HTTP 402. " +
        "Machine-readable catalog: GET /.well-known/x402. MCP server: npx -y viper402-mcp.",
    },
    servers: [{ url: base }],
    components: {
      securitySchemes: {
        x402PaymentSignature: {
          type: "apiKey",
          in: "header",
          name: "PAYMENT-SIGNATURE",
          description:
            "x402 V2 payment payload: base64-encoded JSON of the signed payment. Call the endpoint without payment to receive HTTP 402 with the challenge in the PAYMENT-REQUIRED header, sign one of its accepts[] entries, and retry with this header (the legacy X-PAYMENT header is also accepted). Invalid request bodies are rejected with HTTP 400 before payment verification or settlement.",
        },
      },
    },
    paths: {
      "/health": free("health", "Health check"),
      "/": free("discovery_root", "x402 discovery catalog"),
      "/.well-known/x402": free("discovery_well_known", "x402 discovery catalog"),
      "/openapi.json": free("openapi", "This OpenAPI document"),
      "/v1/feed/caught": free("feed_caught", "Live Caught-in-the-Wild public feed of real Solana & Base BLOCK verdicts"),
      "/v1/preflight": paid(
        "preflight",
        "Solana token pre-trade safety + execution preflight",
        "Pre-execution Solana token safety + execution check: mint/freeze authority, Token-2022 extensions, holder concentration, creation-slot bundles, Jupiter price impact, recommended slippage & priority fee.",
        config.priceUsd.preflight,
        preflightInputSchema,
        preflightOutputSchema,
        preflightExample,
      ),
      "/v1/batch-preflight": paid(
        "batch_preflight",
        "Batch Solana token pre-trade safety preflight (up to 10 mints)",
        "Batch pre-trade safety preflight for up to 10 Solana mints in one call: per-mint SAFE/CAUTION/BLOCK verdicts, risk scores and execution hints, plus summary counts. Failed mints are isolated as verdict ERROR.",
        config.priceUsd.batchPreflight,
        batchInputSchema,
        batchOutputSchema,
        batchExample,
      ),
      "/v1/holder-risk": paid(
        "holder_risk",
        "Solana top-holder, whale & LP concentration risk",
        "Resolves the top 20 token-account owners on-chain, labels DEX pools / protocol vaults / program PDAs, and returns raw and EOA-only top1/5/10/20 concentration, HHI, whale counts, LP %, top 10 holders and a SAFE/CAUTION/BLOCK verdict.",
        config.priceUsd.holderRisk,
        holderRiskInputSchema,
        holderRiskOutputSchema,
        holderRiskExample,
      ),
      "/v1/simulate-tx": paid(
        "simulate_tx",
        "Fail-closed Solana pre-sign transaction firewall",
        "Decodes a base64 legacy or v0 Solana transaction (Address Lookup Tables resolved), flags wallet-drainer and takeover instructions (System Assign, SPL SetAuthority, delegate approvals, foreign-destination CloseAccount, burns, unknown / unexpected programs), simulates it on mainnet (sigVerify off, blockhash replaced) and returns exact signer SOL and token deltas with a SAFE/CAUTION/BLOCK verdict. Any simulation error => BLOCK.",
        config.priceUsd.simulateTx,
        simulateTxInputSchema,
        simulateTxOutputSchema,
        simulateTxExample,
      ),
      "/v1/build-safe-swap": paid(
        "build_safe_swap",
        "Preflight-gated, simulated Jupiter swap transaction",
        "Runs the preflight gate (rejects BLOCK tokens with 422), builds a Jupiter swap with computed slippage and priority fee, and simulates it via Helius before returning the unsigned transaction.",
        config.priceUsd.buildSafeSwap,
        swapInputSchema,
        swapOutputSchema,
        swapExample,
        { "422": { description: "Token rejected by the preflight gate (verdict BLOCK)" } },
      ),
      "/v1/base/preflight": paid(
        "base_preflight",
        "Base ERC-20 pre-trade safety preflight",
        "Base (eip155:8453) ERC-20 safety check combining GoPlus contract permissions, Honeypot.is live buy/sell simulation, real-time KyberSwap/ParaSwap roundtrip sellability probe, and DexScreener Base liquidity into a SAFE/CAUTION/BLOCK verdict with risk score, taxes, sellability, contract flags, liquidity, holder concentration and optional price-impact estimate.",
        config.priceUsd.basePreflight,
        basePreflightInputSchema,
        basePreflightOutputSchema,
        basePreflightExample,
        { "502": { description: "Both security sources (GoPlus and Honeypot.is) unavailable; not charged" } },
      ),
      "/v1/base/batch-preflight": paid(
        "base_batch_preflight",
        "Batch Base ERC-20 pre-trade safety preflight (up to 10 tokens)",
        "Batch pre-trade safety preflight for up to 10 Base (eip155:8453) ERC-20 tokens in one call: per-token SAFE/CAUTION/BLOCK verdicts plus summary counts.",
        config.priceUsd.baseBatchPreflight,
        baseBatchInputSchema,
        baseBatchOutputSchema,
        baseBatchExample,
        { "502": { description: "All token preflights failed; not charged" } },
      ),
      "/v1/base/holder-risk": paid(
        "base_holder_risk",
        "Base ERC-20 top-holder, whale & LP concentration risk",
        "Combines GoPlus token_security, Honeypot.is top-50 holders, DexScreener pool labeling and optional RPC eth_getCode into raw and EOA concentration, HHI, LP lock %, creator/owner share and a SAFE/CAUTION/BLOCK verdict.",
        config.priceUsd.baseHolderRisk,
        baseHolderRiskInputSchema,
        baseHolderRiskOutputSchema,
        baseHolderRiskExample,
        { "502": { description: "Both GoPlus and Honeypot.is TopHolders unavailable; not charged" } },
      ),
      "/v1/base/simulate-tx": paid(
        "base_simulate_tx",
        "Fail-closed Base pre-sign transaction firewall",
        "Decodes ERC-20 / ERC-721 / Permit2 / Multicall / Base router calldata, screens targets & spenders via GoPlus address_security + approval_security and Sourcify v2, and simulates with eth_simulateV1. Any revert or RPC failure => BLOCK.",
        config.priceUsd.baseSimulateTx,
        baseSimulateTxInputSchema,
        baseSimulateTxOutputSchema,
        baseSimulateTxExample,
      ),
      "/v1/base/build-safe-swap": paid(
        "base_build_safe_swap",
        "Preflight-gated, simulated Base swap transaction",
        "Preflights non-canonical Base tokens (BLOCK -> 422), quotes and builds an unsigned swap via KyberSwap (ParaSwap/Velora fallback), includes an ERC-20 approvalTransaction when allowance is low, and simulates sequentially with eth_simulateV1.",
        config.priceUsd.baseBuildSafeSwap,
        baseSwapInputSchema,
        baseSwapOutputSchema,
        baseSwapExample,
        { "422": { description: "Token rejected by preflight (TOKEN_BLOCKED) or simulation reverted (SIMULATION_FAILED); not charged" } },
      ),
    },
  };
}

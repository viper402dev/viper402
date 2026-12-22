/**
 * Shared 1:1 deployer & cluster/bundle risk schema for Solana (/v1/holder-risk)
 * and Base (/v1/base/holder-risk) holder-risk responses.
 */

export interface DeployerRisk {
  deployerAddress: string | null;
  deployerPct: number | null;
  ownerAddress: string | null;
  ownerPct: number | null;
  priorTokensDeployed: number | null;
  ruggedFlag: boolean;
  hiddenOrReclaimableOwner: boolean;
  launchpad: string | null;
  flags: string[];
  source: "rugcheck" | "goplus" | "onchain" | "unavailable";
}

export interface ClusterRisk {
  detected: boolean;
  networkCount: number;
  insiderAccountCount: number;
  clusteredSupplyPct: number | null;
  largestClusterPct: number | null;
  lpLockedPct: number | null;
  flags: string[];
  source: "rugcheck" | "goplus" | "heuristic" | "unavailable";
}

export function emptyDeployerRisk(source: DeployerRisk["source"] = "unavailable"): DeployerRisk {
  return {
    deployerAddress: null,
    deployerPct: null,
    ownerAddress: null,
    ownerPct: null,
    priorTokensDeployed: null,
    ruggedFlag: false,
    hiddenOrReclaimableOwner: false,
    launchpad: null,
    flags: [],
    source,
  };
}

export function emptyClusterRisk(source: ClusterRisk["source"] = "unavailable"): ClusterRisk {
  return {
    detected: false,
    networkCount: 0,
    insiderAccountCount: 0,
    clusteredSupplyPct: null,
    largestClusterPct: null,
    lpLockedPct: null,
    flags: [],
    source,
  };
}

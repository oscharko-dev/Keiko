import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type {
  CommandTerminationEvidence,
  GitDeliveryBranchProtection,
} from "@oscharko-dev/keiko-contracts";
import {
  readGitRemoteUrl,
  readNodeGitBranchProtection,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { githubWorkspaceRepository } from "../github/workspaceRemote.js";
import { bindGitHubWorkspaceRemote } from "../github/workspaceBinding.js";
import type { GitHubDeliveryTransportDeps } from "./githubDeliveryTransport.js";
import { createGitHubMergeProvider } from "./githubMergeProvider.js";

export type GitDeliverySignatureRequirement = "required" | "not-required" | "unavailable";

export type GitDeliveryBranchProtectionPreflight =
  | { readonly outcome: "protected"; readonly protection: GitDeliveryBranchProtection }
  | { readonly outcome: "unprotected" }
  | { readonly outcome: "unknown" }
  | { readonly outcome: "unavailable" };

export type GitDeliveryBranchProtectionReader = (
  workspace: WorkspaceInfo,
  remoteAlias: string,
  branchName: string,
) => Promise<GitDeliveryBranchProtectionPreflight>;

export function githubOwnerAndRepoFromRemoteUrl(remoteUrl: string): string | undefined {
  // Checkout identity can omit user info. Connector dispatch still checks the original remote.
  const remoteIdentity = remoteUrl.replace(/^https:\/\/[^/@?#\s\\]+@/iu, "https://");
  return githubWorkspaceRepository(remoteIdentity, "https://github.com");
}

interface BranchProtectionConnector {
  readonly deps: GitHubDeliveryTransportDeps;
  readonly correlationId?: string | undefined;
  readonly current?: (() => boolean) | undefined;
}

function providerRepository(
  remoteUrl: string,
  connector: BranchProtectionConnector | undefined,
): string | undefined {
  if (connector === undefined) return githubOwnerAndRepoFromRemoteUrl(remoteUrl);
  const binding = bindGitHubWorkspaceRemote(connector.deps, remoteUrl);
  return binding === undefined
    ? undefined
    : `${binding.repository.owner}/${binding.repository.name}`;
}

/** Reuse the trusted protection classifier with the selected workspace remote and log port. */
export function createTrustedGitDeliveryBranchProtectionReader(
  onTerminated?: (evidence: CommandTerminationEvidence) => void,
  connector?: BranchProtectionConnector,
): GitDeliveryBranchProtectionReader {
  const terminationDeps = onTerminated !== undefined ? { onTerminated } : {};
  return async (workspace, remoteAlias, branchName) => {
    try {
      const processEnv = connector?.deps.env ?? process.env;
      const remoteUrl = await readGitRemoteUrl(
        { workspace, processEnv, ...terminationDeps },
        remoteAlias,
      );
      const ownerAndRepo = providerRepository(remoteUrl, connector);
      if (ownerAndRepo === undefined) return { outcome: "unavailable" };
      const provider =
        connector === undefined
          ? undefined
          : createGitHubMergeProvider(connector.deps, {
              workspace,
              remoteAlias,
              ...connector,
              onTerminated,
            });
      return await readNodeGitBranchProtection(
        { workspace, processEnv, ...terminationDeps, provider },
        { ownerAndRepo, baseBranchName: branchName },
      );
    } catch {
      return { outcome: "unavailable" };
    }
  };
}

export function signatureRequirementOf(
  preflight: GitDeliveryBranchProtectionPreflight,
): GitDeliverySignatureRequirement {
  if (preflight.outcome === "unavailable" || preflight.outcome === "unknown") return "unavailable";
  if (preflight.outcome === "unprotected") return "not-required";
  return preflight.protection.signaturesRequired ? "required" : "not-required";
}

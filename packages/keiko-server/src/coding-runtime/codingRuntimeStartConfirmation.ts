import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import type { CodingGitHubPodBinding } from "./codingGitHubPodMcp.js";
import type { CodingJiraPodBinding } from "./codingJiraPodBinding.js";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchConnectorScope,
  CodingWorkbenchModelSource,
  CodingWorkbenchRuntimePreference,
  CodingWorkbenchRuntimeSource,
  ModelReasoningEffort,
} from "@oscharko-dev/keiko-contracts";

const DIGEST = /^[a-f0-9]{64}$/u;

export interface CodingRuntimeStartConfirmationFacts {
  readonly requestId: string;
  readonly taskIntent: string;
  readonly requestedMode: CodingWorkbenchMode;
  readonly runtimePreference?: CodingWorkbenchRuntimePreference | undefined;
  readonly modelId?: string | undefined;
  readonly reasoningEffort?: ModelReasoningEffort | undefined;
  readonly projectMemoryEnabled: boolean;
  readonly operatorId: string;
  readonly taskId: string;
  readonly projectId: string;
  readonly projectDigest: string;
  readonly workspaceId: string;
  readonly workspaceRoot: string;
  readonly branchRef: string;
  readonly branchHeadDigest: string;
  readonly deploymentCeiling: CodingWorkbenchMode;
  readonly runtimeSource: CodingWorkbenchRuntimeSource;
  readonly modelSource: CodingWorkbenchModelSource;
  readonly modelProfileId: string;
  readonly issueBindingDigest?: string | undefined;
  /** The Jira Pod identity the run was bound to; a different Pod or credential is another claim. */
  readonly jiraPod?: CodingJiraPodBinding | undefined;
  readonly githubPod?: CodingGitHubPodBinding | undefined;
  /** The digest of the Knowledge Pods the run was bound to; another selection is another claim. */
  readonly knowledgePodDigest?: string | undefined;
  readonly connectorScopes?: readonly CodingWorkbenchConnectorScope[] | undefined;
  /**
   * The digest of the configured MCP server definitions the run admits (#4698 review): another
   * registry state or another selection is another claim. Absent for a run without a snapshot.
   */
  readonly mcpServersDigest?: string | undefined;
  readonly repositoryIdentity?: {
    readonly kind: "github-origin" | "foreign-origin" | "local";
    readonly digest: string;
  };
}

export interface CodingRuntimeStartConfirmationClaim {
  readonly requestId: string;
  readonly bindingDigest: string;
  readonly nowMs: number;
}

export interface CodingRuntimeConsumedStartConfirmation {
  readonly approvalDigest: string;
}

/**
 * Server-private adapter seam for the existing central action-confirmation authority. #2377 owns
 * the productive adapter. This issue deliberately provides no issuer or fallback approval store.
 */
export interface CodingRuntimeStartConfirmationConsumer {
  readonly consume: (
    claim: CodingRuntimeStartConfirmationClaim,
  ) => CodingRuntimeConsumedStartConfirmation | undefined;
}

export function codingRuntimeStartConfirmationClaim(
  facts: CodingRuntimeStartConfirmationFacts,
  nowMs: number,
): CodingRuntimeStartConfirmationClaim {
  return {
    requestId: facts.requestId,
    bindingDigest: sha256Hex(
      canonicalise({
        schema: "coding-runtime-start-confirmation-v1",
        requestId: facts.requestId,
        intent: {
          taskIntent: facts.taskIntent,
          requestedMode: facts.requestedMode,
          runtimePreference: facts.runtimePreference,
          modelId: facts.modelId,
          reasoningEffort: facts.reasoningEffort,
          projectMemoryEnabled: facts.projectMemoryEnabled,
        },
        operator: facts.operatorId,
        task: facts.taskId,
        ...(facts.issueBindingDigest === undefined
          ? {}
          : { issueBindingDigest: facts.issueBindingDigest }),
        ...(facts.jiraPod === undefined ? {} : { jiraPod: facts.jiraPod }),
        ...(facts.githubPod === undefined ? {} : { githubPod: facts.githubPod }),
        ...(facts.knowledgePodDigest === undefined
          ? {}
          : { knowledgePodDigest: facts.knowledgePodDigest }),
        ...(facts.connectorScopes === undefined
          ? {}
          : { connectorScopes: [...new Set(facts.connectorScopes)].sort(compareStrings) }),
        ...(facts.mcpServersDigest === undefined
          ? {}
          : { mcpServersDigest: facts.mcpServersDigest }),
        project: { id: facts.projectId, digest: facts.projectDigest },
        ...(facts.repositoryIdentity === undefined
          ? {}
          : { repositoryIdentity: facts.repositoryIdentity }),
        workspace: { id: facts.workspaceId, rootDigest: sha256Hex(facts.workspaceRoot) },
        branch: { ref: facts.branchRef, headDigest: facts.branchHeadDigest },
        mode: { requested: facts.requestedMode, ceiling: facts.deploymentCeiling },
        runtime: facts.runtimeSource,
        model: { source: facts.modelSource, profileId: facts.modelProfileId },
      }),
    ),
    nowMs,
  };
}

export function isConsumedRuntimeStartConfirmation(
  value: CodingRuntimeConsumedStartConfirmation | undefined,
): value is CodingRuntimeConsumedStartConfirmation {
  return value !== undefined && DIGEST.test(value.approvalDigest);
}

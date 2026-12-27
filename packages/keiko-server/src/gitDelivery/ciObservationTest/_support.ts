import type { DatabaseSync } from "node:sqlite";
import {
  isIssueBoundDraftDeliveryRecord,
  type DraftDeliveryRecord,
  type DraftDeliveryRepositoryBinding,
  type IssueBoundDraftDeliveryRecord,
} from "@oscharko-dev/keiko-contracts/runtime/draft-delivery";
import type { ReadinessSnapshot } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import type { VerifiedCommitResult } from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import { runMigrations } from "../../store/schema.js";
import {
  createCodingRuntimeSnapshotStore,
  type CodingRuntimeSnapshotStore,
} from "../../coding-runtime/codingRuntimeSnapshotStore.js";

import { githubComOrigin, githubOriginDigest } from "../../github/repositoryOrigin.js";

export const AT = "2026-09-05T00:00:00.000Z";
export const DIGEST = "a".repeat(64);
const ORIGIN = githubComOrigin("owner/repository");
export const REMOTE_DIGEST = githubOriginDigest(ORIGIN);
export const COMMIT: VerifiedCommitResult = {
  schemaVersion: "1",
  runId: "run-1",
  proposalId: "commit-1",
  envelopeDigest: DIGEST,
  runtimeAuthorityDigest: DIGEST,
  workspaceDigest: DIGEST,
  repositoryDigest: REMOTE_DIGEST,
  baseSha: "1".repeat(40),
  parentSha: "2".repeat(40),
  stagedTreeDigest: DIGEST,
  verificationEvidenceId: "verification-1",
  messageDigest: DIGEST,
  issueBindingDigest: DIGEST,
  status: "succeeded",
  reason: "completed",
  headSha: "3".repeat(40),
  committedTreeDigest: DIGEST,
  recordedAt: AT,
};
const INITIAL: IssueBoundDraftDeliveryRecord = {
  schemaVersion: "1",
  revision: 0,
  phase: "push-proposed",
  reason: "approval-required",
  proposalId: "push-1",
  proposalDigest: DIGEST,
  recordedAt: AT,
  binding: {
    runId: "run-1",
    workspaceDigest: DIGEST,
    runtimeAuthorityDigest: DIGEST,
    envelopeDigest: DIGEST,
    remoteDigest: REMOTE_DIGEST,
    issueBindingDigest: DIGEST,
    issueIdDigest: DIGEST,
    issueNumber: 1,
    repository: ORIGIN.ownerAndRepo,
    remoteAlias: "origin",
    baseRef: "dev",
    baseSha: "1".repeat(40),
    headRef: "feature/issue-1",
    headSha: "3".repeat(40),
    verifiedCommitProposalId: "commit-1",
    recoveryId: "delivery-1",
  },
};
// The same task-branch push without an issue: the binding an issue-free run on a verified
// github.com origin records from its first push (owner decision, 2026-10-30).
function repositoryBinding(): DraftDeliveryRepositoryBinding {
  const {
    issueBindingDigest: _binding,
    issueIdDigest: _issueId,
    issueNumber: _issueNumber,
    ...shared
  } = INITIAL.binding;
  return { ...shared, kind: "github-repository" };
}
function createRun(snapshots: CodingRuntimeSnapshotStore, issueFree: boolean): void {
  snapshots.create({
    schemaVersion: "1",
    runId: "run-1",
    state: "running",
    revision: 0,
    requestedMode: "autonomous-delivery",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: AT,
    updatedAt: AT,
    taskDigest: DIGEST,
    workspaceDigest: DIGEST,
    operatorDigest: DIGEST,
    authorityDigest: DIGEST,
    bindingDigest: DIGEST,
    provenanceDigest: DIGEST,
    patchByteCount: 0,
    modelRequestCount: 0,
    ...(issueFree
      ? {}
      : {
          issueBinding: {
            schemaVersion: "1",
            repositoryId: "repository-1",
            remoteDigest: REMOTE_DIGEST,
            issueNumber: 1,
            issueIdDigest: DIGEST,
            defaultBaseRef: "dev",
            contentRevisionDigest: DIGEST,
            bindingDigest: DIGEST,
          },
        }),
  });
}
/** The run's recorded delivery, which these fixtures always bind to an issue. */
export function recordedIssueDraft(
  snapshots: CodingRuntimeSnapshotStore,
): IssueBoundDraftDeliveryRecord | undefined {
  const draft = snapshots.get("run-1")?.draftDelivery;
  return draft !== undefined && isIssueBoundDraftDeliveryRecord(draft) ? draft : undefined;
}

export function createDraftRun(
  db: DatabaseSync,
  options: { readonly issueFree?: boolean } = {},
): CodingRuntimeSnapshotStore {
  runMigrations(db);
  const snapshots = createCodingRuntimeSnapshotStore(db);
  const issueFree = options.issueFree === true;
  createRun(snapshots, issueFree);
  const { issueBindingDigest: _issue, ...issueFreeCommit } = COMMIT;
  snapshots.recordVerifiedCommit(issueFree ? issueFreeCommit : COMMIT);
  const initial: DraftDeliveryRecord = issueFree
    ? { ...INITIAL, binding: repositoryBinding() }
    : INITIAL;
  snapshots.recordDraftDelivery(initial, null);
  const steps: readonly Pick<IssueBoundDraftDeliveryRecord, "phase" | "reason">[] = [
    { phase: "pushing", reason: "in-flight" },
    { phase: "pushed", reason: "completed" },
    { phase: "pr-proposed", reason: "approval-required" },
    { phase: "creating-pr", reason: "in-flight" },
    { phase: "draft-created", reason: "completed" },
  ];
  for (const [index, step] of steps.entries())
    snapshots.recordDraftDelivery(
      {
        ...initial,
        ...step,
        revision: index + 1,
        ...(step.phase === "draft-created"
          ? {
              pullRequest: {
                number: 17,
                externalId: "PR_17",
                url: `${ORIGIN.webUrl}/${ORIGIN.ownerAndRepo}/pull/17`,
                repository: ORIGIN.ownerAndRepo,
                headRepository: ORIGIN.ownerAndRepo,
                headRef: INITIAL.binding.headRef,
                headSha: INITIAL.binding.headSha,
                baseRef: INITIAL.binding.baseRef,
                baseSha: INITIAL.binding.baseSha,
                state: "open",
                isDraft: true,
              } as const,
            }
          : {}),
      },
      index,
    );
  return snapshots;
}
export function readySnapshot(): ReadinessSnapshot {
  const counts = { total: 0, passed: 0, failed: 0, pending: 0, blocked: 0, unknown: 0 };
  return {
    schemaVersion: "1",
    runId: INITIAL.binding.runId,
    remoteDigest: INITIAL.binding.remoteDigest,
    repository: INITIAL.binding.repository,
    prNumber: 17,
    baseRef: INITIAL.binding.baseRef,
    baseSha: INITIAL.binding.baseSha,
    headRef: INITIAL.binding.headRef,
    headSha: INITIAL.binding.headSha,
    requirementsVersion: "1",
    requirementsDigest: DIGEST,
    strictBaseRequired: false,
    observedAt: AT,
    expiresAt: "2026-09-05T00:01:00.000Z",
    evidenceRef: "ci-observation-1",
    complete: true,
    state: "technical-ready",
    reason: "required-checks-passed",
    requiredChecks: counts,
    advisoryChecks: counts,
    pullRequest: { status: "open", isDraft: true, conflict: "clear", baseCurrency: "current" },
    humanReview: {
      visibility: "complete",
      requiredCount: 0,
      approvedCount: 0,
      changesRequestedCount: 0,
    },
  };
}

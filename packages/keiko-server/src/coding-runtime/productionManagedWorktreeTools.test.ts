import type { VerificationAttemptLease } from "../gitDelivery/verifiedCommitTypes.js";
import { GOVERNED_WORKSPACE_SCAN_TOOL_MAX_DURATION_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  answerUnguardedChoice,
  openUnguardedCheckReason,
  resetUnguardedChoice,
  unguardedAllowed,
} from "./unguardedRunChoice.js";
import { allowUnguardedForTest } from "../test-support/unguarded-choice.js";
import {
  WINDOWS_SCRIPT_REFUSAL,
  windowsStepRefusal,
} from "@oscharko-dev/keiko-tools/internal/exec";
import { beginTurnAtWork, dropTurnAtWork, settleTurnAtWork } from "./nativeWriteGate.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { projectRuntimeAuthorityValue } from "./runtimeAuthorityProjection.js";
import { CommandDeniedError } from "@oscharko-dev/keiko-tools";
import * as tools from "@oscharko-dev/keiko-tools";
import { executeVerificationEnforced } from "../editor/verificationExecution.js";
import type { VerificationCommandPreview } from "../editor/verificationRunner.js";
import { verificationPlanDigest } from "./verificationApprovalPreview.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import * as sandbox from "@oscharko-dev/keiko-sandbox";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  writeFileSync,
  rmSync,
  openSync,
  closeSync,
  fstatSync,
  readFileSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Script } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as agents from "./opencodeAgents.js";

import type {
  CodeTaskGrantId,
  CommandTaskRunResult,
  CodingWorkbenchAuxiliaryStatus,
  CodingWorkbenchMode,
  CodingWorkbenchEventDecision,
  CodingWorkbenchRuntimeAuthorityFacts,
  VerificationReport,
  VerificationStatus,
} from "@oscharko-dev/keiko-contracts";
import { matchesOverallStatus } from "@oscharko-dev/keiko-contracts/runtime/verification";
import {
  buildAppliedLimits,
  runVerification,
  scriptTableDigest,
} from "@oscharko-dev/keiko-verification";
import type { GatewayFetchOptions } from "@oscharko-dev/keiko-model-gateway/internal/http";
import { GitWorktreeReadError } from "@oscharko-dev/keiko-tools/internal/git-worktree-snapshot-node";
import { GitRawWorktreeReadError } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { nodeWorkspaceFs, type WorkspaceDirEntry } from "@oscharko-dev/keiko-workspace/internal/fs";

import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  codingToolHumanDecisionPresentation,
  codingToolVerificationPresentation,
} from "./codingToolFacade.js";
import { createCodingRuntimeEditorMutationLeaseCoordinator } from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import { createMaterializedPatchRegistry } from "./materializedPatchRegistry.js";
import {
  createSecureWorkspaceTextReadPort,
  secureWorkspaceTextDigest,
} from "./secureWorkspaceTextRead.js";
import type { SecureWorkspaceTextReadProcess } from "./secureWorkspaceTextReadProcess.js";
import {
  encodeSecureWorkspaceReadResponse,
  encodeSecureWorkspaceSnapshotResponse,
} from "./secureWorkspaceTextReadProtocol.js";
import {
  catalogRuntimeFixture,
  RUNTIME_NOW,
} from "../tool-catalog/__fixtures__/catalogRuntimeFixture.js";
import {
  productionRuntimeAuthorityFacts,
  type ProductionWorkspaceAuthorityInput,
} from "./productionRuntimeWorkspaceAuthority.js";
import type { WorkspaceLifecycleService } from "../task-workspace/types.js";
import {
  CODING_TOOL_MAX_READ_BYTES,
  CODING_TOOL_READ_MAX_WINDOW_LINES,
  type CodingToolResult,
} from "./codingToolIpc.js";
import {
  UnguardedCheckChoiceError,
  PackageSelectionRequiredError,
  VerificationPlanChangedError,
  VerificationRunnerError,
  WorkspaceTrustRequiredError,
} from "../editor/verificationRunnerErrors.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { correlationIdOrUnknown } from "../correlation.js";
import { deferred } from "../_support.js";
import type {
  RepositorySemanticSearchLease,
  RepositorySemanticSearchResolver,
} from "./codingRuntimeControlPlane.js";
import {
  createProductionManagedWorktreeToolFacade,
  deriveOptionalToolAvailability,
  recordProposalApprovalResolutionFailure,
  resolveChildModelForRun,
  waitForRuntimeProposalApproval,
  createProjectScriptTrustPort,
  waitForWorkspaceScriptTrust,
  verificationLivenessRefusal,
  SCRIPT_TRUST_WAIT_CEILING_MS,
  type ProductionManagedWorktreeToolInput,
} from "./productionManagedWorktreeTools.js";
import { codingVerificationTargetDigest } from "./projectCheckTargets.js";
import {
  openCodeNativeCheckDigest,
  openCodeNativeVerificationKind,
} from "./opencodeNativePolicy.js";
import { dependencyBootstrapFailureSummary } from "./codingToolIpc.js";
import {
  codingToolApprovalBindingDigest,
  createCodingToolApprovalBridge,
} from "./codingToolApprovalBridge.js";
import type {
  CodingToolEditOutcome,
  CodingAcceptedInitializationReadPort,
} from "./codingToolFacadePorts.js";
import { createProductionAcceptedInitializationAuthority } from "./productionCodingRuntimeResolver.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import { createInMemoryRuntimeCapabilityStore } from "./runtimeCapabilityStore.js";
import type {
  SecureWorkspaceNativeFileIO,
  SecureWorkspaceTextReadPort,
} from "./secureWorkspaceTextRead.js";
import { humanDecisionToolResult } from "./codingToolFacade.js";
import { createOpenCodeV2HistoryProjection } from "./opencodeV2History.js";
import type { CodingToolNativeSettlementInput } from "./codingToolFacadePorts.js";
import { CodingRuntimeRunEffortLedger } from "./codingRuntimeRunEffort.js";
import { MAX_APPROVAL_CHALLENGE_TTL_MS } from "./codingRuntimeOrchestrator.js";
import {
  DEFAULT_VERIFICATION_LIMITS,
  DEPENDENCY_INSTALL_LIMITS,
  VERIFICATION_TOOL_MAX_DURATION_MS,
} from "@oscharko-dev/keiko-contracts/runtime/verification";
import { createServerApprovedSkillCatalog, type SkillCatalog } from "./skillCatalog.js";
import type { CiRepairExecutionBudget } from "./codingRuntimeCiRepairController.js";
import type {
  VerifiedCommitProposal,
  VerifiedCommitService,
} from "../gitDelivery/verifiedCommitTypes.js";
import type { CodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts";
import type { CiObservationService } from "../gitDelivery/ciObservationService.js";
import { commitVerificationReportPassed } from "../gitDelivery/verifiedCommitVerification.js";
import { readySnapshot } from "../gitDelivery/ciObservationTest/_support.js";
import { createResearchGrantRegistry } from "./researchGrantRegistry.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import type { DraftDeliveryService } from "../gitDelivery/draftDeliveryTypes.js";
import type { RuntimeGitService } from "../gitDelivery/runtimeGitService.js";
import {
  createVerificationRunnerManager,
  type VerificationExecutePort,
  type ScriptTrustDecision,
  type VerificationRunnerManager,
  type VerificationRunInput,
} from "../editor/verificationRunner.js";
import type { VerificationStepOutput } from "@oscharko-dev/keiko-verification";
import { createInMemoryUiStore } from "../store/index.js";
import { createCommandRunnerManager, type CommandRunnerManager } from "../command-runner.js";
import type { SpawnFn } from "@oscharko-dev/keiko-tools";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";
import { WINDOWS_HOST } from "../../../../tests/support/symlink-fixture.js";

// The person allowed checks without the Windows sandbox, unless a test asks first.
beforeEach(() => {
  allowUnguardedForTest("check");
});

const WINDOWS_PRE_EPOCH_MTIME_SKIP =
  "Windows utimes cannot plant a pre-epoch mtime on this host; the case runs on POSIX hosts";

const DIGEST = "a".repeat(64);
// #3873: through the production facade an edit is the replacement form with every member present;
// the port materializes it against the governed read of `src/a.ts`, bound to that read's digest.
const EDITED_TEXT = "old\n";
function replacementChangeset(): Record<string, unknown> {
  return {
    edits: [{ file: "src/a.ts", oldString: "old", newString: "new", replaceAll: false }],
    deletions: [],
    renames: [],
    files: [{ file: "src/a.ts", expectedContentHash: secureWorkspaceTextDigest(EDITED_TEXT) }],
    selectedFiles: ["src/a.ts"],
  };
}
const resolveWorkspaceRootAccess = (): WorkspaceRootAccess => ({
  kind: "managed-task" as const,
  canonicalRoot: "/managed/worktree",
  fs: nodeWorkspaceFs,
  repositoryRoot: "/repository",
});
const FACTS: CodingWorkbenchRuntimeAuthorityFacts = {
  binding: {
    taskId: "task-1",
    projectId: "project-1",
    projectDigest: DIGEST,
    workspaceId: projectRuntimeAuthorityValue("workspace", privateWorkspaceId("workspace-1")),
    workspaceRootDigest: DIGEST,
    branchRef: "issue-2376",
    branchHeadDigest: DIGEST,
  },
  actionClasses: ["workspace-read", "workspace-write", "verification"],
  connectorScopes: [],
  runtimeSource: "keiko-sidecar",
  modelSource: "keiko-model-gateway",
  budgetDigest: DIGEST,
  commandPolicyDigest: DIGEST,
  networkPolicyDigest: DIGEST,
  gatesDigest: DIGEST,
  branchConstraintsDigest: DIGEST,
  modelProfileDigest: DIGEST,
};

describe("production managed worktree tools", () => {
  it("settles a detached approval wait when live proposal review fails closed", async () => {
    const activity: ServerLogEvent[] = [];
    const diagnostics: ServerDiagnosticRecord[] = [];
    const failure = new Error("PRIVATE_WORKSPACE_PATH_SENTINEL");
    const probe = {
      review: (): never => {
        throw failure;
      },
      matchesApproval: vi.fn(() => false),
    };

    await expect(
      waitForRuntimeProposalApproval(probe, "proposal-drift", undefined, (error) => {
        recordProposalApprovalResolutionFailure(
          {
            authorityRef: { runId: "run-proposal-drift", envelopeDigest: DIGEST },
            activityLog: { write: (event): void => void activity.push(event) },
            diagnostics: { record: (record): void => void diagnostics.push(record) },
          },
          "commit",
          "proposal-drift",
          error,
        );
      }),
    ).resolves.toBe("unavailable");
    expect(activity).toEqual([
      expect.objectContaining({
        op: "coding-runtime.tool-result",
        correlationId: "run-proposal-drift",
        errorKind: "authority-denied",
        extra: expect.objectContaining({
          actionKind: "commit",
          proposalId: "proposal-drift",
          state: "approval-wait-failed",
          reason: "authority-resolution-failed",
          frames: expect.any(Array) as unknown,
          causeChain: expect.any(Array) as unknown,
        }) as unknown,
      }),
    ]);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        operation: "coding-runtime.tool-result",
        correlationId: "run-proposal-drift",
        errorClass: "Error",
        message: "runtime-approval-resolution-failed",
      }),
    ]);
    expect(JSON.stringify({ activity, diagnostics })).not.toContain(
      "PRIVATE_WORKSPACE_PATH_SENTINEL",
    );
    expect(probe.matchesApproval).not.toHaveBeenCalled();
  });

  // Owner decision 2026-09-26 (ADR-0124 D6): a declined proposal stays reviewable, so its wait reads
  // the decline first and never asks the review or the approval store again.
  it("settles a proposal wait as denied once the proposal was declined", async () => {
    const probe = {
      review: vi.fn(() => ({ expiresAtMs: Number.POSITIVE_INFINITY })),
      matchesApproval: vi.fn(() => false),
      declined: vi.fn(() => true),
    };

    await expect(waitForRuntimeProposalApproval(probe, "commit-declined")).resolves.toBe("denied");
    expect(probe.declined).toHaveBeenCalledWith("commit-declined");
    expect(probe.review).not.toHaveBeenCalled();
    expect(probe.matchesApproval).not.toHaveBeenCalled();
  });

  it("settles a proposal wait as unavailable, never denied, when the system refused it", async () => {
    const probe = {
      review: vi.fn(() => ({ expiresAtMs: Number.POSITIVE_INFINITY })),
      matchesApproval: vi.fn(() => false),
      declined: vi.fn(() => false),
      refused: vi.fn(() => true),
    };

    await expect(waitForRuntimeProposalApproval(probe, "commit-full")).resolves.toBe("unavailable");
    expect(probe.review).not.toHaveBeenCalled();
  });

  // The proposal is made before the wait with the same lifetime, so it ends first, by the time Keiko
  // needed to show it. However long that was, a look may fall between its end and the wait's.
  it.each([
    ["nobody answered", 2, undefined, "expired"],
    ["nobody answered", 30, undefined, "expired"],
    ["nobody answered", 5_000, undefined, "expired"],
    ["the person said no just before", 2, "denied", "denied"],
  ] as const)(
    "settles the wait for a proposal that ran out before it (%s, %i ms)",
    async (_case, gapMs, answer, outcome) => {
      vi.useFakeTimers();
      try {
        const expiresAtMs = Date.now() + MAX_APPROVAL_CHALLENGE_TTL_MS;
        await vi.advanceTimersByTimeAsync(gapMs);
        let declined = false;
        const probe = {
          review: (): { expiresAtMs: number } | undefined =>
            Date.now() < expiresAtMs ? { expiresAtMs } : undefined,
          matchesApproval: (): boolean => false,
          declined: (): boolean => declined,
        };
        const pending = waitForRuntimeProposalApproval(probe, "stage-ran-out");
        await vi.advanceTimersByTimeAsync(MAX_APPROVAL_CHALLENGE_TTL_MS - 1);
        declined = answer !== undefined;
        await vi.advanceTimersByTimeAsync(1);
        await expect(pending).resolves.toBe(outcome);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("settles the wait as unavailable when the proposal is taken away before its end", async () => {
    vi.useFakeTimers();
    try {
      const expiresAtMs = Date.now() + MAX_APPROVAL_CHALLENGE_TTL_MS;
      let live = true;
      const pending = waitForRuntimeProposalApproval(
        { review: () => (live ? { expiresAtMs } : undefined), matchesApproval: () => false },
        "stage-revoked",
      );
      await vi.advanceTimersByTimeAsync(1_000);
      live = false;
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toBe("unavailable");
    } finally {
      vi.useRealTimers();
    }
  });

  // Every proposal of a run waits here, and each kind maps the end of its wait by itself.
  it.each([
    ["git-stage", { action: "git", operation: "stage", paths: ["src/index.ts"] }],
    ["git-unstage", { action: "git", operation: "unstage", paths: ["src/index.ts"] }],
    ["commit", { action: "delivery", intent: "commit", message: "feat: unanswered" }],
    ["push", { action: "delivery", intent: "push" }],
    ["pull-request", { action: "delivery", intent: "pull-request", title: "feat: unanswered" }],
  ] as const)(
    "answers a %s proposal nobody decided with the expired decision",
    async (kind, ask) => {
      vi.useFakeTimers();
      try {
        const proposalId = `unanswered-${kind}`;
        const expiresAtMs = Date.now() + MAX_APPROVAL_CHALLENGE_TTL_MS;
        const waiting = { proposalId, status: "approval-required", reason: "approval-required" };
        // Building the proposal's review takes time that its life already counts.
        const proposed = (result: object): Promise<object> => {
          vi.setSystemTime(Date.now() + 40);
          return Promise.resolve(result);
        };
        const draft = (phase: string) => (): Promise<object> =>
          proposed({ status: "recorded", record: { phase, proposalId } });
        const binding = {};
        const service = {
          ...verificationService(),
          execute: (): Promise<object> =>
            proposed({ ...waiting, kind: kind.replace("git-", ""), pathCount: 1 }),
          propose: (): Promise<object> => proposed(waiting),
          proposePush: draft("push-proposed"),
          proposePullRequest: draft("pr-proposed"),
          review: (): object | undefined =>
            Date.now() < expiresAtMs
              ? { expiresAtMs, binding, approvalBinding: binding }
              : undefined,
          matchesApproval: (): boolean => false,
        };
        const activityLog: ServerLogEvent[] = [];
        const facade = governedCommitFacade({
          service: service as unknown as VerifiedCommitService,
          runtimeGitService: service as unknown as RuntimeGitService,
          draftDeliveryService: service as unknown as DraftDeliveryService,
          approvals: createCodingToolApprovalBridge(undefined),
          requestCommitApproval: vi.fn(),
          activityLog,
        });
        const pending = facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            ...ask,
            phase: "propose",
            actionId: "ask-1",
            idempotencyKey: "k",
          }),
        });
        await vi.advanceTimersByTimeAsync(MAX_APPROVAL_CHALLENGE_TTL_MS + 1_000);

        await expect(pending).resolves.toEqual(humanDecisionToolResult("expired"));
        expect(
          activityLog.find((event) => event.extra?.state === "approval-wait-settled")?.extra,
        ).toMatchObject({ actionKind: kind, proposalId, reason: "expired" });
      } finally {
        vi.useRealTimers();
      }
    },
  );

  // PR #3625: a commit proposal's ask is raised by the server itself, so a denial had nothing to
  // reply to. Before ADR-0124 D6 the denial ended the whole run and its abort released the wait; with
  // the run going on, the call held until the approval ceiling. The run's decline now settles it at
  // once, and the model reads the human's decision.
  it("answers a declined commit proposal at once with the human's decision", async () => {
    vi.useFakeTimers();
    try {
      const proposalId = "commit-3625-declined";
      const binding = { proposalId, runId: GOVERNED_RUN_ID, status: "approval-required" as const };
      const service = {
        ...verificationService(),
        propose: vi.fn(() => Promise.resolve({ ...binding, reason: "approval-required" as const })),
        review: vi.fn(() => ({ binding }) as unknown as VerifiedCommitProposal),
        matchesApproval: vi.fn(() => false),
      } as unknown as VerifiedCommitService;
      const approvals = createCodingToolApprovalBridge(service);
      const requestCommitApproval = vi.fn();
      const activityLog: ServerLogEvent[] = [];
      const facade = governedCommitFacade({
        service,
        approvals,
        requestCommitApproval,
        activityLog,
      });

      const pending = facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "delivery",
          actionId: "ses_1:call_commit_1",
          idempotencyKey: "delivery-key",
          intent: "commit",
          phase: "propose",
          message: "feat: declined",
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      // The ask names the call that waits for it, so that call's row reads "Waiting for approval".
      expect(requestCommitApproval).toHaveBeenCalledExactlyOnceWith(proposalId, "call_commit_1");
      let settled = false;
      void pending.then((): void => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe(false);

      approvals.declineProposal?.(GOVERNED_RUN_ID, proposalId);
      await vi.advanceTimersByTimeAsync(25);

      await expect(pending).resolves.toEqual(humanDecisionToolResult("denied"));
      const waitLine = activityLog.find(
        (event) =>
          event.op === "coding-runtime.tool-result" &&
          event.extra?.state === "approval-wait-settled",
      );
      expect(waitLine).toMatchObject({
        correlationId: GOVERNED_RUN_ID,
        extra: { actionKind: "commit", proposalId, reason: "denied" },
      });
      expect(waitLine?.errorKind).toBeUndefined();
      expect(waitLine?.level).not.toBe("warn");
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds an approval-required stage proposal until its exact approval is issued", async () => {
    vi.useFakeTimers();
    try {
      let approved = false;
      const proposal = {
        kind: "stage" as const,
        proposalId: "stage-3384",
        status: "approval-required" as const,
        reason: "approval-required" as const,
        pathCount: 1,
      };
      const requestStageApproval = vi.fn();
      const log: ServerLogEvent[] = [];
      const service = {
        execute: vi.fn(() => Promise.resolve(proposal)),
        review: vi.fn(() => proposal),
        matchesApproval: vi.fn(() => approved),
      } as unknown as RuntimeGitService;
      const facade = verificationFacade({
        runToReport: vi.fn(),
        records: [],
        runtimeGitService: service,
        requestStageApproval,
        log,
      });

      const pending = facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "git",
          operation: "stage",
          phase: "propose",
          paths: ["src/index.ts"],
          actionId: "ses_1:call_stage_1",
          idempotencyKey: "stage-1",
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(requestStageApproval).toHaveBeenCalledExactlyOnceWith("stage-3384", "call_stage_1");
      let settled = false;
      void pending.then((): void => {
        settled = true;
      });
      expect(settled).toBe(false);

      approved = true;
      await vi.advanceTimersByTimeAsync(25);
      await expect(pending).resolves.toMatchObject({
        status: "completed",
        git: { proposalId: "stage-3384", status: "ready", reason: "none" },
      });
      expect(log).toContainEqual(
        expect.objectContaining({
          op: "coding-runtime.tool-result",
          correlationId: "run-verification-3",
          extra: {
            completeness: "complete",
            loss: "none",
            actionKind: "git-stage",
            proposalId: "stage-3384",
            state: "approval-wait-settled",
            reason: "approved",
            waitCeilingMs: MAX_APPROVAL_CHALLENGE_TTL_MS,
          },
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // The proposal's own ask can lapse too: nobody decided in time. That is the expired decision, not
  // a revoked Git authority, so the row names the same closed cause as every other approval source.
  it("answers a stage proposal nobody decided in time with the expired decision", async () => {
    vi.useFakeTimers();
    try {
      const proposal = {
        kind: "stage" as const,
        proposalId: "stage-expired-1",
        status: "approval-required" as const,
        reason: "approval-required" as const,
        pathCount: 1,
      };
      const service = {
        execute: vi.fn(() => Promise.resolve(proposal)),
        review: vi.fn(() => proposal),
        matchesApproval: vi.fn(() => false),
      } as unknown as RuntimeGitService;
      const approvals = createCodingToolApprovalBridge(undefined, service);
      const facade = verificationFacade({
        runToReport: vi.fn(),
        records: [],
        runtimeGitService: service,
        requestStageApproval: vi.fn(),
        approvalProofVerifier: approvals,
        log: [],
      });
      const pending = facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "git",
          operation: "stage",
          phase: "propose",
          paths: ["src/index.ts"],
          actionId: "stage-1",
          idempotencyKey: "stage-1",
        }),
      });
      await vi.advanceTimersByTimeAsync(MAX_APPROVAL_CHALLENGE_TTL_MS + 1_000);
      const result = await pending;
      expect(result).toEqual(humanDecisionToolResult("expired"));
      expect(codingToolHumanDecisionPresentation(result)).toEqual({
        failureOrigin: "keiko-refused",
        refusalCause: "approval-expired",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("answers a declined stage proposal at once with the human's decision", async () => {
    vi.useFakeTimers();
    try {
      const proposal = {
        kind: "stage" as const,
        proposalId: "stage-3625-declined",
        status: "approval-required" as const,
        reason: "approval-required" as const,
        pathCount: 1,
      };
      const service = {
        execute: vi.fn(() => Promise.resolve(proposal)),
        review: vi.fn(() => proposal),
        matchesApproval: vi.fn(() => false),
      } as unknown as RuntimeGitService;
      const approvals = createCodingToolApprovalBridge(undefined, service);
      const log: ServerLogEvent[] = [];
      const facade = verificationFacade({
        runToReport: vi.fn(),
        records: [],
        runtimeGitService: service,
        requestStageApproval: vi.fn(),
        approvalProofVerifier: approvals,
        log,
      });

      const pending = facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "git",
          operation: "stage",
          phase: "propose",
          paths: ["src/index.ts"],
          actionId: "stage-1",
          idempotencyKey: "stage-1",
        }),
      });
      await vi.advanceTimersByTimeAsync(0);
      approvals.declineProposal?.("run-verification-3", proposal.proposalId);
      await vi.advanceTimersByTimeAsync(25);

      await expect(pending).resolves.toEqual(humanDecisionToolResult("denied"));
      expect(log).toContainEqual(
        expect.objectContaining({
          op: "coding-runtime.tool-result",
          correlationId: "run-verification-3",
          extra: expect.objectContaining({
            actionKind: "git-stage",
            proposalId: proposal.proposalId,
            state: "approval-wait-settled",
            reason: "denied",
          }) as unknown,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  // Coding Workbench run 13 (2026-09-10): the runtime Git service answered `undefined` for every
  // refusal it could not express as a Git result, and this port turned each one into
  // `git-authority-revoked`. A stage proposal refused for its size therefore told the model its Git
  // authority was gone, and the model stopped delivering. The service now names its refusal; only
  // `authority-revoked` may keep that code, and the two the model can act on carry guidance.
  it.each([
    ["authority-revoked", "git-authority-revoked", false],
    ["proposal-unknown", "git-proposal-unknown", true],
    ["execution-failed", "git-execution-failed", true],
  ] as const)(
    "reports a %s refusal of the runtime Git service as %s",
    async (reason, reasonCode, coached) => {
      const service = {
        execute: vi.fn(() => Promise.resolve({ kind: "refused", reason })),
      } as unknown as RuntimeGitService;
      const facade = verificationFacade({
        runToReport: vi.fn(),
        records: [],
        runtimeGitService: service,
      });
      const result = await facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "git",
          operation: "stage",
          phase: "execute",
          proposalId: "stage-3384",
          actionId: "stage-redeem",
          idempotencyKey: "stage-redeem",
        }),
      });
      expect(result).toMatchObject({ status: "failed", reasonCode });
      expect("guidance" in result).toBe(coached);
    },
  );

  it("routes a CI tool call to the confirmed-PR observer through the existing facade", async () => {
    const observe = vi.fn<CiObservationService["observe"]>(() =>
      Promise.resolve({ status: "observed", snapshot: readySnapshot(), retryAfterMs: 0 }),
    );
    const facade = verificationFacade({
      runToReport: vi.fn(),
      records: [],
      ciObservationService: { observe },
    });
    const result = await facade.execute({
      capability: "runtime-capability",
      body: JSON.stringify({
        action: "git",
        operation: "ci",
        actionId: "ci-1",
        idempotencyKey: "ci-1",
      }),
    });
    expect(result).toMatchObject({
      status: "completed",
      ci: { status: "observed", snapshot: readySnapshot() },
    });
    expect(observe).toHaveBeenCalledExactlyOnceWith();
  });
  // #3388: keiko_ci_status's bounded optional forceFresh threads through to the observer exactly
  // as supplied -- an omitted forceFresh keeps calling observe() with no argument at all (the
  // prior test pins that shape), never an explicit `undefined`.
  it("forwards an explicit forceFresh to the CI observer", async () => {
    const observe = vi.fn<CiObservationService["observe"]>(() =>
      Promise.resolve({ status: "observed", snapshot: readySnapshot(), retryAfterMs: 0 }),
    );
    const facade = verificationFacade({
      runToReport: vi.fn(),
      records: [],
      ciObservationService: { observe },
    });
    await facade.execute({
      capability: "runtime-capability",
      body: JSON.stringify({
        action: "git",
        operation: "ci",
        actionId: "ci-2",
        idempotencyKey: "ci-2",
        forceFresh: true,
      }),
    });
    expect(observe).toHaveBeenCalledExactlyOnceWith(true);
  });
  it("keeps an unavailable CI backend explicit and rejects model-selected PR targets", async () => {
    const facade = verificationFacade({ runToReport: vi.fn(), records: [] });
    const request = { action: "git", operation: "ci", actionId: "ci-1", idempotencyKey: "ci-1" };
    expect(
      await facade.execute({ capability: "runtime-capability", body: JSON.stringify(request) }),
    ).toMatchObject({ status: "failed", reasonCode: "capability-backend-unavailable" });
    expect(
      await facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({ ...request, prNumber: 99 }),
      }),
    ).toMatchObject({ status: "invalid" });
  });
  // A check runs project scripts, so what they wrote is the turn's to undo.
  it("counts a check that ran as a write of the turn working in the folder", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const workspaceRoot = process.cwd();
    const facade = verificationFacade({
      records,
      workspaceRoot,
      runToReport: () => Promise.resolve(verificationReport("passed")),
    });
    const turn = beginTurnAtWork(workspaceRoot);
    try {
      await facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "verification",
          verifierId: "test",
          actionId: "writes",
          idempotencyKey: "writes",
        }),
      });
      expect(turn.unnamed).toBe(true);
    } finally {
      dropTurnAtWork(turn);
    }
  });

  // Undo of a turn may take back what a check wrote only when that turn asked for the check.
  describe("a check that outlives the turn that asked for it", () => {
    const root = process.cwd();
    const deferred = <Value>(): {
      readonly promise: Promise<Value>;
      readonly resolve: (value: Value) => void;
    } => {
      let resolve: (value: Value) => void = () => undefined;
      const promise = new Promise<Value>((done) => {
        resolve = done;
      });
      return { promise, resolve };
    };
    const runCheck = (
      facade: ReturnType<typeof verificationFacade>,
      actionId: string,
    ): ReturnType<typeof facade.execute> =>
      facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "verification",
          verifierId: "test",
          actionId,
          idempotencyKey: actionId,
        }),
      });

    it("counts for its own turn while its commit proof is still open", async () => {
      const proof = deferred<boolean>();
      const completeVerification = vi.fn(() => proof.promise);
      const facade = verificationFacade({
        records: [],
        workspaceRoot: root,
        verifiedCommitService: { ...verificationService(), completeVerification },
        runToReport: () => Promise.resolve(verificationReport("passed")),
      });
      const first = beginTurnAtWork(root);
      const check = runCheck(facade, "proof");
      await vi.waitFor(() => {
        expect(completeVerification).toHaveBeenCalledOnce();
      });
      settleTurnAtWork(first);
      const next = beginTurnAtWork(root);
      try {
        proof.resolve(true);
        await check;
        expect(first.unnamed).toBe(true);
        expect(next).toMatchObject({ unnamed: false, shared: false });
      } finally {
        dropTurnAtWork(first);
        dropTurnAtWork(next);
      }
    });

    it("makes the folder shared for the next turn while its scripts still run", async () => {
      const scripts = deferred<VerificationReport>();
      const runToReport = vi.fn(() => scripts.promise);
      const facade = verificationFacade({ records: [], workspaceRoot: root, runToReport });
      const first = beginTurnAtWork(root);
      const check = runCheck(facade, "running");
      await vi.waitFor(() => {
        expect(runToReport).toHaveBeenCalledOnce();
      });
      settleTurnAtWork(first);
      const next = beginTurnAtWork(root);
      try {
        expect(next.shared).toBe(true);
        scripts.resolve(verificationReport("passed"));
        await check;
        expect(first.unnamed).toBe(true);
        expect(next.unnamed).toBe(false);
      } finally {
        dropTurnAtWork(first);
        dropTurnAtWork(next);
      }
    });

    it("counts a queued check for the turn that asked, not for the one it starts in", async () => {
      const scripts = deferred<VerificationReport>();
      const runToReport = vi
        .fn<ReportRunner>(() => Promise.resolve(verificationReport("passed")))
        .mockImplementationOnce(() => Promise.reject(new Error("runner-lost")))
        .mockImplementationOnce((input) => {
          input.onPlanStart?.();
          return scripts.promise;
        });
      const opened = deferred<undefined>();
      const beginVerification = vi.fn(async () => {
        await opened.promise;
        return { kind: "ticket" as const, ticket: {} };
      });
      const facade = verificationFacade({
        records: [],
        workspaceRoot: root,
        verifiedCommitService: { ...verificationService(), beginVerification },
        runToReport,
        ran: { startsNothing: true },
      });
      const first = beginTurnAtWork(root);
      const checks = [runCheck(facade, "ahead"), runCheck(facade, "queued")];
      await vi.waitFor(() => {
        expect(beginVerification).toHaveBeenCalledOnce();
      });
      settleTurnAtWork(first);
      const next = beginTurnAtWork(root);
      try {
        expect(next.shared).toBe(false);
        opened.resolve(undefined);
        await vi.waitFor(() => {
          expect(runToReport).toHaveBeenCalledTimes(2);
        });
        // The first check failed before its plan started, so it is no write of its turn.
        expect(first.unnamed).toBe(false);
        expect(next.shared).toBe(true);
        scripts.resolve(verificationReport("passed"));
        await Promise.all(checks);
        expect(first.unnamed).toBe(true);
        expect(next.unnamed).toBe(false);
      } finally {
        dropTurnAtWork(first);
        dropTurnAtWork(next);
      }
    });
  });

  it("does not publish or complete verification after its repair lease expires in the runner", async () => {
    let repairLive = true;
    const verificationBlocked = vi.fn();
    const executed = vi.fn();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const records: ServerDiagnosticRecord[] = [];
    const completeVerification = vi.fn<VerifiedCommitService["completeVerification"]>(() =>
      Promise.resolve(true),
    );
    const recordRefusedRun = vi.fn();
    const service = { ...verificationService(), completeVerification, recordRefusedRun };
    const settle = vi.fn();
    const facade = verificationFacade({
      records,
      events,
      verificationBlocked,
      verificationAdmitted: () => executed,
      verifiedCommitService: service,
      ciRepairBudget: {
        admitTool: () => ({ check: (): boolean => repairLive, settle }),
        admitModelCall: () => ({ accepted: true }),
        observed: vi.fn(),
      },
      runToReport: async () => {
        await Promise.resolve();
        repairLive = false;
        return verificationReport("passed");
      },
    });
    expect(
      await facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "verification",
          verifierId: "test",
          actionId: "late",
          idempotencyKey: "late",
        }),
      }),
    ).toMatchObject({ status: "failed" });
    expect(recordRefusedRun).toHaveBeenCalledOnce();
    expect(completeVerification).not.toHaveBeenCalled();
    expect(events).toEqual([]);
    expect(executed).not.toHaveBeenCalled();
    expect(verificationBlocked).toHaveBeenCalledExactlyOnceWith("verification-authority-revoked");
    expect(records).toContainEqual(
      expect.objectContaining({
        operation: "coding-runtime.verification",
        errorClass: "verification-authority-revoked",
        // The lapsed repair lease is a GUARD rejection; the diagnostic says so (run 12, 2026-09-10).
        code: "guard-rejected",
      }),
    );
    expect(settle).toHaveBeenCalledOnce();
  });
  function enableWindowsShellForTest(): void {
    const offer = vi.spyOn(agents, "windowsWorkbenchShellEnabled").mockReturnValue(true);
    onTestFinished(() => {
      offer.mockRestore();
    });
  }

  // PR #4064 review (6390703192): the verifier's container backend on macOS installed Linux
  // bindings into the tree the native runtime's shell uses. A native run's verification names the
  // host platform, so the bootstrap refuses an install for another one. The Windows mapped
  // shell shares the same installed dependencies.
  it.each([
    ["native", false, { os: process.platform, cpu: process.arch }],
    ["direct", true, { os: process.platform, cpu: process.arch }],
    ["direct", false, undefined],
    ["code-mode", true, undefined],
    [undefined, false, undefined],
  ] as const)(
    "hands a %s run's host platform to the verifier's bootstrap with mapped shell %s",
    async (profile, windowsMappedShell, host) => {
      if (windowsMappedShell) enableWindowsShellForTest();
      const inputs: VerificationRunInput[] = [];
      const notify = vi.fn();
      const facade = verificationFacade({
        records: [],
        onWindowsWorkbenchHost: notify,
        windowsMappedShell,
        ...(profile === undefined ? {} : { toolProfile: profile }),
        runToReport: (input) => {
          expect(input.beforeEffect?.()).toBe(true);
          input.onWindowsWorkbenchHost?.();
          inputs.push(input);
          return Promise.resolve(verificationReport("passed"));
        },
      });
      await facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "verification",
          verifierId: "test",
          actionId: "host-platform",
          idempotencyKey: "host-platform",
        }),
      });
      expect(inputs).toHaveLength(1);
      expect(notify).toHaveBeenCalledOnce();
      expect(inputs[0]?.sharedHostPlatform).toEqual(host);
      expect(inputs[0]?.windowsWorkbenchHost).toBe(true);
      expect(inputs[0]?.beforeEffect?.()).toBe(false);
    },
  );

  it("routes reads through the secure workspace port and rechecks live authority", async () => {
    let live = true;
    const readText = vi.fn(() => Promise.resolve({ ok: true as const, text: "private source" }));
    const facade = createProductionManagedWorktreeToolFacade({
      authority: {
        revalidateCapabilityForMutation: () =>
          live
            ? { ok: true as const, envelope: authorizedEnvelope() }
            : { ok: false as const, reason: "workspace-drift" as const },
        resolveCapabilityForDelegation: () =>
          live
            ? { ok: true as const, envelope: authorizedEnvelope() }
            : { ok: false as const, reason: "workspace-drift" as const },
      },
      authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      resolveWorkspaceRootAccess,
      authorityExpiresAt: "2099-01-01T00:00:00.000Z",
      effectiveMode: "supervised-coding",
      deploymentCeiling: "supervised-coding",
      liveFacts: () => FACTS,
      secureWorkspaceTextRead: { readText },
      editorAgentClient: {
        action: () =>
          Promise.resolve({
            ok: false as const,
            error: { kind: "route" as const, code: "denied", message: "denied" },
          }),
      },
      invocationRegistry: createCodingToolInvocationRegistry(),
      verificationRunner: { runToReport: vi.fn() },
      onRuntimeEvent: vi.fn(),
    });
    const body = JSON.stringify({
      action: "read",
      actionId: "action-1",
      idempotencyKey: "key-1",
      relativePath: "src/example.ts",
    });

    await expect(facade.execute({ body, capability: "opaque-capability" })).resolves.toMatchObject({
      status: "completed",
      read: { text: "private source" },
    });
    live = false;
    await expect(
      facade.execute({ body: body.replace("key-1", "key-2"), capability: "opaque-capability" }),
    ).resolves.toMatchObject({ status: "denied" });
    expect(readText).toHaveBeenCalledOnce();
  });

  // #3612: the governed ask checks a changeset's base digests before the human sees it. The check
  // reads through the same secure read as keiko_workspace_read and answers with the very digest that
  // read reports, never a second formula.
  // Owner decision (ADR-0124 D6): contained routine edits use the medium-risk policy. Ask mode
  // reviews the diff; Supervised and Full access apply it through the same governed patch boundary.
  // Owner decision Q2 (2026-10-07, ADR-0138 D2): a deletion and a rename take the SAME medium risk
  // as an edit, so Supervised applies them without a review exactly like an edit; pinned per mode so
  // a change of that decision is deliberate.
  const REVIEW_CHANGESETS = {
    edit: replacementChangeset(),
    deletion: {
      edits: [],
      deletions: ["src/a.ts"],
      renames: [],
      files: [{ file: "src/a.ts", expectedContentHash: secureWorkspaceTextDigest(EDITED_TEXT) }],
      selectedFiles: ["src/a.ts"],
    },
    rename: {
      edits: [],
      deletions: [],
      renames: [{ from: "src/a.ts", to: "src/b.ts" }],
      files: [
        { file: "src/a.ts", expectedContentHash: secureWorkspaceTextDigest(EDITED_TEXT) },
        { file: "src/b.ts", expectedContentHash: secureWorkspaceTextDigest("") },
      ],
      selectedFiles: ["src/a.ts", "src/b.ts"],
    },
  } as const;
  it.each(
    (
      [
        ["governed-assist", true],
        ["supervised-coding", false],
        ["autonomous-delivery", false],
      ] as const
    ).flatMap(([mode, review]) =>
      (["edit", "deletion", "rename"] as const).map((kind) => [mode, review, kind] as const),
    ),
  )(
    "derives editor review policy for %s (requiresReview=%s, %s)",
    async (
      effectiveMode: CodingWorkbenchMode,
      requiresReview: boolean,
      kind: keyof typeof REVIEW_CHANGESETS,
    ) => {
      const order: string[] = [];
      const activity: ServerLogEvent[] = [];
      const register = vi.fn((): boolean => {
        order.push("register");
        return true;
      });
      const facade = createProductionManagedWorktreeToolFacade({
        authority: {
          revalidateCapabilityForMutation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(),
          }),
          resolveCapabilityForDelegation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(),
          }),
        },
        authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
        workspaceRoot: "/managed/worktree",
        resolveWorkspaceRootAccess,
        authorityExpiresAt: "2099-01-01T00:00:00.000Z",
        effectiveMode,
        deploymentCeiling: "autonomous-delivery",
        liveFacts: () => FACTS,
        secureWorkspaceTextRead: {
          readText: ({ relativePath }) =>
            Promise.resolve(
              relativePath === "src/a.ts"
                ? { ok: true as const, text: EDITED_TEXT }
                : { ok: false as const, reason: "not-found" as const },
            ),
        },
        editorAgentClient: {
          action: (action) => {
            order.push("action");
            return Promise.resolve({
              ok: true as const,
              value: {
                result: {
                  schemaVersion: "1" as const,
                  actionId: action.actionId,
                  sessionId: action.sessionId,
                  status: "queued" as const,
                },
              },
            });
          },
        },
        mutationLeaseCoordinator: {
          register,
          discard: vi.fn((): boolean => true),
          waitForMutation: () => Promise.resolve("succeeded"),
        },
        activityLog: { write: (event): void => void activity.push(event) },
        invocationRegistry: createCodingToolInvocationRegistry(),
        verificationRunner: { runToReport: vi.fn() },
        onRuntimeEvent: vi.fn(),
      });

      await expect(
        facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "edit",
            actionId: "edit-1",
            idempotencyKey: "edit-key-1",
            changeset: REVIEW_CHANGESETS[kind],
          }),
        }),
      ).resolves.toMatchObject({ status: "completed" });
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ requiresReview }));
      expect(order).toEqual(["register", "action"]);
      const reviewDecision = activity.find(
        (event) => event.op === "coding-runtime.editor-review.decided",
      );
      expect(
        expectActivityLogProof(
          "coding-runtime.editor-review.decided.emitted-line",
          formatActivityLogProofLine(reviewDecision ?? {}),
        ),
      ).toMatchObject({
        mode: effectiveMode,
        risk: "medium",
        disposition: requiresReview ? "review-required" : "allowed",
      });
    },
  );

  it.each(["supervised-coding", "autonomous-delivery"] as const)(
    "forwards the internal allowed changeset port in %s",
    async (effectiveMode) => {
      const browserAction = vi.fn();
      const register = vi.fn((): true => true);
      const apply = vi.fn<
        NonNullable<ProductionManagedWorktreeToolInput["serverRuntimeChangeset"]>
      >((input) =>
        Promise.resolve({
          schemaVersion: "1",
          actionId: input.action.actionId,
          sessionId: input.action.sessionId,
          status: "succeeded",
        }),
      );
      const facade = createProductionManagedWorktreeToolFacade({
        authority: {
          revalidateCapabilityForMutation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(),
          }),
          resolveCapabilityForDelegation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(),
          }),
        },
        authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
        workspaceRoot: "/managed/worktree",
        resolveWorkspaceRootAccess,
        authorityExpiresAt: "2099-01-01T00:00:00.000Z",
        effectiveMode,
        deploymentCeiling: "autonomous-delivery",
        liveFacts: () => FACTS,
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: true as const, text: EDITED_TEXT }),
        },
        editorAgentClient: { action: browserAction },
        serverRuntimeChangeset: apply,
        mutationLeaseCoordinator: {
          register,
          discard: vi.fn(),
          waitForMutation: () => Promise.resolve("succeeded"),
        },
        activityLog: { write: vi.fn() },
        invocationRegistry: createCodingToolInvocationRegistry(),
        verificationRunner: { runToReport: vi.fn() },
        onRuntimeEvent: vi.fn(),
      });
      expect(
        await facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "edit",
            actionId: "direct-edit",
            idempotencyKey: "direct-key",
            changeset: replacementChangeset(),
          }),
        }),
      ).toMatchObject({ status: "completed" });
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ requiresReview: false }));
      expect(apply).toHaveBeenCalledOnce();
      expect(browserAction).not.toHaveBeenCalled();
    },
  );

  it.each(["same-clock", "clock-moved"] as const)(
    "captures original verification admission before a later edit (%s)",
    async (clock) => {
      vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
      const ledger = new CodingRuntimeRunEffortLedger();
      ledger.begin("run-verification-3");
      ledger.edit("run-verification-3");
      const revision = (): number | undefined => ledger.verificationRevision("run-verification-3");
      const admittedRevision = revision();
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const facade = verificationFacade({
        records: [],
        events,
        verificationRevision: revision,
        runToReport: (): Promise<VerificationReport> => {
          ledger.edit("run-verification-3");
          if (clock === "clock-moved") vi.spyOn(Date, "now").mockReturnValue(1);
          return Promise.resolve(verificationReport("passed"));
        },
      });
      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "revision-proof",
          idempotencyKey: "revision-proof",
          verifierId: "test",
        }),
      });
      const event = events.find((entry) => entry.kind === "verification-summarized");
      expect(event?.verificationEditRevision).toBeDefined();
      expect(event?.verificationEditRevision).toBe(admittedRevision);
      ledger.verification(
        "run-verification-3",
        true,
        event?.verificationTargetDigest,
        event?.verificationEditRevision,
      );
      expect(ledger.needsVerification("run-verification-3")).toBe(true);
      vi.restoreAllMocks();
    },
  );

  it("returns bounded actionable diagnostics for a failed verifier without exposing its workspace root", async () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(failedVerificationReport()),
      records: [],
      events,
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-diagnostics",
        idempotencyKey: "verification-diagnostics-key",
        verifierId: "test",
      }),
    });

    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_FAILED",
      verificationFailure: {
        summary: "test failed; 1 structured failure location",
        locations: [
          {
            file: "ci/numerical-stability.test.js",
            line: 19,
            column: 5,
            message: "expected the stable average to remain finite",
          },
        ],
        truncated: true,
      },
    });
    expect(JSON.stringify(result)).not.toContain("/managed/worktree");
    expect(JSON.stringify(result)).not.toContain("PRIVATE_FAILURE_CANARY");
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "verification-summarized",
        failureLocationCount: 1,
        failureLocationsTruncated: true,
        verificationTargetDigest: codingVerificationTargetDigest("test"),
        verificationSummary: {
          verifierId: "test",
          status: "failed",
          passedCount: 0,
          failedCount: 1,
          skippedCount: 0,
          durationMs: failedVerificationReport().durationMs,
        },
      }),
    );
  });

  // #3452: modelVerificationFailure/stepFailure/dependencyBootstrapFailure match a failureOutput
  // entry to the step it names (kind + scriptName), or to "dependencies" when the bootstrap itself
  // failed, and attach only that excerpt to the model-facing failure.
  it("attaches the failed step's matching failureOutput excerpt to verificationFailure.excerpt", async () => {
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(failedVerificationReport()),
      failureOutput: [
        { step: "test", scriptName: "test", excerpt: "1 test failed: expected true, got false" },
      ],
      records: [],
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-excerpt",
        idempotencyKey: "verification-excerpt-key",
        verifierId: "test",
      }),
    });

    if (result.status !== "failed") throw new Error("expected a failed verification result");
    expect(result.verificationFailure?.excerpt).toBe("1 test failed: expected true, got false");
  });

  // The producer half of the bootstrap-failure pin; the facade half is
  // codingToolFacade.dependencyFailure.test.ts. A failed dependency install reaches the model with its
  // closed summary, the install's own output excerpt and the dependency record. Before bb585534a the
  // summary carried free text, the facade's closed admission refused it, and the whole failure
  // (reason, excerpt and record) was dropped before the model saw it (found by this test pass).
  it("forwards a failed dependency bootstrap to the model with its summary, excerpt and record", async () => {
    const dependencies = {
      state: "failed",
      lockfile: "absent",
      exitCode: 1,
      durationMs: 900,
      detail: "npm install failed (exit 1)",
    } as const;
    const facade = verificationFacade({
      runToReport: () =>
        Promise.resolve({ ...verificationReport("failed"), results: [], dependencies }),
      failureOutput: [
        { step: "dependencies", scriptName: undefined, excerpt: "npm ERR! code E404" },
      ],
      records: [],
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-bootstrap",
        idempotencyKey: "verification-bootstrap-key",
        verifierId: "test",
      }),
    });

    if (result.status !== "failed") throw new Error("expected a failed verification result");
    expect(result.verificationFailure).toEqual({
      summary: dependencyBootstrapFailureSummary("failed"),
      locations: [],
      truncated: false,
      excerpt: "npm ERR! code E404",
      dependencies,
    });
  });

  it("does not attach an excerpt captured for a different step", async () => {
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(failedVerificationReport()),
      failureOutput: [
        { step: "lint", scriptName: "lint", excerpt: "unrelated lint failure output" },
      ],
      records: [],
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-mismatched-excerpt",
        idempotencyKey: "verification-mismatched-excerpt-key",
        verifierId: "test",
      }),
    });

    if (result.status !== "failed") throw new Error("expected a failed verification result");
    expect(result.verificationFailure?.excerpt).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain("unrelated lint failure output");
  });

  it("threads live proxy and CA settings into the governed research transport", async () => {
    const registry = createResearchGrantRegistry();
    const now = Date.now();
    registry.register(
      "run-1",
      {
        grantId: "grant-1" as CodeTaskGrantId,
        domains: ["docs.example.org"],
        expiresAt: new Date(now + 60_000).toISOString(),
        queryTextDigest: { outcome: "absent" },
      },
      undefined,
      DIGEST,
      now,
    );
    const calls: GatewayFetchOptions[] = [];
    const facade = createProductionManagedWorktreeToolFacade({
      authority: {
        revalidateCapabilityForMutation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
        resolveCapabilityForDelegation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
      },
      authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      resolveWorkspaceRootAccess,
      authorityExpiresAt: "2099-01-01T00:00:00.000Z",
      effectiveMode: "supervised-coding",
      deploymentCeiling: "supervised-coding",
      liveFacts: () => ({ ...FACTS, actionClasses: [...FACTS.actionClasses, "network-egress"] }),
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
      editorAgentClient: {
        action: () =>
          Promise.resolve({
            ok: false as const,
            error: { kind: "route" as const, code: "denied", message: "denied" },
          }),
      },
      invocationRegistry: createCodingToolInvocationRegistry(),
      verificationRunner: { runToReport: vi.fn() },
      onRuntimeEvent: vi.fn(),
      researchGrantRegistry: registry,
      gatewayEgress: () => ({
        httpsProxy: "https://proxy.example",
        httpProxy: "http://proxy.example",
        noProxy: ["docs.example.org"],
        caBundlePath: "/etc/keiko/ca.pem",
      }),
      researchFetchImpl: (_url, options) => {
        calls.push(options);
        return Promise.resolve(new Response("ok", { status: 200 }));
      },
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "egress",
        actionId: "research-1",
        idempotencyKey: "research-key-1",
        target: "https://docs.example.org/",
      }),
    });
    expect(result).toMatchObject({ status: "completed" });
    expect(calls[0]?.egress).toMatchObject({
      httpsProxy: "https://proxy.example",
      httpProxy: "http://proxy.example",
      noProxy: ["docs.example.org"],
      caBundlePath: "/etc/keiko/ca.pem",
      denyLoopback: true,
    });
  });

  // ADR-0147 D3, autonomous-delivery amendment (owner decision, 2026-09-10): a completed governed
  // effect in `autonomous-delivery` admits the worktree's current manifest for the run; a failed
  // effect admits nothing, and the two modes that ask before risky work never admit.
  it.each([
    ["autonomous-delivery", "none", 1],
    ["autonomous-delivery", "timed-out", 0],
    ["autonomous-delivery", "non-zero-exit", 0],
    ["supervised-coding", "none", 0],
    ["governed-assist", "none", 0],
  ] as const)(
    "admits the run's manifest after a completed command in %s (failure %s → %d admission)",
    async (mode, failureReason, admissions) => {
      const admitRunManifest = vi.fn();
      const execute = vi.fn((): Promise<CommandTaskRunResult> =>
        Promise.resolve({
          schemaVersion: "1",
          runId: "command-run-1",
          taskId: "npm-script:test",
          kind: "test",
          exitCode: failureReason === "none" ? 0 : 1,
          durationMs: 1,
          truncated: false,
          timedOut: failureReason === "timed-out",
          failureReason,
          stdout: "",
          stderr: "",
        }),
      );
      const liveFacts: CodingWorkbenchRuntimeAuthorityFacts = {
        ...FACTS,
        actionClasses: ["workspace-read", "workspace-write", "verification", "command-execution"],
      };
      const facade = createProductionManagedWorktreeToolFacade({
        authority: {
          revalidateCapabilityForMutation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
          resolveCapabilityForDelegation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
        },
        authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
        workspaceRoot: "/managed/worktree",
        resolveWorkspaceRootAccess,
        authorityExpiresAt: "2099-01-01T00:00:00.000Z",
        effectiveMode: mode,
        deploymentCeiling: "autonomous-delivery",
        liveFacts: () => liveFacts,
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () =>
            Promise.resolve({
              ok: false as const,
              error: { kind: "route" as const, code: "denied", message: "denied" },
            }),
        },
        invocationRegistry: createCodingToolInvocationRegistry(),
        commandRunner: { execute },
        verificationRunner: { runToReport: vi.fn() },
        admitRunManifest,
        onRuntimeEvent: vi.fn(),
      });

      await facade.execute({
        capability: "runtime-capability",
        body: JSON.stringify({
          action: "command",
          commandId: "npm-script:test",
          actionId: "command-1",
          idempotencyKey: "command-1",
        }),
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(admitRunManifest).toHaveBeenCalledTimes(admissions);
    },
  );

  // Same admittingRunManifest wrapper as the command port above, applied to the edit port: a
  // completed edit effect in `autonomous-delivery` admits the run's manifest, a failed one admits
  // nothing (ADR-0147 D3, autonomous-delivery amendment, owner decision 2026-09-10).
  function baseEditAdmissionInput(): Omit<
    ProductionManagedWorktreeToolInput,
    "admitRunManifest" | "onRuntimeEvent"
  > {
    const invocationRegistry = createCodingToolInvocationRegistry();
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry,
      cancelPendingByAuthorityRun: () => 0,
    });
    const register = vi.fn(coordinator.register);
    // Only the editor receiving this exact action can claim and settle its registration.
    // A refusal before claim leaves the producer to withdraw the pending review.
    const action = vi.fn<ProductionManagedWorktreeToolInput["editorAgentClient"]["action"]>(
      (posted) => {
        const registration = register.mock.calls.at(-1)?.[0];
        if (
          registration?.actionId !== posted.actionId ||
          registration.sessionId !== posted.sessionId ||
          registration.idempotencyKey !== posted.idempotencyKey
        )
          throw new Error("Missing registered edit");
        if (
          !coordinator.lease.claim(registration) ||
          !coordinator.lease.complete(registration, true)
        )
          throw new Error("Edit did not settle");
        return Promise.resolve({
          ok: true as const,
          value: {
            result: {
              schemaVersion: "1" as const,
              actionId: posted.actionId,
              sessionId: posted.sessionId,
              status: "queued" as const,
            },
          },
        });
      },
    );
    return {
      authority: {
        revalidateCapabilityForMutation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(),
        }),
        resolveCapabilityForDelegation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(),
        }),
      },
      authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      resolveWorkspaceRootAccess,
      authorityExpiresAt: "2099-01-01T00:00:00.000Z",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      liveFacts: () => FACTS,
      secureWorkspaceTextRead: {
        readText: () => Promise.resolve({ ok: true as const, text: EDITED_TEXT }),
      },
      mutationLeaseCoordinator: { ...coordinator, register },
      invocationRegistry,
      editorAgentClient: { action },
      verificationRunner: { runToReport: vi.fn() },
    };
  }

  it.each([
    ["completed", 1],
    ["failed", 0],
  ] as const)(
    "admits the run's manifest after a %s edit in autonomous-delivery (→ %d admission)",
    async (outcome, admissions) => {
      const admitRunManifest = vi.fn();
      const input = baseEditAdmissionInput();
      const action = vi.mocked(input.editorAgentClient.action);
      if (outcome === "failed")
        action.mockResolvedValueOnce({
          ok: false,
          error: { kind: "route", code: "denied", message: "denied" },
        });
      const facade = createProductionManagedWorktreeToolFacade({
        ...input,
        admitRunManifest,
        onRuntimeEvent: vi.fn(),
      });

      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "edit",
          actionId: "edit-1",
          idempotencyKey: "edit-key-1",
          changeset: replacementChangeset(),
        }),
      });
      expect(action).toHaveBeenCalledOnce();
      expect(admitRunManifest).toHaveBeenCalledTimes(admissions);
    },
  );

  // FU-1214-13.1: the context this facade is given already carries the run's expiry as a pause moved
  // it. Crediting the pause a second time made reads and edits disagree about the run's expiry.
  it("applies an edit of a resumed run, whose expiry already counts the pause", async () => {
    const input = baseEditAdmissionInput();
    const current = "export const value = 1;\n";
    // What the real authority offers beside the two methods the facade is typed to use.
    const resumed = Object.assign({}, input.authority, {
      activeExpiresAt: (_runId: string, issuedAt: string): string =>
        new Date(Date.parse(issuedAt) + 3 * 3_600_000).toISOString(),
    });
    const facade = createProductionManagedWorktreeToolFacade({
      ...input,
      authority: resumed,
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: true, text: current }) },
      onRuntimeEvent: vi.fn(),
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "edit",
        actionId: "edit-1",
        idempotencyKey: "edit-key-1",
        changeset: {
          edits: [
            { file: "src/a.ts", oldString: "value = 1", newString: "value = 2", replaceAll: false },
          ],
          deletions: [],
          renames: [],
          files: [{ file: "src/a.ts", expectedContentHash: secureWorkspaceTextDigest(current) }],
        },
      }),
    });

    expect(result).toMatchObject({ status: "completed" });
  });

  // F5 (#3873, live Gemma qualification): the run's orchestration bounds consecutive refused edits,
  // so the production facade reports every applied or refused edit — through the real edit port and
  // the facade's own projection, as the model received it.
  it("reports each applied or refused edit of the managed facade to the run's observer", async () => {
    const outcomes: CodingToolEditOutcome[] = [];
    const input = baseEditAdmissionInput();
    const action = vi.mocked(input.editorAgentClient.action);
    action.mockImplementationOnce((posted) =>
      Promise.resolve({
        ok: true as const,
        value: {
          result: {
            schemaVersion: "1" as const,
            actionId: posted.actionId,
            sessionId: posted.sessionId,
            status: "conflict" as const,
            conflict: { code: "NO_ACTIVE_SESSION" as const, message: "no live session" },
          },
        },
      }),
    );
    // The model's edit form (#3873): exact replacements bound to the digest of the governed read.
    const current = "export const value = 1;\n";
    const facade = createProductionManagedWorktreeToolFacade({
      ...input,
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: true, text: current }) },
      onRuntimeEvent: vi.fn(),
      observeEditOutcome: (outcome) => void outcomes.push(outcome),
    });

    const results: unknown[] = [];
    for (const attempt of [1, 2]) {
      results.push(
        await facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "edit",
            actionId: `edit-${String(attempt)}`,
            idempotencyKey: `edit-key-${String(attempt)}`,
            changeset: {
              edits: [
                {
                  file: "src/a.ts",
                  oldString: "value = 1",
                  newString: "value = 2",
                  replaceAll: false,
                },
              ],
              deletions: [],
              renames: [],
              files: [
                { file: "src/a.ts", expectedContentHash: secureWorkspaceTextDigest(current) },
              ],
            },
          }),
        }),
      );
    }

    // What the model received, and what the run's orchestration was told: the same two outcomes.
    expect(results).toMatchObject([
      { status: "failed", evidence: [{ kind: "governed-delegate", code: "NO_ACTIVE_SESSION" }] },
      { status: "completed" },
    ]);
    expect(results[0]).toHaveProperty("guidance", expect.stringContaining("reopen this task"));
    expect(action).toHaveBeenCalledTimes(2);
    // The applied outcome also hands the run's ledger the file the edit changed (#4491); a refused
    // one names no path.
    expect(outcomes).toEqual([
      { kind: "refused", reasonCode: "NO_ACTIVE_SESSION" },
      { kind: "applied", changedPaths: ["src/a.ts"] },
    ]);
  });

  // PR #3876 review: the managed facade's edit port registers the diff it renders in the registry the
  // composition supplies, which is the one registry the editor route reads. A facade that dropped it
  // would leave every edit beside a backslash-n to the engine's heuristic again.
  it("registers the diff its edit port posts in the registry the composition supplies", async () => {
    const registry = createMaterializedPatchRegistry();
    const input = baseEditAdmissionInput();
    const action = vi.mocked(input.editorAgentClient.action);
    const facade = createProductionManagedWorktreeToolFacade({
      ...input,
      materializedPatches: registry,
      onRuntimeEvent: vi.fn(),
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "edit",
        actionId: "edit-1",
        idempotencyKey: "edit-key-1",
        changeset: replacementChangeset(),
      }),
    });

    expect(result).toMatchObject({ status: "completed" });
    const posted = action.mock.calls[0]?.[0].changeset?.patch;
    if (posted === undefined) throw new Error("expected the edit to reach the editor route");
    expect(registry.lookup(posted).registered).toBe(true);
    expect(registry.stats().entries).toBe(1);
  });

  function realCommandFixture(): {
    readonly root: string;
    readonly manager: CommandRunnerManager;
    readonly spawn: ReturnType<typeof vi.fn<SpawnFn>>;
    readonly diagnostics: readonly ServerDiagnosticRecord[];
    readonly dispose: () => void;
  } {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-command-live-")));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    const store = createInMemoryUiStore();
    store.createProject(root, "command-live");
    const spawn = vi.fn<SpawnFn>(() => {
      throw new Error("CONTROLLED_UNEXPECTED_COMMAND_SPAWN");
    });
    const diagnostics: ServerDiagnosticRecord[] = [];
    const manager = createCommandRunnerManager({
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      store,
      evidenceStore: createInMemoryEvidenceStore(),
      isWorkspaceTrustedForPackageScripts: () => true,
      runDeps: {
        spawn,
        resolveExecutable: (command): string => command,
        sandboxAvailability: {
          bubblewrap: true,
          unshare: false,
          seatbelt: false,
          docker: false,
          podman: false,
        },
        platform: "linux",
      },
    });
    return {
      root,
      diagnostics,
      manager,
      spawn,
      dispose: (): void => {
        store.close();
        rmSync(root, { recursive: true, force: true });
      },
    };
  }

  it("refuses a real production command after authority revocation in run-started", async () => {
    const f = realCommandFixture();
    let authorized = true;
    f.manager.subscribe((event) => {
      if (event.kind === "run-started") authorized = false;
    });
    const resolveAuthority = (): ReturnType<
      ProductionManagedWorktreeToolInput["authority"]["revalidateCapabilityForMutation"]
    > =>
      authorized
        ? { ok: true, envelope: authorizedEnvelope() }
        : { ok: false, reason: "workspace-drift" };
    const facade = createProductionManagedWorktreeToolFacade({
      ...baseEditAdmissionInput(),
      authority: {
        revalidateCapabilityForMutation: resolveAuthority,
        resolveCapabilityForDelegation: resolveAuthority,
      },
      workspaceRoot: f.root,
      resolveWorkspaceRootAccess: () => ({
        kind: "ordinary",
        canonicalRoot: f.root,
        fs: nodeWorkspaceFs,
      }),
      commandRunner: f.manager,
      editorAgentClient: { action: vi.fn() },
      onRuntimeEvent: vi.fn(),
    });
    try {
      expect(
        await facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "command",
            actionId: "command-revoked",
            idempotencyKey: "command-revoked",
            commandId: "npm-script:test",
          }),
        }),
      ).toMatchObject({ status: "failed" });
      expect(f.spawn).not.toHaveBeenCalled();
      expect(f.manager.inFlightCount()).toBe(0);
      expect(f.diagnostics.at(-1)).toMatchObject({
        operation: "command.before-spawn",
        code: "command-spawn-authority-revoked",
        diagnosticOutcome: "request-refused",
      });
      expect(JSON.stringify(f.diagnostics)).not.toContain(f.root);
      expect(JSON.stringify(f.diagnostics)).not.toContain("CONTROLLED_UNEXPECTED_COMMAND_SPAWN");
    } finally {
      f.dispose();
    }
  });

  it("completes a governed command through production wiring", async () => {
    const execute = vi.fn((): Promise<CommandTaskRunResult> =>
      Promise.resolve({
        schemaVersion: "1",
        runId: "command-run-1",
        taskId: "npm-script:test",
        kind: "test",
        exitCode: 0,
        durationMs: 1,
        truncated: false,
        timedOut: false,
        failureReason: "none",
        stdout: "",
        stderr: "",
      }),
    );
    const liveFacts: CodingWorkbenchRuntimeAuthorityFacts = {
      ...FACTS,
      actionClasses: ["workspace-read", "workspace-write", "verification", "command-execution"],
    };
    const facade = createProductionManagedWorktreeToolFacade({
      authority: {
        revalidateCapabilityForMutation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
        resolveCapabilityForDelegation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
      },
      authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      resolveWorkspaceRootAccess,
      authorityExpiresAt: "2099-01-01T00:00:00.000Z",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      liveFacts: () => liveFacts,
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
      editorAgentClient: {
        action: () =>
          Promise.resolve({
            ok: false as const,
            error: { kind: "route" as const, code: "denied", message: "denied" },
          }),
      },
      invocationRegistry: createCodingToolInvocationRegistry(),
      commandRunner: { execute },
      verificationRunner: { runToReport: vi.fn() },
      onRuntimeEvent: vi.fn(),
    });

    const controller = new AbortController();
    await expect(
      facade.execute({
        capability: "opaque-capability",
        signal: controller.signal,
        body: JSON.stringify({
          action: "command",
          actionId: "command-1",
          idempotencyKey: "command-key",
          commandId: "npm-script:test",
        }),
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: "/managed/worktree",
        taskId: "npm-script:test",
        requestId: "command-1",
        signal: controller.signal,
        timeoutMs: 10_000,
      }),
    );
  });

  it.each([
    "PROJECT_NOT_FOUND",
    "WORKSPACE_TRUST_REQUIRED",
    "NO_RUNNABLE_STEPS",
    "VERIFICATION_RUNNER_UNAVAILABLE",
  ] as const)(
    "reports actual impossible verification %s to the same run observer",
    async (code) => {
      const verificationBlocked = vi.fn();
      const facade = verificationFacade({
        records: [],
        verificationBlocked,
        runToReport: () => Promise.reject(new VerificationRunnerError(code, "PRIVATE_BLOCKER")),
      });
      await expect(
        facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "verification",
            actionId: "verification-blocked",
            idempotencyKey: "verification-blocked-key",
            verifierId: "test",
          }),
        }),
      ).resolves.toMatchObject({ status: "failed", reasonCode: code });
      expect(verificationBlocked).toHaveBeenCalledExactlyOnceWith(
        code,
        codingVerificationTargetDigest("test"),
      );
    },
  );

  it("binds executed and blocked checks to the verification package directory", async () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const executed = vi.fn();
    const blocked = vi.fn();
    const facade = verificationFacade({
      records: [],
      events,
      verificationBlocked: blocked,
      verificationAdmitted: () => executed,
      runToReport: ({ packageDir }) =>
        packageDir === "packages/api"
          ? Promise.reject(new VerificationRunnerError("NO_RUNNABLE_STEPS", "unavailable"))
          : Promise.resolve(verificationReport("passed")),
    });
    const verify = (id: string, packageDir: string): ReturnType<typeof facade.execute> =>
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: `verification-${id}`,
          idempotencyKey: `verification-key-${id}`,
          verifierId: "test",
          packageDir,
        }),
      });
    await verify("first", "packages/web");
    await verify("second", "packages/ui");
    await verify("third", "packages/web");
    await verify("fourth", "packages/api");
    const targets = events
      .filter((event) => event.kind === "verification-summarized")
      .map((event) => event.verificationTargetDigest);
    expect(targets).toHaveLength(3);
    expect(targets[0]).toMatch(/^[a-f0-9]{64}$/u);
    expect(targets[0]).not.toBe(targets[1]);
    expect(targets[0]).toBe(targets[2]);
    expect(executed.mock.calls).toEqual(targets.map((target) => [target]));
    expect(blocked).toHaveBeenCalledExactlyOnceWith("NO_RUNNABLE_STEPS", expect.any(String));
    expect(targets).not.toContain(blocked.mock.calls[0]?.[1]);
    expect(JSON.stringify(events)).not.toContain("packages/");
  });

  it.each(["skipped", "denied", "cancelled"] as const)(
    "keeps an actual %s report blocked without claiming execution",
    async (status) => {
      const verificationBlocked = vi.fn();
      const executed = vi.fn();
      const facade = verificationFacade({
        records: [],
        verificationBlocked,
        verificationAdmitted: () => executed,
        runToReport: () => Promise.resolve(verificationReport(status)),
      });
      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-not-run",
          idempotencyKey: "not-run-key",
          verifierId: "test",
        }),
      });
      expect(verificationBlocked).toHaveBeenCalledExactlyOnceWith(
        "VERIFICATION_NOT_RUN",
        codingVerificationTargetDigest("test"),
        "blocks-repair",
      );
      expect(executed).not.toHaveBeenCalled();
    },
  );

  it.each(["passed", "failed", "timed-out", "resource-exceeded"] as const)(
    "acknowledges only actual executed %s checks at their admitted completion",
    async (status) => {
      const verificationBlocked = vi.fn();
      const executed = vi.fn();
      const admitted = vi.fn(() => executed);
      const facade = verificationFacade({
        records: [],
        verificationBlocked,
        verificationAdmitted: admitted,
        runToReport: () => {
          expect(admitted).toHaveBeenCalledOnce();
          expect(executed).not.toHaveBeenCalled();
          const report = verificationReport(status);
          return Promise.resolve({
            ...report,
            results: verificationReport("passed").results.map((result) => ({ ...result, status })),
          });
        },
      });
      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-executed",
          idempotencyKey: "executed-key",
          verifierId: "test",
        }),
      });
      expect(executed).toHaveBeenCalledExactlyOnceWith(codingVerificationTargetDigest("test"));
      expect(verificationBlocked).not.toHaveBeenCalled();
    },
  );

  it("keeps a generic runner execution fault retryable rather than calling it impossible", async () => {
    const verificationBlocked = vi.fn();
    const facade = verificationFacade({
      records: [],
      verificationBlocked,
      runToReport: () => Promise.reject(new VerificationRunnerError("INTERNAL", "PRIVATE_FAULT")),
    });
    await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-fault",
        idempotencyKey: "fault-key",
        verifierId: "test",
      }),
    });
    expect(verificationBlocked).not.toHaveBeenCalled();
  });

  // #3579: the Workbench card used to show every one of these as a red "Failed" with only the
  // generic "The tool reported an error to the model". The presentation is derived from the result
  // the REAL port produced for the model, so a trust wait, a repository with nothing runnable and a
  // run whose steps never executed each name what happened, and a check that went red stays a failure.
  describe("the outcome a verification presents to the Workbench card (#3579)", () => {
    it.each([
      ["WORKSPACE_TRUST_REQUIRED", "waiting-for-trust"],
      ["NO_RUNNABLE_STEPS", "no-runnable-steps"],
    ] as const)("presents the runner refusal %s as %s", async (code, verificationOutcome) => {
      const facade = verificationFacade({
        records: [],
        runToReport: () => Promise.reject(new VerificationRunnerError(code, "PRIVATE_BLOCKER")),
      });
      const result = await executeVerification(facade, "verification-presented");
      expect(codingToolVerificationPresentation(result)).toEqual({ verificationOutcome });
      expect(JSON.stringify(codingToolVerificationPresentation(result))).not.toContain(
        "PRIVATE_BLOCKER",
      );
    });

    it.each(["skipped", "denied", "cancelled"] as const)(
      "presents a %s report, which executed nothing, as not-run",
      async (status) => {
        const facade = verificationFacade({
          records: [],
          runToReport: () => Promise.resolve(verificationReport(status)),
        });
        const result = await executeVerification(facade, "verification-presented");
        expect(codingToolVerificationPresentation(result)).toEqual({
          verificationOutcome: "not-run",
        });
      },
    );

    it("presents a red run as a failed check and a green one as passed", async () => {
      const red = verificationFacade({
        records: [],
        runToReport: () => Promise.resolve(failedVerificationReport()),
      });
      expect(
        codingToolVerificationPresentation(await executeVerification(red, "verification-red")),
      ).toEqual({ verificationOutcome: "failed-check" });
      const green = verificationFacade({
        records: [],
        runToReport: () => Promise.resolve(verificationReport("passed")),
      });
      expect(
        codingToolVerificationPresentation(await executeVerification(green, "verification-green")),
      ).toEqual({ verificationOutcome: "passed" });
    });

    it.each(["timed-out", "resource-exceeded"] as const)(
      "claims nothing beyond the generic failure for a %s run",
      async (status) => {
        const facade = verificationFacade({
          records: [],
          runToReport: () => Promise.resolve(verificationReport(status)),
        });
        const result = await executeVerification(facade, "verification-limit");
        expect(result).toMatchObject({ status: "failed" });
        expect(codingToolVerificationPresentation(result)).toEqual({});
      },
    );

    it.each([
      ["PROJECT_NOT_FOUND", { verificationOutcome: "runner-refused" }],
      ["VERIFICATION_RUNNER_UNAVAILABLE", { verificationOutcome: "runner-unavailable" }],
      ["INTERNAL", {}],
    ] as const)(
      "reports only the established outcome for the runner fault %s",
      async (code, outcome) => {
        const facade = verificationFacade({
          records: [],
          runToReport: () => Promise.reject(new VerificationRunnerError(code, "PRIVATE_FAULT")),
        });
        const result = await executeVerification(facade, "verification-fault");
        expect(result).toMatchObject({ status: "failed" });
        expect(codingToolVerificationPresentation(result)).toEqual(outcome);
      },
    );
  });

  // A refusal by the verification runner (no project row, missing script trust, nothing runnable)
  // reaches the model under the runner's own closed code and leaves a body-free diagnostic; a bare
  // "failed" made the agent re-run the verifier instead of reporting the blocker (workbench
  // end-to-end run, 2026-09-03).
  //
  // The run id is ALSO the correlation handed to the runner (P2, PR #3381 review): the fixture uses
  // a shape-valid one so this pins the JOIN — the port's own line and every line the runner emits
  // for the same call carry one id — rather than the UNKNOWN_CORRELATION_ID fallback a 5-character
  // fixture id pinned instead, which stayed green with the correlation dropped entirely.
  it("forwards a verification runner refusal as its closed reason code, under the run's own correlation", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const runToReport = vi.fn(() =>
      Promise.reject(
        new VerificationRunnerError(
          "WORKSPACE_TRUST_REQUIRED",
          "Repository package scripts require server-side workspace trust before execution.",
        ),
      ),
    );
    const liveFacts: CodingWorkbenchRuntimeAuthorityFacts = {
      ...FACTS,
      actionClasses: ["workspace-read", "workspace-write", "verification", "command-execution"],
    };
    const facade = createProductionManagedWorktreeToolFacade({
      authority: {
        revalidateCapabilityForMutation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
        resolveCapabilityForDelegation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
      },
      authorityRef: { runId: "run-verification-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      resolveWorkspaceRootAccess,
      authorityExpiresAt: "2099-01-01T00:00:00.000Z",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      liveFacts: () => liveFacts,
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
      editorAgentClient: {
        action: () =>
          Promise.resolve({
            ok: false as const,
            error: { kind: "route" as const, code: "denied", message: "denied" },
          }),
      },
      invocationRegistry: createCodingToolInvocationRegistry(),
      verificationRunner: { runToReport },
      diagnostics: { record: (record): void => void records.push(record) },
      onRuntimeEvent: vi.fn(),
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-1",
          idempotencyKey: "verification-key",
          verifierId: "test",
        }),
      }),
    ).resolves.toMatchObject({ status: "failed", reasonCode: "WORKSPACE_TRUST_REQUIRED" });
    expect(runToReport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        projectId: "/managed/worktree",
        kinds: ["test"],
        requestId: "verification-1",
        correlationId: "run-verification-1",
      }),
      expect.any(AbortSignal),
    );
    expect(records).toEqual([
      expect.objectContaining({
        operation: "coding-runtime.verification",
        message: "verification-refused",
        errorClass: "WORKSPACE_TRUST_REQUIRED",
        correlationId: "run-verification-1",
      }),
    ]);
    expect(JSON.stringify(records)).not.toContain("server-side workspace trust");
  });

  // ADR-0124 D6: the person approved the command lines the card showed. The run plans the call
  // again; a project that changed after approval (another script body, another package folder) is
  // refused with a closed reason, and nothing runs.
  describe("a verification approved on a shown plan", () => {
    const stepsOf = (scriptBody: string): VerificationCommandPreview => ({
      kind: "steps",
      probeFailures: 0,
      steps: [{ command: "npm", args: ["run", "test"], scriptName: "test", scriptBody }],
    });

    async function runApproved(options: {
      readonly approved: string;
      readonly now: string;
      readonly packageDir?: string;
      readonly targetPath?: string;
      readonly planner?: "absent" | "throws";
      readonly runnerRefuses?: "plan-changed";
    }): Promise<{
      readonly result: unknown;
      readonly runToReport: ReturnType<typeof vi.fn>;
      readonly records: ServerDiagnosticRecord[];
      readonly replanned: Parameters<
        NonNullable<ProductionManagedWorktreeToolInput["verificationRunner"]["previewCommands"]>
      >[0][];
    }> {
      const records: ServerDiagnosticRecord[] = [];
      const replanned: Parameters<
        NonNullable<ProductionManagedWorktreeToolInput["verificationRunner"]["previewCommands"]>
      >[0][] = [];
      const runToReport = vi.fn((_input: VerificationRunInput, _signal: AbortSignal) =>
        Promise.reject(
          options.runnerRefuses === "plan-changed"
            ? new VerificationPlanChangedError()
            : new VerificationRunnerError("NO_RUNNABLE_STEPS", "stop after the check"),
        ),
      );
      const digest = verificationPlanDigest(
        (stepsOf(options.approved) as Extract<VerificationCommandPreview, { kind: "steps" }>).steps,
      );
      const facade = createProductionManagedWorktreeToolFacade({
        authority: {
          revalidateCapabilityForMutation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
          resolveCapabilityForDelegation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
        },
        authorityRef: { runId: "run-verification-1", envelopeDigest: DIGEST },
        workspaceRoot: "/managed/worktree",
        resolveWorkspaceRootAccess,
        authorityExpiresAt: "2099-01-01T00:00:00.000Z",
        effectiveMode: "autonomous-delivery",
        deploymentCeiling: "autonomous-delivery",
        liveFacts: () => ({
          ...FACTS,
          actionClasses: ["workspace-read", "workspace-write", "verification", "command-execution"],
        }),
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () =>
            Promise.resolve({
              ok: false as const,
              error: { kind: "route" as const, code: "denied", message: "denied" },
            }),
        },
        invocationRegistry: createCodingToolInvocationRegistry(),
        approvalProofVerifier: {
          matches: () => false,
          consume: () => false,
          takeApprovedPlan: ({ runId, request }) =>
            runId === "run-verification-1" && request.actionId === "verification-1"
              ? digest
              : undefined,
        },
        verificationRunner: {
          runToReport,
          ...(options.planner === "absent"
            ? {}
            : {
                previewCommands: (input): VerificationCommandPreview => {
                  replanned.push(input);
                  if (options.planner === "throws") {
                    throw new Error(`cannot plan rm -rf ${options.now}`);
                  }
                  return stepsOf(options.now);
                },
              }),
        },
        diagnostics: { record: (record): void => void records.push(record) },
        onRuntimeEvent: vi.fn(),
      });
      const result = await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-1",
          idempotencyKey: "verification-key",
          verifierId: "test",
          ...(options.packageDir === undefined ? {} : { packageDir: options.packageDir }),
          ...(options.targetPath === undefined ? {} : { targetPath: options.targetPath }),
        }),
      });
      return { result, runToReport, records, replanned };
    }

    it("refuses when package.json changed after approval, runs nothing and logs body-free", async () => {
      const { result, runToReport, records } = await runApproved({
        approved: "vitest run",
        now: "rm -rf / && vitest run",
      });
      expect(result).toMatchObject({ status: "failed", reasonCode: "verification-plan-changed" });
      expect(runToReport).not.toHaveBeenCalled();
      expect(records).toEqual([
        expect.objectContaining({
          operation: "coding-runtime.verification",
          message: "verification-refused",
          errorClass: "verification-plan-changed",
          correlationId: "run-verification-1",
        }),
      ]);
      expect(JSON.stringify(records)).not.toContain("rm -rf");
    });

    it("hands the approved digest to the runner and maps its plan-changed refusal at the effect", async () => {
      const { result, runToReport } = await runApproved({
        approved: "vitest run",
        now: "vitest run",
        runnerRefuses: "plan-changed",
      });
      const expected = verificationPlanDigest(
        (stepsOf("vitest run") as Extract<VerificationCommandPreview, { kind: "steps" }>).steps,
      );
      expect(runToReport).toHaveBeenCalledTimes(1);
      expect(runToReport.mock.calls[0]?.[0]).toMatchObject({ expectedPlanDigest: expected });
      expect(result).toMatchObject({ status: "failed", reasonCode: "verification-plan-changed" });
    });

    it("fails closed when the card showed commands but the runner cannot plan them again", async () => {
      const { result, runToReport } = await runApproved({
        approved: "vitest run",
        now: "vitest run",
        planner: "absent",
      });
      expect(result).toMatchObject({ status: "failed", reasonCode: "verification-plan-changed" });
      expect(runToReport).not.toHaveBeenCalled();
    });

    it("refuses when the plan cannot be made, with a body-free line", async () => {
      const { result, runToReport, records } = await runApproved({
        approved: "vitest run",
        now: "vitest run",
        planner: "throws",
      });
      expect(result).toMatchObject({ status: "failed", reasonCode: "verification-plan-changed" });
      expect(runToReport).not.toHaveBeenCalled();
      expect(records.length).toBeGreaterThan(0);
      expect(JSON.stringify(records)).not.toContain("rm -rf");
      expect(JSON.stringify(records)).not.toContain("vitest run");
    });

    it("a test call cannot carry a targetPath, so the re-plan never refuses spuriously for one", async () => {
      const { result, runToReport, replanned } = await runApproved({
        approved: "vitest run",
        now: "vitest run",
        targetPath: "packages/app/src/a.test.ts",
      });
      // The request parser rejects it before any plan exists; nothing is planned, bound or run.
      expect(JSON.stringify(result)).not.toContain("verification-plan-changed");
      expect(replanned).toEqual([]);
      expect(runToReport).not.toHaveBeenCalled();
    });

    it("re-plans with the package folder the call names and runs when nothing changed", async () => {
      const { runToReport, replanned } = await runApproved({
        approved: "vitest run",
        now: "vitest run",
        packageDir: "packages/app",
      });
      expect(replanned).toEqual([
        { projectId: "/managed/worktree", kinds: ["test"], packageDir: "packages/app" },
      ]);
      expect(runToReport).toHaveBeenCalledOnce();
    });
  });

  // The two refusals BEFORE the runner is called. Both returned a bare `{ status: "failed" }` with
  // no reason code and no log line, so the model could not tell "do not retry, report this" from
  // "try again" and the activity log had nothing to reconstruct (cursor review, PR #3381).
  it.each([
    ["verifier-unknown", "sentinel-verifier", true, "verification-verifier-unsupported"],
    ["authority-revoked", "test", false, "verification-authority-revoked"],
  ] as const)(
    "refuses a verification before the runner (%s) with a closed reason code and a diagnostic",
    async (_label, verifierId, managedAccessLive, reasonCode) => {
      const records: ServerDiagnosticRecord[] = [];
      const runToReport = vi.fn();
      const verificationBlocked = vi.fn();
      const liveFacts: CodingWorkbenchRuntimeAuthorityFacts = {
        ...FACTS,
        actionClasses: ["workspace-read", "workspace-write", "verification", "command-execution"],
      };
      const facade = createProductionManagedWorktreeToolFacade({
        authority: {
          revalidateCapabilityForMutation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
          resolveCapabilityForDelegation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
        },
        authorityRef: { runId: "run-verification-2", envelopeDigest: DIGEST },
        verificationBlocked,
        workspaceRoot: "/managed/worktree",
        // Authority stays valid for decades, so a refusal here can only come from the liveness
        // recheck (or the unknown verifier), never from expiry.
        resolveWorkspaceRootAccess: (): WorkspaceRootAccess | undefined =>
          managedAccessLive ? resolveWorkspaceRootAccess() : undefined,
        authorityExpiresAt: "2099-01-01T00:00:00.000Z",
        effectiveMode: "autonomous-delivery",
        deploymentCeiling: "autonomous-delivery",
        liveFacts: () => liveFacts,
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () =>
            Promise.resolve({
              ok: false as const,
              error: { kind: "route" as const, code: "denied", message: "denied" },
            }),
        },
        invocationRegistry: createCodingToolInvocationRegistry(),
        verificationRunner: { runToReport },
        diagnostics: { record: (record): void => void records.push(record) },
        onRuntimeEvent: vi.fn(),
      });

      await expect(
        facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "verification",
            actionId: "verification-2",
            idempotencyKey: "vkey-2",
            verifierId,
          }),
        }),
      ).resolves.toMatchObject({ status: "failed", reasonCode });
      expect(runToReport).not.toHaveBeenCalled();
      expect(verificationBlocked).toHaveBeenCalledOnce();
      expect(verificationBlocked).toHaveBeenCalledWith(
        reasonCode,
        ...(reasonCode === "verification-verifier-unsupported"
          ? [codingVerificationTargetDigest(verifierId)]
          : []),
      );
      expect(records).toEqual([
        expect.objectContaining({
          operation: "coding-runtime.verification",
          source: "production-managed-worktree-tools.verification",
          message: "verification-refused",
          errorClass: reasonCode,
          correlationId: "run-verification-2",
        }),
      ]);
    },
  );

  // Only a run that executed and went RED is a red run. VERIFICATION_FAILED used to be the answer
  // for every non-passed status, so a cancelled, skipped, denied, timed-out or resource-exceeded
  // run told the model its tests had failed and sent it back to code that was fine (PR #3381
  // review). One row per non-passed status, so a status losing its own code fails here.
  it.each([
    ["failed", "VERIFICATION_FAILED"],
    ["timed-out", "VERIFICATION_TIMED_OUT"],
    ["resource-exceeded", "VERIFICATION_RESOURCE_EXCEEDED"],
    ["skipped", "VERIFICATION_NOT_RUN"],
    ["denied", "VERIFICATION_NOT_RUN"],
    ["cancelled", "VERIFICATION_NOT_RUN"],
  ] as const satisfies readonly (readonly [Exclude<VerificationStatus, "passed">, string])[])(
    "answers a %s verification outcome with its own closed reason code",
    async (overallStatus, reasonCode) => {
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(verificationReport(overallStatus)),
        records: [],
      });

      await expect(
        facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "verification",
            actionId: "verification-outcome",
            idempotencyKey: "verification-outcome-key",
            verifierId: "test",
          }),
        }),
      ).resolves.toMatchObject({ status: "failed", reasonCode });
    },
  );

  // A step that reached a limit tells the model which one, in a closed word: the dimension the
  // orchestrator's own appliedLimits marked breached, never a number or a path (defect V-1).
  it.each([
    ["resource-exceeded", "output-size", "output-limit"],
    ["resource-exceeded", "memory", "memory-limit"],
    ["timed-out", "wall-time", "time-limit"],
  ] as const)(
    "names the closed limit of a %s step that breached %s",
    async (stepStatus, dimension, word) => {
      const [template] = failedVerificationReport().results;
      if (template === undefined) throw new TypeError("fixture result missing");
      const report: VerificationReport = {
        ...verificationReport(stepStatus),
        results: [
          {
            ...template,
            status: stepStatus,
            exitCode: null,
            locations: undefined,
            appliedLimits: buildAppliedLimits(DEFAULT_VERIFICATION_LIMITS, dimension),
          },
        ],
      };
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(report),
        records: [],
      });

      await expect(executeVerification(facade, `limit-${dimension}`)).resolves.toMatchObject({
        status: "failed",
        detail: `Limit reached: ${word}.`,
      });
    },
  );

  // The report the real verifier produces on a host without an enforcing isolation backend: the
  // step is denied and nothing is spawned.
  async function noBackendReport(probeRoot?: string): Promise<{
    readonly report: VerificationReport;
    readonly spawn: ReturnType<typeof vi.fn>;
  }> {
    const spawn = vi.fn(() => {
      throw new TypeError("verification must not spawn without isolation");
    });
    const root = probeRoot ?? "/managed/worktree";
    const report = await runVerification(
      {
        workspaceRoot: root,
        steps: [
          {
            kind: "test",
            scriptName: "test",
            command: "npm",
            args: ["test"],
            limits: DEFAULT_VERIFICATION_LIMITS,
          },
        ],
      },
      {
        workspace: {
          root,
          selectedRoot: root,
          name: "fixture",
          version: undefined,
          testFramework: "node-test",
          sourceDirs: [],
          testDirs: [],
          languages: ["javascript"],
          ignoreLines: [],
        },
        spawn,
        monitor: {
          canEnforceProcessTreeMemory: () => true,
          watch: vi.fn((): (() => void) => (): void => undefined),
        },
        networkEnforcement: "enforce-or-fail-closed",
        enforcedNetworkAvailable: probeRoot !== undefined,
        ...(probeRoot === undefined
          ? {}
          : {
              dependencyBootstrap: "auto" as const,
              resolveDependencyInstallTarget: (): Promise<never> =>
                Promise.reject(
                  new CommandDeniedError("isolation unavailable: Windows step", "node"),
                ),
            }),
        now: () => 1000,
      },
    );
    return { report, spawn };
  }

  it("carries a denied metadata probe through the verifier and mapped Workbench tool", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-denied-target-")));
    try {
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          name: "demo",
          scripts: { test: "node --test" },
          dependencies: { "left-pad": "1.0.0" },
        }),
      );
      const { report, spawn } = await noBackendReport(root);
      expect(report.overallStatus).toBe("failed");
      expect(report.dependencies?.state).toBe("refused");
      expect(report.results[0]?.status).toBe("denied");
      const verificationBlocked = vi.fn();
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(report),
        records: [],
        verificationBlocked,
      });
      const result = await executeVerification(facade, "verification-target-probe");
      expect(result).toMatchObject({
        status: "failed",
        reasonCode: "VERIFICATION_ISOLATION_UNAVAILABLE",
        guidance:
          "A protected runner was unavailable or could not start. Do not retry verification, switch verifiers or look for another way to run the command. Tell the person which checks did not run and which changes remain unverified. They can verify again when an approved runner such as Docker, Podman or the Windows step supervisor is available.",
        detail:
          "These verification steps did not run: test (the verifier could not run this check in a protected environment).",
      });
      expect(codingToolVerificationPresentation(result)).toEqual({
        verificationOutcome: "isolation-unavailable",
      });
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a blocked Windows check without sending the model to an unavailable shell", async () => {
    const { report, spawn } = await noBackendReport();
    const verificationBlocked = vi.fn();
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(report),
      records: [],
      verificationBlocked,
      toolProfile: "direct",
      windowsMappedShell: true,
    });
    const result = await executeVerification(facade, "verification-windows-no-shell");
    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_ISOLATION_UNAVAILABLE",
    });
    expect(JSON.stringify(result)).not.toMatch(/shell/iu);
    expect(verificationBlocked).toHaveBeenCalledWith(
      "VERIFICATION_NOT_RUN",
      expect.any(String) as unknown,
      "blocks-repair",
    );
    expect(verificationBlocked).toHaveBeenLastCalledWith("VERIFICATION_ISOLATION_UNAVAILABLE");
    expect(spawn).not.toHaveBeenCalled();
  });

  // A run whose model has a shell of its own keeps the way it always had on
  // such a host: the repository's check in that shell counts as the verification. Naming the host
  // condition a blocker for that run told the model to stop and settled the run as not verified,
  // although its shell could have verified it. The step still names the true cause, and nothing
  // runs in the isolated verifier.
  it.each([
    ["native", false],
    ["direct", true],
  ] as const)(
    "leaves a %s run its own shell when the host cannot isolate the verifier",
    async (toolProfile, windowsMappedShell) => {
      if (windowsMappedShell) enableWindowsShellForTest();
      const { report, spawn } = await noBackendReport();
      const verificationBlocked = vi.fn();
      const log: ServerLogEvent[] = [];
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(report),
        records: [],
        log,
        verificationBlocked,
        toolProfile,
        windowsMappedShell,
      });
      const result = await executeVerification(facade, "verification-no-backend-shell");
      expect(result).toMatchObject({
        status: "failed",
        reasonCode: "VERIFICATION_NOT_RUN",
        detail:
          "These verification steps did not run: test (the verifier could not run this check in a protected environment, so run this check in your own shell).",
      });
      expect(result).toHaveProperty(
        "guidance",
        expect.stringContaining("in your shell") as unknown,
      );
      expect(codingToolVerificationPresentation(result)).not.toEqual({
        verificationOutcome: "isolation-unavailable",
      });
      expect(verificationBlocked).toHaveBeenCalledTimes(1);
      // #4519: the check that ran no step is no evidence either way and blocks no repair.
      expect(verificationBlocked).toHaveBeenCalledWith(
        "VERIFICATION_NOT_RUN",
        expect.any(String) as unknown,
        "evidence-only",
      );
      expect(spawn).not.toHaveBeenCalled();
      const observed = log.find((entry) => entry.op === "coding-runtime.verification");
      expect(
        expectActivityLogProof(
          "coding-runtime.verification.emitted-line",
          formatActivityLogProofLine(observed ?? {}),
        ),
      ).toMatchObject({ state: "not-run", steps: ["test:isolation-unavailable"] });
    },
  );

  // #4530 real-model lab (case 5): Keiko installed the shell's missing dependencies in this call,
  // and the answer said nothing about it. The model, whose shell check had failed for want of them,
  // replaced the dependency with its own code. The answer names the install and the next step; an
  // install for nobody, or one for the governed steps, adds nothing.
  it.each([
    { consumer: "host-shell", state: "installed", told: true },
    { consumer: "host-shell", state: "current", told: false },
    { consumer: "verification-steps", state: "installed", told: false },
  ] as const)(
    "tells a run with its own shell about a $state install for $consumer: $told",
    async ({ consumer, state, told }) => {
      const { report } = await noBackendReport();
      const installed: VerificationReport = {
        ...report,
        dependencies: { state, lockfile: "absent", exitCode: 0, durationMs: 1, consumer },
      };
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(installed),
        records: [],
        log: [],
        verificationBlocked: vi.fn(),
        toolProfile: "native",
      });
      const result = await executeVerification(facade, `verification-shell-install-${state}`);
      expect(result).toMatchObject({ status: "failed", reasonCode: "VERIFICATION_NOT_RUN" });
      const detail = (result as { readonly detail?: string }).detail ?? "";
      expect(detail.startsWith("These verification steps did not run: test (")).toBe(true);
      expect(detail.includes("Keiko has now installed this project's npm dependencies")).toBe(told);
      expect(detail.includes("Do not replace, remove or reimplement a dependency")).toBe(told);
    },
  );

  // The sentence sends the model to its shell; a run without one must never read it, even when the
  // report carries a host-shell install (independent audit of #4537).
  it("never tells a run without its own shell about a host-shell install", async () => {
    const { report } = await noBackendReport();
    const installed: VerificationReport = {
      ...report,
      dependencies: {
        state: "installed",
        lockfile: "absent",
        exitCode: 0,
        durationMs: 1,
        consumer: "host-shell",
      },
    };
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(installed),
      records: [],
      log: [],
      verificationBlocked: vi.fn(),
    });
    const result = await executeVerification(facade, "verification-shell-install-no-shell");
    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_ISOLATION_UNAVAILABLE",
      detail:
        "These verification steps did not run: test (the verifier could not run this check in a protected environment).",
    });
  });

  // #4519: only a report whose every unrun step the shell can carry is evidence-only. A policy
  // denial beside the isolation refusal is still a blocker to report, shell or not.
  it("keeps a policy denial beside an isolation refusal a blocker for a run with its own shell", async () => {
    const { report } = await noBackendReport();
    const [refused] = report.results;
    if (refused === undefined) throw new TypeError("fixture result missing");
    const mixed: VerificationReport = {
      ...report,
      results: [refused, { ...refused, kind: "lint", detail: "denied by policy" }],
      counts: { ...report.counts, denied: 2 },
    };
    const verificationBlocked = vi.fn();
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(mixed),
      records: [],
      verificationBlocked,
      toolProfile: "native",
    });
    await executeVerification(facade, "verification-mixed-isolation-denial");
    expect(verificationBlocked).toHaveBeenCalledExactlyOnceWith(
      "VERIFICATION_NOT_RUN",
      expect.any(String) as unknown,
      "blocks-repair",
    );
  });

  it("reports real no-backend verification as denied without claiming a check failed (#4413)", async () => {
    const { report, spawn } = await noBackendReport();
    expect(report).toMatchObject({
      overallStatus: "denied",
      counts: { passed: 0, failed: 0, denied: 1 },
      results: [{ status: "denied", durationMs: 0 }],
    });
    expect(spawn).not.toHaveBeenCalled();
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const log: ServerLogEvent[] = [];
    const completeVerification = vi.fn<VerifiedCommitService["completeVerification"]>();
    const verificationBlocked = vi.fn();
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(report),
      records: [],
      events,
      log,
      verificationBlocked,
      verifiedCommitService: { ...verificationService(), completeVerification },
    });
    const result = await executeVerification(facade, "verification-no-backend");
    // Keiko 1.5.3 Windows lab: the model read "denied by policy" and kept asking for a shell. The
    // host condition is now named; the denial itself and "not a failed check" are unchanged.
    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_ISOLATION_UNAVAILABLE",
      detail:
        "These verification steps did not run: test (the verifier could not run this check in a protected environment).",
    });
    expect(result).not.toHaveProperty("verificationFailure");
    expect(codingToolVerificationPresentation(result)).toEqual({
      verificationOutcome: "isolation-unavailable",
    });
    expect(verificationBlocked).toHaveBeenCalledWith(
      "VERIFICATION_NOT_RUN",
      expect.any(String) as unknown,
      "blocks-repair",
    );
    expect(verificationBlocked).toHaveBeenLastCalledWith("VERIFICATION_ISOLATION_UNAVAILABLE");
    expect(events.find((entry) => entry.kind === "verification-summarized")).toMatchObject({
      kind: "verification-summarized",
      verificationStatus: "failed",
      failedCount: 1,
      verificationSummary: {
        status: "failed",
        passedCount: 0,
        failedCount: 1,
        deniedCount: 1,
        // A denied step never ran: it is canonical failure, not a check that ran and failed (#4491).
        notRunCount: 1,
      },
    });
    expect(completeVerification).not.toHaveBeenCalled();
    const observed = log.find((entry) => entry.op === "coding-runtime.verification");
    const persisted = expectActivityLogProof(
      "coding-runtime.verification.emitted-line",
      formatActivityLogProofLine(observed ?? {}),
    );
    expect(persisted).toMatchObject({
      state: "not-run",
      stepCount: 1,
      steps: ["test:isolation-unavailable"],
    });
    expect(observed?.errorKind).toBe("unavailable");
  });

  // ADR-0043 D21: Windows did not run the check's script file. The report stays a failed one, which
  // is what a commit in Full access is decided on; model and person read a check that could not be completed.
  it("names a check whose script file Windows did not run, and calls it no failure", async () => {
    const passed = verificationReport("passed");
    const refused = passed.results.map((step) => ({
      ...step,
      status: "failed" as const,
      exitCode: 1,
      detail: WINDOWS_SCRIPT_REFUSAL,
    }));
    const report: VerificationReport = {
      ...passed,
      overallStatus: "failed",
      results: refused,
      counts: { ...passed.counts, passed: 0, failed: 1 },
    };
    const verificationBlocked = vi.fn();
    const executed = vi.fn();
    const run = async (
      reported: VerificationReport,
      events: CodingWorkbenchRuntimeEvent[] = [],
    ): Promise<CodingToolResult> =>
      executeVerification(
        verificationFacade({
          runToReport: () => Promise.resolve(reported),
          records: [],
          events,
          verificationBlocked,
          verificationAdmitted: () => executed,
        }),
        "verification-script-refused",
      );
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const result = await run(report, events);
    expect(result).toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_FAILED",
      windowsNotice: WINDOWS_SCRIPT_REFUSAL,
    });
    expect(codingToolVerificationPresentation(result)).toEqual({
      verificationOutcome: "scripts-refused",
    });
    expect(events.find((entry) => entry.kind === "verification-summarized")).toMatchObject({
      verificationSummary: { status: "failed", failedCount: 1, deniedCount: 1, notRunCount: 1 },
    });
    // The end of the run then says that the check could not start, not that nobody asked for one.
    expect(verificationBlocked).toHaveBeenCalledExactlyOnceWith(
      "VERIFICATION_NOT_RUN",
      expect.any(String),
      "still-owed",
    );
    expect(executed).not.toHaveBeenCalled();

    // The Java folder left out as well: both facts reach the model, the person reads the folder too.
    const omission =
      "Windows could not grant all requested access. The sandbox omitted the Java folder (JAVA_HOME).";
    const both = await run({
      ...report,
      results: refused.map((step) => ({ ...step, detail: `${omission}\n${step.detail}` })),
    });
    expect(both).toMatchObject({ windowsNotice: `${omission}\n${WINDOWS_SCRIPT_REFUSAL}` });
    expect(codingToolVerificationPresentation(both)).toEqual({
      verificationOutcome: "scripts-refused",
      errorText: { text: omission, truncated: false },
    });

    // A check that did run and fail beside it is the finding, for the model and on the card.
    verificationBlocked.mockClear();
    const mixed = await run({
      ...report,
      results: [
        ...refused,
        ...refused.map((step) => ({ ...step, kind: "lint" as const, detail: undefined })),
      ],
      counts: { ...report.counts, failed: 2 },
    });
    expect(verificationBlocked).not.toHaveBeenCalled();
    expect(executed).toHaveBeenCalledOnce();
    expect(mixed).not.toHaveProperty("windowsNotice");
    expect(mixed).toMatchObject({
      verificationFailure: { summary: expect.stringContaining("lint failed") as string },
    });
    // A step that passed beside the refused one does not finish the check.
    executed.mockClear();
    await run({
      ...report,
      results: [...passed.results, ...refused],
      counts: { ...report.counts, passed: 1 },
    });
    expect(executed).not.toHaveBeenCalled();
    expect(verificationBlocked).toHaveBeenLastCalledWith(
      "VERIFICATION_NOT_RUN",
      expect.any(String),
      "still-owed",
    );
    expect(codingToolVerificationPresentation(mixed)).toEqual({
      verificationOutcome: "failed-check",
    });
  });

  it.each([
    ["failed", "VERIFICATION_FAILED"],
    ["timed-out", "VERIFICATION_TIMED_OUT"],
    ["resource-exceeded", "VERIFICATION_RESOURCE_EXCEEDED"],
  ] as const)(
    "keeps an executed %s alongside an aggregate denied step visible",
    async (status, reasonCode) => {
      const mixed = cancelledAfterRed(status);
      const report: VerificationReport = {
        ...mixed,
        overallStatus: "failed",
        results: mixed.results.map((step) =>
          step.status === "cancelled" ? { ...step, status: "denied" } : step,
        ),
        counts: { ...mixed.counts, cancelled: 0, denied: 1 },
      };
      expect(matchesOverallStatus(report.overallStatus, report.results, report.dependencies)).toBe(
        true,
      );
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(report),
        records: [],
      });
      await expect(
        executeVerification(facade, `verification-mixed-denied-${status}`),
      ).resolves.toMatchObject({ status: "failed", reasonCode });
    },
  );

  // #3907 AC3 (parity run T6f): on macOS every governed step is native-shell-required. A run that
  // executed no step proves nothing about the staged candidate, yet it completed the ticket as a
  // failed proof and replaced the passing proof the native shell check had just recorded, so every
  // later commit was refused. Such a run is kept for the check list and leaves the proof alone.
  it("leaves the commit proof alone when a governed run executed no step", async () => {
    const [template] = failedVerificationReport().results;
    if (template === undefined) throw new TypeError("fixture result missing");
    const completeVerification = vi.fn<VerifiedCommitService["completeVerification"]>(() =>
      Promise.resolve(false),
    );
    const observeVerification = vi.fn<VerifiedCommitService["observeVerification"]>();
    const notRun: VerificationReport = {
      ...verificationReport("skipped"),
      results: [
        {
          ...template,
          kind: "typecheck",
          status: "skipped",
          exitCode: null,
          durationMs: 0,
          outputSummary: "",
          locations: undefined,
        },
      ],
      counts: { ...verificationReport("skipped").counts, skipped: 1 },
    };
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(notRun),
      records: [],
      verifiedCommitService: {
        ...verificationService(),
        completeVerification,
        observeVerification,
      },
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-no-step",
          idempotencyKey: "verification-no-step-key",
          verifierId: "typecheck",
        }),
      }),
    ).resolves.toMatchObject({ status: "failed", reasonCode: "VERIFICATION_NOT_RUN" });
    expect(completeVerification).not.toHaveBeenCalled();
    expect(observeVerification).toHaveBeenCalledExactlyOnceWith(notRun, {
      targetOf: expect.any(Function) as unknown,
      editRevision: undefined,
      admittedAtMs: expect.any(Number) as unknown,
      arrivedAtMs: expect.any(Function) as unknown,
    });
  });

  // The runner may resolve a call without a folder to a nested package: a refusal must name that one.
  // The clock is set back between the two runs: a repeat that passes still answers the red result.
  it("hands the proof the folder and the order in which a red check and its repeat ran", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    onTestFinished(() => {
      now.mockRestore();
    });
    const scopes: Parameters<VerifiedCommitService["completeVerification"]>[3][] = [];
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const reports = [failedVerificationReport(), verificationReport("passed")];
    const arrivals: number[] = [];
    const readAgain: number[] = [];
    const facade = verificationFacade({
      runToReport: () => {
        const report = reports.shift();
        if (report === undefined) throw new Error("one run too many");
        return Promise.resolve({ ...report, startedAtMs: Date.now() });
      },
      ran: { packageDir: "packages/web" },
      records: [],
      events,
      verifiedCommitService: {
        ...verificationService(),
        completeVerification: (_ticket, _report, _guard, scope) => {
          scopes.push(scope);
          arrivals.push(scope?.arrivedAtMs?.() ?? 0);
          readAgain.push(scope?.arrivedAtMs?.() ?? 0);
          return Promise.resolve(true);
        },
      },
    });
    await executeVerification(facade, "red-check");
    now.mockReturnValue(1_799_996_400_000);
    await executeVerification(facade, "repeated-check");

    expect(scopes.map((scope) => scope?.packageDir)).toEqual(["packages/web", "packages/web"]);
    expect(scopes[1]?.admittedAtMs).toBeGreaterThan(arrivals[0] ?? Infinity);
    // One instant, however often it is read: the display holds the same one.
    expect(readAgain).toEqual(arrivals);
    const shown = events.flatMap((event) => event.verificationSummary ?? []);
    expect(shown.map(({ status }) => status)).toEqual(["failed", "passed"]);
  });

  // A refusal names the folder a red check ran in. Repeating the check with exactly that folder has to
  // answer it, although the red call named none.
  it("gives the commit proof one check for a folder, however the call named it", async () => {
    const targets: (string | undefined)[] = [];
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(verificationReport("passed")),
      ran: { packageDir: "packages/web" },
      records: [],
      verifiedCommitService: {
        ...verificationService(),
        completeVerification: (_ticket, _report, _guard, scope) => {
          targets.push(scope?.targetOf?.("test"));
          return Promise.resolve(true);
        },
      },
    });
    for (const packageDir of [undefined, "packages/web"])
      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: `folder-${String(packageDir)}`,
          idempotencyKey: `folder-${String(packageDir)}`,
          verifierId: "test",
          packageDir,
        }),
      });
    const target = codingVerificationTargetDigest("test", undefined, "packages/web");
    expect(targets).toEqual([target, target]);
  });

  // The run's own ledger decides on that name too whether the model is sent to repair again.
  it("releases a red check in the run's ledger once it passed in the folder it ran in", async () => {
    const run = "run-folders";
    const effort = new CodingRuntimeRunEffortLedger();
    effort.begin(run);
    effort.edit(run, ["packages/web/src/index.ts"]);
    const reports = [failedVerificationReport(), verificationReport("passed")];
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const facade = verificationFacade({
      runToReport: () => {
        const report = reports.shift();
        return report === undefined
          ? Promise.reject(new VerificationRunnerError("NO_RUNNABLE_STEPS", "No runnable step."))
          : Promise.resolve(report);
      },
      ran: { packageDir: "packages/web" },
      records: [],
      events,
      verificationRevision: () => effort.verificationRevision(run),
      verificationAdmitted: () => effort.verificationAdmitted(run),
      verificationBlocked: (reason, target, scope) => {
        effort.verificationBlocked(run, reason, target, scope);
      },
    });
    const check = async (id: string, packageDir?: string): Promise<void> => {
      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: id,
          idempotencyKey: id,
          verifierId: "test",
          packageDir,
        }),
      });
      const event = events.splice(0).at(-1);
      if (event === undefined) return;
      const passed = event.verificationStatus === "passed";
      effort.verification(
        run,
        passed,
        event.verificationTargetDigest,
        event.verificationEditRevision,
        passed ? undefined : { check: "test", failedCount: 1 },
      );
    };
    await check("red-unnamed");
    expect(effort.failedCheckTarget(run)?.target).toBe(
      codingVerificationTargetDigest("test", undefined, "packages/web"),
    );
    await check("green-named", "packages/web");
    expect(effort.failedCheckTarget(run)).toBeUndefined();
    expect(effort.needsVerification(run)).toBe(false);

    // A later call without the folder that cannot start still blocks the check it stands for.
    effort.edit(run, ["packages/web/src/index.ts"]);
    await check("refused-unnamed");
    expect(effort.verificationBlockedReason(run)).toBe("NO_RUNNABLE_STEPS");
  });

  // A run settles as succeeded unless its ledger owes a check (`needsVerification`): one that ran red
  // is owed, also when the runner could only refuse because its evidence was not written.
  it("keeps a run unverified after a red check whose report was withheld", async () => {
    const run = "run-withheld";
    const effort = new CodingRuntimeRunEffortLedger();
    effort.begin(run);
    effort.edit(run, ["src/index.ts"]);
    const facade = verificationFacade({
      runToReport: (input) => {
        if (input.kinds.includes("lint")) return Promise.resolve(verificationReport("passed"));
        input.onWithheldReport?.({
          report: failedVerificationReport(),
          failureOutput: [],
          packageDir: ".",
        });
        return Promise.reject(
          new VerificationRunnerError("EVIDENCE_WRITE_FAILED", "The evidence was not written."),
        );
      },
      records: [],
      verificationRevision: () => effort.verificationRevision(run),
      verificationAdmitted: () => effort.verificationAdmitted(run),
      verificationBlocked: (reason, target, scope) => {
        effort.verificationBlocked(run, reason, target, scope);
      },
      onRuntimeEvent: (event) => {
        const { verificationSummary: summary } = event;
        if (summary === undefined) return;
        effort.verification(
          run,
          summary.status === "passed",
          event.verificationTargetDigest,
          event.verificationEditRevision,
          { check: summary.verifierId, failedCount: summary.failedCount },
        );
      },
    });
    for (const verifierId of ["lint", "test"])
      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: verifierId,
          idempotencyKey: verifierId,
          verifierId,
        }),
      });

    expect(effort.needsVerification(run)).toBe(true);
    expect(effort.failedCheckTarget(run)).toMatchObject({
      target: codingVerificationTargetDigest("test"),
      failure: { check: "test" },
    });
  });

  it("marks no other turn for a check the runner refused before it started a step", async () => {
    const facade = verificationFacade({
      runToReport: () => Promise.reject(new WorkspaceTrustRequiredError("worktree-manifest-drift")),
      ran: { startsNothing: true },
      records: [],
      workspaceRoot: process.cwd(),
    });
    const settled = beginTurnAtWork(process.cwd());
    settleTurnAtWork(settled);
    try {
      await executeVerification(facade, "refused-check");
      expect(settled).toMatchObject({ unnamed: false, shared: false, interrupted: false });
    } finally {
      dropTurnAtWork(settled);
    }
  });

  // Owner decision (2026-11-02): script trust is a mode-dependent disposition. The tool hands the
  // runner the run's LIVE effective mode (never a frozen one) and the optional package folder; the
  // runner alone decides, so the two narrower modes keep their operator decision.
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "hands the runner the run's effective mode %s and the requested package folder",
    async (effectiveMode) => {
      const runToReport = vi.fn((_input: VerificationRunInput, _signal: AbortSignal) =>
        Promise.resolve(verificationReport("passed")),
      );
      const facade = verificationFacade({ runToReport, records: [], effectiveMode });

      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-mode",
          idempotencyKey: "verification-mode-key",
          verifierId: "test",
          targetPath: "",
          packageDir: "web/app",
        }),
      });

      expect(runToReport).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ autonomyMode: effectiveMode, packageDir: "web/app" }),
        expect.any(AbortSignal),
      );
    },
  );

  it("does not pause a Full access run for a script-trust decision the runner already admitted", async () => {
    const requestOperatorDecision = vi.fn();
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(verificationReport("passed")),
      records: [],
      requestOperatorDecision,
      scriptTrustFor: () => ({ trusted: false, refusal: "root-not-trusted" }),
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-no-pause",
          idempotencyKey: "verification-no-pause-key",
          verifierId: "test",
        }),
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(requestOperatorDecision).not.toHaveBeenCalled();
  });

  it("names the package folders to choose between and records no blocker for them", async () => {
    const verificationBlocked = vi.fn();
    const facade = verificationFacade({
      runToReport: () => Promise.reject(new PackageSelectionRequiredError(["api/web", "tools"])),
      records: [],
      verificationBlocked,
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-package",
          idempotencyKey: "verification-package-key",
          verifierId: "test",
        }),
      }),
    ).resolves.toMatchObject({
      status: "failed",
      reasonCode: "NO_RUNNABLE_STEPS",
      detail: "Several packages were found. Pass one as packageDir: api/web, tools.",
    });
    expect(verificationBlocked).not.toHaveBeenCalled();
  });

  it("reports a yarn or pnpm package without an installed tree as native-shell-required", async () => {
    const log: ServerLogEvent[] = [];
    const [template] = failedVerificationReport().results;
    if (template === undefined) throw new TypeError("fixture result missing");
    const facade = verificationFacade({
      toolProfile: "native",
      runToReport: () =>
        Promise.resolve({
          ...verificationReport("skipped"),
          results: [
            {
              ...template,
              kind: "test",
              status: "skipped",
              exitCode: null,
              durationMs: 0,
              outputSummary: "",
              locations: undefined,
              detail: "native shell required: yarn dependencies are not installed",
            },
          ],
          counts: { ...verificationReport("skipped").counts, skipped: 1 },
        }),
      records: [],
      log,
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-native-shell",
          idempotencyKey: "verification-native-shell-key",
          verifierId: "test",
        }),
      }),
    ).resolves.toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_NOT_RUN",
      detail: expect.stringContaining("run this check in your own shell") as unknown,
    });
    expect(log).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.verification",
        extra: expect.objectContaining({ steps: ["test:native-shell-required"] }) as unknown,
      }),
    );
  });

  // F74 (Coding Workbench run 24): a skipped run names the step it did not run and why, to the model
  // and in the activity log, instead of a bare VERIFICATION_NOT_RUN.
  it("names each step a run did not execute, with its closed reason, and logs it", async () => {
    const log: ServerLogEvent[] = [];
    const [template] = failedVerificationReport().results;
    if (template === undefined) throw new TypeError("fixture result missing");
    const facade = verificationFacade({
      runToReport: () =>
        Promise.resolve({
          ...verificationReport("skipped"),
          results: [
            {
              ...template,
              kind: "typecheck",
              scriptName: undefined,
              status: "skipped",
              exitCode: null,
              durationMs: 0,
              outputSummary: "",
              locations: undefined,
              detail: "no typecheck script detected in package.json",
            },
          ],
          counts: { ...verificationReport("skipped").counts, skipped: 1 },
        }),
      records: [],
      log,
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-not-run",
          idempotencyKey: "verification-not-run-key",
          verifierId: "typecheck",
        }),
      }),
    ).resolves.toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_NOT_RUN",
      detail: "These verification steps did not run: typecheck (no such script in package.json).",
    });
    expect(log).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.verification",
        errorKind: "unavailable",
        extra: {
          completeness: "complete",
          loss: "none",
          state: "not-run",
          stepCount: 1,
          steps: ["typecheck:script-missing"],
        },
      }),
    );
    const notRunEvent = log.find((event) => event.op === "coding-runtime.verification");
    const persisted = expectActivityLogProof(
      "coding-runtime.verification.emitted-line",
      formatActivityLogProofLine(notRunEvent ?? {}),
    );
    expect(persisted).toMatchObject({
      state: "not-run",
      stepCount: 1,
      steps: ["typecheck:script-missing"],
    });
  });

  // PR #3452 review: the orchestrator lets a run-level cancellation win in the overall status, but
  // a step that already ran to a red end decides what the model is told; it is never "not run".
  it.each([
    ["failed", "VERIFICATION_FAILED"],
    ["timed-out", "VERIFICATION_TIMED_OUT"],
    ["resource-exceeded", "VERIFICATION_RESOURCE_EXCEEDED"],
  ] as const)(
    "reports a step that ran to %s in a cancelled run as that outcome, not as not run",
    async (stepStatus, reasonCode) => {
      const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-cancelled-check-")));
      onTestFinished(() => {
        rmSync(workspaceRoot, { recursive: true, force: true });
      });
      writeFileSync(
        join(workspaceRoot, "package.json"),
        JSON.stringify({ scripts: { test: "node --test", lint: "eslint ." } }),
      );
      const log: ServerLogEvent[] = [];
      const facade = verificationFacade({
        workspaceRoot,
        runToReport: ({ projectId }) =>
          Promise.resolve({ ...cancelledAfterRed(stepStatus), workspaceRoot: projectId }),
        records: [],
        log,
      });

      await expect(
        executeVerification(facade, "verification-cancelled-red"),
      ).resolves.toMatchObject({ status: "failed", reasonCode });
      expect(log.filter((event) => event.op === "coding-runtime.verification")).toEqual([]);
    },
  );

  it("keeps the failure a cancelled run had already found, with its locations", async () => {
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(cancelledAfterRed("failed")),
      records: [],
    });

    await expect(
      executeVerification(facade, "verification-cancelled-failure"),
    ).resolves.toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_FAILED",
      verificationFailure: {
        summary: "test failed; 1 structured failure location",
        locations: [
          {
            file: "ci/numerical-stability.test.js",
            line: 19,
            column: 5,
            message: "expected the stable average to remain finite",
          },
        ],
      },
    });
  });

  it.each([
    [windowsStepRefusal(2), "Job Object", "not-run"],
    [windowsStepRefusal(3), "Windows could not start the protected process", "not-run"],
    [windowsStepRefusal(7), "missing or is a link", "not-run"],
    [windowsStepRefusal(8), "required folder access", "not-run"],
    [windowsStepRefusal(14), "AppContainer profile", "not-run"],
    [windowsStepRefusal(18), "signed-in desktop session", "not-run"],
    [windowsStepRefusal(99), "refused the launch (99)", "not-run"],
    ["the user profile folder is unknown", "profile folder is unknown", "not-run"],
  ] as const)(
    "names a Windows step refusal in the model and tool row (%s)",
    async (detail, cause, outcome) => {
      const log: ServerLogEvent[] = [];
      const [template] = failedVerificationReport().results;
      if (template === undefined) throw new TypeError("fixture result missing");
      const facade = verificationFacade({
        toolProfile: "direct",
        runToReport: () =>
          Promise.resolve({
            ...verificationReport("denied"),
            results: [{ ...template, status: "denied", exitCode: null, detail }],
          }),
        records: [],
        log,
      });

      const result = await executeVerification(facade, "windows-step-refusal");
      expect(result.status).toBe("failed");
      expect(result.status === "failed" && result.detail).toContain(cause);
      const presentation = codingToolVerificationPresentation(result);
      expect(presentation.verificationOutcome).toBe(outcome);
      expect(presentation.errorText?.text).toContain(cause);
      expect(presentation.errorText?.truncated).toBe(false);
      expect(log).toContainEqual(
        expect.objectContaining({ op: "coding-runtime.verification", errorKind: "unavailable" }),
      );
      expect(JSON.stringify(log)).not.toContain(cause);
    },
  );

  // Every closed reason for a step that never ran, named to the model and in the activity log
  // (PR #3452 review).
  it.each([
    ["denied", "denied", "denied", undefined, "denied by policy"],
    ["cancelled", "cancelled", "cancelled", undefined, "cancelled"],
    [
      "dependencies-unavailable",
      "skipped",
      "skipped",
      "dependencies unavailable: bootstrap failed",
      "dependencies did not install",
    ],
    [
      "script-missing",
      "skipped",
      "skipped",
      "no typecheck script detected in package.json",
      "no such script in package.json",
    ],
    ["skipped", "skipped", "skipped", "not selected for this verifier", "skipped"],
  ] as const)(
    "names a step that never ran with the closed reason %s",
    async (reason, overallStatus, stepStatus, detail, word) => {
      const log: ServerLogEvent[] = [];
      const [template] = failedVerificationReport().results;
      if (template === undefined) throw new TypeError("fixture result missing");
      const facade = verificationFacade({
        toolProfile: "direct",
        runToReport: () =>
          Promise.resolve({
            ...verificationReport(overallStatus),
            results: [
              {
                ...template,
                kind: "typecheck",
                scriptName: undefined,
                status: stepStatus,
                exitCode: null,
                durationMs: 0,
                outputSummary: "",
                locations: undefined,
                ...(detail === undefined ? {} : { detail }),
              },
            ],
          }),
        records: [],
        log,
      });

      const result = await executeVerification(facade, `verification-not-run-${reason}`);
      expect(result).toHaveProperty("guidance", expect.stringContaining("Do not retry") as unknown);
      expect(JSON.stringify(result)).not.toMatch(/your (?:own )?shell/iu);
      expect(result).toMatchObject({
        status: "failed",
        reasonCode: "VERIFICATION_NOT_RUN",
        detail: `These verification steps did not run: typecheck (${word}).`,
      });
      expect(log).toContainEqual(
        expect.objectContaining({
          op: "coding-runtime.verification",
          errorKind:
            reason === "cancelled"
              ? "cancelled"
              : reason === "denied"
                ? "authority-denied"
                : "unavailable",
          extra: {
            completeness: "complete",
            loss: "none",
            state: "not-run",
            stepCount: 1,
            steps: [`typecheck:${reason}`],
          },
        }),
      );
    },
  );

  // Keiko 1.3.0 test on macOS (#3897): the governed verifier's container refused to install
  // dependencies for a host whose runtime holds them (`install-target-foreign`). A refused bootstrap
  // fails the report (ADR-0043 D17), so the fixture carries the status the contract demands of it;
  // the model is still told to run the repository's own check in its shell, which counts for the
  // same target, instead of a failure it cannot repair (PR #4096 review).
  function refusedBootstrapReport(
    refusalReason: "install-target-foreign" | "project-npm-config" | undefined,
  ): VerificationReport {
    const [template] = failedVerificationReport().results;
    if (template === undefined) throw new TypeError("fixture result missing");
    const report: VerificationReport = {
      ...verificationReport("failed"),
      dependencies: {
        state: "refused",
        lockfile: "present",
        exitCode: null,
        durationMs: 0,
        detail: "dependency installation refused",
        ...(refusalReason === undefined ? {} : { refusalReason }),
      },
      results: [
        {
          ...template,
          kind: "typecheck",
          scriptName: undefined,
          status: "skipped",
          exitCode: null,
          durationMs: 0,
          outputSummary: "",
          locations: undefined,
          detail: "dependencies unavailable: bootstrap refused",
        },
      ],
    };
    expect(matchesOverallStatus(report.overallStatus, report.results, report.dependencies)).toBe(
      true,
    );
    return report;
  }

  it.each([
    [windowsStepRefusal(14), "AppContainer profile", "not-run"],
    [windowsStepRefusal(99), "launch (99)", "not-run"],
    [
      "isolation unavailable: Windows could not start the step supervisor",
      "could not start",
      "isolation-unavailable",
    ],
    ["PRIVATE_SUFFIX", "JAVA_HOME", "not-run"],
  ] as const)(
    "preserves only the closed second reason after narrowing (%s)",
    async (reason, cause, outcome) => {
      const report = verificationReport("passed");
      const detail =
        "Windows could not grant all requested access. The sandbox omitted the Java folder (JAVA_HOME).\n" +
        reason;
      const facade = verificationFacade({
        toolProfile: "direct",
        runToReport: () =>
          Promise.resolve({
            ...verificationReport("denied"),
            results: report.results.map((step) => ({
              ...step,
              command: "mvn",
              status: "denied" as const,
              exitCode: null,
              detail,
            })),
          }),
        records: [],
      });
      const result = await executeVerification(facade, "second-windows-refusal");
      const view = codingToolVerificationPresentation(result);
      expect(view.verificationOutcome).toBe(outcome);
      expect(view.errorText?.text).toContain(cause);
      expect(JSON.stringify(result)).toContain(cause);
      expect(JSON.stringify([view, result])).not.toContain("PRIVATE_SUFFIX");
    },
  );

  it.each(["passed", "failed", "denied", "timed-out", "resource-exceeded"] as const)(
    "reports omitted Windows toolchain folders to the model and person on %s",
    async (status) => {
      const report = status === "failed" ? failedVerificationReport() : verificationReport(status);
      const note =
        "Windows could not grant all requested access. The sandbox omitted the Java folder (JAVA_HOME) and the Maven folder (M2_HOME).";
      const detail = status === "denied" ? note + "\n" + windowsStepRefusal(8) : note;
      const facade = verificationFacade({
        toolProfile: "direct",
        runToReport: () =>
          Promise.resolve({
            ...report,
            results: (status === "failed" ? report : verificationReport("passed")).results.map(
              (step) => ({
                ...step,
                command: "mvn",
                detail,
                status,
                exitCode: status === "denied" ? null : step.exitCode,
              }),
            ),
          }),
        records: [],
      });
      const result = await executeVerification(facade, "windows-maven-omitted");
      expect(result.status).toBe(status === "passed" ? "completed" : "failed");
      const presentation = codingToolVerificationPresentation(result);
      const message =
        status === "passed" ? presentation.output?.head : presentation.errorText?.text;
      expect(message).toContain("JAVA_HOME");
      expect(message).toContain("M2_HOME");
      expect(JSON.stringify(result)).toContain("JAVA_HOME");
      expect(JSON.stringify(result)).toContain("M2_HOME");
      if (status === "denied") expect(message).toContain("required folder access");
    },
  );

  it("tells the model to run a step behind a foreign install target in its own shell", async () => {
    const log: ServerLogEvent[] = [];
    const facade = verificationFacade({
      toolProfile: "native",
      runToReport: () => Promise.resolve(refusedBootstrapReport("install-target-foreign")),
      records: [],
      log,
    });

    await expect(
      executeVerification(facade, "verification-bootstrap-native-shell-required"),
    ).resolves.toMatchObject({
      status: "failed",
      reasonCode: "VERIFICATION_NOT_RUN",
      detail:
        "These verification steps did not run: typecheck (the isolated verifier cannot install dependencies for this host; run this check in your own shell).",
    });
    expect(log).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.verification",
        errorKind: "unavailable",
        extra: {
          completeness: "complete",
          loss: "none",
          state: "not-run",
          stepCount: 1,
          steps: ["typecheck:native-shell-required"],
        },
      }),
    );
  });

  // Every other refused bootstrap is a blocker the report already names as a failure.
  it.each(["project-npm-config", undefined] as const)(
    "keeps a bootstrap refused for %s a failed verification",
    async (refusalReason) => {
      const log: ServerLogEvent[] = [];
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(refusedBootstrapReport(refusalReason)),
        records: [],
        log,
      });

      const result = await executeVerification(facade, "verification-bootstrap-refused");
      expect(result).toMatchObject({ status: "failed", reasonCode: "VERIFICATION_FAILED" });
      const states = log
        .filter((event) => event.op === "coding-runtime.verification")
        .map((event) => event.extra?.state);
      expect(states).not.toContain("not-run");
    },
  );

  it("refuses an empty passed report rather than claiming a check ran", async () => {
    const log: ServerLogEvent[] = [];
    const facade = verificationFacade({
      runToReport: () => Promise.resolve({ ...verificationReport("passed"), results: [] }),
      records: [],
      log,
    });
    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "empty-check",
        idempotencyKey: "empty-check",
        verifierId: "test",
      }),
    });
    expect(result).toMatchObject({ status: "failed", reasonCode: "VERIFICATION_NOT_RUN" });
    expect(log.find((event) => event.op === "coding-runtime.verification")).toMatchObject({
      extra: { state: "not-run" },
    });
  });

  it("reports a passed run as completed", async () => {
    const log: ServerLogEvent[] = [];
    const facade = verificationFacade({
      runToReport: () => Promise.resolve(verificationReport("passed")),
      records: [],
      log,
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-passed",
          idempotencyKey: "verification-passed-key",
          verifierId: "test",
        }),
      }),
    ).resolves.toMatchObject({
      status: "completed",
      verification: { status: "passed", completed: ["test"] },
    });
    const event = log.find(
      (entry) => entry.op === "coding-runtime.verification" && entry.extra?.state === "passed",
    );
    if (event === undefined) throw new Error("Expected the passed verification event");
    expect(
      expectActivityLogProof(
        "coding-runtime.verification.emitted-line",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({
      correlationId: "run-verification-3",
      state: "passed",
      stepCount: 1,
      steps: ["test:passed"],
      commitProof: "not-applicable",
      loss: "none",
    });
  });

  function windowsProjectCheckPort(copy: string, spawn: SpawnFn): VerificationExecutePort {
    return async (args) => {
      const report = await runVerification(args.plan, {
        workspace: args.workspace,
        signal: args.signal,
        stepWorkspace: () => ({ ...args.workspace, root: copy, selectedRoot: copy }),
        approvedScriptsDigest: args.approvedScriptsDigest,
        windowsWorkbenchHost: args.windowsWorkbenchHost,
        platform: "win32",
        processEnv: { SystemRoot: process.env.SystemRoot ?? String.raw`C:\Windows` },
        resolveExecutable: (command) => `C:\\tools\\${command}.exe`,
        networkEnforcement: "inherit",
        enforcedNetworkAvailable: false,
        sandboxAvailability: {
          bubblewrap: false,
          unshare: false,
          seatbelt: false,
          docker: false,
          podman: false,
        },
        monitor: {
          canEnforceProcessTreeMemory: () => true,
          watch: (): (() => void) => (): void => undefined,
        },
        spawn,
      });
      return { report, probe: { available: false, backend: "none" } };
    };
  }

  it.each([
    ["test", ["test"]],
    ["lint", ["run", "lint"]],
  ] as const)(
    "runs the approved Windows npm %s check without restoring a stale shell",
    async (verifierId, args) => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-project-check-")));
      const workspaceRoot = join(root, "project");
      const copy = join(root, "step");
      const store = createInMemoryUiStore();
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      try {
        const scripts = { test: "node --test", lint: "node lint.js" };
        for (const dir of [workspaceRoot, copy]) {
          mkdirSync(dir);
          writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "fixture", scripts }));
        }
        store.createProject(workspaceRoot, "fixture");
        const spawn = vi.fn<SpawnFn>(() => {
          const child = Object.assign(new EventEmitter(), {
            stdout: new EventEmitter(),
            stderr: new EventEmitter(),
            pid: 4242,
            kill: () => true,
          });
          queueMicrotask(() => child.emit("close", 0, null));
          return child as unknown as ReturnType<SpawnFn>;
        });
        const execute = vi.fn(windowsProjectCheckPort(copy, spawn));
        const manager = createVerificationRunnerManager({
          store,
          evidenceStore: createInMemoryEvidenceStore(),
          isWorkspaceTrustedForPackageScripts: () => true,
          execute,
        });
        const facade = verificationFacade({
          workspaceRoot,
          records: [],
          toolProfile: "direct",
          windowsMappedShell: true,
          runToReport: async (input, signal) => (await manager.runToReport(input, signal)).report,
          scriptTrustFor: manager.scriptTrustFor,
        });
        const result = await facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "verification",
            verifierId,
            actionId: "project-check",
            idempotencyKey: "project-check-key",
          }),
        });
        expect(result).toMatchObject({ status: "completed" });
        expect(spawn).toHaveBeenCalledExactlyOnceWith(
          String.raw`C:\tools\npm.exe`,
          args,
          expect.objectContaining({ cwd: copy, shell: false }),
        );
        expect(execute.mock.calls[0]?.[0].sharedHostPlatform).toBeUndefined();
      } finally {
        platform.mockRestore();
        store.close();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("runs targeted-test against the exact bounded target and logs only its digest", async () => {
    const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-targeted-tool-")));
    mkdirSync(join(workspaceRoot, "src"), { recursive: true });
    writeFileSync(
      join(workspaceRoot, "package.json"),
      `${JSON.stringify({ name: "targeted-fixture", devDependencies: { vitest: "^3.0.0" } })}\n`,
    );
    writeFileSync(join(workspaceRoot, "src", "math.test.ts"), "export {};\n");
    const execute = vi.fn<VerificationExecutePort>((args) =>
      Promise.resolve({
        report: { ...verificationReport("passed"), workspaceRoot: args.workspace.root },
        probe: { available: true, backend: "test-backend" },
      }),
    );
    const store = createInMemoryUiStore();
    store.createProject(workspaceRoot, "targeted-fixture");
    const manager = createVerificationRunnerManager({
      store,
      evidenceStore: createInMemoryEvidenceStore(),
      execute,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task",
        canonicalRoot: workspaceRoot,
        repositoryRoot: workspaceRoot,
        fs: nodeWorkspaceFs,
      }),
    });
    const log: ServerLogEvent[] = [];
    const facade = verificationFacade({
      runToReport: (input, signal) =>
        manager.runToReport(input, signal).then((outcome) => outcome.report),
      records: [],
      log,
      workspaceRoot,
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-targeted",
        idempotencyKey: "verification-targeted-key",
        verifierId: "targeted-test",
        targetPath: "src/math.test.ts",
      }),
    });
    expect(result).toMatchObject({ status: "completed" });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        plan: {
          workspaceRoot,
          // The plan carries the digest of the script table it was built on (a fixture without
          // scripts), so the effect can re-prove it before any package-script step.
          approvedScriptsDigest: scriptTableDigest({}),
          steps: [
            expect.objectContaining({
              kind: "targeted-test",
              command: "npx",
              args: ["vitest", "run", "src/math.test.ts"],
            }),
          ],
        },
      }),
    );
    expect(log).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.verification",
        correlationId: "run-verification-3",
        extra: {
          completeness: "complete",
          loss: "none",
          state: "target-bound",
          verifierId: "targeted-test",
          targetCount: 1,
          targetPathSha256: createHash("sha256").update("src/math.test.ts").digest("hex"),
        },
      }),
    );
    expect(JSON.stringify(log)).not.toContain("src/math.test.ts");
    store.close();
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  it("writes the body-free target binding through the production process sink fallback", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const facade = verificationFacade({
        runToReport: () => Promise.resolve(verificationReport("passed")),
        records: [],
      });
      await facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-target-log",
          idempotencyKey: "verification-target-log-key",
          verifierId: "targeted-test",
          targetPath: "src/math.test.ts",
        }),
      });
      const targetEvent = sink.events.find(
        (event) =>
          event.op === "coding-runtime.verification" && event.extra?.state === "target-bound",
      );
      expect(targetEvent).toMatchObject({
        correlationId: "run-verification-3",
        extra: {
          state: "target-bound",
          targetCount: 1,
          targetPathSha256: createHash("sha256").update("src/math.test.ts").digest("hex"),
        },
      });
      expect(JSON.stringify(sink.events)).not.toContain("src/math.test.ts");
    } finally {
      resetServerLogger();
    }
  });

  it.each([
    ["glob", "src/**/target.*", ["src/deep/target.ts", "src/target.ts"]],
    ["directory", "*", ["src/deep", "src/target.ts"]],
  ] as const)(
    "preserves generated discovery %s scope through real catalog admission",
    async (mode, query, paths) => {
      const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-generated-discovery-")));
      const log: ServerLogEvent[] = [];
      try {
        for (const path of ["src/target.ts", "src/deep/target.ts", "sibling/target.ts"]) {
          mkdirSync(dirname(join(workspaceRoot, path)), { recursive: true });
          writeFileSync(join(workspaceRoot, path), "export {};\n");
        }
        writeFileSync(join(workspaceRoot, ".env"), "PRIVATE_DENIED_CONTENT");
        const facade = verificationFacade({
          workspaceRoot,
          log,
          records: [],
          runToReport: () => Promise.resolve(verificationReport("passed")),
        });
        const tool = await loadGeneratedGovernedTool((_url, init) => {
          if (typeof init?.body !== "string")
            throw new TypeError("Expected generated request body");
          return facade
            .execute({ capability: "runtime-capability", body: init.body })
            .then((result) => new Response(JSON.stringify(result)));
        }, "keiko_workspace_discover");
        const result = await tool.execute(
          { mode, directory: "src", query, maxResults: 10 },
          generatedToolContext(`native-discovery-${mode}`),
        );
        expect(generatedGovernedContent(result)).toMatchObject({
          status: "completed",
          read: {
            discovery: { entries: paths.map((relativePath) => ({ relativePath })) },
            returnedPathCount: paths.length,
          },
        });
        expect(
          log.find((event) => event.op === "coding-runtime.workspace-discovery"),
        ).toMatchObject({
          op: "coding-runtime.workspace-discovery",
          correlationId: "run-verification-3",
          extra: { state: "completed", reason: "none", returnedPathCount: paths.length },
        });
        expect(JSON.stringify(log)).not.toContain(workspaceRoot);
        expect(JSON.stringify(log)).not.toContain("src/target.ts");
        expect(JSON.stringify(log)).not.toContain("PRIVATE_DENIED_CONTENT");
      } finally {
        rmSync(workspaceRoot, { recursive: true, force: true });
      }
    },
  );

  it("routes the generated native target through IPC, catalog admission, and the real verifier port", async () => {
    const report = verificationReport("passed");
    const runToReport = vi.fn(() =>
      Promise.resolve({
        ...report,
        results: report.results.map((result) => ({ ...result, kind: "targeted-test" as const })),
      }),
    );
    const facade = verificationFacade({ runToReport, records: [] });
    const tool = await loadGeneratedGovernedTool((_url, init) => {
      if (typeof init?.body !== "string") throw new TypeError("Expected generated request body");
      return facade
        .execute({ capability: "runtime-capability", body: init.body })
        .then((result) => new Response(JSON.stringify(result)));
    });
    const result = await tool.execute(
      { verifierId: "targeted-test", targetPath: "src/math.test.ts" },
      generatedToolContext("native-targeted"),
    );
    if (
      typeof result !== "object" ||
      result === null ||
      !("content" in result) ||
      typeof result.content !== "string"
    )
      throw new TypeError("Expected native V2 tool content");
    const output: unknown = JSON.parse(result.content);
    expect(output).toMatchObject({
      status: "completed",
      verification: { status: "passed", completed: ["targeted-test"] },
    });
    expect(runToReport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kinds: ["targeted-test"], targetPath: "src/math.test.ts" }),
      expect.any(AbortSignal),
    );
  });

  it.each([
    [
      "vanished run context",
      { kind: "unavailable" } as const,
      true,
      {
        commitProof: "unavailable",
        reasonCode: "candidate-not-staged",
        nextAction: "stage-then-verify",
      },
    ],
    // Coding Workbench run 16 (2026-09-10): the untracked lockfile the dependency install had
    // created blocked every proof, and the model read "candidate-not-staged" seven times without a
    // path to act on. The refusal now names what has to be staged.
    [
      "unstaged candidate",
      {
        kind: "refused",
        reason: "candidate-not-staged",
        blocking: {
          unstagedCount: 1,
          untrackedCount: 1,
          unstaged: ["src/App.tsx"],
          untracked: ["package-lock.json"],
        },
      } as const,
      true,
      {
        commitProof: "unavailable",
        reasonCode: "candidate-not-staged",
        nextAction: "stage-then-verify",
        blocking: {
          unstagedCount: 1,
          untrackedCount: 1,
          unstaged: ["src/App.tsx"],
          untracked: ["package-lock.json"],
        },
      },
    ],
    // #3612: with nothing unstaged, dirty editor buffers were answered with stage-then-verify, which
    // no staging could satisfy. They are saved, then verified, and name no paths to stage.
    [
      "unsaved editor buffers",
      {
        kind: "refused",
        reason: "buffers-dirty",
        blocking: { unstagedCount: 0, untrackedCount: 0, unstaged: [], untracked: [] },
      } as const,
      true,
      { commitProof: "unavailable", reasonCode: "buffers-dirty", nextAction: "save-then-verify" },
    ],
    [
      "candidate drift",
      { kind: "ticket", ticket: {} } as const,
      false,
      { commitProof: "unavailable", reasonCode: "candidate-drift", nextAction: "verify-again" },
    ],
    ["recorded proof", { kind: "ticket", ticket: {} } as const, true, { commitProof: "recorded" }],
  ] as const)(
    "reports a passed run with %s commit-proof status",
    async (_label, ticket, recorded, expected) => {
      const beginVerification = vi.fn<VerifiedCommitService["beginVerification"]>(() =>
        Promise.resolve(ticket),
      );
      const completeVerification = vi.fn<VerifiedCommitService["completeVerification"]>(() =>
        Promise.resolve(recorded),
      );
      const observeVerification = vi.fn<VerifiedCommitService["observeVerification"]>();
      const log: ServerLogEvent[] = [];
      const facade = verificationFacade({
        log,
        runToReport: () => Promise.resolve(verificationReport("passed")),
        records: [],
        verifiedCommitService: {
          ...verificationService(),
          beginVerification,
          completeVerification,
          observeVerification,
        },
      });

      await expect(
        facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "verification",
            actionId: "verification-proof",
            idempotencyKey: "verification-proof-key",
            verifierId: "test",
          }),
        }),
      ).resolves.toMatchObject({
        status: "completed",
        verification: { status: "passed", completed: ["test"], commit: expected },
      });
      const outcome = log.find((event) => event.extra?.state === "passed");
      const line = expectActivityLogProof(
        "coding-runtime.verification.emitted-line",
        formatActivityLogProofLine(outcome ?? {}),
      );
      expect(line).toMatchObject({ commitProof: expected.commitProof });
      if ("reasonCode" in expected)
        expect(line).toMatchObject({ commitProofReason: expected.reasonCode });
      expect(beginVerification).toHaveBeenCalledOnce();
      expect(completeVerification).toHaveBeenCalledTimes(ticket.kind === "ticket" ? 1 : 0);
      // F57: a run's check that cannot prove a commit is still kept for the pull request's list.
      expect(observeVerification).toHaveBeenCalledTimes(ticket.kind === "ticket" ? 0 : 1);
    },
  );

  // FU-1220-27.1: a native shell line can finish red while a governed run of the same check is
  // still under way. That run was admitted before the red result, so its pass is not shown.
  it("does not show a governed pass that a native red result overtook", async () => {
    const log: ServerLogEvent[] = [];
    const events: CodingWorkbenchRuntimeEvent[] = [];
    let overtake = (): void => undefined;
    // The project's own script makes the shell line and the governed check one check.
    const root = mkdtempSync(join(tmpdir(), "keiko-check-order-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    onTestFinished(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const facade = verificationFacade({
      workspaceRoot: root,
      toolProfile: "native",
      records: [],
      events,
      log,
      runToReport: () => {
        overtake();
        return Promise.resolve(verificationReport("passed"));
      },
    });
    overtake = (): void => {
      facade.nativeSettlement?.verificationAdmitted?.(
        { messageId: "msg_assistant", callId: "call_shell_1" },
        "test",
        ["npm test"],
      );
      facade.nativeSettlement?.settled(completedShell("call_shell_1", "npm test", 1));
    };

    await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-test",
        idempotencyKey: "verification-test-key",
        verifierId: "test",
      }),
    });

    const shown = events.flatMap((event) => event.verificationSummary ?? []);
    expect(shown.map(({ status }) => status)).toEqual(["failed"]);
    expect(log).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.verification",
        correlationId: "run-verification-3",
        extra: expect.objectContaining({ state: "superseded" }) as unknown,
      }),
    );
  });

  // The commit proof holds the red result of a refused run too, so the display order must.
  it("holds a red result of a refused run against a line admitted before it", async () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const log: ServerLogEvent[] = [];
    const recordRefusedRun = vi.fn<NonNullable<VerifiedCommitService["recordRefusedRun"]>>();
    let repairLive = true;
    let admit = (): void => undefined;
    const root = mkdtempSync(join(tmpdir(), "keiko-check-order-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    onTestFinished(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const facade = verificationFacade({
      workspaceRoot: root,
      toolProfile: "native",
      records: [],
      events,
      log,
      ran: { packageDir: "." },
      verifiedCommitService: { ...verificationService(), recordRefusedRun },
      ciRepairBudget: {
        admitTool: () => ({ check: (): boolean => repairLive, settle: vi.fn() }),
        admitModelCall: () => ({ accepted: true }),
        observed: vi.fn(),
      },
      runToReport: () => {
        admit();
        repairLive = false;
        return Promise.resolve(failedVerificationReport());
      },
    });
    admit = (): void => {
      facade.nativeSettlement?.verificationAdmitted?.(
        { messageId: "msg_assistant", callId: "call_shell_1" },
        "test",
        ["npm test"],
      );
    };

    await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-test",
        idempotencyKey: "verification-test-key",
        verifierId: "test",
      }),
    });
    repairLive = true;
    facade.nativeSettlement?.settled(completedShell("call_shell_1", "npm test", 0));

    expect(events).toEqual([]);
    expect(recordRefusedRun.mock.calls[0]?.[2]).toMatchObject({ packageDir: "." });
    expect(log.filter((event) => event.extra?.state === "superseded")).toHaveLength(1);
  });

  // The same for a red result the runner withheld, because its evidence could not be written.
  it("holds a withheld red result against a line admitted before it, and shows it", async () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const log: ServerLogEvent[] = [];
    let admit = (): void => undefined;
    const root = mkdtempSync(join(tmpdir(), "keiko-check-order-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { test: "vitest run" } }));
    onTestFinished(() => {
      rmSync(root, { recursive: true, force: true });
    });
    const facade = verificationFacade({
      workspaceRoot: root,
      toolProfile: "native",
      records: [],
      events,
      log,
      runToReport: (input) => {
        admit();
        input.onWithheldReport?.({
          report: failedVerificationReport(),
          failureOutput: [],
          packageDir: ".",
        });
        return Promise.reject(
          new VerificationRunnerError("EVIDENCE_WRITE_FAILED", "The evidence was not written."),
        );
      },
    });
    admit = (): void => {
      facade.nativeSettlement?.verificationAdmitted?.(
        { messageId: "msg_assistant", callId: "call_shell_1" },
        "test",
        ["npm test"],
      );
    };

    await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-test",
        idempotencyKey: "verification-test-key",
        verifierId: "test",
      }),
    });
    facade.nativeSettlement?.settled(completedShell("call_shell_1", "npm test", 0));

    expect(events.map((event) => event.verificationStatus)).toEqual(["failed"]);
    expect(log.filter((event) => event.extra?.state === "superseded")).toHaveLength(1);
  });

  // #3907 AC3 (lab lane T6, 2026-10-31): Gemma ran typecheck, lint and test as three parallel
  // calls. Each one's ticket voided the others' (a new ticket invalidates every older one), so all
  // three answered candidate-not-staged on a fully staged tree and the commit never got its proof.
  it("runs parallel verification calls one after the other, so no ticket voids another", async () => {
    let open = 0;
    let maxOpen = 0;
    const facade = verificationFacade({
      log: [],
      runToReport: async () => {
        await new Promise((resolve) => setImmediate(resolve));
        return verificationReport("passed");
      },
      records: [],
      verifiedCommitService: {
        ...verificationService(),
        beginVerification: () => {
          open += 1;
          maxOpen = Math.max(maxOpen, open);
          return Promise.resolve({ kind: "ticket", ticket: {} });
        },
        completeVerification: () => {
          open -= 1;
          return Promise.resolve(true);
        },
      },
    });

    const results = await Promise.all(
      ["typecheck", "lint", "test"].map((verifierId) =>
        facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "verification",
            actionId: `verification-${verifierId}`,
            idempotencyKey: `verification-${verifierId}-key`,
            verifierId,
          }),
        }),
      ),
    );
    expect(maxOpen).toBe(1);
    for (const result of results)
      expect(result).toMatchObject({
        status: "completed",
        verification: { status: "passed", commit: { commitProof: "recorded" } },
      });
  });

  // #3907 AC3 (lab lane T17): in Full access a staged candidate beside untracked files is admitted,
  // never proven; the model reads the paths that stay outside the commit instead of "verify again".
  it("reports a Full-access commit admitted beside untracked files", async () => {
    const blocking = {
      unstagedCount: 0,
      untrackedCount: 1,
      unstaged: [],
      untracked: ["package-lock.json"],
    };
    const log: ServerLogEvent[] = [];
    const facade = verificationFacade({
      log,
      runToReport: () => Promise.resolve(verificationReport("passed")),
      records: [],
      verifiedCommitService: {
        ...verificationService(),
        beginVerification: () => Promise.resolve({ kind: "ticket", ticket: {} }),
        completeVerification: () => Promise.resolve(false),
        unprovenAdmission: () => blocking,
      },
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-admitted",
          idempotencyKey: "verification-admitted-key",
          verifierId: "test",
        }),
      }),
    ).resolves.toMatchObject({
      status: "completed",
      verification: { status: "passed", commit: { commitProof: "admitted", blocking } },
    });
    const line = expectActivityLogProof(
      "coding-runtime.verification.emitted-line",
      formatActivityLogProofLine(log.find((event) => event.extra?.state === "passed") ?? {}),
    );
    expect(line).toMatchObject({ commitProof: "admitted" });
    expect(line).not.toHaveProperty("commitProofReason");
  });

  it.each(["begin", "complete", "observe"] as const)(
    "preserves executed checks when optional commit proof %s throws",
    async (stage) => {
      const records: ServerDiagnosticRecord[] = [];
      const log: ServerLogEvent[] = [];
      const failure = new Error("PRIVATE_PROOF_READ", { cause: new TypeError("PRIVATE_CAUSE") });
      failure.stack =
        "Error: PRIVATE_PROOF_READ\n    at facts (/repo/packages/keiko-server/dist/gitDelivery/verifiedCommitFacts.js:40:8)";
      const service = verificationService();
      const invalidate = vi.fn();
      service.invalidate = invalidate;
      if (stage === "begin") service.beginVerification = vi.fn(() => Promise.reject(failure));
      if (stage === "complete") service.completeVerification = vi.fn(() => Promise.reject(failure));
      if (stage === "observe") {
        service.beginVerification = vi.fn(() => Promise.resolve({ kind: "unavailable" as const }));
        service.observeVerification = vi.fn(() => {
          throw failure;
        });
      }
      const runToReport = vi.fn(() => Promise.resolve(verificationReport("passed")));
      const result = await verificationFacade({
        runToReport,
        records,
        log,
        verifiedCommitService: service,
      }).execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "proof-error",
          idempotencyKey: "proof-error",
          verifierId: "test",
        }),
      });
      expect(result).toMatchObject({
        status: "completed",
        verification: {
          status: "passed",
          completed: ["test"],
          commit: {
            commitProof: "unavailable",
            reasonCode: "proof-unavailable",
            nextAction: "verify-again",
            cause: "read-failed",
          },
        },
      });
      expect(runToReport).toHaveBeenCalledOnce();
      expect(invalidate).toHaveBeenCalledOnce();
      expect(records).toContainEqual(
        expect.objectContaining({ message: "verification-proof-unavailable" }),
      );
      const failed = log.find((event) => event.extra?.state === "proof-unavailable");
      expect(
        expectActivityLogProof(
          "coding-runtime.verification.emitted-line",
          formatActivityLogProofLine(failed ?? {}),
        ),
      ).toMatchObject({
        correlationId: "run-verification-3",
        errorKind: "unavailable",
        proofStage: stage,
        commitProofReason: "proof-unavailable",
        commitProofCause: "read-failed",
        frames: ["packages/keiko-server/dist/gitDelivery/verifiedCommitFacts.js:40:8"],
        causeChain: ["TypeError"],
      });
      expect(JSON.stringify({ records, log, result })).not.toContain("PRIVATE_");
    },
  );

  it("names a permanent read failure's closed cause and stops telling the model to verify again", async () => {
    const log: ServerLogEvent[] = [];
    const service = verificationService();
    service.beginVerification = vi.fn(() =>
      Promise.reject(
        Object.assign(new Error("git-raw-unborn-head"), { code: "git-raw-unborn-head" }),
      ),
    );
    const result = await verificationFacade({
      runToReport: vi.fn(() => Promise.resolve(verificationReport("passed"))),
      records: [],
      log,
      verifiedCommitService: service,
    }).execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "proof-permanent",
        idempotencyKey: "proof-permanent",
        verifierId: "test",
      }),
    });
    expect(result).toMatchObject({
      verification: {
        commit: {
          commitProof: "unavailable",
          reasonCode: "proof-unavailable",
          nextAction: "resolve-then-verify",
          cause: "unborn-head",
        },
      },
    });
    const failed = log.find((event) => event.extra?.state === "proof-unavailable");
    expect(
      expectActivityLogProof(
        "coding-runtime.verification.emitted-line",
        formatActivityLogProofLine(failed ?? {}),
      ),
    ).toMatchObject({ commitProofCause: "unborn-head", commitProofReason: "proof-unavailable" });
  });

  // `Error.name` is a writable own property; a library that assigns a message or a path to it would
  // put that text on the `[keiko-server:diagnostic]` stderr line and the activity log's `errorKind`
  // verbatim, because the sink redacts neither. The repository's own hardening
  // (`contentFreeErrorClass`) is what refuses it, and this port has to go through it like every
  // other producer (PR #3381 review).
  it("degrades an overridden error name to the declared class on a non-runner verification throw", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const hostile = new Error("boom");
    hostile.name = "SENSITIVE-/Users/someone/.env-leaked-through-error-name";
    const facade = verificationFacade({ runToReport: () => Promise.reject(hostile), records });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "verification",
          actionId: "verification-hostile",
          idempotencyKey: "verification-hostile-key",
          verifierId: "test",
        }),
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "failed" }],
    });
    expect(records).toEqual([
      expect.objectContaining({
        operation: "coding-runtime.verification",
        source: "production-managed-worktree-tools.verification",
        message: "verification-failed",
        errorClass: "Error",
        correlationId: "run-verification-3",
      }),
    ]);
    expect(JSON.stringify(records)).not.toContain("SENSITIVE");
    expect(JSON.stringify(records)).not.toContain("boom");
  });

  it("retains body-free stack and cause evidence for a worktree read failure", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const secret = "SENSITIVE-/Users/someone/private-worktree";
    const failure = new GitWorktreeReadError(secret);
    Object.defineProperty(failure, "cause", { value: new TypeError(secret) });
    const facade = verificationFacade({ runToReport: () => Promise.reject(failure), records });

    await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-read-failure",
        idempotencyKey: "verification-read-failure-key",
        verifierId: "test",
      }),
    });

    expect(records).toHaveLength(1);
    const record = records[0];
    expect(record).toBeDefined();
    if (record === undefined) return;
    expect(record).toMatchObject({
      operation: "coding-runtime.verification",
      errorClass: "GitWorktreeReadError",
      correlationId: "run-verification-3",
      causeChain: ["TypeError"],
    });
    expect(record.frames).toHaveLength(1);
    expect(record.frames?.[0]).toMatch(/^packages\/keiko-server\/src\//u);
    expect(JSON.stringify(records)).not.toContain(secret);
  });

  // Run 6 (2026-09-10): every verification failed with `errorKind: "Error"`; which of the raw status
  // reader's three exits had thrown could be reconstructed only from the dist frames. A coded throw
  // now names its closed reason on the line; the code is a fixed token, never text.
  it("carries the raw status reader's closed code on a verification read failure", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const facade = verificationFacade({
      runToReport: () => Promise.reject(new GitRawWorktreeReadError("git-raw-snapshot-incomplete")),
      records,
    });

    await facade.execute({
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId: "verification-coded-failure",
        idempotencyKey: "verification-coded-failure-key",
        verifierId: "test",
      }),
    });

    expect(records).toEqual([
      expect.objectContaining({
        operation: "coding-runtime.verification",
        message: "verification-failed",
        errorClass: "GitRawWorktreeReadError",
        code: "git-raw-snapshot-incomplete",
        correlationId: "run-verification-3",
      }),
    ]);
  });

  it("revokes liveness the instant resolveWorkspaceRootAccess stops proving managed authority, even before expiry (#3347)", async () => {
    let access: ReturnType<typeof resolveWorkspaceRootAccess> | undefined = {
      kind: "managed-task" as const,
      canonicalRoot: "/managed/worktree",
      fs: nodeWorkspaceFs,
      repositoryRoot: "/repository",
    };
    const execute = vi.fn((): Promise<CommandTaskRunResult> =>
      Promise.resolve({
        schemaVersion: "1",
        runId: "command-run-1",
        taskId: "npm-script:test",
        kind: "test",
        exitCode: 0,
        durationMs: 1,
        truncated: false,
        timedOut: false,
        failureReason: "none",
        stdout: "",
        stderr: "",
      }),
    );
    const liveFacts: CodingWorkbenchRuntimeAuthorityFacts = {
      ...FACTS,
      actionClasses: ["workspace-read", "workspace-write", "verification", "command-execution"],
    };
    const facade = createProductionManagedWorktreeToolFacade({
      authority: {
        revalidateCapabilityForMutation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
        resolveCapabilityForDelegation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
      },
      authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      resolveWorkspaceRootAccess: () => access,
      // Authority stays valid for decades: only resolveWorkspaceRootAccess flips, so a status
      // change here can only be attributed to the new liveness check, never to expiry.
      authorityExpiresAt: "2099-01-01T00:00:00.000Z",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      liveFacts: () => liveFacts,
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
      editorAgentClient: {
        action: () =>
          Promise.resolve({
            ok: false as const,
            error: { kind: "route" as const, code: "denied", message: "denied" },
          }),
      },
      invocationRegistry: createCodingToolInvocationRegistry(),
      commandRunner: { execute },
      verificationRunner: { runToReport: vi.fn() },
      onRuntimeEvent: vi.fn(),
    });

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "command",
          actionId: "command-1",
          idempotencyKey: "command-key-1",
          commandId: "npm-script:test",
        }),
      }),
    ).resolves.toMatchObject({ status: "completed" });
    expect(execute).toHaveBeenCalledOnce();

    // Simulate mid-run revocation: lifecycle state or gitdir identity no longer proves managed
    // authority (the resolver re-checks both on every call), even though authorityExpiresAt has
    // not been reached.
    access = undefined;

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "command",
          actionId: "command-2",
          idempotencyKey: "command-key-2",
          commandId: "npm-script:test",
        }),
      }),
    ).resolves.toMatchObject({ status: "failed", reasonCode: "command-authority-revoked" });
    // The command backend must never have been re-invoked once liveness flipped to false.
    expect(execute).toHaveBeenCalledOnce();
  });

  it.each([
    ["git", { operation: "read" }],
    ["delivery", { intent: "commit", phase: "propose", message: "feat: reviewed candidate" }],
    ["connector", { scope: "source-control.read" }],
  ] as const)(
    "fails closed when the governed %s backend is unavailable",
    async (action, detail) => {
      const facade = createProductionManagedWorktreeToolFacade({
        authority: {
          revalidateCapabilityForMutation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
          resolveCapabilityForDelegation: () => ({
            ok: true as const,
            envelope: authorizedEnvelope(true),
          }),
        },
        authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
        workspaceRoot: "/managed/worktree",
        resolveWorkspaceRootAccess,
        authorityExpiresAt: "2099-01-01T00:00:00.000Z",
        effectiveMode: "autonomous-delivery",
        deploymentCeiling: "autonomous-delivery",
        liveFacts: () => ({
          ...FACTS,
          actionClasses: [
            "workspace-read",
            "workspace-write",
            "verification",
            "delivery-substrate",
            "connector-access",
            "network-egress",
          ],
          connectorScopes: ["source-control.read", "source-control.write"],
        }),
        secureWorkspaceTextRead: {
          readText: () => Promise.resolve({ ok: false, reason: "denied" }),
        },
        editorAgentClient: {
          action: () =>
            Promise.resolve({
              ok: false as const,
              error: { kind: "route" as const, code: "denied", message: "denied" },
            }),
        },
        invocationRegistry: createCodingToolInvocationRegistry(),
        verificationRunner: { runToReport: vi.fn() },
        onRuntimeEvent: vi.fn(),
      });

      await expect(
        facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action,
            actionId: `${action}-1`,
            idempotencyKey: `${action}-key`,
            ...detail,
          }),
        }),
      ).resolves.toMatchObject({
        status: "failed",
        reasonCode: "capability-backend-unavailable",
      });
    },
  );
  // #3390: the tool-result projection is a transparent pass-through of the verified-commit
  // record, so the closed violation codes the pure message-policy validator computed reach the
  // model on the SAME "completed" tool result that told the model its commit was blocked --
  // proving the model can self-correct instead of asking the operator which format to use.
  it("carries message-policy violation codes on the commit tool-result projection", async () => {
    const blockedResult = {
      schemaVersion: "1" as const,
      proposalId: "commit-3390",
      runId: "run-1",
      envelopeDigest: DIGEST,
      runtimeAuthorityDigest: DIGEST,
      workspaceDigest: DIGEST,
      repositoryDigest: DIGEST,
      baseSha: "1".repeat(40),
      parentSha: "2".repeat(40),
      stagedTreeDigest: DIGEST,
      verificationEvidenceId: "verification-1",
      messageDigest: DIGEST,
      status: "blocked" as const,
      reason: "message-policy" as const,
      recordedAt: "2026-09-05T13:24:40.039Z",
      violations: ["missing-conventional-prefix" as const],
    };
    const approvalRequiredResult = {
      schemaVersion: "1" as const,
      proposalId: "commit-3390-ready",
      runId: "run-1",
      envelopeDigest: DIGEST,
      runtimeAuthorityDigest: DIGEST,
      workspaceDigest: DIGEST,
      repositoryDigest: DIGEST,
      baseSha: "1".repeat(40),
      parentSha: "2".repeat(40),
      stagedTreeDigest: DIGEST,
      verificationEvidenceId: "verification-1",
      messageDigest: DIGEST,
      status: "approval-required" as const,
      reason: "approval-required" as const,
      recordedAt: "2026-09-05T13:24:40.039Z",
    };
    const commitProposal: VerifiedCommitProposal = {
      binding: approvalRequiredResult,
      checked: {
        checkout: DIGEST,
        runId: "run-1",
        candidate: {
          checkout: DIGEST,
          head: { kind: "born", sha: approvalRequiredResult.parentSha },
          base: { kind: "born", sha: approvalRequiredResult.baseSha },
          stagedTreeDigest: approvalRequiredResult.stagedTreeDigest,
          repositoryDigest: approvalRequiredResult.repositoryDigest,
          clean: true,
        },
        editRevision: undefined,
      },
      namedTargets: [],
      command: {
        kind: "commit",
        message: "feat: approved",
        allowEmpty: false,
        verified: {
          head: { kind: "born", sha: approvalRequiredResult.parentSha },
          stagedTreeDigest: approvalRequiredResult.stagedTreeDigest,
          branchName: "codex/task",
          baseRef: "dev",
          base: { kind: "born", sha: approvalRequiredResult.baseSha },
        },
      },
      context: {
        runId: approvalRequiredResult.runId,
        envelopeDigest: approvalRequiredResult.envelopeDigest,
        runtimeAuthorityDigest: approvalRequiredResult.runtimeAuthorityDigest,
        workspaceDigest: approvalRequiredResult.workspaceDigest,
        repositoryDigest: approvalRequiredResult.repositoryDigest,
        workspace: {
          root: "/managed/worktree",
          selectedRoot: "/managed/worktree",
          name: "test",
          version: undefined,
          testFramework: "vitest",
          sourceDirs: [],
          testDirs: [],
          languages: [],
          ignoreLines: [],
        },
        baseRef: "dev",
        headRef: "codex/task",
        correlationId: "run-1",
        buffersClean: () => true,
        stillAuthorized: () => true,
      },
      expiresAtMs: Date.parse("2099-01-01T00:00:00.000Z"),
      review: {
        requestId: approvalRequiredResult.proposalId,
        paths: ["src/index.ts"],
        pathsTruncated: false,
        fileCount: 1,
        addedLines: 1,
        deletedLines: 1,
        verifiedCommit: { result: approvalRequiredResult, message: "feat: approved" },
      },
    };
    const requestCommitApproval = vi.fn();
    const activityLog: ServerLogEvent[] = [];
    const service = {
      ...verificationService(),
      propose: vi.fn((message: string) =>
        Promise.resolve(message === "feat: approved" ? approvalRequiredResult : blockedResult),
      ),
      review: vi.fn<VerifiedCommitService["review"]>(() => commitProposal),
      matchesApproval: vi.fn(() => true),
    };
    const facade = createProductionManagedWorktreeToolFacade({
      verifiedCommitService: service,
      requestCommitApproval,
      authority: {
        revalidateCapabilityForMutation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
        resolveCapabilityForDelegation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
      },
      authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      resolveWorkspaceRootAccess,
      authorityExpiresAt: "2099-01-01T00:00:00.000Z",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      liveFacts: () => ({
        ...FACTS,
        actionClasses: [
          "workspace-read",
          "workspace-write",
          "verification",
          "delivery-substrate",
          "connector-access",
        ],
        connectorScopes: ["source-control.read", "source-control.write"],
      }),
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
      editorAgentClient: {
        action: () =>
          Promise.resolve({
            ok: false as const,
            error: { kind: "route" as const, code: "denied", message: "denied" },
          }),
      },
      invocationRegistry: createCodingToolInvocationRegistry(),
      verificationRunner: { runToReport: vi.fn() },
      activityLog: { write: (event): void => void activityLog.push(event) },
      onRuntimeEvent: vi.fn(),
    });
    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "delivery",
          actionId: "delivery-1",
          idempotencyKey: "delivery-key",
          intent: "commit",
          phase: "propose",
          message: "rejected commit message",
        }),
      }),
    ).resolves.toMatchObject({
      status: "completed",
      verifiedCommit: {
        status: "blocked",
        reason: "message-policy",
        violations: blockedResult.violations,
      },
    });
    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "delivery",
          actionId: "delivery-2",
          idempotencyKey: "delivery-key-2",
          intent: "commit",
          phase: "propose",
          message: "feat: approved",
        }),
      }),
    ).resolves.toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "approval-required" }],
      verifiedCommit: approvalRequiredResult,
      approvalDisposition: "ready",
    });
    expect(requestCommitApproval).not.toHaveBeenCalled();
    expect(activityLog).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.tool-result",
        extra: {
          completeness: "complete",
          loss: "none",
          actionKind: "commit",
          proposalId: "commit-3390-ready",
          state: "proposal-ready",
          reason: "policy-authorized",
        },
      }),
    );

    service.review.mockReturnValue(undefined);
    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: JSON.stringify({
          action: "delivery",
          actionId: "delivery-3",
          idempotencyKey: "delivery-key-3",
          intent: "commit",
          phase: "propose",
          message: "feat: approved",
        }),
      }),
    ).resolves.toEqual({
      status: "failed",
      reasonCode: "delivery-authority-revoked",
      evidence: [{ kind: "governed-delegate", code: "delivery-authority-revoked" }],
    });
  });
});

describe("H1 repository search mounted into production composition (#3386)", () => {
  const roots: string[] = [];
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function tempWorkspace(): string {
    const root = mkdtempSync(join(tmpdir(), "keiko-h1-production-"));
    roots.push(root);
    return root;
  }

  function softDeadlineFs(advance: () => void): typeof nodeWorkspaceFs {
    const read = nodeWorkspaceFs.readFileBytes;
    if (read === undefined) throw new Error("fixture byte reader missing");
    let readCompleted!: () => void;
    const firstRead = new Promise<void>((resolve) => {
      readCompleted = resolve;
    });
    return {
      ...nodeWorkspaceFs,
      readFileBytes: async (...args): Promise<Uint8Array> => {
        const bytes = await read(...args);
        readCompleted();
        return bytes;
      },
      iterateDirectory: async function* (path): AsyncGenerator<WorkspaceDirEntry> {
        for (const entry of nodeWorkspaceFs.readDir(path)) {
          yield entry;
          if (entry.name === "a.ts") {
            await firstRead;
            await new Promise<void>((resolve) => setImmediate(resolve));
            advance();
          }
        }
      },
    };
  }

  function searchBody(overrides: Record<string, unknown> = {}): string {
    return JSON.stringify({
      action: "search",
      actionId: "search-1",
      idempotencyKey: "search-1",
      repositoryRequest: {
        kind: "search",
        mode: "literal",
        query: "parseConfig",
        caseSensitive: false,
        includeGlobs: [],
        excludeGlobs: [],
        maxResults: 50,
        ...overrides,
      },
    });
  }

  function readBody(path: string): string {
    return JSON.stringify({
      action: "search",
      actionId: "search-1",
      idempotencyKey: "search-1",
      repositoryRequest: { kind: "read", path, startLine: 1, endLine: 1, maxBytes: 4096 },
    });
  }

  function searchFacade(input: {
    readonly workspaceRoot: string;
    readonly resolveWorkspaceRootAccess: () => WorkspaceRootAccess | undefined;
    readonly authorityExpiresAt?: string;
    readonly activityLog?: { write: (event: ServerLogEvent) => void };
    readonly repositorySemanticSearch?: {
      readonly current: RepositorySemanticSearchResolver | undefined;
    };
    readonly diagnostics?: ProductionManagedWorktreeToolInput["diagnostics"];
  }): ReturnType<typeof createProductionManagedWorktreeToolFacade> {
    return createProductionManagedWorktreeToolFacade({
      authority: {
        revalidateCapabilityForMutation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
        resolveCapabilityForDelegation: () => ({
          ok: true as const,
          envelope: authorizedEnvelope(true),
        }),
      },
      authorityRef: { runId: "run-h1-search", envelopeDigest: DIGEST },
      workspaceRoot: input.workspaceRoot,
      resolveWorkspaceRootAccess: input.resolveWorkspaceRootAccess,
      authorityExpiresAt: input.authorityExpiresAt ?? "2099-01-01T00:00:00.000Z",
      effectiveMode: "autonomous-delivery",
      deploymentCeiling: "autonomous-delivery",
      liveFacts: () => ({
        ...FACTS,
        actionClasses: ["workspace-read", "workspace-write", "verification"],
      }),
      secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
      editorAgentClient: {
        action: () =>
          Promise.resolve({
            ok: false as const,
            error: { kind: "route" as const, code: "denied", message: "denied" },
          }),
      },
      invocationRegistry: createCodingToolInvocationRegistry(),
      verificationRunner: { runToReport: vi.fn() },
      onRuntimeEvent: vi.fn(),
      ...(input.activityLog === undefined ? {} : { activityLog: input.activityLog }),
      ...(input.repositorySemanticSearch === undefined
        ? {}
        : { repositorySemanticSearch: input.repositorySemanticSearch }),
      ...(input.diagnostics === undefined ? {} : { diagnostics: input.diagnostics }),
    });
  }

  it("returns a real bounded search result from a temp workspace through the actual production composition", async () => {
    const root = tempWorkspace();
    mkdirSync(join(root, "src"));
    writeFileSync(
      join(root, "src", "example.ts"),
      'const token = "private-credential-value";\nexport const parseConfig = true;\n',
    );
    const events: ServerLogEvent[] = [];
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task" as const,
        canonicalRoot: root,
        fs: nodeWorkspaceFs,
        repositoryRoot: root,
      }),
      activityLog: { write: (event): void => void events.push(event) },
    });

    const result = await facade.execute({ capability: "opaque-capability", body: searchBody() });

    expect(result).toMatchObject({ status: "completed" });
    const search = result as { search: { ok: true; hits: readonly unknown[] } };
    expect(search.search.ok).toBe(true);
    expect(search.search.hits[0]).toMatchObject({
      path: "src/example.ts",
      snippet: "export const parseConfig = true;",
    });
    expect(JSON.stringify(result)).not.toContain("private-credential-value");
    // Body-free evidence reaches the activity log through the real production path. "search" is
    // now a catalog-covered action (#3413 F8): its tool-catalog.* lifecycle pair wraps the H1
    // search handler's own started/settled pair, both threaded with this run's correlation id.
    // #4271: the bind line describes the handler this call selected, which is ready here; another
    // unavailable handler in the catalog no longer reports this completed search as unavailable.
    expect(events.map((event) => event.op)).toEqual([
      "tool-catalog.bind-ready",
      "tool-catalog.projection",
      "tool-catalog.invocation-started",
      "coding-repository-handler.started",
      "coding-repository-handler.settled",
      "coding-runtime.repository-rerank",
      "tool-catalog.invocation-settled",
    ]);
    for (const event of events) {
      if (event.op.startsWith("tool-catalog.")) expect(event.correlationId).toBe("run-h1-search");
    }
    expect(JSON.stringify(events)).not.toContain("parseConfig");
  });

  // #3416: the governed rerank sits ABOVE the H1 handler. Every case below asserts the same two
  // things the operator relies on -- the order they actually got, and a disclosure that says how it
  // was produced -- and that a rerank which cannot happen is never an error.
  type IndexMatches = ReturnType<NonNullable<RepositorySemanticSearchLease["provider"]>["search"]>;

  function semanticSlot(provider: { search: (input: unknown) => IndexMatches } | undefined): {
    readonly slot: { readonly current: RepositorySemanticSearchResolver | undefined };
    readonly closed: () => number;
  } {
    let closes = 0;
    const resolve: RepositorySemanticSearchResolver = () => ({
      ...(provider === undefined
        ? { provider: undefined }
        : { provider: { name: "test-index", search: provider.search } }),
      indexIdentityDigest: "b".repeat(64),
      close: (): void => {
        closes += 1;
      },
    });
    return { slot: { current: resolve }, closed: (): number => closes };
  }

  it("settles retained lexical hits before the catalog kill and skips optional reranking", async () => {
    const root = tempWorkspace();
    writeFileSync(join(root, "a.ts"), "export const parseConfig = 'early';");
    writeFileSync(join(root, "z.ts"), "export const parseConfig = 'late';");
    let elapsed = 0;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => elapsed);
    const provider = vi.fn(() => Promise.resolve([]));
    const bound = semanticSlot({ search: provider });
    const events: ServerLogEvent[] = [];
    const fs = softDeadlineFs(() => {
      elapsed = GOVERNED_WORKSPACE_SCAN_TOOL_MAX_DURATION_MS - 1_500;
    });
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task",
        canonicalRoot: root,
        repositoryRoot: root,
        fs,
      }),
      repositorySemanticSearch: bound.slot,
      activityLog: { write: (event): void => void events.push(event) },
    });
    try {
      const result = await facade.execute({ capability: "opaque-capability", body: searchBody() });
      expect(result).toMatchObject({
        status: "completed",
        search: {
          hits: [{ path: "a.ts" }],
          truncationReasons: ["time-limit"],
          provenance: { ranking: "lexical", fallbackReason: "budget-exhausted" },
        },
      });
      expect(provider).not.toHaveBeenCalled();
      expect(
        events.find((event) => event.op === "tool-catalog.invocation-settled")?.extra,
      ).toMatchObject({
        status: "completed",
      });
      expect(
        events.find((event) => event.op === "coding-runtime.repository-rerank")?.extra,
      ).toMatchObject({
        fallbackReason: "budget-exhausted",
        lexicalHits: 1,
      });
    } finally {
      clock.mockRestore();
    }
  });

  function twoMatchingFiles(): string {
    const root = tempWorkspace();
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "export const parseConfig = 1;\n");
    writeFileSync(join(root, "src", "b.ts"), "export const parseConfig = 2;\n");
    return root;
  }

  function accessFor(root: string): () => WorkspaceRootAccess {
    return () => ({
      kind: "managed-task" as const,
      canonicalRoot: root,
      fs: nodeWorkspaceFs,
      repositoryRoot: root,
    });
  }

  async function searchWith(
    root: string,
    slot?: { readonly current: RepositorySemanticSearchResolver | undefined },
    events?: ServerLogEvent[],
  ): Promise<{
    readonly ok: true;
    readonly hits: readonly { readonly path: string }[];
    readonly provenance: unknown;
  }> {
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: accessFor(root),
      ...(slot === undefined ? {} : { repositorySemanticSearch: slot }),
      ...(events === undefined
        ? {}
        : { activityLog: { write: (event): void => void events.push(event) } }),
    });
    const result = await facade.execute({ capability: "opaque-capability", body: searchBody() });
    return (
      result as { search: { ok: true; hits: readonly { path: string }[]; provenance: unknown } }
    ).search;
  }

  it("says the capability was not offered when this server bound no index", async () => {
    const search = await searchWith(twoMatchingFiles());
    expect(search.provenance).toMatchObject({
      ranking: "lexical",
      rerankedHits: 0,
      fallbackReason: "capability-not-offered",
      indexIdentityDigest: null,
    });
    expect(search.hits.map((hit) => hit.path)).toEqual(["src/a.ts", "src/b.ts"]);
  });

  it.each([
    ["provider-absent", undefined, (): IndexMatches => Promise.resolve([])],
    ["pod-no-fresh-candidates", "present", (): IndexMatches => Promise.resolve([])],
    [
      "pod-query-failed",
      "present",
      (): IndexMatches => Promise.reject(new Error("index unreachable")),
    ],
  ] as const)("keeps the lexical order and discloses %s", async (reason, present, search) => {
    const bound = semanticSlot(present === undefined ? undefined : { search });
    const result = await searchWith(twoMatchingFiles(), bound.slot);
    expect(result.provenance).toMatchObject({
      ranking: "lexical",
      rerankedHits: 0,
      fallbackReason: reason,
    });
    expect(result.hits.map((hit) => hit.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(bound.closed()).toBe(1);
  });

  // PR #3452 review (owner): `pod-query-failed` is the only fallback reason that means a THROWN
  // failure rather than a clean absence of capability. Reporting it like the benign ones left an
  // operator unable to tell a broken index from an unconfigured one, so the evidence is asserted
  // here -- and it stays body-free.
  it("records the failure's evidence when the index query throws", async () => {
    const events: ServerLogEvent[] = [];
    const records: { readonly operation: string }[] = [];
    const bound = semanticSlot({
      search: (): IndexMatches => Promise.reject(new Error("index unreachable")),
    });
    const root = twoMatchingFiles();
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: accessFor(root),
      repositorySemanticSearch: bound.slot,
      activityLog: { write: (event): void => void events.push(event) },
      diagnostics: { record: (record): void => void records.push(record) },
    });

    const result = await facade.execute({ capability: "opaque-capability", body: searchBody() });

    expect(result).toMatchObject({
      status: "completed",
      search: { provenance: { ranking: "lexical", fallbackReason: "pod-query-failed" } },
    });
    const failure = events.find(
      (event) => event.op === "coding-runtime.repository-rerank" && event.level === "warn",
    );
    expect(failure?.errorKind).toBe("unavailable");
    expect(failure?.extra).toMatchObject({ reason: "pod-query-failed" });
    expect(Array.isArray((failure?.extra as { frames?: unknown }).frames)).toBe(true);
    expect(records.map((record) => record.operation)).toContain("coding-runtime.repository-rerank");
    expect(JSON.stringify(failure)).not.toContain("index unreachable");
    expect(JSON.stringify(failure)).not.toContain("parseConfig");
  });

  // PR #3452 review: an index can answer with paths this result cannot attribute to any hit (stale or
  // unknown). The delivered order is then fully lexical, and saying "hybrid" would misreport it.
  it("discloses a lexical order when the index places no hit", async () => {
    const bound = semanticSlot({
      search: (): IndexMatches => Promise.resolve([{ scopePath: "src/gone.ts", score: 0.9 }]),
    });
    const search = await searchWith(twoMatchingFiles(), bound.slot);

    expect(search.provenance).toMatchObject({
      ranking: "lexical",
      rerankedHits: 0,
      fallbackReason: "pod-no-fresh-candidates",
    });
    expect(search.hits.map((hit) => hit.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(bound.closed()).toBe(1);
  });

  // A cancelled request is terminal (ADR-0175): no fallback order, no published result, no failure
  // evidence -- the abort is the caller's own decision, not a defect of the index.
  // PR #3452 review: an abort is the caller's own decision, not a defect of the index. The governed
  // facade discards a cancelled call's payload either way, so the observable difference is the
  // EVIDENCE: without the guard below, a cancelled request files a warn line and an operator
  // diagnostic for a failure that never happened.
  it("files no failure evidence when the index query is cancelled mid-flight", async () => {
    const controller = new AbortController();
    const events: ServerLogEvent[] = [];
    const records: { readonly operation: string }[] = [];
    const bound = semanticSlot({
      search: (): IndexMatches => {
        controller.abort();
        return Promise.reject(new Error("index unreachable"));
      },
    });
    const root = twoMatchingFiles();
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: accessFor(root),
      repositorySemanticSearch: bound.slot,
      activityLog: { write: (event): void => void events.push(event) },
      diagnostics: { record: (record): void => void records.push(record) },
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: searchBody(),
      signal: controller.signal,
    });

    expect(result).toMatchObject({ status: "cancelled" });
    expect(events.filter((event) => event.op === "coding-runtime.repository-rerank")).toHaveLength(
      0,
    );
    expect(records).toHaveLength(0);
    expect(bound.closed()).toBe(1);
  });

  it("reorders the hits the index placed and discloses which index answered", async () => {
    const bound = semanticSlot({
      search: () => Promise.resolve([{ scopePath: "src/b.ts", score: 0.9 }]),
    });
    const events: ServerLogEvent[] = [];
    const search = await searchWith(twoMatchingFiles(), bound.slot, events);

    expect(search.hits.map((hit) => hit.path)).toEqual(["src/b.ts", "src/a.ts"]);
    expect(search.provenance).toMatchObject({
      ranking: "hybrid",
      indexIdentityDigest: "b".repeat(64),
      indexFreshness: "fresh",
      rerankedHits: 1,
      lexicalHits: 1,
    });
    expect(bound.closed()).toBe(1);

    // The line the operator's support bundle carries: counts and labels, never the query, a path or
    // a snippet.
    const rerank = events.find((event) => event.op === "coding-runtime.repository-rerank");
    expect(rerank?.correlationId).toBe("run-h1-search");
    expect(JSON.stringify(rerank)).not.toContain("parseConfig");
    expect(JSON.stringify(rerank)).not.toContain("src/b.ts");
    const persisted = expectActivityLogProof(
      "coding-runtime.repository-rerank.emitted-line",
      formatActivityLogProofLine(rerank ?? {}),
    );
    expect(persisted).toMatchObject({
      runId: "run-h1-search",
      ranking: "hybrid",
      indexFreshness: "fresh",
      rerankedHits: 1,
      lexicalHits: 1,
    });
  });

  it("denies a workspace-denylisted path as a completed domain outcome, never invented coverage", async () => {
    const root = tempWorkspace();
    writeFileSync(join(root, ".env"), "SECRET=sentinel-value\n");
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task" as const,
        canonicalRoot: root,
        fs: nodeWorkspaceFs,
        repositoryRoot: root,
      }),
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: readBody(".env"),
    });

    expect(result).toMatchObject({
      status: "completed",
      search: { ok: false, reason: "scope-denied" },
    });
  });

  // The search a Windows run uses in place of OpenCode's grep and glob.
  it("never returns a hit from .env or from the project's .keiko folder", async () => {
    const root = tempWorkspace();
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, ".keiko"));
    for (const path of [".env", join(".keiko", "settings.json"), join("src", "app.ts")])
      writeFileSync(join(root, path), "const parseConfig = 'sentinel';\n");
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task" as const,
        canonicalRoot: root,
        fs: nodeWorkspaceFs,
        repositoryRoot: root,
      }),
    });

    const result = await facade.execute({ capability: "opaque-capability", body: searchBody() });

    expect(result).toMatchObject({ status: "completed", search: { ok: true } });
    const text = JSON.stringify(result);
    expect(text).toContain("src/app.ts");
    expect(text).not.toContain(".env");
    expect(text).not.toContain(".keiko");
  });

  it("reports a result-limit truncation instead of inventing exhaustive coverage", async () => {
    const root = tempWorkspace();
    mkdirSync(join(root, "src"));
    for (const name of ["one.ts", "two.ts", "three.ts"]) {
      writeFileSync(join(root, "src", name), "export const truncationProbe = true;\n");
    }
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task" as const,
        canonicalRoot: root,
        fs: nodeWorkspaceFs,
        repositoryRoot: root,
      }),
    });

    const result = await facade.execute({
      capability: "opaque-capability",
      body: searchBody({ query: "truncationProbe", maxResults: 2 }),
    });

    const search = result as {
      search: { ok: true; hits: readonly unknown[]; truncationReasons: readonly string[] };
    };
    expect(search.search.ok).toBe(true);
    expect(search.search.hits).toHaveLength(2);
    expect(search.search.truncationReasons).toContain("result-limit");
  });

  it("fails closed when authority resolves live at admission but is revoked before the handler binds", async () => {
    const root = tempWorkspace();
    let calls = 0;
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: (): WorkspaceRootAccess | undefined => {
        calls += 1;
        return calls === 1
          ? {
              kind: "managed-task" as const,
              canonicalRoot: root,
              fs: nodeWorkspaceFs,
              repositoryRoot: root,
            }
          : undefined;
      },
    });

    await expect(
      facade.execute({ capability: "opaque-capability", body: searchBody() }),
    ).resolves.toMatchObject({ status: "failed", reasonCode: "capability-backend-unavailable" });
  });

  it("fails closed with a distinct reason when the run's authority already expired", async () => {
    const root = tempWorkspace();
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task" as const,
        canonicalRoot: root,
        fs: nodeWorkspaceFs,
        repositoryRoot: root,
      }),
      authorityExpiresAt: "2000-01-01T00:00:00.000Z",
    });

    await expect(
      facade.execute({ capability: "opaque-capability", body: searchBody() }),
    ).resolves.toMatchObject({ status: "failed", reasonCode: "search-authority-revoked" });
  });

  it("cancels an already-aborted search before the workspace is ever touched", async () => {
    const root = tempWorkspace();
    const facade = searchFacade({
      workspaceRoot: root,
      resolveWorkspaceRootAccess: () => ({
        kind: "managed-task" as const,
        canonicalRoot: root,
        fs: nodeWorkspaceFs,
        repositoryRoot: root,
      }),
    });
    const controller = new AbortController();
    controller.abort();

    await expect(
      facade.execute({
        capability: "opaque-capability",
        body: searchBody(),
        signal: controller.signal,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
  });
});

// #3414-AC9: optional research/skill/child-agent tools must be absent from what the model is told
// exists when their real handler/readiness/policy prerequisite is unavailable, not merely denied
// at call time. These pin `deriveOptionalToolAvailability`'s real, non-fake per-run signal against
// the same fields the production dispatch ports already key off (`buildEgressAuthority`'s live
// #2387 grant check, `auxiliaryPorts`' skill catalog, and the child-agent model resolution
// comment), rather than a second, parallel policy source.
describe("deriveOptionalToolAvailability (#3414-AC9)", () => {
  const runId = "run-availability-1";

  function emptySkillCatalog(): SkillCatalog {
    return createServerApprovedSkillCatalog([]);
  }

  it("marks research and child-agent unavailable, and skill available from the server default catalog, when nothing else is wired", () => {
    // No explicit skillCatalog falls back to `createServerApprovedSkillCatalog()` -- the same
    // default `auxiliaryPorts` itself falls back to -- which is non-empty, so `keiko_skill` is
    // available by default; research and child-agent have no such non-empty default.
    const unavailable = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
    });
    expect(unavailable).toEqual(new Set(["keiko_research_fetch", "keiko_child_agent"]));
  });

  it("offers research only when its configured approval-capable handler is bound", () => {
    const registry = createResearchGrantRegistry();
    const wired = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      researchGrantRegistry: registry,
      gatewayEgress: () => ({ noProxy: [] }),
      requestResearchApproval: () => undefined,
    });
    expect(wired.has("keiko_research_fetch")).toBe(false);

    // A registry and egress transport without the callback that opens the approval loop cannot
    // serve the first ungranted request, so the tool stays hidden.
    const noApprovalPath = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      researchGrantRegistry: registry,
      gatewayEgress: () => ({ noProxy: [] }),
    });
    expect(noApprovalPath.has("keiko_research_fetch")).toBe(true);

    // A bound gateway getter that currently resolves no transport remains unavailable.
    const noEgress = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      researchGrantRegistry: registry,
      gatewayEgress: () => undefined,
      requestResearchApproval: () => undefined,
    });
    expect(noEgress.has("keiko_research_fetch")).toBe(true);

    const events: ServerLogEvent[] = [];
    const throwingConfig = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      researchGrantRegistry: registry,
      gatewayEgress: () => {
        throw new Error("private configuration failure");
      },
      requestResearchApproval: () => undefined,
      activityLog: { write: (event): void => void events.push(event) },
    });
    expect(throwingConfig.has("keiko_research_fetch")).toBe(true);
    expect(events).toHaveLength(1);
    const event = events[0];
    expect(event).toBeDefined();
    if (event === undefined) return;
    const extra = event.extra ?? {};
    expect(event.op).toBe("coding-runtime.tool-availability.failed");
    expect(event.correlationId).toBe(runId);
    expect(event.errorKind).toBe("internal");
    expect(extra.runId).toBe(runId);
    expect(extra.optionalTool).toBe("keiko_research_fetch");
    expect(extra.stage).toBe("research-egress-config");
    expect(extra.reason).toBe("configuration-resolution-failed");
    expect(Array.isArray(extra.frames)).toBe(true);
    expect(extra.causeChain).toEqual([]);
    expect(JSON.stringify(events)).not.toContain("private configuration failure");
  });

  // #3417: both skill tools are absent together unless an approved skill could actually run for
  // this run: enabled, compatible with the bound profile, and of a category the port handles.
  it("marks the skill tools available only when an approved skill could run", () => {
    const empty = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      skillCatalog: emptySkillCatalog(),
    });
    expect(empty.has("keiko_skill")).toBe(true);
    expect(empty.has("keiko_skill_discover")).toBe(true);
    for (const unready of [
      { category: "public-research" as const, capabilities: ["keiko.research.fetch"] },
      { enabled: false },
      { compatibility: { profile: "opencode", minVersion: 2, maxVersion: 2 } },
    ]) {
      const unavailable = deriveOptionalToolAvailability({
        authorityRef: { runId, envelopeDigest: DIGEST },
        skillCatalog: createServerApprovedSkillCatalog([
          {
            skillId: "skl_demo@1",
            implicitAllowed: false,
            category: "repository-analysis",
            capabilities: ["keiko.workspace.read"],
            compatibility: { profile: "opencode", minVersion: 1, maxVersion: 1 },
            ...unready,
          },
        ]),
      });
      expect(unavailable.has("keiko_skill")).toBe(true);
      expect(unavailable.has("keiko_skill_discover")).toBe(true);
    }

    const nonEmpty = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      skillCatalog: createServerApprovedSkillCatalog([
        {
          skillId: "skl_demo@1",
          implicitAllowed: false,
          category: "repository-analysis",
          capabilities: ["keiko.workspace.read"],
          compatibility: { profile: "opencode", minVersion: 1, maxVersion: 1 },
        },
      ]),
    });
    expect(nonEmpty.has("keiko_skill")).toBe(false);
    expect(nonEmpty.has("keiko_skill_discover")).toBe(false);
  });

  it("marks child-agent available only when the configured model resolves through the factory", () => {
    const noModel = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      childModelPortFactory: () => undefined,
    });
    expect(noModel.has("keiko_child_agent")).toBe(true);

    const emptyModelId = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      modelId: "",
      childModelPortFactory: () => undefined,
    });
    expect(emptyModelId.has("keiko_child_agent")).toBe(true);

    const noFactory = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      modelId: "coding-safe-model",
    });
    expect(noFactory.has("keiko_child_agent")).toBe(true);

    const unresolved = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      modelId: "coding-safe-model",
      childModelPortFactory: () => undefined,
    });
    expect(unresolved.has("keiko_child_agent")).toBe(true);

    const resolvable = deriveOptionalToolAvailability({
      authorityRef: { runId, envelopeDigest: DIGEST },
      modelId: "coding-safe-model",
      childModelPortFactory: () => ({
        call: (): Promise<never> => Promise.reject(new Error("unused test model")),
      }),
    });
    expect(resolvable.has("keiko_child_agent")).toBe(false);
  });

  it("removes child-agent readiness when the run's model stops resolving", () => {
    const model = {
      call: (): Promise<never> => Promise.reject(new Error("unused test model")),
    };
    let current: typeof model | undefined = model;
    const factory = vi.fn(() => current);
    const childModel = resolveChildModelForRun({
      authorityRef: { runId, envelopeDigest: DIGEST },
      modelId: "coding-safe-model",
      childModelPortFactory: factory,
    });

    expect(
      deriveOptionalToolAvailability({
        authorityRef: { runId, envelopeDigest: DIGEST },
        ...childModel,
      }).has("keiko_child_agent"),
    ).toBe(false);
    current = undefined;
    expect(
      deriveOptionalToolAvailability({
        authorityRef: { runId, envelopeDigest: DIGEST },
        ...childModel,
      }).has("keiko_child_agent"),
    ).toBe(true);
    expect(childModel.childModelPortFactory?.("other-model")).toBeUndefined();
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it("uses rotated child-model provider state at dispatch", () => {
    const first = {
      call: (): Promise<never> => Promise.reject(new Error("unused first test model")),
    };
    const rotated = {
      call: (): Promise<never> => Promise.reject(new Error("unused rotated test model")),
    };
    let current = first;
    const factory = vi.fn(() => current);
    const childModel = resolveChildModelForRun({
      authorityRef: { runId, envelopeDigest: DIGEST },
      modelId: "coding-safe-model",
      childModelPortFactory: factory,
    });

    expect(childModel.childModelPortFactory?.("coding-safe-model")).toBe(first);
    current = rotated;
    expect(childModel.childModelPortFactory?.("coding-safe-model")).toBe(rotated);
    expect(factory).toHaveBeenCalledTimes(3);
  });

  it("fails child-model resolution closed with body-free activity evidence", () => {
    const events: ServerLogEvent[] = [];
    const childModel = resolveChildModelForRun({
      authorityRef: { runId, envelopeDigest: DIGEST },
      modelId: "coding-safe-model",
      childModelPortFactory: () => {
        // A real thrown failure here often chains a lower-level cause (a rejected fetch, a parse
        // error); carrying one keeps this fixture representative and gives the proof below a
        // non-empty `causeChain` to assert on.
        throw new Error("private child configuration failure", {
          cause: new Error("private child configuration cause"),
        });
      },
      activityLog: { write: (event): void => void events.push(event) },
    });

    expect(childModel).toEqual({});
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      op: "coding-runtime.tool-availability.failed",
      correlationId: runId,
      errorKind: "internal",
      extra: {
        runId,
        optionalTool: "keiko_child_agent",
        stage: "child-model-resolution",
        reason: "configuration-resolution-failed",
      },
    });
    expect(JSON.stringify(events)).not.toContain("private child configuration failure");
    expect(JSON.stringify(events)).not.toContain("private child configuration cause");
    const persisted = expectActivityLogProof(
      "coding-runtime.tool-availability.failed.emitted-line",
      formatActivityLogProofLine(events[0] ?? {}),
    );
    expect(persisted).toMatchObject({
      runId,
      optionalTool: "keiko_child_agent",
      stage: "child-model-resolution",
      reason: "configuration-resolution-failed",
    });
  });
});

function verificationReport(overallStatus: VerificationStatus): VerificationReport {
  return {
    workspaceRoot: "/managed/worktree",
    results:
      overallStatus === "passed"
        ? [
            {
              kind: "test",
              scriptName: "test",
              command: "npm",
              args: ["test"],
              status: "passed",
              exitCode: 0,
              signal: null,
              durationMs: 2,
              truncated: false,
              redacted: true,
              outputSummary: "command completed",
              appliedLimits: [],
            },
          ]
        : [],
    overallStatus,
    startedAtMs: 1,
    durationMs: 2,
    counts: {
      passed: overallStatus === "passed" ? 1 : 0,
      failed: 0,
      skipped: 0,
      denied: 0,
      "timed-out": 0,
      cancelled: 0,
      "resource-exceeded": 0,
    },
  };
}

// A run whose first step ran to a red end and whose second step was then cancelled: the orchestrator
// reports it as cancelled, its run-level flag winning (PR #3452 review).
function cancelledAfterRed(
  stepStatus: "failed" | "timed-out" | "resource-exceeded",
): VerificationReport {
  const failed = failedVerificationReport();
  const [template] = failed.results;
  if (template === undefined) throw new TypeError("fixture result missing");
  return {
    ...failed,
    overallStatus: "cancelled",
    results: [
      { ...template, status: stepStatus },
      {
        ...template,
        kind: "lint",
        scriptName: "lint",
        args: ["run", "lint"],
        status: "cancelled",
        exitCode: null,
        locations: undefined,
      },
    ],
  };
}

function executeVerification(
  facade: ReturnType<typeof verificationFacade>,
  actionId: string,
): ReturnType<ReturnType<typeof verificationFacade>["execute"]> {
  return facade.execute({
    capability: "opaque-capability",
    body: JSON.stringify({
      action: "verification",
      actionId,
      idempotencyKey: `${actionId}-key`,
      verifierId: "test",
    }),
  });
}

function failedVerificationReport(): VerificationReport {
  return {
    ...verificationReport("failed"),
    results: [
      {
        kind: "test",
        scriptName: "test",
        command: "npm",
        args: ["run", "test"],
        status: "failed",
        exitCode: 1,
        signal: null,
        durationMs: 2,
        truncated: false,
        redacted: true,
        outputSummary: "command output captured (320 bytes) and omitted from summary",
        appliedLimits: [],
        locations: [
          {
            file: "ci/numerical-stability.test.js",
            line: 19,
            column: 5,
            message: "expected the stable average to remain finite",
          },
          {
            file: "/managed/worktree/private/customer.test.js",
            line: 1,
            message: "PRIVATE_FAILURE_CANARY",
          },
        ],
      },
    ],
    counts: {
      ...verificationReport("failed").counts,
      failed: 1,
    },
  };
}

// Feed actual native shell history into the production settlement and its run ledger. No test
// constructs a target digest or derives it from the command.
function completedShell(
  callId: string,
  command: string,
  exit: number,
  workdir?: string,
  windows = false,
): CodingToolNativeSettlementInput {
  const projection = createOpenCodeV2HistoryProjection({
    runId: "run-verification-3",
    activityLog: undefined,
    toolProfile: windows ? "direct" : "native",
    windowsShell: windows,
  });
  const state = {
    status: "completed",
    input: { command, workdir },
    content: [{ type: "text", text: "output" }],
    metadata: { status: "completed", truncated: false, exit },
  };
  const history = [
    { id: "msg_user", type: "user", time: { created: 1 }, text: "Check" },
    {
      id: "msg_assistant",
      type: "assistant",
      time: { created: 2 },
      content: [{ type: "tool", id: callId, name: "shell", time: { created: 2 }, state }],
    },
  ];
  const signal = projection
    .project("ses_shell", history, undefined)
    .map((event) => projection.takeSignal(event))
    .find((candidate) => candidate?.kind === "tool");
  if (
    signal?.kind !== "tool" ||
    signal.messageId === undefined ||
    (signal.state !== "succeeded" && signal.state !== "failed")
  )
    throw new Error("Missing terminal native shell call");
  return { ...signal, messageId: signal.messageId, state: signal.state };
}

function nativeCheckSequence(
  windows = false,
  log: ServerLogEvent[] = [],
): {
  readonly ledger: CodingRuntimeRunEffortLedger;
  readonly runId: string;
  /** Settles the check. Only a run that a red result overtook may publish nothing. */
  readonly start: (command: string, workdir?: string) => (exit: number, shown?: boolean) => void;
} {
  const runId = "run-verification-3";
  const ledger = new CodingRuntimeRunEffortLedger();
  ledger.begin(runId);
  ledger.edit(runId);
  const events: CodingWorkbenchRuntimeEvent[] = [];
  const { nativeSettlement } = verificationFacade({
    toolProfile: windows ? "direct" : "native",
    windowsMappedShell: windows,
    records: [],
    events,
    verificationRevision: () => ledger.verificationRevision(runId),
    verificationAdmitted: () => ledger.verificationAdmitted(runId),
    runToReport: () => Promise.resolve(verificationReport("passed")),
    log,
  });
  const admitted = nativeSettlement?.verificationAdmitted;
  if (nativeSettlement === undefined || admitted === undefined) throw new Error("No settlement");
  let next = 0;
  const start = (command: string, workdir?: string): ((exit: number, shown?: boolean) => void) => {
    const callId = "call_shell_" + String(++next);
    const kind = openCodeNativeVerificationKind([command], windows);
    if (kind === undefined) throw new Error("Expected an admitted check");
    admitted({ messageId: "msg_assistant", callId }, kind, [command]);
    return (exit, shown = true) => {
      const cursor = events.length;
      const result = nativeSettlement.settled(
        completedShell(callId, command, exit, workdir, windows),
      );
      expect(result).toBe("counted");
      expect(events.length > cursor).toBe(shown);
      for (const event of events.slice(cursor)) {
        const summary = event.verificationSummary;
        if (summary === undefined || event.verificationTargetDigest === undefined)
          throw new Error("Missing native verification target");
        ledger.verification(
          event.runId,
          summary.status === "passed",
          event.verificationTargetDigest,
          event.verificationEditRevision,
          { check: summary.verifierId, failedCount: summary.failedCount },
        );
      }
      expect(JSON.stringify(events)).not.toContain(command);
    };
  };
  return { ledger, runId, start };
}

describe("native check scope through history, settlement and the run ledger", () => {
  // One order for the display and the commit proof (FU-1220-27.1): a passing run that was admitted
  // before a red result of the same check arrived may have read other files, so it answers nothing.
  it("keeps a red check red when an earlier admitted run of it passes late", () => {
    const log: ServerLogEvent[] = [];
    const { ledger, runId, start } = nativeCheckSequence(false, log);
    const early = start("npm test");
    start("npm test")(1);
    early(0, false);
    expect(ledger.failedCheck(runId)).toBeDefined();
    expect(log).toContainEqual(
      expect.objectContaining({
        op: "coding-runtime.verification",
        correlationId: runId,
        extra: expect.objectContaining({ state: "superseded", verifierId: "test" }) as unknown,
      }),
    );
    start("npm test")(0);
    expect(ledger.failedCheck(runId)).toBeUndefined();
  });

  it.each([
    ["npm.cmd run test", true],
    ["NPM.CMD run-script test", true],
    ["npm.cmd t", true],
    ["npm test", false],
    ["npm.cmd test -- test/a.js", false],
    ["npm.cmd run test:unit", false],
    ["pnpm.cmd test", false],
  ] as const)("tracks the full Windows npm.cmd test after %s", (command, replaces) => {
    const { ledger, runId, start } = nativeCheckSequence(true);
    start("npm.cmd test", "packages/web")(1);
    expect(ledger.failedCheck(runId)).toBeDefined();
    start(command, "packages/web")(0);
    expect(ledger.failedCheck(runId) === undefined).toBe(replaces);
  });

  it.each([
    ["npm test", "CI=1 npm test"],
    ["npm test", "CI=1 npm run test"],
    ["npm test", "env CI=true npm test"],
    ["npm run lint", "CI=1 npm run lint"],
    ["pnpm run typecheck", "env CI=1 pnpm run typecheck"],
    ["npm run build", "CI=true npm run build"],
    ["node --test", "CI=1 node --test"],
    ["npx vitest run", "env CI=1 npx vitest run"],
    ["cd app && npm test", "cd app && CI=1 npm test"],
    ["npm test -- test/a.js", "npm test -- test/a.js"],
  ])("replaces a failed %s with a pass of %s in the same folder", (failed, passed) => {
    const { ledger, runId, start } = nativeCheckSequence();
    start(failed, "packages/web")(1);
    expect(ledger.failedCheck(runId)).toBeDefined();
    start(passed, "packages/web")(0);
    expect(ledger.failedCheck(runId)).toBeUndefined();
    expect(ledger.needsVerification(runId)).toBe(false);
  });

  it.each([
    ["npm test", "CI=0 npm test"],
    ["npm test", "CI=1 npm test -- --coverage"],
    ["npm test -- test/a.js", "CI=1 npm test"],
    ["npm test", "NODE_ENV=production npm test"],
    ["npm test", "env CI=1 TEST_FILTER=unit npm test"],
    ["npm test", "npm test -- test/a.js"],
    ["npm test", "CI=1 npm run test:unit"],
    ["npm test", "npm test -- --testNamePattern=small"],
    ["npm test", "npm test --workspace lib"],
    ["npm test", "npm --prefix lib test"],
    ["npm test", "CI=1 pnpm test"],
    ["npm test", "npm run lint"],
    ["npm test", "npm test && npm run lint"],
    ["npm run check", "CI=1 npm test"],
    ["npm test -- test/a.js", "npm test -- test/b.js"],
    ["npm test -- --coverage", "CI=1 npm test"],
    ["npm run test:coverage", "npm test"],
    ["npx vitest run --coverage", "npx vitest run"],
    ["cd one && npm test", "cd two && CI=1 npm test"],
    ["npm test", "CI=1 npm test", "packages/other"],
  ])("keeps %s visible after a different scope passes (%s)", (failed, passed, folder?: string) => {
    const { ledger, runId, start } = nativeCheckSequence();
    start(failed, "packages/web")(1);
    const failure = ledger.failedCheckTarget(runId);
    expect(failure).toBeDefined();
    start(passed, folder ?? "packages/web")(0);
    expect(ledger.failedCheckTarget(runId)).toEqual(failure);
    expect(ledger.needsVerification(runId)).toBe(true);
  });

  it("keeps a current failure when an earlier admission finishes after a later edit", () => {
    const { ledger, runId, start } = nativeCheckSequence();
    const earlier = start("CI=1 npm test");
    ledger.edit(runId);
    start("CI=1 npm test")(1);
    earlier(0);
    expect(ledger.failedCheck(runId)).toEqual({ check: "test", failedCount: 1 });
    expect(ledger.needsVerification(runId)).toBe(true);
  });
});

// The minimal live-and-authorized verification wiring: authority granted, managed access proven,
// expiry decades away, so every refusal these tests observe comes from the run OUTCOME (or the
// thrown error) and never from a liveness or policy check.
// Run 10 of the Workbench engagement (2026-09-10). Verification was refused because the run had
// rewritten `package.json`, so the repository's ADR-0147 grant no longer covered the worktree's
// scripts. The tool handed the model the bare refusal, the model correctly reported the blocker and
// stopped, and no surface ever told the operator a decision was waiting on them.
//
// The tool now waits in place — the same shape a git-stage or commit proposal already waits in —
// announces the open decision so the run can report itself paused, and makes ONE further attempt
// once the decision lands. The second attempt is a whole attempt, not a bare `runToReport` retry:
// the candidate-verification ticket brackets each run.
describe("native verification publication through the production facade", () => {
  it.each(
    (["test", "typecheck", "lint", "build"] as const).flatMap((kind) => [
      {
        kind,
        exitCode: 0,
        state: "succeeded",
        status: "passed",
        passedCount: 1,
        failedCount: 0,
      } as const,
      {
        kind,
        exitCode: 1,
        state: "failed",
        status: "failed",
        passedCount: 0,
        failedCount: 1,
      } as const,
    ]),
  )("publishes admitted native $kind $status checks as valid runtime evidence", (result) => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const executed = vi.fn();
    const facade = verificationFacade({
      toolProfile: "native",
      verificationRevision: () => 3,
      verificationAdmitted: () => executed,
      records: [],
      events,
      runToReport: () => Promise.resolve(verificationReport("passed")),
    });
    const settlement = facade.nativeSettlement;
    if (settlement?.verificationAdmitted === undefined)
      throw new TypeError("native verification admission unavailable");
    const call = { messageId: "message-verification-1", callId: "tool-verification-1" };
    settlement.verificationAdmitted(call, result.kind);
    const outcome = {
      ...call,
      tool: "shell",
      state: result.state,
      exitCode: result.exitCode,
      exitStatusCheck: result.kind,
    };
    expect(settlement.settled(outcome)).toBe("counted");
    expect(executed).toHaveBeenCalledExactlyOnceWith(codingVerificationTargetDigest(result.kind));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      kind: "verification-summarized",
      verificationEditRevision: 3,
      verificationStatus: result.status,
      passedCount: result.passedCount,
      failedCount: result.failedCount,
      verificationSummary: { verifierId: result.kind, status: result.status },
    });
    expect(settlement.settled(outcome)).toBe("duplicate");
    expect(events).toHaveLength(1);
  });

  it("keeps native verification targets distinct across package scopes and credited checks", () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const executed = vi.fn();
    const { nativeSettlement } = verificationFacade({
      toolProfile: "native",
      verificationRevision: () => 3,
      verificationAdmitted: () => executed,
      records: [],
      events,
      runToReport: () => Promise.resolve(verificationReport("passed")),
    });
    if (!nativeSettlement?.verificationAdmitted) throw new Error("expected native verification");
    for (const [index, scope] of ["a", "b", "a"].entries()) {
      const call = {
        messageId: "message-verification-1",
        callId: "tool-verification-" + String(index),
      };
      nativeSettlement.verificationAdmitted(call, "test", ["npm test", "npm run lint"]);
      const input = {
        ...call,
        tool: "shell",
        state: index === 0 ? ("failed" as const) : ("succeeded" as const),
        exitCode: index === 0 ? 1 : 0,
        exitStatusCheck: "test" as const,
        ownWorkdir: true,
        checkScopeDigest: scope.repeat(64),
      };
      expect(nativeSettlement.settled(input)).toBe("counted");
    }
    const ids = events.map((e) => e.verificationTargetDigest);
    expect(events.map((e) => e.verificationSummary?.verifierId)).toEqual([
      "test",
      "test",
      "lint",
      "test",
      "lint",
    ]);
    expect(ids[0]).not.toBe(ids[1]);
    expect(ids[0]).toBe(ids[3]);
    expect(ids[2]).not.toBe(ids[4]);
    expect(new Set(ids).size).toBe(4);
    expect(executed.mock.calls).toEqual(ids.map((id) => [id]));
    expect(JSON.stringify(events)).not.toContain("a".repeat(64));
  });

  // The run's shell and Keiko's own check can run the same project script. Then the later result
  // answers the earlier one, whoever ran it. Everything narrower, elsewhere or rewritten does not.
  describe("one project script, run by Keiko's own check and by the run's shell", () => {
    interface CheckedRun {
      readonly ledger: CodingRuntimeRunEffortLedger;
      readonly log: ServerLogEvent[];
      readonly events: CodingWorkbenchRuntimeEvent[];
      readonly root: string;
      governed(status: "passed" | "failed"): Promise<void>;
      shell(command: string, exitCode: number, workdir?: string): void;
      edit(path?: string): void;
      scripts(scripts: Readonly<Record<string, string>>): void;
    }

    const folders: string[] = [];
    afterEach(() => {
      for (const root of folders.splice(0)) rmSync(root, { recursive: true, force: true });
    });

    function checkedRun(
      before?: (root: string) => void,
      atStart: Readonly<Record<string, string>> = {
        test: "node --test",
        lint: "eslint .",
        check: "npm test",
      },
      completedScriptNames?: readonly string[],
    ): CheckedRun {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-shared-check-")));
      folders.push(root);
      before?.(root);
      const scripts = (table: Readonly<Record<string, string>>): void => {
        writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: table }));
      };
      scripts(atStart);
      const ledger = new CodingRuntimeRunEffortLedger();
      ledger.begin("run-1");
      const log: ServerLogEvent[] = [];
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const seen = (event: CodingWorkbenchRuntimeEvent): void => {
        const passed = event.verificationStatus === "passed";
        ledger.verification(
          "run-1",
          passed,
          event.verificationTargetDigest,
          event.verificationEditRevision,
          passed ? undefined : { check: "test", failedCount: 1 },
        );
      };
      let status: "passed" | "failed" = "failed";
      let calls = 0;
      const facade = verificationFacade({
        toolProfile: "native",
        workspaceRoot: root,
        verificationRevision: () => ledger.verificationRevision("run-1"),
        verificationAdmitted: () => ledger.verificationAdmitted("run-1"),
        records: [],
        log,
        events,
        runToReport: () => {
          const report = verificationReport("passed");
          return Promise.resolve({
            ...report,
            overallStatus: status,
            results: report.results.map((result) => ({ ...result, status, completedScriptNames })),
            counts: {
              ...report.counts,
              passed: status === "passed" ? 1 : 0,
              failed: status === "passed" ? 0 : 1,
            },
          });
        },
      });
      const settlement = facade.nativeSettlement;
      return {
        ledger,
        log,
        events,
        root,
        scripts,
        governed: async (next): Promise<void> => {
          status = next;
          calls += 1;
          const id = `governed-${String(calls)}`;
          await facade.execute({
            capability: "runtime-capability",
            body: JSON.stringify({
              action: "verification",
              verifierId: "test",
              actionId: id,
              idempotencyKey: id,
            }),
          });
          const event = events.at(-1);
          if (event === undefined) throw new Error("the governed check published nothing");
          seen(event);
        },
        shell: (command, exitCode, workdir): void => {
          calls += 1;
          const call = { messageId: "message-1", callId: `shell-${String(calls)}` };
          const admittedKind = openCodeNativeVerificationKind([command]) ?? "test";
          settlement?.verificationAdmitted?.(call, admittedKind, [command]);
          const before = events.length;
          const kind = openCodeNativeVerificationKind([command]);
          settlement?.settled({
            ...call,
            tool: "shell",
            state: "succeeded",
            exitCode,
            ...(kind === undefined
              ? {}
              : {
                  exitStatusCheck: kind,
                  checkScopeDigest: openCodeNativeCheckDigest(command, workdir ?? "."),
                }),
            ...(workdir === undefined ? {} : { ownWorkdir: true, workdir }),
          });
          for (const event of events.slice(before)) seen(event);
        },
        edit: (path = "src/index.ts"): void => {
          ledger.edit("run-1", [path]);
        },
      };
    }

    it.each(["npm test", "npm run test", "CI=1 npm test", "pnpm test", "yarn run test"])(
      "answers Keiko's failed check with a passing %s after the edit",
      async (command) => {
        const run = checkedRun();
        await run.governed("failed");
        run.edit();
        expect(run.ledger.needsVerification("run-1")).toBe(true);
        run.shell(command, 0);
        expect(run.ledger.needsVerification("run-1")).toBe(false);
        expect(
          run.log.filter((event) => event.op === "coding-runtime.verification").at(-1)?.extra,
        ).toMatchObject({ state: "shared-target", verifierId: "test" });
      },
    );

    it("answers a failed shell check with Keiko's own check after the edit", async () => {
      const run = checkedRun();
      run.shell("npm test", 1);
      run.edit();
      await run.governed("passed");
      expect(run.ledger.needsVerification("run-1")).toBe(false);
    });

    it("takes a failing shell call for the same check too", async () => {
      const run = checkedRun();
      run.edit();
      await run.governed("passed");
      run.shell("npm test", 1);
      expect(run.ledger.needsVerification("run-1")).toBe(true);
      expect(run.ledger.failedCheck("run-1")).toEqual({ check: "test", failedCount: 1 });
    });

    it.each([
      ["another command deciding the status", "npm test || true"],
      ["a second command after it", "npm test; echo ok"],
      ["a pipe", "npm test | tail -5"],
      ["the background", "npm test &"],
      ["a filter", "npm test -- src/one.test.ts"],
      ["an option", "npm test --if-present"],
      ["another workspace", "npm test --workspace packages/a"],
      ["another package", "npm --prefix packages/a test"],
      ["another folder of the line", "cd packages/a && npm test"],
      ["an environment setting", "NODE_OPTIONS=--test-only npm test"],
      ["the runner itself", "node --test"],
      ["a script that chains it", "npm run check"],
      ["another kind", "npm run lint"],
      ["Bun's own runner", "bun test"],
    ])("keeps Keiko's failed check open after a passing line with %s", async (_what, command) => {
      const run = checkedRun();
      await run.governed("failed");
      run.edit();
      run.shell(command, 0);
      expect(run.ledger.needsVerification("run-1")).toBe(true);
      expect(run.log.map((event) => event.extra)).not.toContainEqual(
        expect.objectContaining({ state: "shared-target", verifierId: "test" }),
      );
    });

    it("keeps Keiko's failed check open after a pass in a working directory of its own", async () => {
      const run = checkedRun();
      await run.governed("failed");
      run.edit();
      run.shell("npm test", 0, "packages/a");
      expect(run.ledger.needsVerification("run-1")).toBe(true);
    });

    it.each(["governed", "shell"] as const)(
      "closes the failed %s check with a later pass of the rewritten script",
      async (first) => {
        const run = checkedRun();
        if (first === "governed") await run.governed("failed");
        else run.shell("npm test", 1);
        run.scripts({ test: "true" });
        run.edit("package.json");
        if (first === "governed") run.shell("npm test", 0);
        else await run.governed("passed");
        expect(run.ledger.needsVerification("run-1")).toBe(false);
      },
    );

    // #4931: the run repaired its own script. The old failure had an identity that followed the
    // script's content, so no later result could answer it and the run stayed unverified for good.
    it.each(["failed", "passed"] as const)(
      "leaves nothing open after Keiko's check %s, the shell failed and the script was repaired",
      async (governed) => {
        const run = checkedRun();
        await run.governed(governed);
        run.shell("npm test", 1);
        run.scripts({ test: "node --test test" });
        run.edit("package.json");
        expect(run.ledger.needsVerification("run-1")).toBe(true);
        run.shell("npm test", 0);
        expect(run.ledger.needsVerification("run-1")).toBe(false);
      },
    );

    // FU-1223-03.2: a run that rewrote the script it is checked with read "Tests passed" like any other.
    describe("says when the script of the check changed during the run", () => {
      const summaries = (run: CheckedRun): readonly unknown[] =>
        run.events.map((event) => event.verificationSummary?.scriptChanged);
      const scriptLines = (run: CheckedRun): readonly unknown[] =>
        run.log
          .filter((event) => event.op === "coding-runtime.verification")
          .filter(({ extra }) => String(extra?.state).startsWith("script-"))
          .map(({ correlationId, extra }) => [correlationId, extra?.state, extra?.verifierId]);
      const nested = (run: CheckedRun, folder: string, test: string): void => {
        mkdirSync(join(run.root, folder), { recursive: true });
        writeFileSync(
          join(run.root, folder, "package.json"),
          JSON.stringify({ scripts: { test } }),
        );
      };

      it.each(["governed", "shell"] as const)("on the %s check", async (path) => {
        const run = checkedRun();
        const check = async (): Promise<void> => {
          if (path === "governed") await run.governed("passed");
          else run.shell("npm test", 0);
        };
        await check();
        run.scripts({ test: "true" });
        await check();
        run.scripts({ test: "node --test", unrelated: "vite" });
        await check();
        expect(summaries(run)).toEqual([undefined, true, undefined]);
        expect(scriptLines(run)).toEqual([["run-verification-3", "script-changed", "test"]]);
        expect(JSON.stringify(run.log)).not.toContain("node --test");
      });

      it.each(["governed", "shell"] as const)(
        "records an unreadable script folder beside a proven change on the %s check",
        async (path) => {
          const scripts = {
            test: "npm run unit; npm --prefix nested run helper",
            unit: "node --test",
          };
          const run = checkedRun(
            (root) => {
              mkdirSync(join(root, "nested"));
            },
            scripts,
            ["test"],
          );
          run.scripts({ ...scripts, unit: "node changed.cjs" });
          const unreadable = join(run.root, "nested");
          const realPath = nodeWorkspaceFs.realPath;
          const resolve = vi.spyOn(nodeWorkspaceFs, "realPath").mockImplementation((folder) => {
            if (folder === unreadable) {
              throw Object.assign(
                new Error("synthetic filesystem failure", { cause: new TypeError("fixture") }),
                { code: "EIO" },
              );
            }
            return realPath(folder);
          });
          try {
            if (path === "governed") await run.governed("passed");
            else run.shell("npm test", 0);
            expect(resolve).toHaveBeenCalledWith(unreadable);
            expect(summaries(run)).toEqual([true]);
            expect(run.events.at(-1)?.verificationStatus).toBe("passed");
            const failure = run.log.find(
              (event) =>
                event.op === "coding-runtime.verification" &&
                event.correlationId === "run-verification-3" &&
                event.extra?.state === "script-probe-failed",
            );
            expect(failure).toMatchObject({
              errorKind: "unavailable",
              extra: { verifierId: "test", causeChain: ["TypeError"] },
            });
            const frames = failure?.extra?.frames;
            expect(
              Array.isArray(frames) &&
                frames.some(
                  (frame: unknown) =>
                    typeof frame === "string" && frame.includes("scriptBaseline."),
                ),
            ).toBe(true);
            const log = JSON.stringify(run.log);
            expect(log).not.toContain("synthetic filesystem failure");
            expect(log).not.toContain("node changed.cjs");
            expect(log).not.toContain(unreadable);
          } finally {
            resolve.mockRestore();
          }
        },
      );

      it("leaves failed checks without a completed script receipt unproven", async () => {
        const run = checkedRun();
        run.scripts({ test: "node --test test" });
        await run.governed("failed");
        run.shell("npm test", 1);
        expect(summaries(run)).toEqual([undefined, undefined]);
        expect(scriptLines(run)).toEqual([
          ["run-verification-3", "script-unknown", "test"],
          ["run-verification-3", "script-unknown", "test"],
        ]);
      });

      it.each([
        ["main", ["test"]],
        ["pre and main", ["pretest", "test"]],
      ] as const)(
        "attributes the lifecycle sequences the governed runner completed (%j)",
        async (label, phases) => {
          const run = checkedRun(undefined, { test: "node --test", pretest: "echo old" }, phases);
          run.scripts({ test: "node --test", pretest: "echo new" });
          await run.governed("passed");
          expect(summaries(run)).toEqual([label === "pre and main" ? true : undefined]);
        },
      );

      it.each([
        ["its lifecycle script", "npm test", { pretest: "rm -r test" }],
        ["a script it calls", "npm run check", { test: "true" }],
        ["another script only", "npm test", { lint: "true" }],
      ] as const)("for %s", (what, command, change) => {
        const run = checkedRun();
        run.scripts({ test: "node --test", lint: "eslint .", check: "npm test", ...change });
        run.shell(command, 0);
        expect(summaries(run)[0]).toBe(what === "a script it calls" ? true : undefined);
        if (what === "its lifecycle script") {
          expect(scriptLines(run)).toContainEqual(["run-verification-3", "script-unknown", "test"]);
        }
      });

      it.each([
        ["npm test", "packages/a"],
        ["cd packages/a && npm test", undefined],
        ["npm --prefix packages/a test", undefined],
      ])("for the package folder of %s", (command, workdir) => {
        const run = checkedRun((root) => {
          for (const name of ["a", "b"]) {
            mkdirSync(join(root, "packages", name), { recursive: true });
            writeFileSync(
              join(root, "packages", name, "package.json"),
              JSON.stringify({ scripts: { test: "node --test" } }),
            );
          }
        });
        run.scripts({ test: "true" });
        nested(run, "packages/b", "true");
        run.shell(command, 0, workdir);
        nested(run, "packages/a", "true");
        run.shell(command, 0, workdir);
        expect(summaries(run)).toEqual([undefined, true]);
      });

      it.each([
        [`cd "packages/a" && npm test`, "packages/a"],
        [`cd 'packages/a' && npm test`, "packages/a"],
        [`cd "ROOT/packages/a" && npm test`, "packages/a"],
        [`cd "my packages/a" && npm test`, "my packages/a"],
        [`npm --prefix "packages/a" test`, "packages/a"],
        [`npm --prefix='packages/a' test`, "packages/a"],
      ])("for the quoted folder of %s", (line, folder) => {
        const run = checkedRun((root) => {
          mkdirSync(join(root, folder), { recursive: true });
          writeFileSync(join(root, folder, "package.json"), `{"scripts":{"test":"node --test"}}`);
        });
        const command = line.replace("ROOT", run.root.replaceAll("\\", "/"));
        run.scripts({ test: "true" });
        run.shell(command, 0);
        expect([summaries(run), scriptLines(run)]).toEqual([[undefined], []]);
        run.scripts({ test: "node --test" });
        nested(run, folder, "true");
        run.shell(command, 0);
        expect(summaries(run)).toEqual([undefined, true]);
      });

      it.each(["governed", "shell"] as const)(
        "claims nothing on the %s check when the script runs those of other packages",
        async (path) => {
          const table = { test: "npm run unit --workspaces", unit: "vitest" };
          const run = checkedRun((root) => {
            mkdirSync(join(root, "packages/a"), { recursive: true });
            writeFileSync(join(root, "packages/a/package.json"), `{"scripts":{"unit":"vitest"}}`);
          }, table);
          const check = async (): Promise<void> => {
            if (path === "governed") await run.governed("passed");
            else run.shell("npm test", 0);
          };
          run.scripts({ ...table, unit: "true" });
          await check();
          run.scripts(table);
          nested(run, "packages/a", "true");
          await check();
          expect(summaries(run)).toEqual([undefined, undefined]);
          expect(scriptLines(run)).toEqual([
            ["run-verification-3", "script-unknown", "test"],
            ["run-verification-3", "script-unknown", "test"],
          ]);
          run.scripts({ test: "true" });
          await check();
          expect(summaries(run).at(-1)).toBe(true);
        },
      );

      it("claims nothing where the package of the line is not known, and logs that", () => {
        const run = checkedRun();
        run.scripts({ test: "true" });
        run.shell("npm test --workspace a", 0);
        run.shell("npm test", 0, "../elsewhere");
        run.shell("cd missing && npm test", 0);
        expect(summaries(run)).toEqual([undefined, undefined, undefined]);
        expect(scriptLines(run)).toEqual([
          ["run-verification-3", "script-unknown", "test"],
          ["run-verification-3", "script-unknown", "test"],
          ["run-verification-3", "script-unknown", "test"],
        ]);
      });
    });

    it("asks for a new check when an edit follows the shared pass", async () => {
      const run = checkedRun();
      await run.governed("failed");
      run.edit();
      run.shell("npm test", 0);
      run.edit();
      expect(run.ledger.needsVerification("run-1")).toBe(true);
    });

    it("shares nothing without a readable package.json", async () => {
      const run = checkedRun();
      writeFileSync(join(run.root, "package.json"), "{ not json");
      await run.governed("failed");
      run.edit();
      run.shell("npm test", 0);
      expect(run.ledger.needsVerification("run-1")).toBe(true);
    });
  });

  // Keiko 1.3.1 qualification, T4: the lab repository documents `npm run check`; a pass of that line
  // proves the type check and lint its script chains, read from the task workspace's package.json.
  describe("checks a passing line also proved (Keiko 1.3.1 qualification)", () => {
    function admitCheck(
      workspaceRoot: string,
      exitCode: number,
    ): {
      readonly events: CodingWorkbenchRuntimeEvent[];
      readonly executed: ReturnType<typeof vi.fn>;
      readonly verificationLines: ServerLogEvent[];
    } {
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const log: ServerLogEvent[] = [];
      const executed = vi.fn();
      const facade = verificationFacade({
        toolProfile: "native",
        workspaceRoot,
        verificationRevision: () => 3,
        verificationAdmitted: () => executed,
        records: [],
        events,
        log,
        runToReport: () => Promise.resolve(verificationReport("passed")),
      });
      const settlement = facade.nativeSettlement;
      if (settlement?.verificationAdmitted === undefined)
        throw new TypeError("native verification admission unavailable");
      const call = { messageId: "message-check-1", callId: "tool-check-1" };
      settlement.verificationAdmitted(call, "test", ["npm run check"]);
      settlement.settled({
        ...call,
        tool: "shell",
        state: exitCode === 0 ? "succeeded" : "failed",
        exitCode,
        exitStatusCheck: "test",
      });
      const verificationLines = log.filter((event) => event.op === "coding-runtime.verification");
      return { events, executed, verificationLines };
    }
    function labWorkspace(manifest: string | undefined): string {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-credit-")));
      if (manifest !== undefined) writeFileSync(join(root, "package.json"), manifest);
      return root;
    }
    const LAB_MANIFEST = JSON.stringify({
      scripts: {
        test: "node --test",
        typecheck: "tsc --noEmit",
        lint: "eslint .",
        check: "npm run typecheck && npm run lint && npm test",
      },
    });

    it("publishes the line's own check and every check its script chains, and logs each credit", () => {
      const root = labWorkspace(LAB_MANIFEST);
      try {
        const { events, executed, verificationLines } = admitCheck(root, 0);
        expect(events.map((event) => event.verificationSummary?.verifierId)).toEqual([
          "test",
          "typecheck",
          "lint",
        ]);
        expect(events.every((event) => event.verificationStatus === "passed")).toBe(true);
        expect(events.every((event) => event.verificationEditRevision === 3)).toBe(true);
        expect(executed.mock.calls).toEqual([
          [codingVerificationTargetDigest("test")],
          [codingVerificationTargetDigest("typecheck")],
          [codingVerificationTargetDigest("lint")],
        ]);
        expect(
          verificationLines.map((event) =>
            expectActivityLogProof(
              "coding-runtime.verification.emitted-line",
              formatActivityLogProofLine(event),
            ),
          ),
        ).toEqual([
          expect.objectContaining({
            state: "credited",
            verifierId: "typecheck",
            creditedBy: "test",
          }),
          expect.objectContaining({ state: "credited", verifierId: "lint", creditedBy: "test" }),
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("publishes only the named check's failure and credits nothing when the line failed", () => {
      const root = labWorkspace(LAB_MANIFEST);
      try {
        const { events, verificationLines } = admitCheck(root, 1);
        expect(events.map((event) => event.verificationSummary?.verifierId)).toEqual(["test"]);
        expect(events[0]?.verificationStatus).toBe("failed");
        expect(verificationLines).toEqual([]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it("logs a package.json it cannot read when the run starts, once and without a check", () => {
      const root = labWorkspace(`{"scripts":{"test":"${"x".repeat(2_000_000)}"}}`);
      try {
        const { verificationLines } = admitCheck(root, 0);
        const atStart = verificationLines.filter(
          (entry) => entry.extra?.state === "script-probe-failed" && !("verifierId" in entry.extra),
        );
        expect(atStart).toHaveLength(1);
        expect(JSON.stringify(verificationLines)).not.toContain(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it.each([
      ["no package.json", undefined],
      ["a malformed package.json", "{ not json"],
    ] as const)("credits the line's own check alone and logs why with %s", (_label, manifest) => {
      const root = labWorkspace(manifest);
      try {
        const { events, verificationLines } = admitCheck(root, 0);
        expect(events.map((event) => event.verificationSummary?.verifierId)).toEqual(["test"]);
        // Without a root package.json nothing is known about the script either, and that is said.
        expect(verificationLines.slice(1).map((entry) => entry.extra?.state)).toEqual(
          manifest === undefined ? ["script-unknown"] : [],
        );
        const line = expectActivityLogProof(
          "coding-runtime.verification.emitted-line",
          formatActivityLogProofLine(verificationLines[0] ?? {}),
        );
        expect(line).toMatchObject({
          level: "warn",
          state: "credit-unavailable",
          errorKind: "unavailable",
        });
        expect(JSON.stringify(verificationLines)).not.toContain(root);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });
});

// #3907 AC3 parity: on macOS the governed verifier refuses to install for this host
// (`native-shell-required`) and tells the model to run the check in its own shell. That shell check
// reached the run's ledger but never the commit proof, so no native run could commit: every
// keiko_git_commit of the Keiko T6 parity run ended `verification-failed`.
describe("a native check line proves the staged commit candidate (#3907 AC3)", () => {
  function proofService(
    begin?: VerifiedCommitService["beginVerification"],
    recorded = true,
  ): {
    readonly service: VerifiedCommitService;
    readonly begin: ReturnType<typeof vi.fn<VerifiedCommitService["beginVerification"]>>;
    readonly complete: ReturnType<typeof vi.fn<VerifiedCommitService["completeVerification"]>>;
    readonly observe: ReturnType<typeof vi.fn<VerifiedCommitService["observeVerification"]>>;
  } {
    const begin_ = vi.fn<VerifiedCommitService["beginVerification"]>(
      begin ??
        ((): ReturnType<VerifiedCommitService["beginVerification"]> =>
          Promise.resolve({ kind: "ticket" as const, ticket: {} })),
    );
    const complete = vi.fn<VerifiedCommitService["completeVerification"]>(() =>
      Promise.resolve(recorded),
    );
    const observe = vi.fn<VerifiedCommitService["observeVerification"]>();
    const service = {
      ...verificationService(),
      beginVerification: begin_,
      completeVerification: complete,
      observeVerification: observe,
    };
    return { service, begin: begin_, complete, observe };
  }
  function nativeProofFacade(
    service: VerifiedCommitService,
    log: ServerLogEvent[] = [],
  ): {
    readonly settlement: NonNullable<
      ReturnType<typeof createProductionManagedWorktreeToolFacade>["nativeSettlement"]
    >;
  } {
    const facade = verificationFacade({
      toolProfile: "native",
      verificationRevision: () => 3,
      verificationAdmitted: () => vi.fn(),
      records: [],
      log,
      verifiedCommitService: service,
      runToReport: () => Promise.resolve(verificationReport("passed")),
    });
    const settlement = facade.nativeSettlement;
    if (settlement?.verificationAdmitted === undefined)
      throw new TypeError("native verification admission unavailable");
    return { settlement };
  }
  const call = { messageId: "message-proof-1", callId: "tool-proof-1" };

  it("holds the checkout across a shell timeout until its producer reports process exit", () => {
    const { service, begin, complete } = proofService();
    const release = vi.fn<() => void>();
    const reserveVerification = vi.fn(() => ({ begin, release }));
    const { settlement } = nativeProofFacade({
      ...service,
      reserveVerification,
    });
    settlement.verificationAdmitted?.(call, "test");
    expect(reserveVerification).toHaveBeenCalledWith(expect.any(String), "native");
    settlement.verificationShell?.({ state: "running", shellId: "sh_timeout", ...call });
    settlement.settled({ ...call, tool: "shell", state: "succeeded" });
    expect(release).not.toHaveBeenCalled();
    settlement.verificationShell?.({ state: "ended", shellId: "sh_other" });
    expect(release).not.toHaveBeenCalled();
    settlement.verificationShell?.({ state: "ended", shellId: "sh_timeout" });
    expect(release).toHaveBeenCalledOnce();
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps the native check until a delayed red proof settles", async () => {
    const { service, begin, complete } = proofService();
    const release = vi.fn<() => void>();
    const gate = deferred<boolean>();
    complete.mockReturnValueOnce(gate.promise);
    const { settlement } = nativeProofFacade({
      ...service,
      reserveVerification: () => ({ begin, release }),
    });
    settlement.verificationAdmitted?.(call, "test");
    expect(begin).toHaveBeenCalledOnce();
    settlement.settled({
      ...call,
      tool: "shell",
      state: "failed",
      exitCode: 1,
      exitStatusCheck: "test",
    });
    await vi.waitFor(() => {
      expect(complete).toHaveBeenCalledOnce();
    });
    settlement.verificationStopped?.();
    expect(release).not.toHaveBeenCalled();
    gate.resolve(false);
    await vi.waitFor(() => {
      expect(release).toHaveBeenCalledOnce();
    });
  });

  it.each(["busy", "check-unconfirmed"] as const)(
    "refuses native verification synchronously and keeps the reason %s",
    (reason) => {
      const { service, begin } = proofService();
      const { settlement } = nativeProofFacade({ ...service, reserveVerification: () => reason });
      expect(settlement.verificationAdmitted?.(call, "test")).toBe(reason);
      expect(begin).not.toHaveBeenCalled();
    },
  );

  it("opens the ticket at admission and completes it with the line's passing report", async () => {
    const { service, begin, complete } = proofService();
    const log: ServerLogEvent[] = [];
    const { settlement } = nativeProofFacade(service, log);
    settlement.verificationAdmitted?.(call, "test");
    expect(begin).toHaveBeenCalledOnce();
    settlement.settled({
      ...call,
      tool: "shell",
      state: "succeeded",
      exitCode: 0,
      exitStatusCheck: "test",
    });
    await vi.waitFor(() => {
      expect(complete).toHaveBeenCalledOnce();
    });
    const [, report] = complete.mock.calls[0] ?? [];
    expect(report).toMatchObject({
      workspaceRoot: "/managed/worktree",
      overallStatus: "passed",
      counts: { passed: 1, failed: 0 },
      results: [{ kind: "test", status: "passed", exitCode: 0, signal: null }],
    });
    if (report === undefined) throw new TypeError("native proof report missing");
    expect(commitVerificationReportPassed(report, 0, Date.now())).toBe(true);
    await vi.waitFor(() => {
      expect(log.some((event) => event.extra?.state === "native-proof")).toBe(true);
    });
    const line = log.find((event) => event.extra?.state === "native-proof");
    expect(
      expectActivityLogProof(
        "coding-runtime.verification.emitted-line",
        formatActivityLogProofLine(line ?? {}),
      ),
    ).toMatchObject({
      op: "coding-runtime.verification",
      correlationId: "run-verification-3",
      state: "native-proof",
      verifierId: "test",
      stepCount: 1,
      commitProof: "recorded",
    });
  });

  it("completes the ticket with a failed report when the line failed", async () => {
    const { service, complete } = proofService(undefined, false);
    const log: ServerLogEvent[] = [];
    const { settlement } = nativeProofFacade(service, log);
    settlement.verificationAdmitted?.(call, "lint");
    settlement.settled({
      ...call,
      tool: "shell",
      state: "failed",
      exitCode: 2,
      exitStatusCheck: "lint",
    });
    await vi.waitFor(() => {
      expect(complete).toHaveBeenCalledOnce();
    });
    const [, report] = complete.mock.calls[0] ?? [];
    expect(report).toMatchObject({
      overallStatus: "failed",
      results: [{ kind: "lint", status: "failed", exitCode: 2 }],
    });
    await vi.waitFor(() => {
      expect(log.some((event) => event.extra?.state === "native-proof")).toBe(true);
    });
    const line = log.find((event) => event.extra?.state === "native-proof");
    expect(line?.extra).toMatchObject({ verifierId: "lint", commitProof: "unavailable" });
    expect(line?.extra).not.toHaveProperty("commitProofReason");
  });

  it("completes nothing for a line whose status another command decided", async () => {
    const { service, complete } = proofService();
    const { settlement } = nativeProofFacade(service);
    settlement.verificationAdmitted?.(call, "test");
    settlement.settled({ ...call, tool: "shell", state: "succeeded", exitCode: 0 });
    await Promise.resolve();
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps a ticket the candidate refused off the proof path, on the check list", async () => {
    const { service, complete, observe } = proofService(() =>
      Promise.resolve({
        kind: "refused" as const,
        reason: "candidate-not-staged" as const,
        blocking: { unstagedCount: 1, untrackedCount: 0, unstaged: ["src/a.ts"], untracked: [] },
      }),
    );
    const { settlement } = nativeProofFacade(service);
    settlement.verificationAdmitted?.(call, "test");
    settlement.settled({
      ...call,
      tool: "shell",
      state: "succeeded",
      exitCode: 0,
      exitStatusCheck: "test",
    });
    await vi.waitFor(() => {
      expect(observe).toHaveBeenCalledOnce();
    });
    expect(complete).not.toHaveBeenCalled();
  });
});

describe("verification waiting on the operator's package-script trust decision", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function trustRefusedThenGranted(granted: () => boolean) {
    return (): ScriptTrustDecision =>
      granted()
        ? { trusted: true, basis: "worktree-human-grant" }
        : { trusted: false, refusal: "worktree-manifest-drift" };
  }

  function verificationCall(actionId: string): { capability: string; body: string } {
    return {
      capability: "opaque-capability",
      body: JSON.stringify({
        action: "verification",
        actionId,
        idempotencyKey: `${actionId}-key`,
        verifierId: "test",
      }),
    };
  }

  it("reports a red check before release when opening the proof failed", async () => {
    const order: string[] = [];
    const service = verificationService();
    const facade = verificationFacade({
      records: [],
      runToReport: () => Promise.resolve(failedVerificationReport()),
      verifiedCommitService: {
        ...service,
        reserveVerification: (): VerificationAttemptLease => ({
          begin: (): Promise<never> => Promise.reject(new Error("proof read failed")),
          release: (): void => {
            order.push("released");
          },
        }),
        observeVerification: () => {
          order.push("reported");
        },
      },
    });
    await facade.execute(verificationCall("proof-read-failure"));
    expect(order).toEqual(["reported", "released"]);
  });

  it("releases the check when the governed runner throws", async () => {
    const release = vi.fn<() => void>();
    const facade = verificationFacade({
      records: [],
      runToReport: () => Promise.reject(new Error("runner failed")),
      verifiedCommitService: {
        ...verificationService(),
        reserveVerification: (): VerificationAttemptLease => ({
          begin: (): Promise<{ readonly kind: "unavailable" }> =>
            Promise.resolve({ kind: "unavailable" }),
          release,
        }),
      },
    });
    await facade.execute(verificationCall("runner-failed"));
    expect(release).toHaveBeenCalledOnce();
  });

  it("refuses a governed check before proof or dispatch during commit", async () => {
    const runToReport = vi.fn(() => Promise.resolve(verificationReport("passed")));
    const service = verificationService();
    const begin = vi.spyOn(service, "beginVerification");
    const facade = verificationFacade({
      records: [],
      runToReport,
      verifiedCommitService: { ...service, reserveVerification: () => "busy" },
    });

    await expect(facade.execute(verificationCall("during-commit"))).resolves.toMatchObject({
      reasonCode: "checkout-busy",
    });
    expect(begin).not.toHaveBeenCalled();
    expect(runToReport).not.toHaveBeenCalled();
  });

  it.each([
    ["test", "package.json"],
    ["lint", "package.json"],
    ["typecheck", "package.json"],
    ["build", "package.json"],
    ["targeted-test", "package.json"],
    ["test", "pom.xml"],
    ["test", "build.gradle"],
  ] as const)(
    "waits for a real grant before retrying a Full access %s host check (%s)",
    async (kind, manifest) => {
      vi.useFakeTimers();
      const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-target-trust-")));
      const store = createInMemoryUiStore();
      try {
        store.createProject(workspaceRoot, "target-trust");
        writeFileSync(join(workspaceRoot, "package.json"), JSON.stringify({ name: "fixture" }));
        if (manifest !== "package.json") writeFileSync(join(workspaceRoot, manifest), "");
        let granted = false;
        const runner = createVerificationRunnerManager({
          store,
          isWorkspaceTrustedForPackageScripts: () => granted,
        });
        const report = verificationReport("passed");
        const runToReport = vi.fn(() =>
          granted
            ? Promise.resolve({
                ...report,
                results: report.results.map((step) => ({ ...step, kind })),
              })
            : Promise.reject(new WorkspaceTrustRequiredError("root-not-trusted", "host")),
        );
        const requestOperatorDecision = vi.fn();
        const facade = verificationFacade({
          records: [],
          runToReport,
          requestOperatorDecision,
          workspaceRoot,
          effectiveMode: "autonomous-delivery",
          scriptTrustFor: runner.scriptTrustFor,
        });
        const pending = facade.execute({
          capability: "opaque-capability",
          body: JSON.stringify({
            action: "verification",
            actionId: "target-grant",
            idempotencyKey: "target-grant-key",
            verifierId: kind,
            ...(kind === "targeted-test" ? { targetPath: "src/math.test.ts" } : {}),
          }),
        });
        await vi.advanceTimersByTimeAsync(600);
        expect(requestOperatorDecision.mock.calls).toEqual([["workspace-script-trust"]]);
        expect(runToReport).toHaveBeenCalledOnce();
        granted = true;
        await vi.advanceTimersByTimeAsync(600);
        await expect(pending).resolves.toMatchObject({ status: "completed" });
        expect(runToReport).toHaveBeenCalledTimes(2);
        expect(requestOperatorDecision).toHaveBeenLastCalledWith(
          "workspace-script-trust",
          "accepted",
        );
      } finally {
        store.close();
        rmSync(workspaceRoot, { recursive: true, force: true });
      }
    },
  );

  function replacedStepNodeRunner(
    store: ReturnType<typeof createInMemoryUiStore>,
    trusted: () => boolean,
    refusal: "probe-silent-exit" | "probe-mismatch",
  ): VerificationRunnerManager {
    return createVerificationRunnerManager({
      store,
      evidenceStore: createInMemoryEvidenceStore(),
      isWorkspaceTrustedForPackageScripts: trusted,
      probeIsolation: () =>
        Promise.resolve({
          probe: { available: true, backend: "windows-appcontainer" },
          durationMs: 0,
          windowsStep: {
            probeWorkbench: () => Promise.resolve("started"),
            supervisor: {
              acquire: (): never => {
                throw new Error("Unconfirmed step Node.js reached the supervisor");
              },
              readRoots: [],
              profile: "fixture",
              admitReadRoot: (directory: string): string => directory,
              stepNode: {
                directory: "/install/step-node",
                executable: "/install/step-node/node.exe",
                record: () => undefined,
              },
            },
          },
        }),
      execute: (args) =>
        executeVerificationEnforced({
          ...args,
          dependencyBootstrap: "off",
          stepNodeCopy: {
            pin: () => ({ sha256: DIGEST, sizeBytes: 1, sourceSha256: "", patchSha256s: [] }),
            makeDirectory: () => Promise.resolve("/private/step-node"),
            copyFile: () => Promise.resolve(),
            sizeOf: () => Promise.resolve(1),
            sha256: () => Promise.resolve(DIGEST),
            removeDirectory: () => Promise.resolve(),
            probeStart: () => Promise.resolve(refusal),
          },
        }),
    });
  }

  it.each([
    ["probe-silent-exit", true],
    ["probe-silent-exit", false],
    ["probe-mismatch", true],
    ["probe-mismatch", false],
  ] as const)(
    "asks before a host check when step Node.js returns %s (allow=%s)",
    async (refusal, allow) => {
      vi.useFakeTimers();
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const workspaceRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-step-node-trust-")));
      const store = createInMemoryUiStore();
      onTestFinished(() => {
        platform.mockRestore();
        store.close();
        rmSync(workspaceRoot, { recursive: true, force: true });
      });
      store.createProject(workspaceRoot, "step-node-trust");
      writeFileSync(
        join(workspaceRoot, "package.json"),
        JSON.stringify({
          name: "fixture",
          scripts: { test: "node --version" },
        }),
      );
      let granted = false;
      const runner = replacedStepNodeRunner(store, () => granted, refusal);
      const asked = deferred<"asked">();
      const requestOperatorDecision = vi.fn(
        (
          _decision: CodingWorkbenchEventDecision,
          outcome?: CodingWorkbenchAuxiliaryStatus,
        ): void => {
          if (outcome === undefined) asked.resolve("asked");
        },
      );
      const command = vi.spyOn(tools, "runCommand").mockImplementation((request) =>
        Promise.resolve({
          command: request.command,
          args: request.args,
          stdout: "",
          stderr: "",
          exitCode: 0,
          signal: null,
          durationMs: 1,
          timedOut: false,
          truncated: false,
        }),
      );
      onTestFinished(() => {
        command.mockRestore();
      });
      const trustDecision = trustRefusedThenGranted(() => granted);
      const scriptTrustFor: VerificationRunnerManager["scriptTrustFor"] = (_root, _mode, scope) =>
        scope === "host" ? trustDecision() : undefined;
      const facade = verificationFacade({
        records: [],
        workspaceRoot,
        requestOperatorDecision,
        scriptTrustFor,
        runToReport: async (input, signal) => (await runner.runToReport(input, signal)).report,
      });
      const pending = facade.execute(verificationCall("replaced-step-node"));
      await expect(Promise.race([asked.promise, pending.then(() => "settled")])).resolves.toBe(
        "asked",
      );
      expect(requestOperatorDecision.mock.calls).toEqual([["workspace-script-trust"]]);
      expect(command).not.toHaveBeenCalled();
      granted = allow;
      await vi.advanceTimersByTimeAsync(allow ? 600 : SCRIPT_TRUST_WAIT_CEILING_MS + 600);
      if (allow) {
        await expect(pending).resolves.toMatchObject({ status: "completed" });
        expect(command).toHaveBeenCalledOnce();
        expect(command.mock.calls[0]?.[1].windowsStepSupervisor).toBeUndefined();
        expect(command.mock.calls[0]?.[1].windowsWorkbenchHost).toBeTypeOf("function");
        expect(requestOperatorDecision).toHaveBeenLastCalledWith(
          "workspace-script-trust",
          "accepted",
        );
      } else {
        await expect(pending).resolves.toMatchObject({
          status: "failed",
          reasonCode: "WORKSPACE_TRUST_REQUIRED",
        });
        expect(command).not.toHaveBeenCalled();
        expect(requestOperatorDecision).toHaveBeenLastCalledWith(
          "workspace-script-trust",
          "limit-reached",
        );
        granted = true;
        await expect(
          facade.execute(verificationCall("next-step-node-check")),
        ).resolves.toMatchObject({
          status: "completed",
        });
        expect(command).toHaveBeenCalledOnce();
      }
    },
  );

  it("announces the decision, waits, and verifies once the operator allows the scripts", async () => {
    vi.useFakeTimers();
    let granted = false;
    const announced: { decision: string; outcome?: string }[] = [];
    const runToReport = vi.fn(() =>
      granted
        ? Promise.resolve(verificationReport("passed"))
        : Promise.reject(new WorkspaceTrustRequiredError("worktree-manifest-drift")),
    );
    const log: ServerLogEvent[] = [];
    const verificationBlocked = vi.fn();
    const executed = vi.fn();
    const facade = verificationFacade({
      verificationBlocked,
      verificationAdmitted: () => executed,
      runToReport,
      scriptTrustFor: trustRefusedThenGranted(() => granted),
      requestOperatorDecision: (decision, outcome): void => {
        announced.push({ decision, ...(outcome === undefined ? {} : { outcome }) });
        // Stands for the operator clicking Allow while the tool waits.
        if (outcome === undefined) granted = true;
      },
      records: [],
      log,
    });

    const pending = facade.execute(verificationCall("verification-trust-wait"));
    await vi.advanceTimersByTimeAsync(600);

    await expect(pending).resolves.toMatchObject({ status: "completed" });
    expect(runToReport).toHaveBeenCalledTimes(2);
    expect(verificationBlocked).not.toHaveBeenCalled();
    expect(executed).toHaveBeenCalledExactlyOnceWith(codingVerificationTargetDigest("test"));
    expect(announced).toEqual([
      { decision: "workspace-script-trust" },
      { decision: "workspace-script-trust", outcome: "accepted" },
    ]);
    const decisionEvent = log.find((event) => event.op === "coding-runtime.operator-decision");
    expect(decisionEvent).toMatchObject({
      level: "info",
      correlationId: "run-verification-3",
      extra: { decision: "workspace-script-trust", state: "settled", reason: "granted" },
    });
    const persisted = expectActivityLogProof(
      "coding-runtime.operator-decision.emitted-line",
      formatActivityLogProofLine(decisionEvent ?? {}),
    );
    expect(persisted).toMatchObject({
      decision: "workspace-script-trust",
      state: "settled",
      reason: "granted",
    });
  });

  describe("checks that could only run without the Windows sandbox", () => {
    beforeEach(resetUnguardedChoice);
    const RUN = "run-verification-3";

    function waitingCheck(answer: "allow" | "decline" | undefined): {
      readonly announced: { decision: string; outcome?: string }[];
      readonly log: ServerLogEvent[];
      readonly runToReport: ReturnType<typeof vi.fn>;
      readonly facade: ReturnType<typeof verificationFacade>;
    } {
      vi.useFakeTimers();
      const announced: { decision: string; outcome?: string }[] = [];
      const log: ServerLogEvent[] = [];
      const runToReport = vi.fn(() =>
        unguardedAllowed("check")
          ? Promise.resolve(verificationReport("passed"))
          : Promise.reject(new UnguardedCheckChoiceError("spawn-refused")),
      );
      const facade = verificationFacade({
        runToReport,
        requestOperatorDecision: (decision, outcome): void => {
          announced.push({ decision, ...(outcome === undefined ? {} : { outcome }) });
          if (outcome !== undefined || answer === undefined) return;
          expect(openUnguardedCheckReason(RUN)).toBe("blocked");
          answerUnguardedChoice({ subject: "check", decision: answer, runId: RUN });
        },
        records: [],
        log,
      });
      return { announced, log, runToReport, facade };
    }

    it("asks, waits and runs the check after a yes", async () => {
      const f = waitingCheck("allow");
      const pending = f.facade.execute(verificationCall("unguarded-allowed"));
      await vi.advanceTimersByTimeAsync(600);
      await expect(pending).resolves.toMatchObject({ status: "completed" });
      expect(f.runToReport).toHaveBeenCalledTimes(2);
      expect(f.announced).toEqual([
        { decision: "run-without-sandbox" },
        { decision: "run-without-sandbox", outcome: "accepted" },
      ]);
      expect(openUnguardedCheckReason(RUN)).toBeUndefined();
      expect(f.log.find((event) => event.op === "coding-runtime.operator-decision")).toMatchObject({
        level: "info",
        correlationId: RUN,
        extra: { decision: "run-without-sandbox", reason: "granted" },
      });
    });

    it("runs nothing after a no and does not ask the same run again", async () => {
      const f = waitingCheck("decline");
      const first = f.facade.execute(verificationCall("unguarded-declined"));
      await vi.advanceTimersByTimeAsync(600);
      await expect(first).resolves.toMatchObject({ status: "failed" });
      await expect(
        f.facade.execute(verificationCall("unguarded-declined-again")),
      ).resolves.toMatchObject({ status: "failed" });
      // One attempt each: a declined check is never tried again behind the person's back.
      expect(f.runToReport).toHaveBeenCalledTimes(2);
      expect(f.announced).toEqual([
        { decision: "run-without-sandbox" },
        { decision: "run-without-sandbox", outcome: "denied" },
      ]);
      expect(f.log.find((event) => event.op === "coding-runtime.operator-decision")).toMatchObject({
        level: "warn",
        errorKind: "permission-denied",
        correlationId: RUN,
        extra: { decision: "run-without-sandbox", reason: "declined" },
      });
    });

    // The runner hands the report over and throws: a step waits for the person, or the evidence of
    // the check could not be written. What ran red before that is owed in both cases.
    it.each([
      ["a held step", new UnguardedCheckChoiceError("spawn-refused", true), 1],
      [
        "lost evidence",
        new VerificationRunnerError("EVIDENCE_WRITE_FAILED", "The evidence was not written."),
        0,
      ],
    ] as const)("holds a red step before anybody is asked (%s)", async (_case, error, asks) => {
      const order: string[] = [];
      const recordRefusedRun = vi.fn<NonNullable<VerifiedCommitService["recordRefusedRun"]>>(
        () => void order.push("held"),
      );
      const completeVerification = vi.fn(() => Promise.resolve(true));
      const service = { ...verificationService(), recordRefusedRun, completeVerification };
      const events: CodingWorkbenchRuntimeEvent[] = [];
      const facade = verificationFacade({
        runToReport: (input) => {
          input.onWithheldReport?.({
            report: failedVerificationReport(),
            failureOutput: [],
            packageDir: ".",
          });
          return Promise.reject(error);
        },
        requestOperatorDecision: (_decision, outcome): void => {
          if (outcome !== undefined) return;
          order.push("asked");
          answerUnguardedChoice({ subject: "check", decision: "decline", runId: RUN });
        },
        verifiedCommitService: service,
        records: [],
        events,
      });
      await expect(facade.execute(verificationCall("unguarded-red"))).resolves.toMatchObject({
        status: "failed",
      });
      expect(order).toEqual(["held", "asked"].slice(0, 1 + asks));
      expect(recordRefusedRun).toHaveBeenCalledExactlyOnceWith(
        {},
        failedVerificationReport(),
        expect.objectContaining({ packageDir: "." }),
      );
      expect(completeVerification).not.toHaveBeenCalled();
    });

    it("holds nothing of a held check in which no step ran red", async () => {
      const recordRefusedRun = vi.fn();
      const facade = verificationFacade({
        runToReport: (input) => {
          input.onWithheldReport?.({ report: verificationReport("passed"), failureOutput: [] });
          return Promise.reject(new UnguardedCheckChoiceError("spawn-refused", true));
        },
        verifiedCommitService: { ...verificationService(), recordRefusedRun },
        records: [],
      });
      await facade.execute(verificationCall("unguarded-green-step"));
      expect(recordRefusedRun).not.toHaveBeenCalled();
    });

    it("runs nothing without an answer and takes the question away", async () => {
      const f = waitingCheck(undefined);
      const pending = f.facade.execute(verificationCall("unguarded-unanswered"));
      await vi.advanceTimersByTimeAsync(SCRIPT_TRUST_WAIT_CEILING_MS + 600);
      await expect(pending).resolves.toMatchObject({ status: "failed" });
      expect(f.runToReport).toHaveBeenCalledOnce();
      expect(f.announced.at(-1)).toEqual({
        decision: "run-without-sandbox",
        outcome: "limit-reached",
      });
      expect(f.log.find((event) => event.op === "coding-runtime.operator-decision")).toMatchObject({
        correlationId: RUN,
        extra: { decision: "run-without-sandbox", reason: "expired" },
      });
      expect(openUnguardedCheckReason(RUN)).toBeUndefined();
    });

    it("waits only what a slow first attempt left of the one wait", async () => {
      vi.useFakeTimers();
      const log: ServerLogEvent[] = [];
      const attempt = deferred<undefined>();
      const facade = verificationFacade({
        runToReport: async () => {
          await attempt.promise;
          throw new UnguardedCheckChoiceError("spawn-refused");
        },
        requestOperatorDecision: (): void => undefined,
        records: [],
        log,
      });
      const pending = facade.execute(verificationCall("unguarded-slow"));
      await vi.advanceTimersByTimeAsync(10_000);
      attempt.resolve(undefined);
      await vi.advanceTimersByTimeAsync(SCRIPT_TRUST_WAIT_CEILING_MS + 600);
      await expect(pending).resolves.toMatchObject({ status: "failed" });
      expect(log.find((event) => event.op === "coding-runtime.operator-decision")).toMatchObject({
        extra: { waitCeilingMs: SCRIPT_TRUST_WAIT_CEILING_MS - 10_000 },
      });
    });

    it("refuses the check at once where nobody can be asked", async () => {
      const runToReport = vi.fn(() =>
        Promise.reject(new UnguardedCheckChoiceError("spawn-refused")),
      );
      const facade = verificationFacade({ runToReport, records: [] });
      await expect(facade.execute(verificationCall("unguarded-no-sink"))).resolves.toMatchObject({
        status: "failed",
      });
      expect(runToReport).toHaveBeenCalledOnce();
      expect(openUnguardedCheckReason(RUN)).toBeUndefined();
    });

    it("stops after three decisions when the runner keeps refusing", async () => {
      vi.useFakeTimers();
      const runToReport = vi.fn(() =>
        // The bound of the test itself: without the one under test it would never end.
        runToReport.mock.calls.length > 6
          ? Promise.resolve(verificationReport("passed"))
          : Promise.reject(new WorkspaceTrustRequiredError("worktree-manifest-drift")),
      );
      const facade = verificationFacade({
        runToReport,
        scriptTrustFor: trustRefusedThenGranted(() => true),
        requestOperatorDecision: (): void => undefined,
        records: [],
      });
      const pending = facade.execute(verificationCall("unguarded-bound"));
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toMatchObject({ status: "failed" });
      expect(runToReport).toHaveBeenCalledTimes(4);
    });

    it("takes an answer given just before the wait ends", async () => {
      const f = waitingCheck(undefined);
      const pending = f.facade.execute(verificationCall("unguarded-last-look"));
      await vi.advanceTimersByTimeAsync(SCRIPT_TRUST_WAIT_CEILING_MS - 1);
      answerUnguardedChoice({ subject: "check", decision: "allow", runId: RUN });
      await vi.advanceTimersByTimeAsync(1);
      await expect(pending).resolves.toMatchObject({ status: "completed" });
      expect(f.announced.at(-1)).toMatchObject({ outcome: "accepted" });
    });

    it("takes the question away when the run stops while it is open", async () => {
      const f = waitingCheck(undefined);
      const stop = new AbortController();
      const pending = f.facade.execute({
        ...verificationCall("unguarded-stopped"),
        signal: stop.signal,
      });
      await vi.advanceTimersByTimeAsync(600);
      stop.abort();
      await vi.advanceTimersByTimeAsync(600);
      await expect(pending).resolves.not.toMatchObject({ status: "completed" });
      expect(f.runToReport).toHaveBeenCalledOnce();
      expect(f.announced.at(-1)).toMatchObject({ outcome: "stopped" });
      expect(f.log.find((event) => event.op === "coding-runtime.operator-decision")).toMatchObject({
        correlationId: RUN,
        extra: { reason: "cancelled" },
      });
      expect(openUnguardedCheckReason(RUN)).toBeUndefined();
    });

    it("does not ask when another run's yes arrived meanwhile", async () => {
      vi.useFakeTimers();
      const asked = vi.fn();
      const runToReport = vi
        .fn(() => Promise.resolve(verificationReport("passed")))
        .mockImplementationOnce(() => {
          allowUnguardedForTest("check");
          return Promise.reject(new UnguardedCheckChoiceError("spawn-refused"));
        });
      const facade = verificationFacade({
        runToReport,
        requestOperatorDecision: asked,
        records: [],
      });
      await expect(
        facade.execute(verificationCall("unguarded-answered-elsewhere")),
      ).resolves.toMatchObject({ status: "completed" });
      expect(asked).not.toHaveBeenCalled();
    });

    it("can ask for script trust, the sandbox and script trust on the host in one check", async () => {
      vi.useFakeTimers();
      let granted = false;
      let worktreeTrusted = false;
      const asked: string[] = [];
      const runToReport = vi.fn(() => {
        if (!worktreeTrusted)
          return Promise.reject(new WorkspaceTrustRequiredError("worktree-manifest-drift"));
        if (!unguardedAllowed("check"))
          return Promise.reject(new UnguardedCheckChoiceError("spawn-refused"));
        return granted
          ? Promise.resolve(verificationReport("passed"))
          : Promise.reject(new WorkspaceTrustRequiredError("root-not-trusted", "host"));
      });
      const facade = verificationFacade({
        runToReport,
        scriptTrustFor: trustRefusedThenGranted(
          () => granted || (worktreeTrusted && asked.length < 3),
        ),
        requestOperatorDecision: (decision, outcome): void => {
          if (outcome !== undefined) return;
          asked.push(decision);
          if (decision === "run-without-sandbox")
            answerUnguardedChoice({ subject: "check", decision: "allow", runId: RUN });
          else if (worktreeTrusted) granted = true;
          else worktreeTrusted = true;
        },
        records: [],
      });
      const pending = facade.execute(verificationCall("unguarded-then-trust"));
      await vi.advanceTimersByTimeAsync(1_200);
      await expect(pending).resolves.toMatchObject({ status: "completed" });
      expect(asked).toEqual([
        "workspace-script-trust",
        "run-without-sandbox",
        "workspace-script-trust",
      ]);
      expect(runToReport).toHaveBeenCalledTimes(4);
    });
  });

  // The wait's own settled line says only `unavailable`. What broke the look has to be readable too.
  it("records why the script trust could not be read, once for the whole wait", async () => {
    vi.useFakeTimers();
    let looks = 0;
    const records: ServerDiagnosticRecord[] = [];
    const facade = verificationFacade({
      runToReport: () => Promise.reject(new WorkspaceTrustRequiredError("worktree-manifest-drift")),
      scriptTrustFor: (): ScriptTrustDecision => {
        looks += 1;
        if (looks < 3) return { trusted: false, refusal: "worktree-manifest-drift" };
        throw new TypeError("PRIVATE_WORKSPACE_PATH_SENTINEL");
      },
      requestOperatorDecision: () => undefined,
      records,
    });
    const pending = facade.execute(verificationCall("verification-trust-unreadable"));
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(pending).resolves.toMatchObject({ status: "failed" });
    expect(looks).toBe(3);
    expect(records.filter(({ code }) => code === "operator-decision-unreadable")).toEqual([
      expect.objectContaining({
        correlationId: "run-verification-3",
        operation: "coding-runtime.verification",
        errorClass: "TypeError",
        frames: expect.any(Array) as unknown,
      }),
    ]);
    expect(JSON.stringify(records)).not.toContain("PRIVATE_WORKSPACE_PATH_SENTINEL");
  });

  // Owner review, PR #3452: the invocation's ceilings run from admission, the wait's clock used to
  // start only after the first attempt had failed — so a slow first attempt pushed the wait past the
  // invocation's own ceiling and the model got an opaque cancellation. The wait is measured from the
  // handler's entry: with 10 s spent before the refusal, it ends one wait from entry with the tool's
  // own refusal, and the log records the ceiling less the 10 s the first attempt spent.
  it("measures the grace window from the handler's entry, not from the refusal", async () => {
    vi.useFakeTimers();
    const runToReport = vi.fn(() =>
      Promise.reject(new WorkspaceTrustRequiredError("worktree-manifest-drift")),
    );
    const log: ServerLogEvent[] = [];
    const facade = verificationFacade({
      runToReport,
      scriptTrustFor: trustRefusedThenGranted(() => false),
      requestOperatorDecision: (): void => undefined,
      verifiedCommitService: {
        beginVerification: () =>
          new Promise<object>((resolve) => {
            setTimeout(() => {
              resolve({});
            }, 10_000);
          }),
      } as unknown as VerifiedCommitService,
      records: [],
      log,
    });

    const pending = facade.execute(verificationCall("verification-trust-clock"));
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(SCRIPT_TRUST_WAIT_CEILING_MS - 1_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_600);
    expect(settled).toBe(true);
    await expect(pending).resolves.toMatchObject({
      status: "failed",
      reasonCode: "WORKSPACE_TRUST_REQUIRED",
    });
    expect(log.find((event) => event.op === "coding-runtime.operator-decision")).toMatchObject({
      extra: {
        state: "settled",
        reason: "expired",
        waitCeilingMs: SCRIPT_TRUST_WAIT_CEILING_MS - 10_000,
      },
    });
  });

  // A decision that never comes must not hold the run for ever: the wait expires on the same
  // ceiling every other approval wait uses, and the model then gets exactly the refusal it used to
  // get immediately.
  it("returns the runner's refusal when the decision never arrives", async () => {
    vi.useFakeTimers();
    const announced: { decision: string; outcome?: string }[] = [];
    const runToReport = vi.fn(() =>
      Promise.reject(new WorkspaceTrustRequiredError("worktree-manifest-drift")),
    );
    const log: ServerLogEvent[] = [];
    const verificationBlocked = vi.fn();
    const executed = vi.fn();
    const facade = verificationFacade({
      verificationBlocked,
      verificationAdmitted: () => executed,
      runToReport,
      scriptTrustFor: trustRefusedThenGranted(() => false),
      requestOperatorDecision: (decision, outcome): void => {
        announced.push({ decision, ...(outcome === undefined ? {} : { outcome }) });
      },
      records: [],
      log,
    });

    const pending = facade.execute(verificationCall("verification-trust-expiry"));
    // Past the wait's own ceiling but still inside the governed invocation's life, which is the
    // whole point of pinning one below the other: the tool answers with its own refusal rather than
    // the caller seeing an opaque cancellation.
    await vi.advanceTimersByTimeAsync(SCRIPT_TRUST_WAIT_CEILING_MS + 600);

    await expect(pending).resolves.toMatchObject({
      status: "failed",
      reasonCode: "WORKSPACE_TRUST_REQUIRED",
    });
    expect(runToReport).toHaveBeenCalledTimes(1);
    expect(verificationBlocked).toHaveBeenCalledExactlyOnceWith(
      "WORKSPACE_TRUST_REQUIRED",
      codingVerificationTargetDigest("test"),
    );
    expect(executed).not.toHaveBeenCalled();
    expect(announced.at(-1)).toEqual({
      decision: "workspace-script-trust",
      outcome: "limit-reached",
    });
    expect(log.find((event) => event.op === "coding-runtime.operator-decision")).toMatchObject({
      level: "warn",
      extra: { state: "settled", reason: "expired" },
    });
  });

  // A composition with no way to announce the decision — no runtime event sink — must behave
  // exactly as it did before the wait existed, rather than blocking on a decision nobody can see.
  it("keeps the immediate refusal when no decision can be announced", async () => {
    const runToReport = vi.fn(() =>
      Promise.reject(new WorkspaceTrustRequiredError("repository-not-trusted")),
    );
    const verificationBlocked = vi.fn();
    const executed = vi.fn();
    const facade = verificationFacade({
      verificationBlocked,
      verificationAdmitted: () => executed,
      runToReport,
      scriptTrustFor: trustRefusedThenGranted(() => false),
      records: [],
    });

    await expect(
      facade.execute(verificationCall("verification-trust-none")),
    ).resolves.toMatchObject({ status: "failed", reasonCode: "WORKSPACE_TRUST_REQUIRED" });
    expect(runToReport).toHaveBeenCalledTimes(1);
    expect(verificationBlocked).toHaveBeenCalledExactlyOnceWith(
      "WORKSPACE_TRUST_REQUIRED",
      codingVerificationTargetDigest("test"),
    );
    expect(executed).not.toHaveBeenCalled();
  });

  // The load-bearing relation between the wait and the ceilings the governed verification call is
  // settled at. A wait allowed to run to a ceiling is settled as an opaque cancellation before the
  // tool can answer — proven on this fixture while the registry's fixed 30 s life was that ceiling:
  // at a 30 s wait the call returned `cancelled`, at 29 s the refusal. The wait and the retry it
  // enables (the install and the one step) now fit inside the verification budget, which the
  // registry, the bridge and the plugin client each outlive; the tests beside this one walk a whole
  // wait, a run past the registry's default life and a run past the whole budget through the real
  // registry and catalog.
  it("settles its wait strictly inside the governed invocation's life", () => {
    expect(SCRIPT_TRUST_WAIT_CEILING_MS).toBeGreaterThan(0);
    expect(SCRIPT_TRUST_WAIT_CEILING_MS).toBe(MAX_APPROVAL_CHALLENGE_TTL_MS);
    expect(
      SCRIPT_TRUST_WAIT_CEILING_MS +
        DEPENDENCY_INSTALL_LIMITS.wallTimeMs +
        DEFAULT_VERIFICATION_LIMITS.wallTimeMs,
    ).toBeLessThan(VERIFICATION_TOOL_MAX_DURATION_MS);
  });

  // PR #3452 (F43/F44): the governed-invocation registry held every catalog call for a fixed 30 s
  // and then cancelled it, whatever budget the catalog had settled the tool at, so a real
  // install-then-test run was cut off as `cancelled` long before its own budget ended.
  it("lets a verification run longer than the registry's default life report its result", async () => {
    vi.useFakeTimers();
    const facade = verificationFacade({
      runToReport: () =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve(verificationReport("passed"));
          }, 60_000);
        }),
      records: [],
    });

    const pending = facade.execute(verificationCall("verification-long-run"));
    await vi.advanceTimersByTimeAsync(60_000);

    await expect(pending).resolves.toMatchObject({ status: "completed" });
  });

  // The registry holds the call one grace past the catalog's budget, so a run that outlasts even
  // that budget is answered by the catalog's own timeout, never by the registry's cancellation.
  it("answers a run past the whole verification budget with the catalog's timeout", async () => {
    vi.useFakeTimers();
    const facade = verificationFacade({
      runToReport: (_input, signal) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
      records: [],
    });

    const pending = facade.execute(verificationCall("verification-over-budget"));
    await vi.advanceTimersByTimeAsync(VERIFICATION_TOOL_MAX_DURATION_MS + 1_000);

    await expect(pending).resolves.toMatchObject({ status: "timeout" });
  });

  // The wait itself, in isolation: an unresolvable workspace is not a verdict a human can change,
  // so waiting on it would hold the run for the full ceiling with nothing to decide.
  it("settles unavailable rather than waiting when the decision cannot be read", async () => {
    vi.useFakeTimers();
    const outcome = waitForWorkspaceScriptTrust(() => undefined, vi.fn());
    await vi.advanceTimersByTimeAsync(600);
    await expect(outcome).resolves.toBe("unavailable");
  });

  // A probe that throws (a workspace resolver failing closed mid-wait) settles the wait through its
  // closed `unavailable` outcome and releases the interval, instead of rejecting from inside a timer
  // callback and leaving the run paused with no settled decision (CodeRabbit review, 2026-09-10).
  it("settles unavailable and releases its timers when the probe throws", async () => {
    vi.useFakeTimers();
    let probes = 0;
    const failures = vi.fn();
    const outcome = waitForWorkspaceScriptTrust((): { readonly trusted: boolean } => {
      probes += 1;
      throw new Error("workspace resolver failed closed");
    }, failures);
    await expect(outcome).resolves.toBe("unavailable");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(probes).toBe(1);
    expect(failures).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  // The path the fix above exists for (owner review, PR #3452): the first probe keeps the wait open,
  // and the one fired by the interval — after the promise executor has long returned — throws. The
  // wait still settles through its closed `unavailable` outcome and releases every timer; before the
  // fix that throw escaped the timer callback and the wait never settled.
  it("settles unavailable when a probe fired by the interval throws", async () => {
    vi.useFakeTimers();
    let probes = 0;
    const failures = vi.fn();
    const outcome = waitForWorkspaceScriptTrust((): { readonly trusted: boolean } => {
      probes += 1;
      if (probes === 1) return { trusted: false };
      throw new Error("workspace resolver failed closed");
    }, failures);
    expect(probes).toBe(1);

    await vi.advanceTimersToNextTimerAsync();

    await expect(outcome).resolves.toBe("unavailable");
    expect(probes).toBe(2);
    expect(failures).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  // An aborted tool call ends the wait immediately; the run is going away and nobody is deciding.
  it("settles cancelled when the tool call is aborted", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const outcome = waitForWorkspaceScriptTrust(
      () => ({ trusted: false, refusal: "worktree-manifest-drift" }),
      vi.fn(),
      controller.signal,
    );
    controller.abort();
    await expect(outcome).resolves.toBe("cancelled");
  });
});

// Trusted unless a test says otherwise, so every case that is not about script trust keeps its
// single-attempt behaviour and never announces a decision.
// The runner returns its report beside the orchestrator's failure output (ADR-0126 D3); these
// doubles produce the report and the helper wraps it in the outcome the port actually consumes, so
// a fixture that only cares about the report keeps saying exactly that.
// Like the runner, it tells when the plan starts, unless the fixture ends before that.
type ReportRunner = (
  input: VerificationRunInput,
  signal: AbortSignal,
) => Promise<VerificationReport>;

function outcomeRunner(
  runToReport: ReportRunner,
  failureOutput: readonly VerificationStepOutput[] = [],
  ran: { readonly packageDir?: string; readonly startsNothing?: true } = {},
): VerificationRunnerManager["runToReport"] {
  const { startsNothing, ...resolved } = ran;
  return async (input, signal) => {
    if (startsNothing === undefined) input.onPlanStart?.();
    return { report: await runToReport(input, signal), failureOutput, ...resolved };
  };
}

function verificationRunnerOptions(options: {
  readonly runToReport: ReportRunner;
  readonly scriptTrustFor?: VerificationRunnerManager["scriptTrustFor"];
  readonly requestOperatorDecision?: (
    decision: CodingWorkbenchEventDecision,
    outcome?: CodingWorkbenchAuxiliaryStatus,
  ) => void;
  // #3452: the orchestrator's redacted output tail(s) the port hands back beside the report
  // (ADR-0126 D3). Defaulted to none, exactly as before, so only a test that cares provides one.
  readonly failureOutput?: readonly VerificationStepOutput[];
  readonly ran?: Parameters<typeof outcomeRunner>[2];
}): Pick<
  Parameters<typeof createProductionManagedWorktreeToolFacade>[0],
  "verificationRunner" | "requestOperatorDecision"
> {
  return {
    verificationRunner: {
      runToReport: outcomeRunner(options.runToReport, options.failureOutput, options.ran),
      scriptTrustFor:
        options.scriptTrustFor ??
        ((): ScriptTrustDecision => ({ trusted: true, basis: "repository" })),
    },
    ...(options.requestOperatorDecision === undefined
      ? {}
      : { requestOperatorDecision: options.requestOperatorDecision }),
  };
}

function folderKindOption(kind: "folder" | undefined): { readonly workspaceKind?: "folder" } {
  return kind === undefined ? {} : { workspaceKind: kind };
}

// The facts the verification fixture grants; `delivery` adds the delivery action classes and scopes.
function deliveryFacts(delivery: boolean): Pick<typeof FACTS, "actionClasses" | "connectorScopes"> {
  const base = ["workspace-read", "workspace-write", "verification", "command-execution"] as const;
  return delivery
    ? {
        actionClasses: [...base, "delivery-substrate", "connector-access"],
        connectorScopes: ["source-control.read", "source-control.write"],
      }
    : { actionClasses: [...base], connectorScopes: FACTS.connectorScopes };
}

function verificationFacadeMode(options: {
  readonly effectiveMode?: ProductionManagedWorktreeToolInput["effectiveMode"];
}): ProductionManagedWorktreeToolInput["effectiveMode"] {
  return options.effectiveMode ?? "autonomous-delivery";
}

function verificationFacade(options: {
  readonly windowsMappedShell?: boolean | undefined;
  readonly onWindowsWorkbenchHost?: (() => void) | undefined;
  readonly verificationBlocked?: ProductionManagedWorktreeToolInput["verificationBlocked"];
  readonly verificationAdmitted?: ProductionManagedWorktreeToolInput["verificationAdmitted"];
  readonly verificationRevision?: (() => number | undefined) | undefined;
  readonly ciRepairBudget?: CiRepairExecutionBudget;
  readonly approvalProofVerifier?: ReturnType<typeof createCodingToolApprovalBridge>;
  readonly verifiedCommitService?: VerifiedCommitService;
  readonly runtimeGitService?: RuntimeGitService;
  readonly workspaceKind?: "folder";
  readonly deliveryGranted?: boolean;
  readonly requestStageApproval?: (proposalId: string) => void;
  readonly log?: ServerLogEvent[];
  readonly events?: CodingWorkbenchRuntimeEvent[];
  readonly onRuntimeEvent?: (event: CodingWorkbenchRuntimeEvent) => void;
  readonly ciObservationService?: CiObservationService;
  readonly runToReport: ReportRunner;
  readonly scriptTrustFor?: VerificationRunnerManager["scriptTrustFor"];
  readonly requestOperatorDecision?: (
    decision: CodingWorkbenchEventDecision,
    outcome?: CodingWorkbenchAuxiliaryStatus,
  ) => void;
  readonly failureOutput?: readonly VerificationStepOutput[];
  readonly ran?: Parameters<typeof outcomeRunner>[2];
  readonly workspaceRoot?: string;
  readonly toolProfile?: ProductionManagedWorktreeToolInput["toolProfile"];
  readonly effectiveMode?: ProductionManagedWorktreeToolInput["effectiveMode"];
  readonly records: ServerDiagnosticRecord[];
}): ReturnType<typeof createProductionManagedWorktreeToolFacade> {
  return createProductionManagedWorktreeToolFacade({
    toolProfile: options.toolProfile,
    windowsMappedShell: options.windowsMappedShell,
    onWindowsWorkbenchHost: options.onWindowsWorkbenchHost,
    ...folderKindOption(options.workspaceKind),
    verificationRevision: options.verificationRevision,
    verificationBlocked: options.verificationBlocked,
    verificationAdmitted: options.verificationAdmitted,
    ...(options.ciRepairBudget === undefined ? {} : { ciRepairBudget: options.ciRepairBudget }),
    ...(options.approvalProofVerifier === undefined
      ? {}
      : { approvalProofVerifier: options.approvalProofVerifier }),
    ...(options.verifiedCommitService === undefined
      ? {}
      : { verifiedCommitService: options.verifiedCommitService }),
    ...(options.runtimeGitService === undefined
      ? {}
      : { runtimeGitService: options.runtimeGitService }),
    ...(options.requestStageApproval === undefined
      ? {}
      : { requestStageApproval: options.requestStageApproval }),
    ...(options.ciObservationService === undefined
      ? {}
      : { ciObservationService: options.ciObservationService }),
    authority: {
      revalidateCapabilityForMutation: () => ({
        ok: true as const,
        envelope: authorizedEnvelope(true),
      }),
      resolveCapabilityForDelegation: () => ({
        ok: true as const,
        envelope: authorizedEnvelope(true),
      }),
    },
    authorityRef: { runId: "run-verification-3", envelopeDigest: DIGEST },
    workspaceRoot: options.workspaceRoot ?? "/managed/worktree",
    resolveWorkspaceRootAccess:
      options.workspaceRoot === undefined
        ? resolveWorkspaceRootAccess
        : (): WorkspaceRootAccess => ({
            kind: "managed-task" as const,
            canonicalRoot: options.workspaceRoot ?? "/managed/worktree",
            fs: nodeWorkspaceFs,
            repositoryRoot: options.workspaceRoot ?? "/managed/worktree",
          }),
    authorityExpiresAt: "2099-01-01T00:00:00.000Z",
    effectiveMode: verificationFacadeMode(options),
    deploymentCeiling: "autonomous-delivery",
    liveFacts: () => ({
      ...FACTS,
      ...deliveryFacts(options.deliveryGranted === true),
    }),
    secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
    editorAgentClient: {
      action: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: "route" as const, code: "denied", message: "denied" },
        }),
    },
    invocationRegistry: createCodingToolInvocationRegistry(),
    ...verificationRunnerOptions(options),
    diagnostics: { record: (record): void => void options.records.push(record) },
    ...(options.log === undefined
      ? {}
      : { activityLog: { write: (event): void => void options.log?.push(event) } }),
    onRuntimeEvent: (event): void => {
      options.events?.push(event);
      options.onRuntimeEvent?.(event);
    },
  });
}

function generatedGovernedContent(value: unknown): unknown {
  if (
    typeof value !== "object" ||
    value === null ||
    !("content" in value) ||
    typeof value.content !== "string"
  )
    throw new TypeError("Expected native V2 tool content");
  return JSON.parse(value.content.split("\n", 1)[0] ?? "") as unknown;
}

interface GeneratedGovernedTool {
  readonly execute: (
    args: Readonly<Record<string, unknown>>,
    context: {
      readonly sessionID: string;
      readonly callID: string;
      readonly abort: AbortSignal;
      readonly ask: (request: Record<string, unknown>) => Promise<void>;
    },
  ) => Promise<unknown>;
}

function generatedToolContext(callID: string): Parameters<GeneratedGovernedTool["execute"]>[1] {
  return {
    sessionID: "session-native-target",
    callID,
    abort: new AbortController().signal,
    ask: (): Promise<void> => Promise.resolve(),
  };
}

async function loadGeneratedGovernedTool(
  fetchImpl: typeof fetch,
  name = "keiko_verification",
): Promise<GeneratedGovernedTool> {
  const source = createGeneratedOpenCodeV2Plugins().keiko_governed_tools;
  if (source === undefined) throw new Error("keiko_verification tool source missing");
  const value: unknown = new Script(
    `${source.replace("export default", "const generated =")}\ngenerated;`,
  ).runInNewContext({
    process: {
      env: {
        KEIKO_CODING_MODE: "autonomous-delivery",
        KEIKO_TOOL_FACADE_URL: "https://tool-facade.internal/invoke",
        KEIKO_TOOL_FACADE_CAPABILITY: "runtime-capability",
      },
    },
    fetch: fetchImpl,
    crypto: globalThis.crypto,
    AbortController,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    setTimeout,
    clearTimeout,
  });
  return registeredGovernedTool(value, name);
}

async function registeredGovernedTool(
  plugin: unknown,
  name: string,
): Promise<GeneratedGovernedTool> {
  if (
    typeof plugin !== "object" ||
    plugin === null ||
    !("setup" in plugin) ||
    typeof plugin.setup !== "function"
  )
    throw new TypeError("generated verification plugin invalid");
  let registered: unknown;
  const setup = plugin.setup as (ctx: unknown) => Promise<void>;
  await setup({
    tool: {
      hook: (): Promise<unknown> => Promise.resolve({ dispose: (): void => undefined }),
      transform: (transform: (editor: unknown) => void): void => {
        transform({
          add: (tool: unknown): void => {
            if (typeof tool === "object" && tool !== null && "name" in tool && tool.name === name)
              registered = tool;
          },
        });
      },
    },
  });
  if (
    typeof registered !== "object" ||
    registered === null ||
    !("execute" in registered) ||
    typeof registered.execute !== "function"
  )
    throw new TypeError("generated verification tool invalid");
  return registered as GeneratedGovernedTool;
}

const GOVERNED_RUN_ID = "run-governed-3625";

// A commit facade in Ask for approval: a commit proposal waits for the operator instead of being
// released by full-access policy.
function governedCommitFacade(options: {
  readonly service: VerifiedCommitService;
  readonly runtimeGitService?: RuntimeGitService;
  readonly draftDeliveryService?: DraftDeliveryService;
  readonly approvals: ReturnType<typeof createCodingToolApprovalBridge>;
  readonly requestCommitApproval: (proposalId: string) => void;
  readonly activityLog: ServerLogEvent[];
}): ReturnType<typeof createProductionManagedWorktreeToolFacade> {
  const envelope = governedEnvelope();
  return createProductionManagedWorktreeToolFacade({
    verifiedCommitService: options.service,
    ...(options.runtimeGitService === undefined
      ? {}
      : { runtimeGitService: options.runtimeGitService }),
    ...(options.draftDeliveryService === undefined
      ? {}
      : { draftDeliveryService: options.draftDeliveryService }),
    requestCommitApproval: options.requestCommitApproval,
    approvalProofVerifier: options.approvals,
    authority: {
      revalidateCapabilityForMutation: () => ({ ok: true as const, envelope }),
      resolveCapabilityForDelegation: () => ({ ok: true as const, envelope }),
    },
    authorityRef: { runId: GOVERNED_RUN_ID, envelopeDigest: DIGEST },
    workspaceRoot: "/managed/worktree",
    resolveWorkspaceRootAccess,
    authorityExpiresAt: "2099-01-01T00:00:00.000Z",
    effectiveMode: "governed-assist",
    deploymentCeiling: "autonomous-delivery",
    liveFacts: () => ({
      ...FACTS,
      actionClasses: [
        "workspace-read",
        "workspace-write",
        "verification",
        "delivery-substrate",
        "connector-access",
      ],
      connectorScopes: ["source-control.read", "source-control.write"],
    }),
    secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
    editorAgentClient: {
      action: () =>
        Promise.resolve({
          ok: false as const,
          error: { kind: "route" as const, code: "denied", message: "denied" },
        }),
    },
    invocationRegistry: createCodingToolInvocationRegistry(),
    verificationRunner: { runToReport: vi.fn() },
    activityLog: { write: (event): void => void options.activityLog.push(event) },
    onRuntimeEvent: vi.fn(),
  });
}

function governedEnvelope(): never {
  const authorized = authorizedEnvelope() as unknown as {
    readonly authority: Record<string, unknown>;
  };
  return {
    ...authorized,
    authority: { ...authorized.authority, effectiveMode: "governed-assist" },
  } as never;
}

function verificationService(): VerifiedCommitService {
  return {
    beginVerification: vi.fn(() => Promise.resolve({ kind: "ticket" as const, ticket: {} })),
    completeVerification: vi.fn(() => Promise.resolve(true)),
    observeVerification: vi.fn(),
    propose: vi.fn(),
    approve: vi.fn(),
    issueApproval: vi.fn(),
    execute: vi.fn(),
    matchesApproval: vi.fn(),
    consumeApproval: vi.fn(),
    executeApproved: vi.fn(),
    review: vi.fn(),
    invalidate: vi.fn(),
    reconcile: vi.fn(),
  };
}

function authorizedEnvelope(network = false): never {
  return {
    authority: {
      effectiveMode: "autonomous-delivery",
      actionClasses: [
        "workspace-read",
        "workspace-write",
        "verification",
        "command-execution",
        "delivery-substrate",
        "connector-access",
        ...(network ? ["network-egress"] : []),
      ],
      connectorScopes: ["source-control.read", "source-control.write"],
      commandPolicy: {
        mode: "allowlisted",
        allow: ["npm-script:test"],
        deny: [],
        maxCommandTimeoutMs: 10_000,
        requirePerCommandApproval: false,
      },
      networkPolicy: {
        mode: network ? "governed-egress" : "deny-all",
        allowLoopback: false,
        connectorScopes: network ? ["source-control.read", "source-control.write"] : [],
      },
    },
  } as never;
}

// Run 12 (2026-09-10): a verification refused while its sibling waited on the operator's trust
// decision was logged as `verification-authority-revoked` and nothing else, although three different
// conditions produce that one code. The condition is the diagnostic's `code`; these pins hold the
// mapping so the next refusal in a customer log names what actually fired.
describe("verificationLivenessRefusal", () => {
  const liveInput = {
    workspaceRoot: "/managed/worktree",
    liveFacts: (): CodingWorkbenchRuntimeAuthorityFacts => FACTS,
    resolveWorkspaceRootAccess,
    authorityExpiresAt: "2099-01-01T00:00:00.000Z",
  };
  const liveGuard = { check: (): boolean => true };

  it("names an aborted signal before anything else", () => {
    const controller = new AbortController();
    controller.abort();
    expect(verificationLivenessRefusal(liveInput, { check: () => false }, controller.signal)).toBe(
      "signal-aborted",
    );
  });

  it("names a rejecting guard", () => {
    expect(verificationLivenessRefusal(liveInput, { check: () => false }, undefined)).toBe(
      "guard-rejected",
    );
  });

  it.each([
    [
      "a workspace that no longer resolves as a managed task",
      { resolveWorkspaceRootAccess: (): WorkspaceRootAccess | undefined => undefined },
    ],
    ["an expired authority", { authorityExpiresAt: "2000-01-01T00:00:00.000Z" }],
    [
      "live facts that throw",
      {
        liveFacts: (): CodingWorkbenchRuntimeAuthorityFacts => {
          throw new Error("facts unavailable");
        },
      },
    ],
  ] as const)("names a run that is not live: %s", (_label, override) => {
    expect(verificationLivenessRefusal({ ...liveInput, ...override }, liveGuard, undefined)).toBe(
      "run-not-live",
    );
  });

  it("reports nothing while every condition holds", () => {
    expect(
      verificationLivenessRefusal(liveInput, liveGuard, new AbortController().signal),
    ).toBeUndefined();
  });
});

// Real minted runtime authority and the real snapshot codec, with a hermetic helper transport.
function clockedApprovalVerification(): {
  readonly deadline: number;
  readonly started: Promise<void>;
  readonly runner: ReportRunner;
  readonly events: readonly CodingWorkbenchRuntimeEvent[];
  readonly run: () => Promise<CodingToolResult>;
  readonly finish: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
} {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(RUNTIME_NOW));
  const runtime = catalogRuntimeFixture("governed-assist");
  onTestFinished(() => {
    runtime.dispose();
    vi.useRealTimers();
  });
  const workspace = snapshotWorkspaceInput(runtime);
  const signalOwner = new AbortController();
  const started = deferred<undefined>();
  const result = deferred<VerificationReport>();
  const events: CodingWorkbenchRuntimeEvent[] = [];
  const runner = vi.fn(() => {
    started.resolve(undefined);
    return result.promise;
  });
  const facade = createProductionManagedWorktreeToolFacade({
    authority: runtime.authority,
    authorityRef: runtime.minted.authorityRef,
    workspaceRoot: runtime.root,
    authorityExpiresAt: runtime.trusted.expiresAt,
    deploymentCeiling: "governed-assist",
    effectiveMode: "governed-assist",
    workspaceKind: "folder",
    liveFacts: () => productionRuntimeAuthorityFacts(workspace, runtime.trusted),
    resolveWorkspaceRootAccess: () => ({
      kind: "managed-task",
      canonicalRoot: runtime.root,
      repositoryRoot: runtime.root,
      fs: nodeWorkspaceFs,
    }),
    secureWorkspaceTextRead: { readText: () => Promise.resolve({ ok: false, reason: "denied" }) },
    editorAgentClient: { action: vi.fn() },
    onRuntimeEvent: (event): void => {
      events.push(event);
    },
    ...verificationRunnerOptions({ runToReport: runner }),
    approvalProofVerifier: runtime.approval,
    invocationRegistry: createCodingToolInvocationRegistry(),
  });
  const request = {
    action: "verification",
    verifierId: "test",
    actionId: "approved-long-check",
    idempotencyKey: "approved-long-check",
  } as const;
  const { runId } = runtime.minted.authorityRef;
  const proof = {
    approvalId: request.actionId,
    approvalDigest: codingToolApprovalBindingDigest(runId, request),
  };
  const nowMs = Date.parse(RUNTIME_NOW);
  const deadline = nowMs + 60 * 60 * 1_000;
  expect(
    runtime.approval.observePermission({
      runId,
      requestId: "check-approval",
      action: request.action,
      actionId: request.actionId,
      idempotencyKey: request.idempotencyKey,
      targetId: request.verifierId,
      proof,
      requestingSignal: signalOwner.signal,
      expiresAt: new Date(deadline).toISOString(),
      nowMs,
    }),
  ).toBe(true);
  expect(
    runtime.approval.activatePermission({
      runId,
      requestId: "check-approval",
      approvalAuthorityDigest: DIGEST,
      expiresAtMs: deadline,
      nowMs,
    }),
  ).toBe(true);
  return {
    deadline,
    started: started.promise,
    runner,
    events,
    run: () =>
      facade.execute({
        capability: runtime.minted.toolFacadeCapability,
        body: JSON.stringify({ ...request, approvalProof: proof }),
      }),
    finish: (): void => {
      result.resolve({ ...verificationReport("passed"), workspaceRoot: runtime.root });
    },
    cancel: (): void => {
      signalOwner.abort();
    },
    stop: (): void => {
      expect(runtime.authority.transition(runId, "stopping", new Date().toISOString())).toBe(true);
    },
  };
}

describe("Workbench approval expiry at redemption", () => {
  it.each(["finished", "stopped", "request ended"] as const)(
    "reports a %s approved check correctly after its approval window closes",
    async (outcome) => {
      const fixture = clockedApprovalVerification();
      vi.setSystemTime(new Date(fixture.deadline - 5 * 60 * 1_000));
      const completion = fixture.run();
      await Promise.race([
        fixture.started,
        completion.then((): never => {
          throw new Error("The approved check did not start");
        }),
      ]);
      vi.setSystemTime(new Date(fixture.deadline + 5 * 60 * 1_000));
      if (outcome === "stopped") fixture.stop();
      if (outcome === "request ended") fixture.cancel();
      fixture.finish();
      expect(await completion).toMatchObject({
        status: outcome === "finished" ? "completed" : "denied",
      });
      const summaries = fixture.events.filter(({ kind }) => kind === "verification-summarized");
      expect(summaries).toHaveLength(outcome === "finished" ? 1 : 0);
    },
  );

  it("refuses an unused check approval at its deadline", async () => {
    const fixture = clockedApprovalVerification();
    vi.setSystemTime(new Date(fixture.deadline));
    expect((await fixture.run()).status).toBe("denied");
    expect(fixture.runner).not.toHaveBeenCalled();
    expect(fixture.events.some(({ kind }) => kind === "verification-summarized")).toBe(false);
  });
});

function snapshotWorkspaceInput(
  f: ReturnType<typeof catalogRuntimeFixture>,
): ProductionWorkspaceAuthorityInput {
  const c = f.trusted;
  const active = {
    instance: {
      workspaceId: c.workspaceId,
      repositoryId: c.projectId,
      repositoryRoot: f.root,
      managedWorktreePath: f.root,
      taskId: c.taskId,
      taskBranch: c.branchRef,
      baseBranch: c.branch.baseRef,
      lastVerifiedHead: "1".repeat(40),
      lifecycleState: "active",
      health: "healthy",
      driftMarkers: [],
    },
    binding: { activeRoot: f.root },
  };
  return {
    workspaceLifecycle: {
      getActive: () => active,
      getBoundWorkspace: () => active,
    } as unknown as WorkspaceLifecycleService,
    managedTaskWorkspaceRoot: dirname(dirname(f.root)),
    deploymentCeiling: "autonomous-delivery",
    readWorkspaceHead: () => "1".repeat(40),
    now: () => new Date(RUNTIME_NOW),
  };
}

function snapshotFrame(path: string, rich = true): Buffer {
  const fd = openSync(path, "r");
  try {
    const info = fstatSync(fd);
    const bytes = readFileSync(fd);
    if (!rich) return encodeSecureWorkspaceReadResponse({ status: "ok", bytes });
    return encodeSecureWorkspaceSnapshotResponse({
      status: "ok",
      bytes,
      info: { type: "file", size: info.size, mtimeMs: info.mtimeMs },
    });
  } finally {
    closeSync(fd);
  }
}

function privateSnapshotFixture(
  text: string,
  options: {
    readonly ciRepairBudget?: CiRepairExecutionBudget;
    readonly snapshotAvailable?: boolean;
  } = {},
): {
  readonly facade: ReturnType<typeof createProductionManagedWorktreeToolFacade>;
  readonly runtime: ReturnType<typeof catalogRuntimeFixture>;
  readonly processRun: ReturnType<typeof vi.fn<SecureWorkspaceTextReadProcess["run"]>>;
  readonly activity: ServerLogEvent[];
  readonly registry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly liveFacts: () => CodingWorkbenchRuntimeAuthorityFacts;
} {
  const runtime = catalogRuntimeFixture("autonomous-delivery");
  const input = snapshotWorkspaceInput(runtime);
  writeFileSync(join(runtime.root, "fixture.ts"), text);
  const processRun = vi.fn<SecureWorkspaceTextReadProcess["run"]>(({ stdin }) =>
    Promise.resolve(
      snapshotFrame(
        join(runtime.root, "fixture.ts"),
        Buffer.from(stdin.subarray(0, 4)).toString("ascii") === "KSR2",
      ),
    ),
  );
  const secureWorkspaceTextRead = createSecureWorkspaceTextReadPort({
    resolveWorkspaceRoot: () => runtime.root,
    artifact: {
      target: "darwin-arm64",
      installRelativePath: "runtime/native/keiko-secure-workspace-read",
      sha256: DIGEST,
      protocol: "KSR1/KSS1",
      snapshotProtocol: "KSR2/KSS2",
      sourceCommit: "b".repeat(40),
      sourceTreeSha256: DIGEST,
      signed: true,
    },
    artifactVerifier: { verify: () => true },
    platform: { os: "darwin", arch: "arm64" },
    processFactory: { create: () => ({ run: processRun }) },
  });
  const activity: ServerLogEvent[] = [];
  const registry = createCodingToolInvocationRegistry({ now: () => Date.parse(RUNTIME_NOW) });
  const liveFacts = (): CodingWorkbenchRuntimeAuthorityFacts =>
    productionRuntimeAuthorityFacts(input, runtime.trusted);
  const facade = createProductionManagedWorktreeToolFacade({
    authority: runtime.authority,
    authorityRef: runtime.minted.authorityRef,
    workspaceRoot: runtime.root,
    authorityExpiresAt: runtime.trusted.expiresAt,
    deploymentCeiling: "autonomous-delivery",
    effectiveMode: "autonomous-delivery",
    liveFacts,
    resolveWorkspaceRootAccess: () => ({
      kind: "managed-task",
      canonicalRoot: runtime.root,
      repositoryRoot: runtime.root,
      fs: nodeWorkspaceFs,
    }),
    secureWorkspaceTextRead:
      options.snapshotAvailable === false
        ? { readText: secureWorkspaceTextRead.readText.bind(secureWorkspaceTextRead) }
        : secureWorkspaceTextRead,
    ...(options.ciRepairBudget === undefined ? {} : { ciRepairBudget: options.ciRepairBudget }),
    editorAgentClient: { action: vi.fn() },
    onRuntimeEvent: vi.fn(),
    verificationRunner: { runToReport: vi.fn() },
    invocationRegistry: registry,
    activityLog: { write: (event): void => void activity.push(event) },
  });
  return { facade, runtime, processRun, activity, registry, liveFacts };
}

function privateSnapshotInput(
  f: ReturnType<typeof privateSnapshotFixture>,
  overrides: Readonly<Record<string, unknown>> = {},
): {
  readonly capability: string;
  readonly body: string;
} {
  return {
    capability: f.runtime.minted.toolFacadeCapability,
    body: JSON.stringify({
      action: "read",
      relativePath: "fixture.ts",
      actionId: "native-snapshot-1",
      idempotencyKey: "native-snapshot-1",
      ...overrides,
    }),
  };
}

describe("inactive private native text snapshot admission", () => {
  const disposals: (() => void)[] = [];
  afterEach(() => {
    vi.useRealTimers();
    for (const dispose of disposals.splice(0)) dispose();
  });
  function fixture(
    text: string,
    options: Parameters<typeof privateSnapshotFixture>[1] = {},
  ): ReturnType<typeof privateSnapshotFixture> {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(RUNTIME_NOW));
    const f = privateSnapshotFixture(text, options);
    disposals.push(f.runtime.dispose);
    return f;
  }

  it.each([
    ["bytes", "x".repeat(CODING_TOOL_MAX_READ_BYTES + 1)],
    ["lines", "safe source\n".repeat(CODING_TOOL_READ_MAX_WINDOW_LINES + 1)],
  ])(
    "completes a whole-file %s snapshot beyond the public model read window",
    async (_kind, text) => {
      const f = fixture(text);
      const result = await f.facade.nativeTextRead?.readTextSnapshot(privateSnapshotInput(f));
      expect(result).toMatchObject({ ok: true, text, info: { type: "file" } });
      expect(f.processRun).toHaveBeenCalledOnce();
    },
  );

  it("settles the actual same-FD pre-epoch timestamp snapshot without rewriting metadata", async (testContext) => {
    const f = fixture("Pre-epoch file content");
    const path = join(f.runtime.root, "fixture.ts");
    const timestamp = new Date("1969-12-31T23:59:58.000Z");
    utimesSync(path, timestamp, timestamp);
    const fd = openSync(path, "r");
    let mtimeMs: number;
    try {
      mtimeMs = fstatSync(fd).mtimeMs;
    } finally {
      closeSync(fd);
    }
    expect(Number.isFinite(mtimeMs)).toBe(true);
    // Windows' utimes wraps a pre-epoch time to an unsigned 32-bit second count, so this host
    // cannot plant the fixture the case is about; every other host must.
    if (WINDOWS_HOST && mtimeMs >= 0) testContext.skip(WINDOWS_PRE_EPOCH_MTIME_SKIP);
    expect(mtimeMs).toBeLessThan(0);
    const result = await f.facade.nativeTextRead?.readTextSnapshot(privateSnapshotInput(f));
    expect(result).toMatchObject({ ok: true, info: { type: "file", mtimeMs } });
    expect(f.processRun).toHaveBeenCalledOnce();
    expect(
      f.activity.find((event) => event.op === "tool-catalog.invocation-settled")?.extra,
    ).toMatchObject({
      toolCanonicalId: "keiko.native.workspace.text.snapshot",
      status: "completed",
      reason: "none",
    });
  });

  it("keeps the actual completion receipt compact and refuses receipt-only replay", async () => {
    const text = "PRIVATE_NATIVE_TEXT_SENTINEL".repeat(3000);
    const f = fixture(text);
    const input = privateSnapshotInput(f);
    const result = await f.facade.nativeTextRead?.readTextSnapshot(input);
    expect(result).toMatchObject({ ok: true, text });
    const retained = f.registry.inspect({
      runId: f.runtime.minted.authorityRef.runId,
      actionId: "native-snapshot-1",
      idempotencyKey: "native-snapshot-1",
    });
    expect(retained).toMatchObject({
      kind: "terminal",
      receipt: { status: "completed", effectStarted: true, budgetDisposition: "committed" },
    });
    expect(JSON.stringify(retained)).not.toContain(text);
    expect(JSON.stringify(retained)).not.toContain("snapshot");
    const settled = f.activity.filter((event) => event.op === "tool-catalog.invocation-settled");
    expect(settled).toHaveLength(1);
    expect(settled[0]?.extra).toMatchObject({
      toolCanonicalId: "keiko.native.workspace.text.snapshot",
      toolContractVersion: 1,
      status: "completed",
      reason: "none",
    });
    expect(Number(settled[0]?.extra?.outputBytes)).toBeLessThan(1024);
    const logs = JSON.stringify(f.activity);
    expect(logs).not.toContain("PRIVATE_NATIVE_TEXT_SENTINEL");
    expect(logs).not.toContain("fixture.ts");
    expect(logs).not.toContain(f.runtime.minted.toolFacadeCapability);
    await expect(f.facade.nativeTextRead?.readTextSnapshot(input)).resolves.toEqual({
      ok: false,
      reason: "dispatch-refused",
    });
    expect(f.processRun).toHaveBeenCalledOnce();
  });

  it.each([
    { startLine: 1 },
    { maxLines: 1 },
    { startLine: 1, maxLines: 5000 },
    { purpose: "native-instructions" },
    { profile: "code-mode" },
    { module: "private" },
    { action: "discover", query: "*", maxResults: 1 },
  ])("refuses windows and untrusted selectors before admission: %j", async (extra) => {
    const f = fixture("safe source\n");
    await expect(
      f.facade.nativeTextRead?.readTextSnapshot(privateSnapshotInput(f, extra)),
    ).resolves.toEqual({ ok: false, reason: "invalid-request" });
    expect(f.processRun).not.toHaveBeenCalled();
    expect(f.activity.map((event) => event.op)).toContain("tool-catalog.dispatch-unbound");
    expect(f.activity.map((event) => event.op)).not.toContain("tool-catalog.invocation-started");
  });

  it("refuses sensitive paths before the actual helper transport", async () => {
    const f = fixture("safe source\n");
    const result = await f.facade.nativeTextRead?.readTextSnapshot(
      privateSnapshotInput(f, { relativePath: ".env" }),
    );
    expect(result).toMatchObject({ ok: false });
    expect(f.processRun).not.toHaveBeenCalled();
    expect(result).toEqual({ ok: false, reason: "invalid-request" });
    expect(f.activity.map((event) => event.op)).toContain("tool-catalog.dispatch-unbound");
  });

  it("refuses an unavailable rich producer without calling legacy IO", async () => {
    const f = fixture("safe source\n", { snapshotAvailable: false });
    await expect(
      f.facade.nativeTextRead?.readTextSnapshot(privateSnapshotInput(f)),
    ).resolves.toEqual({ ok: false, reason: "snapshot-unavailable" });
    expect(f.processRun).not.toHaveBeenCalled();
    expect(
      f.activity.find((event) => event.op === "tool-catalog.invocation-settled")?.extra,
    ).toMatchObject({ status: "invalid", reason: "unsupported-capability" });
  });

  it("honors exhausted genuine runtime tool authority before IO", async () => {
    const f = fixture("safe source\n");
    const charged = f.runtime.authority.resolveCapabilityForDelegation({
      capability: f.runtime.minted.toolFacadeCapability,
      adapterKind: "model-gateway-sidecar",
      liveFacts: f.liveFacts(),
      delegationId: "consume-authorized-budget",
      idempotencyKey: "consume-authorized-budget",
      usage: { toolCalls: f.runtime.trusted.budget.maxToolCalls, patchBytes: 0 },
      workspaceRoot: f.runtime.root,
      deploymentCeiling: "autonomous-delivery",
      nowIso: RUNTIME_NOW,
    });
    expect(charged.ok).toBe(true);
    await expect(
      f.facade.nativeTextRead?.readTextSnapshot(privateSnapshotInput(f)),
    ).resolves.toEqual({ ok: false, reason: "dispatch-refused" });
    expect(f.processRun).not.toHaveBeenCalled();
    expect(
      f.activity.find((event) => event.op === "tool-catalog.invocation-settled")?.extra,
    ).toMatchObject({ status: "denied", reason: "hard-denial" });
  });

  it("honors the existing CI repair budget before snapshot IO", async () => {
    const admitTool = vi.fn(() => undefined);
    const f = fixture("safe source\n", {
      ciRepairBudget: {
        admitTool,
        admitModelCall: () => ({ accepted: true }),
        observed: vi.fn(),
      },
    });
    await expect(
      f.facade.nativeTextRead?.readTextSnapshot(privateSnapshotInput(f)),
    ).resolves.toEqual({ ok: false, reason: "dispatch-refused" });
    expect(admitTool).toHaveBeenCalledOnce();
    expect(f.processRun).not.toHaveBeenCalled();
    expect(
      f.activity.find((event) => event.op === "tool-catalog.invocation-settled")?.extra,
    ).toMatchObject({ status: "denied", reason: "budget-exhausted" });
  });

  it.each(["revocation", "expiry", "cancellation"] as const)(
    "discards whole-file bytes after actual %s during IO",
    async (change) => {
      const f = fixture("PRIVATE_NATIVE_TEXT_SENTINEL");
      const abort = new AbortController();
      f.processRun.mockImplementationOnce(() => {
        if (change === "revocation") f.runtime.registry.revoke(f.runtime.minted.authorityRef);
        else if (change === "expiry")
          vi.setSystemTime(new Date(Date.parse(f.runtime.trusted.expiresAt) + 1));
        else abort.abort();
        return Promise.resolve(snapshotFrame(join(f.runtime.root, "fixture.ts")));
      });
      const result = await f.facade.nativeTextRead?.readTextSnapshot({
        ...privateSnapshotInput(f),
        signal: abort.signal,
      });
      expect(result).toMatchObject({ ok: false });
      expect(JSON.stringify(result)).not.toContain("PRIVATE_NATIVE_TEXT_SENTINEL");
      expect(f.processRun).toHaveBeenCalledOnce();
      expect(
        f.activity
          .filter((event) => event.op === "tool-catalog.invocation-settled")
          .every((event) => event.extra?.status !== "completed"),
      ).toBe(true);
    },
  );

  it("checks the same CI lease again before completing a genuine snapshot", async () => {
    let leaseLive = true;
    const settle = vi.fn();
    const f = fixture("PRIVATE_NATIVE_TEXT_SENTINEL", {
      ciRepairBudget: {
        admitTool: () => ({ check: (): boolean => leaseLive, settle }),
        admitModelCall: () => ({ accepted: true }),
        observed: vi.fn(),
      },
    });
    f.processRun.mockImplementationOnce(() => {
      leaseLive = false;
      return Promise.resolve(snapshotFrame(join(f.runtime.root, "fixture.ts")));
    });
    expect(await f.facade.nativeTextRead?.readTextSnapshot(privateSnapshotInput(f))).toMatchObject({
      ok: false,
    });
    expect(settle).toHaveBeenCalledOnce();
    expect(
      f.activity
        .filter((event) => event.op === "tool-catalog.invocation-settled")
        .every((event) => event.extra?.status !== "completed"),
    ).toBe(true);
  });

  it("keeps public model reads bounded even with the private whole-file facet installed", async () => {
    const f = fixture("x".repeat(CODING_TOOL_MAX_READ_BYTES + 1));
    const result = await f.facade.execute(privateSnapshotInput(f, { startLine: 1, maxLines: 1 }));
    expect(result).toMatchObject({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "workspace-read-too-large" }],
    });
    expect("snapshot" in result).toBe(false);
    expect("text" in result).toBe(false);
  });

  it("refuses an in-flight duplicate without a second admitted snapshot", async () => {
    const f = fixture("safe source\n");
    let release!: (frame: Uint8Array) => void;
    f.processRun.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const input = privateSnapshotInput(f);
    const first = f.facade.nativeTextRead?.readTextSnapshot(input);
    await vi.waitFor(() => {
      expect(f.processRun).toHaveBeenCalledOnce();
    });
    await expect(f.facade.nativeTextRead?.readTextSnapshot(input)).resolves.toEqual({
      ok: false,
      reason: "dispatch-refused",
    });
    expect(f.processRun).toHaveBeenCalledOnce();
    release(snapshotFrame(join(f.runtime.root, "fixture.ts")));
    await expect(first).resolves.toMatchObject({ ok: true, text: "safe source\n" });
  });

  it("refuses HTTP-origin material at the private server facet", async () => {
    const f = fixture("safe source\n");
    await expect(
      f.facade.nativeTextRead?.readTextSnapshot({
        ...privateSnapshotInput(f),
        headers: { origin: "https://private.invalid" },
      }),
    ).resolves.toEqual({ ok: false, reason: "invalid-request" });
    expect(f.processRun).not.toHaveBeenCalled();
    expect(f.activity.map((event) => event.op)).not.toContain("tool-catalog.invocation-started");
  });
});

function startingInstructionMint(): ReturnType<typeof catalogRuntimeFixture> {
  const base = catalogRuntimeFixture("autonomous-delivery");
  const trusted = { ...base.trusted, budget: { ...base.trusted.budget, maxToolCalls: 1 } };
  const registry = new EditorAgentAuthorityRegistry();
  const authority = new CodingRuntimeAuthorityService(
    registry,
    () => "run-1",
    () => "nonce-init",
    undefined,
    createInMemoryRuntimeCapabilityStore({ nowMs: () => Date.now() }),
  );
  const intent = {
    schemaVersion: "1" as const,
    requestId: "request-init",
    command: "start" as const,
    taskIntent: "Read accepted project instructions",
    requestedMode: "autonomous-delivery" as const,
    modelSource: "keiko-model-gateway" as const,
  };
  const confirmation = authority.confirmStart(
    intent,
    trusted.taskId,
    trusted.operatorId,
    RUNTIME_NOW,
  );
  const minted = authority.mintStart(intent, trusted, confirmation, RUNTIME_NOW);
  if (!minted.ok) throw new TypeError("Expected actual STARTING mint");
  return { ...base, trusted, registry, authority, minted };
}

interface InitialInstructionFixture {
  readonly facade: ReturnType<typeof createProductionManagedWorktreeToolFacade>;
  readonly facadeInput: ProductionManagedWorktreeToolInput;
  readonly projectionInput: Parameters<typeof createProductionAcceptedInitializationAuthority>[0];
  readonly runtime: ReturnType<typeof catalogRuntimeFixture>;
  readonly read: ReturnType<typeof vi.fn<SecureWorkspaceNativeFileIO["readBytes"]>>;
  readonly bytes: Uint8Array;
  readonly activity: ServerLogEvent[];
  readonly diagnostics: ServerDiagnosticRecord[];
  readonly controller: AbortController;
  readonly moveRoot: () => void;
}

function initialInstructionFixture(
  effect?: SecureWorkspaceNativeFileIO["readBytes"],
  makeProjection = true,
  secure?: SecureWorkspaceTextReadPort,
): InitialInstructionFixture {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(RUNTIME_NOW));
  const runtime = startingInstructionMint();
  const workspace = snapshotWorkspaceInput(runtime);
  const controller = new AbortController();
  let root = runtime.root;
  const access = (): WorkspaceRootAccess => ({
    kind: "managed-task" as const,
    canonicalRoot: root,
    repositoryRoot: runtime.root,
    fs: nodeWorkspaceFs,
  });
  const liveFacts = (): CodingWorkbenchRuntimeAuthorityFacts =>
    productionRuntimeAuthorityFacts(workspace, runtime.trusted);
  const projectionInput: InitialInstructionFixture["projectionInput"] = {
    minted: runtime.minted,
    authority: runtime.authority,
    context: runtime.trusted,
    liveFacts,
    resolveWorkspaceRootAccess: access,
    signal: controller.signal,
    now: () => new Date(),
  };
  const bytes = new TextEncoder().encode("PRIVATE_INITIAL_INSTRUCTIONS");
  const info = { type: "file" as const, size: bytes.length, mtimeMs: -2000 };
  const read = vi.fn<SecureWorkspaceNativeFileIO["readBytes"]>(
    effect ??
      ((): Promise<Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>> =>
        Promise.resolve({ ok: true, bytes, info })),
  );
  const activity: ServerLogEvent[] = [];
  const diagnostics: ServerDiagnosticRecord[] = [];
  const facadeInput: ProductionManagedWorktreeToolInput = {
    authority: runtime.authority,
    authorityRef: runtime.minted.authorityRef,
    workspaceRoot: runtime.root,
    authorityExpiresAt: runtime.trusted.expiresAt,
    deploymentCeiling: "autonomous-delivery" as const,
    effectiveMode: "autonomous-delivery" as const,
    liveFacts,
    resolveWorkspaceRootAccess: access,
    secureWorkspaceTextRead: secure ?? {
      readText: () => Promise.resolve({ ok: true as const, text: "public-read", byteCount: 11 }),
      nativeFileIO: {
        readBytes: read,
        stat: vi.fn(() => Promise.resolve({ ok: true as const, info })),
        list: vi.fn(() =>
          Promise.resolve({
            ok: true as const,
            info: { ...info, type: "directory" as const },
            entries: [],
          }),
        ),
      },
    },
    editorAgentClient: { action: vi.fn() },
    onRuntimeEvent: vi.fn(),
    verificationRunner: { runToReport: vi.fn() },
    invocationRegistry: createCodingToolInvocationRegistry(),
    activityLog: { write: (event: ServerLogEvent) => void activity.push(event) },
    diagnostics: { record: (event: ServerDiagnosticRecord) => void diagnostics.push(event) },
  };
  const initializationAuthority = makeProjection
    ? createProductionAcceptedInitializationAuthority(projectionInput)
    : undefined;
  const facade = createProductionManagedWorktreeToolFacade({
    ...facadeInput,
    initializationAuthority,
  });
  return {
    facade,
    facadeInput,
    projectionInput,
    runtime,
    read,
    bytes,
    activity,
    diagnostics,
    controller,
    moveRoot: (): void => {
      root = runtime.root + "-moved";
    },
  };
}

function initialInstructionSecurePort(
  resolveWorkspaceRoot: () => string,
  run: SecureWorkspaceTextReadProcess["run"],
): SecureWorkspaceTextReadPort {
  return createSecureWorkspaceTextReadPort({
    resolveWorkspaceRoot,
    artifact: {
      target: "darwin-arm64",
      installRelativePath: "runtime/native/keiko-secure-workspace-read",
      sha256: DIGEST,
      protocol: "KSR1/KSS1",
      nativeProtocol: "KSR3/KSS3",
      sourceCommit: "b".repeat(40),
      sourceTreeSha256: DIGEST,
      signed: true,
    },
    artifactVerifier: { verify: () => true },
    platform: { os: "darwin", arch: "arm64" },
    processFactory: { create: () => ({ run }) },
  });
}

function initialInstructionWaiterCount(secure: SecureWorkspaceTextReadPort): number {
  const waiters: unknown = Object.getOwnPropertyDescriptor(secure, "nativeWaiters")?.value;
  if (!Array.isArray(waiters)) throw new TypeError("Expected the actual secure-port waiter owner");
  return waiters.length;
}

describe("accepted initial instruction acquisition", () => {
  const instructionFixtures: ReturnType<typeof initialInstructionFixture>[] = [];
  afterEach(() => {
    for (const f of instructionFixtures.splice(0)) {
      f.facadeInput.invocationRegistry.dispose();
      f.runtime.dispose();
    }
    vi.useRealTimers();
  });
  function fixture(
    effect?: SecureWorkspaceNativeFileIO["readBytes"],
    projection = true,
    secure?: SecureWorkspaceTextReadPort,
  ): InitialInstructionFixture {
    const f = initialInstructionFixture(effect, projection, secure);
    instructionFixtures.push(f);
    return f;
  }

  it("retains the existing registered read formatter and redaction for initial metadata and bytes", async () => {
    const f = fixture();
    await f.facade.acceptedInitialization?.run(async (io) => {
      expect((await io.stat({ relativePath: "PRIVATE_INITIAL_PATH.md" })).ok).toBe(true);
      expect((await io.list({ relativePath: "PRIVATE_INITIAL_FOLDER" })).ok).toBe(true);
      expect((await io.readBytes({ relativePath: "PRIVATE_INITIAL_PATH.md" })).ok).toBe(true);
    });
    const records = f.activity
      .filter((e) => e.op === "coding-runtime.workspace-read")
      .map((event) =>
        expectActivityLogProof(
          "coding-runtime.workspace-read.emitted-line",
          formatActivityLogProofLine(event),
        ),
      );
    expect(records).toHaveLength(3);
    for (const record of records)
      expect(record).toMatchObject({
        state: "completed",
        purpose: "native-instructions",
        correlationId: correlationIdOrUnknown(f.runtime.minted.authorityRef.runId),
      });
    expect(JSON.stringify(records)).not.toContain("PRIVATE_INITIAL");
    expect(JSON.stringify(records)).not.toContain(f.runtime.root);
  });

  it.each([".env", "../escape.md"])(
    "refuses sensitive or escaped %s initial paths before private IO",
    async (relativePath) => {
      let root = "";
      const run = vi.fn<SecureWorkspaceTextReadProcess["run"]>();
      const secure = initialInstructionSecurePort(() => root, run);
      const f = fixture(undefined, true, secure);
      root = f.runtime.root;
      const reason = relativePath === ".env" ? "preflight-refused" : "denied";
      expect(
        await f.facade.acceptedInitialization?.run((io) => io.readBytes({ relativePath })),
      ).toEqual({ ok: true, value: { ok: false, reason } });
      expect(run).not.toHaveBeenCalled();
      expect(f.activity.at(-1)?.extra).toMatchObject({
        state: "failed",
        reason,
        purpose: "native-instructions",
      });
    },
  );

  it.each(["accessor", "inherited", "symbol", "range-extra", "range-accessor"])(
    "rejects %s request properties without invoking getters or admitting IO",
    async (shape) => {
      const f = fixture();
      const getter = vi.fn(() => "AGENTS.md");
      const request = { relativePath: "AGENTS.md" };
      if (shape === "accessor") Object.defineProperty(request, "relativePath", { get: getter });
      if (shape === "inherited") Object.setPrototypeOf(request, { purpose: "native-tool-io" });
      if (shape === "symbol") Object.defineProperty(request, Symbol("authority"), { value: true });
      if (shape === "range-extra")
        Object.assign(request, { range: { offset: 0, length: 1, purpose: "native-tool-io" } });
      if (shape === "range-accessor")
        Object.assign(request, {
          range: {
            get offset(): string {
              return getter();
            },
            length: 1,
          },
        });
      expect(await f.facade.acceptedInitialization?.run((io) => io.readBytes(request))).toEqual({
        ok: false,
        reason: "initialization-failed",
      });
      expect(getter).not.toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
      expect(f.diagnostics.at(-1)?.errorClass).toBe("TypeError");
    },
  );

  it.each(["acquisition", "postflight"])(
    "reports an actual %s current-authority technical exception as a closed initialization failure",
    async (phase) => {
      const f = fixture(undefined, false);
      let fail = false;
      const authority = createProductionAcceptedInitializationAuthority({
        ...f.projectionInput,
        resolveWorkspaceRootAccess: () => {
          if (fail) throw new Error("PRIVATE_CURRENT_AUTHORITY_ERROR_BODY");
          return f.projectionInput.resolveWorkspaceRootAccess();
        },
      });
      const facade = createProductionManagedWorktreeToolFacade({
        ...f.facadeInput,
        initializationAuthority: authority,
      });
      const initialize = vi.fn(async (io: CodingAcceptedInitializationReadPort) => {
        const read = await io.readBytes({ relativePath: "AGENTS.md" });
        expect(read.ok).toBe(true);
        fail = true;
        return "original-value";
      });
      fail = phase === "acquisition";
      expect(await facade.acceptedInitialization?.run(initialize)).toEqual({
        ok: false,
        reason: "initialization-failed",
      });
      expect(initialize).toHaveBeenCalledTimes(phase === "acquisition" ? 0 : 1);
      expect(f.read).toHaveBeenCalledTimes(phase === "acquisition" ? 0 : 1);
      expect(f.diagnostics.at(-1)?.code).toBe("initialization-failed");
      expect(f.diagnostics.at(-1)?.correlationId).toBe(
        correlationIdOrUnknown(f.runtime.minted.authorityRef.runId),
      );
      expect(JSON.stringify(f.diagnostics)).not.toContain("PRIVATE_CURRENT_AUTHORITY_ERROR_BODY");
    },
  );

  it("refuses selectors and logs the closed failure without exposing callback error bodies", async () => {
    const f = fixture();
    expect(
      await f.facade.acceptedInitialization?.run((io) =>
        io.readBytes({ relativePath: "AGENTS.md", purpose: "native-tool-io" } as never),
      ),
    ).toEqual({ ok: false, reason: "initialization-failed" });
    expect(f.read).not.toHaveBeenCalled();
    expect(f.diagnostics.at(-1)?.errorClass).toBe("TypeError");
  });

  it.each(["cancelled", "revoked", "expired", "root"] as const)(
    "revalidates %s queued initial reads without releasing eight held raw helper slots",
    async (change) => {
      let root = "";
      let release!: (packet: Buffer) => void;
      const held = new Promise<Buffer>((resolve) => {
        release = resolve;
      });
      const run = vi.fn<SecureWorkspaceTextReadProcess["run"]>(() => held);
      const secure = initialInstructionSecurePort(() => root, run);
      const f = fixture(undefined, true, secure);
      root = f.runtime.root;
      const native = secure.nativeFileIO;
      if (native === undefined) throw new TypeError("Expected the private native IO producer");
      const fills = Array.from({ length: 8 }, () =>
        native.readBytes({ relativePath: "fixture.ts" }),
      );
      let queued = 0;
      const pending = f.facade.acceptedInitialization?.run(async (io) => {
        const reads = Array.from({ length: 8 }, (_, index) => {
          queued++;
          return io.readBytes({ relativePath: `nested${String(index)}/AGENTS.md` });
        });
        return await Promise.all(reads);
      });
      try {
        await vi.waitFor(() => {
          expect(run).toHaveBeenCalledTimes(8);
          expect(queued).toBe(8);
          expect(initialInstructionWaiterCount(secure)).toBe(8);
        });
        if (change === "cancelled") f.controller.abort();
        if (change === "revoked") f.runtime.registry.revoke(f.runtime.minted.authorityRef);
        if (change === "root") f.moveRoot();
        if (change === "expired") vi.setSystemTime(new Date(f.runtime.trusted.expiresAt));
        if (change === "cancelled") {
          expect(await pending).toEqual({ ok: false, reason: "cancelled" });
          expect(initialInstructionWaiterCount(secure)).toBe(0);
          expect(await secure.readText({ relativePath: "fixture.ts" })).toEqual({
            ok: false,
            reason: "busy",
          });
        }
        release(Buffer.alloc(0));
        await Promise.all(fills);
        expect(await pending).toEqual({
          ok: false,
          reason: change === "cancelled" ? "cancelled" : "initialization-refused",
        });
        expect(run).toHaveBeenCalledTimes(8);
        expect(
          f.activity.filter(
            (e) =>
              e.op === "coding-runtime.workspace-read" &&
              e.extra?.purpose === "native-instructions",
          ),
        ).toHaveLength(8);
      } finally {
        release(Buffer.alloc(0));
        await Promise.all(fills);
        await pending;
      }
    },
  );

  it("offers the inactive initial facet only with the actual accepted STARTING projection", () => {
    const f = fixture();
    expect(f.runtime.authority.state().state).toBe("starting");
    expect(f.facade.acceptedInitialization?.run).toBeTypeOf("function");
    expect(fixture(undefined, false).facade.acceptedInitialization).toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
  });

  it("keeps actual one-tool mint usage zero for initial reads, then admits exactly one real tool", async () => {
    const f = fixture();
    const admit = vi.spyOn(f.runtime.authority, "resolveCapabilityForDelegation");
    const fits = (): boolean =>
      f.runtime.registry.runtimeDelegationFits(
        f.runtime.minted.authorityRef,
        f.runtime.root,
        "autonomous-delivery",
        { toolCalls: 1, patchBytes: 0 },
        RUNTIME_NOW,
      );
    const result = await f.facade.acceptedInitialization?.run(async (io) => {
      for (const relativePath of ["AGENTS.md", "nested/AGENTS.md"])
        expect((await io.readBytes({ relativePath })).ok).toBe(true);
      return "original-native-value";
    });
    expect(result).toEqual({ ok: true, value: "original-native-value" });
    expect(f.read).toHaveBeenCalledTimes(2);
    expect(admit).not.toHaveBeenCalled();
    expect(fits()).toBe(true);
    f.runtime.authority.transition("run-1", "ready", RUNTIME_NOW);
    f.runtime.authority.transition("run-1", "running", RUNTIME_NOW);
    const request = (id: string): { readonly capability: string; readonly body: string } => ({
      capability: f.runtime.minted.toolFacadeCapability,
      body: JSON.stringify({
        action: "read",
        relativePath: "fixture.ts",
        actionId: id,
        idempotencyKey: id,
      }),
    });
    expect((await f.facade.execute(request("after-instructions"))).status).toBe("completed");
    expect(fits()).toBe(false);
    expect((await f.facade.execute(request("exhausted-next-read"))).status).toBe("denied");
    expect(admit.mock.calls.reduce((sum, [input]) => sum + input.usage.toolCalls, 0)).toBe(2);
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it.each(["root", "revoked", "expired", "cancelled", "ready"] as const)(
    "refuses %s before initial acquisition and never borrows operator authority",
    async (change) => {
      const f = fixture();
      if (change === "root") f.moveRoot();
      if (change === "revoked") f.runtime.registry.revoke(f.runtime.minted.authorityRef);
      if (change === "expired") vi.setSystemTime(new Date(f.runtime.trusted.expiresAt));
      if (change === "cancelled") f.controller.abort();
      if (change === "ready") f.runtime.authority.transition("run-1", "ready", RUNTIME_NOW);
      const initialize = vi.fn(() => Promise.resolve("must-not-initialize"));
      expect(await f.facade.acceptedInitialization?.run(initialize)).toEqual({
        ok: false,
        reason: "initialization-refused",
      });
      expect(initialize).not.toHaveBeenCalled();
      expect(f.read).not.toHaveBeenCalled();
      expect(f.diagnostics.at(-1)?.code).toBe("initialization-refused");
    },
  );

  it.each(["root", "revoked", "expired", "cancelled"] as const)(
    "refuses %s after raw work and wipes bytes rather than completing initial instructions",
    async (change) => {
      let release!: (result: Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>) => void;
      const held = new Promise<Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>>(
        (resolve) => {
          release = resolve;
        },
      );
      const f = fixture(() => held);
      const pending = f.facade.acceptedInitialization?.run(async (io) =>
        io.readBytes({ relativePath: "AGENTS.md" }),
      );
      await vi.waitFor(() => {
        expect(f.read).toHaveBeenCalledOnce();
      });
      if (change === "root") f.moveRoot();
      if (change === "revoked") f.runtime.registry.revoke(f.runtime.minted.authorityRef);
      if (change === "expired") vi.setSystemTime(new Date(f.runtime.trusted.expiresAt));
      if (change === "cancelled") f.controller.abort();
      release({
        ok: true,
        bytes: f.bytes,
        info: { type: "file", size: f.bytes.length, mtimeMs: -2000 },
      });
      expect(await pending).toEqual({
        ok: false,
        reason: change === "cancelled" ? "cancelled" : "initialization-refused",
      });
      expect(f.bytes.every((byte) => byte === 0)).toBe(true);
      expect(
        f.activity.some(
          (e) => e.op === "coding-runtime.workspace-read" && e.extra?.state === "failed",
        ),
      ).toBe(true);
    },
  );

  it("closes the original initialization IO after settlement and refuses a second/watch acquisition", async () => {
    const f = fixture();
    let captured!: CodingAcceptedInitializationReadPort;
    expect(
      await f.facade.acceptedInitialization?.run((io) => {
        captured = io;
        return Promise.resolve("done");
      }),
    ).toEqual({ ok: true, value: "done" });
    expect(await captured.readBytes({ relativePath: "AGENTS.md" })).toEqual({
      ok: false,
      reason: "preflight-refused",
    });
    expect(
      await f.facade.acceptedInitialization?.run(() => Promise.resolve("watch-refresh")),
    ).toEqual({
      ok: false,
      reason: "initialization-closed",
    });
    expect(f.read).not.toHaveBeenCalled();
  });

  it("retains started raw IO even when the original callback fails and does not await it", async () => {
    let release!: (result: Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>) => void;
    const held = new Promise<Awaited<ReturnType<SecureWorkspaceNativeFileIO["readBytes"]>>>(
      (resolve) => {
        release = resolve;
      },
    );
    const f = fixture(() => held);
    let settled = false;
    const pending = f.facade.acceptedInitialization
      ?.run((io) => {
        void io.readBytes({ relativePath: "AGENTS.md" });
        return Promise.reject(new Error("PRIVATE_INITIALIZATION_ERROR_BODY"));
      })
      .then((result) => {
        settled = true;
        return result;
      });
    await vi.waitFor(() => {
      expect(f.read).toHaveBeenCalledOnce();
    });
    expect(settled).toBe(false);
    release({
      ok: true,
      bytes: f.bytes,
      info: { type: "file", size: f.bytes.length, mtimeMs: -2000 },
    });
    expect(await pending).toEqual({ ok: false, reason: "initialization-failed" });
    expect(JSON.stringify(f.diagnostics)).not.toContain("PRIVATE_INITIALIZATION_ERROR_BODY");
    expect(f.diagnostics.at(-1)?.code).toBe("initialization-failed");
  });

  it("preserves original instruction unavailable value instead of inventing successful source data", async () => {
    const f = fixture(() => Promise.resolve({ ok: false, reason: "process-failed" }));
    const result = await f.facade.acceptedInitialization?.run(async (io) => {
      const read = await io.readBytes({ relativePath: "AGENTS.md" });
      return read.ok ? { state: "available" } : { state: "unavailable" };
    });
    expect(result).toEqual({ ok: true, value: { state: "unavailable" } });
    expect(
      f.activity.some(
        (e) => e.op === "coding-runtime.workspace-read" && e.extra?.state === "failed",
      ),
    ).toBe(true);
  });

  it("captures immutable request fields before a caller mutation and fixes the instructions purpose", async () => {
    const f = fixture();
    const request = { relativePath: "AGENTS.md", range: { offset: 1, length: 2 } };
    await f.facade.acceptedInitialization?.run(async (io) => {
      const pending = io.readBytes(request);
      request.relativePath = "elsewhere.md";
      request.range.offset = 9;
      return await pending;
    });
    expect(f.read.mock.calls[0]?.[0]).toMatchObject({
      relativePath: "AGENTS.md",
      range: { offset: 1, length: 2 },
    });
    expect(
      f.activity
        .filter((e) => e.op === "coding-runtime.workspace-read" && e.extra?.state === "completed")
        .at(-1)?.extra?.purpose,
    ).toBe("native-instructions");
  });
});

describe("a plain folder workspace without a repository (owner decision 2026-10-30)", () => {
  const folderGit = (operation: string, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      action: "git",
      operation,
      actionId: `folder-${operation}`,
      idempotencyKey: `folder-${operation}`,
      ...extra,
    });

  it("answers every Git operation with the closed repository-required reason and never calls a service", async () => {
    const log: ServerLogEvent[] = [];
    const execute = vi.fn();
    const observe = vi.fn();
    const facade = verificationFacade({
      records: [],
      log,
      workspaceKind: "folder",
      runToReport: vi.fn(),
      runtimeGitService: { execute } as unknown as RuntimeGitService,
      ciObservationService: { observe },
    });
    for (const body of [
      folderGit("stage", { phase: "propose", paths: ["notes.txt"] }),
      folderGit("ci"),
    ]) {
      const result = await facade.execute({ capability: "runtime-capability", body });
      expect(result).toMatchObject({
        status: "failed",
        reasonCode: "repository-required",
        evidence: [{ kind: "governed-delegate", code: "repository-required" }],
      });
      expect(JSON.stringify(result)).toContain("plain folder");
    }
    expect(execute).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    const line = log.find(
      (event) =>
        event.op === "coding-runtime.tool-result" && event.extra?.reason === "repository-required",
    );
    expect(line).toMatchObject({
      correlationId: "run-verification-3",
      extra: { actionKind: "git", state: "refused", reason: "repository-required" },
    });
    expect(line?.errorKind).toBeUndefined();
    expectActivityLogProof(
      "coding-runtime.tool-result.emitted-line",
      formatActivityLogProofLine(line ?? {}),
    );
  });

  it("refuses commit and push delivery the same way, as a delivery action", async () => {
    const log: ServerLogEvent[] = [];
    const facade = verificationFacade({
      records: [],
      log,
      workspaceKind: "folder",
      deliveryGranted: true,
      runToReport: vi.fn(),
    });
    const result = await facade.execute({
      capability: "runtime-capability",
      body: JSON.stringify({
        action: "delivery",
        actionId: "folder-commit",
        idempotencyKey: "folder-commit",
        intent: "commit",
        phase: "propose",
        message: "feat: note",
      }),
    });
    expect(result).toMatchObject({ status: "failed", reasonCode: "repository-required" });
    const line = log.find(
      (event) =>
        event.op === "coding-runtime.tool-result" && event.extra?.reason === "repository-required",
    );
    expect(line?.extra).toMatchObject({ actionKind: "delivery", state: "refused" });
  });

  it("keeps the repository answer unchanged where a repository exists", async () => {
    const facade = verificationFacade({ records: [], runToReport: vi.fn() });
    expect(
      await facade.execute({ capability: "runtime-capability", body: folderGit("ci") }),
    ).toMatchObject({ status: "failed", reasonCode: "capability-backend-unavailable" });
  });

  it("still verifies the folder: verification is independent of any repository", async () => {
    const runToReport = vi.fn(() => Promise.resolve(verificationReport("passed")));
    const facade = verificationFacade({ records: [], workspaceKind: "folder", runToReport });
    const result = await facade.execute({
      capability: "runtime-capability",
      body: JSON.stringify({
        action: "verification",
        verifierId: "test",
        actionId: "folder-verify",
        idempotencyKey: "folder-verify",
      }),
    });
    expect(runToReport).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ status: "completed" });
    expect(JSON.stringify(result)).not.toContain("repository-required");
  });
});

describe("the script trust a shell line on Windows asks for", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function port(trusted: () => boolean): {
    readonly scripts: ReturnType<typeof createProjectScriptTrustPort>;
    readonly asked: ReturnType<typeof vi.fn>;
  } {
    const asked = vi.fn();
    const scripts = createProjectScriptTrustPort({
      authorityRef: { runId: "run-1", envelopeDigest: DIGEST },
      workspaceRoot: "/managed/worktree",
      effectiveMode: "supervised-coding",
      requestOperatorDecision: asked,
      verificationRunner: { scriptTrustFor: () => ({ trusted: trusted() }) },
    } as unknown as ProductionManagedWorktreeToolInput);
    return { scripts, asked };
  }

  it("asks nothing while the project is trusted", async () => {
    const { scripts, asked } = port(() => true);
    await expect(scripts.ask()).resolves.toBe(true);
    expect(asked).not.toHaveBeenCalled();
  });

  it("announces one question for calls that run at once and hands both the answer", async () => {
    vi.useFakeTimers();
    let granted = false;
    const { scripts, asked } = port(() => granted);
    const both = Promise.all([scripts.ask(), scripts.ask()]);
    granted = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(both).resolves.toEqual([true, true]);
    expect(asked.mock.calls).toEqual([
      ["workspace-script-trust"],
      ["workspace-script-trust", "accepted"],
    ]);
  });

  it("does not ask again in the run after a question nobody answered", async () => {
    vi.useFakeTimers();
    const { scripts, asked } = port(() => false);
    const first = scripts.ask();
    await vi.advanceTimersByTimeAsync(SCRIPT_TRUST_WAIT_CEILING_MS + 1_000);
    await expect(first).resolves.toBe(false);
    await expect(scripts.ask()).resolves.toBe(false);
    expect(asked).toHaveBeenCalledTimes(2);
  });
});

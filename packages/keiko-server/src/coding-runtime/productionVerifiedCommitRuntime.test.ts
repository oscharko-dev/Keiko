import { bindVerificationFixture } from "../test-support/nativeVerificationRuntime.js";
import { OpenFailedChecks } from "../gitDelivery/openFailedChecks.js";
import { createVerifiedCommitService } from "../gitDelivery/verifiedCommitService.js";
import { gateKey } from "./nativeWriteGate.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { runMigrations } from "../store/schema.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import type {
  CodingWorkbenchRuntimeEvent,
  VerificationReport,
} from "@oscharko-dev/keiko-contracts";
import {
  createProductionVerifiedCommitService,
  requestRuntimeStageApproval,
  requestVerifiedCommitApproval,
  resolveVerifiedCommitContext,
  type VerifiedCommitRuntimeBinding,
  type VerifiedCommitRuntimeDependencies,
} from "./productionVerifiedCommitRuntime.js";
import type { RuntimeGitService } from "../gitDelivery/runtimeGitService.js";
import type { VerifiedCommitService } from "../gitDelivery/verifiedCommitTypes.js";
import type { CodingRuntimeTrustedContext } from "./runtimeAuthorityService.js";
import type { GitDeliveryMutationDeps } from "../gitDelivery/execution.js";

const digest = "a".repeat(64);
const root = "/workspace/run-1";

function trustedContext(runId: string): CodingRuntimeTrustedContext {
  return {
    runId,
    repositoryIdentity: { kind: "github-origin", digest },
    operatorId: "operator-1",
    taskId: "task-1",
    projectId: "repository-1",
    projectDigest: digest,
    workspaceId: privateWorkspaceId("workspace-1"),
    workspaceRoot: root,
    branchRef: "codex/task",
    branchHeadDigest: digest,
    branch: {
      baseRef: "dev",
      headRef: "codex/task",
      allowedPrefixes: ["codex/"],
      allowDetachedHead: false,
    },
    deploymentCeiling: "supervised-coding",
    runtimeSource: "keiko-sidecar",
    actionClasses: ["workspace-read", "workspace-write", "verification"],
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-1",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 120_000,
      requirePerCommandApproval: true,
    },
    networkPolicy: { mode: "deny-all", connectorScopes: [], allowLoopback: false },
    gates: ["human-approval"],
    budget: {
      maxRuntimeMs: 60_000,
      maxToolCalls: 256,
      maxPatchBytes: 262_144,
    },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
}

function deps(runId: string): VerifiedCommitRuntimeDependencies {
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  const snapshots = createCodingRuntimeSnapshotStore(db);
  snapshots.create({
    schemaVersion: "1",
    runId,
    state: "running",
    revision: 0,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: "2026-09-05T00:00:00.000Z",
    updatedAt: "2026-09-05T00:00:00.000Z",
    taskDigest: digest,
    workspaceDigest: digest,
    operatorDigest: digest,
    authorityDigest: digest,
    bindingDigest: digest,
    provenanceDigest: digest,
    patchByteCount: 0,
    modelRequestCount: 0,
  });
  return {
    snapshots,
    resolveWorkspace: (workspaceRoot): WorkspaceInfo =>
      ({ root: workspaceRoot }) as unknown as WorkspaceInfo,
    buffersClean: () => true,
    // Neither field is read by resolveVerifiedCommitContext (only snapshots/resolveWorkspace/
    // buffersClean are); left as inert stand-ins rather than the full production mutation graph.
    mutationDeps: undefined as unknown as GitDeliveryMutationDeps,
    messageAllowed: () => Promise.resolve(true),
  };
}

function binding(runId: string): VerifiedCommitRuntimeBinding {
  return {
    runId,
    envelopeDigest: digest,
    context: trustedContext(runId),
    stillAuthorized: () => true,
    signal: new AbortController().signal,
  };
}

it("hands off the checkout to the store and accepts a later tree receipt", () => {
  const owner = "run-00002";
  const runtime = deps(owner);
  const openFailures = new OpenFailedChecks();
  const service = createVerifiedCommitService({
    ...runtime,
    openFailures,
    context: () => resolveVerifiedCommitContext(runtime, binding(owner)),
  });
  bindVerificationFixture(runtime.snapshots.nativeVerification, owner);
  const reservation = service.reserveVerification?.(root, "native");
  if (!reservation || typeof reservation === "string") throw new Error("Missing native check");
  const ledger = runtime.snapshots.nativeVerification;
  expect(ledger?.busy(gateKey(root))).toBe(true);
  ledger?.reaped(owner);
  expect(ledger?.busy(gateKey(root))).toBe(false);
  const retry = openFailures.admitCommit(gateKey(root));
  expect(retry).toBeTypeOf("function");
  retry?.();
  reservation.release();
});

// #3384 batch-1 B3-16: this is the last line of defense before an activity-log write --
// server-log.ts's applyEnvelopeFields never shape-validates the primary `correlationId` field
// (only `parentCorrelationId` is gated by isValidCorrelationId), so a malformed runId reaching this
// call site previously landed in the log verbatim.
// #3610 (W12): the stage and commit approval cards read "Scope: Not specified" and "Policy reason:
// Not specified" because these server-built requests carried neither fact; the supervised policy's
// canonical builder states both for every action.
describe("server-built delivery approval requests", () => {
  const EXPIRES_AT_MS = Date.parse("2026-09-25T12:00:00.000Z");

  it("states the scope and policy reason on the stage approval", () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const service = {
      review: () => ({
        runId: "run-stage",
        expiresAtMs: EXPIRES_AT_MS,
        command: { kind: "stage" },
      }),
    } as unknown as RuntimeGitService;
    requestRuntimeStageApproval(
      service,
      "stage-1",
      (event) => void events.push(event),
      "call_stage_1",
    );
    expect(events[0]?.permissionRequest).toMatchObject({
      callId: "call_stage_1",
      actionKind: "git-stage",
      reasonCode: "stage-approval-required",
      scopeLabel: "workspace-scope",
      policyReason: "approval-required",
    });
  });

  // #3902 AC2: the operator approves what the proposal does, so an unstage proposal is never
  // presented as staging.
  it("names an unstage proposal as unstaging on its approval", () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const service = {
      review: () => ({
        runId: "run-unstage",
        expiresAtMs: EXPIRES_AT_MS,
        command: { kind: "unstage" },
      }),
    } as unknown as RuntimeGitService;
    requestRuntimeStageApproval(service, "unstage-1", (event) => void events.push(event));
    expect(events[0]?.permissionRequest).toMatchObject({
      requestId: "unstage-1",
      actionKind: "git-unstage",
      reasonCode: "unstage-approval-required",
      scopeLabel: "workspace-scope",
      policyReason: "approval-required",
    });
  });

  it("states the scope and policy reason on the commit approval", () => {
    const events: CodingWorkbenchRuntimeEvent[] = [];
    const service = {
      review: () => ({ binding: { runId: "run-commit" }, expiresAtMs: EXPIRES_AT_MS, review: {} }),
    } as unknown as VerifiedCommitService;
    requestVerifiedCommitApproval(
      service,
      "commit-1",
      (event) => void events.push(event),
      "call_commit_1",
    );
    expect(events[0]?.permissionRequest).toMatchObject({
      callId: "call_commit_1",
      actionKind: "commit",
      scopeLabel: "workspace-scope",
      policyReason: "approval-required",
    });
    // An ask that names no call never invents one.
    const unbound: CodingWorkbenchRuntimeEvent[] = [];
    requestVerifiedCommitApproval(service, "commit-2", (event) => void unbound.push(event));
    expect(unbound[0]?.permissionRequest).not.toHaveProperty("callId");
  });
});

describe("resolveVerifiedCommitContext correlation id (#3384 B3-16)", () => {
  it("passes through a well-formed runId as the correlation id", () => {
    // >=8 chars, matching correlation.ts's SAFE_CORRELATION_ID floor.
    const runId = "run-00001";
    const context = resolveVerifiedCommitContext(deps(runId), binding(runId));
    expect(context?.correlationId).toBe(runId);
  });
  it("downgrades a malformed runId to the unknown-correlation-id marker instead of logging it raw", () => {
    // Valid per the snapshot store's own runId shape (SAFE_ID allows ":"), but the colon fails
    // correlation.ts's stricter SAFE_CORRELATION_ID alphabet -- exactly the gap B3-16 closes.
    const hostileRunId = "run:00001";
    const context = resolveVerifiedCommitContext(deps(hostileRunId), binding(hostileRunId));
    expect(context?.correlationId).toBe(UNKNOWN_CORRELATION_ID);
  });
});

// #3907 (owner decision 2026-10-31): the one seam commit, push, pull request and CI read the run's
// branches from. A run Keiko moved onto a task branch delivers from that branch, against the base
// it started from, while the immutable envelope still names the branch it started on.
describe("resolveVerifiedCommitContext after a governed task branch (#3907)", () => {
  const runId = "run-00002";
  const moved = {
    runId,
    taskBranch: "feature/x",
    baseBranch: "dev",
    headSha: "1".repeat(40),
    workspaceDigest: digest,
  };

  it("takes the run's branches from the envelope when Keiko moved none", () => {
    const context = resolveVerifiedCommitContext(deps(runId), binding(runId));
    expect(context).toMatchObject({ headRef: "codex/task", baseRef: "dev" });
    const unrelated = resolveVerifiedCommitContext(
      { ...deps(runId), governedTaskBranch: () => undefined },
      binding(runId),
    );
    expect(unrelated).toMatchObject({ headRef: "codex/task", baseRef: "dev" });
  });

  it("marks the base never born only when the record's head is the all-zero id", () => {
    const born = resolveVerifiedCommitContext(
      { ...deps(runId), governedTaskBranch: () => moved },
      binding(runId),
    );
    expect(born).not.toHaveProperty("baseNeverBorn");
    const unborn = resolveVerifiedCommitContext(
      { ...deps(runId), governedTaskBranch: () => ({ ...moved, headSha: "0".repeat(40) }) },
      binding(runId),
    );
    expect(unborn).toMatchObject({ headRef: "feature/x", baseRef: "dev", baseNeverBorn: true });
  });

  it("takes both branches from the record Keiko made for this run", () => {
    const asked: string[] = [];
    const context = resolveVerifiedCommitContext(
      {
        ...deps(runId),
        governedTaskBranch: (id) => {
          asked.push(id);
          return moved;
        },
      },
      binding(runId),
    );
    expect(asked).toEqual([runId]);
    expect(context).toMatchObject({ headRef: "feature/x", baseRef: "dev" });
    // Nothing else about the run's identity moves with the branch.
    expect(context).toMatchObject({ runId, envelopeDigest: digest, repositoryDigest: digest });
  });
});

// A follow-up turn builds its own service; the red checks of the server's runs are still owed.
describe("the open red checks of one server", () => {
  it("are read by a later service built from the same dependencies", () => {
    const runId = "run-00001";
    const lines: Record<string, unknown>[] = [];
    const shared = {
      ...deps(runId),
      execution: {
        activityLog: { write: (event: Record<string, unknown>) => void lines.push(event) },
      },
    } as unknown as VerifiedCommitRuntimeDependencies;
    const step = (status: "failed" | "passed"): VerificationReport =>
      ({
        overallStatus: status,
        results: [{ kind: "test", status, detail: "" }],
        startedAtMs: Date.now() + 1000,
        durationMs: 1,
      }) as unknown as VerificationReport;

    createProductionVerifiedCommitService(shared, binding(runId))?.observeVerification(
      step("failed"),
      { editRevision: 1 },
    );
    createProductionVerifiedCommitService(shared, binding(runId))?.observeVerification(
      { ...step("passed"), results: [] },
      { editRevision: 1 },
    );

    expect(JSON.stringify(lines.at(-1))).toContain('"openFailedCheckCount":1');
  });
});

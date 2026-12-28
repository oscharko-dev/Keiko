/* eslint-disable @typescript-eslint/explicit-function-return-type -- Local test fixture callbacks are contextually typed. */
import * as orchestratorModule from "./codingRuntimeOrchestrator.js";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";

import { runMigrations } from "../store/schema.js";
import {
  createCodingRuntimeControlPlane,
  wakeHostBesideOtherWorkbenches,
  type CodingRuntimeHost,
} from "./codingRuntimeControlPlane.js";
import { UnguardedChoiceRequiredError } from "./unguardedRunChoice.js";
import type { ScheduledWakeHost } from "./codingScheduledWakes.js";
import { CodingRuntimeOrchestrator } from "./codingRuntimeOrchestrator.js";
import { createCodingRuntimeEvidenceAggregator } from "./codingRuntimeEvidenceAggregator.js";
import { createCodingRuntimeSnapshotStore } from "./codingRuntimeSnapshotStore.js";
import { EditorAgentAuthorityRegistry } from "../editor/agentAuthorityRegistry.js";
import { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import type { GitDeliveryDescriptionAuthorityScope } from "../gitDelivery/runBoundAuthority.js";
import type { CodingToolEditOutcome } from "./codingToolFacadePorts.js";
import type { CodingWorkbenchRuntimeEvent } from "@oscharko-dev/keiko-contracts";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";

describe("coding runtime control plane", () => {
  it("constructs one fail-closed aggregate when no runtime host is qualified", async () => {
    const snapshots = {
      create: vi.fn(),
      recordVerifiedCommit: vi.fn(),
      recordDraftDelivery: vi.fn(),
      adoptDraftDeliveryFromPredecessor: vi.fn(),
      transition: vi.fn(),
      get: vi.fn(),
      listRecentActive: vi.fn(() => []),
      listAll: vi.fn(() => []),
      closeInterruptedRuns: vi.fn(() => []),
      delete: vi.fn(),
      listPrunableSettled: vi.fn(() => []),
      deletePruned: vi.fn(),
    };
    const control = createCodingRuntimeControlPlane({
      snapshots: snapshots,
      evidence: { observe: vi.fn(), settle: vi.fn(), deletePruned: vi.fn() },
      workspaceLifecycle: {
        getActive: () => ({
          instance: { workspaceId: "workspace-1", repositoryRoot: "/repository" },
          binding: { activeRoot: "/managed/workspace" },
        }),
      } as never,
      serverPrincipal: () => "local-operator",
    });

    expect(control.orchestrator.status().state).toBe("idle");
    expect(control.runtimeHostQualified).toBe(false);
    await expect(
      control.orchestrator.start({
        requestId: "request-1",
        taskIntent: "bounded intent",
        requestedMode: "supervised-coding",
        expectedWorkspace: { root: "/repository" },
      }),
    ).resolves.toEqual({
      ok: false,
      // #3565 Observation 17: a missing runtime host is `runtime-unavailable`, no longer the
      // generic `authority-resolution-failed` that hid the cause from the operator and the log.
      failureCode: "runtime-unavailable",
      // The refusal carries the run id the orchestrator minted, so the operation's refusal line
      // joins the run-scoped lines in the activity log (PR #3452); the aggregate still creates no
      // snapshot for a start it refused.
      runId: expect.stringMatching(/^run-[0-9]+$/u) as string,
    });
    expect(snapshots.create).not.toHaveBeenCalled();
  });

  it("marks the control plane qualified only when a runtime host is explicitly supplied", () => {
    const runtimeHost: CodingRuntimeHost = {
      createManager: () => ({
        start: () => ({ ok: false, failureCode: "runtime-unqualified", retryable: false }),
        issueApproval: () => ({
          ok: false,
          failureCode: "runtime-stopped",
          retryable: false,
        }),
        pause: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
        resume: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
        stop: () =>
          Promise.resolve({
            ok: false,
            failureCode: "runtime-run-mismatch",
            retryable: false,
          }),
        takeover: () =>
          Promise.resolve({
            ok: false,
            failureCode: "runtime-run-mismatch",
            retryable: false,
          }),
        reconcile: () =>
          Promise.resolve({
            ok: false,
            failureCode: "runtime-run-mismatch",
            retryable: false,
          }),
        health: () => ({ status: "stopped" }),
        releaseApprovalReview: () => undefined,
        pendingApprovalReview: () => undefined,
        result: () => undefined,
      }),
      launchResolver: {
        resolve: () => ({
          taskRef: "task-1",
          treeBindingId: "tree-1",
          authorityEnvelopeDigest: "a".repeat(64),
          adapterKind: "codex-cli",
          runtimeSource: "codex-cli-adapter",
          modelSource: "keiko-model-gateway",
          effectiveMode: "supervised-coding",
          executablePath: "/managed/runtime",
          managedRoot: "/managed",
          gatewayUrl: "http://127.0.0.1:4317",
          modelProfileId: "qualified-profile",
          args: [],
          inheritedEnvAllowlist: [],
          shutdownTimeoutMs: 1_000,
          startTimeoutMs: 1_000,
        }),
      },
      approvalAuthority: {
        issue: () => ({
          ok: false,
          failureCode: "runtime-stopped",
          retryable: false,
        }),
      },
      cancellationRegistry: { signalFor: () => undefined },
    };
    const control = createCodingRuntimeControlPlane({
      snapshots: {
        create: vi.fn(),
        recordVerifiedCommit: vi.fn(),
        recordDraftDelivery: vi.fn(),
        adoptDraftDeliveryFromPredecessor: vi.fn(),
        transition: vi.fn(),
        get: vi.fn(),
        listRecentActive: vi.fn(() => []),
        listAll: vi.fn(() => []),
        closeInterruptedRuns: vi.fn(() => []),
        delete: vi.fn(),
        listPrunableSettled: vi.fn(() => []),
        deletePruned: vi.fn(),
      },
      evidence: { observe: vi.fn(), settle: vi.fn(), deletePruned: vi.fn() },
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost,
    });

    expect(control.runtimeHostQualified).toBe(true);
  });

  // Audit finding 8: the per-run runtime state of a crashed run was never removed. The control plane
  // answers which runs still own theirs: an unsettled snapshot does, a settled or unknown one does not.
  // #4105: the manager's event callback has no caller to receive a rejected ingest, which used to
  // leave no Activity Log line at all.
  it("logs a runtime event the orchestrator rejected on the run's own line", async () => {
    const { snapshots, evidence } = minimalControlPlaneSnapshots();
    vi.mocked(snapshots.get).mockImplementation(() => {
      throw new RangeError("snapshot store unavailable");
    });
    const records: ServerLogEvent[] = [];
    let deliver: ((event: CodingWorkbenchRuntimeEvent) => void) | undefined;
    const base = minimalRuntimeHost();
    const runtimeHost: CodingRuntimeHost = {
      ...base,
      createManager: (onEvent) => {
        deliver = onEvent;
        return base.createManager(onEvent);
      },
    };
    createCodingRuntimeControlPlane({
      snapshots,
      evidence,
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost,
      activityLog: { write: (event) => void records.push(event) },
    });

    deliver?.({
      schemaVersion: "1",
      eventId: "event-1",
      runId: "run-ghost-0001",
      occurredAt: "2026-01-01T00:00:00.000Z",
      kind: "runtime-stopped",
    });

    await vi.waitFor(() => {
      expect(records.some((record) => record.op === "coding-runtime.event.dropped")).toBe(true);
    });
    const line = records.find((record) => record.op === "coding-runtime.event.dropped");
    expect(line).toMatchObject({
      level: "warn",
      correlationId: "run-ghost-0001",
      errorKind: "internal",
      extra: { eventKind: "runtime-stopped", reason: "ingest-rejected" },
    });
    expect(JSON.stringify(line)).not.toContain("snapshot store unavailable");
  });

  it("asks the runtime host's question before a start becomes a run", async () => {
    const { snapshots, evidence } = minimalControlPlaneSnapshots();
    const confirmRunProtection = vi.fn(() =>
      Promise.reject(new UnguardedChoiceRequiredError("blocked")),
    );
    const control = createCodingRuntimeControlPlane({
      snapshots,
      evidence,
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost: { ...minimalRuntimeHost(), confirmRunProtection },
    });
    await expect(
      control.orchestrator.start(
        {
          requestId: "request-1",
          taskIntent: "bounded intent",
          requestedMode: "supervised-coding",
          expectedWorkspace: { root: "/repository" },
        },
        "corr-asked",
      ),
    ).resolves.toEqual({ ok: false, failureCode: "unprotected-choice-required" });
    expect(confirmRunProtection).toHaveBeenCalledExactlyOnceWith(
      expect.any(AbortSignal),
      "corr-asked",
    );
    expect(snapshots.create).not.toHaveBeenCalled();
  });

  it("allocates a run actor without repeating bootstrap reconciliation or changing a peer feed", () => {
    const { snapshots, evidence } = minimalControlPlaneSnapshots();
    const sweep = vi.fn();
    const restore = vi.spyOn(CodingRuntimeOrchestrator.prototype, "restoreRecoveryProjection");
    try {
      createCodingRuntimeControlPlane({
        snapshots,
        evidence,
        workspaceLifecycle: { getActive: () => undefined } as never,
        serverPrincipal: () => "local-operator",
        runtimeHost: { ...minimalRuntimeHost(), sweepOrphanedRunState: sweep },
        startupReconciled: true,
      });
      expect(restore).not.toHaveBeenCalled();
      expect(sweep).not.toHaveBeenCalled();
      expect(snapshots.closeInterruptedRuns).not.toHaveBeenCalled();
    } finally {
      restore.mockRestore();
    }
  });

  it("asks the runtime host to sweep the state of every run an earlier process left", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const snapshots = createCodingRuntimeSnapshotStore(db);
    const digest = "a".repeat(64);
    const row = (runId: string, state: "running" | "succeeded") => ({
      schemaVersion: "1" as const,
      runId,
      state,
      revision: 1,
      requestedMode: "supervised-coding" as const,
      runtimeSource: "keiko-sidecar" as const,
      modelSource: "keiko-model-gateway" as const,
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:01:00.000Z",
      ...(state === "succeeded" ? { terminalAt: "2026-07-13T00:01:00.000Z" } : {}),
      taskDigest: digest,
      workspaceDigest: digest,
      operatorDigest: digest,
      authorityDigest: digest,
      bindingDigest: digest,
      provenanceDigest: digest,
      patchByteCount: 0,
      modelRequestCount: 0,
    });
    snapshots.create(row("run-settled", "succeeded"));
    snapshots.create(row("run-recoverable", "running"));
    const sweep = vi.fn<(isRetained: (runId: string) => boolean) => void>();
    const runtimeHost = { ...minimalRuntimeHost(), sweepOrphanedRunState: sweep };

    createCodingRuntimeControlPlane({
      snapshots,
      evidence: { observe: vi.fn(), settle: vi.fn(), deletePruned: vi.fn() },
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost,
    });

    expect(sweep).toHaveBeenCalledOnce();
    const isRetained = sweep.mock.calls[0]?.[0];
    expect(isRetained?.("run-recoverable")).toBe(false);
    expect(isRetained?.("run-settled")).toBe(false);
    expect(isRetained?.("run-unknown")).toBe(false);
    snapshots.create(row("run-new", "running"));
    expect(isRetained?.("run-new")).toBe(true);
    db.close();
  });

  // Owner decision 2026-12-12: the one sweep at slot 0 keeps the state of every Workbench's
  // unsettled run, and a further Workbench never sweeps the shared state root itself.
  it("sweeps once for every Workbench and keeps another Workbench's unsettled run", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const digest = "a".repeat(64);
    const at = "2026-12-12T00:00:00.000Z";
    createCodingRuntimeSnapshotStore(db, 1).create({
      schemaVersion: "1",
      runId: "run-other-workbench",
      state: "running",
      revision: 0,
      requestedMode: "governed-assist",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
      createdAt: at,
      updatedAt: at,
      taskDigest: digest,
      workspaceDigest: digest,
      operatorDigest: digest,
      authorityDigest: digest,
      bindingDigest: digest,
      provenanceDigest: digest,
      patchByteCount: 0,
      modelRequestCount: 0,
    });
    const plane = (slot: number, sweep: (isRetained: (runId: string) => boolean) => void): void => {
      createCodingRuntimeControlPlane({
        snapshots: createCodingRuntimeSnapshotStore(db, slot),
        evidence: { observe: vi.fn(), settle: vi.fn(), deletePruned: vi.fn() },
        workspaceLifecycle: { getActive: () => undefined } as never,
        serverPrincipal: () => "local-operator",
        runtimeHost: { ...minimalRuntimeHost(), sweepOrphanedRunState: sweep },
        workbenchSlot: slot,
      });
    };
    const primary = vi.fn<(isRetained: (runId: string) => boolean) => void>();
    plane(0, primary);
    expect(primary).toHaveBeenCalledOnce();
    expect(primary.mock.calls[0]?.[0]("run-other-workbench")).toBe(true);
    const further = vi.fn<(isRetained: (runId: string) => boolean) => void>();
    plane(1, further);
    expect(further).not.toHaveBeenCalled();
    db.close();
  });

  it("reconciles a durable active row to one content-free recovery manifest at bootstrap", () => {
    const db = new DatabaseSync(":memory:");
    runMigrations(db);
    const snapshots = createCodingRuntimeSnapshotStore(db);
    const digest = "a".repeat(64);
    snapshots.create({
      schemaVersion: "1",
      runId: "run-restart",
      state: "running",
      revision: 3,
      requestedMode: "supervised-coding",
      runtimeSource: "keiko-sidecar",
      modelSource: "keiko-model-gateway",
      createdAt: "2026-07-13T00:00:00.000Z",
      updatedAt: "2026-07-13T00:01:00.000Z",
      taskDigest: digest,
      workspaceDigest: digest,
      operatorDigest: digest,
      authorityDigest: digest,
      bindingDigest: digest,
      provenanceDigest: digest,
      patchByteCount: 0,
      modelRequestCount: 0,
    });
    const common = {
      snapshots,
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
    };
    const failingEvidence = createCodingRuntimeEvidenceAggregator({
      put: () => {
        throw new Error("evidence store unavailable");
      },
      get: () => undefined,
      list: () => [],
      delete: () => undefined,
    });
    expect(() => createCodingRuntimeControlPlane({ ...common, evidence: failingEvidence })).toThrow(
      "evidence store unavailable",
    );
    // Nothing is closed without its evidence; the next start tries both again.
    expect(snapshots.get("run-restart")?.state).toBe("running");

    const manifests = new Map<string, string>();
    const evidence = createCodingRuntimeEvidenceAggregator({
      put: (id, body) => {
        manifests.set(id, body);
        return id;
      },
      get: (id) => manifests.get(id),
      list: () => [],
      delete: (id) => {
        manifests.delete(id);
      },
    });

    const control = createCodingRuntimeControlPlane({ ...common, evidence });

    expect(control.orchestrator.status()).toMatchObject({
      runId: "run-restart",
      state: "recovery-required",
      failureCode: "recovery-required",
    });
    expect(manifests.size).toBe(1);
    const serialized = manifests.get("run-restart") ?? "";
    expect(serialized).toContain('"state":"recovery-required"');
    expect(serialized).not.toContain("prompt");
    db.close();
  });

  // #3399 (epic #3384 correction 4): a production composition test. Before this change,
  // `CodingRuntimeHost`/`CodingRuntimeControlPlane` had no `gitDeliveryDescriptionAuthority` field
  // at all, so a real minted description authority had no way to reach the control plane's exposed
  // surface — this failed to type-check, let alone pass. It now threads exactly like
  // `gitDeliveryAuthority` already does.
  it("threads a real minted description authority from the runtime host onto the exposed control plane surface", () => {
    const authority = new CodingRuntimeAuthorityService(new EditorAgentAuthorityRegistry());
    const scope: GitDeliveryDescriptionAuthorityScope = {
      remoteDigest: "a".repeat(64),
      pr: { ownerAndRepo: "owner/repo", prNumber: 7 },
      snapshotDigest: "b".repeat(64),
    };
    authority.mintGitDeliveryDescriptionAuthority({
      scope,
      requestedMode: "supervised-coding",
      deploymentCeiling: "autonomous-delivery",
      nowIso: "2026-01-01T00:00:00.000Z",
    });
    const runtimeHost: CodingRuntimeHost = {
      createManager: () => unqualifiedManager(),
      launchResolver: { resolve: () => qualifiedLaunch() },
      approvalAuthority: {
        issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
      },
      cancellationRegistry: { signalFor: () => undefined },
      gitDeliveryDescriptionAuthority: authority.gitDeliveryDescriptionAuthorityPort(),
    };
    const control = createCodingRuntimeControlPlane({
      snapshots: {
        create: vi.fn(),
        recordVerifiedCommit: vi.fn(),
        recordDraftDelivery: vi.fn(),
        adoptDraftDeliveryFromPredecessor: vi.fn(),
        transition: vi.fn(),
        get: vi.fn(),
        listRecentActive: vi.fn(() => []),
        listAll: vi.fn(() => []),
        closeInterruptedRuns: vi.fn(() => []),
        delete: vi.fn(),
        listPrunableSettled: vi.fn(() => []),
        deletePruned: vi.fn(),
      },
      evidence: { observe: vi.fn(), settle: vi.fn(), deletePruned: vi.fn() },
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost,
    });

    expect(
      control.gitDeliveryDescriptionAuthority?.current(scope, "2026-01-01T00:05:00.000Z"),
    ).toMatchObject({ effectiveMode: "supervised-coding" });
    // Re-checking a scope that was never minted stays fail-closed — the port never widens.
    expect(
      control.gitDeliveryDescriptionAuthority?.current(
        { ...scope, snapshotDigest: "c".repeat(64) },
        "2026-01-01T00:05:00.000Z",
      ),
    ).toBeUndefined();
  });

  // #3401 (epic #3384 closeout, description-composition-closeout): the MINT half of the
  // description authority above -- threaded through the exact same
  // RUNTIME_HOST_CAPABILITY_KEYS pass-through the READ port already uses.
  it("threads a runtime host's mint capability onto the exposed control plane surface", () => {
    const mint = vi.fn();
    const runtimeHost: CodingRuntimeHost = {
      createManager: () => unqualifiedManager(),
      launchResolver: { resolve: () => qualifiedLaunch() },
      approvalAuthority: {
        issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
      },
      cancellationRegistry: { signalFor: () => undefined },
      mintDescriptionAuthority: mint,
    };
    const control = createCodingRuntimeControlPlane({
      ...minimalControlPlaneSnapshots(),
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost,
    });
    expect(control.mintDescriptionAuthority).toBe(mint);
  });

  it("hands the orchestrator the host's answer about a run without a shell", () => {
    const orchestrator = vi.spyOn(orchestratorModule, "createCodingRuntimeOrchestrator");
    const runShellWithheld = vi.fn(() => true);
    createCodingRuntimeControlPlane({
      ...minimalControlPlaneSnapshots(),
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost: { ...minimalRuntimeHost(), runShellWithheld },
    });
    expect(orchestrator.mock.calls.at(-1)?.[0].runShellWithheld).toBe(runShellWithheld);
    orchestrator.mockRestore();
  });

  // #3401 CI-repair notify: before this change `CodingRuntimeHost` had no
  // `attachVerifiedHeadNotifier` seam at all, so a CI-repair controller built deep inside the
  // runtime resolver (long before this orchestrator exists) had nothing reachable to call once a
  // repaired head settled succeeded.
  it("fills a runtime host's notify slot with the orchestrator's real notifyVerifiedHeadAdvanced", () => {
    let attached: ((runId: string) => void) | undefined;
    const runtimeHost: CodingRuntimeHost = {
      createManager: () => unqualifiedManager(),
      launchResolver: { resolve: () => qualifiedLaunch() },
      approvalAuthority: {
        issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
      },
      cancellationRegistry: { signalFor: () => undefined },
      attachVerifiedHeadNotifier: (notify): void => {
        attached = notify;
      },
    };
    const control = createCodingRuntimeControlPlane({
      ...minimalControlPlaneSnapshots(),
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost,
    });
    expect(attached).toBeDefined();
    const notifySpy = vi.spyOn(control.orchestrator, "notifyVerifiedHeadAdvanced");
    attached?.("run-1");
    expect(notifySpy).toHaveBeenCalledExactlyOnceWith("run-1");
  });

  // F5 (#3873, live Gemma qualification): a run's tool facade is composed deep inside the runtime
  // resolver, long before this orchestrator exists, so its refused edits reached nothing that
  // counted them and the run looped on NO_ACTIVE_SESSION until an operator stopped it.
  it("fills a runtime host's edit outcome slot with the orchestrator's real observeEditOutcome", () => {
    let attached: import("./codingToolFacadePorts.js").CodingRuntimeEditOutcomeObserver | undefined;
    const runtimeHost: CodingRuntimeHost = {
      createManager: () => unqualifiedManager(),
      launchResolver: { resolve: () => qualifiedLaunch() },
      approvalAuthority: {
        issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
      },
      cancellationRegistry: { signalFor: () => undefined },
      attachEditOutcomeObserver: (observe): void => {
        attached = observe;
      },
    };
    const control = createCodingRuntimeControlPlane({
      ...minimalControlPlaneSnapshots(),
      workspaceLifecycle: { getActive: () => undefined } as never,
      serverPrincipal: () => "local-operator",
      runtimeHost,
    });
    expect(attached).toBeDefined();
    const observeSpy = vi.spyOn(control.orchestrator, "observeEditOutcome");
    const outcome: CodingToolEditOutcome = { kind: "refused", reasonCode: "NO_ACTIVE_SESSION" };
    attached?.("run-1", outcome);
    expect(observeSpy).toHaveBeenCalledExactlyOnceWith("run-1", outcome);
    const revision = vi.spyOn(control.orchestrator, "verificationRevision").mockReturnValue(3);
    expect(attached?.verificationRevision?.("run-1")).toBe(3);
    expect(revision).toHaveBeenCalledExactlyOnceWith("run-1");
    const blocked = vi.spyOn(control.orchestrator, "observeVerificationBlocked");
    attached?.verificationBlocked?.("run-1", "NO_RUNNABLE_STEPS", "a".repeat(64));
    expect(blocked).toHaveBeenCalledExactlyOnceWith("run-1", "NO_RUNNABLE_STEPS", "a".repeat(64));
    const completed = vi.fn();
    const admitted = vi
      .spyOn(control.orchestrator, "verificationAdmitted")
      .mockReturnValue(completed);
    expect(attached?.verificationAdmitted?.("run-1")).toBe(completed);
    expect(admitted).toHaveBeenCalledExactlyOnceWith("run-1");
  });
});

function minimalControlPlaneSnapshots(): {
  readonly snapshots: Parameters<typeof createCodingRuntimeControlPlane>[0]["snapshots"];
  readonly evidence: Parameters<typeof createCodingRuntimeControlPlane>[0]["evidence"];
} {
  return {
    snapshots: {
      create: vi.fn(),
      recordVerifiedCommit: vi.fn(),
      recordDraftDelivery: vi.fn(),
      adoptDraftDeliveryFromPredecessor: vi.fn(),
      transition: vi.fn(),
      get: vi.fn(),
      listRecentActive: vi.fn(() => []),
      listAll: vi.fn(() => []),
      closeInterruptedRuns: vi.fn(() => []),
      delete: vi.fn(),
      listPrunableSettled: vi.fn(() => []),
      deletePruned: vi.fn(),
    },
    evidence: { observe: vi.fn(), settle: vi.fn(), deletePruned: vi.fn() },
  };
}

function minimalRuntimeHost(): CodingRuntimeHost {
  return {
    createManager: unqualifiedManager,
    launchResolver: { resolve: qualifiedLaunch },
    approvalAuthority: {
      issue: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
    },
    cancellationRegistry: { signalFor: () => undefined },
  };
}

function unqualifiedManager(): ReturnType<CodingRuntimeHost["createManager"]> {
  return {
    start: () => ({ ok: false, failureCode: "runtime-unqualified", retryable: false }),
    issueApproval: () => ({ ok: false, failureCode: "runtime-stopped", retryable: false }),
    pause: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
    resume: () => ({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
    stop: () =>
      Promise.resolve({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
    takeover: () =>
      Promise.resolve({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
    reconcile: () =>
      Promise.resolve({ ok: false, failureCode: "runtime-run-mismatch", retryable: false }),
    health: () => ({ status: "stopped" }),
    releaseApprovalReview: () => undefined,
    pendingApprovalReview: () => undefined,
    result: () => undefined,
  };
}

function qualifiedLaunch(): ReturnType<CodingRuntimeHost["launchResolver"]["resolve"]> {
  return {
    taskRef: "task-1",
    treeBindingId: "tree-1",
    authorityEnvelopeDigest: "a".repeat(64),
    adapterKind: "codex-cli",
    runtimeSource: "codex-cli-adapter",
    modelSource: "keiko-model-gateway",
    effectiveMode: "supervised-coding",
    executablePath: "/managed/runtime",
    managedRoot: "/managed",
    gatewayUrl: "http://127.0.0.1:4317",
    modelProfileId: "qualified-profile",
    args: [],
    inheritedEnvAllowlist: [],
    shutdownTimeoutMs: 1_000,
    startTimeoutMs: 1_000,
  };
}

// Owner decision 2026-12-12: slot 0 wakes retained sessions for every Workbench, but never a task a
// further Workbench holds live, which would run one task twice.
describe("scheduled wakes beside further Workbenches", () => {
  function ownHost(): ScheduledWakeHost {
    return {
      blocked: () => undefined,
      taskAdmitted: () => true,
      taskOwned: () => true,
      liveTaskId: () => undefined,
      start: vi.fn(),
    };
  }

  it("refuses a task another Workbench holds live and admits every other", () => {
    let elsewhere: readonly string[] = ["task-held"];
    const host = wakeHostBesideOtherWorkbenches(ownHost(), {
      liveTaskIdsElsewhere: () => elsewhere,
    } as never);
    expect(host.taskAdmitted("task-held")).toBe(false);
    expect(host.taskAdmitted("task-free")).toBe(true);
    expect(host.taskHeldElsewhere?.("task-held")).toBe(true);
    expect(host.taskHeldElsewhere?.("task-free")).toBe(false);
    elsewhere = [];
    expect(host.taskAdmitted("task-held")).toBe(true);
    expect(host.taskHeldElsewhere?.("task-held")).toBe(false);
  });

  it("keeps its own admission: a task its workspace refuses stays refused", () => {
    const own = { ...ownHost(), taskAdmitted: () => false };
    const host = wakeHostBesideOtherWorkbenches(own, { liveTaskIdsElsewhere: () => [] } as never);
    expect(host.taskAdmitted("task-free")).toBe(false);
  });

  it("is the Workbench's own host where no further Workbench exists", () => {
    const own = ownHost();
    expect(wakeHostBesideOtherWorkbenches(own, {} as never)).toBe(own);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyWorkspaceReconciliation,
  deriveReconciliationEntry,
  type WorkspaceReconciliationFacts,
  type WorkspaceRunHoldReason,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { restoreVerifiedActiveTaskWorkspace } from "./verified-task-workspace-restore";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "./client-diagnostics";

const api = vi.hoisted(() => ({
  reconcile: vi.fn(),
  getActive: vi.fn(),
}));

vi.mock("./task-workspace-api", () => ({
  getActiveTaskWorkspace: api.getActive,
  reconcileTaskWorkspaces: api.reconcile,
}));

afterEach(() => {
  resetClientDiagnosticWriter();
});

function liveHeldReport(
  reason: WorkspaceRunHoldReason,
  observed: Partial<WorkspaceReconciliationFacts> = {},
): unknown {
  const outcome = classifyWorkspaceReconciliation({
    lifecycleState: "active",
    pathContained: true,
    worktreeDirExists: true,
    gitPointerPresent: true,
    gitdirIdentityMatches: true,
    taskBranchPresent: true,
    headMatches: true,
    uncommittedChanges: false,
    lockPresent: false,
    lockLive: false,
    lockedByOtherActor: false,
    ...observed,
  });
  return {
    entries: [
      deriveReconciliationEntry({
        workspaceId: "ws-2",
        taskId: "task-2",
        lifecycleState: observed.lifecycleState ?? "active",
        health: "healthy",
        driftMarkers: [],
        recoveryHints: [],
        heldObservation: { reason, outcome },
      }),
    ],
  };
}

// Release-audit F-09b: the reconciliation pass may be skipped for ONE workspace identity — the one
// the caller already holds a verification for. Scoping it to the identity rather than to the
// session is what stops a later activation (`switchTo`, which routes through the same reload) from
// claiming a binding this pass never granted; `setActiveTaskWorkspace` does not reconcile.
describe("restoreVerifiedActiveTaskWorkspace", () => {
  function activeView(workspaceId: string, health = "healthy"): unknown {
    return {
      instance: { workspaceId, repositoryRoot: "/repo", health },
      binding: { workspaceId },
    };
  }

  beforeEach(() => {
    api.getActive.mockReset();
    api.reconcile.mockReset();
  });

  it("runs the pass when no verified identity is held", async () => {
    api.getActive.mockResolvedValue(activeView("ws-1"));
    api.reconcile.mockResolvedValue({ entries: [{ workspaceId: "ws-1", status: "healthy" }] });

    await expect(restoreVerifiedActiveTaskWorkspace()).resolves.toMatchObject({
      view: { instance: { workspaceId: "ws-1" } },
      verified: true,
    });
    expect(api.reconcile).toHaveBeenCalledOnce();
  });

  it("skips the pass only for the identity the caller already verified", async () => {
    api.getActive.mockResolvedValue(activeView("ws-1"));

    await expect(
      restoreVerifiedActiveTaskWorkspace({ verifiedWorkspaceId: "ws-1" }),
    ).resolves.toMatchObject({ view: { instance: { workspaceId: "ws-1" } }, verified: true });
    expect(api.reconcile).not.toHaveBeenCalled();
  });

  it("verifies an active workspace that differs from the held identity", async () => {
    api.getActive.mockResolvedValue(activeView("ws-2"));
    api.reconcile.mockResolvedValue({ entries: [{ workspaceId: "ws-2", status: "healthy" }] });

    await expect(
      restoreVerifiedActiveTaskWorkspace({ verifiedWorkspaceId: "ws-1" }),
    ).resolves.toMatchObject({ view: { instance: { workspaceId: "ws-2" } }, verified: true });
    expect(api.reconcile).toHaveBeenCalledOnce();
  });

  // 2026-12-14 lab: a reload while a run worked in its worktree showed two false errors. A live run
  // holding the workspace is a state, not a failed verification.
  it("shows a workspace a live run holds as the run's binding, without holding its verification", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    api.getActive.mockResolvedValue(activeView("ws-2"));
    api.reconcile.mockResolvedValue({ entries: [{ workspaceId: "ws-2", status: "run-owned" }] });

    await expect(restoreVerifiedActiveTaskWorkspace()).resolves.toMatchObject({
      view: { instance: { workspaceId: "ws-2" } },
      verified: false,
    });
    expect(diagnostics).toEqual([]);
  });

  it.each([
    "run-starting",
    "retained-undo",
    "runtime-slot-held",
    "recovery-unacknowledged",
  ] as const)(
    "restores a healthy binding as read-only while reconciliation reports %s",
    async (reason) => {
      api.getActive.mockResolvedValue(activeView("ws-2"));
      api.reconcile.mockResolvedValue(liveHeldReport(reason));

      await expect(restoreVerifiedActiveTaskWorkspace({ workbenchSlot: 1 })).resolves.toMatchObject(
        {
          view: { instance: { workspaceId: "ws-2", health: "healthy" } },
          verified: false,
          runHold: reason,
        },
      );
      expect(api.reconcile).toHaveBeenCalledWith({ root: "/repo", workbenchSlot: 1 });
      expect(api.getActive.mock.calls).toEqual([[1], [1]]);
    },
  );

  it("retains a usable worktree's read-only binding while Undo holds its changes", async () => {
    api.getActive.mockResolvedValue(activeView("ws-2"));
    api.reconcile.mockResolvedValue(liveHeldReport("retained-undo", { uncommittedChanges: true }));

    await expect(restoreVerifiedActiveTaskWorkspace()).resolves.toMatchObject({
      view: { instance: { workspaceId: "ws-2" } },
      verified: false,
      runHold: "retained-undo",
    });
  });

  it.each([
    { worktreeDirExists: false },
    { gitdirIdentityMatches: false },
    { taskBranchPresent: false },
    { pathContained: false },
    { lifecycleState: "recovery-required" },
  ] satisfies Partial<WorkspaceReconciliationFacts>[])(
    "fails closed when a run hold coexists with an unusable workspace, %o",
    async (observed) => {
      api.getActive.mockResolvedValue(activeView("ws-2"));
      api.reconcile.mockResolvedValue(liveHeldReport("recovery-unacknowledged", observed));

      await expect(restoreVerifiedActiveTaskWorkspace()).rejects.toMatchObject({
        name: "TaskWorkspaceRestoreVerificationError",
      });
    },
  );

  it("does not give a different workspace the hold observed for the previous pointer", async () => {
    api.getActive
      .mockResolvedValueOnce(activeView("ws-2"))
      .mockResolvedValueOnce(activeView("ws-3"));
    api.reconcile.mockResolvedValue(liveHeldReport("run-starting"));

    await expect(restoreVerifiedActiveTaskWorkspace()).rejects.toMatchObject({
      name: "TaskWorkspaceRestoreVerificationError",
    });
  });

  it("shows a view whose own health shows the problem without holding its verification", async () => {
    api.getActive.mockResolvedValue(activeView("ws-2", "drifted"));
    api.reconcile.mockResolvedValue({ entries: [{ workspaceId: "ws-2", status: "drifted" }] });

    await expect(restoreVerifiedActiveTaskWorkspace()).resolves.toMatchObject({
      view: { instance: { workspaceId: "ws-2", health: "drifted" } },
      verified: false,
    });
  });

  it("returns no view and holds nothing when no workspace is active", async () => {
    api.getActive.mockResolvedValue(null);

    await expect(restoreVerifiedActiveTaskWorkspace()).resolves.toEqual({
      view: null,
      verified: false,
    });
  });

  it("still fails closed on a recovery-required workspace the view claims healthy", async () => {
    api.getActive.mockResolvedValue(activeView("ws-2"));
    api.reconcile.mockResolvedValue({
      entries: [{ workspaceId: "ws-2", status: "recovery-required" }],
    });

    await expect(restoreVerifiedActiveTaskWorkspace()).rejects.toMatchObject({
      name: "TaskWorkspaceRestoreVerificationError",
    });
  });

  it("fails closed when the pass rejects a workspace the view still claims healthy", async () => {
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    api.getActive.mockResolvedValue(activeView("ws-2"));
    api.reconcile.mockResolvedValue({
      entries: [{ workspaceId: "ws-2", status: "stale-pointer" }],
    });

    await expect(
      restoreVerifiedActiveTaskWorkspace({ verifiedWorkspaceId: "ws-1" }),
    ).rejects.toMatchObject({ name: "TaskWorkspaceRestoreVerificationError" });
    // The refusal names the live status it saw, so a restore that failed for a customer can be
    // matched to the server's reconcile line without a screenshot (AGENTS.md §8).
    expect(
      diagnostics.some((line) => line.includes("restore-verify failed: status=stale-pointer")),
    ).toBe(true);
  });
});

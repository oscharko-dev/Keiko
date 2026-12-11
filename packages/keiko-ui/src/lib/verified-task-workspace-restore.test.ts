import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
      instance: { workspaceId: "ws-1" },
    });
    expect(api.reconcile).toHaveBeenCalledOnce();
  });

  it("skips the pass only for the identity the caller already verified", async () => {
    api.getActive.mockResolvedValue(activeView("ws-1"));

    await expect(
      restoreVerifiedActiveTaskWorkspace({ verifiedWorkspaceId: "ws-1" }),
    ).resolves.toMatchObject({ instance: { workspaceId: "ws-1" } });
    expect(api.reconcile).not.toHaveBeenCalled();
  });

  it("verifies an active workspace that differs from the held identity", async () => {
    api.getActive.mockResolvedValue(activeView("ws-2"));
    api.reconcile.mockResolvedValue({ entries: [{ workspaceId: "ws-2", status: "healthy" }] });

    await expect(
      restoreVerifiedActiveTaskWorkspace({ verifiedWorkspaceId: "ws-1" }),
    ).resolves.toMatchObject({ instance: { workspaceId: "ws-2" } });
    expect(api.reconcile).toHaveBeenCalledOnce();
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

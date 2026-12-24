// Parallel Coding Workbenches (owner decision 2026-12-12): every write that moves a Workbench's
// active pointer, takes a workspace from under a run or switches a shared Local checkout passes the
// one guard `installWorkspaceWriteGuards` puts on every Workbench's lifecycle, provisioning, repair
// and reconciliation service.
// One pin per write path; the route and lifecycle tests drive the same guard end to end.
import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "./deps.js";
import type {
  WorkspaceLifecycleService,
  WorkspaceReconciliationService,
  WorkspaceRepairService,
  WorkspaceProvisioningService,
  WorkspaceWrite,
  WorkspaceWriteAdmission,
} from "./task-workspace/types.js";
import { holdWorkbenchCheckout, sameCheckout } from "./workbench-checkout.js";
import {
  checkWorkspaceWrite,
  guardedWorkspaceProvisioning,
  installWorkspaceWriteGuards,
  isWorkspaceWriteGuarded,
} from "./workspace-write-guard.js";

const ROOT = "/work/guarded-checkout";

interface SlotFixture {
  readonly activeId?: string;
  readonly instance?: Partial<WorkspaceInstance>;
  readonly runs?: boolean;
  readonly undoWindowOpen?: boolean;
  readonly selectLocal?: (root: string, branch: string) => void;
}

/** One Workbench whose fake lifecycle runs the admission the guard passes in before it writes. */
function slot(fixture: SlotFixture): UiHandlerDeps & { readonly writes: string[] } {
  const writes: string[] = [];
  const admitted =
    (name: string, write: WorkspaceWrite) =>
    async (request: { readonly admit?: WorkspaceWriteAdmission | undefined }): Promise<void> => {
      await Promise.resolve();
      request.admit?.(write);
      writes.push(name);
    };
  const workspaceId = fixture.activeId;
  const transition: WorkspaceWrite = { kind: "workspace-transition", workspaceId: "ws-1" };
  const lifecycle = {
    activeWorkspaceId: () => workspaceId,
    setActive: admitted("setActive", { kind: "pointer" }),
    pause: admitted("pause", transition),
    resume: admitted("resume", transition),
    prepareHandoff: admitted("prepareHandoff", transition),
    clearActive: () => writes.push("clearActive"),
    selectLocal: (request: { readonly root: string; readonly branch: string }): void => {
      writes.push("selectLocal");
      fixture.selectLocal?.(request.root, request.branch);
    },
    selectFolder: () => writes.push("selectFolder"),
  } as unknown as WorkspaceLifecycleService;
  const repair = {
    repair: admitted("repair", transition),
  } as unknown as WorkspaceRepairService;
  const provision = admitted("provision", transition);
  const reconcileRow = admitted("reconcile", transition);
  const reconciliation = {
    reconcile: (
      _root?: string,
      _correlationId?: string,
      _parent?: string,
      admit?: WorkspaceWriteAdmission,
    ): Promise<void> => reconcileRow({ admit }),
  } as unknown as WorkspaceReconciliationService;
  const instance = {
    workspaceId: "ws-1",
    executionLocation: "local",
    repositoryRoot: ROOT,
    taskBranch: "keiko/task-a",
    ...fixture.instance,
    managedWorktreePath:
      fixture.instance?.managedWorktreePath ?? fixture.instance?.repositoryRoot ?? ROOT,
  } as WorkspaceInstance;
  const block =
    fixture.runs !== true
      ? undefined
      : {
          cause: fixture.undoWindowOpen === true ? "runtime-slot-held" : "run-executing",
          runId: "run-1",
          ...(fixture.undoWindowOpen === true ? { undoWindowOpen: true as const } : {}),
        };
  return {
    writes,
    workspaceLifecycle: lifecycle,
    workspaceRepair: repair,
    workspaceReconciliation: reconciliation,
    workspaceProvisioning: {
      getInstance: (id: string) => (id === "ws-1" ? instance : undefined),
      provision,
    },
    codingRuntimeOrchestrator: {
      workspaceSelectionBlock: () => block,
      workspaceSelectionRefused: () => block !== undefined,
    },
  } as unknown as UiHandlerDeps & { readonly writes: string[] };
}

/** The primary Workbench and one further slot, guarded the way the server composes them. */
function compose(
  own: SlotFixture,
  other: SlotFixture = {},
): {
  readonly deps: UiHandlerDeps & { readonly writes: string[] };
  readonly other: UiHandlerDeps & { readonly writes: string[] };
} {
  const deps = slot(own);
  const second = slot(other);
  const views = [deps, second];
  const heldByRun = (
    view: UiHandlerDeps,
    holds: (instance: WorkspaceInstance) => boolean,
  ): boolean => {
    const block = view.codingRuntimeOrchestrator?.workspaceSelectionBlock();
    const instance = view.workspaceProvisioning?.getInstance("ws-1");
    return (
      block !== undefined &&
      (block.cause !== "runtime-slot-held" || block.undoWindowOpen === true) &&
      instance !== undefined &&
      holds(instance)
    );
  };
  const workbenchWorkspaceInUse = (holds: (instance: WorkspaceInstance) => boolean): boolean =>
    views.some((view) => heldByRun(view, holds));
  const workbenchCheckoutInUse = (
    root: string,
    exceptRunId?: string,
    targetBranch?: string,
  ): boolean =>
    views.some((view) => {
      const block = view.codingRuntimeOrchestrator?.workspaceSelectionBlock();
      const instance = view.workspaceProvisioning?.getInstance("ws-1");
      return (
        block !== undefined &&
        block.runId !== exceptRunId &&
        (block.cause !== "runtime-slot-held" || block.undoWindowOpen === true) &&
        instance !== undefined &&
        (targetBranch === undefined || instance.taskBranch !== targetBranch) &&
        sameCheckout(instance.managedWorktreePath, root)
      );
    });
  Object.assign(deps, { workbenchWorkspaceInUse, workbenchCheckoutInUse });
  Object.assign(second, { workbenchWorkspaceInUse, workbenchCheckoutInUse });
  installWorkspaceWriteGuards(second);
  installWorkspaceWriteGuards(deps);
  return { deps, other: second };
}

function lifecycleOf(deps: UiHandlerDeps): WorkspaceLifecycleService {
  const lifecycle = deps.workspaceLifecycle;
  if (lifecycle === undefined) throw new Error("fixture has a lifecycle");
  return lifecycle;
}

const REQUEST = {
  workspaceId: "ws-1",
  correlationId: "corr-guard",
  requestedBy: "u",
  acquireLock: false,
  strategy: "abandon-and-cleanup",
  operatorApproved: false,
} as const;

function gitAt(root: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: root, encoding: "utf8" }).trim();
}

function taskBranchCheckout(currentBranch: "keiko/task-a" | "keiko/task-b"): {
  readonly root: string;
  readonly remove: () => void;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-write-guard-checkout-")));
  try {
    gitAt(root, ["init", "-q", "-b", "keiko/task-a"]);
    gitAt(root, ["config", "user.email", "test@keiko.example"]);
    gitAt(root, ["config", "user.name", "Keiko Test"]);
    gitAt(root, ["commit", "-q", "--allow-empty", "-m", "initial"]);
    gitAt(root, ["branch", "keiko/task-b"]);
    if (currentBranch !== "keiko/task-a") gitAt(root, ["checkout", currentBranch]);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    root,
    remove: (): void => {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

describe("the workspace write guard on every Workbench", () => {
  it("is installed on the primary Workbench and on every further slot, once", () => {
    const { deps, other } = compose({});
    expect(isWorkspaceWriteGuarded(deps.workspaceLifecycle)).toBe(true);
    expect(isWorkspaceWriteGuarded(deps.workspaceRepair)).toBe(true);
    expect(isWorkspaceWriteGuarded(other.workspaceLifecycle)).toBe(true);
    expect(isWorkspaceWriteGuarded(other.workspaceRepair)).toBe(true);
    for (const view of [deps, other]) {
      expect(isWorkspaceWriteGuarded(view.workspaceProvisioning)).toBe(true);
      expect(isWorkspaceWriteGuarded(view.workspaceReconciliation)).toBe(true);
    }
    const lifecycle = deps.workspaceLifecycle;
    installWorkspaceWriteGuards(deps);
    expect(deps.workspaceLifecycle).toBe(lifecycle);
  });

  it.each(["setActive", "pause", "resume", "prepareHandoff"] as const)(
    "refuses %s while the Workbench's own run uses its workspace, before the write",
    async (action) => {
      const { deps } = compose({ activeId: "ws-1", runs: true });
      await expect(lifecycleOf(deps)[action](REQUEST)).rejects.toMatchObject({
        code: "RUN_ACTIVE",
      });
      expect(deps.writes).toEqual([]);
    },
  );

  it("refuses a pause of a workspace another Workbench's run uses", async () => {
    const { deps } = compose({}, { activeId: "ws-1", runs: true });
    await expect(lifecycleOf(deps).pause(REQUEST)).rejects.toMatchObject({ code: "RUN_ACTIVE" });
    expect(deps.writes).toEqual([]);
  });

  it("lets an activation through when no run uses the workspace", async () => {
    const { deps } = compose({ activeId: "ws-1" }, { activeId: "ws-1" });
    await lifecycleOf(deps).setActive(REQUEST);
    expect(deps.writes).toEqual(["setActive"]);
  });

  it("refuses to clear the pointer or select a folder while the Workbench's run is live", () => {
    const { deps } = compose({ activeId: "ws-1", runs: true });
    const lifecycle = lifecycleOf(deps);
    expect(() => {
      lifecycle.clearActive({ correlationId: "corr-guard" });
    }).toThrow(expect.objectContaining({ code: "RUN_ACTIVE" }) as Error);
    expect(() => lifecycle.selectFolder?.({ root: ROOT } as never)).toThrow(
      expect.objectContaining({ code: "RUN_ACTIVE" }) as Error,
    );
    expect(deps.writes).toEqual([]);
  });

  it("blocks a different branch and permits the same branch with a live peer checkout", () => {
    const checkout = taskBranchCheckout("keiko/task-a");
    try {
      const { deps } = compose(
        {
          selectLocal: (root, branch) => {
            gitAt(root, ["checkout", branch]);
          },
        },
        {
          activeId: "ws-1",
          runs: true,
          instance: {
            repositoryRoot: checkout.root,
            managedWorktreePath: checkout.root,
            taskBranch: "keiko/task-a",
          },
        },
      );
      const writes = deps.writes;
      expect(gitAt(checkout.root, ["branch", "--show-current"])).toBe("keiko/task-a");
      expect(() =>
        lifecycleOf(deps).selectLocal?.({ root: checkout.root, branch: "keiko/task-b" } as never),
      ).toThrow(expect.objectContaining({ code: "RUN_ACTIVE" }) as Error);
      expect(gitAt(checkout.root, ["branch", "--show-current"])).toBe("keiko/task-a");
      expect(writes).toEqual([]);

      lifecycleOf(deps).selectLocal?.({ root: checkout.root, branch: "keiko/task-a" } as never);
      expect(gitAt(checkout.root, ["branch", "--show-current"])).toBe("keiko/task-a");
      expect(writes).toEqual(["selectLocal"]);
    } finally {
      checkout.remove();
    }
  });

  it("refuses selecting the run's persisted branch when the shared checkout is physically elsewhere", () => {
    const checkout = taskBranchCheckout("keiko/task-b");
    const { root } = checkout;
    try {
      const { deps } = compose(
        {
          selectLocal: (selectedRoot, branch) => {
            gitAt(selectedRoot, ["checkout", branch]);
          },
        },
        {
          activeId: "ws-1",
          runs: true,
          instance: {
            repositoryRoot: root,
            managedWorktreePath: root,
            taskBranch: "keiko/task-a",
          },
        },
      );
      const writes = deps.writes;

      expect(gitAt(root, ["branch", "--show-current"])).toBe("keiko/task-b");
      expect(() =>
        lifecycleOf(deps).selectLocal?.({ root, branch: "keiko/task-a" } as never),
      ).toThrow(expect.objectContaining({ code: "RUN_ACTIVE" }) as Error);
      expect(gitAt(root, ["branch", "--show-current"])).toBe("keiko/task-b");
      expect(writes).toEqual([]);
    } finally {
      checkout.remove();
    }
  });

  it("refuses a Local selection while a branch change holds the checkout", () => {
    const { deps } = compose({});
    const release = holdWorkbenchCheckout(ROOT);
    try {
      expect(() =>
        lifecycleOf(deps).selectLocal?.({ root: ROOT, branch: "main" } as never),
      ).toThrow(expect.objectContaining({ code: "LOCK_CONTENTION" }) as Error);
      expect(deps.writes).toEqual([]);
    } finally {
      release?.();
    }
  });

  it("refuses a repair of a workspace any Workbench's run uses", async () => {
    const { deps } = compose({}, { activeId: "ws-1", runs: true });
    const repair = deps.workspaceRepair;
    await expect(repair?.repair(REQUEST)).rejects.toMatchObject({ code: "RUN_ACTIVE" });
    expect(deps.writes).toEqual([]);
  });

  it("refuses a provision that would reuse the row of a workspace any Workbench's run uses", async () => {
    const { deps } = compose({}, { activeId: "ws-1", runs: true });
    await expect(
      deps.workspaceProvisioning?.provision({
        repositoryRequestPath: ROOT,
        taskId: "t",
        baseBranch: "main",
        requestedBy: "u",
      }),
    ).rejects.toMatchObject({ code: "RUN_ACTIVE" });
    expect(deps.writes).toEqual([]);
  });

  it("hands a requested reconciliation pass the guard, which refuses a row a run uses", async () => {
    const { deps } = compose({}, { activeId: "ws-1", runs: true });
    await expect(deps.workspaceReconciliation?.reconcile()).rejects.toMatchObject({
      code: "RUN_ACTIVE",
    });
    expect(deps.writes).toEqual([]);
  });

  // An Undo that is only offered writes nothing: opening and re-verifying go through, every write
  // of the workspace stays refused (#3904).
  it("binds a workspace another Workbench only offers an Undo for, and refuses its writes", () => {
    const { deps } = compose({});
    Object.assign(deps, {
      workbenchWorkspaceHold: (
        _workspaceId: string,
        _path?: string,
        options?: { readonly ignoreUndoWindow?: boolean },
      ) =>
        options?.ignoreUndoWindow === true
          ? undefined
          : { cause: "runtime-slot-held", undoWindowOpen: true, runId: "run-1" },
    });
    const workspaceId = "ws-1";
    expect(() => {
      checkWorkspaceWrite(deps, { kind: "workspace-binding", workspaceId }, "corr-bind");
    }).not.toThrow();
    expect(() => {
      checkWorkspaceWrite(deps, { kind: "workspace-transition", workspaceId }, "corr-write");
    }).toThrow(expect.objectContaining({ code: "RUN_ACTIVE", reason: "retained-undo" }) as Error);
  });

  it("asks to activate a provisioned workspace as a binding", async () => {
    const asked: WorkspaceWrite["kind"][] = [];
    const provisioning = guardedWorkspaceProvisioning(
      {
        activate: (request: { readonly admit?: () => void }): Promise<void> => {
          request.admit?.();
          return Promise.resolve();
        },
      } as unknown as WorkspaceProvisioningService,
      () => ({
        workbenchWorkspaceHold: (_id, _path, options): undefined => {
          asked.push(options?.ignoreUndoWindow === true ? "workspace-binding" : "pointer");
        },
      }),
    );
    await provisioning.activate({ workspaceId: "ws-1", requestedBy: "u" } as never);
    expect(asked).toEqual(["workspace-binding"]);
  });

  it.each([
    [{ cause: "run-executing" }, "run-executing"],
    [{ cause: "run-starting" }, "run-starting"],
    [{ cause: "runtime-slot-held", undoWindowOpen: true }, "retained-undo"],
    [{ cause: "runtime-slot-held", undoWindowClosing: true }, "retained-undo"],
  ] as const)("keeps the write denial and reports the %j hold", async (block, reason) => {
    const { deps } = compose({});
    const activityLog = createBufferedServerLogSink();
    Object.assign(deps, {
      activityLog,
      workbenchWorkspaceHold: () => ({ ...block, runId: "run-1" }),
    });
    await expect(
      deps.workspaceReconciliation?.reconcile(undefined, "corr-hold"),
    ).rejects.toMatchObject({
      code: "RUN_ACTIVE",
      status: 409,
      reason,
    });
    expect(deps.writes).toEqual([]);
    const refusal = activityLog.events.find(
      (event) => event.op === "coding-runtime.workspace-selection.refused",
    );
    expect(refusal).toMatchObject({
      correlationId: "corr-hold",
      extra: { blockedBy: block.cause, runId: "run-1" },
    });
  });

  it("lets a provision and a reconciliation pass through when no run uses the workspace", async () => {
    const { deps } = compose({});
    await deps.workspaceProvisioning?.provision({
      repositoryRequestPath: ROOT,
      taskId: "t",
      baseBranch: "main",
      requestedBy: "u",
    });
    await deps.workspaceReconciliation?.reconcile();
    expect(deps.writes).toEqual(["provision", "reconcile"]);
  });

  it("checks a stored Local activation's checkout like a direct Local selection", () => {
    const { deps } = compose({}, { activeId: "ws-1", runs: true });
    const write: WorkspaceWrite = { kind: "local-checkout", root: ROOT, branch: "keiko/task-b" };
    expect(() => {
      checkWorkspaceWrite(deps, write, "corr-guard");
    }).toThrow(expect.objectContaining({ code: "RUN_ACTIVE" }) as Error);
  });
});

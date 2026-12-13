// Parallel Coding Workbenches (owner decision 2026-12-12): every write that moves a Workbench's
// active pointer, takes a workspace from under a run or switches a shared Local checkout passes the
// one guard `installWorkspaceWriteGuards` puts on every Workbench's lifecycle, provisioning, repair
// and reconciliation service.
// One pin per write path; the route and lifecycle tests drive the same guard end to end.
import { describe, expect, it, vi } from "vitest";
import type { WorkspaceInstance } from "@oscharko-dev/keiko-contracts";
import type { UiHandlerDeps } from "./deps.js";
import type {
  WorkspaceLifecycleService,
  WorkspaceReconciliationService,
  WorkspaceRepairService,
  WorkspaceWrite,
  WorkspaceWriteAdmission,
} from "./task-workspace/types.js";
import { holdWorkbenchCheckout } from "./workbench-checkout.js";
import {
  checkWorkspaceWrite,
  installWorkspaceWriteGuards,
  isWorkspaceWriteGuarded,
} from "./workspace-write-guard.js";
import { activityAwareWorkspaceLifecycle } from "./workspace-activity-purge.js";

const ROOT = "/work/guarded-checkout";

interface SlotFixture {
  readonly activeId?: string;
  readonly instance?: Partial<WorkspaceInstance>;
  readonly runs?: boolean;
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
    selectLocal: () => writes.push("selectLocal"),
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
  } as WorkspaceInstance;
  const block = fixture.runs === true ? { cause: "run-executing", runId: "run-1" } : undefined;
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
  Object.assign(deps, {
    workbenchSlotDeps: new Map([[1, second]]),
    workbenchSlotRoster: () => [deps, second],
  });
  Object.assign(second, { workbenchSlotRoster: () => [deps, second] });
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

  it("refuses a Local selection on another branch of a checkout another Workbench's run uses", () => {
    const { deps } = compose({}, { activeId: "ws-1", runs: true });
    const select = (branch: string): unknown =>
      lifecycleOf(deps).selectLocal?.({ root: ROOT, branch } as never);
    expect(() => select("keiko/task-b")).toThrow(
      expect.objectContaining({ code: "RUN_ACTIVE" }) as Error,
    );
    expect(deps.writes).toEqual([]);
    select("keiko/task-a");
    expect(deps.writes).toEqual(["selectLocal"]);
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

describe("ending a Workbench's safe activity on a workspace switch", () => {
  // A fake lifecycle whose writes run the guard, then fail or move the active pointer as told.
  function purgeFixture(): {
    readonly purgeAll: ReturnType<typeof vi.fn>;
    readonly lifecycle: WorkspaceLifecycleService;
  } {
    const purgeAll = vi.fn();
    let active: string | undefined = "ws-current";
    const write =
      (moveTo: (request: { readonly workspaceId: string }) => string | undefined) =>
      async (request: {
        readonly workspaceId: string;
        readonly admit?: WorkspaceWriteAdmission;
      }): Promise<void> => {
        await Promise.resolve();
        request.admit?.({ kind: "pointer" });
        if (request.workspaceId === "ws-missing") throw new Error("WORKSPACE_NOT_FOUND");
        active = moveTo(request);
      };
    const inner = {
      activeWorkspaceId: () => active,
      activeRepositoryRoot: () => (active === undefined ? undefined : ROOT),
      setActive: write((request) => request.workspaceId),
      pause: write((request) => (request.workspaceId === active ? undefined : active)),
      resume: write((request) => request.workspaceId),
      prepareHandoff: write(() => active),
      clearActive: () => {
        active = undefined;
      },
    } as unknown as WorkspaceLifecycleService;
    const lifecycle = activityAwareWorkspaceLifecycle(inner, { purgeAll } as never);
    if (lifecycle === undefined) throw new Error("fixture has a lifecycle");
    return { purgeAll, lifecycle };
  }

  it("keeps the activity when the guard refuses the switch", async () => {
    const { purgeAll, lifecycle } = purgeFixture();
    const refuse: WorkspaceWriteAdmission = () => {
      throw new Error("refused");
    };
    await expect(lifecycle.setActive({ ...REQUEST, admit: refuse })).rejects.toThrow("refused");
    expect(purgeAll).not.toHaveBeenCalled();
  });

  it("keeps the activity when the activation fails after the guard admitted it", async () => {
    const { purgeAll, lifecycle } = purgeFixture();
    await expect(
      lifecycle.setActive({ ...REQUEST, workspaceId: "ws-missing", admit: () => undefined }),
    ).rejects.toThrow("WORKSPACE_NOT_FOUND");
    expect(purgeAll).not.toHaveBeenCalled();
  });

  it("keeps the activity when a pause or handoff leaves the selected workspace bound", async () => {
    const { purgeAll, lifecycle } = purgeFixture();
    await lifecycle.pause({ ...REQUEST, workspaceId: "ws-other" });
    await lifecycle.prepareHandoff({ ...REQUEST, workspaceId: "ws-current" });
    await lifecycle.setActive({ ...REQUEST, workspaceId: "ws-current" });
    expect(purgeAll).not.toHaveBeenCalled();
  });

  it("ends the activity once a switch moved the binding", async () => {
    const { purgeAll, lifecycle } = purgeFixture();
    await lifecycle.setActive({ ...REQUEST, admit: () => undefined });
    expect(purgeAll).toHaveBeenCalledWith("workspace-switch");
  });

  it("ends the activity when a pause unbinds the selected workspace or the pointer clears", async () => {
    const { purgeAll, lifecycle } = purgeFixture();
    await lifecycle.pause({ ...REQUEST, workspaceId: "ws-current" });
    expect(purgeAll).toHaveBeenCalledTimes(1);
    lifecycle.clearActive();
    expect(purgeAll).toHaveBeenCalledTimes(1);
  });
});

// Concurrency / race coverage for the managed task-workspace services (Issue #449, ADR-0093 D1).
//
// AC1: "Concurrent or repeated workspace mutations cannot silently corrupt managed workspace state."
// Before #449 every mutating flow was optimistic check-then-write: two concurrent provision() calls for
// the same (repo, task) both passed the gates and both raced `git worktree add`. These tests drive the
// REAL worktree adapter against disposable git repositories and prove the in-process mutex serializes
// same-resource mutations: exactly one worktree/row results, disjoint resources still run in parallel,
// and concurrent activate/pause/cleanup never leave a torn or duplicated state.

import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createNodeGitWorktreeAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-contracts";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { runMigrations } from "../store/schema.js";
import { buildWorkspaceInstanceStoreOverDatabase, type WorkspaceInstanceStore } from "./store.js";
import {
  buildActiveWorkspacePointerStoreOverDatabase,
  type ActiveWorkspacePointerStore,
} from "./active-store.js";
import { createWorkspaceMutexRegistry, type WorkspaceMutexRegistry } from "./mutex.js";
import { createWorkspaceProvisioningService } from "./provisioning.js";
import { createWorkspaceLifecycleService } from "./lifecycle.js";
import { createWorkspaceCleanupService } from "./cleanup.js";
import { createWorkspaceReconciliationService } from "./reconciliation.js";
import { createWorkspaceRepairService } from "./repair.js";
import { deriveRepositoryId } from "./naming.js";
import { TaskWorkspaceError } from "./errors.js";
import type {
  WorkspaceCleanupService,
  WorkspaceLifecycleService,
  WorkspaceProvisioningService,
} from "./types.js";

let repoRoot: string;
let managedRoot: string;
let db: DatabaseSync;
let store: WorkspaceInstanceStore;
let pointerStore: ActiveWorkspacePointerStore;
let mutex: WorkspaceMutexRegistry;
let provisioning: WorkspaceProvisioningService;
let lifecycle: WorkspaceLifecycleService;
let cleanup: WorkspaceCleanupService;
let idCounter: number;

function git(args: readonly string[]): void {
  execFileSync("git", [...args], { cwd: repoRoot });
}

function noopEvidence(): EvidenceStore {
  return {
    put: (id: string): string => `/evidence/${id}.json`,
    list: (): readonly string[] => [],
    get: (): string | undefined => undefined,
    delete: (): void => undefined,
  };
}

function adapterFor(workspace: WorkspaceInfo): ReturnType<typeof createNodeGitWorktreeAdapter> {
  return createNodeGitWorktreeAdapter({ workspace, processEnv: { PATH: process.env.PATH ?? "" } });
}

function buildServices(): void {
  store = buildWorkspaceInstanceStoreOverDatabase(db);
  pointerStore = buildActiveWorkspacePointerStoreOverDatabase(db);
  mutex = createWorkspaceMutexRegistry();
  const common = {
    store,
    activePointerStore: pointerStore,
    evidenceStore: noopEvidence(),
    managedRoot,
    createAdapter: adapterFor,
    redactString: (s: string): string => s,
    now: (): number => Date.now(),
    newId: (): string => `id-${String(idCounter++)}`,
    mutex,
  };
  provisioning = createWorkspaceProvisioningService(common);
  lifecycle = createWorkspaceLifecycleService({ ...common, provisioning });
  cleanup = createWorkspaceCleanupService(common);
}

function provisionRequest(taskId: string): {
  repositoryRequestPath: string;
  taskId: string;
  baseBranch: string;
  requestedBy: string;
} {
  return { repositoryRequestPath: repoRoot, taskId, baseBranch: "main", requestedBy: "actor" };
}

beforeEach(() => {
  repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-conc-repo-")));
  managedRoot = join(
    realpathSync(mkdtempSync(join(tmpdir(), "keiko-conc-mr-"))),
    "task-workspaces",
  );
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@keiko.example"]);
  git(["config", "user.name", "Keiko Test"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repoRoot, "README.md"), "# demo\n");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "initial"]);
  db = new DatabaseSync(":memory:");
  runMigrations(db);
  idCounter = 0;
  buildServices();
});

afterEach(() => {
  db.close();
  rmSync(repoRoot, { recursive: true, force: true });
  rmSync(managedRoot, { recursive: true, force: true });
});

describe("concurrent provision of the same (repo, task)", () => {
  it("serializes the race: exactly one worktree and one durable row result (AC1)", async () => {
    const results = await Promise.all([
      provisioning.provision(provisionRequest("t1")),
      provisioning.provision(provisionRequest("t1")),
    ]);
    // Both resolve to the SAME workspace — no duplicate row, no second worktree, no PROVISIONING_FAILED.
    const ids = new Set(results.map((r) => r.instance.workspaceId));
    expect(ids.size).toBe(1);
    // Exactly one call created the worktree; the serialized second call resumed it idempotently.
    expect(results.filter((r) => r.created)).toHaveLength(1);
    const repositoryId = deriveRepositoryId(repoRoot);
    expect(store.listByRepository(repositoryId)).toHaveLength(1);
    const [instance] = store.listByRepository(repositoryId);
    expect(instance?.lifecycleState).toBe("active");
    expect(existsSync(instance?.managedWorktreePath ?? "")).toBe(true);
  });

  it("stays correct under a burst of repeated concurrent provisions (AC3)", async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, () => provisioning.provision(provisionRequest("burst"))),
    );
    expect(new Set(results.map((r) => r.instance.workspaceId)).size).toBe(1);
    expect(results.filter((r) => r.created)).toHaveLength(1);
    expect(store.listByRepository(deriveRepositoryId(repoRoot))).toHaveLength(1);
  });
});

describe("concurrent provision of different tasks in the same repository", () => {
  it("does NOT over-serialize disjoint resources — both succeed with distinct worktrees", async () => {
    const [a, b] = await Promise.all([
      provisioning.provision(provisionRequest("alpha")),
      provisioning.provision(provisionRequest("beta")),
    ]);
    expect(a.instance.workspaceId).not.toBe(b.instance.workspaceId);
    expect(a.instance.managedWorktreePath).not.toBe(b.instance.managedWorktreePath);
    expect(existsSync(a.instance.managedWorktreePath)).toBe(true);
    expect(existsSync(b.instance.managedWorktreePath)).toBe(true);
    expect(store.listByRepository(deriveRepositoryId(repoRoot))).toHaveLength(2);
  });
});

// A new worktree was refused as `locked` by the bind that had just created it (N153). `git worktree
// add` creates the directory long before its checkout ends, so a pass that started meanwhile read the
// `provisioning` row, spawned git for it, and wrote that stale row back over the finished one.
describe("a reconciliation pass during a provision", () => {
  function servicesDeps(createAdapter: typeof adapterFor): {
    store: WorkspaceInstanceStore;
    activePointerStore: ActiveWorkspacePointerStore;
    evidenceStore: EvidenceStore;
    managedRoot: string;
    createAdapter: typeof adapterFor;
    redactString: (s: string) => string;
    now: () => number;
    newId: () => string;
    mutex: WorkspaceMutexRegistry;
  } {
    return {
      store,
      activePointerStore: pointerStore,
      evidenceStore: noopEvidence(),
      managedRoot,
      createAdapter,
      redactString: (s: string): string => s,
      now: (): number => Date.now(),
      newId: (): string => `id-${String(idCounter++)}`,
      mutex,
    };
  }

  function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
    let open = (): void => undefined;
    const opened = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { opened, open };
  }

  it("reports a row under provision as locked without waiting for it or writing it", async () => {
    const added = gate();
    const finishAdd = gate();
    const createAdapter = (workspace: WorkspaceInfo): ReturnType<typeof adapterFor> => {
      const adapter = adapterFor(workspace);
      return {
        ...adapter,
        addWorktree: async (
          args: Parameters<typeof adapter.addWorktree>[0],
        ): ReturnType<typeof adapter.addWorktree> => {
          const result = await adapter.addWorktree(args);
          added.open();
          await finishAdd.opened;
          return result;
        },
      };
    };
    const activityLog = createBufferedServerLogSink();
    const deps = { ...servicesDeps(createAdapter), activityLog };
    const provisioned = createWorkspaceProvisioningService(deps).provision(provisionRequest("new"));
    await added.opened;
    const before = store.listAll();
    // Resolves while the checkout is still running, so no Workbench waits for another's.
    const report = await createWorkspaceReconciliationService(deps).reconcile(repoRoot);

    expect(report.entries).toMatchObject([{ status: "locked" }]);
    expect(store.listAll()).toEqual(before);
    expect(activityLog.events.map((line) => [line.op, line.extra?.outcome])).toContainEqual([
      "task-workspace.lifecycle",
      "blocked",
    ]);
    const blocked = activityLog.events.find(
      (line) => line.extra?.failureKind === "LOCK_CONTENTION",
    );
    expect(blocked?.extra?.outcome).toBe("blocked");
    expect(blocked?.correlationId).toBeDefined();
    finishAdd.open();
    await expect(provisioned).resolves.toMatchObject({ created: true });
  });

  it("waits for a row whose provisioning lock has expired and judges the finished one", async () => {
    const added = gate();
    const finishAdd = gate();
    const createAdapter = (workspace: WorkspaceInfo): ReturnType<typeof adapterFor> => {
      const adapter = adapterFor(workspace);
      return {
        ...adapter,
        addWorktree: async (
          args: Parameters<typeof adapter.addWorktree>[0],
        ): ReturnType<typeof adapter.addWorktree> => {
          const result = await adapter.addWorktree(args);
          added.open();
          await finishAdd.opened;
          return result;
        },
      };
    };
    const deps = servicesDeps(createAdapter);
    const provisioned = createWorkspaceProvisioningService(deps).provision(provisionRequest("new"));
    await added.opened;
    const later = { ...deps, now: (): number => Date.now() + 60 * 60 * 1000 };
    const report = createWorkspaceReconciliationService(later).reconcile(repoRoot);
    finishAdd.open();

    await expect(provisioned).resolves.toMatchObject({ created: true });
    await expect(report).resolves.toMatchObject({ entries: [{ status: "healthy" }] });
  });

  // What the browser does: the bind pass it sends after the 201 must read the new row healthy at
  // once, although a pass that began during the checkout is still running.
  it("binds on the first attempt while a pass from during the checkout still runs", async () => {
    await provisioning.provision(provisionRequest("older"));
    const added = gate();
    const finishAdd = gate();
    const probed = gate();
    const answerOlder = gate();
    let olderPass = false;
    const createAdapter = (workspace: WorkspaceInfo): ReturnType<typeof adapterFor> => {
      const adapter = adapterFor(workspace);
      return {
        ...adapter,
        addWorktree: async (
          args: Parameters<typeof adapter.addWorktree>[0],
        ): ReturnType<typeof adapter.addWorktree> => {
          const result = await adapter.addWorktree(args);
          added.open();
          await finishAdd.opened;
          return result;
        },
        // Holds the first pass on the other row for as long as the test wants.
        localBranchExists: async (branch: string): Promise<boolean> => {
          if (olderPass) {
            olderPass = false;
            probed.open();
            await answerOlder.opened;
          }
          return adapter.localBranchExists(branch);
        },
      };
    };
    const deps = servicesDeps(createAdapter);
    const passes = createWorkspaceReconciliationService(deps);
    const provisioned = createWorkspaceProvisioningService(deps).provision(
      provisionRequest("next"),
    );
    await added.opened;
    olderPass = true;
    const older = passes.reconcile(repoRoot);
    await probed.opened;
    finishAdd.open();
    const { instance } = await provisioned;

    const bind = passes.reconcile(repoRoot);
    answerOlder.open();
    const report = await bind;
    expect(report.entries.find((e) => e.workspaceId === instance.workspaceId)?.status).toBe(
      "healthy",
    );
    await expect(
      lifecycle.setActive({
        workspaceId: instance.workspaceId,
        requestedBy: "actor",
        acquireLock: false,
      }),
    ).resolves.toMatchObject({ instance: { lifecycleState: "active", lock: null } });
    await older;
    expect(store.getById(instance.workspaceId)).toMatchObject({ health: "healthy", lock: null });
  });

  // The repair holds the row's key already; a provision of the same row waits behind it instead of
  // standing in front of its repository key.
  it("lets a repair re-materialize while a provision of the same task is queued", async () => {
    const { instance } = await provisioning.provision(provisionRequest("mend"));
    rmSync(instance.managedWorktreePath, { recursive: true, force: true });
    const repair = createWorkspaceRepairService({ ...servicesDeps(adapterFor), provisioning });
    const results = await Promise.allSettled([
      repair.repair({
        workspaceId: instance.workspaceId,
        requestedBy: "actor",
        strategy: "recreate-worktree",
        operatorApproved: true,
      }),
      provisioning.provision(provisionRequest("mend")),
    ]);

    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("fulfilled");
  });

  // A provision of an existing row waits for the pass reading it, so the pass cannot write last.
  it("holds a provision back while a pass is reading the same row", async () => {
    await provisioning.provision(provisionRequest("kept"));
    const probed = gate();
    const answer = gate();
    const createAdapter = (workspace: WorkspaceInfo): ReturnType<typeof adapterFor> => {
      const adapter = adapterFor(workspace);
      return {
        ...adapter,
        localBranchExists: async (branch: string): Promise<boolean> => {
          probed.open();
          await answer.opened;
          return adapter.localBranchExists(branch);
        },
      };
    };
    const pass = createWorkspaceReconciliationService(servicesDeps(createAdapter)).reconcile(
      repoRoot,
    );
    await probed.opened;
    let resumed = false;
    const provisioned = provisioning.provision(provisionRequest("kept")).then(() => {
      resumed = true;
    });
    // Enough turns for an unserialized resume to finish: it only resolves the repository first.
    await provisioning.provision(provisionRequest("other"));

    expect(resumed).toBe(false);
    answer.open();
    await Promise.all([pass, provisioned]);
    expect(resumed).toBe(true);
  });

  // The pass starts while the checkout runs (N153): it must not store what it saw then.
  it("leaves the provisioned workspace active and unlocked", async () => {
    const added = gate();
    const finishAdd = gate();
    const answerPass = gate();
    let adding = false;
    const createAdapter = (workspace: WorkspaceInfo): ReturnType<typeof adapterFor> => {
      const adapter = adapterFor(workspace);
      return {
        ...adapter,
        addWorktree: async (
          args: Parameters<typeof adapter.addWorktree>[0],
        ): ReturnType<typeof adapter.addWorktree> => {
          const result = await adapter.addWorktree(args);
          adding = true;
          added.open();
          await finishAdd.opened;
          return result;
        },
        localBranchExists: async (branch: string): Promise<boolean> => {
          if (adding) await answerPass.opened;
          return adapter.localBranchExists(branch);
        },
      };
    };
    const deps = servicesDeps(createAdapter);
    const provisioned = createWorkspaceProvisioningService(deps).provision(provisionRequest("new"));
    await added.opened;
    const pass = createWorkspaceReconciliationService(deps).reconcile(repoRoot);
    finishAdd.open();
    const { instance } = await provisioned;
    adding = false;
    answerPass.open();
    const report = await pass;

    const stored = store.getById(instance.workspaceId);
    expect(stored).toMatchObject({ lifecycleState: "active", health: "healthy", lock: null });
    expect(report.entries).toMatchObject([{ workspaceId: instance.workspaceId, status: "locked" }]);
    // The bind that follows the provision reads it healthy.
    const next = await createWorkspaceReconciliationService(deps).reconcile(repoRoot);
    expect(next.entries).toMatchObject([{ status: "healthy" }]);
  });
});

describe("concurrent lifecycle mutations of one workspace", () => {
  it("serializes activate + pause without leaving a torn state", async () => {
    const provisioned = await provisioning.provision(provisionRequest("life"));
    const workspaceId = provisioned.instance.workspaceId;
    // Race a switch (activate + set pointer) against a pause. Each runs under the ws: key, so they
    // serialize; the outcome is a single legal terminal state, never a half-written row.
    const outcomes = await Promise.allSettled([
      lifecycle.setActive({ workspaceId, requestedBy: "actor", acquireLock: false }),
      lifecycle.pause({ workspaceId, requestedBy: "actor" }),
    ]);
    // At least one must succeed; any rejection is a CLASSIFIED TaskWorkspaceError, never a raw crash.
    expect(outcomes.some((o) => o.status === "fulfilled")).toBe(true);
    for (const o of outcomes) {
      if (o.status === "rejected") expect(o.reason).toBeInstanceOf(TaskWorkspaceError);
    }
    const final = store.getById(workspaceId);
    expect(final).toBeDefined();
    expect(["active", "paused"]).toContain(final?.lifecycleState);
    // The singleton active pointer must NEVER durably bind a non-active workspace: setActive re-verifies
    // the live state under the active: key before writing the pointer, so the cross-key window between
    // activate and the pointer flip cannot advertise a paused task as active (security MEDIUM fix).
    const active = lifecycle.getActive();
    if (active !== undefined) {
      expect(active.instance.workspaceId).toBe(workspaceId);
      expect(active.instance.lifecycleState).toBe("active");
    }
  });

  it("never binds the active pointer to a workspace a concurrent pause moved out of active", async () => {
    // Tighter probe of the cross-key race: many rounds of setActive racing pause on the same workspace.
    // Every observable end state must satisfy the invariant — pointer set ⇒ workspace is active.
    const provisioned = await provisioning.provision(provisionRequest("race"));
    const workspaceId = provisioned.instance.workspaceId;
    for (let round = 0; round < 8; round += 1) {
      await Promise.allSettled([
        lifecycle.setActive({ workspaceId, requestedBy: "actor", acquireLock: false }),
        lifecycle.pause({ workspaceId, requestedBy: "actor" }),
      ]);
      const active = lifecycle.getActive();
      if (active !== undefined) {
        expect(active.instance.lifecycleState).toBe("active");
      }
      // Reset to a known active state for the next round (serialized — no concurrency here).
      await lifecycle.setActive({ workspaceId, requestedBy: "actor", acquireLock: false });
    }
  });
});

describe("concurrent complete-cleanup of one cleanup-pending workspace", () => {
  it("removes exactly once — the serialized second attempt is a classified no-op, not a double delete", async () => {
    const provisioned = await provisioning.provision(provisionRequest("gone"));
    const workspaceId = provisioned.instance.workspaceId;
    // Move the just-provisioned (clean) worktree to a settled, cleanup-eligible state, then request
    // cleanup so it is cleanup-pending before the concurrent complete-cleanup race.
    store.upsert({ ...provisioned.instance, lifecycleState: "archived" });
    await cleanup.cleanup({
      workspaceId,
      requestedBy: "actor",
      operatorApproved: true,
      mode: "request",
    });

    const attempts = await Promise.allSettled([
      cleanup.cleanup({
        workspaceId,
        requestedBy: "actor",
        operatorApproved: true,
        mode: "complete",
      }),
      cleanup.cleanup({
        workspaceId,
        requestedBy: "actor",
        operatorApproved: true,
        mode: "complete",
      }),
    ]);
    // The serialized pair: one completes the removal; the other finds the row gone and rejects with a
    // classified WORKSPACE_NOT_FOUND (never a crash, never a second physical delete of a live tree).
    const completed = attempts.filter(
      (a) => a.status === "fulfilled" && a.value.outcome === "completed",
    );
    expect(completed).toHaveLength(1);
    for (const a of attempts) {
      if (a.status === "rejected") expect(a.reason).toBeInstanceOf(TaskWorkspaceError);
    }
    expect(store.getById(workspaceId)).toBeUndefined();
  });
});

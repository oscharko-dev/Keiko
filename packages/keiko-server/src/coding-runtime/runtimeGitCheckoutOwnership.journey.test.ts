import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { createInMemoryEvidenceStore, type EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { gitFileOnlySyncRunner, gitWorktreeWriteRunner } from "@oscharko-dev/keiko-git";
import { defaultGitProcessRunner, type GitProcessRunner } from "../gitRoutes.js";
import { createInMemoryGitDeliveryApprovalStore } from "../gitDelivery/approvalStore.js";
import { resolveProjectWorkspace } from "../gitDelivery/execution.js";
import { RuntimeGitService } from "../gitDelivery/runtimeGitService.js";
import { runSyncExecute } from "../gitDelivery/syncExecution.js";
import type { VerifiedCommitRunContext } from "../gitDelivery/verifiedCommitTypes.js";
import { foreignOriginDigest } from "../gitDelivery/verifiedRepositoryIdentity.js";
import { createInMemoryUiStore } from "../store/index.js";
import type { BoundWorkspaceView, WorkspaceLifecycleService } from "../task-workspace/types.js";
import { withLocalCheckout } from "../task-workspace/local-checkout.js";
import { createFunctionalTaskWorkspaceOwners } from "../test-support/functional-task-workspace.js";
import { guardedWorkspaceLifecycle } from "../workspace-write-guard.js";
import { createCodingRunAdmission, type CodingRunAdmission } from "./codingRunAdmission.js";
import {
  createCodingRuntimeRunStore,
  type CodingRuntimeRunStore,
} from "./codingRuntimeSnapshotStore.js";
import { runtimeWorkspaceBindingFacts } from "./codingRuntimeWorkspaceBinding.js";
import { createGovernedTaskBranches } from "./governedTaskBranches.js";
import { createProductionTaskBranchPort } from "./productionTaskBranchPort.js";
import { createGovernedSyncHeads, type GovernedSyncHead } from "./governedSyncHeads.js";
import {
  productionWorkspaceMatches,
  resolveProductionRuntimeContext,
  type ProductionWorkspaceAuthorityInput,
} from "./productionRuntimeWorkspaceAuthority.js";
import type { CodingRuntimeTrustedContext } from "./runtimeAuthorityService.js";

const digest = createHash("sha256").update("fixture").digest("hex");
const runs = { owner: "run-41", peer: "run-42" } as const;
const roots: string[] = [];
const disposals: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixtureGit(base: string): (cwd: string, ...args: string[]) => string {
  return (cwd, ...args): string =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH,
        HOME: base,
        GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.test",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_COMMITTER_EMAIL: "fixture@example.test",
      },
    }).trim();
}

function initializeRepositories(
  base: string,
  git: ReturnType<typeof fixtureGit>,
): {
  readonly root: string;
  readonly remote: string;
  readonly upstream: string;
  readonly expected: string;
} {
  const root = join(base, "owner");
  const remote = join(base, "remote.git");
  const upstream = join(base, "upstream");
  git(base, "init", "-qb", "dev", root);
  writeFileSync(join(root, "example.js"), "export const example = 1;\n");
  git(root, "add", "example.js");
  git(root, "commit", "-qm", "Initial fixture");
  git(root, "switch", "-qc", "codex/task");
  git(base, "init", "-q", "--bare", "-b", "codex/task", remote);
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-qu", "origin", "codex/task");
  git(base, "clone", "-qb", "codex/task", remote, upstream);
  writeFileSync(join(upstream, "example.js"), "export const example = 2;\n");
  git(upstream, "commit", "-qam", "Publish fixture update");
  git(upstream, "push", "-q", "origin", "codex/task");
  return { root, remote, upstream, expected: git(upstream, "rev-parse", "HEAD") };
}

interface Fixture {
  readonly admission: CodingRunAdmission;
  readonly ledger: CodingRuntimeRunStore;
  readonly authority: ProductionWorkspaceAuthorityInput;
  readonly workspace: BoundWorkspaceView;
  readonly upstream: string;
  readonly readHead: () => string;
  readonly expected: string;
  readonly peer: CodingRuntimeTrustedContext;
  readonly ownerAuthorized: () => boolean;
  readonly events: ServerLogEvent[];
  readonly addLivePeer: () => void;
  readonly reserveOutsideCheckoutMutation: (workspaceRoot: string) => (() => void) | undefined;
  readonly service: (runner?: GitProcessRunner, duringAdoption?: () => void) => RuntimeGitService;
}

function createFixtureRun(
  ledger: CodingRuntimeRunStore,
  workspace: BoundWorkspaceView,
  runId: string,
  slot: number,
): void {
  ledger.forWorkbench(slot).create({
    schemaVersion: "1",
    state: "running",
    runId,
    revision: 1,
    requestedMode: "supervised-coding",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    taskDigest: digest,
    operatorDigest: digest,
    authorityDigest: digest,
    provenanceDigest: digest,
    ...runtimeWorkspaceBindingFacts(workspace),
    patchByteCount: 0,
    modelRequestCount: 0,
  });
}

interface CheckoutFixture {
  readonly managedRoot: string;
  readonly workspace: BoundWorkspaceView;
  readonly lifecycle: WorkspaceLifecycleService;
  readonly ledger: CodingRuntimeRunStore;
}

function localCheckout(
  root: string,
  managedRoot: string,
  evidenceStore: EvidenceStore,
): CheckoutFixture {
  mkdirSync(managedRoot);
  const workspaceOwners = createFunctionalTaskWorkspaceOwners(managedRoot, evidenceStore);
  disposals.push(() => {
    workspaceOwners.db.close();
  });
  const ledger = createCodingRuntimeRunStore(workspaceOwners.db);
  const projects = createInMemoryUiStore();
  projects.createProject(root, "journey");
  const local = withLocalCheckout(
    workspaceOwners.lifecycle,
    workspaceOwners.activePointerStore,
    projects,
    workspaceOwners.instances,
    {
      evidenceStore,
      redactString: (value): string => value,
      now: Date.now,
    },
  );
  const lifecycle = guardedWorkspaceLifecycle(local, () => ({}));
  const { selectLocal } = lifecycle;
  if (selectLocal === undefined) throw new Error("Local selection is unavailable");
  const workspace = selectLocal({ root, branch: "codex/task", requestedBy: "fixture" });
  return { managedRoot: workspaceOwners.managedRoot, workspace, lifecycle, ledger };
}

function bindRuns(
  workspace: BoundWorkspaceView,
  authority: ProductionWorkspaceAuthorityInput,
): { readonly owner: CodingRuntimeTrustedContext; readonly peer: CodingRuntimeTrustedContext } {
  const bind = (runId: string): CodingRuntimeTrustedContext =>
    resolveProductionRuntimeContext(authority, {
      runId,
      requestId: runId,
      taskIntent: "Inspect the fixture",
      requestedMode: "supervised-coding",
      workspaceId: workspace.instance.workspaceId,
      workspaceRoot: workspace.binding.activeRoot,
      serverPrincipal: "fixture",
    });
  return { owner: bind(runs.owner), peer: bind(runs.peer) };
}

function gitContext(
  { workspace, root, remote }: { workspace: BoundWorkspaceView; root: string; remote: string },
  stillAuthorized: () => boolean,
): VerifiedCommitRunContext {
  return {
    runId: runs.owner,
    correlationId: runs.owner,
    envelopeDigest: digest,
    runtimeAuthorityDigest: digest,
    workspaceDigest: runtimeWorkspaceBindingFacts(workspace).workspaceDigest,
    repositoryDigest: foreignOriginDigest(remote),
    workspace: {
      root,
      selectedRoot: root,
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
    buffersClean: () => true,
    stillAuthorized,
  };
}

type GitServiceOptions = ConstructorParameters<typeof RuntimeGitService>[0];

const fileSyncRunner: GitProcessRunner = (args, options) => {
  if (args.includes("fetch")) return gitFileOnlySyncRunner(args, options);
  return args.includes("merge")
    ? gitWorktreeWriteRunner(args, options)
    : defaultGitProcessRunner(args, options);
};

function gitService(
  options: GitServiceOptions,
  syncHeads: ReturnType<typeof createGovernedSyncHeads>,
): Fixture["service"] {
  return (runner = fileSyncRunner, duringAdoption) =>
    new RuntimeGitService({
      ...options,
      sync: { runner },
      recordGovernedSyncHead: (head: GovernedSyncHead): void => {
        duringAdoption?.();
        syncHeads.record(head);
      },
    });
}

function runtimeGitOptions(
  context: VerifiedCommitRunContext,
  ledger: CodingRuntimeRunStore,
  evidenceStore: EvidenceStore,
  base: string,
  events: ServerLogEvent[],
): GitServiceOptions {
  return {
    context: (): VerifiedCommitRunContext => context,
    snapshots: ledger,
    mode: () => "supervised-coding" as const,
    messageAllowed: () => Promise.resolve(true),
    invalidateVerification: (): void => undefined,
    execution: {
      processEnv: { PATH: process.env.PATH, HOME: base },
      approvalStore: createInMemoryGitDeliveryApprovalStore(),
      activityLog: {
        write: (event: ServerLogEvent): void => {
          events.push(event);
        },
      },
    },
    mutationDeps: { env: {}, redactor: (value: unknown) => value, evidenceStore },
  };
}

function fixture(): Fixture {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "keiko-head-ownership-")));
  roots.push(base);
  const git = fixtureGit(base);
  const { root, remote, upstream, expected } = initializeRepositories(base, git);
  const readHead = (): string => git(root, "rev-parse", "HEAD");
  const evidenceStore = createInMemoryEvidenceStore();
  const admission = createCodingRunAdmission();
  const { managedRoot, workspace, lifecycle, ledger } = localCheckout(
    root,
    join(base, "managed"),
    evidenceStore,
  );
  const syncHeads = createGovernedSyncHeads();
  const authority: ProductionWorkspaceAuthorityInput = {
    deploymentCeiling: "supervised-coding",
    workspaceLifecycle: lifecycle,
    managedTaskWorkspaceRoot: managedRoot,
    readWorkspaceHead: readHead,
    governedSyncHead: syncHeads.latest,
  };
  const scope = runtimeWorkspaceBindingFacts(workspace);
  const { owner, peer } = bindRuns(workspace, authority);
  const ownerAuthorized = (): boolean => productionWorkspaceMatches(authority, owner);
  createFixtureRun(ledger, workspace, runs.owner, 0);
  const events: ServerLogEvent[] = [];
  const reserveCheckoutMutation = (): (() => void) | undefined =>
    ledger.hasBlockingWorkspaceRun(scope.workspaceDigest, runs.owner)
      ? undefined
      : admission.reserveBranchChange({ runId: runs.owner, workspaceRoot: root });
  const context = gitContext({ workspace, root, remote }, ownerAuthorized);
  const options = runtimeGitOptions(context, ledger, evidenceStore, base, events);
  return {
    admission,
    ledger,
    authority,
    workspace,
    upstream,
    readHead,
    expected,
    peer,
    ownerAuthorized,
    events,
    addLivePeer: (): void => {
      createFixtureRun(ledger, workspace, runs.peer, 1);
    },
    reserveOutsideCheckoutMutation: (workspaceRoot) =>
      ledger.hasBlockingWorkspaceRun(scope.workspaceDigest, "")
        ? undefined
        : admission.reserveBranchChange({ runId: "", workspaceRoot }),
    service: gitService({ ...options, reserveCheckoutMutation }, syncHeads),
  };
}

function execute(
  service: RuntimeGitService,
  operation: "fetch" | "pull",
  check: () => boolean,
): ReturnType<RuntimeGitService["execute"]> {
  return service.execute(
    { action: "git", actionId: operation, idempotencyKey: operation, operation },
    { check },
  );
}

it.each(["live", "preparing"] as const)(
  "preserves an existing %s peer on a shared checkout during governed pull",
  async (peerState) => {
    const f = fixture();
    const before = f.readHead();
    if (peerState === "live") f.addLivePeer();
    else {
      const release = f.admission.reserveStartingWorkspace(runs.peer, f.workspace.instance);
      if (release === undefined) throw new Error("preparing peer was refused before pull");
      disposals.push(release);
    }
    expect(productionWorkspaceMatches(f.authority, f.peer)).toBe(true);
    const service = f.service();

    await expect(execute(service, "fetch", f.ownerAuthorized)).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(f.readHead()).toBe(before);
    await expect(execute(service, "pull", f.ownerAuthorized)).resolves.toMatchObject({
      status: "checkout-busy",
    });

    expect(f.readHead()).toBe(before);
    expect(productionWorkspaceMatches(f.authority, f.peer)).toBe(true);
    expect(
      f.events.find((event) => event.op === "git.runtime-action" && event.extra?.phase === "pull")
        ?.extra,
    ).toMatchObject({
      syncOutcome: "checkout-busy",
    });
  },
);

it("reserves the governed pull before the physical join and retains it through HEAD adoption", async () => {
  const f = fixture();
  const incomingAdmissions: boolean[] = [];
  const observeAdmission = (): void => {
    const incoming = f.admission.reserveStartingWorkspace(runs.peer, f.workspace.instance);
    incomingAdmissions.push(incoming !== undefined);
    incoming?.();
  };
  const runner: GitProcessRunner = (args, options) => {
    if (args.includes("merge")) {
      observeAdmission();
      const disjoint = f.admission.reserveStartingWorkspace("run-43", {
        ...f.workspace.instance,
        managedWorktreePath: f.upstream,
      });
      expect(disjoint).toBeTypeOf("function");
      disjoint?.();
    }
    return fileSyncRunner(args, options);
  };
  const adopted = vi.fn((): void => {
    observeAdmission();
    expect(f.readHead()).toBe(f.expected);
  });
  await expect(
    execute(f.service(runner, adopted), "pull", f.ownerAuthorized),
  ).resolves.toMatchObject({ status: "succeeded" });
  expect(adopted).toHaveBeenCalledOnce();
  expect(incomingAdmissions).toEqual([false, false]);
  expect(f.ownerAuthorized()).toBe(true);
  const release = f.admission.reserveStartingWorkspace(runs.peer, f.workspace.instance);
  expect(release).toBeTypeOf("function");
  release?.();
});

it("declines the shared sync owner's pull on an occupied Workbench checkout", async () => {
  const f = fixture();
  const before = f.readHead();
  const root = f.workspace.binding.activeRoot;
  const seams = {
    runner: fileSyncRunner,
    correlationId: "human-pull",
    reserveCheckoutMutation: f.reserveOutsideCheckoutMutation,
    activityLog: {
      write: (event: ServerLogEvent): void => {
        f.events.push(event);
      },
    },
  };
  await expect(runSyncExecute("pull", root, undefined, seams)).resolves.toMatchObject({
    outcome: "checkout-busy",
  });
  expect(f.readHead()).toBe(before);
  expect(f.ownerAuthorized()).toBe(true);
  expect(f.events.find((event) => event.op === "git.delivery.dispatch.no-spawn")).toMatchObject({
    correlationId: "human-pull",
    errorKind: "conflict",
    extra: { operation: "pull", reason: "checkout-busy" },
  });
});

function registeredAlias(root: string): string {
  const alias = join(dirname(root), "registered-project");
  symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
  const store = createInMemoryUiStore();
  store.createProject(alias, "aliased checkout");
  const workspace = resolveProjectWorkspace({ store }, alias);
  if (workspace?.root !== alias) throw new Error("Git admission changed the registered path");
  return workspace.root;
}

function checkoutPort(
  f: Fixture,
  workspaceRoot: string,
  runId: string,
): NonNullable<ReturnType<typeof createProductionTaskBranchPort>> {
  const port = createProductionTaskBranchPort({
    workspaceId: f.workspace.instance.workspaceId,
    lifecycle: { admitTaskBranch: () => "admitted", adoptTaskBranch: () => f.workspace },
    branches: createGovernedTaskBranches(),
    authority: { rebindGitDeliveryBranch: () => undefined },
    checkout: {
      runId,
      workspaceRoot,
      admission: f.admission,
      hasBlockingRun: f.ledger.hasBlockingWorkspaceRun,
    },
  });
  if (port === undefined) throw new Error("Git checkout port unavailable");
  return port;
}

it("refuses an admitted Git alias of a live Workbench's physical checkout", () => {
  const f = fixture();
  const alias = registeredAlias(f.workspace.binding.activeRoot);
  expect(checkoutPort(f, alias, "").reserve?.()).toBeUndefined();
});

it("reserves a Git alias against admission through the native checkout path", () => {
  const f = fixture();
  const root = f.workspace.binding.activeRoot;
  const alias = registeredAlias(root);
  const release = checkoutPort(f, alias, runs.owner).reserve?.();
  if (release === undefined) throw new Error("the owner could not reserve its checkout");
  try {
    const incoming = f.admission.reserveStartingWorkspace(runs.peer, f.workspace.instance);
    incoming?.();
    expect(incoming).toBeUndefined();
  } finally {
    release();
  }
});

it("declines a Git checkout reservation when the native directory cannot be proved", () => {
  const f = fixture();
  const missing = join(dirname(f.workspace.binding.activeRoot), "missing-checkout");
  expect(checkoutPort(f, missing, "").reserve?.()).toBeUndefined();
});

it("uses the resolved checkout for the Git effect if its registered alias changes", async () => {
  const f = fixture();
  const root = f.workspace.binding.activeRoot;
  const alias = registeredAlias(root);
  const reserveCheckoutMutation = (workspaceRoot: string): (() => void) | undefined => {
    const release = checkoutPort(f, workspaceRoot, runs.owner).reserve?.();
    if (release !== undefined) {
      rmSync(alias);
      symlinkSync(f.upstream, alias, process.platform === "win32" ? "junction" : "dir");
    }
    return release;
  };
  await expect(
    runSyncExecute("pull", alias, undefined, { runner: fileSyncRunner, reserveCheckoutMutation }),
  ).resolves.toMatchObject({ outcome: "succeeded" });
  expect(f.readHead()).toBe(f.expected);
});

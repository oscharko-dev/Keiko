import {
  connectWorkbenchReview,
  type WorkbenchReview,
} from "../test-support/workbench-edit-bridge.js";
import { createWorkspaceReconciliationService } from "../task-workspace/reconciliation.js";
import type { CodingRuntimeMintResult } from "./runtimeAuthorityService.js";
import type { Mock } from "vitest";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createNodeGitWorktreeAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { createInMemoryUiStore } from "../store/index.js";
import { runMigrations } from "../store/schema.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "../task-workspace/active-store.js";
import { withLocalCheckout } from "../task-workspace/local-checkout.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "../task-workspace/store.js";
import {
  createOrdinaryWorkspaceRootAccess,
  grantedWorkspaceRootAccess,
  resolveLifecycleManagedWorkspaceRootAccess,
  workspaceRootAccessOrUndefined,
  type WorkspaceRootAccessOutcome,
} from "../task-workspace/workspace-root-access.js";
import type {
  BoundWorkspaceView,
  WorkspaceReconciliationServiceDeps,
} from "../task-workspace/types.js";
import { createWorkspaceLifecycleService } from "../task-workspace/lifecycle.js";
import { createWorkspaceProvisioningService } from "../task-workspace/provisioning.js";
import { createWorkspaceMutexRegistry } from "../task-workspace/mutex.js";
import {
  editorAgentAuthorityRegistry,
  editorAgentWorkspaceRootDigest,
} from "../editor/agentAuthorityRegistry.js";
import {
  _resetEditorAgentStateForTests,
  createRuntimeChangesetApplyPort,
  type RuntimeChangesetApplyInput,
  type RuntimeChangesetApplyPort,
} from "../editor/agentRoutes.js";
import { createCodingRuntimeEditorMutationLeaseCoordinator } from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import { createCodingRuntimeRunStore } from "./codingRuntimeSnapshotStore.js";
import { runtimeWorkspaceBindingFacts } from "./codingRuntimeWorkspaceBinding.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import { createProductionManagedWorktreeToolFacade } from "./productionManagedWorktreeTools.js";
import {
  productionRuntimeAuthorityFacts,
  resolveProductionRuntimeContext,
  type ProductionWorkspaceAuthorityInput,
} from "./productionRuntimeWorkspaceAuthority.js";
import { readProductionWorkspaceHead } from "./productionWorkspaceHeadReader.js";
import { CodingRuntimeAuthorityService } from "./runtimeAuthorityService.js";
import {
  secureWorkspaceTextDigest as digest,
  type SecureWorkspaceTextReadPort,
  type SecureWorkspaceTextReadResult,
} from "./secureWorkspaceTextRead.js";
import { decodeSecureWorkspaceText } from "./secureWorkspaceTextReadProtocol.js";
import type { CodingToolResult } from "./codingToolIpc.js";
import { createMaterializedPatchRegistry } from "./materializedPatchRegistry.js";

const RUN = "run-4931";
const A = "one\ntwo\n";
const B = "bee\n";
type Location = "folder" | "git" | "managed";
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  _resetEditorAgentStateForTests();
  for (const dispose of cleanups.splice(0).reverse()) await dispose();
});

function project(base: string, name: string, kind: Location): string {
  const root = join(base, name);
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src/a.ts"), A);
  writeFileSync(join(root, "src/b.ts"), B);
  if (kind !== "folder") {
    const git = (...args: string[]): void => {
      execFileSync(
        "git",
        [
          "-c",
          "commit.gpgsign=false",
          "-c",
          "user.name=test",
          "-c",
          "user.email=test@example.invalid",
          "-C",
          root,
          ...args,
        ],
        { stdio: "ignore" },
      );
    };
    git("init", "-qb", "main");
    git("add", ".");
    git("commit", "-qm", "fixture");
  }
  return root;
}

interface Services {
  readonly repo: string;
  readonly other: string;
  readonly store: ReturnType<typeof createInMemoryUiStore>;
  readonly deps: WorkspaceReconciliationServiceDeps;
  readonly provisioning: ReturnType<typeof createWorkspaceProvisioningService>;
  readonly lifecycle: ReturnType<typeof withLocalCheckout>;
  readonly foreign: BoundWorkspaceView;
  readonly ledger: ReturnType<typeof createCodingRuntimeRunStore>;
}
function services(kind: Location): Services {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-edit-")));
  const db = new DatabaseSync(":memory:");
  const store = createInMemoryUiStore();
  cleanups.push(() => {
    store.close();
    db.close();
    rmSync(base, { recursive: true, force: true });
  });
  runMigrations(db);
  const repo = project(base, "repo", kind);
  const other = project(base, "other", "folder");
  store.createProject(repo, "project");
  store.createProject(other, "other");
  let next = 0;
  const deps: WorkspaceReconciliationServiceDeps = {
    store: buildWorkspaceInstanceStoreOverDatabase(db),
    activePointerStore: buildActiveWorkspacePointerStoreOverDatabase(db),
    managedRoot: join(base, "managed"),
    evidenceStore: createInMemoryEvidenceStore(),
    createAdapter: (workspace, _correlationId, fs) =>
      createNodeGitWorktreeAdapter({
        workspace,
        processEnv: { PATH: process.env.PATH ?? "", HOME: base, XDG_CONFIG_HOME: base },
        ...(fs ? { fs } : {}),
      }),
    redactString: (value) => value,
    now: Date.now,
    newId: () => "fixture-" + String(++next),
    mutex: createWorkspaceMutexRegistry(),
  };
  mkdirSync(deps.managedRoot);
  const provisioning = createWorkspaceProvisioningService(deps);
  const managed = createWorkspaceLifecycleService({ ...deps, provisioning });
  const lifecycle = withLocalCheckout(managed, deps.activePointerStore, store, deps.store, deps);
  const foreign = lifecycle.selectFolder({ root: other, requestedBy: "test" });
  const ledger = createCodingRuntimeRunStore(db);
  return { repo, other, store, deps, provisioning, lifecycle, foreign, ledger };
}

async function select(s: Services, kind: Location): Promise<BoundWorkspaceView> {
  const args = { root: s.repo, requestedBy: "test" };
  if (kind === "folder") return s.lifecycle.selectFolder(args);
  if (kind === "git") return s.lifecycle.selectLocal({ ...args, branch: "main" });
  const { instance } = await s.provisioning.provision({
    repositoryRequestPath: s.repo,
    taskId: "task-4931",
    baseBranch: "main",
    requestedBy: "test",
  });
  s.store.createProject(instance.managedWorktreePath, "managed");
  await createWorkspaceReconciliationService(s.deps).reconcile();
  return s.lifecycle.setActive({
    workspaceId: instance.workspaceId,
    requestedBy: "test",
    acquireLock: false,
  });
}

interface Admission {
  readonly root: string;
  readonly mode: CodingWorkbenchMode;
  readonly ws: ProductionWorkspaceAuthorityInput;
  readonly context: ReturnType<typeof resolveProductionRuntimeContext>;
  readonly authority: CodingRuntimeAuthorityService;
  readonly minted: Extract<CodingRuntimeMintResult, { ok: true }>;
  readonly now: string;
}
function admission(
  s: Services,
  selected: BoundWorkspaceView,
  mode: CodingWorkbenchMode,
): Admission {
  const root = selected.binding.activeRoot;
  const ws: ProductionWorkspaceAuthorityInput = {
    workspaceLifecycle: s.lifecycle,
    managedTaskWorkspaceRoot: s.deps.managedRoot,
    deploymentCeiling: "autonomous-delivery",
    readWorkspaceHead: readProductionWorkspaceHead,
  };
  const request = { requestId: "req-4931", taskIntent: "Edit files", requestedMode: mode };
  const context = resolveProductionRuntimeContext(ws, {
    ...request,
    runId: RUN,
    workspaceId: selected.instance.workspaceId,
    workspaceRoot: root,
    serverPrincipal: "test",
  });
  const authority = new CodingRuntimeAuthorityService(editorAgentAuthorityRegistry);
  const intent = {
    ...request,
    schemaVersion: "1",
    command: "start",
    modelSource: context.modelProfile.source,
  } as const;
  const now = new Date().toISOString();
  const approval = authority.confirmStart(intent, context.taskId, context.operatorId, now);
  const minted = authority.mintStartForRun(RUN, intent, context, approval, now);
  if (!minted.ok) throw new Error(minted.reason);
  expect(authority.transition(RUN, "ready", now)).toBe(true);
  expect(authority.transition(RUN, "running", now)).toBe(true);
  return { root, mode, ws, context, authority, minted, now };
}

function record(
  s: Services,
  { mode, context, minted, now }: Admission,
  selected: BoundWorkspaceView,
): void {
  s.ledger.forWorkbench(2).create({
    schemaVersion: "1",
    runId: RUN,
    state: "running",
    revision: 0,
    requestedMode: mode,
    runtimeSource: context.runtimeSource,
    modelSource: context.modelProfile.source,
    createdAt: now,
    updatedAt: now,
    taskDigest: digest("task"),
    operatorDigest: digest("operator"),
    authorityDigest: minted.authorityRef.envelopeDigest,
    provenanceDigest: digest("fixture"),
    patchByteCount: 0,
    modelRequestCount: 0,
    ...runtimeWorkspaceBindingFacts(selected),
  });
  expect(s.ledger.workbenchSlotOf(RUN)).toBe(2);
}

function diskReader(root: string): SecureWorkspaceTextReadPort {
  return {
    readText: ({ relativePath }): Promise<SecureWorkspaceTextReadResult> => {
      const file = join(root, relativePath);
      if (!existsSync(file)) return Promise.resolve({ ok: false, reason: "not-found" });
      const result = decodeSecureWorkspaceText(readFileSync(file));
      return Promise.resolve(result.ok ? { ok: true, text: result.text } : result);
    },
  };
}

type Fault =
  "other-run" | "other-root" | "other-root-and-digest" | "other-project" | "missing" | "private-id";
function dispatch(
  input: RuntimeChangesetApplyInput,
  s: Services,
  selected: BoundWorkspaceView,
  fault?: Fault,
): RuntimeChangesetApplyInput {
  const { leaseRequest } = input;
  if (fault === "other-root") return { ...input, workspaceRoot: s.other };
  if (fault === "other-root-and-digest")
    return {
      ...input,
      workspaceRoot: s.other,
      leaseRequest: {
        ...leaseRequest,
        workspaceRootDigest: editorAgentWorkspaceRootDigest(s.other),
      },
    };
  if (fault === "private-id") {
    // Corrupt the already registered request at the transport boundary.
    return {
      ...input,
      leaseRequest: Object.assign(
        { ...leaseRequest },
        { workspaceId: selected.instance.workspaceId },
      ),
    };
  }
  if (fault !== "other-run") return input;
  const authorityRef = { ...leaseRequest.authorityRef, runId: "run-4932" };
  return {
    ...input,
    action: { ...input.action, authorityRef },
    leaseRequest: Object.assign({ ...leaseRequest }, { runId: authorityRef.runId, authorityRef }),
  };
}

interface EditRoutes {
  readonly invocationRegistry: ReturnType<typeof createCodingToolInvocationRegistry>;
  readonly leases: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>;
  readonly workspaceRootAccessResolver: (path: string) => WorkspaceRootAccessOutcome;
  readonly materializedPatches: ReturnType<typeof createMaterializedPatchRegistry>;
  readonly apply: Mock<RuntimeChangesetApplyPort>;
  readonly deps: Parameters<typeof createRuntimeChangesetApplyPort>[0];
}
function route(
  s: Services,
  info: Admission,
  selected: BoundWorkspaceView,
  fault?: Fault,
): EditRoutes {
  const invocationRegistry = createCodingToolInvocationRegistry();
  const leases = createCodingRuntimeEditorMutationLeaseCoordinator({
    invocationRegistry,
    cancelPendingByAuthorityRun: () => 0,
  });
  cleanups.push(leases.dispose, () => {
    invocationRegistry.dispose();
  });
  const workspaceRootAccessResolver = (path: string): WorkspaceRootAccessOutcome => {
    if (path === s.repo || path === s.other)
      return grantedWorkspaceRootAccess(createOrdinaryWorkspaceRootAccess(path));
    const access =
      path === info.root ? resolveLifecycleManagedWorkspaceRootAccess(s.deps, path) : undefined;
    return access ? grantedWorkspaceRootAccess(access) : { decision: "denied" };
  };
  const materializedPatches = createMaterializedPatchRegistry();
  const deps = {
    store: s.store,
    runtimeMutationLease: leases.lease,
    workspaceRootAccessResolver,
    workspaceLifecycle: s.lifecycle,
    codingRuntimeSnapshotStore: s.ledger.forWorkbench(0),
    materializedPatches,
  };
  const commit = createRuntimeChangesetApplyPort(deps);
  const apply = vi.fn<RuntimeChangesetApplyPort>((input) =>
    commit(dispatch(input, s, selected, fault)),
  );
  return {
    invocationRegistry,
    leases,
    workspaceRootAccessResolver,
    materializedPatches,
    apply,
    deps,
  };
}

interface EditRun {
  readonly review: WorkbenchReview | undefined;
  readonly root: string;
  readonly repo: string;
  readonly other: string;
  readonly raw: string;
  readonly edit: (changeset: object) => Promise<CodingToolResult>;
  readonly apply: Mock<RuntimeChangesetApplyPort>;
}
async function setup(kind: Location, mode: CodingWorkbenchMode, fault?: Fault): Promise<EditRun> {
  const s = services(kind);
  const selected = await select(s, kind);
  const info = admission(s, selected, mode);
  const { root, ws, authority, minted, context } = info;
  if (fault !== "missing") record(s, info, fault === "other-project" ? s.foreign : selected);
  const {
    invocationRegistry,
    leases,
    workspaceRootAccessResolver,
    materializedPatches,
    apply,
    deps,
  } = route(s, info, selected, fault);
  const review =
    mode === "governed-assist"
      ? await connectWorkbenchReview(
          root,
          RUN,
          "src/a.ts",
          { ...deps, workspaceLifecycle: s.lifecycle, store: s.store },
          (close) => {
            cleanups.push(close);
          },
        )
      : undefined;
  const facade = createProductionManagedWorktreeToolFacade({
    toolProfile: "direct",
    workspaceKind: context.workspaceKind,
    authority,
    authorityRef: minted.authorityRef,
    taskId: context.taskId,
    workspaceRoot: root,
    resolveWorkspaceRootAccess: () =>
      workspaceRootAccessOrUndefined(workspaceRootAccessResolver(root)),
    authorityExpiresAt: context.expiresAt,
    effectiveMode: minted.effectiveMode,
    deploymentCeiling: ws.deploymentCeiling,
    liveFacts: () => productionRuntimeAuthorityFacts(ws, context),
    secureWorkspaceTextRead: diskReader(root),
    editorAgentClient: review?.client ?? { action: vi.fn() },
    mutationLeaseCoordinator: leases,
    materializedPatches,
    serverRuntimeChangeset: apply,
    invocationRegistry,
    verificationRunner: { runToReport: vi.fn() },
    onRuntimeEvent: vi.fn(),
  });
  let n = 0;
  const edit = (changeset: object): Promise<CodingToolResult> => {
    const id = "edit-" + String(++n);
    return facade.execute({
      capability: minted.toolFacadeCapability,
      body: JSON.stringify({
        action: "edit",
        actionId: id,
        idempotencyKey: id + "-key",
        changeset,
      }),
    });
  };
  return {
    review,
    root,
    repo: s.repo,
    other: s.other,
    raw: selected.instance.workspaceId,
    edit,
    apply,
  };
}

function read(root: string, path: string): string | undefined {
  return existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : undefined;
}
const forms = {
  replace: [
    {
      edits: [{ file: "src/a.ts", oldString: "two", newString: "TWO", replaceAll: false }],
      deletions: [],
      renames: [],
      files: [{ file: "src/a.ts", expectedContentHash: digest(A) }],
      selectedFiles: ["src/a.ts"],
    },
    { "src/a.ts": "one\nTWO\n" },
  ],
  replaceAll: [
    {
      edits: [{ file: "src/b.ts", oldString: "e", newString: "o", replaceAll: true }],
      deletions: [],
      renames: [],
      files: [{ file: "src/b.ts", expectedContentHash: digest(B) }],
      selectedFiles: ["src/b.ts"],
    },
    { "src/b.ts": "boo\n" },
  ],
  wholeFile: [
    {
      edits: [
        { file: "src/a.ts", oldString: A, newString: "new\nbody\nhere\n", replaceAll: false },
      ],
      deletions: [],
      renames: [],
      files: [{ file: "src/a.ts", expectedContentHash: digest(A) }],
      selectedFiles: ["src/a.ts"],
    },
    { "src/a.ts": "new\nbody\nhere\n" },
  ],
  newFile: [
    {
      edits: [{ file: "src/new/n.ts", oldString: "", newString: "fresh\n", replaceAll: false }],
      deletions: [],
      renames: [],
      files: [{ file: "src/new/n.ts", expectedContentHash: digest("") }],
      selectedFiles: ["src/new/n.ts"],
    },
    { "src/new/n.ts": "fresh\n" },
  ],
  delete: [
    {
      edits: [],
      deletions: ["src/b.ts"],
      renames: [],
      files: [{ file: "src/b.ts", expectedContentHash: digest(B) }],
      selectedFiles: ["src/b.ts"],
    },
    { "src/b.ts": undefined },
  ],
  rename: [
    {
      edits: [],
      deletions: [],
      renames: [{ from: "src/a.ts", to: "src/c.ts" }],
      files: [
        { file: "src/a.ts", expectedContentHash: digest(A) },
        { file: "src/c.ts", expectedContentHash: digest("") },
      ],
      selectedFiles: ["src/a.ts", "src/c.ts"],
    },
    { "src/a.ts": undefined, "src/c.ts": A },
  ],
  several: [
    {
      edits: [
        { file: "src/c.ts", oldString: "two", newString: "2", replaceAll: false },
        { file: "src/n.ts", oldString: "", newString: "n\n", replaceAll: false },
      ],
      deletions: ["src/b.ts"],
      renames: [{ from: "src/a.ts", to: "src/c.ts" }],
      files: [
        { file: "src/a.ts", expectedContentHash: digest(A) },
        { file: "src/c.ts", expectedContentHash: digest("") },
        { file: "src/n.ts", expectedContentHash: digest("") },
        { file: "src/b.ts", expectedContentHash: digest(B) },
      ],
      selectedFiles: ["src/a.ts", "src/c.ts", "src/n.ts", "src/b.ts"],
    },
    { "src/a.ts": undefined, "src/b.ts": undefined, "src/c.ts": "one\n2\n", "src/n.ts": "n\n" },
  ],
} as const;

describe("Workbench edit from production lease to disk (#4931)", () => {
  it("uses the owner in another window for a compound plain-folder edit", async () => {
    const f = await setup("folder", "supervised-coding");
    const [change, after] = forms.several;
    const result = await f.edit(change);
    expect(f.apply).toHaveBeenCalledOnce();
    const input = f.apply.mock.calls[0]?.[0];
    expect(input?.leaseRequest.workspaceId).toBeDefined();
    expect(input?.leaseRequest.workspaceId).not.toBe(f.raw);
    expect(result.status).toBe("completed");
    expect(
      Object.fromEntries(Object.keys(after).map((path) => [path, read(f.root, path)])),
    ).toEqual(after);
  });
  it("keeps both changes in one run in a managed worktree and leaves its repository untouched", async () => {
    const f = await setup("managed", "supervised-coding");
    expect(f.root).not.toBe(f.repo);
    for (const name of ["replace", "replaceAll"] as const) {
      const result = await f.edit(forms[name][0]);
      expect(result.status).toBe("completed");
    }
    expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
    expect(read(f.root, "src/b.ts")).toBe("boo\n");
    expect(read(f.repo, "src/a.ts")).toBe(A);
    expect(read(f.repo, "src/b.ts")).toBe(B);
    expect(f.apply).toHaveBeenCalledTimes(2);
  });
  it.each(["wholeFile", "newFile", "delete", "rename", "several"] as const)(
    "applies %s only to the managed worktree",
    async (name) => {
      const f = await setup("managed", "autonomous-delivery");
      const [change, after] = forms[name];
      expect((await f.edit(change)).status).toBe("completed");
      expect(
        Object.fromEntries(Object.keys(after).map((path) => [path, read(f.root, path)])),
      ).toEqual(after);
      expect(read(f.repo, "src/a.ts")).toBe(A);
      expect(read(f.repo, "src/b.ts")).toBe(B);
      expect(read(f.repo, "src/new/n.ts")).toBeUndefined();
    },
  );
  it.each([
    "private-id",
    "other-root",
    "other-root-and-digest",
    "other-run",
    "other-project",
    "missing",
  ] as const)("refuses %s on a real registered project", async (fault) => {
    const f = await setup("git", "supervised-coding", fault);
    expect((await f.edit(forms.replace[0])).status).toBe("failed");
    expect(f.apply).toHaveBeenCalledOnce();
    expect(read(f.root, "src/a.ts")).toBe(A);
    expect(read(f.other, "src/a.ts")).toBe(A);
  });
  it("refuses a path in a sibling project before calling the apply port", async () => {
    const f = await setup("git", "supervised-coding");
    const file = "../other/x.ts";
    const change = forms.newFile[0];
    const result = await f.edit({
      ...change,
      edits: [{ ...change.edits[0], file }],
      files: [{ file, expectedContentHash: digest("") }],
      selectedFiles: [file],
    });
    expect(result.status).toBe("invalid");
    expect(f.apply).not.toHaveBeenCalled();
    expect(read(f.other, "x.ts")).toBeUndefined();
  });
});

describe.each(["git", "folder", "managed"] as const)("Ask for approval in %s", (kind) => {
  it.each([true, false])(
    "keeps disk unchanged until a paired review, accepted %s",
    async (accepted) => {
      const f = await setup(kind, "governed-assist");
      if (!f.review) throw new Error("Missing browser review channel");
      const result = f.edit(forms.several[0]);
      const action = await Promise.race([
        f.review.nextAction(),
        result.then((early): never => {
          throw new Error("Edit settled before the decision: " + JSON.stringify(early));
        }),
      ]);
      expect(action).toMatchObject({ type: "applyChangeset", requiresReview: true });
      const readProject = (): Record<string, string | undefined> =>
        Object.fromEntries(Object.keys(forms.several[1]).map((path) => [path, read(f.root, path)]));
      const initial = {
        "src/a.ts": A,
        "src/b.ts": B,
        "src/c.ts": undefined,
        "src/n.ts": undefined,
      };
      expect(readProject()).toEqual(initial);
      expect((await f.review.decide(action, accepted)).status).toBe(200);
      const answer = await result;
      expect(answer.status).toBe(accepted ? "completed" : "denied");
      expect(readProject()).toEqual(accepted ? forms.several[1] : initial);
      expect(f.apply).not.toHaveBeenCalled();
      if (kind === "managed") expect(read(f.repo, "src/a.ts")).toBe(A);
    },
  );
});

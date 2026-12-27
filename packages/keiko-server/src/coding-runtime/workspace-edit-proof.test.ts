import {
  EditorAgentHttpClient,
  type EditorAgentHttpTransportResponse,
} from "@oscharko-dev/keiko-tools";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { deferred } from "../_support.js";
import {
  codingToolEditPresentation,
  codingToolHumanDecisionPresentation,
  humanDecisionToolResult,
  codingToolReadCleanupPresentation,
} from "./codingToolFacade.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  connectWorkbenchReview,
  type WorkbenchReview,
} from "../test-support/workbench-edit-bridge.js";
import { createWorkspaceReconciliationService } from "../task-workspace/reconciliation.js";
import type { CodingRuntimeMintResult } from "./runtimeAuthorityService.js";
import type { Mock } from "vitest";
import { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createContainedNodeWorkspaceWriter } from "@oscharko-dev/keiko-tools/internal/writer";
import { applyPatch } from "@oscharko-dev/keiko-tools";
import { createPatchCleanupStore } from "../store/patchCleanup.js";
import fs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  CodingWorkbenchMode,
  EditorAgentRootBinding,
  WorkspaceManifest,
} from "@oscharko-dev/keiko-contracts";
import { WorkspaceManifestService } from "../workspace-manifests.js";
import { processServerLogSink } from "../process-log-sink.js";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createNodeGitWorktreeAdapter } from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { ensureManagedTaskWorkspaceIdentity } from "../deps.js";
import { createWorkspaceScriptTrustService } from "../workspace-script-trust.js";
import {
  editorAgentRegistry,
  createEditorAgentRegistry,
  EDITOR_AGENT_REVIEW_TIMEOUT_MS,
} from "../editor/agentSessionRegistry.js";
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
  _setEditorAgentPatchWriterForTests,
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
import type { CodingToolEditOutcome } from "./codingToolFacadePorts.js";
import { CodingRuntimeRunEffortLedger } from "./codingRuntimeRunEffort.js";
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

function gitEnvironment(base: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: base,
    XDG_CONFIG_HOME: base,
    GIT_CONFIG_NOSYSTEM: "1",
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  };
}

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
        { stdio: "ignore", env: gitEnvironment(base) },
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
        processEnv: gitEnvironment(base),
        ...(fs ? { fs } : {}),
      }),
    redactString: (value) => value,
    now: Date.now,
    newId: () => "fixture-" + String(++next),
    mutex: createWorkspaceMutexRegistry(),
  };
  mkdirSync(deps.managedRoot);
  const workspaceScriptTrust = createWorkspaceScriptTrustService({ store });
  const provisioning = createWorkspaceProvisioningService({
    ...deps,
    ensureManagedWorkspaceIdentity: (instance, correlationId, options): void => {
      ensureManagedTaskWorkspaceIdentity({
        uiStore: store,
        workspaceScriptTrust,
        instance,
        correlationId,
        registerRepository: options?.registerRepository,
      });
    },
  });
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
  expect(s.store.findWorkspaceManifestRecordByProject(instance.managedWorktreePath)).toBeDefined();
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
  runId: string,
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
    runId,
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
  const minted = authority.mintStartForRun(runId, intent, context, approval, now);
  if (!minted.ok) throw new Error(minted.reason);
  expect(authority.transition(runId, "ready", now)).toBe(true);
  expect(authority.transition(runId, "running", now)).toBe(true);
  return { root, mode, ws, context, authority, minted, now };
}

function record(
  s: Services,
  { mode, context, minted, now }: Admission,
  selected: BoundWorkspaceView,
): void {
  s.ledger.forWorkbench(2).create({
    schemaVersion: "1",
    runId: minted.authorityRef.runId,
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
  expect(s.ledger.workbenchSlotOf(minted.authorityRef.runId)).toBe(2);
}

function diskReader(root: string): SecureWorkspaceTextReadPort {
  return {
    readText: ({ relativePath }): Promise<SecureWorkspaceTextReadResult> => {
      const file = join(root, relativePath);
      if (!existsSync(file)) return Promise.resolve({ ok: false, reason: "not-found" });
      if (fs.statSync(file).nlink !== 1) return Promise.resolve({ ok: false, reason: "denied" });
      const result = decodeSecureWorkspaceText(readFileSync(file));
      return Promise.resolve(result.ok ? { ok: true, text: result.text } : result);
    },
  };
}

function projectBinding(manifest: WorkspaceManifest, path: string): EditorAgentRootBinding {
  const root = manifest.roots.find((entry) => entry.canonicalRoot === path);
  if (!root) throw new Error("Missing registered project");
  return {
    workspaceId: manifest.workspaceId,
    manifestRef: manifest.manifestRef,
    manifestRevision: manifest.revision,
    manifestDigest: manifest.manifestDigest,
    rootRef: root.rootRef,
    rootIdentityDigest: root.identityDigest,
  };
}

function addSiblingRoot({ store, repo, other }: Services): void {
  const service = new WorkspaceManifestService(store);
  const initial = service.list().find((entry) => entry.roots[0]?.canonicalRoot === repo);
  if (!initial) throw new Error("Missing initial project");
  service.addRoot(
    {
      ...projectBinding(initial, repo),
      kind: "workspace-root-dispatch",
      schemaVersion: initial.schemaVersion,
      operationClass: "mutating",
    },
    other,
  );
}

type Fault =
  | "sibling-root"
  | "other-run"
  | "other-root"
  | "other-root-and-digest"
  | "other-project"
  | "missing"
  | "private-id";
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
  windowsCleanup = false,
): EditRoutes {
  const invocationRegistry = createCodingToolInvocationRegistry();
  const leases = createCodingRuntimeEditorMutationLeaseCoordinator({
    invocationRegistry,
    cancelPendingByAuthorityRun: editorAgentRegistry.cancelPendingByAuthorityRun,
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
  const platform = windowsCleanup
    ? vi.spyOn(process, "platform", "get").mockReturnValue("win32")
    : undefined;
  const commit = createRuntimeChangesetApplyPort(deps);
  platform?.mockRestore();
  const apply = vi.fn<RuntimeChangesetApplyPort>((input) =>
    commit(dispatch(input, s, selected, fault)),
  );
  return {
    invocationRegistry,
    leases,
    workspaceRootAccessResolver,
    materializedPatches,
    apply: assignEditFixtureCleanup(apply, commit, windowsCleanup),
    deps,
  };
}

function assignEditFixtureCleanup(
  apply: EditRoutes["apply"],
  commit: RuntimeChangesetApplyPort,
  windowsCleanup: boolean,
): EditRoutes["apply"] {
  const resume = commit.resumeAlias;
  if (!windowsCleanup || resume === undefined) return Object.assign(apply, commit);
  return Object.assign(apply, {
    resumeAlias: (access: Parameters<typeof resume>[0]): string | undefined => {
      // The fixture uses real link and journal operations. Model Windows selection during
      // recovery as well as during construction of the Workbench's cleanup port.
      const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      try {
        return resume(access);
      } finally {
        platform.mockRestore();
      }
    },
  });
}

interface EditRun {
  readonly effort: CodingRuntimeRunEffortLedger;
  readonly outcomes: readonly CodingToolEditOutcome[];
  readonly discarded: Promise<undefined>;
  readonly refuseReviewAccess: () => void;
  readonly clearSelection: () => void;
  readonly idle: () => Promise<string>;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  readonly review: WorkbenchReview | undefined;
  readonly secondWindow: () => string;
  readonly leases: EditRoutes["leases"];
  readonly authority: CodingRuntimeAuthorityService;
  readonly root: string;
  readonly repo: string;
  readonly other: string;
  readonly raw: string;
  readonly readFile: (relativePath: string, signal?: AbortSignal) => Promise<CodingToolResult>;
  readonly edit: (changeset: object, signal?: AbortSignal) => Promise<CodingToolResult>;
  readonly apply: Mock<RuntimeChangesetApplyPort>;
}
async function setup(
  kind: Location,
  mode: CodingWorkbenchMode,
  fault?: Fault,
  runId = RUN,
  createClient?: Parameters<typeof connectWorkbenchReview>[5],
  restartAfterSharingFailure: boolean | "rollback" = false,
): Promise<EditRun> {
  const s = services(kind);
  if (fault === "sibling-root") addSiblingRoot(s);
  const selected = await select(s, kind);
  const info = admission(s, selected, mode, runId);
  if (restartAfterSharingFailure)
    reopenWithHeldAlias(info.root, s.store, restartAfterSharingFailure === "rollback");
  const { root, ws, authority, minted, context } = info;
  if (fault !== "missing") record(s, info, fault === "other-project" ? s.foreign : selected);
  const {
    invocationRegistry,
    leases,
    workspaceRootAccessResolver,
    materializedPatches,
    apply,
    deps,
  } = route(s, info, selected, fault, Boolean(restartAfterSharingFailure));
  const log = createBufferedServerLogSink();
  const reviewAccess = vi.fn(workspaceRootAccessResolver);
  const browser = createPairedBrowserFixture();
  const review =
    mode === "governed-assist"
      ? await connectWorkbenchReview(
          browser,
          root,
          runId,
          {
            ...deps,
            workspaceLifecycle: s.lifecycle,
            store: s.store,
            workspaceRootAccessResolver: reviewAccess,
          },
          (close) => {
            cleanups.push(close);
          },
          createClient,
        )
      : undefined;
  const discarded = deferred<undefined>();
  const outcomes: CodingToolEditOutcome[] = [];
  const effort = new CodingRuntimeRunEffortLedger();
  effort.begin(runId);
  const facade = createProductionManagedWorktreeToolFacade({
    toolProfile: "direct",
    activityLog: {
      write(event): void {
        log.write(event);
        if (event.op === "tool-catalog.completion-discarded") discarded.resolve(undefined);
      },
    },
    observeEditOutcome(outcome): void {
      outcomes.push(outcome);
      if (outcome.kind === "applied") effort.edit(runId, outcome.changedPaths);
    },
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
  const edit = (changeset: object, signal?: AbortSignal): Promise<CodingToolResult> => {
    const id = "edit-" + String(++n);
    return facade.execute({
      capability: minted.toolFacadeCapability,
      signal,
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
    authority,
    leases,
    secondWindow: browser.mintCookie,
    log,
    discarded: discarded.promise,
    outcomes,
    effort,
    clearSelection: (): void => {
      s.lifecycle.clearActive();
    },
    refuseReviewAccess: (): void => {
      reviewAccess.mockReturnValue({ decision: "denied" });
    },
    idle: (): ReturnType<typeof leases.waitForIdle> =>
      leases.waitForIdle(new AbortController().signal),
    root,
    repo: s.repo,
    other: s.other,
    raw: selected.instance.workspaceId,
    readFile(relativePath, signal): Promise<CodingToolResult> {
      const id = "read-" + String(++n);
      return facade.execute({
        capability: minted.toolFacadeCapability,
        signal,
        body: JSON.stringify({
          action: "read",
          actionId: id,
          idempotencyKey: id + "-key",
          relativePath,
        }),
      });
    },
    edit,
    apply,
  };
}

// A directory alias appears between the governed read and route admission. Both routes receive
// the exact action and lease the production facade prepared against a missing new file.
function editViaAlias(f: EditRun): Promise<CodingToolResult> {
  const link = (): void => {
    symlinkSync(
      join(f.other, "src"),
      join(f.root, "src", "new"),
      process.platform === "win32" ? "junction" : "dir",
    );
  };
  if (f.review) {
    const { client } = f.review;
    const send = client.action.bind(client);
    vi.spyOn(client, "action").mockImplementationOnce((action, signal) => {
      link();
      return send(action, signal);
    });
  } else {
    const apply = f.apply.getMockImplementation();
    if (!apply) throw new Error("Missing server apply port");
    f.apply.mockImplementationOnce((input) => {
      link();
      return apply(input);
    });
  }
  return f.edit(forms.newFile[0]);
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

function expectUnchanged(root: string): void {
  expect(read(root, "src/a.ts")).toBe(A);
  expect(read(root, "src/b.ts")).toBe(B);
  for (const name of ["src/c.ts", "src/n.ts", "src/new/n.ts"])
    expect(read(root, name)).toBeUndefined();
}
// The external keiko-tools module consumes the native named exports. Keep fault injection
// local to this synchronous patch and release the simulated hold only after SQLite reopens.
function reopenWithHeldAlias(root: string, store: Services["store"], rollback: boolean): void {
  const target = join(root, "src", "a.ts");
  const database = join(root, "..", "cleanup.sqlite");
  const db = new DatabaseSync(database);
  runMigrations(db);
  const rename = fs.renameSync;
  const unlink = fs.unlinkSync;
  const block = (): never => {
    throw Object.assign(new Error("sharing violation"), { code: "EBUSY" });
  };
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  const moving = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (rollback && to === join(root, "src", "b.ts")) block();
    if (!rollback && to === target && (from !== to || fs.statSync(target).nlink === 2)) block();
    rename(from, to);
  });
  const removing = vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
    if (typeof path === "string" && path.includes(".keiko-remove.")) block();
    unlink(path);
  });
  syncBuiltinESMExports();
  try {
    expect(() =>
      applyPatch(
        {
          root,
          selectedRoot: root,
          name: undefined,
          version: undefined,
          testFramework: "unknown",
          sourceDirs: [],
          testDirs: [],
          languages: [],
          ignoreLines: [],
        },
        rollback
          ? "--- a/src/a.ts\n+++ /dev/null\n@@ -1,2 +0,0 @@\n-one\n-two\n" +
              "--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-bee\n+BEE\n"
          : "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n",
        {
          applyEnabled: true,
          signal: new AbortController().signal,
          cleanupStore: createPatchCleanupStore(db),
        },
      ),
    ).toThrow(rollback ? "apply failed, rolled back" : "apply failed, no files written");
    expect(fs.statSync(target).nlink).toBe(2);
    expect(read(root, "src/a.ts")).toBe(A);
    expect(read(root, "src/b.ts")).toBe(B);
    db.close();
    const restarted = new DatabaseSync(database);
    cleanups.push(() => {
      restarted.close();
    });
    runMigrations(restarted);
    Object.assign(store, { patchCleanup: createPatchCleanupStore(restarted) });
    const rows = restarted.prepare("SELECT * FROM coding_patch_cleanup").all();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain("a.ts");
    writeFileSync(target, "latest\ntwo\n");
    expect(fs.statSync(target).nlink).toBe(2);
  } finally {
    if (db.isOpen) db.close();
    moving.mockRestore();
    removing.mockRestore();
    platform.mockRestore();
    syncBuiltinESMExports();
  }
}

describe("Workbench edit from production lease to disk (#4931)", () => {
  it.each([
    ["supervised-coding", true],
    ["governed-assist", true],
    ["supervised-coding", "rollback"],
  ] as const)(
    "reopens Windows cleanup receipts before a %s edit after %s and reads the other application's latest bytes",
    async (mode, scenario) => {
      const f = await setup("folder", mode, undefined, RUN, undefined, scenario);
      const path = join(f.root, "src", "a.ts");
      expect(fs.statSync(path).nlink).toBe(2);
      const result = f.edit({
        ...forms.replace[0],
        files: [{ file: "src/a.ts", expectedContentHash: digest("latest\ntwo\n") }],
      });
      if (f.review) {
        const ask = await Promise.race([
          f.review.nextAction(),
          result.then((): never => {
            throw new Error("Missing review after cleanup");
          }),
        ]);
        expect(read(f.root, "src/a.ts")).toBe("latest\ntwo\n");
        expect(fs.statSync(path).nlink).toBe(1);
        expect((await f.review.decide(ask, true)).status).toBe(200);
      }
      expect((await result).status).toBe("completed");
      expect(read(f.root, "src/a.ts")).toBe("latest\nTWO\n");
      expect(fs.statSync(path).nlink).toBe(1);
      expect(
        fs.readdirSync(join(f.root, "src")).some((name) => name.includes(".keiko-remove.")),
      ).toBe(false);
      expectUnchanged(f.other);
    },
  );
  it("finishes only its own prior staging cleanup during an authorized read after restart", async () => {
    const f = await setup("folder", "governed-assist", undefined, RUN, undefined, true);
    const dir = join(f.root, "src");
    const file = join(dir, "a.ts");
    const original = fs.statSync(file, { bigint: true }).ino;
    const unrelated = join(dir, ".keiko-remove.10213243-5465-4768-a89a-0123456789ab.tmp");
    writeFileSync(unrelated, "untouched\n");
    expect(await f.readFile("src/b.ts")).toMatchObject({ status: "completed" });
    expect(fs.statSync(file).nlink).toBe(2);
    expect(await f.readFile("src/a.ts", AbortSignal.abort())).toMatchObject({
      status: "cancelled",
    });
    expect(fs.statSync(file).nlink).toBe(2);
    const pending = fs
      .readdirSync(dir)
      .find((name) => name.startsWith(".keiko-remove.") && join(dir, name) !== unrelated);
    if (pending === undefined) throw new Error("Missing the recorded second name");
    const unlink = fs.unlinkSync;
    const held = vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
      if (path === join(dir, pending))
        throw Object.assign(new Error("held after restart"), { code: "EBUSY" });
      unlink(path);
    });
    syncBuiltinESMExports();
    try {
      const refused = await f.readFile("src/a.ts");
      expect(refused).toMatchObject({
        status: "failed",
        reasonCode: "workspace-read-cleanup-pending",
      });
      expect(codingToolReadCleanupPresentation(refused)).toMatchObject({
        affectedRelativePath: `src/${pending}`,
        failureOrigin: "keiko-refused",
      });
      expect(JSON.stringify(refused)).not.toContain(pending);
      expect(fs.statSync(file).nlink).toBe(2);
      expect(readFileSync(file, "utf8")).toBe("latest\ntwo\n");
    } finally {
      held.mockRestore();
      syncBuiltinESMExports();
    }
    expect(await f.readFile("src/a.ts")).toMatchObject({
      status: "completed",
      read: { text: "latest\ntwo\n" },
    });
    expect(fs.statSync(file, { bigint: true })).toMatchObject({ ino: original, nlink: 1n });
    expect(readFileSync(file, "utf8")).toBe("latest\ntwo\n");
    expect(readFileSync(unrelated, "utf8")).toBe("untouched\n");
    expect(f.apply).not.toHaveBeenCalled();
    expect(f.outcomes).toEqual([]);
  });

  it("reports a staging write failure as not applied and keeps the original bytes", async () => {
    const f = await setup("folder", "supervised-coding");
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const open = fs.openSync;
    const failure = vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (typeof path === "string" && path.includes(".keiko-write."))
        throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
      return open(path, flags, mode);
    });
    syncBuiltinESMExports();
    try {
      expect(await f.edit(forms.replace[0])).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "EDIT_WRITE_NOT_APPLIED" }],
      });
      expectUnchanged(f.root);
      expect(fs.readdirSync(join(f.root, "src")).sort()).toEqual(["a.ts", "b.ts"]);
      expect(f.outcomes).toEqual([{ kind: "refused", reasonCode: "EDIT_WRITE_NOT_APPLIED" }]);
    } finally {
      failure.mockRestore();
      platform.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it.each([
    ["src/shape", "src/shape/child.ts"],
    ["src/shape/child.ts", "src/shape"],
    ["src/shape", "src/SHAPE/child.ts"],
  ] as const)("refuses changing %s into %s as part of one Windows edit", async (from, to) => {
    const f = await setup("folder", "supervised-coding");
    const source = join(f.root, from);
    mkdirSync(dirname(source), { recursive: true });
    writeFileSync(source, "original\n");
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      const result = await f.edit({
        edits: [
          { file: to, oldString: "", newString: "created\n", replaceAll: false },
          ...forms.replace[0].edits,
        ],
        deletions: [from],
        renames: [],
        files: [
          { file: from, expectedContentHash: digest("original\n") },
          { file: to, expectedContentHash: digest("") },
          ...forms.replace[0].files,
        ],
        selectedFiles: [from, to, "src/a.ts"],
      });
      expect(result).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "EDIT_WRITE_NOT_APPLIED" }],
        guidance: expect.stringContaining("Send two edits") as string,
      });
      expect(codingToolEditPresentation(result).failureOrigin).toBe("keiko-refused");
      expect(readFileSync(source, "utf8")).toBe("original\n");
      expect(read(f.root, "src/a.ts")).toBe(A);
      expect(f.apply).not.toHaveBeenCalled();
      expect(f.review).toBeUndefined();
      expect(f.log.events).toContainEqual(
        expect.objectContaining({
          op: "coding-runtime.edit.refused",
          extra: expect.objectContaining({
            reasonCode: "EDIT_WRITE_NOT_APPLIED",
            replacementRefusal: "path-conflict",
          }) as unknown,
        }),
      );
    } finally {
      platform.mockRestore();
    }
  });

  it("keeps a different folder with the same prefix writable on Windows", async () => {
    const f = await setup("folder", "supervised-coding");
    const from = "src/shape";
    const to = "src/shape2/child.ts";
    writeFileSync(join(f.root, from), "original\n");
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      await expect(
        f.edit({
          edits: [{ file: to, oldString: "", newString: "created\n", replaceAll: false }],
          deletions: [from],
          renames: [],
          files: [
            { file: from, expectedContentHash: digest("original\n") },
            { file: to, expectedContentHash: digest("") },
          ],
          selectedFiles: [from, to],
        }),
      ).resolves.toMatchObject({ status: "completed" });
      expect(read(f.root, from)).toBeUndefined();
      expect(read(f.root, to)).toBe("created\n");
    } finally {
      platform.mockRestore();
    }
  });

  // The Workbench gives the person exactly this step when the refusal comes back. A move would keep
  // both names on the same file, so the read would stay refused.
  it("reads the file again once the person saved a copy of the leftover and deleted it", async () => {
    const f = await setup("folder", "governed-assist", undefined, RUN, undefined, true);
    const dir = join(f.root, "src");
    const pending = fs.readdirSync(dir).find((name) => name.startsWith(".keiko-remove."));
    if (pending === undefined) throw new Error("Missing the recorded second name");
    const unlink = fs.unlinkSync;
    const held = vi.spyOn(fs, "unlinkSync").mockImplementation((path) => {
      if (path === join(dir, pending))
        throw Object.assign(new Error("cannot be removed"), { code: "EBUSY" });
      unlink(path);
    });
    syncBuiltinESMExports();
    try {
      expect(await f.readFile("src/a.ts")).toMatchObject({ status: "failed" });
      const copy = join(f.root, "kept-by-the-person.txt");
      fs.copyFileSync(join(dir, pending), copy);
      unlink(join(dir, pending));
      expect(await f.readFile("src/a.ts")).toMatchObject({
        status: "completed",
        read: { text: "latest\ntwo\n" },
      });
      expect(readFileSync(copy, "utf8")).toBe("latest\ntwo\n");
    } finally {
      held.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it("can finish an admitted Git checkout edit after its selection is cleared", async () => {
    const f = await setup("git", "supervised-coding");
    f.clearSelection();
    expect((await f.edit(forms.replace[0])).status).toBe("completed");
    expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
    expectUnchanged(f.other);
    expect(await f.idle()).toBe("idle-succeeded");
  });
  it("binds a headless Ask review to the run's project in a multi-root manifest", async () => {
    const f = await setup("folder", "governed-assist", "sibling-root");
    const { review } = f;
    if (!review) throw new Error("Missing browser review channel");
    const sent = vi.spyOn(review.client, "action");
    const result = f.edit(forms.replace[0]);
    const ask = await Promise.race([
      review.nextAction(),
      result.then((): never => {
        throw new Error("The edit settled without a review");
      }),
    ]);
    const request = sent.mock.calls[0]?.[0];
    if (!request) throw new Error("Missing edit request");
    expect(request.rootBinding).toBeUndefined();
    const snapshot = editorAgentRegistry.snapshotFor(ask.sessionId);
    expect(snapshot?.workspaceRoot).toBe(f.root);
    expect(snapshot?.rootBinding).toBeDefined();
    expect(ask.rootBinding).toEqual(snapshot?.rootBinding);
    expect(ask.requiresReview).toBe(true);
    expectUnchanged(f.root);
    expectUnchanged(f.other);
    // Neither the bridge nor the run's authority can replace an exact live mutation lease.
    const extra = await review.client.action(
      { ...request, actionId: "unleased", idempotencyKey: "unleased" },
      new AbortController().signal,
    );
    expect(extra).toMatchObject({
      ok: true,
      value: { result: { status: "conflict", conflict: { code: "POLICY_DENIED" } } },
    });
    expect(editorAgentRegistry.pendingCount(ask.sessionId)).toBe(1);
    expect((await review.decide(ask, true)).status).toBe(200);
    expect((await result).status).toBe("completed");
    expect(await f.idle()).toBe("idle-succeeded");
    expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
    expectUnchanged(f.other);
    expect(f.apply).not.toHaveBeenCalled();
  });

  it("refuses a named review bridge for another run or a sibling project", async () => {
    const f = await setup("folder", "governed-assist", "sibling-root");
    if (!f.review) throw new Error("Missing browser review channel");
    expect((await f.review.register(f.root, "run-4932")).status).toBe(403);
    expect((await f.review.register(f.other, RUN)).status).toBe(403);
    expectUnchanged(f.root);
    expectUnchanged(f.other);
  });

  it("keeps the original cause when the review folder is lost before approval", async () => {
    const f = await setup("git", "governed-assist");
    const { review } = f;
    if (!review) throw new Error("Missing browser review channel");
    const answer = f.edit(forms.replace[0]);
    const ask = await review.nextAction();
    const moved = f.root + "-moved";
    renameSync(f.root, moved);
    expect((await review.decide(ask, true)).status).toBe(200);
    const result = await answer;
    expectUnchanged(moved);
    expect(existsSync(f.root)).toBe(false);
    expect(result.status).toBe("failed");
    expect(codingToolEditPresentation(result)).toMatchObject({
      refusalReason: "EDIT_WORKSPACE_UNAVAILABLE",
      failureOrigin: "keiko-refused",
    });
    expect(result).toHaveProperty("guidance", expect.stringMatching(/folder/i));
    expect(f.log.events.find((event) => event.op === "coding-runtime.edit.refused")).toMatchObject({
      correlationId: RUN,
      extra: { reasonCode: "EDIT_WORKSPACE_UNAVAILABLE", executionPath: "browser" },
    });
    expect(await f.idle()).toBe("idle-succeeded");
    expectUnchanged(f.other);
  });
  it("keeps the original cause when the review folder is lost before queueing", async () => {
    const f = await setup("git", "governed-assist");
    f.refuseReviewAccess();
    const result = await f.edit(forms.replace[0]);
    expect(result.status).toBe("failed");
    expect(codingToolEditPresentation(result)).toMatchObject({
      refusalReason: "EDIT_WORKSPACE_UNAVAILABLE",
      failureOrigin: "keiko-refused",
    });
    expect(result).toHaveProperty("guidance", expect.stringMatching(/folder/i));
    expect(f.log.events.find((event) => event.op === "coding-runtime.edit.refused")).toMatchObject({
      correlationId: RUN,
      extra: { reasonCode: "EDIT_WORKSPACE_UNAVAILABLE", executionPath: "browser" },
    });
    expect(await f.idle()).toBe("idle-succeeded");
    expectUnchanged(f.root);
    expectUnchanged(f.other);
  });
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
      expectUnchanged(f.repo);
      expectUnchanged(f.other);
    },
  );
  it("refuses a second complete live lease at another run's apply port", async () => {
    const first = await setup("folder", "supervised-coding");
    const second = await setup("folder", "supervised-coding", undefined, "run-4932");
    second.apply.mockImplementationOnce(first.apply);
    const result = await second.edit(forms.replace[0]);
    expect(result.status).toBe("failed");
    expect(codingToolEditPresentation(result)).toMatchObject({
      refusalReason: "EDIT_LEASE_REFUSED",
    });
    expect(first.apply).toHaveBeenCalledOnce();
    for (const run of [first, second]) {
      expectUnchanged(run.root);
      expect(await run.idle()).toBe("idle-succeeded");
      expect((await run.edit(forms.replace[0])).status).toBe("completed");
      expect(read(run.root, "src/a.ts")).toBe("one\nTWO\n");
    }
  });
  it.each([
    ["private-id", "EDIT_LEASE_REFUSED"],
    ["other-root", "EDIT_IDENTITY_MISMATCH"],
    ["other-root-and-digest", "EDIT_LEASE_REFUSED"],
    ["other-run", "EDIT_IDENTITY_MISMATCH"],
    ["other-project", "EDIT_WORKSPACE_UNAVAILABLE"],
    ["missing", "EDIT_WORKSPACE_UNAVAILABLE"],
  ] as const)("refuses %s on a real registered project", async (fault, refusalReason) => {
    const f = await setup("git", "supervised-coding", fault);
    const result = await f.edit(forms.replace[0]);
    expect(result.status).toBe("failed");
    expect(codingToolEditPresentation(result)).toMatchObject({ refusalReason });
    expect(await f.idle()).toBe("idle-succeeded");
    expect(f.apply).toHaveBeenCalledOnce();
    expect(read(f.root, "src/a.ts")).toBe(A);
    expect(read(f.other, "src/a.ts")).toBe(A);
  });
  it.each([
    ["supervised-coding", "server"],
    ["governed-assist", "browser"],
  ] as const)("identifies a sibling root through the %s route", async (mode, executionPath) => {
    const f = await setup("folder", mode, "sibling-root");
    const log = vi.spyOn(processServerLogSink(), "write");
    cleanups.push(() => {
      log.mockRestore();
    });
    const result = await editViaAlias(f);
    expect(result.status).toBe("failed");
    expect(codingToolEditPresentation(result)).toMatchObject({
      refusalReason: "DECOMPOSE_PER_ROOT",
      failureOrigin: "invalid-arguments",
    });
    expect(result).toHaveProperty("guidance", expect.stringMatching(/separate edit/i));
    const event = f.log.events.find((entry) => entry.op === "coding-runtime.edit.refused");
    expect(event).toMatchObject({
      correlationId: RUN,
      errorKind: "validation-failed",
      extra: { reasonCode: "DECOMPOSE_PER_ROOT", executionPath },
    });
    expect(JSON.stringify(event)).not.toContain("src/new/n.ts");
    if (executionPath === "server") {
      expect(log).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "editor.runtime-changeset.denied",
          correlationId: RUN,
          errorKind: "conflict",
          extra: { reason: "decompose-per-root", completeness: "complete", loss: "none" },
        }),
      );
    }
    expectUnchanged(f.root);
    expectUnchanged(f.other);
  });
  it("rejects a raw patch before the mapped edit reaches the apply port", async () => {
    const f = await setup("folder", "supervised-coding");
    const result = await f.edit({
      patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n one\n-two\n+TWO\n",
      files: [{ file: "src/a.ts", expectedContentHash: digest(A) }],
    });
    expect(result.status).toBe("invalid");
    expect(f.apply).not.toHaveBeenCalled();
    expectUnchanged(f.root);
    expectUnchanged(f.other);
  });
  it("keeps an alias outside this manifest separate from a sibling root", async () => {
    const f = await setup("folder", "supervised-coding");
    const result = await editViaAlias(f);
    expect(codingToolEditPresentation(result)).toMatchObject({
      refusalReason: "EDIT_OUTSIDE_WORKSPACE",
      failureOrigin: "keiko-refused",
    });
    expectUnchanged(f.root);
    expectUnchanged(f.other);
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

// Hold only the reply. The actual editor route retains the one claim and settles it normally.
function holdEditReply(f: EditRun): { readonly ready: Promise<undefined>; release: () => void } {
  const ready = deferred<undefined>();
  const gate = deferred<undefined>();
  if (f.review) {
    const { client } = f.review;
    const send = client.action.bind(client);
    vi.spyOn(client, "action").mockImplementationOnce(async (request, signal) => {
      const queued = await send(request, signal);
      ready.resolve(undefined);
      await gate.promise;
      return queued;
    });
  } else {
    const apply = f.apply.getMockImplementation();
    if (!apply) throw new Error("Missing server apply port");
    f.apply.mockImplementationOnce(async (input) => {
      const result = await apply(input);
      ready.resolve(undefined);
      await gate.promise;
      return result;
    });
  }
  return {
    ready: ready.promise,
    release: (): void => {
      gate.resolve(undefined);
    },
  };
}

describe.each(["governed-assist", "supervised-coding"] as const)("a committed %s edit", (mode) => {
  it("invalidates the prior check once even if cancellation wins the reply", async () => {
    const f = await setup("folder", mode);
    const controller = new AbortController();
    const prior = f.effort.verificationRevision(RUN);
    f.effort.verification(RUN, true, "project", prior);
    expect(f.effort.needsVerification(RUN)).toBe(false);
    expect(f.effort.summaryIsCurrent(RUN, prior)).toBe(true);
    const held = holdEditReply(f);
    const answer = f.edit(forms.replace[0], controller.signal);
    try {
      await held.ready;
      if (f.review) {
        expect(f.outcomes).toEqual([]);
        const pending = await f.review.nextAction();
        expectUnchanged(f.root);
        expect((await f.review.decide(pending, true)).status).toBe(200);
      }
      expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
      controller.abort();
      expect(await answer).toEqual({ status: "cancelled", evidence: [] });
      expect(f.outcomes).toEqual([{ kind: "applied", changedPaths: ["src/a.ts"] }]);
      expect(f.effort.needsVerification(RUN)).toBe(true);
      expect(f.effort.summaryIsCurrent(RUN, prior)).toBe(false);
    } finally {
      held.release();
    }
    await f.discarded;
    expect(f.outcomes).toEqual([{ kind: "applied", changedPaths: ["src/a.ts"] }]);
    expect(f.effort.verificationRevision(RUN)).toBe(1);
    expect(await f.idle()).toBe("idle-succeeded");
    expectUnchanged(f.other);
  });

  it("accounts a successful reply once", async () => {
    const f = await setup("folder", mode);
    const answer = f.edit(forms.replace[0]);
    if (f.review) {
      const pending = await f.review.nextAction();
      expect((await f.review.decide(pending, true)).status).toBe(200);
    }
    expect((await answer).status).toBe("completed");
    expect(f.outcomes).toEqual([{ kind: "applied", changedPaths: ["src/a.ts"] }]);
    expect(f.effort.verificationRevision(RUN)).toBe(1);
  });
});

// Pause the HTTP request or its reply at the transport boundary. A request already
// sent can still reach the BFF after the real client's signal or deadline has fired.
function pauseEditTransport(phase: "request" | "reply"): {
  readonly createClient: NonNullable<Parameters<typeof connectWorkbenchReview>[5]>;
  readonly ready: Promise<() => void>;
  readonly resume: () => void;
  readonly delivered: Promise<number>;
} {
  const ready = deferred<() => void>();
  const resume = deferred<undefined>();
  const delivered = deferred<number>();
  const createClient = (
    options: ConstructorParameters<typeof EditorAgentHttpClient>[0],
  ): EditorAgentHttpClient => {
    let deadline: () => void;
    return new EditorAgentHttpClient({
      ...options,
      scheduler: { set: (expire) => (deadline = expire), clear: vi.fn() },
      transport: {
        async request(input): Promise<EditorAgentHttpTransportResponse> {
          if (!input.url.endsWith("/api/editor/agent/actions"))
            return options.transport.request(input);
          if (phase === "request") {
            ready.resolve(deadline);
            await resume.promise;
          }
          const response = await options.transport.request({
            ...input,
            signal: new AbortController().signal,
          });
          delivered.resolve(response.status);
          if (phase === "reply") {
            ready.resolve(deadline);
            await resume.promise;
          }
          return response;
        },
      },
    });
  };
  return {
    createClient,
    ready: ready.promise,
    resume: (): void => {
      resume.resolve(undefined);
    },
    delivered: delivered.promise,
  };
}

describe("Workbench review settlement over HTTP", () => {
  it("denies runtime authority without a lease even on a regular editor session", async () => {
    const f = await setup("folder", "governed-assist");
    if (!f.review) throw new Error("Missing browser review channel");
    const sent = vi.spyOn(f.review.client, "action");
    const edit = f.edit(forms.replace[0]);
    const ask = await f.review.nextAction();
    const request = sent.mock.calls[0]?.[0];
    const snapshot = editorAgentRegistry.snapshotFor(ask.sessionId);
    if (!request || !snapshot) throw new Error("Missing review request");
    const sessionId = "regular-editor";
    const local = { ...snapshot, sessionId, windowId: "editor" };
    expect(editorAgentRegistry.registerSnapshot(local)).toBe(true);
    const disconnect = editorAgentRegistry.connect(sessionId, vi.fn());
    try {
      const result = await f.review.client.action(
        { ...request, sessionId, actionId: "other", idempotencyKey: "other" },
        new AbortController().signal,
      );
      expect(result).toMatchObject({
        ok: true,
        value: { result: { status: "conflict", conflict: { code: "POLICY_DENIED" } } },
      });
      expect(editorAgentRegistry.pendingCount(sessionId)).toBe(0);
      expect((await f.review.decide(ask, false)).status).toBe(200);
      expect((await edit).status).toBe("denied");
      expectUnchanged(f.root);
    } finally {
      disconnect();
    }
  });
  it.each(["cancel", "timeout"] as const)(
    "never publishes a review delivered after %s",
    async (cause) => {
      const paused = pauseEditTransport("request");
      const f = await setup("folder", "governed-assist", undefined, RUN, paused.createClient);
      if (!f.review) throw new Error("Missing browser review channel");
      const queued = vi.spyOn(editorAgentRegistry, "queueAction");
      const controller = new AbortController();
      try {
        const edit = f.edit(forms.replace[0], controller.signal);
        const expire = await paused.ready;
        if (cause === "cancel") controller.abort();
        else expire();
        const result = await edit;
        expect(result.status).toBe(cause === "cancel" ? "cancelled" : "failed");
        if (cause === "timeout")
          expect(codingToolEditPresentation(result).refusalReason).toBe("TIMED_OUT");
        expect(await f.idle()).toBe("idle-succeeded");
        paused.resume();
        const status = await paused.delivered;
        if (status === 202) await f.review.decide(await f.review.nextAction(), true);
        expectUnchanged(f.root);
        expect(queued).not.toHaveBeenCalled();
        expect(status).toBe(403);
        expect(f.effort.verificationRevision(RUN)).toBe(0);
      } finally {
        paused.resume();
        queued.mockRestore();
      }
    },
  );

  it.each(["cancel", "timeout"] as const)(
    "withdraws a visible card on %s in both windows",
    async (cause) => {
      const paused = pauseEditTransport("reply");
      const f = await setup("folder", "governed-assist", undefined, RUN, paused.createClient);
      if (!f.review) throw new Error("Missing browser review channel");
      const controller = new AbortController();
      const sent = vi.spyOn(f.review.client, "action");
      const events = vi.fn();
      const disconnect = editorAgentRegistry.connect(undefined, events);
      const cookie = f.secondWindow();
      try {
        const edit = f.edit(forms.replace[0], controller.signal);
        const expire = await paused.ready;
        const ask = await f.review.nextAction();
        expect(editorAgentRegistry.pendingCount(ask.sessionId)).toBe(1);
        if (cause === "cancel") controller.abort();
        else expire();
        expect((await edit).status).toBe(cause === "cancel" ? "cancelled" : "failed");
        expect(await f.idle()).toBe("idle-succeeded");
        expect(editorAgentRegistry.pendingCount(ask.sessionId)).toBe(0);
        expect(events.mock.calls.at(-1)?.[0]).toMatchObject({
          type: "result",
          result: { actionId: ask.actionId, sessionId: ask.sessionId, status: "failed" },
        });
        expect((await f.review.decide(ask, true, cookie)).status).toBe(409);
        expect((await f.review.decide(ask, true)).status).toBe(409);
        paused.resume();
        const original = sent.mock.calls[0]?.[0];
        if (!original) throw new Error("Missing editor action");
        const replay = await f.review.client.action(original, new AbortController().signal);
        expect(replay).toMatchObject({ ok: true, value: { result: { status: "failed" } } });
        expectUnchanged(f.root);
        expect(f.effort.verificationRevision(RUN)).toBe(0);
      } finally {
        paused.resume();
        disconnect();
      }
    },
  );

  it.each(["release", "stop"] as const)(
    "keeps one browser approval across a sharing conflict until %s",
    async (finish) => {
      const f = await setup("folder", "governed-assist");
      if (!f.review) throw new Error("Missing browser review channel");
      const controller = new AbortController();
      const edit = f.edit(forms.replace[0], controller.signal);
      const ask = await f.review.nextAction();
      const writer = createContainedNodeWorkspaceWriter(f.root);
      const blocked = deferred<undefined>();
      const claim = vi.spyOn(f.leases.lease, "claim");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      cleanups.push(() => {
        vi.useRealTimers();
        claim.mockRestore();
      });
      _setEditorAgentPatchWriterForTests({
        ...writer,
        writeFileUtf8(path): never {
          const host = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
          queueMicrotask(() => {
            host.mockRestore();
            blocked.resolve(undefined);
          });
          throw Object.assign(new Error("locked"), {
            code: "EBUSY",
            syscall: "rename",
            path,
            dest: path,
          });
        },
      });
      const decision = f.review.decide(ask, true);
      await blocked.promise;
      _setEditorAgentPatchWriterForTests(undefined);
      if (finish === "stop") controller.abort();
      else await vi.advanceTimersByTimeAsync(2_000);
      expect((await decision).status).toBe(200);
      expect((await edit).status).toBe(finish === "stop" ? "cancelled" : "completed");
      expect(await f.idle()).toBe("idle-succeeded");
      await vi.advanceTimersByTimeAsync(2_000);
      expect(claim).toHaveBeenCalledOnce();
      expect(f.effort.verificationRevision(RUN)).toBe(finish === "stop" ? 0 : 1);
      expect(read(f.root, "src/a.ts")).toBe(finish === "stop" ? A : "one\nTWO\n");
    },
  );

  it.each(["stop", "end", "restart"] as const)("declines an old decision after %s", async (end) => {
    const f = await setup("folder", "governed-assist");
    if (!f.review) throw new Error("Missing browser review channel");
    const edit = f.edit(forms.replace[0]);
    const ask = await f.review.nextAction();
    if (end === "stop") {
      f.leases.revokeRun(RUN);
      f.authority.revokeBeforeTerminate(RUN);
    } else {
      f.leases.dispose();
      if (end === "restart") _resetEditorAgentStateForTests();
    }
    expect((await edit).status).not.toBe("completed");
    expect(editorAgentRegistry.pendingCount(ask.sessionId)).toBe(0);
    expect((await f.review.decide(ask, true)).status).not.toBe(200);
    expect(f.effort.verificationRevision(RUN)).toBe(0);
    expectUnchanged(f.root);
  });

  it.each(["cancel", "approve"] as const)(
    "records exactly one effect when %s wins at review dispatch",
    async (winner) => {
      const f = await setup("folder", "governed-assist");
      if (!f.review) throw new Error("Missing browser review channel");
      const controller = new AbortController();
      const edit = f.edit(forms.replace[0], controller.signal);
      const ask = await f.review.nextAction();
      const take = editorAgentRegistry.takePendingAction.bind(editorAgentRegistry);
      const spy = vi
        .spyOn(editorAgentRegistry, "takePendingAction")
        .mockImplementationOnce((...args) => {
          if (winner === "cancel") controller.abort();
          else
            queueMicrotask(() => {
              controller.abort();
            });
          return take(...args);
        });
      try {
        const decision = await f.review.decide(ask, true);
        await edit;
        expect(spy).toHaveBeenCalledOnce();
        expect(decision.status).toBe(winner === "approve" ? 200 : 409);
        expect((await f.review.decide(ask, true)).status).toBe(409);
        expect(await f.idle()).toBe("idle-succeeded");
        const applied = f.outcomes.filter((outcome) => outcome.kind === "applied");
        expect(applied).toHaveLength(winner === "approve" ? 1 : 0);
        expect(f.effort.verificationRevision(RUN)).toBe(applied.length);
        expect(read(f.root, "src/a.ts")).toBe(winner === "approve" ? "one\nTWO\n" : A);
      } finally {
        spy.mockRestore();
      }
    },
  );

  it.each(["pending", "approved", "rejected"] as const)(
    "recovers a lost POST response while %s",
    async (state) => {
      const f = await setup("folder", "governed-assist");
      const { review } = f;
      if (!review) throw new Error("Missing browser review channel");
      const send = review.client.action.bind(review.client);
      const release = deferred<undefined>();
      vi.spyOn(review.client, "action").mockImplementationOnce(async (request, signal) => {
        const submitted = await send(request, signal);
        expect(submitted).toMatchObject({ ok: true, value: { result: { status: "queued" } } });
        await release.promise;
        return {
          ok: false,
          error: { kind: "transport", code: "TRANSPORT_FAILURE", message: "Disconnected" },
        };
      });
      const first = f.edit(forms.replace[0]);
      const ask = await review.nextAction();
      expectUnchanged(f.root);
      if (state !== "pending")
        expect((await review.decide(ask, state === "approved")).status).toBe(200);
      release.resolve(undefined);
      const result = await first;
      expect(result.status).toBe(
        { approved: "completed", rejected: "denied", pending: "failed" }[state],
      );
      expect(editorAgentRegistry.pendingCount(ask.sessionId)).toBe(0);
      if (state === "pending")
        expect(codingToolEditPresentation(result).refusalReason).toBe("TRANSPORT_FAILURE");
      if (state === "rejected")
        expect(codingToolHumanDecisionPresentation(result).refusalCause).toBe("approval-declined");
      if (state === "approved") expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
      else expectUnchanged(f.root);
      expect(await f.idle()).toBe("idle-succeeded");
      if (state !== "pending") return;
      const second = f.edit(forms.replace[0]);
      const pending = await review.nextAction();
      expect(pending.actionId).not.toBe(ask.actionId);
      expect((await review.decide(ask, true)).status).not.toBe(200);
      expectUnchanged(f.root);
      expect(editorAgentRegistry.pendingCount(ask.sessionId)).toBe(1);
      expect((await review.decide(pending, true)).status).toBe(200);
      expect((await second).status).toBe("completed");
      expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
    },
  );
  it("settles the exact lease when the unanswered review expires", async () => {
    const f = await setup("folder", "governed-assist");
    if (!f.review) throw new Error("Missing browser review channel");
    const sent = vi.spyOn(f.review.client, "action");
    const ready = deferred<undefined>();
    const timer = vi.fn<(handler: () => void, ms: number) => unknown>(() => {
      ready.resolve(undefined);
      return 1;
    });
    const timed = createEditorAgentRegistry({ setTimer: timer });
    const event = vi.fn();
    const disconnect = timed.connect(undefined, event);
    const queue = vi
      .spyOn(editorAgentRegistry, "queueAction")
      .mockImplementationOnce(timed.queueAction.bind(timed));
    cleanups.push(() => {
      queue.mockRestore();
      disconnect();
      timed.reset();
    });
    const edit = f.edit(forms.replace[0]);
    await ready.promise;
    expect(timer.mock.calls[0]?.[1]).toBe(EDITOR_AGENT_REVIEW_TIMEOUT_MS);
    timer.mock.calls[0]?.[0]();
    const original = queue.mock.calls[0]?.[0];
    expect(original).toBeDefined();
    expect(event.mock.calls.at(-1)?.[0]).toMatchObject({
      type: "result",
      result: {
        actionId: original?.actionId,
        sessionId: original?.sessionId,
        status: "failed",
        failure: { code: "TIMED_OUT" },
      },
    });
    const result = await edit;
    // Nobody decided the review: the model and the row read that, never a silent editor.
    expect(result).toEqual(humanDecisionToolResult("expired"));
    expect(codingToolHumanDecisionPresentation(result).refusalCause).toBe("approval-expired");
    expect(codingToolEditPresentation(result)).toEqual({});
    expect(f.log.events.find((event) => event.op === "coding-runtime.edit.refused")).toMatchObject({
      correlationId: RUN,
      errorKind: "timeout",
      extra: { reasonCode: "TIMED_OUT", executionPath: "browser" },
    });
    expect(await f.idle()).toBe("idle-succeeded");
    expectUnchanged(f.root);
    const [submission] = sent.mock.calls;
    if (!submission) throw new Error("Missing review request");
    const [submitted] = submission;
    const replay = await f.review.client.action(submitted, new AbortController().signal);
    expect(replay).toMatchObject({
      ok: true,
      value: { result: { status: "failed", failure: { code: "TIMED_OUT" } } },
    });
    const again = f.edit(forms.replace[0]);
    const ask = await f.review.nextAction();
    expect(ask.actionId).not.toBe(original?.actionId);
    expect((await f.review.decide(ask, true)).status).toBe(200);
    expect((await again).status).toBe("completed");
    expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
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
      expect(action.changeset?.files.map(({ file }) => file).sort()).toEqual(
        Object.keys(forms.several[1]).sort(),
      );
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
      expect(await f.idle()).toBe("idle-succeeded");
      if (!accepted) {
        expect(codingToolHumanDecisionPresentation(answer).refusalCause).toBe("approval-declined");
        const second = f.edit(forms.replace[0]);
        const pending = await Promise.race([
          f.review.nextAction(),
          second.then((): never => {
            throw new Error("Second edit failed before review");
          }),
        ]);
        expect(pending.actionId).not.toBe(action.actionId);
        expect((await f.review.decide(pending, true)).status).toBe(200);
        expect((await second).status).toBe("completed");
        expect(read(f.root, "src/a.ts")).toBe("one\nTWO\n");
        expect(await f.idle()).toBe("idle-succeeded");
      }
      if (kind === "managed") expectUnchanged(f.repo);
      expectUnchanged(f.other);
    },
  );
});

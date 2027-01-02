// Route tests for the governed local branch + staging execution routes (Issue #475, Epic #470).
//
// Two harnesses:
//   * Real `createUiServer` dispatch — central CSRF / 415 / body-cap, envelope validation, the
//     unknown-project authorization, and real worktree preconditions. The default route uses the real
//     git adapter, so real-dispatch tests stop at validation/worktree checks BEFORE execution.
//   * Direct handler calls with injected execution SEAMS (fake adapter / snapshot / clock / packs) —
//     exercise the governed outcomes (success, preflight-block, policy-block, approval-required) and
//     prove evidence is recorded and the mutation never bypasses the kernel.

import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import type { Server, IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  CodingWorkbenchAuthorityEnvelope,
  GitDeliveryExecutionResult,
  GitDeliveryRepoPolicyPack,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_POLICY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import { GIT_DELIVERY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import { CodingRuntimeHistory } from "../coding-runtime/codingRuntimeHistory.js";
import type { GitLocalMutationAdapter, GitWorktreeSnapshot } from "@oscharko-dev/keiko-tools";
import { UI_HOST } from "../server.js";
import { buildCspHeader } from "../csp.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "../index.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import {
  buildUiStoreOverDatabase,
  createInMemoryUiStore,
  runMigrations,
  type UiStore,
} from "../store/index.js";
import type { RouteContext, RouteResult } from "../routes.js";
import type { ServerLogEvent, ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  createGitDeliveryLocalMutationRouteGroup,
  createHandleLocalMutation,
  type GitDeliveryLocalErrorBody,
} from "./localMutationRoutes.js";
import { createInMemoryGitDeliveryApprovalStore } from "./approvalStore.js";
import type { GitDeliveryExecutionSeams } from "./execution.js";
import { parseStatus } from "../gitRoutes.js";
import { permittedGitDeliveryAuthority } from "./runBoundAuthority.test-support.js";
import {
  deriveManagedWorktreePath,
  deriveRepositoryId,
  deriveTaskBranchName,
  deriveWorkspaceId,
} from "../task-workspace/naming.js";
import { assertManagedRootOwned } from "../task-workspace/managed-root.js";
import { buildActiveWorkspacePointerStoreOverDatabase } from "../task-workspace/active-store.js";
import { withLocalCheckout } from "../task-workspace/local-checkout.js";
import { handleSelectLocalCheckout } from "../task-workspace/routes.js";
import { buildWorkspaceInstanceStoreOverDatabase } from "../task-workspace/store.js";
import type { WorkspaceLifecycleService } from "../task-workspace/types.js";
import { inspectManagedGitdirIdentity } from "../task-workspace/gitdir-identity.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import {
  holdWorkbenchCheckout,
  sameCheckout,
  workbenchCheckoutHeld,
} from "../workbench-checkout.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createServerLogger, setServerLogger } from "../observability/index.js";

// The routes here are human routes: requests come from one paired browser (ADR-0141 D2).
const pairedBrowser = createPairedBrowserFixture();

const POST_HEADERS = { "Content-Type": "application/json", "X-Keiko-CSRF": "1" } as const;

const SNAPSHOT: GitWorktreeSnapshot = {
  headDetached: false,
  currentBranchName: "main",
  stagedFileCount: 2,
  unstagedFileCount: 0,
  untrackedFileCount: 0,
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  existingLocalBranchNames: ["main", "feature/x"],
  remoteAliases: ["origin"],
};

const ALLOW_LOCAL_PACK: GitDeliveryRepoPolicyPack = {
  schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
  repoId: "repo",
  rules: [],
  defaultRule: {
    decision: "constrained",
    constraints: [{ kind: "risk-class-ceiling", maxRiskClass: "local-mutation" }],
  },
};

const BLOCK_ALL_PACK: GitDeliveryRepoPolicyPack = {
  schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
  repoId: "repo",
  rules: [],
  defaultRule: { decision: "blocked" },
};

function execResult(
  outcome: GitDeliveryExecutionResult["outcome"] = "succeeded",
  errorCode?: GitDeliveryExecutionResult["errorCode"],
): GitDeliveryExecutionResult {
  return {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    outcome,
    durationMs: 3,
    ...(errorCode !== undefined ? { errorCode } : {}),
  };
}

interface RecordingAdapter {
  readonly adapter: GitLocalMutationAdapter;
  readonly calls: () => readonly string[];
}

function recordingAdapter(result: GitDeliveryExecutionResult = execResult()): RecordingAdapter {
  const calls: string[] = [];
  const run = (name: string) => (): Promise<GitDeliveryExecutionResult> => {
    calls.push(name);
    return Promise.resolve(result);
  };
  return {
    adapter: {
      createBranch: run("createBranch"),
      switchBranch: run("switchBranch"),
      stage: run("stage"),
      unstage: run("unstage"),
      commit: run("commit"),
      abort: run("abort"),
      recover: run("recover"),
    },
    calls: () => calls,
  };
}

interface CapturingStore {
  readonly evidenceStore: EvidenceStore;
  readonly records: () => readonly unknown[];
}

function capturingEvidenceStore(throwOnPut = false): CapturingStore {
  const docs = new Map<string, string>();
  const evidenceStore: EvidenceStore = {
    put: (runId, json) => {
      if (throwOnPut) throw new Error("disk full");
      docs.set(runId, json);
      return runId;
    },
    list: () => [...docs.keys()],
    get: (runId) => docs.get(runId),
    delete: (runId) => docs.delete(runId),
  };
  return {
    evidenceStore,
    records: (): readonly unknown[] => {
      const out: unknown[] = [];
      for (const json of docs.values()) {
        const doc = JSON.parse(json) as { records?: unknown[] };
        if (Array.isArray(doc.records)) out.push(...doc.records);
      }
      return out;
    },
  };
}

interface CapturingActivityLog {
  readonly activityLog: ServerLogSink;
  readonly events: () => readonly ServerLogEvent[];
}

function capturingActivityLog(): CapturingActivityLog {
  const events: ServerLogEvent[] = [];
  return {
    activityLog: {
      write: (event: ServerLogEvent): void => {
        events.push(event);
      },
    },
    events: () => events,
  };
}

let server: Server;
let port: number;
let staticRoot: string;
let store: UiStore;
let projectId: string;

const LOCAL_BRANCH_AUTHORITY: CodingWorkbenchAuthorityEnvelope["branch"] = {
  headRef: "feature/x",
  baseRef: "main",
  allowDetachedHead: false,
  allowedPrefixes: ["feature/"],
};

function deps(
  overrides: Partial<UiHandlerDeps> = {},
  branch: CodingWorkbenchAuthorityEnvelope["branch"] = LOCAL_BRANCH_AUTHORITY,
): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    gitDeliveryAuthority: permittedGitDeliveryAuthority(
      () => projectId,
      () => projectId,
      "autonomous-delivery",
      branch,
    ),
    ...overrides,
  };
}

// #3347 managed-worktree identity: resolveRegisteredOrManagedWorkspaceRoot now composes
// resolveManagedWorkspaceRootAccess, which re-proves a REAL Git linked-worktree pointer
// (gitdir-identity.ts) instead of trusting path shape alone -- a plain mkdir with a placeholder
// gitdirIdentity no longer admits. Builds a genuine `git worktree add` linkage rooted at
// `sourceRepo` at `worktreePath` and returns its real gitdir identity for the fixture instance.
function buildManagedGitWorktree(
  sourceRepo: string,
  worktreePath: string,
  taskBranch: string,
): string {
  execFileSync("git", ["init", "-q"], { cwd: sourceRepo });
  execFileSync("git", ["config", "user.email", "test@example.invalid"], { cwd: sourceRepo });
  execFileSync("git", ["config", "user.name", "Keiko Test"], { cwd: sourceRepo });
  execFileSync("git", ["commit", "-q", "--allow-empty", "-m", "fixture"], { cwd: sourceRepo });
  mkdirSync(dirname(worktreePath), { recursive: true });
  execFileSync("git", ["worktree", "add", "-q", "-b", taskBranch, worktreePath, "HEAD"], {
    cwd: sourceRepo,
  });
  const inspection = inspectManagedGitdirIdentity(worktreePath, sourceRepo);
  if (inspection === undefined) {
    throw new Error("fixture git worktree did not produce a resolvable gitdir identity");
  }
  return inspection.identity;
}

function managedWorkspaceDeps(taskId = "task-443"): {
  readonly instance: WorkspaceInstance;
  readonly override: Partial<UiHandlerDeps>;
  readonly cleanup: () => void;
} {
  const managedRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-local-managed-")));
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-local-repo-")));
  // Ownership must be established BEFORE anything creates a directory under the managed root: a
  // recursive mkdir of the worktree parent would materialize the root itself under the ambient
  // umask, and the marker initialization would then see "already exists" and never apply.
  assertManagedRootOwned(managedRoot);
  const repositoryId = deriveRepositoryId(repoRoot);
  const workspaceId = deriveWorkspaceId({ repositoryId, taskId });
  const managedWorktreePath = deriveManagedWorktreePath({ managedRoot, repositoryId, workspaceId });
  const taskBranch = deriveTaskBranchName({ taskId });
  const gitdirIdentity = buildManagedGitWorktree(repoRoot, managedWorktreePath, taskBranch);
  const instance: WorkspaceInstance = {
    schemaVersion: "1",
    workspaceId,
    taskId,
    repositoryId,
    repositoryRoot: repoRoot,
    baseBranch: "main",
    taskBranch,
    managedWorktreePath,
    gitdirIdentity,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: "2026-06-26T00:00:00.000Z",
    updatedAt: "2026-06-26T00:00:00.000Z",
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: workspaceId,
  };
  return {
    instance,
    override: {
      managedTaskWorkspaceRoot: managedRoot,
      workspaceProvisioning: {
        getInstance: (id: string) => (id === workspaceId ? instance : undefined),
        provision: () => Promise.reject(new Error("not used")),
        activate: () => Promise.reject(new Error("not used")),
      },
    },
    cleanup: (): void => {
      rmSync(repoRoot, { recursive: true, force: true });
      rmSync(managedRoot, { recursive: true, force: true });
    },
  };
}

function url(path: string): string {
  return `http://${UI_HOST}:${String(port)}${path}`;
}

function ctxFor(path: string, body: unknown): RouteContext {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw, "utf8")]) as IncomingMessage;
  req.method = "POST";
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  return {
    correlationId: undefined,
    req,
    res: {} as ServerResponse,
    params: {},
    url: new URL(`http://127.0.0.1${path}`),
  };
}

function seams(overrides: Partial<GitDeliveryExecutionSeams> = {}): GitDeliveryExecutionSeams {
  return {
    snapshotReader: () => Promise.resolve(SNAPSHOT),
    stagedPathsReader: () => Promise.resolve([]),
    now: () => 1_700_000_000_000,
    newActionId: () => "action-test-1",
    policyPacks: { repoPack: ALLOW_LOCAL_PACK },
    ...overrides,
  };
}

async function closeServer(): Promise<void> {
  await new Promise<void>((res) => {
    server.close(() => {
      res();
    });
  });
}

async function startBound(overrides: Partial<UiHandlerDeps> = {}): Promise<void> {
  const started = await startUiTestServer({
    staticRoot,
    csp: buildCspHeader([]),
    handlerDeps: { ...deps(overrides), codingAppSessionChannel: pairedBrowser.channel },
  });
  server = started.server;
  port = started.port;
}

function post(
  path: string,
  body: unknown,
  headers: Record<string, string> = POST_HEADERS,
): Promise<Response> {
  return pairedBrowser.fetch(url(path), {
    method: "POST",
    headers,
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

beforeEach(() => {
  staticRoot = mkdtempSync(join(tmpdir(), "keiko-gd-local-static-"));
  store = createInMemoryUiStore();
  const projectDir = mkdtempSync(join(tmpdir(), "keiko-gd-proj-"));
  projectId = store.createProject(projectDir).path;
});

afterEach(() => {
  store.close();
  rmSync(staticRoot, { recursive: true, force: true });
});

const SWITCH = "/api/git-delivery/local-branch/switch";
const STAGE = "/api/git-delivery/staging/stage";

describe("local mutation routes — central enforcement + validation (real dispatch)", () => {
  beforeEach(async () => {
    await startBound();
  });
  afterEach(async () => {
    await closeServer();
  });

  it("does not require a deployment enable flag before checking the worktree", async () => {
    await closeServer();
    await startBound({ env: {} });
    const res = await post(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" });
    expect(res.status).toBe(409);
    const body = (await res.json()) as GitDeliveryLocalErrorBody;
    expect(body.error.code).toBe("GIT_DELIVERY_LOCAL_WORKTREE_UNAVAILABLE");
  });

  it("403s when the central CSRF header is missing", async () => {
    const res = await post(
      SWITCH,
      { schemaVersion: "1", projectId, branchName: "feature/x" },
      { "Content-Type": "application/json" },
    );
    expect(res.status).toBe(403);
  });

  it("404s an unknown project before any execution", async () => {
    const res = await post(SWITCH, {
      schemaVersion: "1",
      projectId: "/no/such/project",
      branchName: "x",
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as GitDeliveryLocalErrorBody).error.code).toBe(
      "GIT_DELIVERY_LOCAL_UNKNOWN_PROJECT",
    );
  });

  it("400s an unknown top-level key", async () => {
    const res = await post(SWITCH, { schemaVersion: "1", projectId, branchName: "x", evil: 1 });
    expect(res.status).toBe(400);
    expect(((await res.json()) as GitDeliveryLocalErrorBody).error.code).toBe(
      "GIT_DELIVERY_LOCAL_BAD_REQUEST",
    );
  });

  it("400s a forbidden credential-shaped field", async () => {
    const res = await post(SWITCH, {
      schemaVersion: "1",
      projectId,
      branchName: "Authorization: Bearer abc",
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as GitDeliveryLocalErrorBody).error.code).toBe(
      "GIT_DELIVERY_LOCAL_FORBIDDEN_PAYLOAD",
    );
  });

  it.each([
    { hunkId: null },
    { hunkId: "@@ -1 +1 @@" },
    { hunkId: "a".repeat(64) + ":1", pathspecs: ["a.txt", "b.txt"] },
    { hunkId: "a".repeat(64) + ":1", includeUntracked: true },
  ])("rejects malformed or mixed hunk selections %#", async (overrides) => {
    const response = await post(STAGE, {
      schemaVersion: "1",
      projectId,
      pathspecs: ["a.txt"],
      includeUntracked: false,
      ...overrides,
    });
    expect(response.status).toBe(400);
  });

  it("400s a pathspec that escapes the worktree", async () => {
    const res = await post(STAGE, {
      schemaVersion: "1",
      projectId,
      pathspecs: ["../../etc/passwd"],
      includeUntracked: false,
    });
    expect(res.status).toBe(400);
  });

  it("413s an oversized body before parsing", async () => {
    const big = JSON.stringify({
      schemaVersion: "1",
      projectId,
      branchName: "x".repeat(70 * 1024),
    });
    const res = await post(SWITCH, big);
    expect(res.status).toBe(413);
    expect(((await res.json()) as GitDeliveryLocalErrorBody).error.code).toBe(
      "GIT_DELIVERY_LOCAL_PAYLOAD_TOO_LARGE",
    );
  });
});

describe("local mutation routes — governed execution (direct handler + seams)", () => {
  it("switches a branch through the kernel and records evidence", async () => {
    const cap = capturingEvidenceStore();
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: SWITCH,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "branchName"]),
        parse: () => ({ ok: true, command: { kind: "branch-switch", branchName: "feature/x" } }),
      },
      { execution: seams({ adapterFactory: () => adapter.adapter }) },
    );
    const res = await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
      deps({ evidenceStore: cap.evidenceStore }),
    );
    expect(res.status).toBe(200);
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["switchBranch"]);
    expect(cap.records()).toHaveLength(1);
  });

  it("accepts a persisted managed task workspace root as projectId", async () => {
    const managed = managedWorkspaceDeps();
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: SWITCH,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "branchName"]),
        parse: () => ({ ok: true, command: { kind: "branch-switch", branchName: "feature/x" } }),
      },
      { execution: seams({ adapterFactory: () => adapter.adapter }) },
    );
    try {
      const res = await handler(
        ctxFor(SWITCH, {
          schemaVersion: "1",
          projectId: managed.instance.managedWorktreePath,
          branchName: "feature/x",
        }),
        deps({
          ...managed.override,
          gitDeliveryAuthority: permittedGitDeliveryAuthority(
            () => managed.instance.managedWorktreePath,
            () => managed.instance.managedWorktreePath,
            "autonomous-delivery",
            LOCAL_BRANCH_AUTHORITY,
          ),
        }),
      );
      expect(res.status).toBe(200);
      expect((res.body as { status: string }).status).toBe("succeeded");
      expect(adapter.calls()).toEqual(["switchBranch"]);
    } finally {
      managed.cleanup();
    }
  });

  it("blocks at preflight (switch target missing) and never calls the adapter", async () => {
    const cap = capturingEvidenceStore();
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: SWITCH,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "branchName"]),
        parse: () => ({
          ok: true,
          command: { kind: "branch-switch", branchName: "feature/missing" },
        }),
      },
      {
        execution: seams({
          adapterFactory: () => adapter.adapter,
          snapshotReader: () =>
            Promise.resolve({ ...SNAPSHOT, existingLocalBranchNames: ["main"] }),
        }),
      },
    );
    const res = await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/missing" }),
      deps(
        { evidenceStore: cap.evidenceStore },
        { ...LOCAL_BRANCH_AUTHORITY, headRef: "feature/missing" },
      ),
    );
    expect((res.body as { status: string; preflightFindingCodes?: string[] }).status).toBe(
      "blocked",
    );
    expect((res.body as { preflightFindingCodes?: string[] }).preflightFindingCodes).toContain(
      "switch-target-missing",
    );
    expect(adapter.calls()).toEqual([]);
    expect(cap.records()).toHaveLength(1); // a blocked outcome is still audited
  });

  it("blocks at policy when the trusted pack denies, without executing", async () => {
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: SWITCH,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "branchName"]),
        parse: () => ({ ok: true, command: { kind: "branch-switch", branchName: "feature/x" } }),
      },
      {
        execution: seams({
          adapterFactory: () => adapter.adapter,
          policyPacks: { repoPack: BLOCK_ALL_PACK },
        }),
      },
    );
    const res = await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("blocked");
    expect((res.body as { policyOutcome: string }).policyOutcome).toBe("blocked");
    expect(adapter.calls()).toEqual([]);
  });

  it("never throws when evidence persistence fails (best-effort audit)", async () => {
    const cap = capturingEvidenceStore(true);
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: SWITCH,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "branchName"]),
        parse: () => ({ ok: true, command: { kind: "branch-switch", branchName: "feature/x" } }),
      },
      { execution: seams({ adapterFactory: () => adapter.adapter }) },
    );
    const res = await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
      deps({ evidenceStore: cap.evidenceStore }),
    );
    expect(res.status).toBe(200);
    expect((res.body as { status: string }).status).toBe("succeeded");
  });

  // Final-audit F1/#3390 (ADR-0138 D2): before this fix, the coarse admission gate hard-denied
  // EVERY local mutation with "approval-required" in governed-assist mode and no production path
  // ever redeemed it — a governed-assist stage/unstage/branch-create/branch-switch was permanently
  // unreachable regardless of any approval the human granted, contradicting AGENTS.md's
  // governed-assist contract ("asks before workspace edits", not permanent deny). FAILING BEFORE
  // THE FIX: the handler below returned 403 GIT_DELIVERY_AUTHORITY_DENIED at
  // `gitDeliveryAuthorityDenial`, before ever reaching the pack's own approval-gated decision.
  it("stages a change once approved in governed-assist mode, and fails-before the fix without that wiring", async () => {
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const command = { kind: "stage" as const, pathspecs: ["a.txt"], includeUntracked: false };
    const approvalGatedPack: GitDeliveryRepoPolicyPack = {
      schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
      repoId: "repo",
      rules: [{ actionKind: "stage", decision: "approval-gated", requiredApprovers: [] }],
      defaultRule: { decision: "blocked" },
    };
    const issued = approvalStore.issue({
      binding: { projectId, operation: "local-mutation", command },
      approvedByUserId: "local-operator",
      nowMs: 1_700_000_000_000,
    });
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: STAGE,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "pathspecs"]),
        parse: () => ({ ok: true, command }),
      },
      {
        execution: seams({
          adapterFactory: () => adapter.adapter,
          policyPacks: { repoPack: approvalGatedPack },
          approvalStore,
        }),
      },
    );
    const governedAssistDeps = deps({
      gitDeliveryAuthority: permittedGitDeliveryAuthority(
        () => projectId,
        () => projectId,
        "governed-assist",
      ),
    });
    const res = await handler(
      ctxFor(STAGE, { schemaVersion: "1", projectId, approval: issued.approval }),
      governedAssistDeps,
    );
    expect(res.status).toBe(200);
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["stage"]);
  });

  it("preserves the same one-use branch switch approval while a Workbench owns the checkout", async () => {
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const command = { kind: "branch-switch" as const, branchName: "feature/x" };
    const binding = { projectId, operation: "local-mutation" as const, command };
    const issued = approvalStore.issue({
      binding,
      approvedByUserId: "local-operator",
      nowMs: 1_700_000_000_000,
    });
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: SWITCH,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "branchName"]),
        parse: () => ({ ok: true, command }),
      },
      { execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }) },
    );
    const workspaceRoot = realpathSync(projectId);
    const modeDeps = deps({
      gitDeliveryAuthority: permittedGitDeliveryAuthority(
        () => projectId,
        () => projectId,
        "governed-assist",
        LOCAL_BRANCH_AUTHORITY,
      ),
      reserveCodingCheckoutMutation: (root): (() => void) | undefined =>
        holdWorkbenchCheckout(realpathSync(root)),
    });
    const execute = (): Promise<RouteResult> =>
      handler(
        ctxFor(SWITCH, { schemaVersion: "1", projectId, approval: issued.approval }),
        modeDeps,
      );
    const release = holdWorkbenchCheckout(workspaceRoot);
    if (release === undefined) throw new Error("Expected the peer to own the checkout");
    try {
      const refused = await execute();
      expect(
        approvalStore.matches({ binding, approval: issued.approval, nowMs: 1_700_000_000_000 }),
      ).toBe(true);
      expect(refused).toMatchObject({
        status: 200,
        body: { status: "blocked", blockReason: "checkout-busy" },
      });
      expect(adapter.calls()).toEqual([]);
    } finally {
      release();
    }

    expect(await execute()).toMatchObject({ status: 200, body: { status: "succeeded" } });
    expect(await execute()).toMatchObject({ status: 403 });
    expect(adapter.calls()).toEqual(["switchBranch"]);
  });

  // Unlike a delivery effect (commit/push/…), a local mutation has no downstream soft
  // "approval-required" response of its own to fall back to — the coarse admission gate IS the
  // approval-required enforcement point here, so refusing without a matching claim surfaces as its
  // ordinary 403 GIT_DELIVERY_AUTHORITY_DENIED, never a silent allow and never "mode-denied".
  it("refuses with approval-required (never mode-denied, never a silent allow) in governed-assist mode when no claim is offered", async () => {
    const approvalGatedPack: GitDeliveryRepoPolicyPack = {
      schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
      repoId: "repo",
      rules: [{ actionKind: "stage", decision: "approval-gated", requiredApprovers: [] }],
      defaultRule: { decision: "blocked" },
    };
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(
      {
        pattern: STAGE,
        allowedKeys: new Set(["schemaVersion", "projectId", "approval", "pathspecs"]),
        parse: () => ({
          ok: true,
          command: { kind: "stage", pathspecs: ["a.txt"], includeUntracked: false },
        }),
      },
      {
        execution: seams({
          adapterFactory: () => adapter.adapter,
          policyPacks: { repoPack: approvalGatedPack },
        }),
      },
    );
    const governedAssistDeps = deps({
      gitDeliveryAuthority: permittedGitDeliveryAuthority(
        () => projectId,
        () => projectId,
        "governed-assist",
      ),
    });
    const res = await handler(ctxFor(STAGE, { schemaVersion: "1", projectId }), governedAssistDeps);
    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } });
    expect(adapter.calls()).toEqual([]);
  });
});

describe("local mutation routes — real specs through the route group (direct handler + seams)", () => {
  function handlerFor(
    pattern: string,
    s: GitDeliveryExecutionSeams,
  ): (ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult> {
    const group = createGitDeliveryLocalMutationRouteGroup({ execution: s });
    const def = group.find((d) => d.pattern === pattern);
    if (def === undefined) throw new Error(`no route for ${pattern}`);
    return def.handler as (ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>;
  }

  const CREATE = "/api/git-delivery/local-branch/create";
  const UNSTAGE = "/api/git-delivery/staging/unstage";

  // Product decision, 2026-09-15: clicking inside the Git widget is a local operator action on the
  // selected repository. It must not inherit the currently active coding run's internal worktree
  // authority, otherwise the Git window shows and mutates a task branch while the header names the
  // repository branch. This marker is accepted only on the UI local-mutation routes; the agent
  // facade has a separate pin rejecting it.
  it("admits a user-initiated repository branch switch outside the active task-worktree authority", async () => {
    const adapter = recordingAdapter();
    const log = capturingActivityLog();
    const res = await handlerFor(
      SWITCH,
      seams({ adapterFactory: () => adapter.adapter, activityLog: log.activityLog }),
    )(
      ctxFor(SWITCH, {
        schemaVersion: "1",
        projectId,
        branchName: "feature/x",
        userInitiated: true,
      }),
      deps({
        gitDeliveryAuthority: permittedGitDeliveryAuthority(
          () => "/worktrees/active-task",
          () => "/worktrees/active-task",
          "autonomous-delivery",
          LOCAL_BRANCH_AUTHORITY,
        ),
      }),
    );

    expect(res.status).toBe(200);
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["switchBranch"]);
    const admission = log.events().find((event) => event.op === "git.delivery.authority.admitted");
    expect(admission?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      operation: "branch-switch",
      phase: "admission",
      source: "local-user",
    });
  });

  it("keeps managed task worktrees bound to their accepted run even for user-initiated local mutations", async () => {
    const managed = managedWorkspaceDeps();
    const adapter = recordingAdapter();
    try {
      const res = await handlerFor(SWITCH, seams({ adapterFactory: () => adapter.adapter }))(
        ctxFor(SWITCH, {
          schemaVersion: "1",
          projectId: managed.instance.managedWorktreePath,
          branchName: "feature/x",
          userInitiated: true,
        }),
        deps({
          ...managed.override,
          gitDeliveryAuthority: permittedGitDeliveryAuthority(
            () => projectId,
            () => projectId,
            "autonomous-delivery",
            LOCAL_BRANCH_AUTHORITY,
          ),
        }),
      );

      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } });
      expect(adapter.calls()).toEqual([]);
    } finally {
      managed.cleanup();
    }
  });

  it("creates a branch via the real branch-create spec", async () => {
    const adapter = recordingAdapter();
    const res = await handlerFor(CREATE, seams({ adapterFactory: () => adapter.adapter }))(
      ctxFor(CREATE, {
        schemaVersion: "1",
        projectId,
        branchName: "feature/new",
        baseBranchName: "main",
        startPointRefHash: "HEAD",
      }),
      deps({}, { ...LOCAL_BRANCH_AUTHORITY, headRef: "feature/new" }),
    );
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["createBranch"]);
  });

  it("creates a branch at a detached HEAD's commit when the person starts it from the Git window", async () => {
    const adapter = recordingAdapter();
    const res = await handlerFor(CREATE, seams({ adapterFactory: () => adapter.adapter }))(
      ctxFor(CREATE, {
        schemaVersion: "1",
        projectId,
        branchName: "keep-work",
        baseBranchName: "HEAD",
        startPointRefHash: "0123456789abcdef0123456789abcdef01234567",
        startPointKind: "revision",
        userInitiated: true,
      }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["createBranch"]);
  });

  // What closes a run's envelope is the base branch it named, not the kind of the start: a request
  // whose base the envelope does not name is refused with or without `startPointKind`, and the same
  // revision start against the envelope's own base is accepted.
  it("refuses a run's branch from a base its envelope does not name, whatever the kind of the start", async () => {
    const request = {
      schemaVersion: "1",
      projectId,
      branchName: "feature/new",
      startPointRefHash: "0123456789abcdef0123456789abcdef01234567",
    } as const;
    const authority = { ...LOCAL_BRANCH_AUTHORITY, headRef: "feature/new" };
    for (const kind of [{}, { startPointKind: "revision" }] as const) {
      const adapter = recordingAdapter();
      const res = await handlerFor(CREATE, seams({ adapterFactory: () => adapter.adapter }))(
        ctxFor(CREATE, { ...request, baseBranchName: "HEAD", ...kind }),
        deps({}, authority),
      );
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } });
      expect(adapter.calls()).toEqual([]);
    }
    const matching = recordingAdapter();
    const started = await handlerFor(CREATE, seams({ adapterFactory: () => matching.adapter }))(
      ctxFor(CREATE, { ...request, baseBranchName: "main", startPointKind: "revision" }),
      deps({}, authority),
    );
    expect((started.body as { status: string }).status).toBe("succeeded");
    expect(matching.calls()).toEqual(["createBranch"]);
  });

  it("refuses a start kind other than a revision before Git runs", async () => {
    const adapter = recordingAdapter();
    const res = await handlerFor(CREATE, seams({ adapterFactory: () => adapter.adapter }))(
      ctxFor(CREATE, {
        schemaVersion: "1",
        projectId,
        branchName: "feature/new",
        baseBranchName: "HEAD",
        startPointRefHash: "0123456789abcdef0123456789abcdef01234567",
        startPointKind: "branch",
      }),
      deps({}, { ...LOCAL_BRANCH_AUTHORITY, headRef: "feature/new" }),
    );
    expect(res.status).toBe(400);
    expect(adapter.calls()).toEqual([]);
  });

  it.each(["HEAD~1", "main", "HEAD", "0123456", "0123456789abcdef0123456789abcdef0123456g"])(
    "refuses a revision start that is not an object id (%s) before Git runs",
    async (startPointRefHash) => {
      const adapter = recordingAdapter();
      const res = await handlerFor(CREATE, seams({ adapterFactory: () => adapter.adapter }))(
        ctxFor(CREATE, {
          schemaVersion: "1",
          projectId,
          branchName: "keep-work",
          baseBranchName: "HEAD",
          startPointRefHash,
          startPointKind: "revision",
          userInitiated: true,
        }),
        deps(),
      );
      expect(res.status).toBe(400);
      expect(adapter.calls()).toEqual([]);
    },
  );

  it("denies branch creation outside the accepted run head and allowed prefix", async () => {
    const adapter = recordingAdapter();
    const res = await handlerFor(CREATE, seams({ adapterFactory: () => adapter.adapter }))(
      ctxFor(CREATE, {
        schemaVersion: "1",
        projectId,
        branchName: "release/v9",
        baseBranchName: "main",
        startPointRefHash: "HEAD",
      }),
      deps(),
    );

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_AUTHORITY_DENIED" } });
    expect(adapter.calls()).toEqual([]);
  });

  it("carries a stage selector through the real stage spec", async () => {
    const seam = recordingAdapter();
    const stage = vi.spyOn(seam.adapter, "stage");
    const hunkId = "a".repeat(64) + ":1";
    const response = await handlerFor(STAGE, seams({ adapterFactory: () => seam.adapter }))(
      ctxFor(STAGE, {
        schemaVersion: "1",
        projectId,
        pathspecs: ["src/a.ts"],
        includeUntracked: false,
        hunkId,
      }),
      deps(),
    );
    expect(response.body).toMatchObject({ status: "succeeded" });
    expect(stage).toHaveBeenCalledWith({ pathspecs: ["src/a.ts"], hunkId });
  });

  it("stages and unstages via the real staging specs", async () => {
    const a1 = recordingAdapter();
    const staged = await handlerFor(STAGE, seams({ adapterFactory: () => a1.adapter }))(
      ctxFor(STAGE, {
        schemaVersion: "1",
        projectId,
        pathspecs: ["src/a.ts"],
        includeUntracked: false,
      }),
      deps(),
    );
    expect((staged.body as { status: string }).status).toBe("succeeded");
    expect(a1.calls()).toEqual(["stage"]);

    const a2 = recordingAdapter();
    const unstaged = await handlerFor(UNSTAGE, seams({ adapterFactory: () => a2.adapter }))(
      ctxFor(UNSTAGE, { schemaVersion: "1", projectId, pathspecs: ["src/a.ts"] }),
      deps(),
    );
    expect((unstaged.body as { status: string }).status).toBe("succeeded");
    expect(a2.calls()).toEqual(["unstage"]);
  });

  // Codex review of #4681: the Git Client's ordinary Stage reported a held index lock as
  // `precondition-failed`, so the UI skipped its "another Git operation is running" message.
  it("answers a conflict through the Git Client's Stage while another Git operation holds the index", async () => {
    const git = (args: readonly string[]): void => {
      execFileSync("git", ["-c", "commit.gpgsign=false", ...args], { cwd: projectId });
    };
    git(["init", "-q", "-b", "main"]);
    git([
      "-c",
      "user.email=t@example.invalid",
      "-c",
      "user.name=T",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "base",
    ]);
    writeFileSync(join(projectId, "a.txt"), "new\n", "utf8");
    const lock = join(projectId, ".git", "index.lock");
    writeFileSync(lock, "other");
    const stage = (): Promise<RouteResult> =>
      handlerFor(STAGE, seams({ processEnv: { PATH: process.env.PATH ?? "" } }))(
        ctxFor(STAGE, {
          schemaVersion: "1",
          projectId,
          pathspecs: ["a.txt"],
          includeUntracked: true,
        }),
        deps(),
      );

    const refused = await stage();
    // `recovery-required` + `conflict` is the pair the Git Client words as "another Git operation".
    expect(refused.body).toMatchObject({
      status: "recovery-required",
      executionErrorCode: "conflict",
    });
    expect(readFileSync(lock, "utf8")).toBe("other");

    rmSync(lock);
    expect((await stage()).body).toMatchObject({ status: "succeeded" });
  });

  it("400s when a required field is missing or malformed", async () => {
    const missing = await handlerFor(CREATE, seams())(
      ctxFor(CREATE, { schemaVersion: "1", projectId, branchName: "x" }),
      deps(),
    );
    expect(missing.status).toBe(400);
    const badApproval = await handlerFor(SWITCH, seams())(
      ctxFor(SWITCH, {
        schemaVersion: "1",
        projectId,
        branchName: "feature/x",
        approval: { required: "no" },
      }),
      deps(),
    );
    expect(badApproval.status).toBe(400);

    const adapter = recordingAdapter();
    const forgedApproval = await handlerFor(
      SWITCH,
      seams({ adapterFactory: () => adapter.adapter }),
    )(
      ctxFor(SWITCH, {
        schemaVersion: "1",
        projectId,
        branchName: "feature/x",
        approval: {
          required: true,
          approvalTokenHash: "a".repeat(64),
          approvedByUserId: "u-1",
          approvedAtMs: 1_700_000_000_000,
        },
      }),
      deps(),
    );
    expect(forgedApproval.status).toBe(400);
    expect(adapter.calls()).toEqual([]);
  });

  it("returns 409 worktree-unavailable when the live snapshot cannot be read", async () => {
    const res = await handlerFor(
      SWITCH,
      seams({ snapshotReader: () => Promise.reject(new Error("not a git repo")) }),
    )(ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }), deps());
    expect(res.status).toBe(409);
  });

  it("400s an unparseable JSON body", async () => {
    const res = await handlerFor(SWITCH, seams())(ctxFor(SWITCH, "{ not json"), deps());
    expect(res.status).toBe(400);
  });
});

// #4681 (parallel Workbenches): the Git Client switched the branch of a Local checkout a running
// Workbench worked in, and left that run on another branch than it recorded.
describe("a branch switch of a checkout a Workbench uses", () => {
  it("keeps a finished Workbench task and its transcript on the Git window's new branch", async () => {
    const root = realpathSync(staticRoot);
    const git = (...args: string[]): string =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Keiko Test");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
    git("commit", "-q", "--allow-empty", "-m", "fixture");
    writeFileSync(join(root, "unfinished.txt"), "Kept in the checkout\n");
    using db = new DatabaseSync(":memory:");
    runMigrations(db);
    const uiStore = buildUiStoreOverDatabase(db);
    uiStore.createProject(root);
    const instances = buildWorkspaceInstanceStoreOverDatabase(db);
    const pointer = buildActiveWorkspacePointerStoreOverDatabase(db);
    const managed = { getActive: (): undefined => undefined } as WorkspaceLifecycleService;
    const { evidenceStore } = capturingEvidenceStore();
    const log = createBufferedServerLogSink();
    const local = withLocalCheckout(managed, pointer, uiStore, instances, {
      evidenceStore,
      activityLog: log,
      redactString: (value) => value,
      now: Date.now,
    });
    const { instance } = local.selectLocal({ root, branch: "main", requestedBy: "test" });
    const history = uiStore.codingHistory;
    if (history === undefined) throw new Error("Missing Coding History");
    const active = (): typeof instance => {
      const current = local.getActive();
      if (current === undefined) throw new Error("Missing proved checkout");
      return current.instance;
    };
    const expectBranch = (id: string, branch: string): void => {
      expect(history.get(id)?.branch).toBe(branch);
    };
    const principal = "fixture-local-operator";
    const operatorDigest = sha256Hex(principal);
    const task = history.begin({
      projectPath: root,
      title: "Keep the original task",
      modelId: "test-model",
      workspaceId: instance.workspaceId,
      taskId: instance.taskId,
      branch: "main",
      operatorDigest,
      runId: "test-run",
      intent: "Keep the checkout changes",
    });
    const otherOperator = history.create({
      projectPath: root,
      title: "Another operator's task",
      modelId: "test-model",
      workspaceId: instance.workspaceId,
      taskId: instance.taskId,
      branch: "main",
      operatorDigest: "b".repeat(64),
    });
    const scheduled = history.create({
      projectPath: root,
      title: "Task with an active schedule",
      modelId: "test-model",
      workspaceId: instance.workspaceId,
      taskId: instance.taskId,
      branch: "main",
      operatorDigest,
    });
    const routes = createGitDeliveryLocalMutationRouteGroup();
    const create = routes.find(({ pattern }) => pattern.endsWith("/local-branch/create"));
    const enter = routes.find(({ pattern }) => pattern === SWITCH);
    if (create === undefined || enter === undefined) throw new Error("Missing Git window routes");
    const input = {
      schemaVersion: "1",
      projectId: root,
      branchName: "feature/x",
      userInitiated: true,
    };
    let activeSchedule = true;
    const runtimeHistory = new CodingRuntimeHistory(
      uiStore,
      () => principal,
      log,
      (id) => id === scheduled.id && activeSchedule,
    );
    const services = deps({
      store: uiStore,
      workspaceLifecycle: local,
      codingHistory: runtimeHistory,
      codingAppSessionChannel: pairedBrowser.channel,
      evidenceStore,
      activityLog: log,
    });
    const created = await create.handler(
      ctxFor(create.pattern, {
        ...input,
        baseBranchName: "main",
        startPointRefHash: git("rev-parse", "HEAD"),
      }),
      services,
    );
    expect(created).toMatchObject({ body: { status: "succeeded" } });
    expect(active().taskBranch).toBe("main");
    const correlationId = "git-window-local-branch-follow";
    const request = ctxFor(SWITCH, input);
    request.req.headers.cookie = pairedBrowser.cookie;
    const switched = await enter.handler({ ...request, correlationId }, services);
    expect(switched).toMatchObject({ body: { status: "succeeded" } });
    expect(git("branch", "--show-current")).toBe("feature/x");
    expect(active()).toMatchObject({
      workspaceId: instance.workspaceId,
      taskBranch: "feature/x",
    });
    expectBranch(task.id, "feature/x");
    expectBranch(otherOperator.id, "main");
    expectBranch(scheduled.id, "main");
    const branchFollow = log.events.find((event) => event.extra?.reboundTaskCount === 1);
    expect(branchFollow).toMatchObject({
      op: "task-workspace.lifecycle",
      correlationId,
      extra: { operation: "verify-head", outcome: "reconciled", reboundTaskCount: 1 },
    });
    expectActivityLogProof(
      "task-workspace.lifecycle.line",
      formatActivityLogProofLine(branchFollow ?? {}),
    );
    const detail = history.detail(task.id, operatorDigest);
    expect(detail?.messages.map((message) => message.content)).toEqual([
      "Keep the checkout changes",
    ]);

    const confirm = (fields: object, paired = true): Promise<RouteResult> => {
      const context = ctxFor("/api/task-workspaces/local", {
        root,
        requestedBy: "studio-operator",
        branch: "feature/x",
        placeChosen: true,
        continueTaskId: scheduled.id,
        previousTaskBranch: "main",
        ...fields,
      });
      if (paired) context.req.headers.cookie = pairedBrowser.cookie;
      return handleSelectLocalCheckout(context, services);
    };
    expect(await confirm({}, false)).toMatchObject({ status: 401 });
    expect(await confirm({ continueTaskId: otherOperator.id })).toMatchObject({ status: 409 });
    expect(await confirm({ branch: "main" })).toMatchObject({ status: 409 });
    expect(
      await confirm({
        branch: "main",
        continueTaskId: undefined,
        previousTaskBranch: undefined,
        preserveCheckout: true,
      }),
    ).toMatchObject({ status: 409, body: { error: { code: "PLACE_CHOICE_REQUIRED" } } });
    expect(await confirm({})).toMatchObject({
      status: 409,
      body: { error: { code: "ACTIVE_SCHEDULES" } },
    });
    expectBranch(scheduled.id, "main");
    expect(active().taskBranch).toBe("feature/x");
    activeSchedule = false;
    history.update(scheduled.id, { status: "completed" });
    expect(await confirm({})).toMatchObject({ status: 200 });
    expect(history.get(scheduled.id, operatorDigest)).toMatchObject({
      branch: "feature/x",
      status: "completed",
    });
    expect(readFileSync(join(root, "unfinished.txt"), "utf8")).toBe("Kept in the checkout\n");

    git("add", "unfinished.txt");
    git("commit", "-qm", "keep the task change");
    const afterCommit = git("rev-parse", "HEAD");
    expect(active().lastVerifiedHead).toBe(afterCommit);
    const mergeTip = git("commit-tree", "HEAD^{tree}", "-p", afterCommit, "-m", "merge fixture");
    git("merge", "--ff-only", mergeTip);
    git("branch", "-d", "main");
    expect(active().lastVerifiedHead).toBe(mergeTip);
    expectBranch(task.id, "feature/x");
  });

  const switchSpec: Parameters<typeof createHandleLocalMutation>[0] = {
    pattern: SWITCH,
    allowedKeys: new Set(["schemaVersion", "projectId", "approval", "branchName"]),
    parse: () => ({
      ok: true as const,
      command: { kind: "branch-switch" as const, branchName: "feature/x" },
    }),
  };

  function workbenchIn(
    repositoryRoot: string,
    cause: "run-starting" | "run-executing" | "runtime-slot-held",
    undoWindowOpen = false,
  ): Partial<UiHandlerDeps> {
    return {
      workbenchCheckoutInUse: (
        candidate: string,
        exceptRunId?: string,
        targetBranch?: string,
      ): boolean =>
        (cause !== "runtime-slot-held" || undoWindowOpen) &&
        exceptRunId !== "run-1" &&
        (targetBranch === undefined || targetBranch !== "keiko/task-a") &&
        sameCheckout(candidate, repositoryRoot),
    };
  }

  it.each(["run-starting", "run-executing"] as const)(
    "is refused as a busy repository while a Workbench run is %s there, and nothing runs",
    async (cause) => {
      const adapter = recordingAdapter();
      const handler = createHandleLocalMutation(switchSpec, {
        execution: seams({ adapterFactory: () => adapter.adapter }),
      });
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "debug" }));

      let res: RouteResult;
      try {
        res = await handler(
          ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
          deps(workbenchIn(realpathSync(projectId), cause)),
        );
      } finally {
        resetServerLogger();
      }

      const lines = sink.events
        .filter((event) => event.op === "coding-runtime.workbench-checkout.refused")
        .map(formatActivityLogProofLine);
      expect(
        lines.map((line) =>
          expectActivityLogProof("coding-runtime.workbench-checkout.refused.line", line),
        ),
      ).toMatchObject([{ reason: "workbench-run-active" }]);

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: "failed",
        actionKind: "branch-switch",
        executionErrorCode: "conflict",
      });
      expect(adapter.calls()).toEqual([]);
    },
  );

  it("still switches when the Workbench's run has settled or works in another repository", async () => {
    for (const workbench of [
      workbenchIn(realpathSync(projectId), "runtime-slot-held"),
      workbenchIn("/another/repository", "run-executing"),
    ]) {
      const adapter = recordingAdapter();
      const handler = createHandleLocalMutation(switchSpec, {
        execution: seams({ adapterFactory: () => adapter.adapter }),
      });
      const res = await handler(
        ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
        deps(workbench),
      );
      expect((res.body as { status: string }).status).toBe("succeeded");
      expect(adapter.calls()).toEqual(["switchBranch"]);
    }
  });

  it("refuses a switch while a settled run still holds its undo window", async () => {
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(switchSpec, {
      execution: seams({ adapterFactory: () => adapter.adapter }),
    });
    const res = await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
      deps(workbenchIn(realpathSync(projectId), "runtime-slot-held", true)),
    );
    expect(res.body).toMatchObject({ status: "failed", executionErrorCode: "conflict" });
    expect(adapter.calls()).toEqual([]);
  });

  it("holds the checkout while the switch runs, so no Workbench starts there meanwhile", async () => {
    const root = realpathSync(projectId);
    let heldDuringSwitch = false;
    const adapter = recordingAdapter();
    const switching = {
      ...adapter.adapter,
      switchBranch: (): Promise<GitDeliveryExecutionResult> => {
        heldDuringSwitch = workbenchCheckoutHeld(root);
        return Promise.resolve(execResult());
      },
    };
    const handler = createHandleLocalMutation(switchSpec, {
      execution: seams({ adapterFactory: () => switching }),
    });

    await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
      deps(),
    );

    expect(heldDuringSwitch).toBe(true);
    expect(workbenchCheckoutHeld(root)).toBe(false);
  });

  it("compares the checkout by its real path, however the Workbench spells it", async () => {
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(switchSpec, {
      execution: seams({ adapterFactory: () => adapter.adapter }),
    });

    const res = await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
      deps(workbenchIn(`${projectId}/.`, "run-executing")),
    );

    expect(res.body).toMatchObject({ status: "failed", executionErrorCode: "conflict" });
    expect(adapter.calls()).toEqual([]);
  });

  // Codex review of #4681: the Git Client may name the checkout by its registered alias while the
  // Workbench binds the real directory; string comparison let the switch through.
  it("refuses a switch through a registered alias of the checkout a Workbench runs in", async () => {
    const real = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-real-")));
    const alias = join(mkdtempSync(join(tmpdir(), "keiko-gd-alias-")), "checkout");
    symlinkSync(real, alias, "dir");
    const aliasId = store.createProject(alias).path;
    const adapter = recordingAdapter();
    const handler = createHandleLocalMutation(switchSpec, {
      execution: seams({ adapterFactory: () => adapter.adapter }),
    });

    const res = await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId: aliasId, branchName: "feature/x" }),
      deps({
        ...workbenchIn(real, "run-executing"),
        gitDeliveryAuthority: permittedGitDeliveryAuthority(
          () => aliasId,
          () => aliasId,
          "autonomous-delivery",
          LOCAL_BRANCH_AUTHORITY,
        ),
      }),
    );

    expect(res.body).toMatchObject({ status: "failed", executionErrorCode: "conflict" });
    expect(adapter.calls()).toEqual([]);
    const release = holdWorkbenchCheckout(alias);
    expect(release).toBeDefined();
    expect(holdWorkbenchCheckout(real)).toBeUndefined();
    release?.();
  });

  it("gives the checkout back when the switch itself fails", async () => {
    const root = realpathSync(projectId);
    const failing = {
      ...recordingAdapter().adapter,
      switchBranch: (): Promise<GitDeliveryExecutionResult> =>
        Promise.reject(new Error("switch failed")),
    };
    const handler = createHandleLocalMutation(switchSpec, {
      execution: seams({ adapterFactory: () => failing }),
    });

    await handler(
      ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
      deps(),
    ).catch(() => undefined);

    expect(workbenchCheckoutHeld(root)).toBe(false);
  });

  it("refuses a second switch while the first still holds the checkout", async () => {
    const release = holdWorkbenchCheckout(realpathSync(projectId));
    try {
      const adapter = recordingAdapter();
      const handler = createHandleLocalMutation(switchSpec, {
        execution: seams({ adapterFactory: () => adapter.adapter }),
      });
      const res = await handler(
        ctxFor(SWITCH, { schemaVersion: "1", projectId, branchName: "feature/x" }),
        deps(),
      );
      expect(res.body).toMatchObject({ status: "failed", executionErrorCode: "conflict" });
      expect(adapter.calls()).toEqual([]);
    } finally {
      release?.();
    }
  });
});

// #3012: the Git window shows a staged rename as one row under its new name. Taking that row back
// takes back both names.
describe("taking back a staged rename (real Git)", () => {
  const UNSTAGE = "/api/git-delivery/staging/unstage";
  const gitIn = (...args: string[]): string =>
    execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
      cwd: projectId,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Keiko Test",
        GIT_AUTHOR_EMAIL: "keiko@example.invalid",
        GIT_COMMITTER_NAME: "Keiko Test",
        GIT_COMMITTER_EMAIL: "keiko@example.invalid",
      },
    });

  it("keeps the file in the next commit and logs how many old names came back", async () => {
    gitIn("init", "-q", "-b", "main");
    writeFileSync(join(projectId, "old.txt"), "one\ntwo\nthree\n");
    writeFileSync(join(projectId, "other.txt"), "other\n");
    gitIn("add", "-A");
    gitIn("commit", "-qm", "base");
    gitIn("mv", "old.txt", "new.txt");
    const row = parseStatus(
      gitIn("status", "--porcelain=v1", "-z"),
      projectId,
      projectId,
      "",
      10,
      false,
    ).changes[0];
    expect(row).toMatchObject({ path: "new.txt", oldPath: "old.txt", staged: true });
    const events: ServerLogEvent[] = [];
    const unstage = createGitDeliveryLocalMutationRouteGroup({
      execution: {
        policyPacks: { repoPack: ALLOW_LOCAL_PACK },
        activityLog: { write: (event) => events.push(event) },
      },
    }).find((route) => route.pattern === UNSTAGE);

    const res = (await unstage?.handler(
      ctxFor(UNSTAGE, { schemaVersion: "1", projectId, pathspecs: [row?.path] }),
      deps(),
    )) as RouteResult;

    expect(res.body).toMatchObject({ status: "succeeded", actionKind: "unstage" });
    expect(
      events.find((event) => event.op === "git.delivery.mutation.completed")?.extra,
    ).toMatchObject({ actionKind: "unstage", status: "succeeded", renameSourceCount: 1 });
    writeFileSync(join(projectId, "other.txt"), "edited\n");
    gitIn("add", "other.txt");
    gitIn("commit", "-qm", "only the other file");
    expect(gitIn("ls-tree", "--name-only", "HEAD").trim().split("\n")).toEqual([
      "old.txt",
      "other.txt",
    ]);
    expect(readFileSync(join(projectId, "new.txt"), "utf8")).toBe("one\ntwo\nthree\n");
  });
});

// A finished Workbench run keeps offering Undo for a while (#3904). That offer lets through only
// what writes no file, and a switch to a branch at the checked-out commit writes none.
describe("a new branch while a finished run still offers Undo (real Git)", () => {
  let root: string;
  const git = (...args: string[]): string =>
    execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  const offeredUndo: UiHandlerDeps["reserveCodingCheckoutMutation"] = (_path, use) =>
    use?.leavesFiles === true ? (): void => undefined : undefined;
  const runningRun: UiHandlerDeps["reserveCodingCheckoutMutation"] = () => undefined;

  beforeEach(() => {
    root = realpathSync(projectId);
    git("init", "-q", "-b", "main");
    git("config", "user.email", "test@example.invalid");
    git("config", "user.name", "Keiko Test");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
    writeFileSync(join(root, "work.txt"), "first\n");
    git("add", "work.txt");
    git("commit", "-q", "-m", "first");
    git("branch", "older");
    writeFileSync(join(root, "work.txt"), "second\n");
    git("commit", "-q", "-am", "second");
    git("branch", "same");
    writeFileSync(join(root, "work.txt"), "changed by the run\n");
  });

  async function post(
    action: "create" | "switch",
    body: Record<string, unknown>,
    reserve: UiHandlerDeps["reserveCodingCheckoutMutation"] = offeredUndo,
    paired = true,
  ): Promise<unknown> {
    const path = `/api/git-delivery/local-branch/${action}`;
    const route = createGitDeliveryLocalMutationRouteGroup({
      execution: { policyPacks: { repoPack: ALLOW_LOCAL_PACK } },
    }).find((entry) => entry.pattern === path);
    if (route === undefined) throw new Error("route missing");
    const context = ctxFor(path, { schemaVersion: "1", projectId, userInitiated: true, ...body });
    // The Git window of the paired browser, whose switch the workspace binding follows.
    if (paired) context.req.headers.cookie = pairedBrowser.cookie;
    const response = await route.handler(
      { ...context, correlationId: "local-branch-read" },
      deps({
        reserveCodingCheckoutMutation: reserve,
        codingAppSessionChannel: pairedBrowser.channel,
      }),
    );
    return (response as RouteResult).body;
  }

  const create = (start: string): Record<string, unknown> => ({
    branchName: "feature/x",
    baseBranchName: "main",
    startPointRefHash: git("rev-parse", start),
    thenSwitch: true,
  });

  it("switches to a branch at the checked-out commit and keeps the run's change", async () => {
    await expect(post("switch", { branchName: "same" })).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(git("branch", "--show-current")).toBe("same");
    expect(git("diff", "--name-only")).toBe("work.txt");
  });

  it("refuses a switch that would change files and names the offered Undo", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      await expect(post("switch", { branchName: "older" })).resolves.toMatchObject({
        status: "blocked",
        blockReason: "checkout-busy",
        heldBy: "offered-undo",
      });
    } finally {
      resetServerLogger();
    }
    expect(git("branch", "--show-current")).toBe("main");
    const lines = sink.events.filter((event) => event.op === "git.delivery.dispatch.no-spawn");
    expect(
      lines.map((event) =>
        expectActivityLogProof(
          "git.delivery.dispatch.no-spawn.emitted-line",
          formatActivityLogProofLine(event),
        ),
      ),
    ).toMatchObject([{ reason: "offered-undo" }]);
  });

  it("creates and then switches to a branch from the checked-out commit", async () => {
    await expect(post("create", create("HEAD"))).resolves.toMatchObject({ status: "succeeded" });
    await expect(post("switch", { branchName: "feature/x" })).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(git("branch", "--show-current")).toBe("feature/x");
  });

  it("keeps the strict claim for a caller whose switch nothing follows", async () => {
    await expect(post("switch", { branchName: "same" }, offeredUndo, false)).resolves.toMatchObject(
      { status: "blocked", heldBy: "offered-undo" },
    );
    expect(git("branch", "--show-current")).toBe("main");
  });

  it.each([
    ["the Undo would be in the way", "older", offeredUndo, { heldBy: "offered-undo" }],
    ["a run works there", "HEAD", runningRun, {}],
  ] as const)("creates no branch when %s", async (_why, start, reserve, cause) => {
    await expect(post("create", create(start), reserve)).resolves.toMatchObject({
      status: "blocked",
      blockReason: "checkout-busy",
      ...cause,
    });
    expect(git("branch", "--list", "feature/x")).toBe("");
  });

  // Git accepts such a name; Keiko's ref readers do not, so no binding can follow it.
  it("switches to a branch whose name Keiko does not read, as before", async () => {
    git("checkout", "-q", "--", "work.txt");
    git("branch", "fix/#123");
    await expect(
      post("switch", { branchName: "fix/#123" }, () => (): void => undefined),
    ).resolves.toMatchObject({ status: "succeeded" });
    expect(git("branch", "--show-current")).toBe("fix/#123");
  });

  it.each([
    ["switch", { branchName: "same" }],
    ["create", undefined],
  ] as const)("records why a %s could not read the repository", async (action, body) => {
    const request = body ?? create("HEAD");
    rmSync(join(root, ".git"), { recursive: true, force: true });
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      await post(action, request);
    } finally {
      resetServerLogger();
    }
    expect(
      sink.events.filter((event) => event.op === "git.delivery.mutation.failed"),
    ).toMatchObject([{ correlationId: "local-branch-read", errorKind: "internal" }]);
  });

  it("creates no branch it could not switch to, because its name is not read", async () => {
    await expect(
      post("create", { ...create("HEAD"), branchName: "fix/#124" }),
    ).resolves.toMatchObject({ status: "blocked", heldBy: "offered-undo" });
    expect(git("branch", "--list", "fix/#124")).toBe("");
  });
});

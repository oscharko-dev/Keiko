import * as commitDraftQuality from "./commitDraftQuality.js";
// Route tests for the governed commit preview + execute routes (Issue #475, Epic #470).
//
// Proves the #475 commit-quality acceptance criteria at the BFF seam:
//   * AC2 — a message-policy violation BLOCKS the commit before the kernel runs, with typed codes.
//   * AC3 — the read-only preview surfaces mixed-scope / WIP commit-intent warnings.
//   * AC4 — a governed commit records evidence; outcomes are content-free.
//   * AC5 — commit execution cannot bypass the kernel: a policy/preflight block executes nothing.

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import type { Server, IncomingMessage } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GitDeliveryApprovalClaim,
  GitDeliveryExecutionResult,
  GitDeliveryRepoPolicyPack,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_POLICY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import { KEIKO_DEFAULT_COMMIT_MESSAGE_POLICY } from "@oscharko-dev/keiko-contracts/runtime/git-commit-policy";
import { GIT_DELIVERY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery";
import type { GitLocalMutationAdapter, GitWorktreeSnapshot } from "@oscharko-dev/keiko-tools";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  CancelledError,
  ProviderOutputExhaustedError,
  ProviderEmptyAnswerError,
  ProviderError,
  TimeoutError,
} from "@oscharko-dev/keiko-security";
import { UI_HOST } from "../server.js";
import { mockResponse } from "../_support.js";
import { buildCspHeader } from "../csp.js";
import { buildRedactor, createRunRegistry, type UiHandlerDeps } from "../index.js";
import { startUiTestServer } from "../ui-test-server/_support.js";
import { createInMemoryUiStore, type UiStore } from "../store/index.js";
import { createWorkspaceMutexRegistry } from "../task-workspace/mutex.js";
import { createEditorSettingsControlService } from "../editor/settings/editorSettingsControl.js";
import { createEditorSettingsStore } from "../editor/settings/editorSettingsStore.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  formatRegisteredServerLogLine,
  serverLogProcessIdentity,
  type ServerLogEvent,
} from "@oscharko-dev/keiko-activity-log";
import { analyzeLogText } from "@oscharko-dev/keiko-activity-log/reader";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { RouteContext, RouteResult } from "../routes.js";
import type {
  GatewayCallRequest,
  GatewayConfig,
  ModelCapability,
  NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import { countGatewayPromptTokens } from "@oscharko-dev/keiko-model-gateway/internal/prompt-token-accounting";
import { Gateway } from "@oscharko-dev/keiko-model-gateway";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  createHandleCommitApprove,
  COMMIT_DRAFT_MAX_OUTPUT_TOKENS,
  createHandleCommitDraft,
  createHandleCommitExecute,
  createHandleCommitPreview,
  type GitDeliveryCommitApproveResponseBody,
  type GitDeliveryCommitDraftBody,
  type GitDeliveryCommitPreviewBody,
} from "./commitRoutes.js";
import { GATEWAY_BUFFERED_BUDGET_FLOOR_MS } from "@oscharko-dev/keiko-model-gateway/internal/resilience";
import {
  GATEWAY_ROUTE_DEADLINE_GRACE_MS,
  gatewayRouteDeadlineMs,
} from "../gateway-route-deadline.js";
import { createInMemoryGitDeliveryApprovalStore } from "./approvalStore.js";
import type { GitDeliveryExecutionSeams } from "./execution.js";
import { permittedGitDeliveryAuthority } from "./runBoundAuthority.test-support.js";
import {
  deriveManagedWorktreePath,
  deriveRepositoryId,
  deriveTaskBranchName,
  deriveWorkspaceId,
} from "../task-workspace/naming.js";
import { assertManagedRootOwned } from "../task-workspace/managed-root.js";
import { inspectManagedGitdirIdentity } from "../task-workspace/gitdir-identity.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { createCodingRunAdmission } from "../coding-runtime/codingRunAdmission.js";

// The routes here are human routes: requests come from one paired browser (ADR-0141 D2).
const pairedBrowser = createPairedBrowserFixture();

function captureDraftPreparation(): () => commitDraftQuality.PreparedCommitDraft {
  const original = commitDraftQuality.prepareCommitDraft;
  const results: commitDraftQuality.PreparedCommitDraft[] = [];
  vi.spyOn(commitDraftQuality, "prepareCommitDraft").mockImplementation((...args) => {
    const result = original(...args);
    results.push(result);
    return result;
  });
  return (): commitDraftQuality.PreparedCommitDraft => {
    const last = results.at(-1);
    if (last === undefined) throw new Error("Expected an actual draft preparation");
    return last;
  };
}

const PREVIEW = "/api/git-delivery/commit/preview";
const DRAFT = "/api/git-delivery/commit/draft";
const EXECUTE = "/api/git-delivery/commit/execute";

const SNAPSHOT: GitWorktreeSnapshot = {
  headDetached: false,
  currentBranchName: "feature/x",
  stagedFileCount: 2,
  unstagedFileCount: 0,
  untrackedFileCount: 0,
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  existingLocalBranchNames: ["feature/x", "main"],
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

const DRAFT_MODEL_CAPABILITY: ModelCapability = {
  id: "draft-model",
  kind: "chat",
  contextWindow: 128_000,
  maxOutputTokens: 4_096,
  toolCalling: false,
  structuredOutput: true,
  streaming: false,
  supportsImageInput: false,
  supportsDocumentInput: false,
  workflowEligible: true,
  costClass: "low",
  latencyClass: "fast",
  throughputHint: "test",
  preferredUseCases: [],
  knownLimitations: [],
  supportsResponseFormat: true,
};

const DRAFT_GATEWAY_CONFIG: GatewayConfig = {
  providers: [
    {
      modelId: "draft-model",
      baseUrl: "https://gateway.example.invalid/v1",
      apiKey: "test-key",
      timeoutMs: 1_000,
      maxRetries: 0,
      retryBaseDelayMs: 0,
    },
  ],
  circuitBreaker: { failureThreshold: 3, cooldownMs: 1_000, halfOpenProbes: 1 },
  capabilities: [DRAFT_MODEL_CAPABILITY],
};

// The route deadline the draft arms for this fixture's model, taken from the production derivation.
const DRAFT_ROUTE_DEADLINE_MS = gatewayRouteDeadlineMs(DRAFT_GATEWAY_CONFIG, "draft-model", [
  "buffered",
]);

function draftResponse(candidate: Readonly<Record<string, string>>): NormalizedResponse {
  return {
    modelId: "draft-model",
    content: JSON.stringify(candidate),
    finishReason: "stop",
    toolCalls: [],
    structuredOutput: candidate,
    usage: {
      requestId: "draft-model-request",
      promptTokens: 100,
      completionTokens: 40,
      latencyMs: 12,
      costClass: "low",
    },
  };
}

function draftModelPort(respond: (request: GatewayCallRequest) => NormalizedResponse): ModelPort {
  return {
    call: (request): Promise<NormalizedResponse> => Promise.resolve(respond(request)),
  };
}

interface RecordingAdapter {
  readonly adapter: GitLocalMutationAdapter;
  readonly calls: () => readonly string[];
}

function recordingAdapter(): RecordingAdapter {
  const calls: string[] = [];
  const ok: GitDeliveryExecutionResult = {
    schemaVersion: GIT_DELIVERY_SCHEMA_VERSION,
    outcome: "succeeded",
    durationMs: 2,
  };
  const run = (name: string) => (): Promise<GitDeliveryExecutionResult> => {
    calls.push(name);
    return Promise.resolve(ok);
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

function capturingEvidenceStore(): { store: EvidenceStore; count: () => number } {
  const docs = new Map<string, string>();
  return {
    store: {
      put: (runId, json): string => {
        docs.set(runId, json);
        return runId;
      },
      list: () => [...docs.keys()],
      get: (runId) => docs.get(runId),
      delete: (runId) => docs.delete(runId),
    },
    count: (): number => {
      let n = 0;
      for (const json of docs.values()) {
        const doc = JSON.parse(json) as { records?: unknown[] };
        n += Array.isArray(doc.records) ? doc.records.length : 0;
      }
      return n;
    },
  };
}

let server: Server;
let port: number;
let staticRoot: string;
let store: UiStore;
let projectId: string;
const settingsStateDirs: string[] = [];

function deps(overrides: Partial<UiHandlerDeps> = {}): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    gitDeliveryAuthority: permittedGitDeliveryAuthority(() => projectId),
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
  const managedRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-commit-managed-")));
  const repoRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-commit-repo-")));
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

function ctxFor(path: string, body: unknown): RouteContext {
  const raw = typeof body === "string" ? body : JSON.stringify(body);
  const req = Readable.from([Buffer.from(raw, "utf8")]) as IncomingMessage;
  req.method = "POST";
  req.headers = { "content-type": "application/json", "x-keiko-csrf": "1" };
  return {
    correlationId: undefined,
    req,
    // A real EventEmitter-backed stream (#3591): the commit-draft route now listens for
    // `req.once("aborted", ...)` / `res.once("close", ...)` to cancel an in-flight model call on
    // client disconnect (commitDraftCancellation), which a plain `{} as ServerResponse` cannot
    // support. mockResponse() is the repository's existing genuine-stream fake (_support.ts),
    // already used for this exact pattern elsewhere (coding-sidecar-gateway.test.ts).
    res: mockResponse().res,
    params: {},
    url: new URL(`http://127.0.0.1${path}`),
  };
}

const DEFAULT_STAGED_PATHS: readonly string[] = ["packages/keiko-ui/a.ts", "docs/b.md"];

function seams(overrides: Partial<GitDeliveryExecutionSeams> = {}): GitDeliveryExecutionSeams {
  return {
    snapshotReader: () => Promise.resolve(SNAPSHOT),
    stagedPathsReader: () => Promise.resolve(DEFAULT_STAGED_PATHS),
    conflictMarkerReader: () => Promise.resolve(0),
    branchProtectionReader: () => Promise.resolve({ outcome: "unprotected" }),
    now: () => 1_700_000_000_000,
    newActionId: () => "action-test-1",
    policyPacks: { repoPack: ALLOW_LOCAL_PACK },
    ...overrides,
  };
}

async function repositoryNativeSettings(): Promise<
  NonNullable<UiHandlerDeps["editorSettingsControl"]>
> {
  const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-commit-settings-")));
  settingsStateDirs.push(stateDir);
  const control = createEditorSettingsControlService({
    store: createEditorSettingsStore({ stateDir }),
    mutex: createWorkspaceMutexRegistry(),
  });
  const mutation = await control.mutate({
    action: "set",
    expectedRevision: 0,
    idempotencyKey: "commit-policy-repository-native",
    scope: "user",
    values: { gitCommitMessagePolicy: "repository-native" },
  });
  if (mutation.kind !== "ok") {
    throw new Error(
      `failed to configure commit-message policy fixture: ${JSON.stringify(mutation)}`,
    );
  }
  return control;
}

// #3386: the execute route now binds the consumed claim to the admitted run's identity
// (runId/envelopeDigest), exactly as the merge route already does — a claim minted without them no
// longer matches. "test-run" / "c".repeat(64) are `permittedGitDeliveryAuthority`'s fixed values
// (runBoundAuthority.test-support.ts), the authority every test in this file admits through by
// default.
function issueCommitApproval(
  approvalStore: ReturnType<typeof createInMemoryGitDeliveryApprovalStore>,
  message: string,
  allowEmpty = false,
): GitDeliveryApprovalClaim {
  return approvalStore.issue({
    binding: {
      projectId,
      operation: "commit",
      command: { kind: "commit", message, allowEmpty },
      runId: "test-run",
      envelopeDigest: "c".repeat(64),
    },
    approvedByUserId: "u-1",
    nowMs: 1_700_000_000_000,
    ttlMs: 60_000,
  }).approval;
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

beforeEach(() => {
  staticRoot = mkdtempSync(join(tmpdir(), "keiko-gd-commit-static-"));
  store = createInMemoryUiStore();
  projectId = store.createProject(mkdtempSync(join(tmpdir(), "keiko-gd-commit-proj-"))).path;
});

afterEach(() => {
  vi.restoreAllMocks();
  store.close();
  rmSync(staticRoot, { recursive: true, force: true });
  for (const stateDir of settingsStateDirs.splice(0)) {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

describe("commit routes — central enforcement (real dispatch)", () => {
  beforeEach(async () => {
    await startBound();
  });
  afterEach(async () => {
    await closeServer();
  });

  it("does not require a deployment enable flag before checking the worktree", async () => {
    await closeServer();
    await startBound({ env: {} });
    const cases = [
      { path: PREVIEW, body: { schemaVersion: "1", projectId, messageDraft: "feat: x" } },
      { path: EXECUTE, body: { schemaVersion: "1", projectId, message: "feat: x" } },
    ] as const;
    for (const item of cases) {
      const res = await pairedBrowser.fetch(`http://${UI_HOST}:${String(port)}${item.path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
        body: JSON.stringify(item.body),
      });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: { code: "GIT_DELIVERY_COMMIT_WORKTREE_UNAVAILABLE" },
      });
    }
  });

  it("403s without the central CSRF header", async () => {
    const res = await pairedBrowser.fetch(`http://${UI_HOST}:${String(port)}${EXECUTE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ schemaVersion: "1", projectId, message: "feat: x" }),
    });
    expect(res.status).toBe(403);
  });

  function postExec(body: unknown): Promise<Response> {
    return pairedBrowser.fetch(`http://${UI_HOST}:${String(port)}${EXECUTE}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Keiko-CSRF": "1" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  it("rejects validation failures before execution", async () => {
    expect(
      (await postExec({ schemaVersion: "1", projectId, message: "feat: x", evil: 1 })).status,
    ).toBe(400);
    // A commit message carrying a credential is refused at the boundary. The sample is a realistic
    // token: the guard matches a credential VALUE, not the bare word "Bearer", so that ordinary
    // messages about authentication stay committable (asserted immediately below).
    expect(
      (
        await postExec({
          schemaVersion: "1",
          projectId,
          message: "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abcdefghij",
        })
      ).status,
    ).toBe(400);
    expect(
      (await postExec({ schemaVersion: "1", projectId: "/no/such", message: "feat: x" })).status,
    ).toBe(404);
    const big = JSON.stringify({ schemaVersion: "1", projectId, message: "x".repeat(70 * 1024) });
    expect((await postExec(big)).status).toBe(413);
    expect((await postExec("{ not json")).status).toBe(400);
  });

  // The complement of the credential guard above. A message that merely NAMES an auth mechanism is
  // ordinary English and must reach the kernel; the fixture project is not a git repository, so
  // reaching the kernel surfaces as the worktree-unavailable 409 rather than the guard's 400.
  it.each([
    "fix(auth): reject a malformed bearer token",
    "docs: describe the api_key rotation runbook",
    "feat: add basic retry to the sync worker",
    "fix(http): drop the set-cookie header on redirect",
  ])("commits a message that merely mentions auth: %s", async (message) => {
    const res = await postExec({ schemaVersion: "1", projectId, message });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      error: { code: "GIT_DELIVERY_COMMIT_WORKTREE_UNAVAILABLE" },
    });
  });
});

describe("commit preview — read-only verification context (AC3)", () => {
  it("accepts a persisted managed task workspace root as projectId", async () => {
    const managed = managedWorkspaceDeps();
    const handler = createHandleCommitPreview({ execution: seams() });
    try {
      const res = await handler(
        ctxFor(PREVIEW, {
          schemaVersion: "1",
          projectId: managed.instance.managedWorktreePath,
          messageDraft: "feat(ui): add governed flow",
        }),
        deps(managed.override),
      );
      expect(res.status).toBe(200);
      expect((res.body as GitDeliveryCommitPreviewBody).policyOutcome).toBe("allowed");
    } finally {
      managed.cleanup();
    }
  });

  it("surfaces mixed-scope and WIP commit-intent warnings + message-policy violations", async () => {
    const handler = createHandleCommitPreview({ execution: seams() });
    const res = await handler(
      ctxFor(PREVIEW, { schemaVersion: "1", projectId, messageDraft: "WIP not conventional" }),
      deps(),
    );
    expect(res.status).toBe(200);
    const body = res.body as GitDeliveryCommitPreviewBody;
    expect(body.summary.areaCount).toBe(2);
    expect(body.intent.warnings).toContain("mixed-scope");
    expect(body.intent.warnings).toContain("wip-marker");
    expect(body.intent.isWip).toBe(true);
    expect(body.messageValidation.ok).toBe(false);
    expect(body.policyOutcome).toBe("allowed");
    expect(body.suggestedMessage).toBeUndefined();
  });

  it("records a content-free preview summary and never the drafted message", async () => {
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitPreview({
      execution: seams(),
      activityLog: {
        write(event): void {
          events.push(event);
        },
      },
    });

    await handler(
      { ...ctxFor(PREVIEW, { schemaVersion: "1", projectId }), correlationId: "commit-preview-1" },
      deps(),
    );

    expect(events).toContainEqual({
      category: "diagnostic",
      op: "git.commit.preview.completed",
      correlationId: "commit-preview-1",
      status: 200,
      extra: {
        completeness: "complete",
        loss: "none",
        stagedFileCount: 2,
        areaCount: 2,
        touchesTests: false,
        draftSuggested: false,
        policyOutcome: "allowed",
      },
    });
    expect(JSON.stringify(events)).not.toContain("update staged changes");
    const preview = events.find((event) => event.op === "git.commit.preview.completed");
    const persisted = expectActivityLogProof(
      "git.commit.preview.completed.emitted-line",
      formatActivityLogProofLine(preview ?? {}),
    );
    expect(persisted).toMatchObject({
      stagedFileCount: 2,
      areaCount: 2,
      policyOutcome: "allowed",
    });
  });

  it("discloses a trusted signed-commit requirement before commit", async () => {
    const handler = createHandleCommitPreview({
      execution: seams({
        branchProtectionReader: (_workspace, remoteAlias, branchName) => {
          expect(remoteAlias).toBe("origin");
          expect(branchName).toBe("feature/x");
          return Promise.resolve({
            outcome: "protected",
            protection: {
              deletionAllowed: false,
              forcePushAllowed: false,
              linearHistoryRequired: true,
              signaturesRequired: true,
              requiredReviewCount: 0,
              requiredStatusCheckCount: 1,
            },
          });
        },
      }),
    });
    const res = await handler(
      ctxFor(PREVIEW, {
        schemaVersion: "1",
        projectId,
        messageDraft: "feat(ui): add governed flow",
      }),
      deps(),
    );
    const body = res.body as GitDeliveryCommitPreviewBody;
    expect(body.signatureRequirement).toBe("required");
    expect(body.preflightFindingCodes).toContain("signed-commits-required");
  });

  it("does not treat a failed branch-protection read as no signature requirement", async () => {
    const handler = createHandleCommitPreview({
      execution: seams({
        branchProtectionReader: () => Promise.resolve({ outcome: "unavailable" }),
      }),
    });
    const res = await handler(
      ctxFor(PREVIEW, {
        schemaVersion: "1",
        projectId,
        messageDraft: "feat(ui): add governed flow",
      }),
      deps(),
    );
    const body = res.body as GitDeliveryCommitPreviewBody;
    expect(body.signatureRequirement).toBe("unavailable");
    expect(body.preflightFindingCodes).toContain("branch-protection-unavailable");
  });

  it("accepts a clean conventional message in the same scope", async () => {
    const handler = createHandleCommitPreview({
      execution: seams({ stagedPathsReader: () => Promise.resolve(["packages/keiko-ui/a.ts"]) }),
    });
    const res = await handler(
      ctxFor(PREVIEW, {
        schemaVersion: "1",
        projectId,
        messageDraft: "feat(ui): add governed flow\n\nbody",
      }),
      deps(),
    );
    const body = res.body as GitDeliveryCommitPreviewBody;
    expect(body.intent.warnings).not.toContain("mixed-scope");
    expect(body.messageValidation.ok).toBe(true);
  });

  it("uses one persisted Repository Native selection for preview and execute", async () => {
    const editorSettingsControl = await repositoryNativeSettings();
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const routeSeams = seams({ adapterFactory: () => adapter.adapter, approvalStore });
    const preview = await createHandleCommitPreview({ execution: routeSeams })(
      ctxFor(PREVIEW, {
        schemaVersion: "1",
        projectId,
        messageDraft: "repository native subject",
      }),
      deps({ editorSettingsControl }),
    );
    expect((preview.body as GitDeliveryCommitPreviewBody).messageValidation).toEqual({ ok: true });

    const message = "repository native subject";
    const execute = await createHandleCommitExecute({ execution: routeSeams })(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps({ editorSettingsControl }),
    );
    expect(execute.body).toMatchObject({ status: "succeeded" });
    expect(adapter.calls()).toEqual(["commit"]);
  });

  it("does not offer a draft when no changes are staged", async () => {
    const handler = createHandleCommitPreview({
      execution: seams({
        snapshotReader: () => Promise.resolve({ ...SNAPSHOT, stagedFileCount: 0 }),
        stagedPathsReader: () => Promise.resolve([]),
      }),
    });

    const res = await handler(ctxFor(PREVIEW, { schemaVersion: "1", projectId }), deps());

    expect((res.body as GitDeliveryCommitPreviewBody).suggestedMessage).toBeUndefined();
  });

  it("does not invent a draft when the snapshot and staged path read disagree", async () => {
    const handler = createHandleCommitPreview({
      execution: seams({ stagedPathsReader: () => Promise.resolve([]) }),
    });

    const res = await handler(ctxFor(PREVIEW, { schemaVersion: "1", projectId }), deps());

    const body = res.body as GitDeliveryCommitPreviewBody;
    expect(body.summary.stagedFileCount).toBe(0);
    expect(body.preflightFindingCodes).toContain("nothing-staged-to-commit");
    expect(body.suggestedMessage).toBeUndefined();
  });

  it("never calls the model while refreshing the read-only preview", async () => {
    let modelFactoryCalls = 0;
    const handler = createHandleCommitPreview({ execution: seams() });

    const res = await handler(
      ctxFor(PREVIEW, { schemaVersion: "1", projectId, messageDraft: "" }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () => {
          modelFactoryCalls += 1;
          return draftModelPort(() => draftResponse({ subject: "feat: x", body: "Body." }));
        },
      }),
    );

    expect(res.status).toBe(200);
    expect(modelFactoryCalls).toBe(0);
    expect((res.body as GitDeliveryCommitPreviewBody).suggestedMessage).toBeUndefined();
  });
});

describe("commit draft — explicit model-backed generation", () => {
  it.each(["snapshot", "retry", "result"] as const)(
    "withholds model input after managed workspace authority is revoked during %s",
    async (phase) => {
      const fixture = managedWorkspaceDeps();
      try {
        const provisioning = fixture.override.workspaceProvisioning;
        if (provisioning === undefined) throw new Error("Missing managed workspace fixture");
        let revoked = false;
        const correlationId = "git-commit-draft-revoked-fixture";
        const events: ServerLogEvent[] = [];
        const model = vi.fn(() => {
          if (phase === "retry" && !revoked) {
            revoked = true;
            throw new ProviderError("Unavailable", 501);
          }
          if (phase === "result") revoked = true;
          return draftResponse({ subject: "fix: repair review", body: "Handle empty results." });
        });
        const handler = createHandleCommitDraft({
          execution: seams({
            stagedDraftReader: () => {
              if (phase === "snapshot") revoked = true;
              return Promise.resolve({
                paths: DEFAULT_STAGED_PATHS,
                patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
              });
            },
          }),
          activityLog: { write: (event) => events.push(event) },
        });
        const context = ctxFor(DRAFT, {
          schemaVersion: "1",
          projectId: fixture.instance.managedWorktreePath,
        });
        const res = await handler(
          { ...context, correlationId },
          deps({
            ...fixture.override,
            workspaceProvisioning: {
              ...provisioning,
              getInstance: (id) => (revoked ? undefined : provisioning.getInstance(id)),
            },
            config: DRAFT_GATEWAY_CONFIG,
            modelPortFactory: () => draftModelPort(model),
          }),
        );
        expect(res.status).toBe(403);
        expect(res.body).toMatchObject({
          error: { code: "GIT_DELIVERY_COMMIT_WORKSPACE_AUTHORITY_REVOKED" },
        });
        expect(model).toHaveBeenCalledTimes(phase === "snapshot" ? 0 : 1);
        expect(
          events.filter(
            (e) => e.op === "workspace.root.denied" && e.correlationId === correlationId,
          ),
        ).toHaveLength(1);
      } finally {
        fixture.cleanup();
      }
    },
  );

  it("accepts a style draft for blank-line and trailing-whitespace edits", async () => {
    const patch = [
      "diff --git a/src/review.ts b/src/review.ts",
      "--- a/src/review.ts",
      "+++ b/src/review.ts",
      "@@ -1,2 +1 @@",
      "-",
      "-const ready = true;  ",
      "+const ready = true;",
    ].join("\n");
    const subject = "style: remove blank lines and trailing whitespace";
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch: patch }),
      }),
    });
    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort(() => draftResponse({ subject, body: "Tidy spacing." })),
      }),
    );
    expect(res.status).toBe(200);
    expect((res.body as GitDeliveryCommitDraftBody).suggestedMessage.startsWith(subject)).toBe(
      true,
    );
  });

  it("names a protected staged file instead of a worktree failure and sends it to no model", async () => {
    execFileSync("git", ["init", "-q"], { cwd: projectId });
    writeFileSync(join(projectId, ".env"), "PROTECTED=fixture\n");
    writeFileSync(join(projectId, "a.ts"), "export const a = 1;\n");
    execFileSync("git", ["add", ".env", "a.ts"], { cwd: projectId });
    const events: ServerLogEvent[] = [];
    const diagnostics: ServerDiagnosticRecord[] = [];
    const modelPortFactory = vi.fn<UiHandlerDeps["modelPortFactory"]>();
    const handler = createHandleCommitDraft({
      activityLog: { write: (event) => events.push(event) },
    });
    const result = await handler(
      {
        ...ctxFor(DRAFT, { schemaVersion: "1", projectId }),
        correlationId: "git-commit-draft-protected-path",
      },
      deps({
        modelPortFactory,
        diagnostics: {
          record: (record): void => {
            diagnostics.push(record);
          },
        },
      }),
    );
    const failureCode = "GIT_DELIVERY_COMMIT_DRAFT_PATH_DENIED";
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: { code: failureCode } });
    expect(modelPortFactory).not.toHaveBeenCalled();
    expect(diagnostics).toEqual([]);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.commit.draft.completed",
        correlationId: "git-commit-draft-protected-path",
        errorKind: "permission-denied",
        extra: expect.objectContaining({ failureCode }) as unknown,
      }),
    );
    expect(JSON.stringify(events)).not.toContain(".env");
  });

  it("explains that a nested project must reopen the repository root before drafting", async () => {
    execFileSync("git", ["init", "-q"], { cwd: projectId });
    const nestedRoot = join(projectId, "nested");
    mkdirSync(nestedRoot);
    const nestedProject = store.createProject(nestedRoot).path;
    const events: ServerLogEvent[] = [];
    const modelPortFactory = vi.fn<UiHandlerDeps["modelPortFactory"]>();
    const handler = createHandleCommitDraft({
      activityLog: { write: (event) => events.push(event) },
    });
    const result = await handler(
      {
        ...ctxFor(DRAFT, { schemaVersion: "1", projectId: nestedProject }),
        correlationId: "git-commit-draft-nested-root",
      },
      deps({ modelPortFactory }),
    );
    expect(result.status).toBe(409);
    const failureCode = "GIT_DELIVERY_COMMIT_DRAFT_REPOSITORY_ROOT_REQUIRED";
    expect(result.body).toMatchObject({ error: { code: failureCode } });
    expect(modelPortFactory).not.toHaveBeenCalled();
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.commit.draft.completed",
        correlationId: "git-commit-draft-nested-root",
        errorKind: "validation-failed",
        extra: expect.objectContaining({ failureCode }) as unknown,
      }),
    );
  });

  it("retries without the response schema when the model endpoint does not implement it", async () => {
    const calls: GatewayCallRequest[] = [];
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
      activityLog: { write: (event) => events.push(event) },
    });
    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort((request) => {
            calls.push(request);
            if (request.responseFormat !== undefined) throw new ProviderError("Unavailable", 501);
            const response = draftResponse({
              subject: "fix: repair review",
              body: "Handle empty results.",
            });
            return { ...response, structuredOutput: null };
          }),
      }),
    );
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.responseFormat).toBeDefined();
    expect(calls[1]?.responseFormat).toBeUndefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.commit.draft.attempt.completed",
        extra: expect.objectContaining({
          attempt: 1,
          structuredOutputUnavailable: true,
        }) as unknown,
      }),
    );
  });

  it("remembers a missing response schema per configuration and sends no repair text for it", async () => {
    const calls: GatewayCallRequest[] = [];
    let patch = "diff --git a/src/a.ts b/src/a.ts\n+first";
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch }),
      }),
    });
    const dependencies = deps({
      config: DRAFT_GATEWAY_CONFIG,
      modelPortFactory: () =>
        draftModelPort((request) => {
          calls.push(request);
          if (request.responseFormat !== undefined) throw new ProviderError("Unavailable", 501);
          return {
            ...draftResponse({ subject: "fix: repair review", body: "Handle empty results." }),
            structuredOutput: null,
          };
        }),
    });
    const ask = (): Promise<RouteResult> =>
      handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);

    expect((await ask()).status).toBe(200);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.messages[0]?.content).not.toContain("previous answer was unusable");

    patch = "diff --git a/src/a.ts b/src/a.ts\n+second";
    expect((await ask()).status).toBe(200);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.responseFormat).toBeUndefined();
  });

  it("accepts a blank-line style subject the repair attempt repeats instead of failing the draft", async () => {
    const patch = [
      "diff --git a/src/review.ts b/src/review.ts",
      "--- a/src/review.ts",
      "+++ b/src/review.ts",
      "@@ -1,3 +1,2 @@",
      " function review(result) {",
      "-",
      "-  return result.document;",
      "+  return result.ready ? result.document : null;",
    ].join("\n");
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths: ["src/review.ts"], patch }),
      }),
      activityLog: { write: (event) => events.push(event) },
    });
    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort(() =>
            draftResponse({
              subject: "style: remove redundant blank lines in review route",
              body: "- Remove blank lines in the review route.",
            }),
          ),
      }),
    );
    expect(res.status).toBe(200);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.commit.draft.completed",
        extra: expect.objectContaining({ blankLineDraftRejected: true }) as unknown,
      }),
    );
  });

  it("repairs a blank-line-only subject when the staged patch changes behavior", async () => {
    const patch = [
      "diff --git a/src/review.ts b/src/review.ts",
      "--- a/src/review.ts",
      "+++ b/src/review.ts",
      "@@ -1,3 +1,2 @@",
      " function review(result) {",
      "-",
      "-  return result.document;",
      "+  return result.ready ? result.document : null;",
    ].join("\n");
    const attempts: GatewayCallRequest[] = [];
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths: ["src/review.ts"], patch }),
      }),
      activityLog: { write: (event) => events.push(event) },
    });
    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort((request) => {
            attempts.push(request);
            return attempts.length === 1
              ? draftResponse({
                  subject: "style: remove redundant blank lines in review route",
                  body: "- Remove blank lines in the review route.",
                })
              : draftResponse({
                  subject: "fix: wait for review results to be ready",
                  body: "- Return no document until extraction is ready.",
                });
          }),
      }),
    );
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      suggestedMessage: expect.stringContaining("extraction is ready") as unknown,
    });
    expect(attempts).toHaveLength(2);
    expect(attempts[1]?.messages[0]?.content).toContain("overlooked nonblank changes");
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.commit.draft.attempt.completed",
        extra: expect.objectContaining({
          attempt: 1,
          blankLineDraftRejected: true,
          blankChangedLines: 1,
          nonBlankChangedLines: 2,
          mixedBlankChangeFiles: 1,
        }) as unknown,
      }),
    );
  });

  it("generates a draft from the staged diff only when requested", async () => {
    const stagedDiff = [
      "diff --git a/packages/keiko-ui/src/CommitComposer.tsx b/packages/keiko-ui/src/CommitComposer.tsx",
      "+render an explicit Keiko draft button",
      "+pass the operator instruction through the draft request",
    ].join("\n");
    let seenRequest: GatewayCallRequest | undefined;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: [
              "packages/keiko-ui/src/CommitComposer.tsx",
              "packages/keiko-ui/src/CommitComposer.test.tsx",
            ],
            patch: stagedDiff,
          }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, {
        schemaVersion: "1",
        projectId,
        instruction: "Keep the explanation detailed.",
      }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort((request) => {
            seenRequest = request;
            return draftResponse({
              subject: "feat(ui): add explicit commit drafting",
              body: [
                "Add a user-triggered Keiko draft action for staged Git changes.",
                "Keep automatic previews limited to validation and policy context.",
              ].join("\n"),
            });
          }),
      }),
    );

    expect(res.status).toBe(200);
    const body = res.body as GitDeliveryCommitDraftBody;
    expect(body.source).toBe("model");
    expect(body.summary).toMatchObject({ stagedFileCount: 2, touchesTests: true });
    expect(body.suggestedMessage).toBe(
      [
        "feat(ui): add explicit commit drafting",
        "",
        "- Add a user-triggered Keiko draft action for staged Git changes. Keep automatic previews limited to validation and policy context.",
        "",
        "🤖 Generated with [Keiko](https://github.com/oscharko-dev/Keiko)",
      ].join("\n"),
    );
    const requestJson = JSON.stringify(seenRequest);
    expect(requestJson).toContain("render an explicit Keiko draft button");
    expect(requestJson).toContain("Keep the explanation detailed.");
    expect(requestJson).toContain("untrusted data");
  });

  it("fails visibly instead of calling the model when no staged changes are selected", async () => {
    let modelFactoryCalls = 0;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths: [], patch: "" }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () => {
          modelFactoryCalls += 1;
          return draftModelPort(() => draftResponse({ subject: "feat: x", body: "Body." }));
        },
      }),
    );

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_COMMIT_DRAFT_NO_CHANGES" },
    });
    expect(modelFactoryCalls).toBe(0);
  });

  it("fails visibly when no compatible model is configured", async () => {
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
      activityLog: {
        write(event): void {
          events.push(event);
        },
      },
    });

    const res = await handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), deps());

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_COMMIT_DRAFT_MODEL_UNAVAILABLE" },
    });
    expect(events).toContainEqual({
      category: "diagnostic",
      op: "git.commit.draft.completed",
      correlationId: UNKNOWN_CORRELATION_ID,
      status: 503,
      errorKind: "unavailable",
      extra: {
        completeness: "complete",
        loss: "none",
        stagedFileCount: 2,
        areaCount: 2,
        touchesTests: false,
        outcome: "failed",
        failureCode: "GIT_DELIVERY_COMMIT_DRAFT_MODEL_UNAVAILABLE",
      },
    });
    const draftCompleted = events.find((event) => event.op === "git.commit.draft.completed");
    const persisted = expectActivityLogProof(
      "git.commit.draft.completed.emitted-line",
      formatActivityLogProofLine(draftCompleted ?? {}),
    );
    expect(persisted).toMatchObject({
      outcome: "failed",
      failureCode: "GIT_DELIVERY_COMMIT_DRAFT_MODEL_UNAVAILABLE",
    });
  });

  it("rejects invalid model output without falling back to a generic commit message", async () => {
    const preparation = captureDraftPreparation();
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
      activityLog: {
        write(event): void {
          events.push(event);
        },
      },
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort(() => draftResponse({ subject: "", body: "Body without subject." })),
      }),
    );

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT" },
    });
    expect(JSON.stringify(res.body)).not.toContain("update staged changes");
    expect(events).toContainEqual({
      category: "diagnostic",
      op: "git.commit.draft.completed",
      correlationId: UNKNOWN_CORRELATION_ID,
      status: 502,
      errorKind: "validation-failed",
      extra: {
        completeness: "complete",
        loss: "none",
        stagedFileCount: 2,
        areaCount: 2,
        touchesTests: false,
        outcome: "failed",
        failureCode: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT",
        generationAttempts: 2,
        promptTokens: preparation().promptTokens,
        maxPromptTokens: preparation().maxPromptTokens,
        diffCompacted: preparation().diffCompacted,
        blankChangedLines: 0,
        nonBlankChangedLines: 0,
        mixedBlankChangeFiles: 0,
        draftKeyDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown,
        maxOutputTokens: COMMIT_DRAFT_MAX_OUTPUT_TOKENS,
        deadlineMs: DRAFT_ROUTE_DEADLINE_MS,
      },
    });
  });

  // #3591: the field customer's LiteLLM-fronted vLLM gateway takes 30-120s+ to answer at peak load.
  // The route used to pass a flat `AbortSignal.timeout(30_000)` as the buffered call's own
  // `cancellationSignal`, capping the WHOLE call (including the gateway's own retries) well under a
  // healthy slow answer. `AbortSignal.timeout`'s internal timer is not one vitest's fake timers can
  // intercept (it does not run through the public `setTimeout` fake timers patch), so the deadline
  // is pinned by spying on the constructor call itself rather than by simulating elapsed time. Fails
  // before the fix: old code calls `AbortSignal.timeout(30_000)` directly as the request signal, so
  // the spy would record 30_000 and never the route deadline derived from the gateway's own retry
  // budget for the resolved model (`gatewayRouteDeadlineMs`, PR #3602 review: a fixed 300 s
  // backstop sat under the 600 s buffered attempt the gateway now allows).
  // The draft only buffers: its backstop is the buffered budget (the buffered floor for this
  // fixture's `maxRetries: 0`, plus the route's grace), never the streamed read's, which grants the
  // draft's output allowance on top and would let a stalled model port that only the route's signal
  // can stop hang past the draft's own budget (PR #3602 review).
  it("derives the draft's route deadline from the buffered budget alone", () => {
    expect(DRAFT_ROUTE_DEADLINE_MS).toBe(
      GATEWAY_BUFFERED_BUDGET_FLOOR_MS + GATEWAY_ROUTE_DEADLINE_GRACE_MS,
    );
    expect(DRAFT_ROUTE_DEADLINE_MS).toBeLessThan(
      gatewayRouteDeadlineMs(
        DRAFT_GATEWAY_CONFIG,
        "draft-model",
        ["buffered", "streamed"],
        undefined,
        COMMIT_DRAFT_MAX_OUTPUT_TOKENS,
      ),
    );
  });

  it("arms the route deadline behind the gateway's own retry budget for the resolved model", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      const handler = createHandleCommitDraft({
        execution: seams({
          stagedDraftReader: () =>
            Promise.resolve({
              paths: DEFAULT_STAGED_PATHS,
              patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
            }),
        }),
      });
      const result = await handler(
        ctxFor(DRAFT, { schemaVersion: "1", projectId }),
        deps({
          config: DRAFT_GATEWAY_CONFIG,
          modelPortFactory: () =>
            draftModelPort(() => draftResponse({ subject: "fix: repair", body: "Detail." })),
        }),
      );

      expect(result.status).toBe(200);
      expect(timeoutSpy).toHaveBeenCalledWith(DRAFT_ROUTE_DEADLINE_MS);
      expect(DRAFT_ROUTE_DEADLINE_MS).toBeGreaterThan(300_000);
      expect(timeoutSpy).not.toHaveBeenCalledWith(30_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  // #3873 review: the coding outage window extends the budgets of the coding sidecar's calls only.
  // The draft keeps its own fail-fast backstop, however long the configured window is.
  it("keeps the draft's route deadline free of the coding outage window", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    try {
      const handler = createHandleCommitDraft({
        execution: seams({
          stagedDraftReader: () =>
            Promise.resolve({
              paths: DEFAULT_STAGED_PATHS,
              patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
            }),
        }),
      });
      const result = await handler(
        ctxFor(DRAFT, { schemaVersion: "1", projectId }),
        deps({
          config: { ...DRAFT_GATEWAY_CONFIG, codingOutageWindowMs: 3_600_000 },
          modelPortFactory: () =>
            draftModelPort(() => draftResponse({ subject: "fix: repair", body: "Detail." })),
        }),
      );

      expect(result.status).toBe(200);
      expect(timeoutSpy).toHaveBeenCalledWith(DRAFT_ROUTE_DEADLINE_MS);
      expect(DRAFT_ROUTE_DEADLINE_MS).toBe(
        GATEWAY_BUFFERED_BUDGET_FLOOR_MS + GATEWAY_ROUTE_DEADLINE_GRACE_MS,
      );
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("requests the raised reasoning-model output budget under the coding-workbench latency profile", async () => {
    let captured: GatewayCallRequest | undefined;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort((request) => {
            captured = request;
            return draftResponse({ subject: "fix: repair", body: "Detail." });
          }),
      }),
    );

    expect(res.status).toBe(200);
    expect(captured?.maxOutputTokens).toBe(COMMIT_DRAFT_MAX_OUTPUT_TOKENS);
    expect(captured?.latencyProfile).toBe("coding-workbench");
  });

  // #3873 review: a person waits on this draft, so a gateway outage must keep failing it fast
  // (GIT_DELIVERY_COMMIT_DRAFT_FAILED within seconds). The latency profile borrows only the timeout
  // floors; the coding outage window is a separate signal the draft must never carry.
  it("keeps the commit draft fail-fast: its model request carries no coding outage policy", async () => {
    let captured: GatewayCallRequest | undefined;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort((request) => {
            captured = request;
            return draftResponse({ subject: "fix: repair", body: "Detail." });
          }),
      }),
    );

    expect(res.status).toBe(200);
    expect(captured).toBeDefined();
    expect(captured).not.toHaveProperty("outagePolicy");
  });

  // #3873 (F23): the draft borrows the coding-workbench latency profile for its timeout floors only.
  // That profile used to make the gateway hand the model's reasoning to the draft too
  // (`reasoningDisposition=forwarded` on a commit draft's completion line); forwarding is now keyed
  // on an explicit signal that only the coding sidecar route sets, so the draft's request carries none.
  it("keeps the commit draft's model request free of any reasoning delivery signal", async () => {
    let captured: GatewayCallRequest | undefined;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort((request) => {
            captured = request;
            return draftResponse({ subject: "fix: repair", body: "Detail." });
          }),
      }),
    );

    expect(res.status).toBe(200);
    expect(captured).toBeDefined();
    // The timeout floors are still borrowed; nothing else of the coding turn's policy is.
    expect(captured?.latencyProfile).toBe("coding-workbench");
    expect(captured).not.toHaveProperty("reasoningDelivery");
  });

  // Review of #3591: the raised budget must not exceed what the model declares — the spend-budget
  // port refuses a request above `capability.maxOutputTokens` before any provider call. A model
  // that declares no limit keeps the full budget.
  it.each([
    ["clamps to a smaller declared limit", 2_048, 2_048],
    ["keeps the budget under a larger declared limit", 8_192, COMMIT_DRAFT_MAX_OUTPUT_TOKENS],
    ["keeps the budget when the model declares no limit", 0, COMMIT_DRAFT_MAX_OUTPUT_TOKENS],
  ])("%s", async (_label, declared, expected) => {
    let captured: GatewayCallRequest | undefined;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: {
          ...DRAFT_GATEWAY_CONFIG,
          capabilities: [{ ...DRAFT_MODEL_CAPABILITY, maxOutputTokens: declared }],
        },
        modelPortFactory: () =>
          draftModelPort((request) => {
            captured = request;
            return draftResponse({ subject: "fix: repair", body: "Detail." });
          }),
      }),
    );

    expect(res.status).toBe(200);
    expect(captured?.maxOutputTokens).toBe(expected);
  });

  // PR #3678 review: an assumed window's stored value is the setup placeholder (4,096), which capped
  // every draft at a quarter of it, 1,024 output tokens — the #3591 empty-answer class.
  it("sizes the draft output for an assumed window by the planned window, not the placeholder", async () => {
    let captured: GatewayCallRequest | undefined;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: {
          ...DRAFT_GATEWAY_CONFIG,
          capabilities: [
            {
              ...DRAFT_MODEL_CAPABILITY,
              contextWindow: 4_096,
              contextWindowAssumed: true,
              maxOutputTokens: 0,
            },
          ],
        },
        modelPortFactory: () =>
          draftModelPort((request) => {
            captured = request;
            return draftResponse({ subject: "fix: repair", body: "Detail." });
          }),
      }),
    );

    expect(res.status).toBe(200);
    expect(captured?.maxOutputTokens).toBe(COMMIT_DRAFT_MAX_OUTPUT_TOKENS);
  });

  // Review of #3591: the route deadline can fire while the gateway sleeps before a retry, which
  // the gateway reports as CancelledError. The composed signal's reason still names the deadline,
  // so the draft must report the timeout code, not the generic failure.
  it("classifies a route deadline that fired during retry backoff as a timeout", async () => {
    const nativeTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeoutSpy = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation((ms) =>
        ms === DRAFT_ROUTE_DEADLINE_MS
          ? AbortSignal.abort(new DOMException("route deadline", "TimeoutError"))
          : nativeTimeout(ms),
      );
    try {
      const handler = createHandleCommitDraft({
        execution: seams({
          stagedDraftReader: () =>
            Promise.resolve({
              paths: DEFAULT_STAGED_PATHS,
              patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
            }),
        }),
      });
      const res = await handler(
        ctxFor(DRAFT, { schemaVersion: "1", projectId }),
        deps({
          config: DRAFT_GATEWAY_CONFIG,
          modelPortFactory: () => ({
            call: (): Promise<never> =>
              Promise.reject(new CancelledError("cancelled while waiting to retry")),
          }),
        }),
      );
      expect(res.status).toBe(504);
      expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_COMMIT_DRAFT_TIMED_OUT" } });
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("classifies a provider timeout as GIT_DELIVERY_COMMIT_DRAFT_TIMED_OUT, not a generic failure", async () => {
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
      activityLog: {
        write(event): void {
          events.push(event);
        },
      },
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () => ({
          call: (): Promise<never> =>
            Promise.reject(new TimeoutError("provider did not answer in time")),
        }),
      }),
    );

    expect(res.status).toBe(504);
    expect(res.body).toMatchObject({ error: { code: "GIT_DELIVERY_COMMIT_DRAFT_TIMED_OUT" } });
    const draftCompleted = events.find((event) => event.op === "git.commit.draft.completed");
    expect(draftCompleted).toMatchObject({
      status: 504,
      errorKind: "timeout",
      // The bounds the call ran under travel with the failure (#3591 review).
      extra: {
        outcome: "failed",
        failureCode: "GIT_DELIVERY_COMMIT_DRAFT_TIMED_OUT",
        maxOutputTokens: COMMIT_DRAFT_MAX_OUTPUT_TOKENS,
        deadlineMs: DRAFT_ROUTE_DEADLINE_MS,
      },
    });
    const persisted = expectActivityLogProof(
      "git.commit.draft.completed.emitted-line",
      formatActivityLogProofLine(draftCompleted ?? {}),
    );
    expect(persisted).toMatchObject({
      outcome: "failed",
      failureCode: "GIT_DELIVERY_COMMIT_DRAFT_TIMED_OUT",
    });
  });

  it("classifies a thrown ProviderOutputExhaustedError as output-exhausted, not a generic failure", async () => {
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
      activityLog: {
        write(event): void {
          events.push(event);
        },
      },
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () => ({
          call: (): Promise<never> =>
            Promise.reject(new ProviderOutputExhaustedError("draft-model")),
        }),
      }),
    );

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_COMMIT_DRAFT_OUTPUT_EXHAUSTED" },
    });
    const draftCompleted = events.find((event) => event.op === "git.commit.draft.completed");
    expect(draftCompleted).toMatchObject({
      status: 502,
      errorKind: "validation-failed",
      extra: { outcome: "failed", failureCode: "GIT_DELIVERY_COMMIT_DRAFT_OUTPUT_EXHAUSTED" },
    });
  });

  // The adapter only THROWS ProviderOutputExhaustedError when content is empty; a reasoning model
  // that produced a partial fragment before running out of budget instead returns normally with
  // `finishReason: "length"` and truncated content. That fragment must never be trusted as a real
  // answer even though it happens to look content-bearing.
  it("classifies a truncated finishReason=length response as output-exhausted, never a trusted draft", async () => {
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });

    const res = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort(() => ({
            modelId: "draft-model",
            content: '{"subject":"fix: rep',
            finishReason: "length",
            toolCalls: [],
            structuredOutput: null,
            usage: {
              requestId: "draft-model-request",
              promptTokens: 100,
              completionTokens: 4_000,
              latencyMs: 12,
              costClass: "low",
            },
          })),
      }),
    );

    expect(res.status).toBe(502);
    expect(res.body).toMatchObject({
      error: { code: "GIT_DELIVERY_COMMIT_DRAFT_OUTPUT_EXHAUSTED" },
    });
  });

  it("skips staging and generation when the response is already closed", async () => {
    const stagedDraftReader = vi.fn<NonNullable<GitDeliveryExecutionSeams["stagedDraftReader"]>>();
    const handler = createHandleCommitDraft({ execution: seams({ stagedDraftReader }) });
    const context = ctxFor(DRAFT, { schemaVersion: "1", projectId });
    Object.defineProperty(context.res, "destroyed", { value: true });
    const result = await handler(context, deps());
    expect(result.status).toBe(499);
    expect(stagedDraftReader).not.toHaveBeenCalled();
  });

  it("aborts the in-flight model call when the client disconnects", async () => {
    let capturedSignal: AbortSignal | undefined;
    const port: ModelPort = {
      call: (_request, signal): Promise<NormalizedResponse> => {
        capturedSignal = signal;
        return new Promise((_resolve, reject) => {
          signal.addEventListener(
            "abort",
            () => {
              reject(new CancelledError("client cancelled"));
            },
            { once: true },
          );
        });
      },
    };
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });
    const ctx = ctxFor(DRAFT, { schemaVersion: "1", projectId });

    const pending = handler(
      ctx,
      deps({ config: DRAFT_GATEWAY_CONFIG, modelPortFactory: () => port }),
    );
    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined();
    });
    ctx.req.emit("aborted");

    // A client that left is reported as cancelled (499), never as an internal draft failure.
    const result = await pending;
    expect(result.status).toBe(499);
    expect(result.body).toMatchObject({ error: { code: "GIT_DELIVERY_COMMIT_DRAFT_CANCELLED" } });
  });

  // PR #3602 review: a client that leaves while a worktree read is pending must get no further
  // read and no model call, and the completion line must carry the counts the route actually
  // observed by then.
  it("stops after the staged-draft read when the client left during it", async () => {
    const ctx = ctxFor(DRAFT, { schemaVersion: "1", projectId });
    const stagedDraftReader = vi.fn(() => {
      ctx.req.emit("aborted");
      return Promise.resolve({
        paths: DEFAULT_STAGED_PATHS,
        patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
      });
    });
    const modelCall = vi.fn((): Promise<NormalizedResponse> =>
      Promise.reject(new CancelledError("client cancelled")),
    );
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader,
        activityLog: { write: (event): void => void events.push(event) },
      }),
    });

    const result = await handler(
      ctx,
      deps({ config: DRAFT_GATEWAY_CONFIG, modelPortFactory: () => ({ call: modelCall }) }),
    );
    expect(result.status).toBe(499);
    expect(result.body).toMatchObject({ error: { code: "GIT_DELIVERY_COMMIT_DRAFT_CANCELLED" } });
    expect(stagedDraftReader).toHaveBeenCalledTimes(1);
    expect(modelCall).not.toHaveBeenCalled();
    expect(events.find((event) => event.op === "git.commit.draft.completed")).toMatchObject({
      status: 499,
      errorKind: "cancelled",
      extra: {
        outcome: "failed",
        failureCode: "GIT_DELIVERY_COMMIT_DRAFT_CANCELLED",
        stagedFileCount: 2,
        areaCount: 2,
      },
    });
  });

  // PR #3602 review: the disconnect listeners used to be registered only after the commit policy
  // had been resolved, so a client that left DURING that lookup was never recorded, and the
  // worktree reads and the model call that followed ran for nobody. The cancellation is now armed
  // before the lookup and checked right after it: neither reader nor the model port is reached,
  // and the completion line records the cancelled draft.
  it("skips the worktree reads and the model call when the client left during the policy lookup", async () => {
    let policyLookupStarted = false;
    let releasePolicyLookup: (() => void) | undefined;
    const policyLookup = new Promise<undefined>((resolve) => {
      releasePolicyLookup = (): void => {
        resolve(undefined);
      };
    });
    // Only `read` is reached: the route resolves the policy through the settings control and
    // nothing else on it, so the seam stands in for exactly that one call.
    const editorSettingsControl = {
      read: (): Promise<undefined> => {
        policyLookupStarted = true;
        return policyLookup;
      },
    } as unknown as NonNullable<UiHandlerDeps["editorSettingsControl"]>;
    const stagedDraftReader = vi.fn(() =>
      Promise.resolve({
        paths: ["packages/keiko-ui/a.ts"],
        patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
      }),
    );
    const modelCall = vi.fn((): Promise<NormalizedResponse> =>
      Promise.reject(new CancelledError("client cancelled")),
    );
    const port: ModelPort = { call: modelCall };
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader,
        activityLog: { write: (event): void => void events.push(event) },
      }),
    });
    const ctx = ctxFor(DRAFT, { schemaVersion: "1", projectId });

    const pending = handler(
      ctx,
      deps({ config: DRAFT_GATEWAY_CONFIG, modelPortFactory: () => port, editorSettingsControl }),
    );
    await vi.waitFor(() => {
      expect(policyLookupStarted).toBe(true);
    });
    ctx.req.emit("aborted");
    releasePolicyLookup?.();

    const result = await pending;
    expect(result.status).toBe(499);
    expect(result.body).toMatchObject({ error: { code: "GIT_DELIVERY_COMMIT_DRAFT_CANCELLED" } });
    expect(stagedDraftReader).not.toHaveBeenCalled();
    expect(modelCall).not.toHaveBeenCalled();
    // Nothing was read, so the line carries no staged counts — absent, not zero.
    const completed = events.find((event) => event.op === "git.commit.draft.completed");
    expect(completed).toMatchObject({
      status: 499,
      errorKind: "cancelled",
      extra: { outcome: "failed", failureCode: "GIT_DELIVERY_COMMIT_DRAFT_CANCELLED" },
    });
    expect(completed?.extra).not.toHaveProperty("stagedFileCount");
    expect(completed?.extra).not.toHaveProperty("areaCount");
    expect(completed?.extra).not.toHaveProperty("touchesTests");
  });
});

describe("commit draft resilience for all staged files", () => {
  it("reuses a validated draft for identical inputs and refreshes after a staged edit", async () => {
    let patch = "diff --git a/src/a.ts b/src/a.ts\n+first change";
    let calls = 0;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch: patch }),
      }),
    });
    const dependencies = deps({
      config: DRAFT_GATEWAY_CONFIG,
      modelPortFactory: () =>
        draftModelPort(() => {
          calls += 1;
          return draftResponse({
            subject: `fix: repair behavior ${String(calls)}`,
            body: "Keep changes consistent.",
          });
        }),
    });
    const request = (): RouteContext => ctxFor(DRAFT, { schemaVersion: "1", projectId });
    const first = await handler(request(), dependencies);
    const second = await handler(request(), dependencies);
    expect(second.body).toEqual(first.body);
    expect(calls).toBe(1);
    patch += "\n+second change";
    expect((await handler(request(), dependencies)).body).not.toEqual(first.body);
    expect(calls).toBe(2);
  });

  it("keeps evidence from every file within a small model's context window", async () => {
    const paths = ["a-lock.json", "src/payment.ts", "tests/payment.test.ts"];
    const patch = paths
      .map(
        (path, index) =>
          `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1 @@\n+evidence-${String(index)}\n${"+dependency change\n".repeat(index === 0 ? 9000 : 2)}`,
      )
      .join("\n");
    let request: GatewayCallRequest | undefined;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths, patch }),
      }),
    });
    const result = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: {
          ...DRAFT_GATEWAY_CONFIG,
          capabilities: [{ ...DRAFT_MODEL_CAPABILITY, contextWindow: 8192 }],
        },
        modelPortFactory: () =>
          draftModelPort((input) => {
            request = input;
            return draftResponse({
              subject: "fix: update payment handling",
              body: "Update payment handling and its regression tests.",
            });
          }),
      }),
    );
    expect(result.status).toBe(200);
    const prompt = JSON.stringify(request?.messages);
    for (let index = 0; index < paths.length; index += 1)
      expect(prompt).toContain(`evidence-${String(index)}`);
    expect(request).toBeDefined();
    expect(
      countGatewayPromptTokens({ messages: request?.messages ?? [] }) +
        (request?.maxOutputTokens ?? 0),
    ).toBeLessThan(8192);
  });

  it("repairs a malformed completed answer once and emits a canonical message", async () => {
    let calls = 0;
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });
    const result = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () =>
          draftModelPort(() => {
            calls += 1;
            return calls === 1
              ? draftResponse({ subject: "", body: "Rejected draft." })
              : draftResponse({
                  subject: "fix: stabilize payment handling",
                  body: "* Handle missing values.  \r\n\r\n• Add regression coverage.",
                });
          }),
      }),
    );
    expect(result.status).toBe(200);
    expect(calls).toBe(2);
    expect(result.body).toMatchObject({
      suggestedMessage: [
        "fix: stabilize payment handling",
        "",
        "- Handle missing values.",
        "- Add regression coverage.",
        "",
        "🤖 Generated with [Keiko](https://github.com/oscharko-dev/Keiko)",
      ].join("\n"),
    });
  });
});

describe("commit draft repeatability boundaries", () => {
  function fixedDraftHandler(): ReturnType<typeof createHandleCommitDraft> {
    return createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
          }),
      }),
    });
  }

  it("coalesces concurrent requests without cancelling another caller", async () => {
    const respond = vi.fn(() =>
      draftResponse({ subject: "fix: handle missing values", body: "Handle missing values." }),
    );
    const dependencies = deps({
      config: DRAFT_GATEWAY_CONFIG,
      modelPortFactory: () => draftModelPort(respond),
    });
    const handler = fixedDraftHandler();
    const results = await Promise.all(
      Array.from({ length: 4 }, () =>
        handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies),
      ),
    );
    expect(respond).toHaveBeenCalledOnce();
    for (const result of results) expect(result.body).toEqual(results[0]?.body);
  });

  it("does not reuse drafts after instructions or provider configuration change", async () => {
    const respond = vi.fn(() =>
      draftResponse({ subject: "fix: handle missing values", body: "Handle missing values." }),
    );
    let config = DRAFT_GATEWAY_CONFIG;
    const dependencies = deps({ config, modelPortFactory: () => draftModelPort(respond) });
    const handler = fixedDraftHandler();
    await handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);
    await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId, instruction: "Emphasize the reason." }),
      dependencies,
    );
    config = {
      ...config,
      providers: config.providers.map((provider) => ({ ...provider, timeoutMs: 2000 })),
    };
    Object.assign(dependencies, { config });
    await handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);
    expect(respond).toHaveBeenCalledTimes(3);
  });

  it("retries an exhausted reasoning answer with room for content, within the declared window", async () => {
    const allowances: number[] = [];
    const dependencies = deps({
      config: {
        ...DRAFT_GATEWAY_CONFIG,
        capabilities: [{ ...DRAFT_MODEL_CAPABILITY, maxOutputTokens: 0 }],
      },
      modelPortFactory: () =>
        draftModelPort((request) => {
          allowances.push(request.maxOutputTokens ?? 0);
          const response = draftResponse({
            subject: "fix: handle missing values",
            body: "Handle missing values.",
          });
          return allowances.length === 1 ? { ...response, finishReason: "length" } : response;
        }),
    });
    const result = await fixedDraftHandler()(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      dependencies,
    );
    expect(result.status).toBe(200);
    expect(allowances).toHaveLength(2);
    expect(allowances[1]).toBeGreaterThan(allowances[0] ?? 0);
  });

  it("generates and reuses a repaired draft through a real OpenAI-compatible streaming adapter", async () => {
    const config: GatewayConfig = {
      ...DRAFT_GATEWAY_CONFIG,
      capabilities: [{ ...DRAFT_MODEL_CAPABILITY, structuredOutput: false, streaming: true }],
    };
    let calls = 0;
    const gateway = new Gateway(config, {
      fetchImpl: (_url, init): Promise<Response> => {
        calls += 1;
        if (typeof init?.body !== "string") throw new TypeError("expected a JSON request body");
        const wire = JSON.parse(init.body) as {
          stream: boolean;
          temperature: number;
          response_format?: unknown;
        };
        expect(wire).toMatchObject({ stream: true, temperature: 0 });
        expect(wire.response_format).toBeUndefined();
        const content =
          calls === 1
            ? "not a JSON draft"
            : JSON.stringify({
                subject: "fix: handle missing values",
                body: "* Handle missing values.\n* Add regression tests.",
              });
        const data = { choices: [{ index: 0, delta: { content }, finish_reason: "stop" }] };
        return Promise.resolve(
          new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, {
            headers: { "content-type": "text/event-stream" },
          }),
        );
      },
    });
    const dependencies = deps({
      config,
      modelPortFactory: () => ({
        call: (request, cancellationSignal): Promise<NormalizedResponse> =>
          gateway.chat({ ...request, cancellationSignal }),
      }),
    });
    const handler = fixedDraftHandler();
    const first = await handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);
    expect(first.status).toBe(200);
    expect((first.body as GitDeliveryCommitDraftBody).suggestedMessage).toContain(
      "- Handle missing values.\n- Add regression tests.",
    );
    expect(
      (await handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies)).body,
    ).toEqual(first.body);
    expect(calls).toBe(2);
  });

  // #3873 (F23): the draft borrows the coding-workbench latency profile for its timeout floors, and
  // used to receive the model's reasoning with it (`reasoningDisposition=forwarded` on its completion
  // line). Through the real gateway and adapter, a reasoning model's draft now carries no reasoning:
  // the gateway parses and counts it, and discards it, as it does on every surface but the coding turn.
  it("discards the model's reasoning on a commit draft that borrows the coding-workbench latency profile", async () => {
    const config: GatewayConfig = {
      ...DRAFT_GATEWAY_CONFIG,
      capabilities: [{ ...DRAFT_MODEL_CAPABILITY, structuredOutput: false, streaming: true }],
    };
    const lines: {
      readonly op: string;
      readonly extra?: Readonly<Record<string, unknown>> | undefined;
    }[] = [];
    const answers: NormalizedResponse[] = [];
    const draft = JSON.stringify({ subject: "fix: handle missing values", body: "Handle values." });
    const frame = (delta: Record<string, unknown>, finishReason?: string): string =>
      `data: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta,
            ...(finishReason === undefined ? {} : { finish_reason: finishReason }),
          },
        ],
      })}\n\n`;
    const gateway = new Gateway(config, {
      fetchImpl: (): Promise<Response> =>
        Promise.resolve(
          new Response(
            frame({ reasoning_content: "private draft reasoning" }) +
              frame({ content: draft }, "stop") +
              "data: [DONE]\n\n",
            { headers: { "content-type": "text/event-stream" } },
          ),
        ),
      log: { write: (event): void => void lines.push({ op: event.op, extra: event.extra }) },
    });
    const dependencies = deps({
      config,
      modelPortFactory: () => ({
        call: async (request, cancellationSignal): Promise<NormalizedResponse> => {
          const answer = await gateway.chat({ ...request, cancellationSignal });
          answers.push(answer);
          return answer;
        },
      }),
    });

    const result = await fixedDraftHandler()(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      dependencies,
    );

    expect(result.status).toBe(200);
    expect(answers).toHaveLength(1);
    expect(answers[0]).not.toHaveProperty("reasoning");
    expect(answers[0]?.usage.reasoningBytes).toBeGreaterThan(0);
    expect(lines.find((line) => line.op === "gateway.chat.completed")?.extra).toMatchObject({
      reasoningDisposition: "discarded",
    });
    expect(JSON.stringify(lines)).not.toContain("private draft reasoning");
    expect(JSON.stringify(result.body)).not.toContain("private draft reasoning");
  });

  it("records reuse and prompt bounds without recording customer content", async () => {
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/private.ts b/private.ts\n+customer-private-content",
          }),
      }),
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
    });
    const dependencies = deps({
      config: DRAFT_GATEWAY_CONFIG,
      modelPortFactory: () =>
        draftModelPort(() =>
          draftResponse({ subject: "fix: handle missing values", body: "Handle missing values." }),
        ),
    });
    for (let index = 0; index < 2; index += 1) {
      await handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);
    }
    const last = events.at(-1);
    expect(last?.extra).toMatchObject({
      reused: true,
      generationAttempts: 0,
      diffCompacted: false,
    });
    const persisted = expectActivityLogProof(
      "git.commit.draft.completed.emitted-line",
      formatActivityLogProofLine(last ?? {}),
    );
    expect(persisted).toMatchObject({ reused: true, generationAttempts: 0 });
    const completed = events.filter((event) => event.op === "git.commit.draft.completed");
    expect(completed[0]?.extra?.draftKeyDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(completed[1]?.extra?.draftKeyDigest).toBe(completed[0]?.extra?.draftKeyDigest);
    const identity = serverLogProcessIdentity();
    const lines = events.map((event, index) =>
      formatRegisteredServerLogLine(event, new Date(), {
        ...identity,
        seq: index + 1,
      }),
    );
    const report = analyzeLogText(lines.join(""));
    expect(report.sufficiency).toMatchObject({ status: "complete", reasons: [] });
    expect(JSON.stringify(events)).not.toContain("customer-private-content");
    expect(JSON.stringify(events)).not.toContain("private.ts");
  });
});

describe("commit execute — message policy gate + no-bypass (AC2/AC4/AC5)", () => {
  it("blocks a policy-violating message BEFORE the kernel and never commits (AC2)", async () => {
    const adapter = recordingAdapter();
    const handler = createHandleCommitExecute({
      execution: seams({ adapterFactory: () => adapter.adapter }),
    });
    const res = await handler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "broken commit message" }),
      deps(),
    );
    expect(res.status).toBe(200);
    const body = res.body as { status: string; blockReason?: string; messageViolations?: string[] };
    expect(body.status).toBe("blocked");
    expect(body.blockReason).toBe("message-policy");
    expect(body.messageViolations).toContain("missing-conventional-prefix");
    expect(adapter.calls()).toEqual([]); // nothing executed
  });

  it("refuses to commit staged content with an unresolved conflict marker, executing NOTHING (issue #4: silently-committed markers)", async () => {
    const adapter = recordingAdapter();
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        conflictMarkerReader: () => Promise.resolve(1),
      }),
    });
    const res = await handler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat(ui): add governed flow" }),
      deps(),
    );
    expect(res.status).toBe(200);
    const body = res.body as {
      status: string;
      blockReason?: string;
      conflictMarkerFileCount?: number;
    };
    expect(body.status).toBe("blocked");
    expect(body.blockReason).toBe("unresolved-conflict-markers");
    expect(body.conflictMarkerFileCount).toBe(1);
    // Before this fix, nothing checked staged CONTENT for leftover markers: a valid conventional
    // message + a mergeable-looking snapshot would have driven the commit adapter unconditionally,
    // baking the literal marker lines into history. Proves it now executes nothing instead.
    expect(adapter.calls()).toEqual([]);
  });

  it("fails closed (409) when the conflict-marker read itself cannot be completed", async () => {
    const adapter = recordingAdapter();
    const records: ServerDiagnosticRecord[] = [];
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        conflictMarkerReader: () => Promise.reject(new Error("not a git repository")),
      }),
    });
    const res = await handler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat(ui): add governed flow" }),
      deps({
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
      }),
    );
    expect(res.status).toBe(409);
    expect(adapter.calls()).toEqual([]);
    expect(records).toEqual([
      expect.objectContaining({
        correlationId: UNKNOWN_CORRELATION_ID,
        operation: "git.commit.execute.conflict-scan",
        source: "git-delivery.commit-routes",
        errorClass: "Error",
      }),
    ]);
  });

  it("executes a valid conventional commit and records evidence (AC4)", async () => {
    const adapter = recordingAdapter();
    const cap = capturingEvidenceStore();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const handler = createHandleCommitExecute({
      execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }),
    });
    const message = "feat(ui): add governed flow";
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps({ evidenceStore: cap.store }),
    );
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["commit"]);
    expect(cap.count()).toBe(1);
  });

  // #3386: proves the mandatory-approval check runs before the message-policy/conflict/branch
  // guards but AFTER those, the kernel's OWN preflight/policy still runs unbypassed — a granted
  // approval is not itself authority to skip preflight, policy, or branch protection.
  it("cannot bypass the kernel: a valid message is still policy-blocked, executing nothing (AC5)", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        policyPacks: { repoPack: BLOCK_ALL_PACK },
        approvalStore,
      }),
    });
    const message = "feat(ui): add governed flow";
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("blocked");
    expect((res.body as { policyOutcome: string }).policyOutcome).toBe("blocked");
    expect(adapter.calls()).toEqual([]);
  });

  it("cannot bypass preflight: nothing staged blocks the commit (AC5)", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        snapshotReader: () => Promise.resolve({ ...SNAPSHOT, stagedFileCount: 0 }),
        approvalStore,
      }),
    });
    const message = "feat(ui): add governed flow";
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("blocked");
    expect((res.body as { preflightFindingCodes?: string[] }).preflightFindingCodes).toContain(
      "nothing-staged-to-commit",
    );
    expect(adapter.calls()).toEqual([]);
  });

  it("blocks direct commits to dev under the default local policy", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        snapshotReader: () => Promise.resolve({ ...SNAPSHOT, currentBranchName: "dev" }),
        policyPacks: undefined,
        approvalStore,
      }),
    });
    const message = "chore: update staged changes";
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("blocked");
    expect((res.body as { blockReason?: string }).blockReason).toBe("protected-branch");
    expect(adapter.calls()).toEqual([]);
  });

  // #3386: previously "honoured" `{ required: false }` — a request-supplied claim of NO approval —
  // as sufficient to commit. That was exactly the unapproved-commit bypass this change closes: an
  // active run's commit now requires an actually consumed, server-issued claim, never a
  // browser-asserted "not required".
  it("commits with allowEmpty once a real server-issued claim is consumed", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const handler = createHandleCommitExecute({
      execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }),
    });
    const message = "chore: empty";
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        allowEmpty: true,
        approval: issueCommitApproval(approvalStore, message, true),
      }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["commit"]);
  });

  // Pins the actual bypass this change closes (#3386, ADR-0138 D2): an accepted autonomous-delivery
  // run plus a direct HTTP commit carrying no approval at all must NOT commit. Before this change,
  // BOTH an entirely absent `approval` field and an explicit `{ required: false }` executed
  // unconditionally.
  it.each([
    ["an absent approval field", undefined],
    ["an explicit { required: false }", { required: false }],
  ] as const)(
    "does not commit an accepted run's direct HTTP request that carries %s",
    async (_label, approval) => {
      const adapter = recordingAdapter();
      const handler = createHandleCommitExecute({
        execution: seams({ adapterFactory: () => adapter.adapter }),
      });
      const res = await handler(
        ctxFor(EXECUTE, {
          schemaVersion: "1",
          projectId,
          message: "chore: empty",
          allowEmpty: true,
          ...(approval === undefined ? {} : { approval }),
        }),
        deps(),
      );
      expect((res.body as { status: string }).status).toBe("approval-required");
      expect(adapter.calls()).toEqual([]);
    },
  );

  it("holds for approval when the trusted pack is approval-gated", async () => {
    const adapter = recordingAdapter();
    const approvalGated: GitDeliveryRepoPolicyPack = {
      schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
      repoId: "repo",
      rules: [{ actionKind: "commit", decision: "approval-gated", requiredApprovers: ["lead"] }],
      defaultRule: { decision: "blocked" },
    };
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        policyPacks: { repoPack: approvalGated },
      }),
    });
    const res = await handler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat(ui): add flow" }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("approval-required");
    expect(adapter.calls()).toEqual([]);
  });

  // What this pins is BINDING integrity: a claim is redeemable only if its recorded binding
  // (project + operation + command) matches the request. The approver IDENTITY is a separate
  // concern, gated by KEIKO-0147 and pinned by the test below — so this rule uses
  // `requiredApprovers: []`, which ADR-0080 D5 defines as "at least one approver of any
  // identity". Previously it named `["lead"]` while the store minted `u-1`, which only passed
  // because nothing checked membership.
  it("executes an approval-gated commit only with a matching server-issued claim", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approvalGated: GitDeliveryRepoPolicyPack = {
      schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
      repoId: "repo",
      rules: [{ actionKind: "commit", decision: "approval-gated", requiredApprovers: [] }],
      defaultRule: { decision: "blocked" },
    };
    const message = "feat(ui): add flow";
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        policyPacks: { repoPack: approvalGated },
        approvalStore,
      }),
    });
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["commit"]);
  });

  // KEIKO-0147: a valid, correctly-bound, server-issued claim is still not authority when the
  // pack names a required-approver set the granting identity is not in. This is fail-closed by
  // design: Keiko mints every claim as the single local principal (`GIT_DELIVERY_LOCAL_OPERATOR_ID`
  // — approvalStore.ts), so a pack naming any other approver describes an authority this product
  // cannot produce, and blocking says so instead of silently proceeding over a policy it did not
  // satisfy. `requiredApprovers: []` remains "any identity" per ADR-0080 D5 (pinned above).
  it("blocks an approval-gated commit when the claim's approver is not in requiredApprovers", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const message = "feat(ui): add flow";
    const namedApprover: GitDeliveryRepoPolicyPack = {
      schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
      repoId: "repo",
      // The store's helper mints `u-1`; this pack demands `lead`, which it can never be.
      rules: [{ actionKind: "commit", decision: "approval-gated", requiredApprovers: ["lead"] }],
      defaultRule: { decision: "blocked" },
    };
    const handler = createHandleCommitExecute({
      execution: seams({
        adapterFactory: () => adapter.adapter,
        policyPacks: { repoPack: namedApprover },
        approvalStore,
      }),
    });
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps(),
    );
    expect((res.body as { status: string }).status).toBe("blocked");
    expect(adapter.calls()).toEqual([]);
  });

  it("rejects a forged browser-supplied approval object before commit execution", async () => {
    const adapter = recordingAdapter();
    const handler = createHandleCommitExecute({
      execution: seams({ adapterFactory: () => adapter.adapter }),
    });
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message: "feat(ui): add flow",
        approval: {
          required: true,
          approvalTokenHash: "a".repeat(64),
          approvedByUserId: "u-1",
          approvedAtMs: 1_700_000_000_000,
        },
      }),
      deps(),
    );
    expect(res.status).toBe(400);
    expect(adapter.calls()).toEqual([]);
  });

  it("returns 409 worktree-unavailable when the live snapshot cannot be read", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const handler = createHandleCommitExecute({
      execution: seams({
        snapshotReader: () => Promise.reject(new Error("not a git repo")),
        approvalStore,
      }),
    });
    const message = "feat(ui): add flow";
    const res = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: issueCommitApproval(approvalStore, message),
      }),
      deps({
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
      }),
    );
    expect(res.status).toBe(409);
    expect(records).toEqual([
      expect.objectContaining({
        correlationId: UNKNOWN_CORRELATION_ID,
        operation: "git.commit.execute.mutation",
        source: "git-delivery.commit-routes",
        errorClass: "Error",
      }),
    ]);
  });

  it("rejects a malformed approval and an oversized/invalid body", async () => {
    const handler = createHandleCommitExecute({ execution: seams() });
    const bad = await handler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message: "feat: x",
        approval: { required: "yes" },
      }),
      deps(),
    );
    expect(bad.status).toBe(400);
  });
});

describe("commit approve (mints the approval execute consumes) — #3386, ADR-0138 D2", () => {
  it("preserves the same one-use approval when a Workbench temporarily owns the checkout", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const execution = seams({ adapterFactory: () => adapter.adapter, approvalStore });
    const message = "feat(ui): add governed flow";
    const checkout = createCodingRunAdmission();
    const reserve = (workspaceRoot: string): (() => void) | undefined =>
      checkout.reserveBranchChange({
        workspaceRoot: realpathSync(workspaceRoot),
        runId: "test-run",
      });
    const requestDeps = deps({ reserveCodingCheckoutMutation: reserve });
    const request = { schemaVersion: "1", projectId, message };
    const approve = createHandleCommitApprove({ execution });
    const approved = await approve(ctxFor(EXECUTE, request), requestDeps);
    expect(approved.status).toBe(200);
    const { approval } = approved.body as GitDeliveryCommitApproveResponseBody;
    const execute = createHandleCommitExecute({ execution });
    const commit = (): Promise<RouteResult> =>
      execute(ctxFor(EXECUTE, { ...request, approval }), requestDeps);

    const release = checkout.reserveBranchChange({
      workspaceRoot: realpathSync(projectId),
      runId: "peer-run",
    });
    if (release === undefined) throw new Error("Expected the peer to own the checkout");
    try {
      expect(await commit()).toMatchObject({
        status: 200,
        body: { status: "blocked", blockReason: "authority-denied" },
      });
      expect(adapter.calls()).toEqual([]);
    } finally {
      release();
    }

    expect(await commit()).toMatchObject({ status: 200, body: { status: "succeeded" } });
    expect(await commit()).toMatchObject({ status: 400 });
    expect(adapter.calls()).toEqual(["commit"]);
  });

  // Before this route existed, MINTABLE_ACTION_KINDS excluded "commit" and no HTTP surface could
  // ever satisfy a commit's approval requirement — mirrors mergeRoutes.test.ts's own "previously
  // unreachable" framing for the identical gap on merge.
  it("mints a claim that execute accepts for the exact same commit, letting an approval-required commit proceed", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approveHandler = createHandleCommitApprove({
      execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }),
    });
    const message = "feat(ui): add governed flow";
    const approveRes = await approveHandler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message }),
      deps(),
    );
    expect(approveRes.status).toBe(200);
    const approveBody = approveRes.body as GitDeliveryCommitApproveResponseBody;
    expect(approveBody.approval.approvalId).toBeTruthy();
    expect(approveBody.approval.approvalToken).toBeTruthy();
    expect(new Date(approveBody.expiresAt).getTime()).toBeGreaterThan(1_700_000_000_000);

    const executeHandler = createHandleCommitExecute({
      execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }),
    });
    const executeRes = await executeHandler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message,
        approval: approveBody.approval,
      }),
      deps(),
    );
    expect((executeRes.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["commit"]);
  });

  it("mints a claim redeemable only for the exact message it was issued against", async () => {
    const adapter = recordingAdapter();
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const approveHandler = createHandleCommitApprove({ execution: seams({ approvalStore }) });
    const approveRes = await approveHandler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat(ui): add flow" }),
      deps(),
    );
    const approveBody = approveRes.body as GitDeliveryCommitApproveResponseBody;

    const executeHandler = createHandleCommitExecute({
      execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }),
    });
    const executeRes = await executeHandler(
      ctxFor(EXECUTE, {
        schemaVersion: "1",
        projectId,
        message: "feat(ui): a different message entirely",
        approval: approveBody.approval,
      }),
      deps(),
    );
    expect(executeRes.status).toBe(400);
    expect(adapter.calls()).toEqual([]);
  });

  it("404s for an unknown project instead of minting an approval", async () => {
    const approveHandler = createHandleCommitApprove({ execution: seams() });
    const res = await approveHandler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId: "/no/such/project", message: "feat: x" }),
      deps(),
    );
    expect(res.status).toBe(404);
  });

  it("denies the mint itself when no accepted run authority is active", async () => {
    const approveHandler = createHandleCommitApprove({ execution: seams() });
    const res = await approveHandler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat: x" }),
      deps({ gitDeliveryAuthority: { current: () => undefined } }),
    );
    expect(res.status).toBe(403);
  });

  it("admits a user-initiated Git widget commit without accepted run authority", async () => {
    const adapter = recordingAdapter();
    const events: ServerLogEvent[] = [];
    const approvalStore = createInMemoryGitDeliveryApprovalStore();
    const localUserDeps = deps({ gitDeliveryAuthority: { current: () => undefined } });
    const execution = seams({
      adapterFactory: () => adapter.adapter,
      approvalStore,
      activityLog: { write: (event) => events.push(event) },
    });
    const message = [
      "chore: update generated commit footer",
      "",
      "Update the staged commit draft handling.",
      "",
      "🤖 Generated with [Keiko](https://github.com/oscharko-dev/Keiko)",
    ].join("\n");
    const request = { schemaVersion: "1", projectId, message, userInitiated: true } as const;
    const approveHandler = createHandleCommitApprove({ execution });
    const approveRes = await approveHandler(ctxFor(EXECUTE, request), localUserDeps);
    expect(approveRes.status).toBe(200);
    const approval = (approveRes.body as GitDeliveryCommitApproveResponseBody).approval;

    const executeHandler = createHandleCommitExecute({ execution });
    const executeRes = await executeHandler(
      ctxFor(EXECUTE, { ...request, approval }),
      localUserDeps,
    );

    expect((executeRes.body as { status: string }).status).toBe("succeeded");
    expect(adapter.calls()).toEqual(["commit"]);
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          op: "git.delivery.authority.admitted",
          extra: {
            completeness: "complete",
            loss: "none",
            operation: "commit",
            phase: "admission",
            source: "local-user",
          },
        }),
        expect.objectContaining({
          op: "git.delivery.commit.approval.minted",
          extra: {
            completeness: "complete",
            loss: "none",
            operation: "commit",
            runId: "local-user-git-widget",
          },
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toContain("generated commit footer");
  });

  it("keeps managed task worktrees bound to run authority for user-initiated commits", async () => {
    const managed = managedWorkspaceDeps();
    const adapter = recordingAdapter();
    try {
      const approveHandler = createHandleCommitApprove({
        execution: seams({ adapterFactory: () => adapter.adapter }),
      });
      const res = await approveHandler(
        ctxFor(EXECUTE, {
          schemaVersion: "1",
          projectId: managed.instance.managedWorktreePath,
          message: "feat(ui): add flow",
          userInitiated: true,
        }),
        deps({ ...managed.override, gitDeliveryAuthority: { current: () => undefined } }),
      );
      expect(res.status).toBe(403);
      expect(adapter.calls()).toEqual([]);
    } finally {
      managed.cleanup();
    }
  });
});

// Final-audit F2/#3390 (ADR-0138 D2): before this fix, the coarse admission gate hard-denied both
// commit/approve and commit/execute with "approval-required" below `autonomous-delivery` and no
// production path ever redeemed it — a governed-assist or supervised-coding commit was permanently
// unreachable regardless of the approval this exact describe block already proves works at
// `autonomous-delivery`. FAILING BEFORE THE FIX: `approveHandler` returned 403
// GIT_DELIVERY_AUTHORITY_DENIED at the `gitDeliveryAuthorityGate` call inside
// `createHandleCommitApprove`, never reaching `store.issue()`.
describe("commit approve + execute reachable regardless of mode — final-audit F2/#3390", () => {
  it.each(["governed-assist", "supervised-coding"] as const)(
    "mints and consumes a commit approval end to end at %s",
    async (mode) => {
      const adapter = recordingAdapter();
      const approvalStore = createInMemoryGitDeliveryApprovalStore();
      const modeDeps = deps({
        gitDeliveryAuthority: permittedGitDeliveryAuthority(
          () => projectId,
          () => projectId,
          mode,
        ),
      });
      const message = "feat(ui): add governed flow";
      const approveHandler = createHandleCommitApprove({
        execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }),
      });
      const approveRes = await approveHandler(
        ctxFor(EXECUTE, { schemaVersion: "1", projectId, message }),
        modeDeps,
      );
      expect(approveRes.status).toBe(200);
      const approveBody = approveRes.body as GitDeliveryCommitApproveResponseBody;

      const executeHandler = createHandleCommitExecute({
        execution: seams({ adapterFactory: () => adapter.adapter, approvalStore }),
      });
      const executeRes = await executeHandler(
        ctxFor(EXECUTE, {
          schemaVersion: "1",
          projectId,
          message,
          approval: approveBody.approval,
        }),
        modeDeps,
      );
      expect((executeRes.body as { status: string }).status).toBe("succeeded");
      expect(adapter.calls()).toEqual(["commit"]);
    },
  );

  it.each(["governed-assist", "supervised-coding"] as const)(
    "still returns approval-required (never mode-denied) at %s when execute carries no approval",
    async (mode) => {
      const modeDeps = deps({
        gitDeliveryAuthority: permittedGitDeliveryAuthority(
          () => projectId,
          () => projectId,
          mode,
        ),
      });
      const executeHandler = createHandleCommitExecute({ execution: seams() });
      const executeRes = await executeHandler(
        ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat(ui): add flow" }),
        modeDeps,
      );
      expect(executeRes.status).toBe(200);
      expect(executeRes.body).toMatchObject({ status: "approval-required", actionKind: "commit" });
    },
  );
});

describe("commit approval evidence — body-free activity-log lines (#3386)", () => {
  it("logs a body-free line when the mint issues a claim", async () => {
    const events: ServerLogEvent[] = [];
    const approveHandler = createHandleCommitApprove({
      execution: seams({ activityLog: { write: (event) => events.push(event) } }),
    });
    await approveHandler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat(ui): add flow" }),
      deps(),
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "security",
          op: "git.delivery.commit.approval.minted",
          status: 200,
          extra: {
            completeness: "complete",
            loss: "none",
            operation: "commit",
            runId: "test-run",
          },
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toContain("feat(ui): add flow");
  });

  it("logs a body-free line when an active run's commit is refused for lacking a consumed approval", async () => {
    const events: ServerLogEvent[] = [];
    const handler = createHandleCommitExecute({
      execution: seams({ activityLog: { write: (event) => events.push(event) } }),
    });
    await handler(
      ctxFor(EXECUTE, { schemaVersion: "1", projectId, message: "feat(ui): add flow" }),
      deps(),
    );
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          category: "security",
          op: "git.delivery.commit.approval.required",
          status: 200,
          extra: {
            completeness: "complete",
            loss: "none",
            operation: "commit",
            runId: "test-run",
          },
        }),
      ]),
    );
    expect(JSON.stringify(events)).not.toContain("feat(ui): add flow");
  });
});

describe("commit preview — default draft, policy block, and worktree failure", () => {
  it("reports a protected-branch block for a default dev-branch commit preview", async () => {
    const handler = createHandleCommitPreview({
      execution: seams({
        snapshotReader: () => Promise.resolve({ ...SNAPSHOT, currentBranchName: "dev" }),
        policyPacks: undefined,
      }),
    });
    const res = await handler(
      ctxFor(PREVIEW, {
        schemaVersion: "1",
        projectId,
        messageDraft: "chore: update staged changes",
      }),
      deps(),
    );
    const body = res.body as GitDeliveryCommitPreviewBody;
    expect(body.policyOutcome).toBe("blocked");
    expect(body.policyBlockReason).toBe("protected-branch");
    expect(body.messageValidation.ok).toBe(true);
  });

  it("defaults an absent messageDraft to empty and reports a policy block reason", async () => {
    const handler = createHandleCommitPreview({
      execution: seams({ policyPacks: { repoPack: BLOCK_ALL_PACK } }),
    });
    const res = await handler(ctxFor(PREVIEW, { schemaVersion: "1", projectId }), deps());
    const body = res.body as GitDeliveryCommitPreviewBody & { policyBlockReason?: string };
    expect(body.policyOutcome).toBe("blocked");
    expect(body.policyBlockReason).toBeDefined();
    expect(body.messageValidation.ok).toBe(false); // empty draft → empty-subject
  });

  it("returns 409 when the worktree cannot be read", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const handler = createHandleCommitPreview({
      execution: seams({ snapshotReader: () => Promise.reject(new Error("not a git repo")) }),
    });
    const res = await handler(
      {
        ...ctxFor(PREVIEW, { schemaVersion: "1", projectId, messageDraft: "feat: x" }),
        correlationId: "123e4567-e89b-12d3-a456-426614174000",
      },
      deps({
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
      }),
    );
    expect(res.status).toBe(409);
    expect(records).toEqual([
      expect.objectContaining({
        correlationId: "123e4567-e89b-12d3-a456-426614174000",
        operation: "git.commit.preview.worktree",
        source: "git-delivery.commit-routes",
        errorClass: "Error",
      }),
    ]);
  });

  it("degrades branch-protection inspection visibly and records the failure", async () => {
    const records: ServerDiagnosticRecord[] = [];
    const handler = createHandleCommitPreview({
      execution: seams({
        branchProtectionReader: () => Promise.reject(new Error("provider unavailable")),
      }),
    });
    const res = await handler(
      {
        ...ctxFor(PREVIEW, { schemaVersion: "1", projectId }),
        correlationId: "123e4567-e89b-12d3-a456-426614174001",
      },
      deps({
        diagnostics: {
          record: (record): void => {
            records.push(record);
          },
        },
      }),
    );

    expect(res.status).toBe(200);
    expect((res.body as GitDeliveryCommitPreviewBody).signatureRequirement).toBe("unavailable");
    expect(records).toEqual([
      expect.objectContaining({
        correlationId: "123e4567-e89b-12d3-a456-426614174001",
        operation: "git.commit.preview.branch-protection",
        source: "git-delivery.commit-routes",
        errorClass: "Error",
      }),
    ]);
  });
});

it("generates a commit draft with the gateway's provider-only capability fallback", async () => {
  const handler = createHandleCommitDraft({
    execution: seams({
      stagedDraftReader: () =>
        Promise.resolve({
          paths: DEFAULT_STAGED_PATHS,
          patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
        }),
    }),
  });
  const call = vi.fn(() =>
    draftResponse({ subject: "fix: handle missing values", body: "Handle missing values." }),
  );
  const result = await handler(
    ctxFor(DRAFT, { schemaVersion: "1", projectId }),
    deps({
      config: { ...DRAFT_GATEWAY_CONFIG, capabilities: undefined },
      modelPortFactory: () => draftModelPort(call),
    }),
  );
  expect(result.status).toBe(200);
  expect(call).toHaveBeenCalledOnce();
});

it.each(["single-file", "many-files"])(
  "reports zero model attempts when the %s minimum exceeds context",
  async (shape) => {
    const patch =
      shape === "single-file"
        ? "diff --git a/src/a.ts b/src/a.ts\n+change"
        : Array.from(
            { length: 800 },
            (_, index) =>
              `diff --git a/file${String(index)} b/file${String(index)}\n+${"change".repeat(100)}`,
          ).join("\n");
    const preparation = captureDraftPreparation();
    const events: ServerLogEvent[] = [];
    const call = vi.fn(() =>
      draftResponse({ subject: "fix: handle missing values", body: "Handle missing values." }),
    );
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () => Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch: patch }),
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
      }),
    });
    const result = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: {
          ...DRAFT_GATEWAY_CONFIG,
          capabilities: [
            { ...DRAFT_MODEL_CAPABILITY, contextWindow: shape === "single-file" ? 16 : 8192 },
          ],
        },
        modelPortFactory: () => draftModelPort(call),
      }),
    );
    expect(result.status).toBe(422);
    expect(call).not.toHaveBeenCalled();
    expect(preparation().request).toBeUndefined();
    expect(preparation().diffCompacted).toBe(shape === "many-files");
    expect(preparation().promptTokens).toBeGreaterThan(preparation().maxPromptTokens);
    expect(events.find((event) => event.op === "git.commit.draft.completed")).toMatchObject({
      extra: {
        generationAttempts: 0,
        promptTokens: preparation().promptTokens,
        maxPromptTokens: preparation().maxPromptTokens,
        diffCompacted: preparation().diffCompacted,
      },
    });
  },
);

it("accepts a generated DCO signoff under the configured message policy", async () => {
  const call = vi.fn(() =>
    draftResponse({
      subject: "fix: handle missing values",
      body: "Handle missing values.\n\nSigned-off-by: Dev <dev@example.invalid>",
    }),
  );
  const handler = createHandleCommitDraft({
    messagePolicy: { ...KEIKO_DEFAULT_COMMIT_MESSAGE_POLICY, requireSignoff: true },
    execution: seams({
      stagedDraftReader: () =>
        Promise.resolve({
          paths: DEFAULT_STAGED_PATHS,
          patch: "diff --git a/src/a.ts b/src/a.ts\n+change",
        }),
    }),
  });
  const result = await handler(
    ctxFor(DRAFT, { schemaVersion: "1", projectId }),
    deps({ config: DRAFT_GATEWAY_CONFIG, modelPortFactory: () => draftModelPort(call) }),
  );
  expect(result.status).toBe(200);
  expect(call).toHaveBeenCalledOnce();
  expect(result.body).toHaveProperty(
    "suggestedMessage",
    expect.stringContaining("\nSigned-off-by: Dev <dev@example.invalid>"),
  );
});

async function smallestDraftContextWindow(): Promise<number> {
  const handler = createHandleCommitDraft({
    execution: seams({
      stagedDraftReader: () =>
        Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch: "diff --git a/a b/a" }),
    }),
  });
  let low = 1;
  let high = 8192;
  while (low < high) {
    const contextWindow = Math.floor((low + high) / 2);
    const result = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({
        config: {
          ...DRAFT_GATEWAY_CONFIG,
          capabilities: [{ ...DRAFT_MODEL_CAPABILITY, contextWindow }],
        },
        modelPortFactory: () =>
          draftModelPort(() =>
            draftResponse({ subject: "fix: update behavior", body: "Update behavior." }),
          ),
      }),
    );
    if (result.status === 200) high = contextWindow;
    else low = contextWindow + 1;
  }
  return low;
}

it("preserves the model failure when only its repair prompt exceeds context", async () => {
  // Derive the boundary through the actual route, never a copy of its token-budget formula.
  const contextWindow = await smallestDraftContextWindow();
  const events: ServerLogEvent[] = [];
  const call = vi.fn(() => draftResponse({ subject: "", body: "Unusable draft." }));
  const handler = createHandleCommitDraft({
    execution: seams({
      stagedDraftReader: () =>
        Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch: "diff --git a/a b/a" }),
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
    }),
  });
  const result = await handler(
    ctxFor(DRAFT, { schemaVersion: "1", projectId }),
    deps({
      config: {
        ...DRAFT_GATEWAY_CONFIG,
        capabilities: [{ ...DRAFT_MODEL_CAPABILITY, contextWindow }],
      },
      modelPortFactory: () => draftModelPort(call),
    }),
  );
  expect(call).toHaveBeenCalledOnce();
  expect(result.body).toMatchObject({
    error: { code: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT" },
  });
  expect(events.find((event) => event.op === "git.commit.draft.completed")).toMatchObject({
    extra: { failureCode: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT", generationAttempts: 1 },
  });
  const attempts = events.filter((event) => event.op === "git.commit.draft.attempt.completed");
  expect(attempts).toHaveLength(2);
  const refused = expectActivityLogProof(
    "git.commit.draft.attempt.completed.emitted-line",
    formatActivityLogProofLine(attempts[1] ?? {}),
  );
  expect(refused).toMatchObject({
    attempt: 2,
    generationAttempts: 1,
    failureCode: "GIT_DELIVERY_COMMIT_DRAFT_CONTEXT_TOO_LARGE",
    errorKind: "validation-failed",
  });
  expect(refused).not.toHaveProperty("normalizationVersion");
});

it("starts a queued draft's deadline only after its failed holder releases the mutex", async () => {
  const deadlines: AbortController[] = [];
  const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
    const deadline = new AbortController();
    deadlines.push(deadline);
    return deadline.signal;
  });
  let factories = 0;
  let calls = 0;
  const handler = createHandleCommitDraft({
    execution: seams({
      stagedDraftReader: () =>
        Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch: "diff --git a/a b/a\n+change" }),
    }),
  });
  const dependencies = deps({
    config: DRAFT_GATEWAY_CONFIG,
    modelPortFactory: () => {
      factories += 1;
      return {
        call: (_request, signal): Promise<NormalizedResponse> => {
          calls += 1;
          if (calls > 1)
            return Promise.resolve(
              draftResponse({ subject: "fix: recover draft", body: "Recover draft." }),
            );
          return new Promise((_resolve, reject) => {
            signal.addEventListener(
              "abort",
              () => {
                reject(new TimeoutError("holder timed out"));
              },
              { once: true },
            );
          });
        },
      };
    },
  });
  try {
    const first = handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);
    await vi.waitFor(() => {
      expect(calls).toBe(1);
    });
    const second = handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);
    await vi.waitFor(() => {
      expect(factories).toBe(2);
    });
    const armedWhileQueued = deadlines.length;
    deadlines[0]?.abort(new DOMException("holder deadline", "TimeoutError"));
    expect((await first).status).toBe(504);
    expect((await second).status).toBe(200);
    expect(armedWhileQueued).toBe(1);
    expect(deadlines).toHaveLength(2);
    expect(calls).toBe(2);
  } finally {
    timeout.mockRestore();
  }
});

it.each(["empty-answer", "multiline-subject", "oversized-body"])(
  "rejects and retries %s with an exact attempt count",
  async (failure) => {
    const events: ServerLogEvent[] = [];
    const call = vi.fn(() => {
      if (failure === "empty-answer") throw new ProviderEmptyAnswerError("draft-model");
      return draftResponse({
        subject: failure === "multiline-subject" ? "fix: first\nsecond" : "fix: valid subject",
        body: failure === "oversized-body" ? "x".repeat(12_001) : "Valid body.",
      });
    });
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({ paths: DEFAULT_STAGED_PATHS, patch: "diff --git a/a b/a\n+change" }),
      }),
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
    });
    const result = await handler(
      ctxFor(DRAFT, { schemaVersion: "1", projectId }),
      deps({ config: DRAFT_GATEWAY_CONFIG, modelPortFactory: () => draftModelPort(call) }),
    );
    expect(result.status).toBe(502);
    expect(result.body).toMatchObject({
      error: { code: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT" },
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.commit.draft.completed",
        status: 502,
        extra: expect.objectContaining({
          failureCode: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT",
          generationAttempts: 2,
        }) as unknown,
      }),
    );
  },
);

// Formatting evidence must describe the output on generation and reuse without retaining text.
it.each([
  {
    body: "- Fix parser.\n\nMigration: use v2.\n  Follow these steps.",
    counts: {
      bodyBulletCount: 1,
      trailerCount: 1,
      trailerContinuationCount: 1,
      trailerParagraphBreakCount: 0,
      trailerLikeLineCount: 1,
      referenceTrailerCount: 0,
      breakingTrailerCount: 0,
      normalizationRule: "terminal-trailers",
      normalizationChanged: false,
    },
  },
  {
    body: "* Fix parser.\n\nRefs #123\n\nFurther details.",
    counts: {
      bodyBulletCount: 1,
      trailerCount: 1,
      trailerContinuationCount: 1,
      trailerParagraphBreakCount: 1,
      trailerLikeLineCount: 1,
      referenceTrailerCount: 1,
      breakingTrailerCount: 0,
      normalizationRule: "explicit-trailers",
      normalizationChanged: true,
    },
  },
  {
    body: "* Fix parser.\n\nNote: lexer unchanged.\n\n* Update docs.",
    counts: {
      bodyBulletCount: 3,
      trailerCount: 0,
      trailerContinuationCount: 0,
      trailerParagraphBreakCount: 0,
      trailerLikeLineCount: 1,
      referenceTrailerCount: 0,
      breakingTrailerCount: 0,
      normalizationRule: "body-only",
      normalizationChanged: true,
    },
  },
  {
    body: "- Fix parser.\n\nBREAKING CHANGE: v1 removed.\n  Migration: use v2.",
    counts: {
      bodyBulletCount: 1,
      trailerCount: 1,
      trailerContinuationCount: 1,
      trailerParagraphBreakCount: 0,
      trailerLikeLineCount: 2,
      referenceTrailerCount: 0,
      breakingTrailerCount: 1,
      normalizationRule: "explicit-trailers",
      normalizationChanged: false,
    },
  },
])("persists normalization evidence on generation and reuse: $body", async ({ body, counts }) => {
  const events: ServerLogEvent[] = [];
  const respond = vi.fn(() => draftResponse({ subject: "fix: normalize parser draft", body }));
  const handler = createHandleCommitDraft({
    execution: seams({
      stagedDraftReader: () =>
        Promise.resolve({
          paths: DEFAULT_STAGED_PATHS,
          patch: "diff --git a/a.ts b/a.ts\n+change",
        }),
    }),
    activityLog: {
      write: (event): void => {
        events.push(event);
      },
    },
  });
  const dependencies = deps({
    config: DRAFT_GATEWAY_CONFIG,
    modelPortFactory: () => draftModelPort(respond),
  });
  for (let index = 0; index < 2; index += 1) {
    const result = await handler(ctxFor(DRAFT, { schemaVersion: "1", projectId }), dependencies);
    expect(result.status).toBe(200);
    expect((result.body as GitDeliveryCommitDraftBody).suggestedMessage).toContain(
      commitDraftQuality.canonicalCommitBody(body).body,
    );
  }
  expect(respond).toHaveBeenCalledOnce();
  expect(events.filter((event) => event.op === "git.commit.draft.attempt.completed")).toHaveLength(
    1,
  );
  const completed = events.filter((event) => event.op === "git.commit.draft.completed");
  expect(completed).toHaveLength(2);
  for (const [index, event] of completed.entries()) {
    const persisted = expectActivityLogProof(
      "git.commit.draft.completed.emitted-line",
      formatActivityLogProofLine(event),
    );
    expect(persisted).toMatchObject({
      outcome: "succeeded",
      correlationId: UNKNOWN_CORRELATION_ID,
      normalizationVersion: "1",
      ...counts,
      ...(index === 1 ? { reused: true } : {}),
    });
    expect(JSON.stringify(persisted)).not.toContain("Further details.");
    expect(JSON.stringify(persisted)).not.toContain("Refs #123");
    expect(analyzeLogText(formatActivityLogProofLine(event)).sufficiency.status).toBe("complete");
  }
});

it("retains observed normalization evidence when commit policy rejects the answer", async () => {
  const events: ServerLogEvent[] = [];
  const handler = createHandleCommitDraft({
    execution: seams({
      stagedDraftReader: () =>
        Promise.resolve({
          paths: DEFAULT_STAGED_PATHS,
          patch: "diff --git a/a.ts b/a.ts\n+change",
        }),
    }),
    activityLog: {
      write: (event): void => {
        events.push(event);
      },
    },
  });
  const result = await handler(
    ctxFor(DRAFT, { schemaVersion: "1", projectId }),
    deps({
      config: DRAFT_GATEWAY_CONFIG,
      modelPortFactory: () =>
        draftModelPort(() =>
          draftResponse({
            subject: "missing conventional prefix",
            body: "* Fix parser.\n\nRefs #123\n\nFurther details.",
          }),
        ),
    }),
  );
  expect(result.status).toBe(502);
  const completed = events.find((event) => event.op === "git.commit.draft.completed");
  const persisted = expectActivityLogProof(
    "git.commit.draft.completed.emitted-line",
    formatActivityLogProofLine(completed ?? {}),
  );
  expect(persisted).toMatchObject({
    outcome: "failed",
    failureCode: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT",
    errorKind: "validation-failed",
    normalizationVersion: "1",
    normalizationRule: "explicit-trailers",
    normalizationChanged: true,
    bodyBulletCount: 1,
    trailerCount: 1,
    referenceTrailerCount: 1,
    trailerContinuationCount: 1,
    generationAttempts: 2,
  });
});

it.each(["exhausted", "malformed", "transport", "repaired"] as const)(
  "preserves each attempt's normalization and repair cause when recovery is %s",
  async (recovery) => {
    const events: ServerLogEvent[] = [];
    const correlationId = "123e4567-e89b-12d3-a456-426614174002";
    const firstBody = "* Fix parser.\n\nRefs #123\n\nFurther details.";
    const respond = vi.fn(() => draftResponse({ subject: "invalid prefix", body: firstBody }));
    respond.mockImplementationOnce(() =>
      draftResponse({ subject: "invalid prefix", body: firstBody }),
    );
    respond.mockImplementationOnce(() => {
      if (recovery === "transport") throw new Error("synthetic gateway failure");
      const answer = draftResponse({ subject: "fix: repair parser", body: "- Update parser." });
      if (recovery === "exhausted") return { ...answer, finishReason: "length" };
      if (recovery === "malformed")
        return { ...answer, structuredOutput: null, content: "not json" };
      return answer;
    });
    const handler = createHandleCommitDraft({
      execution: seams({
        stagedDraftReader: () =>
          Promise.resolve({
            paths: DEFAULT_STAGED_PATHS,
            patch: "diff --git a/a.ts b/a.ts\n+change",
          }),
      }),
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
    });
    const result = await handler(
      { ...ctxFor(DRAFT, { schemaVersion: "1", projectId }), correlationId },
      deps({
        config: DRAFT_GATEWAY_CONFIG,
        modelPortFactory: () => draftModelPort(respond),
      }),
    );
    expect(result.status).toBe(
      { repaired: 200, transport: 503, malformed: 502, exhausted: 502 }[recovery],
    );
    expect(respond).toHaveBeenCalledTimes(2);
    const attempts = events.filter((event) => event.op === "git.commit.draft.attempt.completed");
    expect(attempts).toHaveLength(2);
    const lines = attempts.map((event) => formatActivityLogProofLine(event));
    const first = expectActivityLogProof(
      "git.commit.draft.attempt.completed.emitted-line",
      lines[0] ?? "",
    );
    expect(first).toMatchObject({
      attempt: 1,
      outcome: "failed",
      failureCode: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT",
      correlationId,
      errorKind: "validation-failed",
      ...commitDraftQuality.canonicalCommitBody(firstBody).evidence,
    });
    const second = expectActivityLogProof(
      "git.commit.draft.attempt.completed.emitted-line",
      lines[1] ?? "",
    );
    expect(second).toMatchObject({ attempt: 2, correlationId });
    if (recovery === "repaired") {
      expect(second).toMatchObject({
        outcome: "succeeded",
        ...commitDraftQuality.canonicalCommitBody("- Update parser.").evidence,
      });
    } else {
      expect(second).toMatchObject({
        outcome: "failed",
        failureCode: {
          exhausted: "GIT_DELIVERY_COMMIT_DRAFT_OUTPUT_EXHAUSTED",
          malformed: "GIT_DELIVERY_COMMIT_DRAFT_INVALID_OUTPUT",
          transport: "GIT_DELIVERY_COMMIT_DRAFT_FAILED",
        }[recovery],
      });
      expect(second).not.toHaveProperty("normalizationVersion");
    }
    expect(lines.join("\n")).not.toContain("Refs #123");
    const completed = events.find((event) => event.op === "git.commit.draft.completed");
    const timeline = [...lines, formatActivityLogProofLine(completed ?? {})].join("");
    const report = analyzeLogText(timeline);
    expect(report.sufficiency.status, JSON.stringify(report.sufficiency)).toBe("complete");
  },
);

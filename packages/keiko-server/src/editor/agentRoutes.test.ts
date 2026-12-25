import { workbenchEditSessionId } from "@oscharko-dev/keiko-contracts/editor-agent";
import { privateWorkspaceId } from "../coding-runtime/runtimeIdentifiers.js";
import { createCodingRuntimeEditorMutationLeaseCoordinator } from "../coding-runtime/codingRuntimeEditorMutationLeaseCoordinator.js";
import type { EditIdentity } from "../coding-runtime/runtimeEditIdentity.js";
import { runtimeEditIdentity, runtimeEditSession } from "../coding-runtime/runtimeEditIdentity.js";
import { createContainedNodeWorkspaceWriter } from "@oscharko-dev/keiko-tools/internal/writer";
import { runNativeWorkspaceWrite } from "../coding-runtime/nativeWriteGate.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../../tests/support/buffered-server-log.js";
import {
  editorAgentPathBoundaryReason,
  type EditorAgentResolvedRoot,
  serverResolvedDocumentText,
} from "./agentRootBoundary.js";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildRedactor, createInMemoryUiStore } from "../index.js";
import type {
  CodingWorkbenchAuthorityEnvelope,
  CodingWorkbenchMode,
  EditorAgentAction,
  EditorAgentGovernedAuthorityReference,
  EditorAgentActionResult,
  EditorAgentActionStatus,
  EditorAgentEvent,
  EditorAgentSessionSnapshot,
  WorkspaceInstance,
} from "@oscharko-dev/keiko-contracts";
import {
  isWorkspaceManifestDigest,
  isWorkspaceManifestRef,
  isWorkspaceRootIdentityDigest,
  isWorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts/runtime/workspace-contract-primitives";
import {
  CODING_WORKBENCH_ACTION_CLASSES,
  CODING_WORKBENCH_SCHEMA_VERSION,
  resolveEffectiveCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { DEFAULT_LANGUAGE_SERVICE_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/language-service";
import {
  CODING_RUNTIME_PATCH_BUDGET_BYTES,
  EDITOR_AGENT_ACTION_MAX_BODY_BYTES,
  EDITOR_AGENT_DIAGNOSTIC_MESSAGE_MAX_CHARS,
  EDITOR_AGENT_DIAGNOSTICS_MAX_ITEMS,
  EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS,
  EDITOR_AGENT_SCHEMA_VERSION,
  isEditorAgentAction,
  parseEditorAgentQueryGitData,
  isEditorAgentSessionSnapshot,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import {
  PatchApplyError,
  parseUnifiedDiff,
  PatchValidationError,
  type WorkspaceWriter,
} from "@oscharko-dev/keiko-tools";
import type { GitProcessOptions, GitProcessResult } from "@oscharko-dev/keiko-git";
import { forwardWorkspaceFs, nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { PathDeniedError } from "@oscharko-dev/keiko-workspace";
import { EDITOR_AGENT_NAVIGATION_DOCUMENT_MAX_BYTES as NAVIGATION_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { STREAMING, type RouteContext } from "../routes.js";
import { SSE_HEARTBEAT_INTERVAL_MS } from "../sse.js";
import { SSE_STALLED_READER_TIMEOUT_MS } from "../sse-write.js";
import type { UiHandlerDeps } from "../deps.js";
import type { ServerDiagnosticRecord, ServerDiagnosticSink } from "../diagnostics-log.js";
import * as workspaceSearchRoutes from "./workspaceSearchRoutes.js";
import * as languageRoutes from "./languageRoutes.js";
import {
  EDITOR_AGENT_ACTION_TIMEOUT_MS,
  EDITOR_AGENT_REVIEW_TIMEOUT_MS,
  editorAgentRegistry,
} from "./agentSessionRegistry.js";
import {
  _resetEditorAgentStateForTests,
  _setEditorAgentPatchWriterForTests,
  applyChangesetErrorMessage,
  applyRuntimeChangeset,
  authorityDenyReason,
  handleEditorAgentActions as handleEditorAgentActionsRoute,
  handleEditorAgentAudit,
  handleEditorAgentEvents,
  handleEditorAgentSessions,
  handleEditorAgentSnapshot,
} from "./agentRoutes.js";
import type { EditorAgentActionAuditRecord } from "@oscharko-dev/keiko-contracts";
import {
  editorAgentAuthorityRegistry,
  editorAgentWorkspaceRootDigest,
} from "./agentAuthorityRegistry.js";
import { projectRuntimeAuthorityValue } from "../coding-runtime/runtimeAuthorityProjection.js";
import { runtimeWorkspaceBindingFacts } from "../coding-runtime/codingRuntimeWorkspaceBinding.js";
import { createCodingToolReadEditPorts } from "../coding-runtime/codingToolReadEditPorts.js";
import { materializeReplacementChangeset } from "../coding-runtime/codingToolReplacementEdits.js";
import { createMaterializedPatchRegistry } from "../coding-runtime/materializedPatchRegistry.js";
import { decodeSecureWorkspaceText } from "../coding-runtime/secureWorkspaceTextReadProtocol.js";
import { assertManagedRootOwned } from "../task-workspace/managed-root.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  createServerLogger,
  setServerLogger,
  type ServerLogEvent,
} from "../observability/index.js";
import { inspectManagedGitdirIdentity } from "../task-workspace/gitdir-identity.js";
import { deriveManagedWorktreePath } from "../task-workspace/naming.js";
import type { WorkspaceLifecycleService, BoundWorkspaceView } from "../task-workspace/types.js";
import {
  createOrdinaryWorkspaceRootAccess,
  grantedWorkspaceRootAccess,
  resolveLifecycleManagedWorkspaceRootAccess,
  type WorkspaceRootAccessOutcome,
} from "../task-workspace/workspace-root-access.js";

// Epic #2384: governed-assist now gates workspace-contained mutations, so the action-mechanics
// harness runs at the Full-access deployment ceiling. Explicit mode-policy tests keep exercising
// stricter modes through the envelope's requestedMode; deps callers may still override the ceiling.
function handleEditorAgentActions(
  routeContext: RouteContext,
  deps?: Parameters<typeof handleEditorAgentActionsRoute>[1],
): ReturnType<typeof handleEditorAgentActionsRoute> {
  const base = {
    redactor: buildRedactor({}),
    env: {},
    autonomousDeliveryDeploymentCeiling: "autonomous-delivery",
    workspaceScriptTrust: { trustLevelForRoot: (): "trusted" => "trusted" },
  };
  return handleEditorAgentActionsRoute(routeContext, { ...base, ...deps } as unknown as Parameters<
    typeof handleEditorAgentActionsRoute
  >[1]);
}

const HASH = "a".repeat(64);

// Narrows a fixture literal through the contract's own guard instead of casting to the brand.
function branded<T>(value: string, guard: (candidate: unknown) => candidate is T): T {
  if (!guard(value)) throw new Error(`fixture value does not satisfy the contract guard: ${value}`);
  return value;
}
// The prepared preview carries the whole new text of a file, bounded by the changeset cap (8 MiB,
// owner decision 2026-10-28). The figure is written out here, not derived from the producer.
const PREPARED_CHANGESET_WIRE_LIMIT_BYTES = 8 * 1_048_576;
const PATCH_SOURCE_LIMIT_BYTES = 1_000_000;
let bridgeDecisionCapability: string | undefined;
let agentAuthorityRef: EditorAgentGovernedAuthorityReference | undefined;
const bridgeDecisionCapabilities = new Map<string, string>();
let bridgeStreamSequence = 0;
type ChangesetFile = NonNullable<EditorAgentAction["changeset"]>["files"][number];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function actionResultStatus(body: unknown): string | undefined {
  if (!isRecord(body) || !isRecord(body.result)) return undefined;
  return typeof body.result.status === "string" ? body.result.status : undefined;
}

function actionConflictCode(body: unknown): string | undefined {
  if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.conflict)) {
    return undefined;
  }
  return typeof body.result.conflict.code === "string" ? body.result.conflict.code : undefined;
}

function actionResult(body: unknown): EditorAgentActionResult {
  if (!isRecord(body) || !isRecord(body.result)) throw new Error("expected action result");
  return body.result as unknown as EditorAgentActionResult;
}

function responseSnapshot(body: unknown): EditorAgentSessionSnapshot {
  if (!isRecord(body) || !isRecord(body.snapshot)) throw new Error("expected snapshot response");
  return body.snapshot as unknown as EditorAgentSessionSnapshot;
}

function responseBridgeCapability(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  return typeof body.bridgeDecisionCapability === "string"
    ? body.bridgeDecisionCapability
    : undefined;
}

function sha256(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function authorityEnvelope(
  workspaceRoot: string,
  requestedMode: CodingWorkbenchMode = "autonomous-delivery",
  // Epic #2384: governed-assist now gates workspace-contained mutations, so the action-mechanics
  // harness runs at the Full-access ceiling; mode-policy tests pass explicit modes instead.
  deploymentCeiling: CodingWorkbenchMode = "autonomous-delivery",
): CodingWorkbenchAuthorityEnvelope {
  return {
    schemaVersion: CODING_WORKBENCH_SCHEMA_VERSION,
    runId: "run-2121",
    localUser: "local-operator",
    taskRefs: ["issue-2121"],
    workspace: {
      workspaceId: "workspace-1",
      rootLabel: "workspace",
      rootDigest: editorAgentWorkspaceRootDigest(workspaceRoot),
    },
    branch: {
      baseRef: "dev",
      headRef: "local-workspace",
      allowDetachedHead: false,
      allowedPrefixes: ["local-"],
    },
    requestedMode,
    deploymentCeiling,
    effectiveMode: resolveEffectiveCodingWorkbenchMode(requestedMode, deploymentCeiling),
    runtimeSource: "keiko-sidecar",
    actionClasses: CODING_WORKBENCH_ACTION_CLASSES,
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-1",
      source: "keiko-model-gateway",
      supportsStreaming: true,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "governed",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 60_000,
      requirePerCommandApproval: false,
    },
    networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    gates: ["human-approval", "branch-allowlist"],
    budget: {
      maxRuntimeMs: 60_000,
      maxToolCalls: 20,
      // The figure a Coding Workbench run is minted with; the human-reviewed bridge path charges
      // the same envelope, so a full-size changeset must fit it.
      maxPatchBytes: CODING_RUNTIME_PATCH_BUDGET_BYTES,
    },
    expiresAt: "2099-01-01T00:00:00.000Z",
    approvalProofDigest: HASH,
  };
}

function registerTestAuthority(
  workspaceRoot: string,
  requestedMode: CodingWorkbenchMode = "autonomous-delivery",
): void {
  const registered = editorAgentAuthorityRegistry.register(
    authorityEnvelope(workspaceRoot, requestedMode),
    "autonomous-delivery",
    new Date().toISOString(),
  );
  if (!registered.ok) throw new Error("expected editor authority registration");
  agentAuthorityRef = registered.authorityRef;
}

function context(body: unknown = {}, path = "/api/editor/agent/actions"): RouteContext {
  const requestBody =
    isEditorAgentAction(body) &&
    !Object.prototype.hasOwnProperty.call(body, "authorityRef") &&
    agentAuthorityRef !== undefined
      ? { ...body, authorityRef: agentAuthorityRef }
      : body;
  const req = Readable.from([
    Buffer.from(JSON.stringify(requestBody), "utf8"),
  ]) as unknown as IncomingMessage;
  (req as { method?: string }).method = "POST";
  return {
    correlationId: undefined,
    req,
    res: Object.assign(new EventEmitter(), { writableEnded: false }) as unknown as ServerResponse,
    params: {},
    url: new URL(`http://localhost${path}`),
  };
}

// Build a minimal snapshot for a given workspaceRoot and optional activeFile.
function snapshot(workspaceRoot = "/repo", activeFile = "src/a.ts"): EditorAgentSessionSnapshot {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    sessionId: "session-1",
    windowId: "window-1",
    workspaceRoot,
    activePaneId: "pane-1",
    panes: [{ paneId: "pane-1", activeFile, openFiles: [activeFile] }],
    dirtyFiles: [],
    activeFile,
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    documentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
    activeFileContentHash: HASH,
    textMode: "none",
    updatedAt: 1,
  };
}

function action(overrides: Partial<EditorAgentAction> = {}): EditorAgentAction {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    actionId: "action-1",
    idempotencyKey: "idempotency-1",
    sessionId: "session-1",
    type: "save",
    expectedContentHash: HASH,
    ...(agentAuthorityRef === undefined ? {} : { authorityRef: agentAuthorityRef }),
    ...overrides,
  };
}

function navigateSymbolAction(overrides: Partial<EditorAgentAction> = {}): EditorAgentAction {
  return action({
    type: "navigateSymbol",
    expectedContentHash: undefined,
    target: { file: "src/a.ts" },
    navigateSymbol: {
      operation: "definition",
      document: { path: "src/a.ts", languageId: "typescript" },
      position: { line: 1, character: 0 },
    },
    ...overrides,
  });
}

function searchWorkspaceAction(overrides: Partial<EditorAgentAction> = {}): EditorAgentAction {
  return action({
    type: "searchWorkspace",
    expectedContentHash: undefined,
    searchWorkspace: { mode: "text", query: "workspaceNeedle", maxResults: 1 },
    ...overrides,
  });
}

// Connect a session-scoped SSE bridge so the session is "live" (Issue #1392). Returns the captured
// frames plus a close() that drops the bridge. Bridge liveness gates action queueing: without a live
// bridge a queued action is answered NO_ACTIVE_BRIDGE (AC1).
function connectBridge(
  sessionId: string | readonly string[] | undefined,
  capabilityOverride?: string | readonly string[] | null,
  bridgeStreamIdOverride?: string,
  correlationId?: string,
  acceptWrite: (index: number) => boolean = (): boolean => true,
): {
  readonly frames: () => string;
  readonly destroyed: () => boolean;
  readonly close: () => void;
  readonly drain: () => void;
  readonly outcome: ReturnType<typeof handleEditorAgentEvents>;
  readonly requestUrl: () => string | undefined;
  readonly contextUrl: () => string;
} {
  const writes: string[] = [];
  const closeHandlers: (() => void)[] = [];
  const destroy = vi.fn();
  // `once`/`off` carry the shared SSE writer's drain wait (`drain`, `close`); `on` keeps recording
  // the route's own close handlers.
  const flow = new EventEmitter();
  const res = {
    writeHead: vi.fn(),
    write: vi.fn((chunk: string) => {
      writes.push(chunk);
      return acceptWrite(writes.length - 1);
    }),
    on: vi.fn((event: string, cb: () => void) => {
      if (event === "close") closeHandlers.push(cb);
    }),
    once: (event: string, cb: () => void): void => {
      flow.once(event, cb);
    },
    off: (event: string, cb: () => void): void => {
      flow.off(event, cb);
    },
    end: vi.fn(),
    destroy,
  } as unknown as ServerResponse;
  const req = { on: vi.fn() } as unknown as IncomingMessage;
  const sessionIds: readonly string[] =
    sessionId === undefined ? [] : Array.isArray(sessionId) ? sessionId : [sessionId];
  const overrides = isStringArray(capabilityOverride) ? capabilityOverride : undefined;
  const capabilities = sessionIds.map((id, index) => {
    if (overrides !== undefined) return overrides[index];
    if (typeof capabilityOverride === "string") return capabilityOverride;
    return capabilityOverride === null ? undefined : bridgeDecisionCapabilities.get(id);
  });
  const queryParts = sessionIds.map((id) => `sessionId=${encodeURIComponent(id)}`);
  if (sessionIds.length > 0) {
    bridgeStreamSequence += 1;
    queryParts.push(
      `bridgeStreamId=${bridgeStreamIdOverride ?? bridgeStreamSequence.toString(16).padStart(32, "0")}`,
    );
  }
  for (const capability of capabilities) {
    if (capability !== undefined) {
      queryParts.push(`bridgeDecisionCapability=${encodeURIComponent(capability)}`);
    }
  }
  const query = queryParts.length === 0 ? "" : `?${queryParts.join("&")}`;
  (req as { url?: string }).url = `/api/editor/agent/events${query}`;
  const url = new URL(`http://localhost/api/editor/agent/events${query}`);
  const outcome = handleEditorAgentEvents({ correlationId, req, res, params: {}, url });
  return {
    frames: (): string => writes.join(""),
    destroyed: (): boolean => destroy.mock.calls.length > 0,
    outcome,
    requestUrl: (): string | undefined => req.url,
    contextUrl: (): string => url.toString(),
    close: (): void => {
      for (const cb of closeHandlers) cb();
      flow.emit("close");
    },
    drain: (): void => {
      flow.emit("drain");
    },
  };
}

function actionFailureCode(body: unknown): string | undefined {
  if (!isRecord(body) || !isRecord(body.result) || !isRecord(body.result.failure)) {
    return undefined;
  }
  return typeof body.result.failure.code === "string" ? body.result.failure.code : undefined;
}

// Register a snapshot WITHOUT connecting a bridge, so the session is registered but not live.
async function registerSnapshotOnly(
  overrides: Partial<EditorAgentSessionSnapshot> = {},
): Promise<void> {
  const nextSnapshot = { ...snapshot(), ...overrides };
  registerTestAuthority(nextSnapshot.workspaceRoot);
  const existingCapability = bridgeDecisionCapabilities.get(nextSnapshot.sessionId);
  const registered = await handleEditorAgentSnapshot(
    context(
      {
        schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
        kind: "snapshot",
        snapshot: nextSnapshot,
        ...(existingCapability === undefined
          ? {}
          : { bridgeDecisionCapability: existingCapability }),
      },
      "/api/editor/agent/snapshot",
    ),
  );
  const issued = responseBridgeCapability(registered.body);
  if (issued !== undefined) bridgeDecisionCapabilities.set(nextSnapshot.sessionId, issued);
  bridgeDecisionCapability = bridgeDecisionCapabilities.get("session-1");
}

async function registerLiveSnapshot(
  overrides: Partial<EditorAgentSessionSnapshot> = {},
): Promise<void> {
  const nextSnapshot = { ...snapshot(), ...overrides };
  await registerSnapshotOnly(nextSnapshot);
  connectBridge(nextSnapshot.sessionId);
}

// Register a snapshot AND connect its live bridge, so a following action can be queued. The existing
// preflight-conflict tests reach their structural conflict before the liveness gate regardless, but
// the tests that expect a 202 queue need a live bridge present.
async function registerSnapshot(workspaceRoot?: string, activeFile?: string): Promise<void> {
  await registerLiveSnapshot(snapshot(workspaceRoot, activeFile));
}

function writeWorkspaceFile(root: string, file: string, content: string): void {
  const absolute = join(root, file);
  mkdirSync(join(absolute, ".."), { recursive: true });
  writeFileSync(absolute, content, "utf8");
}

function readWorkspaceFile(root: string, file: string): string {
  return readFileSync(join(root, file), "utf8");
}

function oneLineModifyPatch(
  changes: readonly { readonly file: string; readonly before: string; readonly after: string }[],
): string {
  return changes
    .flatMap(({ file, before, after }) => [
      `--- a/${file}`,
      `+++ b/${file}`,
      "@@ -1 +1 @@",
      `-${before}`,
      `+${after}`,
    ])
    .join("\n");
}

function changesetActionFor(
  root: string,
  patch: string,
  files: readonly string[],
  selectedFiles?: readonly string[],
  overrides: Partial<EditorAgentAction> = {},
): EditorAgentAction {
  const declared: readonly ChangesetFile[] = files.map((file) => ({
    file,
    expectedContentHash: sha256(readWorkspaceFile(root, file)),
  }));
  return action({
    type: "applyChangeset",
    expectedContentHash: undefined,
    expectedDocumentVersion: undefined,
    changeset: {
      patch,
      files: declared,
      ...(selectedFiles === undefined ? {} : { selectedFiles }),
    },
    ...overrides,
  });
}

async function registerChangesetSnapshot(
  root: string,
  activeFile: string,
  openFiles: readonly string[],
  dirtyFiles: readonly string[] = [],
  sessionId = "session-1",
): Promise<ReturnType<typeof connectBridge>> {
  const content = readWorkspaceFile(root, activeFile);
  const stats = statSync(join(root, activeFile));
  await registerSnapshotOnly({
    sessionId,
    windowId: sessionId === "session-1" ? "window-1" : "window-2",
    workspaceRoot: root,
    activeFile,
    panes: [{ paneId: "pane-1", activeFile, openFiles }],
    dirtyFiles,
    documentVersion: {
      sizeBytes: stats.size,
      modifiedAt: stats.mtimeMs,
      contentHash: sha256(content),
    },
    activeFileContentHash: sha256(content),
  });
  return connectBridge(sessionId);
}

async function postActionResult(
  original: EditorAgentAction,
  status: EditorAgentActionStatus,
  sessionId = original.sessionId,
  capabilityOverride?: string | null,
  deps?: Parameters<typeof handleEditorAgentActions>[1],
  reviewDecision?: "rejected",
): Promise<Awaited<ReturnType<typeof handleEditorAgentActions>>> {
  const capability =
    capabilityOverride === null ? undefined : (capabilityOverride ?? bridgeDecisionCapability);
  return handleEditorAgentActions(
    context({
      schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
      kind: "result",
      ...(capability === undefined ? {} : { bridgeDecisionCapability: capability }),
      ...(reviewDecision === undefined ? {} : { reviewDecision }),
      result: {
        schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
        actionId: original.actionId,
        sessionId,
        status,
        ...(status === "conflict"
          ? { conflict: { code: "INVALID_EDITS", message: "Browser reported a conflict." } }
          : {}),
      },
    }),
    deps,
  );
}

function runtimeMutationDeps(
  runtimeMutationLease: NonNullable<UiHandlerDeps["runtimeMutationLease"]>,
  workspaceRootAccessResolver: NonNullable<UiHandlerDeps["workspaceRootAccessResolver"]> = (
    requestedRoot,
  ) =>
    grantedWorkspaceRootAccess({
      kind: "managed-task",
      canonicalRoot: requestedRoot,
      fs: nodeWorkspaceFs,
      repositoryRoot: requestedRoot,
    }),
): Parameters<typeof handleEditorAgentActions>[1] {
  return { runtimeMutationLease, workspaceRootAccessResolver };
}

interface ManagedAgentWorkspaceFixture {
  readonly dispose: () => void;
  readonly resolveAccess: NonNullable<UiHandlerDeps["workspaceRootAccessResolver"]>;
  readonly root: string;
}

function runManagedFixtureGit(repositoryRoot: string, args: readonly string[]): void {
  execFileSync("git", [...args], { cwd: repositoryRoot, stdio: "ignore" });
}

function createManagedAgentWorkspaceFixture(): ManagedAgentWorkspaceFixture {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-agent-managed-")));
  const repositoryRoot = join(base, "repository");
  mkdirSync(repositoryRoot);
  runManagedFixtureGit(repositoryRoot, ["init", "-q"]);
  runManagedFixtureGit(repositoryRoot, ["config", "user.email", "test@example.invalid"]);
  runManagedFixtureGit(repositoryRoot, ["config", "user.name", "Keiko Test"]);
  writeFileSync(join(repositoryRoot, "README.md"), "managed agent fixture\n");
  runManagedFixtureGit(repositoryRoot, ["add", "README.md"]);
  runManagedFixtureGit(repositoryRoot, ["commit", "-qm", "fixture"]);
  const managedRoot = join(base, ".keiko", "task-workspaces");
  assertManagedRootOwned(managedRoot);
  const repositoryId = "repo_0123456789abcdef";
  const workspaceId = "ws_0123456789abcdef01234567";
  const root = deriveManagedWorktreePath({ managedRoot, repositoryId, workspaceId });
  mkdirSync(join(managedRoot, repositoryId), { recursive: true });
  const taskBranch = "keiko/task/agent-managed-access-01234567";
  runManagedFixtureGit(repositoryRoot, ["worktree", "add", "-q", "-b", taskBranch, root, "HEAD"]);
  const gitdirIdentity = inspectManagedGitdirIdentity(root, repositoryRoot)?.identity;
  if (gitdirIdentity === undefined) throw new Error("expected managed linked-worktree identity");
  const instance: WorkspaceInstance = {
    schemaVersion: "1",
    workspaceId,
    taskId: "agent-managed-access",
    repositoryId,
    repositoryRoot,
    baseBranch: "dev",
    taskBranch,
    managedWorktreePath: root,
    gitdirIdentity,
    lifecycleState: "active",
    health: "healthy",
    lock: null,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    driftMarkers: [],
    recoveryHints: [],
    auditCorrelationId: "corr_agent_managed_access",
  };
  return {
    root,
    resolveAccess: (requestedRoot): WorkspaceRootAccessOutcome => {
      const access = resolveLifecycleManagedWorkspaceRootAccess(
        { managedRoot, store: { getById: (): WorkspaceInstance => instance } },
        requestedRoot,
      );
      return access === undefined ? { decision: "denied" } : grantedWorkspaceRootAccess(access);
    },
    dispose: (): void => {
      rmSync(base, { recursive: true, force: true });
    },
  };
}

function lastEmittedAction(frames: string): EditorAgentAction {
  const frame = frames
    .split("\n\n")
    .filter((candidate) => candidate.includes("event: editor-agent:action"))
    .at(-1);
  const data = frame?.split("\n").find((line) => line.startsWith("data: "));
  if (data === undefined) throw new Error("expected emitted action frame");
  const event = JSON.parse(data.slice("data: ".length)) as EditorAgentEvent;
  if (event.type !== "action") throw new Error("expected action event");
  return event.action;
}

afterEach(() => {
  bridgeDecisionCapability = undefined;
  agentAuthorityRef = undefined;
  bridgeDecisionCapabilities.clear();
  bridgeStreamSequence = 0;
  _resetEditorAgentStateForTests();
  vi.useRealTimers();
});

describe("server-resolved navigation and search actions (#2218)", () => {
  it("rejects a mismatched navigation target before policy or handler invocation", async () => {
    await registerLiveSnapshot();
    const store = createInMemoryUiStore();
    const deps = { store, redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    const languageHandler = vi.spyOn(languageRoutes, "handleEditorLanguage");
    try {
      const response = await handleEditorAgentActions(
        context(
          navigateSymbolAction({
            target: { file: "src/claimed.ts" },
            navigateSymbol: {
              operation: "definition",
              document: { path: "src/a.ts", languageId: "typescript" },
              position: { line: 0, character: 0 },
            },
          }),
        ),
        deps,
      );

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: "INVALID_REQUEST" } });
      expect(languageHandler).not.toHaveBeenCalled();
      expect(auditRecords()).toHaveLength(0);
    } finally {
      languageHandler.mockRestore();
      store.close();
    }
  });

  it("denies both repository-read actions when authority is missing", async () => {
    await registerLiveSnapshot();
    const store = createInMemoryUiStore();
    const deps = { redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    const searchHandler = vi.spyOn(workspaceSearchRoutes, "handleEditorWorkspaceSearch");
    try {
      for (const proposed of [
        navigateSymbolAction({ authorityRef: undefined }),
        searchWorkspaceAction({
          actionId: "missing-search-authority",
          idempotencyKey: "missing-search-authority-key",
          authorityRef: undefined,
        }),
      ]) {
        const response = await handleEditorAgentActions(context(proposed), deps);
        expect(response.status).toBe(403);
        expect(actionConflictCode(response.body)).toBe("POLICY_DENIED");
      }
      expect(searchHandler).not.toHaveBeenCalled();
      expect(auditRecords().map((record) => record.denyReason)).toEqual([
        "authority-missing",
        "authority-missing",
      ]);
    } finally {
      searchHandler.mockRestore();
      store.close();
    }
  });

  it("denies an expired repository-read authority before invoking the handler", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    await registerLiveSnapshot();
    const expiring = authorityEnvelope("/repo", "governed-assist", "governed-assist");
    const registered = editorAgentAuthorityRegistry.register(
      { ...expiring, runId: "run-3001", expiresAt: "2030-01-01T00:00:01.000Z" },
      "governed-assist",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("expected expiring authority registration");
    agentAuthorityRef = registered.authorityRef;
    vi.setSystemTime(new Date("2030-01-01T00:00:02.000Z"));
    const store = createInMemoryUiStore();
    const deps = { redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    const searchHandler = vi.spyOn(workspaceSearchRoutes, "handleEditorWorkspaceSearch");
    try {
      const response = await handleEditorAgentActions(context(searchWorkspaceAction()), deps);
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("POLICY_DENIED");
      expect(searchHandler).not.toHaveBeenCalled();
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({
          actionType: "searchWorkspace",
          effectClass: "workspace-read",
          denyReason: "authority-expired",
        }),
      ]);
    } finally {
      searchHandler.mockRestore();
      store.close();
    }
  });

  it("rejects a repository read from a retained snapshot without a live bridge", async () => {
    await registerSnapshotOnly();
    const store = createInMemoryUiStore();
    const deps = { redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    const searchHandler = vi.spyOn(workspaceSearchRoutes, "handleEditorWorkspaceSearch");
    try {
      const response = await handleEditorAgentActions(context(searchWorkspaceAction()), deps);

      expect(response.status).toBe(409);
      expect(actionConflictCode(response.body)).toBe("NO_ACTIVE_SESSION");
      expect(searchHandler).not.toHaveBeenCalled();
    } finally {
      searchHandler.mockRestore();
      store.close();
    }
  });

  it("revalidates an expired authority before returning repository-read replay data", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2098-12-31T23:59:59.000Z"));
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-expired-read-replay-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "const replayNeedle = 1;\n", "utf8");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const deps = { store, redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    const searchHandler = vi.spyOn(workspaceSearchRoutes, "handleEditorWorkspaceSearch");
    const proposed = searchWorkspaceAction({
      actionId: "expired-replay-search",
      idempotencyKey: "expired-replay-search-key",
    });
    try {
      const first = await handleEditorAgentActions(context(proposed), deps);
      vi.setSystemTime(new Date("2099-01-01T00:00:01.000Z"));
      const replay = await handleEditorAgentActions(context(proposed), deps);

      expect(first.status).toBe(200);
      expect(actionResultStatus(first.body)).toBe("succeeded");
      expect(replay.status).toBe(403);
      expect(actionConflictCode(replay.body)).toBe("POLICY_DENIED");
      expect(searchHandler).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(replay.body)).not.toContain("replayNeedle");
    } finally {
      searchHandler.mockRestore();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("denies an exhausted runtime budget before invoking the repository-read handler", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
    await registerLiveSnapshot();
    const limited = authorityEnvelope("/repo", "governed-assist", "governed-assist");
    const registered = editorAgentAuthorityRegistry.register(
      {
        ...limited,
        runId: "run-3003",
        budget: { ...limited.budget, maxRuntimeMs: 1_000 },
      },
      "governed-assist",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("expected runtime-limited authority registration");
    agentAuthorityRef = registered.authorityRef;
    vi.setSystemTime(new Date("2030-01-01T00:00:01.001Z"));
    const store = createInMemoryUiStore();
    const deps = { redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    const searchHandler = vi.spyOn(workspaceSearchRoutes, "handleEditorWorkspaceSearch");
    try {
      const response = await handleEditorAgentActions(context(searchWorkspaceAction()), deps);
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("POLICY_DENIED");
      expect(searchHandler).not.toHaveBeenCalled();
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({
          actionType: "searchWorkspace",
          effectClass: "workspace-read",
          denyReason: "authority-budget-exceeded",
        }),
      ]);
    } finally {
      searchHandler.mockRestore();
      store.close();
    }
  });

  it("reserves one tool call per repository read without charging replay", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-read-authority-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(
      join(root, "src", "a.ts"),
      "const workspaceNeedle = 1;\nworkspaceNeedle;\n",
      "utf8",
    );
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const limited = authorityEnvelope(root);
    const registered = editorAgentAuthorityRegistry.register(
      {
        ...limited,
        runId: "run-3002",
        budget: { ...limited.budget, maxToolCalls: 2 },
      },
      "autonomous-delivery",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("expected bounded read authority registration");
    agentAuthorityRef = registered.authorityRef;
    const deps = {
      store,
      redactor: buildRedactor({}),
      env: {},
      editorLanguageRouteOptions: {
        limits: { ...DEFAULT_LANGUAGE_SERVICE_LIMITS, deadlineMs: 15_000 },
      },
    } as unknown as UiHandlerDeps;
    const searchHandler = vi.spyOn(workspaceSearchRoutes, "handleEditorWorkspaceSearch");
    const navigation = navigateSymbolAction({
      actionId: "reserved-navigation",
      idempotencyKey: "reserved-navigation-key",
    });
    const search = searchWorkspaceAction({
      actionId: "reserved-search",
      idempotencyKey: "reserved-search-key",
    });
    const exhausted = searchWorkspaceAction({
      actionId: "exhausted-search",
      idempotencyKey: "exhausted-search-key",
    });
    try {
      const first = await handleEditorAgentActions(context(navigation), deps);
      const replay = await handleEditorAgentActions(context(navigation), deps);
      const second = await handleEditorAgentActions(context(search), deps);
      const denied = await handleEditorAgentActions(context(exhausted), deps);

      expect(first.status).toBe(200);
      expect(actionResultStatus(first.body)).toBe("succeeded");
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first.body);
      expect(second.status).toBe(200);
      expect(actionResultStatus(second.body)).toBe("succeeded");
      expect(denied.status).toBe(403);
      expect(actionConflictCode(denied.body)).toBe("POLICY_DENIED");
      expect(searchHandler).toHaveBeenCalledTimes(1);
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({
          actionType: "navigateSymbol",
          effectClass: "workspace-read",
          outcome: "succeeded",
        }),
        expect.objectContaining({
          actionType: "searchWorkspace",
          effectClass: "workspace-read",
          outcome: "succeeded",
        }),
        expect.objectContaining({
          actionType: "searchWorkspace",
          effectClass: "workspace-read",
          denyReason: "authority-budget-exceeded",
        }),
      ]);
      expect(JSON.stringify(auditRecords())).not.toContain("workspaceNeedle");
    } finally {
      searchHandler.mockRestore();
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("resolves a definition through the existing language handler", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-nav-"));
    const store = createInMemoryUiStore();
    mkdirSync(join(root, "src"), { recursive: true });
    const text = "const target = 1;\ntarget;\n";
    writeFileSync(join(root, "src", "a.ts"), text, "utf8");
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    let languageClockReads = 0;
    const deps = {
      store,
      redactor: buildRedactor({}),
      env: {},
      editorLanguageRouteOptions: {
        now: () => {
          languageClockReads += 1;
          return 0;
        },
        limits: { ...DEFAULT_LANGUAGE_SERVICE_LIMITS, deadlineMs: 15_000 },
      },
    } as unknown as UiHandlerDeps;
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "navigateSymbol",
            expectedContentHash: undefined,
            target: {
              file: "src/a.ts",
              selection: {
                start: { line: 1, character: 0 },
                end: { line: 1, character: 0 },
              },
            },
            navigateSymbol: {
              operation: "definition",
              document: { path: "src/a.ts", languageId: "typescript", text },
              position: { line: 1, character: 0 },
            },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(200);
      expect(languageClockReads).toBeGreaterThan(1);
      const result = actionResult(response.body);
      expect(result.status).toBe("succeeded");
      expect(result.data).toMatchObject({ operation: "definition" });
      const data = result.data as {
        readonly result: {
          readonly locations: readonly {
            readonly path: string;
            readonly range: { readonly start: { readonly line: number } };
          }[];
        };
      };
      expect(data.result.locations[0]?.path).toBe("src/a.ts");
      expect(data.result.locations[0]?.range.start.line).toBe(0);
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({ actionType: "navigateSymbol", mutating: false }),
      ]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns bounded ranked workspace-search results through the existing search handler", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-search-"));
    const store = createInMemoryUiStore();
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export function parseConfig(): void {}\n", "utf8");
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const deps = { store, redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "searchWorkspace",
            expectedContentHash: undefined,
            searchWorkspace: { mode: "text", query: "parseConfig", maxResults: 1 },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(200);
      const result = actionResult(response.body);
      expect(result.status).toBe("succeeded");
      const data = result.data as {
        readonly results: readonly { readonly path: string; readonly score: number }[];
        readonly truncated: boolean;
      };
      expect(data.results[0]?.path).toBe("src/a.ts");
      expect(typeof data.results[0]?.score).toBe("number");
      expect(data.truncated).toBe(false);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps text search inside the authority-validated scope path", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-search-scope-"));
    const store = createInMemoryUiStore();
    mkdirSync(join(root, "inside"), { recursive: true });
    mkdirSync(join(root, "outside"), { recursive: true });
    writeFileSync(join(root, "inside", "match.ts"), "export const scopedNeedle = 1;\n", "utf8");
    writeFileSync(join(root, "outside", "match.ts"), "export const scopedNeedle = 2;\n", "utf8");
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "inside/match.ts" });
    const deps = { store, redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "searchWorkspace",
            expectedContentHash: undefined,
            searchWorkspace: {
              mode: "text",
              query: "scopedNeedle",
              scopePath: "inside",
              maxResults: 20,
            },
          }),
        ),
        deps,
      );

      expect(response.status).toBe(200);
      const result = actionResult(response.body);
      expect(result.status).toBe("succeeded");
      const paths = (
        result.data as { readonly results: readonly { readonly path: string }[] }
      ).results.map((entry) => entry.path);
      expect(paths).toEqual(["inside/match.ts"]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects sensitive server-resolved targets before invoking a handler", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-containment-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const deps = { store, redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    try {
      const searchHandler = vi.spyOn(workspaceSearchRoutes, "handleEditorWorkspaceSearch");
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "searchWorkspace",
            expectedContentHash: undefined,
            target: { file: ".env" },
            searchWorkspace: { mode: "text", query: "SECRET", scopePath: ".env" },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("OUT_OF_SCOPE");
      expect(searchHandler).not.toHaveBeenCalled();
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({
          actionType: "searchWorkspace",
          disposition: "denied",
          denyReason: "denied-sensitive-path",
        }),
      ]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("server-resolved git query action (#2298)", () => {
  const gitOk = (
    stdout: string,
  ): { exitCode: 0; signal: null; stdout: string; stderr: ""; truncated: false } => ({
    exitCode: 0,
    signal: null,
    stdout,
    stderr: "",
    truncated: false,
  });

  const gitFailure = (): {
    exitCode: 1;
    signal: null;
    stdout: "";
    stderr: string;
    truncated: false;
  } => ({
    exitCode: 1,
    signal: null,
    stdout: "",
    stderr: "bounded fixture failure",
    truncated: false,
  });

  function gitResponseFor(root: string, args: readonly string[]): ReturnType<typeof gitOk> {
    if (args.includes("rev-parse")) return gitOk(`${root}\n`);
    if (args.includes("status")) return gitOk("## main\0 M src/a.ts\0?? .env\0");
    if (args.includes("diff")) {
      const marker = args.includes("--cached") ? "staged value" : "unstaged value";
      return gitOk(
        [
          "diff --git a/src/a.ts b/src/a.ts",
          "--- a/src/a.ts",
          "+++ b/src/a.ts",
          "@@ -1 +1 @@",
          "-const a = 1;",
          `+const a = "${marker}";`,
          "",
        ].join("\n"),
      );
    }
    if (args.includes("blame")) {
      return gitOk(
        Array.from({ length: 33 }, (_unused, index) => {
          const line = index + 1;
          return `0000000000000000000000000000000000000000 ${String(line)} ${String(line)} 1\nauthor Alice\nauthor-time 1700000000\nauthor-tz +0000\nsummary blame ${String(line)}\n\tconst line${String(line)} = true;\n`;
        }).join(""),
      );
    }
    return gitOk("");
  }

  function dispatchingGitRunner(root: string): ReturnType<typeof vi.fn> {
    return vi.fn((args: readonly string[]) => Promise.resolve(gitResponseFor(root, args)));
  }

  function gitDeps(
    store: ReturnType<typeof createInMemoryUiStore>,
    runner: unknown,
  ): UiHandlerDeps {
    return {
      store,
      redactor: buildRedactor({}),
      env: {},
      gitRouteOptions: { runner, maxDiffBytes: 4096, maxStatusBytes: 4096, maxChanges: 50 },
    } as unknown as UiHandlerDeps;
  }

  it("aggregates bounded, redacted status, diff, and blame for one workspace file (AC2)", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "const a = 1;\n", "utf8");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = dispatchingGitRunner(root);
    const deps = gitDeps(store, runner);
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["status", "diff", "blame"] },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(200);
      const result = actionResult(response.body);
      expect(result.status).toBe("succeeded");
      const parsed = parseEditorAgentQueryGitData(result.data);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.errors.join("; "));
      const data = parsed.value;
      expect(data.target).toEqual({ basename: "a.ts", pathHash: sha256("src/a.ts") });
      expect(data.aspects.status).toMatchObject({ state: "available", branch: "main" });
      expect(JSON.stringify(data.aspects.status)).not.toContain(".env");
      expect(data.aspects.diff?.staged?.scope).toBe("staged");
      expect(data.aspects.diff?.unstaged?.scope).toBe("unstaged");
      expect(JSON.stringify(data.aspects.diff)).toContain("staged value");
      expect(JSON.stringify(data.aspects.diff)).toContain("unstaged value");
      expect(data.aspects.blame?.lines).toHaveLength(32);
      expect(data.caps.maxBlameLines).toBe(32);
      expect(data.omissions).toContainEqual({ aspect: "blame", reason: "out-of-budget" });
      const gitDiffs = runner.mock.calls
        .map((call) => call[0] as readonly string[])
        .filter((args) => args.includes("diff"));
      // The path-filtered status also reads the staged digest (PR #4568): an object-id listing,
      // never content, so it is no content diff of the diff aspect.
      const digestListings = gitDiffs.filter((args) => args.includes("--raw"));
      expect(digestListings).toHaveLength(1);
      expect(digestListings[0]).toEqual(expect.arrayContaining(["--cached", "--no-textconv"]));
      const diffCommands = gitDiffs.filter((args) => !args.includes("--raw"));
      expect(diffCommands).toHaveLength(2);
      expect(diffCommands.some((args) => args.includes("--cached"))).toBe(true);
      expect(diffCommands.some((args) => !args.includes("--cached"))).toBe(true);
      const statusCommand = runner.mock.calls
        .map((call) => call[0] as readonly string[])
        .find((args) => args.includes("status"));
      expect(statusCommand?.at(-1)).toBe(":(literal)src/a.ts");
      const blameCommand = runner.mock.calls
        .map((call) => call[0] as readonly string[])
        .find((args) => args.includes("blame"));
      expect(blameCommand).toContain("1,33");
      const records = auditRecords();
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        actionType: "queryGit",
        effectClass: "workspace-read",
        mutating: false,
        targetBasename: "a.ts",
        targetPathHash: sha256("src/a.ts"),
      });
      expect(records[0]).not.toHaveProperty("targetPath");
      const serializedAudit = JSON.stringify(records[0]);
      expect(serializedAudit).not.toContain("staged value");
      expect(serializedAudit).not.toContain("unstaged value");
      expect(serializedAudit).not.toContain("const line");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("requires and reserves workspace-read authority before any git read", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-authority-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = dispatchingGitRunner(root);
    const deps = gitDeps(store, runner);
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            authorityRef: undefined,
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["status"] },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("POLICY_DENIED");
      expect(runner).not.toHaveBeenCalled();
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({
          actionType: "queryGit",
          effectClass: "workspace-read",
          denyReason: "authority-missing",
        }),
      ]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a mismatched audit target before invoking any git read", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-target-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = dispatchingGitRunner(root);
    const deps = gitDeps(store, runner);
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "README.md" },
            queryGit: { path: "src/a.ts", aspects: ["status"] },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("OUT_OF_SCOPE");
      expect(runner).not.toHaveBeenCalled();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns real staged and unstaged file context from a hermetic fixture repository", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-fixture-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    const runGit = (args: readonly string[]): void => {
      execFileSync("git", args, { cwd: root, stdio: "ignore" });
    };
    try {
      runGit(["init", "-q", "-b", "main"]);
      runGit(["config", "user.name", "Keiko Fixture"]);
      runGit(["config", "user.email", "fixture@invalid.example"]);
      runGit(["config", "commit.gpgsign", "false"]);
      const baseline = Array.from(
        { length: 40 },
        (_unused, index) => `export const line${String(index + 1)} = ${String(index + 1)};`,
      );
      writeWorkspaceFile(root, "src/a.ts", `${baseline.join("\n")}\n`);
      writeWorkspaceFile(root, "src/unrelated.ts", "export const unrelated = false;\n");
      runGit(["add", "src/a.ts", "src/unrelated.ts"]);
      runGit(["commit", "-q", "-m", "fixture baseline"]);
      const staged = [...baseline];
      staged[0] = "export const line1 = 100;";
      writeWorkspaceFile(root, "src/a.ts", `${staged.join("\n")}\n`);
      runGit(["add", "src/a.ts"]);
      const mixed = [...staged];
      mixed[10] = "export const line11 = 1100;";
      writeWorkspaceFile(root, "src/a.ts", `${mixed.join("\n")}\n`);
      writeWorkspaceFile(root, "src/unrelated.ts", "export const unrelated = true;\n");
      writeWorkspaceFile(root, ".env", "FIXTURE_SECRET=not-returned\n");
      await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
      const deps = {
        store,
        redactor: buildRedactor({}),
        env: {},
        gitRouteOptions: { timeoutMs: 5_000 },
      } as unknown as UiHandlerDeps;
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["status", "diff", "blame"] },
          }),
        ),
        deps,
      );
      const result = actionResult(response.body);
      expect(response.status).toBe(200);
      expect(result.status).toBe("succeeded");
      const serialized = JSON.stringify(result.data);
      expect(serialized).toContain("line1 = 100");
      expect(serialized).toContain("line11 = 1100");
      expect(serialized).not.toContain("unrelated.ts");
      expect(serialized).not.toContain(".env");
      expect(serialized).not.toContain(root);
      const data = result.data as {
        readonly aspects?: { readonly blame?: { readonly lines?: readonly unknown[] } };
        readonly omissions?: readonly { readonly aspect: string; readonly reason: string }[];
      };
      expect(data.aspects?.blame?.lines).toHaveLength(32);
      expect(data.omissions).toContainEqual({ aspect: "blame", reason: "out-of-budget" });
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a symlink escape before repository resolution or any git read", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-symlink-"));
    const outside = mkdtempSync(join(tmpdir(), "keiko-agent-git-outside-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(outside, "secret.ts", "export const secret = true;\n");
    symlinkSync(outside, join(root, "linked-outside"), "dir");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = dispatchingGitRunner(root);
    const deps = gitDeps(store, runner);
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "linked-outside/secret.ts" },
            queryGit: {
              path: "linked-outside/secret.ts",
              aspects: ["status", "diff", "blame"],
            },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("OUT_OF_SCOPE");
      expect(runner).not.toHaveBeenCalled();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("audits a symlink swapped after admission as a denied boundary action", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-race-"));
    const outside = mkdtempSync(join(tmpdir(), "keiko-agent-git-race-outside-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "export const inside = true;\n");
    writeWorkspaceFile(outside, "secret.ts", "export const secret = true;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = vi.fn((args: readonly string[]) => {
      if (args.includes("rev-parse")) {
        rmSync(join(root, "src", "a.ts"));
        symlinkSync(join(outside, "secret.ts"), join(root, "src", "a.ts"), "file");
        return Promise.resolve(gitOk(`${root}\n`));
      }
      return Promise.resolve(gitResponseFor(root, args));
    });
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["status", "diff", "blame"] },
          }),
        ),
        gitDeps(store, runner),
      );
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("OUT_OF_SCOPE");
      expect(runner.mock.calls.flatMap((call) => call[0])).not.toContain("status");
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({
          actionType: "queryGit",
          disposition: "denied",
          denyReason: "workspace-boundary-escape",
        }),
      ]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("propagates request aborts to an in-flight git read and starts no later aspects", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-abort-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "export const value = true;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    let markStatusStarted: (() => void) | undefined;
    const statusStarted = new Promise<void>((resolveStarted) => {
      markStatusStarted = resolveStarted;
    });
    let observedAbort = false;
    let statusCalls = 0;
    const runner = vi.fn((args: readonly string[], options: GitProcessOptions) => {
      if (args.includes("rev-parse")) return Promise.resolve(gitOk(`${root}\n`));
      if (!args.includes("status")) return Promise.resolve(gitResponseFor(root, args));
      statusCalls += 1;
      if (statusCalls > 1) return Promise.resolve(gitResponseFor(root, args));
      markStatusStarted?.();
      return new Promise<GitProcessResult>((resolveResult) => {
        options.abortSignal?.addEventListener(
          "abort",
          () => {
            observedAbort = true;
            resolveResult(gitFailure());
          },
          { once: true },
        );
      });
    });
    const requestAction = action({
      type: "queryGit",
      expectedContentHash: undefined,
      target: { file: "src/a.ts" },
      queryGit: { path: "src/a.ts", aspects: ["status", "diff", "blame"] },
    });
    const baseContext = context(requestAction);
    const responseEvents = Object.assign(new EventEmitter(), { writableEnded: false });
    const requestContext = {
      ...baseContext,
      res: responseEvents as unknown as ServerResponse,
    };
    try {
      const firstResponse = handleEditorAgentActions(requestContext, gitDeps(store, runner));
      await statusStarted;
      responseEvents.emit("close");
      const cancelled = await firstResponse;
      expect(observedAbort).toBe(true);
      expect(actionResult(cancelled.body).status).toBe("failed");
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({ actionType: "queryGit", outcome: "failed" }),
      ]);
      const invoked = runner.mock.calls.flatMap((call) => call[0]);
      expect(invoked).not.toContain("diff");
      expect(invoked).not.toContain("blame");
      const retry = await handleEditorAgentActions(context(requestAction), gitDeps(store, runner));
      expect(actionResult(retry.body).status).toBe("succeeded");
      expect(statusCalls).toBe(2);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("short-circuits a git read when the request was already destroyed", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-pre-abort-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "export const value = true;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = vi.fn((args: readonly string[], _options: GitProcessOptions) =>
      Promise.resolve(gitResponseFor(root, args)),
    );
    const requestContext = context(
      action({
        type: "queryGit",
        expectedContentHash: undefined,
        target: { file: "src/a.ts" },
        queryGit: { path: "src/a.ts", aspects: ["status", "diff", "blame"] },
      }),
    );
    Object.assign(requestContext.req, { complete: false });
    try {
      const response = await handleEditorAgentActions(requestContext, gitDeps(store, runner));

      expect(actionResult(response.body).status).toBe("failed");
      expect(runner).toHaveBeenCalled();
      expect(runner.mock.calls.every((call) => call[1].abortSignal?.aborted === true)).toBe(true);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps successful aspects when a diff layer is unavailable", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-partial-"));
    // The runner below answers as a repository, so its metadata folder exists as Git's would.
    mkdirSync(join(root, ".git"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "const a = 1;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = vi.fn((args: readonly string[]) => {
      if (args.includes("rev-parse")) return Promise.resolve(gitOk(`${root}\n`));
      if (args.includes("status")) return Promise.resolve(gitOk("## main\0 M src/a.ts\0"));
      if (args.includes("diff") && args.includes("--cached")) {
        return Promise.resolve(gitFailure());
      }
      return Promise.resolve(gitResponseFor(root, args));
    });
    const diagnostics: ServerDiagnosticRecord[] = [];
    const deps = {
      ...gitDeps(store, runner),
      diagnostics: {
        record: (record: ServerDiagnosticRecord): void => void diagnostics.push(record),
      },
    } as UiHandlerDeps;
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["diff", "blame"] },
          }),
        ),
        deps,
      );
      const result = actionResult(response.body);
      expect(result.status).toBe("succeeded");
      const data = result.data as {
        readonly aspects?: Readonly<Record<string, unknown>>;
        readonly omissions?: readonly { readonly aspect: string; readonly reason: string }[];
      };
      expect(isRecord(data.aspects?.blame)).toBe(true);
      expect(data.omissions).toContainEqual({
        aspect: "diff",
        scope: "staged",
        reason: "unavailable",
        machineReason: "git-error",
      });
      expect(JSON.stringify(data.aspects?.diff)).toContain("unstaged value");
      expect(diagnostics).toMatchObject([
        expect.objectContaining({
          correlationId: "action-1",
          operation: "editor.agent.queryGit.diff",
        }),
      ]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a timed-out Git status as a Git failure, not a malformed answer", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-timeout-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "const a = 1;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = vi.fn((args: readonly string[]) =>
      Promise.resolve(
        args.includes("status")
          ? { ...gitFailure(), exitCode: null, timedOut: true }
          : gitResponseFor(root, args),
      ),
    );
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["status", "blame"] },
          }),
        ),
        gitDeps(store, runner),
      );
      const data = actionResult(response.body).data as { readonly omissions?: unknown };
      expect(data.omissions).toContainEqual(
        expect.objectContaining({ aspect: "status", machineReason: "git-error" }),
      );
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("retains the staged diff when the unstaged layer is unavailable", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-partial-unstaged-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "const a = 1;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = vi.fn((args: readonly string[]) => {
      if (args.includes("rev-parse")) return Promise.resolve(gitOk(`${root}\n`));
      if (args.includes("status")) return Promise.resolve(gitOk("## main\0 M src/a.ts\0"));
      if (args.includes("diff") && !args.includes("--cached")) {
        return Promise.resolve(gitFailure());
      }
      return Promise.resolve(gitResponseFor(root, args));
    });
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["diff"] },
          }),
        ),
        gitDeps(store, runner),
      );
      const parsed = parseEditorAgentQueryGitData(actionResult(response.body).data);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) throw new Error(parsed.errors.join("; "));
      expect(JSON.stringify(parsed.value.aspects.diff?.staged)).toContain("staged value");
      expect(parsed.value.aspects.diff?.unstaged).toBeUndefined();
      expect(parsed.value.omissions).toContainEqual({
        aspect: "diff",
        scope: "unstaged",
        reason: "unavailable",
        machineReason: "git-error",
      });
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("drops an oversized aspect with explicit omission before retaining the result", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-budget-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "const a = 1;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const largeLines = Array.from(
      { length: 300 },
      (_unused, index) => `+${String(index).padStart(4, "0")}${"x".repeat(1_000)}`,
    );
    const largeDiff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,0 +1,300 @@",
      ...largeLines,
      "",
    ].join("\n");
    const runner = vi.fn((args: readonly string[]) => {
      if (args.includes("rev-parse")) return Promise.resolve(gitOk(`${root}\n`));
      if (args.includes("status")) return Promise.resolve(gitOk("## main\0 M src/a.ts\0"));
      if (args.includes("diff")) return Promise.resolve(gitOk(largeDiff));
      return Promise.resolve(gitResponseFor(root, args));
    });
    const deps = gitDeps(store, runner);
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["status", "diff"] },
          }),
        ),
        deps,
      );
      const result = actionResult(response.body);
      expect(Buffer.byteLength(JSON.stringify(result.data), "utf8")).toBeLessThanOrEqual(
        192 * 1024,
      );
      const data = result.data as {
        readonly aspects?: Readonly<Record<string, unknown>>;
        readonly omissions?: readonly { readonly aspect: string; readonly reason: string }[];
      };
      expect(isRecord(data.aspects?.status)).toBe(true);
      expect(data.omissions).toContainEqual({ aspect: "diff", reason: "out-of-budget" });
      expect(data.aspects).not.toHaveProperty("diff");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("redacts diff and blame content before returning agent data", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-redaction-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    writeWorkspaceFile(root, "src/a.ts", "const a = 1;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const secret = "sk-git-query-redaction-1234567890abcdef";
    const runner = vi.fn((args: readonly string[]) => {
      if (args.includes("rev-parse")) return Promise.resolve(gitOk(`${root}\n`));
      if (args.includes("status")) return Promise.resolve(gitOk("## main\0 M src/a.ts\0"));
      if (args.includes("diff")) {
        return Promise.resolve(
          gitOk(
            `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+${secret}\n`,
          ),
        );
      }
      if (args.includes("blame")) {
        return Promise.resolve(
          gitOk(
            `0000000000000000000000000000000000000000 1 1 1\nauthor Alice\nauthor-time 1700000000\nauthor-tz +0000\nsummary ${secret}\n\t${secret}\n`,
          ),
        );
      }
      return Promise.resolve(gitOk(""));
    });
    const deps = {
      ...gitDeps(store, runner),
      redactor: buildRedactor({ KEIKO_DEFAULT_API_KEY: secret }),
    } as UiHandlerDeps;
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "src/a.ts" },
            queryGit: { path: "src/a.ts", aspects: ["diff", "blame"] },
          }),
        ),
        deps,
      );
      const serialized = JSON.stringify(actionResult(response.body).data);
      expect(serialized).not.toContain(secret);
      expect(serialized).toContain("[REDACTED]");
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("redacts a secret-shaped target basename from results, replay state, and audit", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-target-redaction-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    const secret = "sk-query-target-1234567890abcdef";
    const path = `src/${secret}.ts`;
    writeWorkspaceFile(root, path, "export const value = true;\n");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: path });
    const runner = dispatchingGitRunner(root);
    const deps = {
      ...gitDeps(store, runner),
      redactor: buildRedactor({ KEIKO_DEFAULT_API_KEY: secret }),
    } as UiHandlerDeps;
    const request = action({
      type: "queryGit",
      expectedContentHash: undefined,
      target: { file: path },
      queryGit: { path, aspects: ["status"] },
    });
    try {
      const first = await handleEditorAgentActions(context(request), deps);
      const replay = await handleEditorAgentActions(context(request), deps);
      expect(JSON.stringify(first.body)).not.toContain(secret);
      expect(JSON.stringify(replay.body)).not.toContain(secret);
      expect(JSON.stringify(auditRecords())).not.toContain(secret);
      expect(actionResult(replay.body).data).toEqual(actionResult(first.body).data);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a sensitive git-query target before invoking any git read (AC3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-deny-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = dispatchingGitRunner(root);
    const deps = gitDeps(store, runner);
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: ".env" },
            queryGit: { path: ".env", aspects: ["status", "diff", "blame"] },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(403);
      expect(actionConflictCode(response.body)).toBe("OUT_OF_SCOPE");
      expect(runner).not.toHaveBeenCalled();
      expect(auditRecords()).toMatchObject([
        expect.objectContaining({
          actionType: "queryGit",
          disposition: "denied",
          denyReason: "denied-sensitive-path",
        }),
      ]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a workspace-escaping git-query target before invoking any git read (AC3)", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-agent-git-escape-"));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    await registerLiveSnapshot({ workspaceRoot: root, activeFile: "src/a.ts" });
    const runner = dispatchingGitRunner(root);
    const deps = gitDeps(store, runner);
    try {
      const response = await handleEditorAgentActions(
        context(
          action({
            type: "queryGit",
            expectedContentHash: undefined,
            target: { file: "../escape.ts" },
            queryGit: { path: "../escape.ts", aspects: ["status"] },
          }),
        ),
        deps,
      );
      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ error: { code: "INVALID_REQUEST" } });
      expect(runner).not.toHaveBeenCalled();
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ─── Original tests (unchanged) ────────────────────────────────────────────────────────────────

describe("editor agent routes", () => {
  it("lists only browser sessions with a live authenticated bridge", async () => {
    const registered = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: snapshot(),
        },
        "/api/editor/agent/snapshot",
      ),
    );
    expect(registered.status).toBe(200);
    expect(handleEditorAgentSessions().body).toEqual({ sessions: [] });
    const capability = responseBridgeCapability(registered.body);
    if (capability === undefined) throw new Error("expected bridge capability");
    const bridge = connectBridge("session-1", capability);
    expect(handleEditorAgentSessions().body).toMatchObject({
      sessions: [expect.objectContaining({ sessionId: "session-1" })],
    });
    bridge.close();
    expect(handleEditorAgentSessions().body).toEqual({ sessions: [] });
  });

  it("switches pane discovery by bridge liveness while retaining idle snapshots", async () => {
    await registerSnapshotOnly({ sessionId: "pane-session-1", windowId: "window-pane-1" });
    await registerSnapshotOnly({ sessionId: "pane-session-2", windowId: "window-pane-2" });
    const firstCapability = bridgeDecisionCapabilities.get("pane-session-1");
    const secondCapability = bridgeDecisionCapabilities.get("pane-session-2");
    if (firstCapability === undefined || secondCapability === undefined) {
      throw new Error("expected pane bridge capabilities");
    }

    const first = connectBridge("pane-session-1", firstCapability);
    expect(handleEditorAgentSessions().body).toMatchObject({
      sessions: [{ sessionId: "pane-session-1" }],
    });
    first.close();
    const second = connectBridge("pane-session-2", secondCapability);
    expect(handleEditorAgentSessions().body).toMatchObject({
      sessions: [{ sessionId: "pane-session-2" }],
    });
    expect(editorAgentRegistry.snapshotFor("pane-session-1")).toBeDefined();
    expect(editorAgentRegistry.snapshotFor("pane-session-2")).toBeDefined();
    second.close();
  });

  it("replaces stale liveness when one browser stream reconnects with a new pane session", async () => {
    await registerSnapshotOnly({ sessionId: "pane-session-1", windowId: "window-pane-1" });
    await registerSnapshotOnly({ sessionId: "pane-session-2", windowId: "window-pane-2" });
    const firstCapability = bridgeDecisionCapabilities.get("pane-session-1");
    const secondCapability = bridgeDecisionCapabilities.get("pane-session-2");
    if (firstCapability === undefined || secondCapability === undefined) {
      throw new Error("expected pane bridge capabilities");
    }
    const streamId = "f".repeat(32);

    connectBridge("pane-session-1", firstCapability, streamId);
    connectBridge("pane-session-2", secondCapability, streamId);

    expect(editorAgentRegistry.hasLiveBridge("pane-session-1")).toBe(false);
    expect(editorAgentRegistry.hasLiveBridge("pane-session-2")).toBe(true);
    expect(handleEditorAgentSessions().body).toMatchObject({
      sessions: [{ sessionId: "pane-session-2" }],
    });
  });

  it("issues one bridge capability and never exposes it through session discovery or global SSE", async () => {
    const observer = connectBridge(undefined);
    const registered = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: { ...snapshot(), textMode: "activeFile", text: "PRIVATE_SNAPSHOT_TEXT" },
        },
        "/api/editor/agent/snapshot",
      ),
    );
    const capability = responseBridgeCapability(registered.body);
    if (capability === undefined) throw new Error("expected bridge capability");
    const bridge = connectBridge("session-1", capability);

    expect(capability).toHaveLength(EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS);
    const discovery = JSON.stringify(handleEditorAgentSessions().body);
    expect(discovery).not.toContain(capability);
    expect(discovery).not.toContain("PRIVATE_SNAPSHOT_TEXT");
    expect(handleEditorAgentSessions().body).toMatchObject({
      sessions: [{ textMode: "none" }],
    });
    expect(observer.frames()).not.toContain("PRIVATE_SNAPSHOT_TEXT");
    expect(observer.frames()).not.toContain(capability);
    bridge.close();
    observer.close();
  });

  it("rotates a stale capability only while the existing session is idle", async () => {
    const registered = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: snapshot(),
        },
        "/api/editor/agent/snapshot",
      ),
    );
    const capability = responseBridgeCapability(registered.body);
    if (capability === undefined) throw new Error("expected bridge capability");
    const takeover = { ...snapshot(), workspaceRoot: "/forged", updatedAt: 2 };

    const missing = await handleEditorAgentSnapshot(
      context(
        { schemaVersion: EDITOR_AGENT_SCHEMA_VERSION, kind: "snapshot", snapshot: takeover },
        "/api/editor/agent/snapshot",
      ),
    );
    expect(missing.status).toBe(200);
    const rotated = responseBridgeCapability(missing.body);
    if (rotated === undefined) throw new Error("expected rotated bridge capability");
    const bridge = connectBridge("session-1", rotated);
    expect(bridge.outcome).toBe(STREAMING);

    const wrongWhileLive = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: takeover,
          bridgeDecisionCapability: "B".repeat(
            EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS,
          ),
        },
        "/api/editor/agent/snapshot",
      ),
    );
    const refreshed = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: { ...snapshot(), updatedAt: 3 },
          bridgeDecisionCapability: rotated,
        },
        "/api/editor/agent/snapshot",
      ),
    );

    expect(wrongWhileLive.status).toBe(403);
    expect(refreshed.status).toBe(200);
    expect(responseBridgeCapability(refreshed.body)).toBeUndefined();
    expect(editorAgentRegistry.snapshotFor("session-1")?.workspaceRoot).toBe("/repo");
    expect(JSON.stringify(wrongWhileLive.body)).not.toContain(rotated);
    expect(capability).not.toBe(rotated);
    bridge.close();
  });

  it("requires an active browser bridge before queueing write actions", async () => {
    const result = await handleEditorAgentActions(context(action()));
    expect(result.status).toBe(409);
    expect(actionResultStatus(result.body)).toBe("conflict");
  });

  it("queues actions idempotently and rejects divergent replays", async () => {
    await registerSnapshot();
    const first = await handleEditorAgentActions(context(action()));
    const replay = await handleEditorAgentActions(context(action()));
    const divergent = await handleEditorAgentActions(context(action({ type: "format" })));

    expect(first.status).toBe(202);
    expect(replay.status).toBe(200);
    expect(divergent.status).toBe(409);
  });

  it("rejects an out-of-enum action origin at the route boundary (#2119)", async () => {
    const result = await handleEditorAgentActions(
      context({ ...action(), origin: "chat:conversation-content" }),
    );
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "INVALID_REQUEST" } });
  });

  it("opens an SSE stream with a ready frame", () => {
    const writes: string[] = [];
    const res = {
      writeHead: vi.fn(),
      write: vi.fn((chunk: string) => {
        writes.push(chunk);
        return true;
      }),
      on: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse;
    const req = {
      on: vi.fn(),
    } as unknown as IncomingMessage;
    const result = handleEditorAgentEvents({
      correlationId: undefined,
      req,
      res,
      params: {},
      url: new URL("http://localhost/api/editor/agent/events"),
    });
    expect(result).toBe(STREAMING);
    expect(writes.join("")).toContain("event: ready");
  });

  it("authenticates every session-scoped SSE bridge without exposing capabilities", async () => {
    await registerSnapshotOnly();
    await registerSnapshotOnly({ sessionId: "session-2" });
    const first = bridgeDecisionCapabilities.get("session-1");
    const second = bridgeDecisionCapabilities.get("session-2");
    if (first === undefined || second === undefined) throw new Error("expected capabilities");

    const missing = connectBridge("session-1", null);
    const wrong = connectBridge("session-1", "B".repeat(43));
    const crossSession = connectBridge("session-1", second);
    const authenticated = connectBridge(["session-1", "session-2"]);

    for (const rejected of [missing, wrong, crossSession]) {
      expect(rejected.outcome).toMatchObject({
        status: 403,
        body: { error: { code: "BRIDGE_CAPABILITY_INVALID" } },
      });
      expect(rejected.frames()).toBe("");
      expect(JSON.stringify(rejected.outcome)).not.toContain(first);
      expect(JSON.stringify(rejected.outcome)).not.toContain(second);
    }
    expect(authenticated.outcome).toBe(STREAMING);
    expect(authenticated.frames()).toContain("event: ready");
    expect(authenticated.requestUrl()).not.toContain("bridgeDecisionCapability");
    expect(authenticated.contextUrl()).not.toContain("bridgeDecisionCapability");
    expect(authenticated.contextUrl()).toContain("sessionId=session-1");
    expect(authenticated.contextUrl()).toContain("sessionId=session-2");
    expect(crossSession.requestUrl()).not.toContain("bridgeDecisionCapability");
    expect(crossSession.contextUrl()).not.toContain("bridgeDecisionCapability");
    expect(crossSession.contextUrl()).toContain("sessionId=session-1");
    authenticated.close();
  });
});

describe("editor agent routes diagnostics detail (Issue #2118)", () => {
  const diagnostic = {
    severity: "hint",
    range: { start: { line: 3, character: 5 }, end: { line: 3, character: 11 } },
    message: "Use readonly",
  } as const;

  it("round-trips valid diagnostic detail through ingestion and read projection", async () => {
    const diagnosticsDetail = { items: [diagnostic], truncated: false } as const;
    const posted = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: { ...snapshot(), diagnosticsDetail },
        },
        "/api/editor/agent/snapshot",
      ),
    );
    const read = await handleEditorAgentSnapshot(
      context(
        { schemaVersion: EDITOR_AGENT_SCHEMA_VERSION, textMode: "activeFile" },
        "/api/editor/agent/snapshot",
      ),
    );

    expect(posted.status).toBe(200);
    expect(responseSnapshot(posted.body).diagnosticsDetail).toEqual(diagnosticsDetail);
    expect(responseSnapshot(read.body).diagnosticsDetail).toEqual(diagnosticsDetail);
  });

  it("removes diagnostic detail from default reads and session discovery", async () => {
    const diagnosticsDetail = { items: [diagnostic], truncated: false } as const;
    const posted = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: { ...snapshot(), diagnosticsDetail },
        },
        "/api/editor/agent/snapshot",
      ),
    );
    const capability = responseBridgeCapability(posted.body);
    if (capability === undefined) throw new Error("expected bridge capability");
    const bridge = connectBridge("session-1", capability);
    const read = await handleEditorAgentSnapshot(
      context({ schemaVersion: EDITOR_AGENT_SCHEMA_VERSION }, "/api/editor/agent/snapshot"),
    );

    expect(read.body).not.toHaveProperty("snapshot.diagnosticsDetail");
    expect(handleEditorAgentSessions().body).not.toHaveProperty("sessions.0.diagnosticsDetail");
    expect(JSON.stringify(read.body)).not.toContain("Use readonly");
    expect(JSON.stringify(handleEditorAgentSessions().body)).not.toContain("Use readonly");
    bridge.close();
  });

  it("keeps omitted diagnostic detail absent on ingestion and read", async () => {
    const posted = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: snapshot(),
        },
        "/api/editor/agent/snapshot",
      ),
    );
    const read = await handleEditorAgentSnapshot(
      context({ schemaVersion: EDITOR_AGENT_SCHEMA_VERSION }, "/api/editor/agent/snapshot"),
    );

    expect(posted.body).not.toHaveProperty("snapshot.diagnosticsDetail");
    expect(read.body).not.toHaveProperty("snapshot.diagnosticsDetail");
  });

  it("preserves an upstream diagnostic truncation marker", async () => {
    editorAgentRegistry.registerSnapshot(
      {
        ...snapshot(),
        diagnosticsDetail: { items: [diagnostic], truncated: true },
      },
      "d".repeat(64),
    );

    const result = await handleEditorAgentSnapshot(
      context(
        { schemaVersion: EDITOR_AGENT_SCHEMA_VERSION, textMode: "activeFile" },
        "/api/editor/agent/snapshot",
      ),
    );

    expect(responseSnapshot(result.body).diagnosticsDetail).toEqual({
      items: [diagnostic],
      truncated: true,
    });
  });

  it.each([
    [
      "an oversized item list",
      {
        items: Array.from({ length: EDITOR_AGENT_DIAGNOSTICS_MAX_ITEMS + 1 }, () => diagnostic),
        truncated: false,
      },
    ],
    [
      "an overlength message",
      {
        items: [
          {
            ...diagnostic,
            message: "x".repeat(EDITOR_AGENT_DIAGNOSTIC_MESSAGE_MAX_CHARS + 1),
          },
        ],
        truncated: false,
      },
    ],
  ])("rejects %s at ingestion", async (_case, diagnosticsDetail) => {
    const result = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: { ...snapshot(), diagnosticsDetail },
        },
        "/api/editor/agent/snapshot",
      ),
    );

    expect(result).toEqual({
      status: 400,
      body: {
        error: {
          code: "INVALID_REQUEST",
          message: "snapshot must be a valid editor agent session snapshot",
        },
      },
    });
  });

  it("re-caps invalid registry detail on an explicitly detailed read projection", async () => {
    const unicodeCharacter = "\u{1f600}";
    const diagnosticsSummary = { errors: 1, warnings: 2, infos: 3 };
    const invalidSnapshot = {
      ...snapshot(),
      diagnosticsSummary,
      diagnosticsDetail: {
        items: Array.from({ length: EDITOR_AGENT_DIAGNOSTICS_MAX_ITEMS + 1 }, () => ({
          ...diagnostic,
          message: unicodeCharacter.repeat(EDITOR_AGENT_DIAGNOSTIC_MESSAGE_MAX_CHARS + 1),
        })),
        truncated: false,
      },
    } as unknown as EditorAgentSessionSnapshot;
    editorAgentRegistry.registerSnapshot(invalidSnapshot, "d".repeat(64));

    const result = await handleEditorAgentSnapshot(
      context(
        { schemaVersion: EDITOR_AGENT_SCHEMA_VERSION, textMode: "activeFile" },
        "/api/editor/agent/snapshot",
      ),
    );
    const shaped = responseSnapshot(result.body);
    const detail = shaped.diagnosticsDetail;

    expect(isEditorAgentSessionSnapshot(shaped)).toBe(true);
    expect(shaped.diagnosticsSummary).toEqual(diagnosticsSummary);
    expect(detail?.items).toHaveLength(EDITOR_AGENT_DIAGNOSTICS_MAX_ITEMS);
    expect(Array.from(detail?.items[0]?.message ?? "")).toHaveLength(
      EDITOR_AGENT_DIAGNOSTIC_MESSAGE_MAX_CHARS,
    );
    expect(detail?.items[0]?.message).toBe(
      unicodeCharacter.repeat(EDITOR_AGENT_DIAGNOSTIC_MESSAGE_MAX_CHARS),
    );
    expect(detail?.truncated).toBe(true);
  });
});

// ─── Issue #1394 preflight checks (ADR-0058 D2) ───────────────────────────────────────────────

describe("editor agent routes — Issue #1394 preflight checks", () => {
  // ── Conflict code helper ──────────────────────────────────────────────────────────────────────

  // ── AC1: version / hash mismatch (existing preflight, confirmed with structured codes) ───────

  it("returns 409 VERSION_MISMATCH when expectedDocumentVersion hash mismatches", async () => {
    await registerSnapshot();
    const mismatchedVersion = { sizeBytes: 1, modifiedAt: 1, contentHash: "b".repeat(64) };
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "save",
          idempotencyKey: "ik-vmm",
          actionId: "a-vmm",
          expectedDocumentVersion: mismatchedVersion,
          expectedContentHash: undefined,
        }),
      ),
    );
    expect(result.status).toBe(409);
    expect(actionResultStatus(result.body)).toBe("conflict");
    expect(actionConflictCode(result.body)).toBe("VERSION_MISMATCH");
  });

  it("returns 409 CONTENT_HASH_MISMATCH when expectedContentHash mismatches", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "save",
          idempotencyKey: "ik-chm",
          actionId: "a-chm",
          expectedDocumentVersion: undefined,
          expectedContentHash: "c".repeat(64),
        }),
      ),
    );
    expect(result.status).toBe(409);
    expect(actionResultStatus(result.body)).toBe("conflict");
    expect(actionConflictCode(result.body)).toBe("CONTENT_HASH_MISMATCH");
  });

  // ── AC2: structural edit validation (INVALID_EDITS) ─────────────────────────────────────────

  it("returns 409 INVALID_EDITS for an applyTextEdits action with an inverted range", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "applyTextEdits",
          idempotencyKey: "ik-inv",
          actionId: "a-inv",
          expectedContentHash: undefined,
          expectedDocumentVersion: undefined,
          textEdits: [
            {
              range: { start: { line: 5, character: 0 }, end: { line: 2, character: 0 } },
              newText: "bad",
            },
          ],
        }),
      ),
    );
    expect(result.status).toBe(409);
    expect(actionResultStatus(result.body)).toBe("conflict");
    expect(actionConflictCode(result.body)).toBe("INVALID_EDITS");
  });

  it("returns 409 INVALID_EDITS for same-line inverted range (end char before start char)", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "applyTextEdits",
          idempotencyKey: "ik-inv2",
          actionId: "a-inv2",
          expectedContentHash: undefined,
          expectedDocumentVersion: undefined,
          textEdits: [
            {
              range: { start: { line: 2, character: 10 }, end: { line: 2, character: 3 } },
              newText: "bad",
            },
          ],
        }),
      ),
    );
    expect(result.status).toBe(409);
    expect(actionConflictCode(result.body)).toBe("INVALID_EDITS");
  });

  it("returns 400 INVALID_REQUEST for an applyTextEdits action with a negative coordinate (fails contract parsing)", async () => {
    // Negative line/character values are rejected by isNonNegativeInteger in the contract parser
    // BEFORE preflight runs, so the response is 400 INVALID_REQUEST not 409.
    // The INVALID_EDITS path for negative coords is covered at the validator unit level in
    // editor-agent.test.ts (validateAgentTextEdits returns an error string for negatives).
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        // This body is intentionally NOT an EditorAgentAction because -1 fails isNonNegativeInteger.
        {
          schemaVersion: "1",
          actionId: "a-neg",
          idempotencyKey: "ik-neg",
          sessionId: "session-1",
          type: "applyTextEdits",
          textEdits: [
            {
              range: { start: { line: -1, character: 0 }, end: { line: 0, character: 5 } },
              newText: "x",
            },
          ],
        },
      ),
    );
    expect(result.status).toBe(400);
  });

  // ── AC5: containment check (OUT_OF_SCOPE) ───────────────────────────────────────────────────

  it("returns 409 OUT_OF_SCOPE for an applyTextEdits action targeting an absolute path", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "applyTextEdits",
          idempotencyKey: "ik-abs",
          actionId: "a-abs",
          target: { file: "/abs/x" },
          expectedContentHash: undefined,
          expectedDocumentVersion: undefined,
          textEdits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
              newText: "x",
            },
          ],
        }),
      ),
    );
    expect(result.status).toBe(409);
    expect(actionResultStatus(result.body)).toBe("conflict");
    expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
  });

  it("returns 409 OUT_OF_SCOPE for an applyTextEdits action targeting a path with '..'", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "applyTextEdits",
          idempotencyKey: "ik-dotdot",
          actionId: "a-dotdot",
          target: { file: "../escape/secret.ts" },
          expectedContentHash: undefined,
          expectedDocumentVersion: undefined,
          textEdits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              newText: "x",
            },
          ],
        }),
      ),
    );
    expect(result.status).toBe(409);
    expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
  });

  it("returns 409 OUT_OF_SCOPE for an applyTextEdits action targeting a Windows drive path", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "applyTextEdits",
          idempotencyKey: "ik-win",
          actionId: "a-win",
          target: { file: "C:/evil.ts" },
          expectedContentHash: undefined,
          expectedDocumentVersion: undefined,
          textEdits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
              newText: "x",
            },
          ],
        }),
      ),
    );
    expect(result.status).toBe(409);
    expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
  });

  // ── applyPatch preflight: OUT_OF_SCOPE scenarios ─────────────────────────────────────────────

  describe("applyPatch preflight — OUT_OF_SCOPE (Issue #1394)", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "keiko-agent-test-"));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
      _resetEditorAgentStateForTests();
    });

    it("returns 409 OUT_OF_SCOPE for a multi-file unified diff", async () => {
      await registerSnapshot(tmpDir);

      // Create both files the diff touches so path resolution succeeds.
      writeFileSync(join(tmpDir, "a.ts"), "const a = 1;\n", "utf8");
      writeFileSync(join(tmpDir, "b.ts"), "const b = 2;\n", "utf8");

      const multiFileDiff = [
        "--- a/a.ts",
        "+++ b/a.ts",
        "@@ -1,1 +1,1 @@",
        "-const a = 1;",
        "+const a = 10;",
        "--- a/b.ts",
        "+++ b/b.ts",
        "@@ -1,1 +1,1 @@",
        "-const b = 2;",
        "+const b = 20;",
      ].join("\n");

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-multifile",
            actionId: "a-multifile",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
            patch: multiFileDiff,
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
    });

    it("returns 409 OUT_OF_SCOPE for a binary diff (GIT binary patch marker)", async () => {
      await registerSnapshot(tmpDir);

      const binaryDiff = [
        "diff --git a/img.png b/img.png",
        "index 0000000..1111111 100644",
        "GIT binary patch",
        "literal 10",
        "zcmZQz0MBk=",
        "",
      ].join("\n");

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-binary",
            actionId: "a-binary",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
            patch: binaryDiff,
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
    });

    it("returns 409 OUT_OF_SCOPE when patch target.file contains '..'", async () => {
      await registerSnapshot(tmpDir);

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-patchdotdot",
            actionId: "a-patchdotdot",
            target: { file: "../outside.ts" },
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
            patch: "--- a/../outside.ts\n+++ b/../outside.ts\n@@ -1 +1 @@\n-old\n+new\n",
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
    });
  });

  // ── applyPatch preflight: INVALID_EDITS scenarios ────────────────────────────────────────────

  describe("applyPatch preflight — INVALID_EDITS (Issue #1394)", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "keiko-agent-test-"));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
      _resetEditorAgentStateForTests();
    });

    it("returns 409 INVALID_EDITS for a malformed/empty diff", async () => {
      await registerSnapshot(tmpDir);

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-malformed",
            actionId: "a-malformed",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
            patch: "this is not a unified diff at all",
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("INVALID_EDITS");
    });

    it("returns 409 INVALID_EDITS for an empty patch string", async () => {
      await registerSnapshot(tmpDir);

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-empty",
            actionId: "a-empty",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
            patch: "",
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("INVALID_EDITS");
    });
  });

  // ── applyPatch: valid single-file patch — 202 queued + emitted textEdits ─────────────────────

  describe("applyPatch — valid single-file patch (Issue #1394 EMIT INVARIANT)", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "keiko-agent-valid-"));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
      _resetEditorAgentStateForTests();
    });

    it("returns 202 queued for a valid single-file patch against an existing file", async () => {
      // Arrange: write the pre-image to disk so validatePatch + computeFileContent can read it.
      const srcDir = join(tmpDir, "src");
      mkdirSync(srcDir);
      const filePath = join(srcDir, "widget.ts");
      const preImage = "export const VALUE = 1;\n";
      writeFileSync(filePath, preImage, "utf8");

      // snapshot.activeFile must equal the patch's single file path so deriveAgentPatchTextEdits
      // does not reject the patch as targeting a different file than the open buffer.
      await registerSnapshot(tmpDir, "src/widget.ts");

      const validSingleFileDiff = [
        "--- a/src/widget.ts",
        "+++ b/src/widget.ts",
        "@@ -1,1 +1,1 @@",
        "-export const VALUE = 1;",
        "+export const VALUE = 42;",
      ].join("\n");

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-valid",
            actionId: "a-valid",
            // #1391 AC2: write actions must pin a revision. The hash matches the registered snapshot,
            // so the precondition is satisfied and the patch queues normally.
            expectedContentHash: HASH,
            patch: validSingleFileDiff,
          }),
        ),
      );

      expect(result.status).toBe(202);
      expect(actionResultStatus(result.body)).toBe("queued");
    });

    // Cursor review, PR #3381: the boundary check was repaired to run through the port a managed
    // task worktree's access minted, but `inspectAdmissionAction` still hardcoded the plain node
    // port for `applyPatch`, so a single-file patch inside such a worktree failed preflight as
    // OUT_OF_SCOPE / INVALID_EDITS. The managed port is the ONLY source of the pre-image here — the
    // bytes on disk do not match the patch — so reverting that hunk turns this 202 into a conflict.
    it("inspects an applyPatch pre-image through the port the managed access resolved", async () => {
      const srcDir = join(tmpDir, "src");
      mkdirSync(srcDir);
      const preImage = "export const VALUE = 1;\n";
      // Same byte length as the pre-image (so nothing downstream reports the file as changed
      // mid-validation) but a different value, which the patch context cannot match.
      writeFileSync(join(srcDir, "widget.ts"), "export const VALUE = 9;\n", "utf8");
      await registerSnapshot(tmpDir, "src/widget.ts");
      const accessFs = forwardWorkspaceFs(nodeWorkspaceFs);
      const accessRead = vi
        .spyOn(accessFs, "readFileUtf8")
        .mockImplementation((path: string): string =>
          path === join(srcDir, "widget.ts") ? preImage : nodeWorkspaceFs.readFileUtf8(path),
        );
      const deps = {
        workspaceRootAccessResolver: (requestedRoot: string): WorkspaceRootAccessOutcome =>
          grantedWorkspaceRootAccess({
            kind: "managed-task",
            canonicalRoot: requestedRoot,
            fs: accessFs,
            repositoryRoot: requestedRoot,
          }),
      } satisfies Parameters<typeof handleEditorAgentActions>[1];

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-managed-patch",
            actionId: "a-managed-patch",
            expectedContentHash: HASH,
            patch: [
              "--- a/src/widget.ts",
              "+++ b/src/widget.ts",
              "@@ -1,1 +1,1 @@",
              "-export const VALUE = 1;",
              "+export const VALUE = 42;",
            ].join("\n"),
          }),
        ),
        deps,
      );

      expect(result.status).toBe(202);
      expect(actionResultStatus(result.body)).toBe("queued");
      expect(accessRead).toHaveBeenCalledWith(join(srcDir, "widget.ts"));
      expect(JSON.stringify(result.body)).not.toContain("VALUE = 9");
    });

    it("preserves chat origin on queued applyPatch and emits content-free audit (#2119)", async () => {
      const relativePath = "src/chat-origin.ts";
      const srcDir = join(tmpDir, "src");
      mkdirSync(srcDir);
      writeFileSync(join(srcDir, "chat-origin.ts"), "CHAT_PATCH_BEFORE\n", "utf8");
      await registerSnapshot(tmpDir, relativePath);
      const observer = connectBridge("session-1");
      const patch = [
        `--- a/${relativePath}`,
        `+++ b/${relativePath}`,
        "@@ -1,1 +1,1 @@",
        "-CHAT_PATCH_BEFORE",
        "+CHAT_PATCH_AFTER",
      ].join("\n");
      const proposed = {
        ...action({
          type: "applyPatch",
          actionId: "a-chat-patch",
          idempotencyKey: "ik-chat-patch",
          origin: "chat",
          target: {
            file: relativePath,
            selection: {
              start: { line: 0, character: 0 },
              end: { line: 0, character: 1 },
            },
          },
          patch,
        }),
        prompt: "AUDIT_CHAT_PROMPT",
      };

      const result = await handleEditorAgentActions(context(proposed));

      expect(result.status).toBe(202);
      expect(lastEmittedAction(observer.frames()).origin).toBe("chat");
      const records = auditRecords();
      expect(records).toHaveLength(1);
      expect(records[0]?.origin).toBe("chat");
      expect(records[0]?.targetPath).toBe(relativePath);
      const serialized = JSON.stringify(records);
      expect(serialized).not.toContain(patch);
      for (const forbidden of [
        "CHAT_PATCH_BEFORE",
        "CHAT_PATCH_AFTER",
        "AUDIT_CHAT_PROMPT",
        "selection",
      ]) {
        expect(serialized).not.toContain(forbidden);
      }
    });

    it("captures emitted action textEdits via SSE subscriber for a valid patch", async () => {
      // Arrange: write the pre-image to disk.
      const srcDir = join(tmpDir, "src");
      mkdirSync(srcDir);
      const filePath = join(srcDir, "calc.ts");
      const preImage = "export const X = 1;\n";
      writeFileSync(filePath, preImage, "utf8");

      // snapshot.activeFile must equal the patch's single file path (F3 guard in server).
      await registerSnapshot(tmpDir, "src/calc.ts");

      // Tap the SSE subscriber by setting up a fake response.
      const emittedFrames: string[] = [];
      const fakeRes = {
        writeHead: vi.fn(),
        write: vi.fn((chunk: string) => {
          emittedFrames.push(chunk);
          return true;
        }),
        on: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      } as unknown as ServerResponse;
      const fakeReq = { on: vi.fn() } as unknown as IncomingMessage;
      const capability = bridgeDecisionCapabilities.get("session-1");
      if (capability === undefined) throw new Error("expected bridge capability");
      handleEditorAgentEvents({
        correlationId: undefined,
        req: fakeReq,
        res: fakeRes,
        params: {},
        url: new URL(
          `http://localhost/api/editor/agent/events?sessionId=session-1&bridgeStreamId=${"e".repeat(32)}&bridgeDecisionCapability=${encodeURIComponent(capability)}`,
        ),
      });

      const validDiff = [
        "--- a/src/calc.ts",
        "+++ b/src/calc.ts",
        "@@ -1,1 +1,1 @@",
        "-export const X = 1;",
        "+export const X = 99;",
      ].join("\n");

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-emit",
            actionId: "a-emit",
            // #1391 AC2: pin the revision (hash matches the registered snapshot) so the patch queues.
            expectedContentHash: HASH,
            patch: validDiff,
          }),
        ),
      );

      // The server should have queued the action.
      expect(result.status).toBe(202);

      // Extract and parse the SSE frames.
      const actionFrames = emittedFrames.filter((f) => f.includes("editor-agent:action"));
      expect(actionFrames.length).toBeGreaterThanOrEqual(1);

      const lastActionFrame = actionFrames.at(-1) ?? "";
      const dataLine = lastActionFrame.split("\n").find((line) => line.startsWith("data:"));
      expect(dataLine).toBeDefined();
      const parsed = JSON.parse((dataLine ?? "data:{}").slice("data:".length)) as EditorAgentEvent;
      expect(parsed.type).toBe("action");
      if (parsed.type !== "action") throw new Error("unexpected type");

      // The EMIT INVARIANT: the emitted action must have textEdits populated (whole-doc replace).
      expect(parsed.action.textEdits).toBeDefined();
      expect(Array.isArray(parsed.action.textEdits)).toBe(true);
      expect(parsed.action.textEdits?.length ?? 0).toBeGreaterThanOrEqual(1);
      expect(parsed.action.requiresReview).toBe(false);

      // The textEdits must produce the patched content when applied to the pre-image.
      // We verify this with applyTextEditsToText from @oscharko-dev/keiko-editor.
      const { applyTextEditsToText } = await import("@oscharko-dev/keiko-editor");
      const mappedEdits = (parsed.action.textEdits ?? []).map((edit) => ({
        range: {
          start: { line: edit.range.start.line, column: edit.range.start.character },
          end: { line: edit.range.end.line, column: edit.range.end.character },
        },
        newText: edit.newText,
      }));
      const applied = applyTextEditsToText(preImage, mappedEdits);
      expect(applied).toContain("export const X = 99;");
    });

    it("revalidates the active snapshot before confirming a direct patch", async () => {
      const srcDir = join(tmpDir, "src");
      mkdirSync(srcDir);
      writeFileSync(join(srcDir, "stale.ts"), "export const X = 1;\n", "utf8");
      await registerSnapshot(tmpDir, "src/stale.ts");
      const proposed = action({
        type: "applyPatch",
        actionId: "a-stale-confirmation",
        idempotencyKey: "ik-stale-confirmation",
        expectedContentHash: HASH,
        patch: [
          "--- a/src/stale.ts",
          "+++ b/src/stale.ts",
          "@@ -1 +1 @@",
          "-export const X = 1;",
          "+export const X = 2;",
        ].join("\n"),
      });

      expect((await handleEditorAgentActions(context(proposed))).status).toBe(202);
      await registerSnapshotOnly({
        workspaceRoot: tmpDir,
        activeFile: "src/stale.ts",
        panes: [{ paneId: "pane-1", activeFile: "src/stale.ts", openFiles: ["src/stale.ts"] }],
        dirtyFiles: ["src/stale.ts"],
        activeFileContentHash: "b".repeat(64),
      });
      const result = await postActionResult(proposed, "succeeded");

      expect(result.status).toBe(200);
      expect(actionResultStatus(result.body)).toBe("conflict");
      expect(actionConflictCode(result.body)).toBe("DIRTY");
    });

    it("revalidates Authority Envelope expiry before confirming a direct patch", async () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date("2026-07-10T00:00:00.000Z"));
      const srcDir = join(tmpDir, "src");
      mkdirSync(srcDir);
      writeFileSync(join(srcDir, "expiry.ts"), "export const X = 1;\n", "utf8");
      await registerSnapshot(tmpDir, "src/expiry.ts");
      const expiring = authorityEnvelope(tmpDir);
      const registered = editorAgentAuthorityRegistry.register(
        { ...expiring, expiresAt: "2026-07-10T00:00:01.000Z" },
        "autonomous-delivery",
        new Date().toISOString(),
      );
      if (!registered.ok) throw new Error("expected expiring authority registration");
      agentAuthorityRef = registered.authorityRef;
      const proposed = action({
        type: "applyPatch",
        actionId: "a-expired-confirmation",
        idempotencyKey: "ik-expired-confirmation",
        expectedContentHash: HASH,
        patch: [
          "--- a/src/expiry.ts",
          "+++ b/src/expiry.ts",
          "@@ -1 +1 @@",
          "-export const X = 1;",
          "+export const X = 2;",
        ].join("\n"),
      });

      expect((await handleEditorAgentActions(context(proposed))).status).toBe(202);
      vi.setSystemTime(new Date("2026-07-10T00:00:02.000Z"));
      const result = await postActionResult(proposed, "succeeded");

      expect(result.status).toBe(200);
      expect(actionConflictCode(result.body)).toBe("POLICY_DENIED");
    });

    it("derives a single-file patch preview from its one bounded admission read", async () => {
      const srcDir = join(tmpDir, "src");
      mkdirSync(srcDir);
      const filePath = join(srcDir, "diagnostic.ts");
      writeFileSync(filePath, "export const X = 1;\n", "utf8");
      await registerSnapshot(tmpDir, "src/diagnostic.ts");
      const originalRead = nodeWorkspaceFs.readFileUtf8.bind(nodeWorkspaceFs);
      const reads: string[] = [];
      vi.spyOn(nodeWorkspaceFs, "readFileUtf8").mockImplementation((path) => {
        reads.push(path);
        return originalRead(path);
      });
      const patch = [
        "--- a/src/diagnostic.ts",
        "+++ b/src/diagnostic.ts",
        "@@ -1 +1 @@",
        "-export const X = 1;",
        "+export const X = 2;",
      ].join("\n");

      const result = await handleEditorAgentActions(
        context(action({ type: "applyPatch", patch, actionId: "diagnostic-action" })),
      );

      expect(result.status).toBe(202);
      expect(reads).toEqual([filePath]);
      vi.restoreAllMocks();
    });
  });

  // ── DIRTY conflict: 409 conflict code DIRTY emitted on SSE stream (F1/AC3) ─────────────────────

  describe("DIRTY conflict — code DIRTY emitted over SSE (F1/AC3)", () => {
    it("returns 409 DIRTY and emits the conflict result on the SSE stream", async () => {
      // Arrange: register a snapshot that marks the active file as dirty.
      await handleEditorAgentSnapshot(
        context(
          {
            schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
            kind: "snapshot",
            snapshot: {
              ...snapshot(),
              dirtyFiles: ["src/a.ts"],
            },
          },
          "/api/editor/agent/snapshot",
        ),
      );

      // Tap the SSE subscriber BEFORE posting the action.
      const emittedFrames: string[] = [];
      const fakeRes = {
        writeHead: vi.fn(),
        write: vi.fn((chunk: string) => {
          emittedFrames.push(chunk);
          return true;
        }),
        on: vi.fn(),
        end: vi.fn(),
        destroy: vi.fn(),
      } as unknown as ServerResponse;
      const fakeReq = { on: vi.fn() } as unknown as IncomingMessage;
      handleEditorAgentEvents({
        correlationId: undefined,
        req: fakeReq,
        res: fakeRes,
        params: {},
        url: new URL("http://localhost/api/editor/agent/events"),
      });

      // Act: submit a non-save write action against the dirty buffer.
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "format",
            idempotencyKey: "ik-dirty",
            actionId: "a-dirty",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
          }),
        ),
      );

      // Assert: 409 with conflict code DIRTY.
      expect(result.status).toBe(409);
      expect(actionResultStatus(result.body)).toBe("conflict");
      expect(actionConflictCode(result.body)).toBe("DIRTY");

      // Assert: the conflict result was also emitted on the SSE stream (proves F1/AC3).
      const resultFrames = emittedFrames.filter((f) => f.includes("editor-agent:result"));
      expect(resultFrames.length).toBeGreaterThanOrEqual(1);

      const lastResultFrame = resultFrames.at(-1) ?? "";
      const dataLine = lastResultFrame.split("\n").find((line) => line.startsWith("data:"));
      expect(dataLine).toBeDefined();
      const parsed = JSON.parse((dataLine ?? "data:{}").slice("data:".length)) as EditorAgentEvent;
      expect(parsed.type).toBe("result");
      if (parsed.type !== "result") throw new Error("unexpected type");
      expect(parsed.result.status).toBe("conflict");
      expect(parsed.result.conflict?.code).toBe("DIRTY");
    });
  });

  // ── F7: server-authoritative overlap check for applyTextEdits ────────────────────────────────

  describe("applyTextEdits preflight — overlapping ranges (F7 server-authoritative)", () => {
    it("returns 409 INVALID_EDITS when two textEdit ranges overlap", async () => {
      await registerSnapshot();
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyTextEdits",
            idempotencyKey: "ik-overlap",
            actionId: "a-overlap",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
            textEdits: [
              {
                // Edit 0: covers characters 0..10 on line 0
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 10 } },
                newText: "first",
              },
              {
                // Edit 1: starts at character 5 — overlaps with edit 0's [0,10)
                range: { start: { line: 0, character: 5 }, end: { line: 0, character: 15 } },
                newText: "second",
              },
            ],
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionResultStatus(result.body)).toBe("conflict");
      expect(actionConflictCode(result.body)).toBe("INVALID_EDITS");
    });
  });

  // ── F3: applyPatch targeting a file other than snapshot.activeFile => failed ─────────────────

  describe("applyPatch — patch targets file other than snapshot.activeFile (F3)", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "keiko-agent-f3-"));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
      _resetEditorAgentStateForTests();
    });

    it("returns 409 failed when the patch file does not match snapshot.activeFile", async () => {
      // Arrange: the snapshot's activeFile is src/a.ts but the patch targets src/b.ts.
      writeFileSync(join(tmpDir, "a.ts"), "const a = 1;\n", "utf8");
      writeFileSync(join(tmpDir, "b.ts"), "const b = 2;\n", "utf8");

      // Register snapshot with activeFile pointing at a.ts; patch targets b.ts.
      await registerSnapshot(tmpDir, "src/a.ts");

      const patchTargetingB = [
        "--- a/b.ts",
        "+++ b/b.ts",
        "@@ -1,1 +1,1 @@",
        "-const b = 2;",
        "+const b = 99;",
      ].join("\n");

      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-f3",
            actionId: "a-f3",
            // #1391 AC2: pin the revision so the action clears the precondition gate and reaches the
            // file-mismatch derivation path this test exercises (the patch targets b.ts, not a.ts).
            expectedContentHash: HASH,
            patch: patchTargetingB,
          }),
        ),
      );

      // deriveAgentPatchTextEdits returns null (file mismatch) => queueAndEmitAction returns 409
      // with status "failed" (not a preflight conflict).
      expect(result.status).toBe(409);
      const body = result.body;
      if (
        typeof body === "object" &&
        body !== null &&
        "result" in body &&
        typeof (body as Record<string, unknown>).result === "object"
      ) {
        const res = (body as Record<string, unknown>).result as Record<string, unknown>;
        expect(res.status).toBe("failed");
      }
    });
  });

  // ── Issue #1391 AC2: write actions require a version/hash precondition (PRECONDITION_REQUIRED) ──

  describe("write precondition — PRECONDITION_REQUIRED (Issue #1391 AC2)", () => {
    it("returns 409 PRECONDITION_REQUIRED for a save with neither version nor hash", async () => {
      await registerSnapshot();
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "save",
            idempotencyKey: "ik-noprecond",
            actionId: "a-noprecond",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionResultStatus(result.body)).toBe("conflict");
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("returns 409 PRECONDITION_REQUIRED for structurally valid applyTextEdits without a precondition", async () => {
      await registerSnapshot();
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyTextEdits",
            idempotencyKey: "ik-edits-noprecond",
            actionId: "a-edits-noprecond",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
            textEdits: [
              {
                range: { start: { line: 0, character: 0 }, end: { line: 0, character: 5 } },
                newText: "hello",
              },
            ],
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("accepts a write that pins the revision by document version only (queues 202)", async () => {
      await registerSnapshot();
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "save",
            idempotencyKey: "ik-version-only",
            actionId: "a-version-only",
            expectedContentHash: undefined,
            expectedDocumentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
          }),
        ),
      );
      expect(result.status).toBe(202);
      expect(actionResultStatus(result.body)).toBe("queued");
    });

    it("requires a verifiable pin when the asserted document version is unavailable", async () => {
      await registerSnapshotOnly({ documentVersion: undefined });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            idempotencyKey: "ik-version-unavailable",
            actionId: "a-version-unavailable",
            expectedContentHash: undefined,
            expectedDocumentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
          }),
        ),
      );
      // Regression: this unverified assertion was previously treated as sufficient and queued.
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("requires a verifiable pin when the asserted content hash is unavailable", async () => {
      await registerSnapshotOnly({ activeFileContentHash: undefined });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            idempotencyKey: "ik-hash-unavailable",
            actionId: "a-hash-unavailable",
            expectedDocumentVersion: undefined,
          }),
        ),
      );
      // Regression: an asserted pin with no snapshot counterpart must not authorize a blind write.
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("requires a verifiable pin when both snapshot counterparts are unavailable", async () => {
      await registerSnapshotOnly({
        documentVersion: undefined,
        activeFileContentHash: undefined,
      });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            idempotencyKey: "ik-both-unavailable",
            actionId: "a-both-unavailable",
            expectedDocumentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("accepts a matching hash when the other asserted snapshot pin is unavailable", async () => {
      await registerSnapshotOnly({ documentVersion: undefined });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            idempotencyKey: "ik-hash-match-version-unavailable",
            actionId: "a-hash-match-version-unavailable",
            expectedDocumentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
          }),
        ),
      );
      expect(result.status).toBe(202);
      expect(actionResultStatus(result.body)).toBe("queued");
    });

    // Issue #2115: the fail-closed unverifiable-precondition gate is shared across write action
    // types. Mirror the "save" coverage above for "format" to guard against a future per-type
    // divergence in this path.
    it("requires a verifiable pin for a format asserting an unverifiable document version", async () => {
      await registerSnapshotOnly({ documentVersion: undefined });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "format",
            idempotencyKey: "ik-format-version-unavailable",
            actionId: "a-format-version-unavailable",
            expectedContentHash: undefined,
            expectedDocumentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("requires a verifiable pin for a format asserting an unverifiable content hash", async () => {
      await registerSnapshotOnly({ activeFileContentHash: undefined });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "format",
            idempotencyKey: "ik-format-hash-unavailable",
            actionId: "a-format-hash-unavailable",
            expectedDocumentVersion: undefined,
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("rejects a mismatching hash even when the asserted version matches", async () => {
      await registerSnapshot();
      const result = await handleEditorAgentActions(
        context(
          action({
            idempotencyKey: "ik-version-match-hash-mismatch",
            actionId: "a-version-match-hash-mismatch",
            expectedDocumentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
            expectedContentHash: "b".repeat(64),
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("CONTENT_HASH_MISMATCH");
    });

    it("does not require a precondition for a non-write action (setSelection queues 202)", async () => {
      await registerSnapshot();
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "setSelection",
            idempotencyKey: "ik-nav",
            actionId: "a-nav",
            expectedContentHash: undefined,
            expectedDocumentVersion: undefined,
          }),
        ),
      );
      expect(result.status).toBe(202);
      expect(actionResultStatus(result.body)).toBe("queued");
    });
  });

  // Issue #2115: mirror the shared fail-closed unverifiable-precondition coverage above for
  // "applyPatch", which additionally requires a real workspace file so the patch clears structural
  // validation and the assertion actually exercises the precondition gate, not patch parsing.
  describe("write precondition — PRECONDITION_REQUIRED for applyPatch (Issue #2115)", () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = mkdtempSync(join(tmpdir(), "keiko-agent-2115-"));
    });

    afterEach(() => {
      rmSync(tmpDir, { recursive: true, force: true });
      _resetEditorAgentStateForTests();
    });

    const validPatch = [
      "--- a/src/precond.ts",
      "+++ b/src/precond.ts",
      "@@ -1 +1 @@",
      "-const x = 1;",
      "+const x = 2;",
    ].join("\n");

    function registerPatchSnapshot(overrides: Partial<EditorAgentSessionSnapshot>): Promise<void> {
      return registerSnapshotOnly({
        workspaceRoot: tmpDir,
        activeFile: "src/precond.ts",
        panes: [{ paneId: "pane-1", activeFile: "src/precond.ts", openFiles: ["src/precond.ts"] }],
        ...overrides,
      });
    }

    it("requires a verifiable pin for applyPatch asserting an unverifiable document version", async () => {
      writeWorkspaceFile(tmpDir, "src/precond.ts", "const x = 1;\n");
      await registerPatchSnapshot({ documentVersion: undefined });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-patch-version-unavailable",
            actionId: "a-patch-version-unavailable",
            expectedContentHash: undefined,
            expectedDocumentVersion: { sizeBytes: 1, modifiedAt: 1, contentHash: HASH },
            patch: validPatch,
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });

    it("requires a verifiable pin for applyPatch asserting an unverifiable content hash", async () => {
      writeWorkspaceFile(tmpDir, "src/precond.ts", "const x = 1;\n");
      await registerPatchSnapshot({ activeFileContentHash: undefined });
      connectBridge("session-1");
      const result = await handleEditorAgentActions(
        context(
          action({
            type: "applyPatch",
            idempotencyKey: "ik-patch-hash-unavailable",
            actionId: "a-patch-hash-unavailable",
            expectedDocumentVersion: undefined,
            patch: validPatch,
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("PRECONDITION_REQUIRED");
    });
  });
});

// ─── Issue #1392: bridge liveness, queue timeout/cleanup, bounded queue, scoped fan-out ──────────

function navAction(overrides: Partial<EditorAgentAction> = {}): EditorAgentAction {
  return action({
    type: "setSelection",
    expectedContentHash: undefined,
    expectedDocumentVersion: undefined,
    ...overrides,
  });
}

describe("editor agent routes — Issue #1392 liveness and queue lifecycle", () => {
  it("returns NO_ACTIVE_BRIDGE when a snapshot is registered but no bridge is connected (AC1)", async () => {
    await registerSnapshotOnly();
    const result = await handleEditorAgentActions(context(action()));
    expect(result.status).toBe(409);
    expect(actionResultStatus(result.body)).toBe("conflict");
    expect(actionConflictCode(result.body)).toBe("NO_ACTIVE_BRIDGE");
  });

  it("queues for a live bridge, then NO_ACTIVE_BRIDGE once the bridge disconnects (AC1)", async () => {
    await registerSnapshotOnly();
    const bridge = connectBridge("session-1");
    const queued = await handleEditorAgentActions(context(action()));
    expect(queued.status).toBe(202);

    bridge.close();
    const afterClose = await handleEditorAgentActions(
      context(action({ idempotencyKey: "ik-after-close", actionId: "a-after-close" })),
    );
    expect(afterClose.status).toBe(409);
    expect(actionConflictCode(afterClose.body)).toBe("NO_ACTIVE_BRIDGE");
  });

  it("does not rotate a stale capability while an action remains pending", async () => {
    await registerSnapshotOnly();
    const bridge = connectBridge("session-1");
    expect((await handleEditorAgentActions(context(navAction()))).status).toBe(202);
    bridge.close();

    const rotated = await handleEditorAgentSnapshot(
      context(
        {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "snapshot",
          snapshot: { ...snapshot(), updatedAt: 2 },
        },
        "/api/editor/agent/snapshot",
      ),
    );

    expect(rotated.status).toBe(403);
    expect(editorAgentRegistry.pendingCount("session-1")).toBe(1);
  });

  it("treats one multi-session SSE stream as a live bridge for each listed session", async () => {
    await registerSnapshotOnly();
    await registerSnapshotOnly({ sessionId: "session-2" });
    const bridge = connectBridge(["session-1", "session-2"]);

    const queued1 = await handleEditorAgentActions(
      context(navAction({ actionId: "a-mux-1", idempotencyKey: "k-mux-1" })),
    );
    const queued2 = await handleEditorAgentActions(
      context(
        navAction({
          sessionId: "session-2",
          actionId: "a-mux-2",
          idempotencyKey: "k-mux-2",
        }),
      ),
    );

    expect(queued1.status).toBe(202);
    expect(queued2.status).toBe(202);
    expect(bridge.frames()).toContain("a-mux-1");
    expect(bridge.frames()).toContain("a-mux-2");

    bridge.close();
    const afterClose = await handleEditorAgentActions(
      context(
        navAction({
          sessionId: "session-2",
          actionId: "a-mux-after-close",
          idempotencyKey: "k-mux-after-close",
        }),
      ),
    );
    expect(afterClose.status).toBe(409);
    expect(actionConflictCode(afterClose.body)).toBe("NO_ACTIVE_BRIDGE");
  });

  it("times out a queued action, emits TIMED_OUT over SSE, and frees the queue (AC2)", async () => {
    vi.useFakeTimers();
    await registerSnapshotOnly();
    const bridge = connectBridge("session-1");

    const queued = await handleEditorAgentActions(context(action()));
    expect(queued.status).toBe(202);

    vi.advanceTimersByTime(EDITOR_AGENT_ACTION_TIMEOUT_MS + 1);

    expect(bridge.frames()).toContain("event: editor-agent:result");
    expect(bridge.frames()).toContain("TIMED_OUT");

    // The freed slot lets the same action id be queued again.
    const requeued = await handleEditorAgentActions(
      context(action({ idempotencyKey: "ik-requeue" })),
    );
    expect(requeued.status).toBe(202);
  });

  it("clears the pending timeout when the bridge reports a result (no late TIMED_OUT)", async () => {
    vi.useFakeTimers();
    await registerSnapshotOnly();
    const bridge = connectBridge("session-1");
    await handleEditorAgentActions(context(action()));

    const reported = await handleEditorAgentActions(
      context({
        schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
        kind: "result",
        bridgeDecisionCapability,
        result: {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          actionId: "action-1",
          sessionId: "session-1",
          status: "succeeded",
        },
      }),
    );
    expect(reported.status).toBe(200);

    vi.advanceTimersByTime(EDITOR_AGENT_ACTION_TIMEOUT_MS + 1);
    expect(bridge.frames()).toContain("succeeded");
    expect(bridge.frames()).not.toContain("TIMED_OUT");
  });

  it("rejects every forged or late terminal result and does not accept queued reports", async () => {
    vi.useFakeTimers();
    await registerSnapshotOnly();
    connectBridge("session-1");
    const statuses = ["succeeded", "failed", "conflict"] as const;
    const pending = statuses.map((status, index) =>
      navAction({
        actionId: `late-${status}`,
        idempotencyKey: `late-key-${String(index)}`,
      }),
    );
    for (const proposed of pending) {
      expect((await handleEditorAgentActions(context(proposed))).status).toBe(202);
    }
    vi.advanceTimersByTime(EDITOR_AGENT_ACTION_TIMEOUT_MS + 1);

    for (const [index, status] of statuses.entries()) {
      const proposed = pending[index];
      if (proposed === undefined) throw new Error("expected pending action");
      const late = await postActionResult(proposed, status);
      expect(late.status).toBe(409);
      expect(late.body).toMatchObject({ error: { code: "ACTION_RESULT_NOT_PENDING" } });
    }

    const live = navAction({ actionId: "still-pending", idempotencyKey: "still-pending-key" });
    expect((await handleEditorAgentActions(context(live))).status).toBe(202);
    const queuedReport = await postActionResult(live, "queued");
    expect(queuedReport.status).toBe(400);
    expect(editorAgentRegistry.pendingCount("session-1")).toBe(1);
  });

  it("bounds the per-session queue and answers QUEUE_FULL with 429 (perf)", async () => {
    await registerSnapshotOnly();
    connectBridge("session-1");
    let lastStatus = 0;
    for (let i = 0; i < 64; i += 1) {
      const res = await handleEditorAgentActions(
        context(navAction({ actionId: `a-${String(i)}`, idempotencyKey: `k-${String(i)}` })),
      );
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(202);

    const overflow = await handleEditorAgentActions(
      context(navAction({ actionId: "a-overflow", idempotencyKey: "k-overflow" })),
    );
    expect(overflow.status).toBe(429);
    expect(actionResultStatus(overflow.body)).toBe("failed");
    expect(actionFailureCode(overflow.body)).toBe("QUEUE_FULL");
  });

  describe("queue refusal evidence (#4107)", () => {
    function withCorrelation(ctx: RouteContext, correlationId: string): RouteContext {
      return { ...ctx, correlationId };
    }

    it("logs the count bound as a body-free refusal under the request correlation", async () => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "debug" }));
      try {
        await registerSnapshotOnly();
        connectBridge("session-1");
        for (let i = 0; i < 64; i += 1) {
          await handleEditorAgentActions(
            context(navAction({ actionId: `c-${String(i)}`, idempotencyKey: `ck-${String(i)}` })),
          );
        }

        const overflow = await handleEditorAgentActions(
          withCorrelation(
            context(navAction({ actionId: "c-over", idempotencyKey: "ck-over" })),
            "queue-000001",
          ),
        );

        expect(overflow.status).toBe(429);
        const lines = sink.events
          .filter((event) => event.op === "editor.agent.action-queue")
          .map(formatActivityLogProofLine);
        expect(lines).toHaveLength(1);
        expectActivityLogProof("editor.agent.action-queue.refusal", lines[0] ?? "");
        expect(JSON.parse(lines[0] ?? "")).toMatchObject({
          level: "warn",
          errorKind: "rate-limited",
          outcome: "refused",
          reason: "queue-count",
          sessionQueuedCount: 64,
          correlationId: "queue-000001",
        });
        expect(lines[0]).not.toContain("c-over");
      } finally {
        resetServerLogger();
      }
    });

    it("answers a byte-bound refusal with 429 and logs the bytes, never the action", async () => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "debug" }));
      const queue = vi.spyOn(editorAgentRegistry, "queueAction").mockImplementation((queued) => ({
        kind: "rejected",
        result: {
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          actionId: queued.actionId,
          sessionId: queued.sessionId,
          status: "failed",
          message: "held",
          failure: { code: "QUEUE_FULL", message: "held" },
        },
        queueRefusal: {
          reason: "process-bytes",
          actionBytes: 25_165_824,
          sessionQueuedCount: 2,
          sessionQueuedBytes: 33_554_432,
          processQueuedBytes: 260_046_848,
        },
      }));
      try {
        await registerSnapshotOnly();
        connectBridge("session-1");

        const refused = await handleEditorAgentActions(
          withCorrelation(
            context(navAction({ actionId: "b-over", idempotencyKey: "bk-over" })),
            "queue-000002",
          ),
        );

        expect(refused.status).toBe(429);
        expect(actionFailureCode(refused.body)).toBe("QUEUE_FULL");
        const [event] = sink.events.filter((entry) => entry.op === "editor.agent.action-queue");
        expect(JSON.parse(formatActivityLogProofLine(event as never))).toMatchObject({
          reason: "process-bytes",
          actionBytes: 25_165_824,
          sessionQueuedCount: 2,
          sessionQueuedBytes: 33_554_432,
          processQueuedBytes: 260_046_848,
          correlationId: "queue-000002",
        });
      } finally {
        queue.mockRestore();
        resetServerLogger();
      }
    });
  });

  it("rejects a second action reusing an in-flight actionId with 409 (distinct idempotency key)", async () => {
    await registerSnapshotOnly();
    connectBridge("session-1");
    const first = await handleEditorAgentActions(
      context(action({ actionId: "dup", idempotencyKey: "k1" })),
    );
    expect(first.status).toBe(202);

    // A distinct idempotency key clears the route-level replay guard, but the registry rejects the
    // re-used in-flight actionId so the first action's deadline is preserved (409, not 429).
    const second = await handleEditorAgentActions(
      context(action({ actionId: "dup", idempotencyKey: "k2" })),
    );
    expect(second.status).toBe(409);
    expect(actionResultStatus(second.body)).toBe("failed");
    // Still 409 and still not backpressure -- the invariant this case was written for. The cause
    // is now NAMED as well: a code-free lifecycle failure reached the coding runtime as
    // `undefined`, which the activity log recorded as `unclassified`, so the model read a
    // duplicate as a policy denial and retried the same edit blind.
    expect(actionFailureCode(second.body)).not.toBe("QUEUE_FULL");
    expect(actionFailureCode(second.body)).toBe("DUPLICATE_ACTION");
  });

  it("rejects a second mutation while allowing a nonmutating action to queue", async () => {
    await registerSnapshotOnly();
    connectBridge("session-1");
    const first = await handleEditorAgentActions(context(action()));
    const second = await handleEditorAgentActions(
      context(action({ actionId: "format-2", idempotencyKey: "format-key-2", type: "format" })),
    );
    const navigation = await handleEditorAgentActions(
      context(navAction({ actionId: "nav-2", idempotencyKey: "nav-key-2" })),
    );

    expect(first.status).toBe(202);
    expect(second.status).toBe(409);
    expect(actionResultStatus(second.body)).toBe("failed");
    expect(navigation.status).toBe(202);
  });

  it("delivers action bodies only to the target session bridge", async () => {
    await registerSnapshotOnly();
    const bridge1 = connectBridge("session-1");
    const bridge2 = connectBridge("session-2");
    const observer = connectBridge(undefined);

    await handleEditorAgentActions(
      context(navAction({ actionId: "a-fan", idempotencyKey: "k-fan" })),
    );

    expect(bridge1.frames()).toContain("event: editor-agent:action");
    expect(observer.frames()).not.toContain("event: editor-agent:action");
    expect(bridge2.frames()).not.toContain("event: editor-agent:action");
  });

  // The editor-agent SSE bridge wrote its ready frame and every event frame with a bare
  // `res.write`, bypassing `recordSseStreamFrame` (sse-write.ts): the stream never counted a frame,
  // never attached a correlation id, and never produced its terminal `sse.stream.closed` line, so a
  // customer log could not show a bridge had been open at all (AGENTS.md §8). Every frame now goes
  // through the shared recording path under the request's correlation id.
  describe("editor-agent bridge stream evidence", () => {
    function closedLines(sink: BufferedServerLogSink): readonly ServerLogEvent[] {
      return sink.events.filter((event) => event.op === "sse.stream.closed");
    }

    afterEach(() => {
      resetServerLogger();
    });

    it("closes with one sse.stream.closed line counting the ready and event frames under the request's correlation id", async () => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      await registerSnapshotOnly();
      const bridge = connectBridge("session-1", undefined, undefined, "corr-agent-bridge-1");

      await handleEditorAgentActions(
        context(navAction({ actionId: "a-evidence", idempotencyKey: "k-evidence" })),
      );
      bridge.close();

      expect(bridge.frames()).toContain("event: editor-agent:action");
      expect(closedLines(sink)).toEqual([
        expect.objectContaining({
          category: "http",
          op: "sse.stream.closed",
          correlationId: "corr-agent-bridge-1",
          extra: {
            completeness: "complete",
            loss: "none",
            frameCount: 2,
            bytesStreamed: Buffer.byteLength(bridge.frames(), "utf8"),
            reason: "client-disconnected",
          },
        }),
      ]);
    });

    it("closes under UNKNOWN_CORRELATION_ID, never without an id, when the request carries none", async () => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      await registerSnapshotOnly();
      const bridge = connectBridge("session-1");

      bridge.close();

      expect(closedLines(sink)).toEqual([
        expect.objectContaining({
          op: "sse.stream.closed",
          correlationId: UNKNOWN_CORRELATION_ID,
          extra: expect.objectContaining({ frameCount: 1 }) as unknown,
        }),
      ]);
    });

    // CodeRabbit review, PR #3452: a refused ready frame used to be ignored, leaving the controller
    // and the session subscription alive until some other close path ran. 2026-10-28: a `false`
    // write is flow control, so the bridge stream now waits for `drain`; a reader that drains
    // nothing within the shared stalled-reader bound takes the same abort-and-destroy path as every
    // event frame and still closes as backpressure-killed.
    it("destroys a bridge stream whose reader stalls on the ready frame and closes it as backpressure-killed", async () => {
      vi.useFakeTimers();
      try {
        const sink = createBufferedServerLogSink();
        setServerLogger(createServerLogger({ sink, level: "info" }));
        await registerSnapshotOnly();
        const bridge = connectBridge(
          "session-1",
          undefined,
          undefined,
          "corr-agent-bridge-2",
          () => false,
        );

        vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS - 1);
        expect(bridge.destroyed()).toBe(false);
        vi.advanceTimersByTime(1);
        expect(bridge.destroyed()).toBe(true);
        bridge.close();

        expect(closedLines(sink)).toEqual([
          expect.objectContaining({
            op: "sse.stream.closed",
            correlationId: "corr-agent-bridge-2",
            extra: expect.objectContaining({
              // The ready frame plus the keep-alives queued behind it during the stall bound.
              frameCount: 1 + Math.floor(SSE_STALLED_READER_TIMEOUT_MS / SSE_HEARTBEAT_INTERVAL_MS),
              reason: "backpressure-killed",
            }) as unknown,
          }),
        ]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("keeps a bridge stream whose reader drains the ready frame late", async () => {
      vi.useFakeTimers();
      try {
        await registerSnapshotOnly();
        let drained = false;
        const bridge = connectBridge("session-1", undefined, undefined, undefined, () => drained);

        drained = true;
        bridge.drain();
        vi.advanceTimersByTime(SSE_STALLED_READER_TIMEOUT_MS * 2);

        expect(bridge.destroyed()).toBe(false);
        bridge.close();
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it("never writes raw source content to logs", async () => {
    const sink = vi.fn();
    vi.spyOn(console, "log").mockImplementation(sink);
    vi.spyOn(console, "info").mockImplementation(sink);
    vi.spyOn(console, "warn").mockImplementation(sink);
    vi.spyOn(console, "error").mockImplementation(sink);
    vi.spyOn(console, "debug").mockImplementation(sink);

    await registerSnapshotOnly({ text: "TOP_SECRET_SOURCE", textMode: "activeFile" });
    connectBridge("session-1");
    await handleEditorAgentActions(
      context(
        action({
          type: "applyTextEdits",
          expectedContentHash: HASH,
          textEdits: [
            {
              range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
              newText: "TOP_SECRET_EDIT",
            },
          ],
        }),
      ),
    );

    const logged = sink.mock.calls
      .flat()
      .map((arg) => JSON.stringify(arg))
      .join(" ");
    expect(logged).not.toContain("TOP_SECRET_SOURCE");
    expect(logged).not.toContain("TOP_SECRET_EDIT");

    vi.restoreAllMocks();
  });
});

// ─── Issue #1395 (ADR-0062): policy taxonomy + bounded audit ─────────────────────────────────────

function auditRecords(sessionId = "session-1"): readonly EditorAgentActionAuditRecord[] {
  const result = handleEditorAgentAudit({
    correlationId: undefined,
    req: {} as unknown as IncomingMessage,
    res: {} as unknown as ServerResponse,
    params: {},
    url: new URL(
      `http://localhost/api/editor/agent/audit?sessionId=${encodeURIComponent(sessionId)}`,
    ),
  });
  const body = result.body;
  if (!isRecord(body) || !Array.isArray(body.records)) return [];
  return body.records as readonly EditorAgentActionAuditRecord[];
}

function applyTextEditsAction(newText: string, file?: string): EditorAgentAction {
  return action({
    type: "applyTextEdits",
    expectedContentHash: HASH,
    ...(file === undefined ? {} : { target: { file } }),
    textEdits: [
      { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText },
    ],
  });
}

describe("active-buffer target binding", () => {
  it.each([
    action({ type: "format", target: { file: "src/other.ts" } }),
    action({ type: "save", target: { file: "src/other.ts" } }),
    action({
      type: "applyTextEdits",
      target: { file: "src/other.ts" },
      textEdits: [
        {
          range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
          newText: "x",
        },
      ],
    }),
    action({ type: "applyPatch", target: { file: "src/other.ts" }, patch: "not reached" }),
    action({
      type: "setSelection",
      expectedContentHash: undefined,
      target: {
        file: "src/other.ts",
        selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
      },
    }),
  ])("rejects $type when its claimed file differs from the active snapshot", async (proposed) => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context({
        ...proposed,
        actionId: `target-${proposed.type}`,
        idempotencyKey: `target-key-${proposed.type}`,
      }),
    );

    expect(result.status).toBe(409);
    expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
    for (const record of auditRecords()) expect(record.targetPath).toBe("src/a.ts");
  });

  it("rejects a claimed pane mismatch and accepts a normalized active-file spelling", async () => {
    await registerSnapshot();
    const mismatch = await handleEditorAgentActions(
      context(
        action({
          type: "setSelection",
          actionId: "pane-mismatch",
          idempotencyKey: "pane-mismatch-key",
          expectedContentHash: undefined,
          target: {
            paneId: "pane-other",
            selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          },
        }),
      ),
    );
    const normalized = await handleEditorAgentActions(
      context(
        action({
          type: "setSelection",
          actionId: "normalized-target",
          idempotencyKey: "normalized-target-key",
          expectedContentHash: undefined,
          target: {
            paneId: "pane-1",
            file: "./src/a.ts",
            selection: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
          },
        }),
      ),
    );

    expect(mismatch.status).toBe(409);
    expect(actionConflictCode(mismatch.body)).toBe("OUT_OF_SCOPE");
    expect(normalized.status).toBe(202);
  });

  it("fails closed for every active-buffer action when the snapshot has no active pane", async () => {
    await registerSnapshotOnly({ activePaneId: null, panes: [] });
    connectBridge("session-1");
    const unclaimed = await handleEditorAgentActions(
      context(
        action({
          type: "format",
          actionId: "pane-unclaimed",
          idempotencyKey: "pane-unclaimed-key",
        }),
      ),
    );
    const claimed = await handleEditorAgentActions(
      context(
        action({
          type: "format",
          actionId: "pane-unverified",
          idempotencyKey: "pane-unverified-key",
          target: { paneId: "pane-unverified" },
        }),
      ),
    );

    expect(unclaimed.status).toBe(409);
    expect(actionConflictCode(unclaimed.body)).toBe("OUT_OF_SCOPE");
    expect(claimed.status).toBe(409);
    expect(actionConflictCode(claimed.body)).toBe("OUT_OF_SCOPE");
  });

  it("fills missing targets and emits the exact active file and pane", async () => {
    await registerSnapshotOnly();
    const bridge = connectBridge("session-1");
    const selection = {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    };
    const result = await handleEditorAgentActions(
      context(
        navAction({
          actionId: "bound-target",
          idempotencyKey: "bound-target-key",
          target: { selection },
        }),
      ),
    );

    expect(result.status).toBe(202);
    expect(lastEmittedAction(bridge.frames()).target).toEqual({
      file: "src/a.ts",
      paneId: "pane-1",
      selection,
    });
  });
});

describe("applyChangeset server transaction (Issue #2117)", () => {
  let workspaceRoot: string;

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), "keiko-agent-changeset-"));
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  function arrangeTwoFiles(): { readonly patch: string; readonly action: EditorAgentAction } {
    writeWorkspaceFile(workspaceRoot, "src/a.txt", "A0\n");
    writeWorkspaceFile(workspaceRoot, "src/b.txt", "B0\n");
    const patch = oneLineModifyPatch([
      { file: "src/a.txt", before: "A0", after: "A1" },
      { file: "src/b.txt", before: "B0", after: "B1" },
    ]);
    return {
      patch,
      action: changesetActionFor(workspaceRoot, patch, ["src/a.txt", "src/b.txt"]),
    };
  }

  it("queues a multi-file changeset and an inactive open file with a server-derived preview", async () => {
    const arranged = arrangeTwoFiles();
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
      "src/a.txt",
      "src/b.txt",
    ]);
    const changeset = arranged.action.changeset;
    if (changeset === undefined) throw new Error("expected changeset");
    const forged = {
      ...arranged.action,
      changeset: {
        ...changeset,
        prepared: {
          files: [
            {
              file: "src/a.txt",
              kind: "modify" as const,
              textEdits: [
                {
                  range: {
                    start: { line: 0, character: 0 },
                    end: { line: 1, character: 0 },
                  },
                  newText: "FORGED_PREVIEW\n",
                },
              ],
            },
          ],
        },
      },
    };
    const originalRead = nodeWorkspaceFs.readFileUtf8.bind(nodeWorkspaceFs);
    const reads: string[] = [];
    vi.spyOn(nodeWorkspaceFs, "readFileUtf8").mockImplementation((path) => {
      reads.push(path);
      return originalRead(path);
    });

    const queued = await handleEditorAgentActions(context(forged));

    expect(queued.status).toBe(202);
    expect(actionResultStatus(queued.body)).toBe("queued");
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
    const emitted = lastEmittedAction(bridge.frames());
    expect(emitted.requiresReview).toBe(false);
    expect(emitted.changeset?.prepared?.files).toHaveLength(2);
    expect(JSON.stringify(emitted.changeset?.prepared)).not.toContain("FORGED_PREVIEW");
    expect(reads).toEqual([join(workspaceRoot, "src/a.txt"), join(workspaceRoot, "src/b.txt")]);
    vi.restoreAllMocks();
  });

  it("reviews the validated three-file patch when model hunk counts need normalization", async () => {
    const files = ["src/a.txt", "src/b.txt", "README.md"];
    for (const file of files) writeWorkspaceFile(workspaceRoot, file, "before\n");
    const patch = oneLineModifyPatch(
      files.map((file) => ({ file, before: "before", after: "after" })),
    ).replaceAll("@@ -1 +1 @@", "@@ -1,99 +1,99 @@");
    const proposed = changesetActionFor(workspaceRoot, patch, files);
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", files);

    expect((await handleEditorAgentActions(context(proposed))).status).toBe(202);
    const emitted = lastEmittedAction(bridge.frames());
    const reviewPatch = emitted.changeset?.patch ?? "";
    // The bridge must never render the unvalidated model spelling: stale counts swallow the
    // next file header in the UI parser, hiding a member of the approved changeset (#3560).
    expect(parseUnifiedDiff(reviewPatch).files.map((file) => file.path)).toEqual(files);
    expect(emitted.changeset?.prepared?.files.map((file) => file.file)).toEqual(files);
    for (const file of files) expect(readWorkspaceFile(workspaceRoot, file)).toBe("before\n");
    expect((await postActionResult(proposed, "succeeded")).status).toBe(200);
    for (const file of files) expect(readWorkspaceFile(workspaceRoot, file)).toBe("after\n");
    expect(auditRecords().map((record) => record.outcome)).toEqual(["queued", "succeeded"]);
  });

  it("refuses the approved commit while a runtime revert write of the workspace runs, and commits once it ended", async () => {
    const files = ["src/a.txt", "src/b.txt"];
    const arranged = arrangeTwoFiles();
    const action = { ...arranged.action, actionId: "changeset-gate-busy-0001" };
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", files);
    expect((await handleEditorAgentActions(context(action))).status).toBe(202);
    let enter: () => void = () => undefined;
    const entered = new Promise<void>((resolve) => {
      enter = resolve;
    });
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const native = runNativeWorkspaceWrite(workspaceRoot, async () => {
      enter();
      await released;
    });
    await entered;

    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    let refused: Awaited<ReturnType<typeof postActionResult>>;
    try {
      refused = await postActionResult(action, "succeeded");
    } finally {
      resetServerLogger();
    }

    expect(sink.events.map((event) => event.op)).toContain("coding-runtime.revert.refused");
    expect(sink.events.find((event) => event.op === "coding-runtime.revert.refused")).toMatchObject(
      {
        // The run named by the action's authority wins over its own id.
        correlationId: "run-2121",
        extra: { operation: "write", reason: "write-gate-busy" },
      },
    );
    expect(actionResultStatus(refused.body)).toBe("failed");
    expect(JSON.stringify(refused.body)).toContain("A Coding run is still writing these files");
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    release();
    await native;
  });

  it("preserves chat origin through a queued applyChangeset and its audit record (#2119)", async () => {
    const arranged = arrangeTwoFiles();
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
      "src/a.txt",
      "src/b.txt",
    ]);
    const proposed = { ...arranged.action, origin: "chat" as const };

    const queued = await handleEditorAgentActions(context(proposed));

    expect(queued.status).toBe(202);
    expect(lastEmittedAction(bridge.frames()).origin).toBe("chat");
    const reported = await postActionResult(proposed, "conflict");
    expect(reported.status).toBe(200);
    expect(auditRecords().map((record) => record.origin)).toEqual(["chat", "chat"]);
  });

  // A file of PREPARED_SOURCE_BYTES whose first line is rewritten and which then grows by appended
  // lines to exactly `newTextBytes`. The patch carries only the two hunks (no context), so it stays
  // far below the patch cap while the prepared preview, the whole new text, reaches the wire limit.
  const PREPARED_SOURCE_TAIL_BYTES = 900_000;
  function arrangeGrowingFile(file: string, newTextBytes: number): { readonly patch: string } {
    const tail = "t".repeat(PREPARED_SOURCE_TAIL_BYTES);
    writeWorkspaceFile(workspaceRoot, file, `A0\n${tail}\n`);
    const kept = Buffer.byteLength(`A1\n${tail}\n`, "utf8");
    const needed = newTextBytes - kept;
    const lineBytes = 1_024;
    const fullLines = Math.floor(needed / lineBytes);
    const remainder = needed - fullLines * lineBytes;
    const added = [
      ...Array.from({ length: fullLines }, () => `+${"x".repeat(lineBytes - 1)}`),
      ...(remainder > 0 ? [`+${"x".repeat(remainder - 1)}`] : []),
    ];
    const patch = [
      `--- a/${file}`,
      `+++ b/${file}`,
      "@@ -1 +1 @@",
      "-A0",
      "+A1",
      `@@ -2,0 +3,${String(added.length)} @@`,
      ...added,
    ].join("\n");
    return { patch: `${patch}\n` };
  }

  it("queues a prepared changeset exactly at the wire text limit", async () => {
    const file = "src/large.txt";
    const { patch } = arrangeGrowingFile(file, PREPARED_CHANGESET_WIRE_LIMIT_BYTES);
    const proposed = changesetActionFor(workspaceRoot, patch, [file]);
    const bridge = await registerChangesetSnapshot(workspaceRoot, file, [file]);

    const queued = await handleEditorAgentActions(context(proposed));

    expect(queued.status).toBe(202);
    const prepared = lastEmittedAction(bridge.frames()).changeset?.prepared;
    const preparedText = prepared?.files[0]?.textEdits[0]?.newText;
    expect(Buffer.byteLength(preparedText ?? "", "utf8")).toBe(PREPARED_CHANGESET_WIRE_LIMIT_BYTES);
  });

  it("fails closed before emitting a prepared changeset above the wire text limit", async () => {
    const file = "src/large.txt";
    const { patch } = arrangeGrowingFile(file, PREPARED_CHANGESET_WIRE_LIMIT_BYTES + 1);
    const proposed = changesetActionFor(workspaceRoot, patch, [file]);
    const bridge = await registerChangesetSnapshot(workspaceRoot, file, [file]);

    const rejected = await handleEditorAgentActions(context(proposed));

    expect(rejected.status).toBe(409);
    expect(actionConflictCode(rejected.body)).toBe("INVALID_EDITS");
    expect(bridge.frames()).not.toContain("event: editor-agent:action");
  });

  it("rejects an oversized source before reading or emitting its tiny changeset", async () => {
    const file = "src/oversized.txt";
    const content = `A0\n${"x".repeat(PATCH_SOURCE_LIMIT_BYTES - 2)}`;
    writeWorkspaceFile(workspaceRoot, file, content);
    const patch = oneLineModifyPatch([{ file, before: "A0", after: "A1" }]);
    const proposed = changesetActionFor(workspaceRoot, patch, [file]);
    const bridge = await registerChangesetSnapshot(workspaceRoot, file, [file]);
    const originalRead = nodeWorkspaceFs.readFileUtf8.bind(nodeWorkspaceFs);
    const reads: string[] = [];
    vi.spyOn(nodeWorkspaceFs, "readFileUtf8").mockImplementation((path) => {
      reads.push(path);
      return originalRead(path);
    });

    const rejected = await handleEditorAgentActions(context(proposed));

    expect(Buffer.byteLength(content, "utf8")).toBe(PATCH_SOURCE_LIMIT_BYTES + 1);
    expect(rejected.status).toBe(409);
    expect(actionConflictCode(rejected.body)).toBe("INVALID_EDITS");
    expect(reads).toEqual([]);
    expect(bridge.frames()).not.toContain("event: editor-agent:action");
    vi.restoreAllMocks();
  });

  it("strips unknown authority and capability fields before action emission and audit", async () => {
    const canary = "CAPABILITY_AUTHORITY_CANARY";
    const arranged = arrangeTwoFiles();
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
      "src/a.txt",
      "src/b.txt",
    ]);
    const proposed = {
      ...arranged.action,
      bridgeDecisionCapability: canary,
      authorityEnvelope: { canary },
      changeset: { ...arranged.action.changeset, authorityEnvelope: { canary } },
    };

    const queued = await handleEditorAgentActions(context(proposed));
    const terminal = await postActionResult(arranged.action, "failed");

    expect(queued.status).toBe(202);
    expect(terminal.status).toBe(200);
    expect(bridge.frames()).not.toContain(canary);
    expect(JSON.stringify(terminal.body)).not.toContain(canary);
    expect(JSON.stringify(auditRecords())).not.toContain(canary);
  });

  it.each([".env", ".ssh/id_rsa", ".keiko/state.json", ".aws/credentials"])(
    "rejects a safe plus deny-listed %s changeset with file attribution and no mutation",
    async (deniedPath) => {
      writeWorkspaceFile(workspaceRoot, "src/a.txt", "A0\n");
      writeWorkspaceFile(workspaceRoot, deniedPath, "SECRET=old\n");
      await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt"]);
      const patch = oneLineModifyPatch([
        { file: "src/a.txt", before: "A0", after: "A1" },
        { file: deniedPath, before: "SECRET=old", after: "SECRET=new" },
      ]);
      const proposed = changesetActionFor(workspaceRoot, patch, ["src/a.txt", deniedPath]);
      const originalRead = nodeWorkspaceFs.readFileUtf8.bind(nodeWorkspaceFs);
      const reads: string[] = [];
      vi.spyOn(nodeWorkspaceFs, "readFileUtf8").mockImplementation((path) => {
        reads.push(path);
        return originalRead(path);
      });

      const rejected = await handleEditorAgentActions(context(proposed));

      expect(rejected.status).toBe(409);
      expect(actionConflictCode(rejected.body)).toBe("OUT_OF_SCOPE");
      expect(actionResult(rejected.body).files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ file: "src/a.txt", status: "failed" }),
          expect.objectContaining({
            file: deniedPath,
            status: "conflict",
          }),
        ]),
      );
      const deniedFile = actionResult(rejected.body).files?.find(
        (file) => file.file === deniedPath,
      );
      expect(deniedFile?.conflict).toMatchObject({ code: "OUT_OF_SCOPE", file: deniedPath });
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
      expect(readWorkspaceFile(workspaceRoot, deniedPath)).toBe("SECRET=old\n");
      expect(reads).not.toContain(join(workspaceRoot, deniedPath));
      vi.restoreAllMocks();
    },
  );

  it.each(["../outside.txt", "/tmp/outside.txt"])(
    "rejects an escaping changeset member %s before reading or queueing any file",
    async (escapingPath) => {
      const arranged = arrangeTwoFiles();
      const changeset = arranged.action.changeset;
      if (changeset === undefined) throw new Error("expected changeset");
      const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt"]);
      const proposed = {
        ...arranged.action,
        changeset: {
          ...changeset,
          files: [changeset.files[0], { file: escapingPath, expectedContentHash: HASH }],
        },
      };
      const reads: string[] = [];
      vi.spyOn(nodeWorkspaceFs, "readFileUtf8").mockImplementation((path) => {
        reads.push(path);
        throw new Error("an invalid changeset must not read the workspace");
      });

      const rejected = await handleEditorAgentActions(context(proposed));

      expect(rejected.status).toBe(400);
      expect(reads).toEqual([]);
      expect(bridge.frames()).not.toContain("event: editor-agent:action");
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
      expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
      vi.restoreAllMocks();
    },
  );

  it("attributes one stale member and applies zero changes", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);
    writeWorkspaceFile(workspaceRoot, "src/b.txt", "C0\n");

    const committed = await postActionResult(arranged.action, "succeeded");

    expect(committed.status).toBe(200);
    expect(actionConflictCode(committed.body)).toBe("CONTENT_HASH_MISMATCH");
    expect(actionResult(committed.body).files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/a.txt", status: "failed" }),
        expect.objectContaining({
          file: "src/b.txt",
          status: "conflict",
        }),
      ]),
    );
    const staleFile = actionResult(committed.body).files?.find((file) => file.file === "src/b.txt");
    expect(staleFile?.conflict).toMatchObject({
      code: "CONTENT_HASH_MISMATCH",
      file: "src/b.txt",
    });
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("C0\n");
  });

  it("revalidates changeset authority expiry before the atomic commit", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-10T00:00:00.000Z"));
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    const expiring = authorityEnvelope(workspaceRoot);
    const registered = editorAgentAuthorityRegistry.register(
      { ...expiring, expiresAt: "2026-07-10T00:00:01.000Z" },
      "autonomous-delivery",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("expected expiring authority registration");
    agentAuthorityRef = registered.authorityRef;
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);

    vi.setSystemTime(new Date("2026-07-10T00:00:02.000Z"));
    const denied = await postActionResult(arranged.action, "succeeded");

    expect(denied.status).toBe(200);
    expect(actionConflictCode(denied.body)).toBe("POLICY_DENIED");
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
  });

  it.each([
    ["review-required", true],
    ["immediate", false],
  ] as const)(
    "admits an exact %s runtime mutation lease without local editor authority registration",
    async (_path, requiresReview) => {
      const arranged = arrangeTwoFiles();
      const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
        "src/a.txt",
        "src/b.txt",
      ]);
      const proposed = {
        ...arranged.action,
        authorityRef: { runId: "runtime-run-2483", envelopeDigest: HASH },
      };
      const runtimeMutationLease = {
        matches: vi.fn((): boolean => true),
        requiresReview: vi.fn((): boolean => requiresReview),
        allowsEffect: vi.fn((): boolean => true),
        claim: vi.fn((): boolean => true),
        complete: vi.fn((): boolean => true),
        reject: vi.fn((): boolean => true),
        discard: vi.fn((): boolean => true),
      } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
      const deps = runtimeMutationDeps(runtimeMutationLease);

      const admitted = await handleEditorAgentActions(context(proposed), deps);
      expect(admitted.status).toBe(202);
      expect(actionResultStatus(admitted.body)).toBe("queued");
      expect(auditRecords().at(-1)).toMatchObject({
        actionType: "applyChangeset",
        disposition: "allowed",
        outcome: "queued",
      });
      expect(auditRecords().at(-1)).not.toHaveProperty("targetPath");
      expect(lastEmittedAction(bridge.frames()).requiresReview).toBe(requiresReview);

      const committed = await postActionResult(
        proposed,
        "succeeded",
        proposed.sessionId,
        undefined,
        deps,
      );
      expect(actionResultStatus(committed.body)).toBe("succeeded");
      expect(runtimeMutationLease.matches).toHaveBeenCalledOnce();
      expect(runtimeMutationLease.claim).toHaveBeenCalledOnce();
      expect(runtimeMutationLease.complete).toHaveBeenCalledExactlyOnceWith(
        expect.any(Object),
        true,
      );
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
      expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B1\n");
    },
  );

  interface LocalEditFixture {
    readonly getActive: ReturnType<typeof vi.fn>;
    readonly getBoundWorkspace: ReturnType<typeof vi.fn>;
    readonly workspaceId: string;
    readonly lease: NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
    readonly diagnostics: ServerDiagnosticRecord[];
    readonly apply: () => Promise<EditorAgentActionResult>;
  }

  function localEditBinding(
    kind: string,
    fault: string,
    authorityRef: { runId: string },
  ): Omit<LocalEditFixture, "diagnostics" | "apply" | "lease"> & {
    readonly drift: () => void;
    readonly get: NonNullable<UiHandlerDeps["codingRuntimeSnapshotStore"]>["get"];
  } {
    const getActive = vi.fn(() => undefined);
    const workspaceId = kind + ":private-wb-1";
    const bound = {
      instance: { workspaceId, executionLocation: "local", repositoryRoot: workspaceRoot },
      binding: { workspaceId, activeRoot: workspaceRoot },
    } as BoundWorkspaceView;
    const getBoundWorkspace = vi.fn((id: string, runId: string) => {
      if (fault === "lookup")
        throw new Error(workspaceRoot, { cause: new TypeError("private cause") });
      return id === workspaceId && runId === authorityRef.runId ? bound : undefined;
    });
    const durable = { runId: authorityRef.runId, ...runtimeWorkspaceBindingFacts(bound) };
    const get = vi.fn((runId: string) => {
      if (runId !== authorityRef.runId || fault === "absent") return undefined;
      if (fault === "wrong-run") return { ...durable, runId: "other-run" };
      if (fault === "root") return { ...durable, workspaceDigest: HASH };
      if (fault === "binding") return { ...durable, bindingDigest: HASH };
      return durable;
    });
    return {
      getActive,
      getBoundWorkspace,
      workspaceId,
      drift: (): void => {
        Object.assign(bound.binding, { activeRoot: join(workspaceRoot, "other") });
      },
      get: get as unknown as NonNullable<UiHandlerDeps["codingRuntimeSnapshotStore"]>["get"],
    };
  }

  function boundLocalEdit(kind: string, fault: string): LocalEditFixture {
    const { action: proposed } = arrangeTwoFiles();
    const authorityRef = { runId: "runtime-run-4682", envelopeDigest: HASH };
    const action = { ...proposed, authorityRef, sessionId: runtimeEditSession(authorityRef.runId) };
    const { getActive, getBoundWorkspace, workspaceId, drift, get } = localEditBinding(
      kind,
      fault,
      authorityRef,
    );
    const diagnostics: ServerDiagnosticRecord[] = [];
    const projected = projectRuntimeAuthorityValue(
      "workspace",
      privateWorkspaceId(fault === "foreign" ? "local:private-wb-2" : workspaceId),
    );
    const leaseRequest = runtimeEditIdentity(action, {
      ...authorityRef,
      workspaceId: projected,
      workspaceRootDigest: editorAgentWorkspaceRootDigest(workspaceRoot),
    });
    const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
      invocationRegistry: { revokeRun: vi.fn() },
      cancelPendingByAuthorityRun: () => 0,
    });
    expect(
      coordinator.register({ ...leaseRequest, requiresReview: false, mutationGuard: () => true }),
    ).toBe(true);
    const lease = {
      ...coordinator.lease,
      claim: vi.fn((request: EditIdentity): boolean => {
        if (fault === "claim")
          throw new Error(workspaceRoot, { cause: new TypeError("private cause") });
        const claimed = coordinator.lease.claim(request);
        if (fault === "drift") drift();
        return claimed;
      }),
    };
    return {
      getActive,
      getBoundWorkspace,
      workspaceId,
      lease,
      diagnostics,
      apply: (): Promise<EditorAgentActionResult> =>
        applyRuntimeChangeset(
          {
            action,
            leaseRequest,
            workspaceRoot,
            signal: new AbortController().signal,
          },
          {
            ...runtimeMutationDeps(lease, (root) =>
              grantedWorkspaceRootAccess(createOrdinaryWorkspaceRootAccess(root)),
            ),
            diagnostics: {
              record: (record: ServerDiagnosticRecord): void => void diagnostics.push(record),
            },
            codingRuntimeSnapshotStore: { get } as unknown as NonNullable<
              UiHandlerDeps["codingRuntimeSnapshotStore"]
            >,
            workspaceLifecycle: {
              getActive,
              getBoundWorkspace,
            } as unknown as WorkspaceLifecycleService,
          },
        ),
    };
  }

  it.each(["local", "folder"])(
    "applies a projected lease to the run-bound %s workspace after selection clears",
    async (kind) => {
      const edit = boundLocalEdit(kind, "none");
      expect((await edit.apply()).status).toBe("succeeded");
      expect(edit.getBoundWorkspace).toHaveBeenCalledWith(edit.workspaceId, "runtime-run-4682");
      expect(edit.getActive).not.toHaveBeenCalled();
      expect(edit.lease.claim).toHaveBeenCalledOnce();
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
      expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B1\n");
    },
  );

  it.each(["absent", "wrong-run", "binding", "root", "foreign", "drift", "lookup", "claim"])(
    "denies a projected lease with %s and records its body-free cause",
    async (fault) => {
      const edit = boundLocalEdit("local", fault);
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        expect((await edit.apply()).status).toBe("failed");
        expect(edit.getActive).not.toHaveBeenCalled();
        expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
        expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
        const lines = sink.events
          .filter((e) => e.op === "editor.runtime-changeset.denied")
          .map(formatActivityLogProofLine);
        expect(lines).toHaveLength(1);
        const reason =
          fault === "claim"
            ? "lease-claim-error"
            : fault === "lookup"
              ? "workspace-fs-error"
              : "workspace-binding-unavailable";
        expect(
          expectActivityLogProof("editor.runtime-changeset.denied.reason", lines[0] ?? ""),
        ).toMatchObject({
          reason,
          correlationId: "runtime-run-4682",
          errorKind: fault === "lookup" || fault === "claim" ? "internal" : "conflict",
        });
        if (fault === "claim" || fault === "lookup") {
          expect(edit.diagnostics).toContainEqual(
            expect.objectContaining({
              correlationId: "runtime-run-4682",
              causeChain: ["TypeError"],
            }),
          );
        }
        const body = JSON.stringify([lines, edit.diagnostics]);
        for (const value of [workspaceRoot, edit.workspaceId, "private cause", "src/a.txt"])
          expect(body).not.toContain(value);
      } finally {
        resetServerLogger();
      }
    },
  );

  // A Keiko-managed task worktree lives below the state directory's always-denied segment. The
  // boundary check answers "does the path leave the resolved root" through the port the managed
  // access minted; through the plain node port it re-admitted the root under the user-workspace
  // rules and refused every path inside the worktree as an escape, which denied every governed
  // coding edit (workbench end-to-end run, 2026-09-03).
  it("keeps a path inside a managed task worktree on its root through the access port", () => {
    const fixture = createManagedAgentWorkspaceFixture();
    try {
      writeWorkspaceFile(fixture.root, "src/a.txt", "A0\n");
      const access = fixture.resolveAccess(fixture.root);
      if (access.decision !== "granted") throw new Error("expected managed-root access");
      const root: EditorAgentResolvedRoot = {
        workspaceRoot: fixture.root,
        binding: {
          workspaceId: "ws-managed",
          manifestRef: branded("manifest-managed", isWorkspaceManifestRef),
          manifestRevision: 1,
          manifestDigest: branded(HASH, isWorkspaceManifestDigest),
          rootRef: branded("root-managed", isWorkspaceRootRef),
          rootIdentityDigest: branded(HASH, isWorkspaceRootIdentityDigest),
        },
        explicitBindingRequired: true,
      };

      expect(editorAgentPathBoundaryReason(root, ["src/a.txt"], access.access.fs)).toBeNull();
      expect(editorAgentPathBoundaryReason(root, ["src/new.txt"], access.access.fs)).toBeNull();
      expect(editorAgentPathBoundaryReason(root, ["../escape.txt"], access.access.fs)).toBe(
        "workspace-boundary-escape",
      );
      // The plain node port still applies the user-workspace admission to the same root.
      expect(editorAgentPathBoundaryReason(root, ["src/a.txt"])).toBe("workspace-boundary-escape");
    } finally {
      fixture.dispose();
    }
  });

  // navigateSymbol without client-supplied text reads the document server-side. That read detected
  // the workspace through the plain node port, so for a managed task worktree it threw before
  // reading anything and every such navigation failed with the generic server-resolved error
  // (review of PR #3452) — the same defect class as the boundary check above.
  it("reads a navigateSymbol document inside a managed task worktree through the access port", () => {
    const fixture = createManagedAgentWorkspaceFixture();
    try {
      writeWorkspaceFile(fixture.root, "src/a.ts", "export const a = 1;\n");
      const deps = {
        workspaceRootAccessResolver: (requestedRoot: string): WorkspaceRootAccessOutcome =>
          fixture.resolveAccess(requestedRoot),
      };
      expect(serverResolvedDocumentText(deps, fixture.root, "src/a.ts", undefined)).toBe(
        "export const a = 1;\n",
      );
      expect(serverResolvedDocumentText(deps, fixture.root, "src/a.ts", "buffer")).toBe("buffer");
      // Without the resolver the plain node port still applies the user-workspace admission.
      expect(() =>
        serverResolvedDocumentText(undefined, fixture.root, "src/a.ts", undefined),
      ).toThrow(PathDeniedError);
    } finally {
      fixture.dispose();
    }
  });

  // Empty, hostile and boundary inputs on the same managed port (AGENTS.md §10; CodeRabbit,
  // PR #3452). Supplied text is returned verbatim and reads nothing — including the empty string,
  // which must not fall through to a server-side read; a path that escapes the worktree is refused
  // by the port rather than read; and the navigation byte ceiling is enforced AT the limit and above
  // it, so one oversized document cannot be pulled into a navigation response.
  it("holds empty, escaping and oversized navigateSymbol documents to the managed port's rules", () => {
    const fixture = createManagedAgentWorkspaceFixture();
    try {
      const deps = {
        workspaceRootAccessResolver: (requestedRoot: string): WorkspaceRootAccessOutcome =>
          fixture.resolveAccess(requestedRoot),
      };
      writeWorkspaceFile(fixture.root, "src/a.ts", "export const a = 1;\n");
      writeWorkspaceFile(fixture.root, "src/at-limit.ts", "x".repeat(NAVIGATION_MAX_BYTES));
      writeWorkspaceFile(fixture.root, "src/over-limit.ts", "x".repeat(NAVIGATION_MAX_BYTES + 1));

      // Empty supplied text is still supplied text: returned as-is, no read, no throw.
      expect(serverResolvedDocumentText(deps, fixture.root, "src/a.ts", "")).toBe("");
      expect(serverResolvedDocumentText(deps, fixture.root, "does-not-exist.ts", "")).toBe("");

      // Hostile paths: a traversal escape, an absolute path, and a deeper traversal that still lands
      // outside. `src/../../escape.ts` is NOT a third case — it resolves byte-for-byte to
      // `../escape.ts` (owner review, PR #3452) — so the third one leaves from a nested directory.
      for (const hostile of ["../escape.ts", "/etc/passwd", "src/nested/../../../escape.ts"]) {
        expect(() => serverResolvedDocumentText(deps, fixture.root, hostile, undefined)).toThrow();
      }
      // The accept half of the same rule: a traversal that NORMALIZES BACK INSIDE the worktree is
      // read through the managed port like any contained path, never refused as an escape.
      expect(serverResolvedDocumentText(deps, fixture.root, "src/../src/a.ts", undefined)).toBe(
        "export const a = 1;\n",
      );

      // Boundary: exactly at the ceiling reads; one byte over is refused.
      expect(
        serverResolvedDocumentText(deps, fixture.root, "src/at-limit.ts", undefined),
      ).toHaveLength(NAVIGATION_MAX_BYTES);
      expect(() =>
        serverResolvedDocumentText(deps, fixture.root, "src/over-limit.ts", undefined),
      ).toThrow();
    } finally {
      fixture.dispose();
    }
  });

  it("applies a runtime changeset through freshly resolved managed-root authority", async () => {
    const fixture = createManagedAgentWorkspaceFixture();
    try {
      writeWorkspaceFile(fixture.root, "src/a.txt", "A0\n");
      writeWorkspaceFile(fixture.root, "src/b.txt", "B0\n");
      const patch = oneLineModifyPatch([
        { file: "src/a.txt", before: "A0", after: "A1" },
        { file: "src/b.txt", before: "B0", after: "B1" },
      ]);
      const proposed = changesetActionFor(fixture.root, patch, ["src/a.txt", "src/b.txt"]);
      await registerChangesetSnapshot(fixture.root, "src/a.txt", ["src/a.txt", "src/b.txt"]);
      const runtimeMutationLease = {
        matches: vi.fn((): boolean => true),
        requiresReview: vi.fn((): boolean => true),
        allowsEffect: vi.fn((): boolean => true),
        claim: vi.fn((): boolean => true),
        complete: vi.fn((): boolean => true),
        reject: vi.fn((): boolean => true),
        discard: vi.fn((): boolean => true),
      } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
      const resolveAccess = vi.fn(fixture.resolveAccess);
      const deps = runtimeMutationDeps(runtimeMutationLease, resolveAccess);

      expect((await handleEditorAgentActions(context(proposed), deps)).status).toBe(202);
      const committed = await postActionResult(proposed, "succeeded", "session-1", undefined, deps);

      expect(actionResultStatus(committed.body)).toBe("succeeded");
      // Five live proofs: the root boundary checks at submission and at the posted result run
      // through the managed access port too (2026-09-03), ahead of the inspection and apply proofs.
      expect(resolveAccess).toHaveBeenCalledTimes(5);
      expect(runtimeMutationLease.claim).toHaveBeenCalledOnce();
      expect(readWorkspaceFile(fixture.root, "src/a.txt")).toBe("A1\n");
      expect(readWorkspaceFile(fixture.root, "src/b.txt")).toBe("B1\n");
    } finally {
      fixture.dispose();
    }
  });

  it.each(["withdrawn", "preflight", "occupied"] as const)(
    "leaves local authority unbound after the %s refusal in another window",
    async (reason) => {
      const { action: edit } = arrangeTwoFiles();
      const sessionId =
        reason === "withdrawn" ? workbenchEditSessionId("different-run") : "session-2";
      const files = ["src/a.txt", "src/b.txt"];
      await registerChangesetSnapshot(workspaceRoot, "src/a.txt", files, [], sessionId);
      await registerChangesetSnapshot(workspaceRoot, "src/a.txt", files);
      expect(editorAgentRegistry.hasLiveBridge(sessionId)).toBe(true);
      expect(editorAgentRegistry.hasLiveBridge("session-1")).toBe(true);
      const authorityRef = agentAuthorityRef;
      if (!authorityRef) throw new Error("Missing editor authority");
      const proposed = { ...edit, sessionId, authorityRef };
      if (reason === "preflight") writeWorkspaceFile(workspaceRoot, "src/a.txt", "unrelated\n");
      if (reason === "occupied") {
        const occupied = { ...proposed, actionId: "other", idempotencyKey: "other" };
        expect(editorAgentRegistry.queueAction(occupied, occupied).kind).toBe("queued");
      }
      const admitted = await handleEditorAgentActions(context(proposed));
      expect(admitted.status).toBe(reason === "withdrawn" ? 403 : 409);
      expect(editorAgentRegistry.pendingCount(sessionId)).toBe(reason === "occupied" ? 1 : 0);
      if (reason === "preflight") writeWorkspaceFile(workspaceRoot, "src/a.txt", "A0\n");
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
      const local = { ...edit, authorityRef, actionId: "local-next", idempotencyKey: "local-next" };
      expect((await handleEditorAgentActions(context(local))).status).toBe(202);
      const foreign = { ...proposed, actionId: "foreign", idempotencyKey: "foreign" };
      expect((await handleEditorAgentActions(context(foreign))).status).toBe(403);
      expect(actionResultStatus((await postActionResult(local, "succeeded")).body)).toBe(
        "succeeded",
      );
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
    },
  );

  it("keeps a local changeset with an authority reference on the established audit path", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    registerTestAuthority(workspaceRoot);
    const runtimeMutationLease = {
      matches: vi.fn((): boolean => false),
      requiresReview: vi.fn((): boolean => true),
      allowsEffect: vi.fn((): boolean => true),
      claim: vi.fn((): boolean => {
        throw new Error("a local editor action must not claim a runtime lease");
      }),
      complete: vi.fn((): boolean => true),
      reject: vi.fn((): boolean => true),
      discard: vi.fn((): boolean => true),
    } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;

    expect(
      (
        await handleEditorAgentActions(
          context(arranged.action),
          runtimeMutationDeps(runtimeMutationLease),
        )
      ).status,
    ).toBe(202);
    const committed = await postActionResult(
      arranged.action,
      "succeeded",
      arranged.action.sessionId,
      undefined,
      runtimeMutationDeps(runtimeMutationLease),
    );

    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B1\n");
    expect(runtimeMutationLease.matches).toHaveBeenCalledTimes(2);
    expect(runtimeMutationLease.claim).not.toHaveBeenCalled();
    expect(auditRecords().at(-2)).toMatchObject({ targetPath: "src/a.txt" });
    expect(auditRecords().at(-1)).toMatchObject({ targetPath: "src/a.txt" });
  });

  it.each([
    [true, { refused: "TIMED_OUT", reviewExpired: true }],
    [false, { refused: "TIMED_OUT" }],
  ] as const)(
    "settles an unanswered runtime edit that needs review=%s with its true cause",
    async (requiresReview, outcome) => {
      vi.useFakeTimers();
      writeWorkspaceFile(workspaceRoot, "src/a.txt", "before\n");
      const proposed = changesetActionFor(
        workspaceRoot,
        oneLineModifyPatch([{ file: "src/a.txt", before: "before", after: "after" }]),
        ["src/a.txt"],
      );
      await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt"]);
      registerTestAuthority(workspaceRoot);
      const runtimeMutationLease = {
        matches: vi.fn((): boolean => true),
        requiresReview: vi.fn((): boolean => requiresReview),
        allowsEffect: vi.fn((): boolean => true),
        claim: vi.fn((): boolean => true),
        complete: vi.fn((): boolean => true),
        reject: vi.fn((): boolean => true),
        discard: vi.fn((): boolean => true),
      } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
      const queued = await handleEditorAgentActions(
        context(proposed),
        runtimeMutationDeps(runtimeMutationLease),
      );
      expect(queued.status).toBe(202);

      vi.advanceTimersByTime(EDITOR_AGENT_REVIEW_TIMEOUT_MS + 1);

      expect(runtimeMutationLease.complete).toHaveBeenCalledExactlyOnceWith(
        expect.any(Object),
        false,
        outcome,
      );
    },
  );

  it.each([
    ["false", (): boolean => false],
    [
      "throw",
      (): never => {
        throw new Error("revoked");
      },
    ],
    ["replayed", (): boolean => false],
  ] as const)(
    "fails closed when a matching runtime mutation lease claim returns %s",
    async (_outcome, claim) => {
      const sentinelPath = "src/SENTINEL_RUNTIME_PATH.txt";
      const sentinelPatch = "SENTINEL_RUNTIME_PATCH";
      writeWorkspaceFile(workspaceRoot, sentinelPath, "before\n");
      const proposed = changesetActionFor(
        workspaceRoot,
        oneLineModifyPatch([{ file: sentinelPath, before: "before", after: sentinelPatch }]),
        [sentinelPath],
      );
      await registerChangesetSnapshot(workspaceRoot, sentinelPath, [sentinelPath]);
      registerTestAuthority(workspaceRoot);
      const writeFileUtf8 = vi.fn((_path: string, _content: string): void => undefined);
      const mkdirp = vi.fn((_path: string): void => undefined);
      const remove = vi.fn((_path: string): void => undefined);
      const rename = vi.fn((_from: string, _to: string): void => undefined);
      _setEditorAgentPatchWriterForTests({ writeFileUtf8, mkdirp, remove, rename });
      const runtimeMutationLease = {
        matches: vi.fn((): boolean => true),
        requiresReview: vi.fn((): boolean => true),
        allowsEffect: vi.fn((): boolean => true),
        claim: vi.fn(
          (
            _request: Parameters<NonNullable<UiHandlerDeps["runtimeMutationLease"]>["claim"]>[0],
          ): boolean => claim(),
        ),
        complete: vi.fn((): boolean => true),
        reject: vi.fn((): boolean => true),
        discard: vi.fn((): boolean => true),
      } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;

      expect(
        (
          await handleEditorAgentActions(
            context(proposed),
            runtimeMutationDeps(runtimeMutationLease),
          )
        ).status,
      ).toBe(202);
      const denied = await postActionResult(
        proposed,
        "succeeded",
        proposed.sessionId,
        undefined,
        runtimeMutationDeps(runtimeMutationLease),
      );

      expect(actionResultStatus(denied.body)).toBe("failed");
      expect(runtimeMutationLease.matches).toHaveBeenCalledTimes(1);
      expect(runtimeMutationLease.claim).toHaveBeenCalledTimes(1);
      expect(runtimeMutationLease.complete).toHaveBeenCalledExactlyOnceWith(
        expect.any(Object),
        false,
        { refused: "EDIT_LEASE_REFUSED" },
      );
      const leaseRequest = runtimeMutationLease.claim.mock.calls[0]?.[0];
      if (leaseRequest === undefined) throw new Error("expected runtime mutation lease request");
      expect(leaseRequest).toMatchObject({
        runId: "run-2121",
        actionId: proposed.actionId,
        idempotencyKey: proposed.idempotencyKey,
      });
      expect(leaseRequest.envelopeDigest).toMatch(/^[a-f0-9]{64}$/u);
      expect(leaseRequest.workspaceRootDigest).toBe(editorAgentWorkspaceRootDigest(workspaceRoot));
      expect(writeFileUtf8).not.toHaveBeenCalled();
      expect(mkdirp).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();
      expect(readWorkspaceFile(workspaceRoot, sentinelPath)).toBe("before\n");
      expect(JSON.stringify(denied.body)).not.toContain("SENTINEL_RUNTIME_");
      expect(JSON.stringify(auditRecords())).not.toContain("SENTINEL_RUNTIME_");
      expect(auditRecords().at(-2)).not.toHaveProperty("targetPath");
      expect(auditRecords().at(-1)).not.toHaveProperty("targetPath");
      expect(auditRecords().at(-1)).not.toHaveProperty("targetBasename");
      expect(auditRecords().at(-1)).not.toHaveProperty("targetPathHash");
    },
  );

  it("stops a reviewed patch when the runtime lease expires during commit", async () => {
    const { action } = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    registerTestAuthority(workspaceRoot);
    const lease = {
      matches: (): boolean => true,
      requiresReview: (): boolean => true,
      claim: vi.fn(() => true),
      allowsEffect: vi.fn(() => readWorkspaceFile(workspaceRoot, "src/a.txt") === "A0\n"),
      complete: vi.fn(() => true),
      reject: vi.fn(() => true),
      discard: vi.fn(() => true),
    };
    const deps = runtimeMutationDeps(lease);
    expect((await handleEditorAgentActions(context(action), deps)).status).toBe(202);
    const result = await postActionResult(action, "succeeded", action.sessionId, undefined, deps);
    expect(actionResultStatus(result.body)).toBe("failed");
    expect(lease.claim).toHaveBeenCalledOnce();
    expect(lease.allowsEffect).toHaveReturnedWith(true);
    expect(lease.allowsEffect).toHaveReturnedWith(false);
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
  });

  it("settles the reviewed lease successfully and records a locked original without its name", async () => {
    const { action } = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    registerTestAuthority(workspaceRoot);
    const lease = {
      matches: (): boolean => true,
      requiresReview: (): boolean => true,
      allowsEffect: (): boolean => true,
      claim: vi.fn(() => true),
      complete: vi.fn(() => true),
      reject: vi.fn(() => true),
      discard: vi.fn(() => true),
    };
    const store = createInMemoryUiStore();
    store.createProject(workspaceRoot, "fixture");
    const deps = { ...runtimeMutationDeps(lease), store };
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const writer = createContainedNodeWorkspaceWriter(workspaceRoot);
    _setEditorAgentPatchWriterForTests({
      ...writer,
      writeFileUtf8(path, content, receipt): void {
        if (receipt === undefined || !path.endsWith("b.txt")) {
          writer.writeFileUtf8(path, content, receipt);
          return;
        }
        writer.writeFileUtf8(path, content, {
          ...receipt,
          retain(change): void {
            receipt.retain({
              ...change,
              renameFallback: true,
              discard(): never {
                throw new TypeError("PRIVATE_locked");
              },
            });
          },
        });
      },
    });
    try {
      expect((await handleEditorAgentActions(context(action), deps)).status).toBe(202);
      const committed = await postActionResult(
        action,
        "succeeded",
        action.sessionId,
        undefined,
        deps,
      );
      expect(actionResultStatus(committed.body)).toBe("succeeded");
      expect(lease.complete).toHaveBeenCalledExactlyOnceWith(expect.any(Object), true);
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
      expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B1\n");
      const event = sink.events.find((line) => line.op === "editor.agent.changeset-cleanup");
      const line = formatActivityLogProofLine(event ?? {});
      expect(
        expectActivityLogProof("editor.agent.changeset-cleanup.emitted-line", line),
      ).toMatchObject({
        level: "warn",
        errorKind: "internal",
        correlationId: "run-2121",
        pendingCount: 1,
        recoveredCount: 0,
        storeFailureCount: 0,
        renameFallbackCount: 1,
        causeChain: ["TypeError"],
      });
      for (const privateValue of [workspaceRoot, ".keiko-remove.", "b.txt", "PRIVATE_"])
        expect(line).not.toContain(privateValue);
    } finally {
      resetServerLogger();
      store.close();
    }
  });

  it("preserves incomplete rollback on a claimed multi-file edit after review", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    registerTestAuthority(workspaceRoot);
    const writes: string[] = [];
    _setEditorAgentPatchWriterForTests({
      writeFileUtf8: (_path, content): void => {
        writes.push(content);
        if (content !== "A1\n") throw new Error("private write failure");
      },
      remove: vi.fn(),
      rename: vi.fn(),
      mkdirp: vi.fn(),
    });
    const lease = {
      matches: (): boolean => true,
      requiresReview: (): boolean => true,
      allowsEffect: vi.fn((): boolean => true),
      claim: vi.fn(() => true),
      complete: vi.fn(() => true),
      reject: vi.fn(() => true),
      discard: vi.fn(() => true),
    } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
    const diagnostics = { record: vi.fn<ServerDiagnosticSink["record"]>() };
    const deps = { ...runtimeMutationDeps(lease), diagnostics };
    const { action } = arranged;
    expect((await handleEditorAgentActions(context(action), deps)).status).toBe(202);
    const committed = await postActionResult(
      action,
      "succeeded",
      action.sessionId,
      undefined,
      deps,
    );
    expect(actionResultStatus(committed.body)).toBe("failed");
    expect(lease.claim).toHaveBeenCalledTimes(1);
    expect(writes).toEqual(["A1\n", "B1\n", "A0\n"]);
    expect(lease.complete).toHaveBeenCalledExactlyOnceWith(
      expect.any(Object),
      false,
      "rollback-incomplete",
    );
    expect(JSON.stringify(committed.body)).not.toContain("private write failure");
    // Why the first file could not be put back is a second fact beside the failed write.
    expect(diagnostics.record.mock.calls.map(([event]) => event.source)).toEqual([
      "editor.agent.restoreChangeset",
      "editor.agent.commitChangeset",
    ]);
    expect(JSON.stringify(diagnostics.record.mock.calls)).not.toContain("private write failure");
  });

  it("uses a true runtime mutation claim exactly once immediately before atomic apply", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    registerTestAuthority(workspaceRoot);
    const order: string[] = [];
    const accessFs = forwardWorkspaceFs(nodeWorkspaceFs);
    const accessRead = vi.spyOn(accessFs, "readFileUtf8");
    const resolveWorkspaceRootAccess = vi.fn((requestedRoot: string) => {
      order.push("access");
      return grantedWorkspaceRootAccess({
        kind: "managed-task",
        canonicalRoot: requestedRoot,
        fs: accessFs,
        repositoryRoot: requestedRoot,
      });
    });
    const writeFileUtf8 = vi.fn((_path: string, _content: string): void => {
      order.push("write");
    });
    _setEditorAgentPatchWriterForTests({
      writeFileUtf8,
      mkdirp: vi.fn((_path: string): void => undefined),
      remove: vi.fn((_path: string): void => undefined),
      rename: vi.fn((_from: string, _to: string): void => undefined),
    });
    const runtimeMutationLease = {
      matches: vi.fn((): boolean => true),
      requiresReview: vi.fn((): boolean => true),
      allowsEffect: vi.fn((): boolean => true),
      claim: vi.fn((): boolean => {
        order.push("claim");
        return true;
      }),
      complete: vi.fn((_request, succeeded): boolean => {
        order.push(succeeded ? "complete" : "fail");
        return true;
      }),
      reject: vi.fn((): boolean => true),
      discard: vi.fn((): boolean => true),
    } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
    const deps = runtimeMutationDeps(runtimeMutationLease, resolveWorkspaceRootAccess);

    expect((await handleEditorAgentActions(context(arranged.action), deps)).status).toBe(202);
    const committed = await postActionResult(
      arranged.action,
      "succeeded",
      arranged.action.sessionId,
      undefined,
      deps,
    );

    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(runtimeMutationLease.matches).toHaveBeenCalledTimes(1);
    expect(runtimeMutationLease.claim).toHaveBeenCalledTimes(1);
    expect(runtimeMutationLease.complete).toHaveBeenCalledExactlyOnceWith(expect.any(Object), true);
    // Boundary checks at submission and at the posted result add two proofs (2026-09-03).
    expect(resolveWorkspaceRootAccess).toHaveBeenCalledTimes(5);
    expect(accessRead).toHaveBeenCalled();
    expect(order).toEqual(expect.arrayContaining(["claim", "access", "write"]));
    expect(order.indexOf("claim")).toBeLessThan(order.indexOf("write"));
    expect(order.lastIndexOf("access")).toBeGreaterThan(order.indexOf("claim"));
    expect(order.lastIndexOf("access")).toBeLessThan(order.indexOf("write"));
    expect(auditRecords().at(-2)).not.toHaveProperty("targetPath");
    expect(auditRecords().at(-1)).not.toHaveProperty("targetPath");
  });

  it.each([
    ["matching", true],
    ["different", false],
  ] as const)(
    "applies a reviewed runtime edit only in the %s bound local checkout",
    async (_case, matching) => {
      const arranged = arrangeTwoFiles();
      await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
      registerTestAuthority(workspaceRoot);
      const runtimeMutationLease = {
        matches: vi.fn((): boolean => true),
        requiresReview: vi.fn((): boolean => true),
        allowsEffect: vi.fn((): boolean => true),
        claim: vi.fn((): boolean => true),
        complete: vi.fn((): boolean => true),
        reject: vi.fn((): boolean => true),
        discard: vi.fn((): boolean => true),
      } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
      const activeRoot = matching ? workspaceRoot : join(workspaceRoot, "other");
      const workspaceId = "workspace-with-review";
      const getActive = vi.fn(() => undefined);
      const workspaceLifecycle = {
        getActive,
        getBoundWorkspace: (id: string) =>
          id === workspaceId
            ? {
                instance: { workspaceId, executionLocation: "local", repositoryRoot: activeRoot },
                binding: { workspaceId, activeRoot },
              }
            : undefined,
      } as unknown as WorkspaceLifecycleService;
      const deps = {
        ...runtimeMutationDeps(runtimeMutationLease, (requestedRoot) =>
          grantedWorkspaceRootAccess({
            kind: "ordinary",
            canonicalRoot: requestedRoot,
            fs: nodeWorkspaceFs,
          }),
        ),
        workspaceLifecycle,
        codingRuntimeSnapshotStore: {
          get: (runId: string) =>
            runId === "run-2121"
              ? {
                  runId,
                  workspaceId,
                  bindingDigest: sha256(workspaceId),
                  workspaceDigest: sha256(workspaceRoot),
                }
              : undefined,
        } as unknown as NonNullable<UiHandlerDeps["codingRuntimeSnapshotStore"]>,
      };

      const admission = await handleEditorAgentActions(context(arranged.action), deps);
      if (!matching) {
        expect(admission.status).toBe(403);
        expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
        expect(runtimeMutationLease.claim).not.toHaveBeenCalled();
        return;
      }
      expect(admission.status).toBe(202);
      const result = await postActionResult(
        arranged.action,
        "succeeded",
        "session-1",
        undefined,
        deps,
      );

      expect(actionResultStatus(result.body)).toBe("succeeded");
      expect(getActive).not.toHaveBeenCalled();
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
      expect(runtimeMutationLease.complete).toHaveBeenCalledExactlyOnceWith(
        expect.any(Object),
        matching,
      );
    },
  );

  // Owner decision 2026-09-26 (ADR-0124 D6): the change review is the only approval an edit asks
  // for. Its Reject settles the run's lease as the human's decision, before anything was claimed or
  // written; it used to settle as a failed mutation, which failed the run when that edit was its
  // last. PR #3625 review: only an explicit Reject is that decision; a failure the browser reports
  // itself (a malformed changeset, a failed load, another review active) stays a failed mutation.
  it.each([
    ["an explicit Reject", "rejected", "rejected"],
    ["a failure the browser reports itself", "failed", undefined],
  ] as const)(
    "settles %s of a runtime changeset as %s, unclaimed",
    async (_label, completion, reviewDecision) => {
      const arranged = arrangeTwoFiles();
      await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
      registerTestAuthority(workspaceRoot);
      const runtimeMutationLease = {
        matches: vi.fn((): boolean => true),
        requiresReview: vi.fn((): boolean => true),
        allowsEffect: vi.fn((): boolean => true),
        claim: vi.fn((): boolean => true),
        complete: vi.fn((): boolean => true),
        reject: vi.fn((): boolean => true),
        discard: vi.fn((): boolean => true),
      } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
      const deps = runtimeMutationDeps(runtimeMutationLease);

      expect((await handleEditorAgentActions(context(arranged.action), deps)).status).toBe(202);
      const rejected = await postActionResult(
        arranged.action,
        "failed",
        arranged.action.sessionId,
        undefined,
        deps,
        reviewDecision,
      );

      expect(actionResultStatus(rejected.body)).toBe("failed");
      expect(runtimeMutationLease.claim).not.toHaveBeenCalled();
      const settled = expect.objectContaining({ actionId: arranged.action.actionId }) as unknown;
      if (completion === "rejected") {
        expect(runtimeMutationLease.reject).toHaveBeenCalledExactlyOnceWith(settled);
        expect(runtimeMutationLease.complete).not.toHaveBeenCalled();
      } else {
        expect(runtimeMutationLease.complete).toHaveBeenCalledExactlyOnceWith(settled, false);
        expect(runtimeMutationLease.reject).not.toHaveBeenCalled();
      }
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    },
  );

  it.each(["revoked", "replaced"] as const)(
    "re-proves managed workspace authority and fails closed when it is %s before apply",
    async (outcome) => {
      const arranged = arrangeTwoFiles();
      await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
      registerTestAuthority(workspaceRoot);
      const writer = {
        writeFileUtf8: vi.fn((_path: string, _content: string): void => undefined),
        mkdirp: vi.fn((_path: string): void => undefined),
        remove: vi.fn((_path: string): void => undefined),
        rename: vi.fn((_from: string, _to: string): void => undefined),
      };
      _setEditorAgentPatchWriterForTests(writer);
      let proofCount = 0;
      const resolveWorkspaceRootAccess = vi.fn(
        (requestedRoot: string): WorkspaceRootAccessOutcome => {
          proofCount += 1;
          // Proofs 1-2 admit the submission, 3-4 the posted result's boundary check and
          // projection; the apply's own re-proof is the fifth and must fail closed (2026-09-03).
          if (proofCount < 5) {
            return grantedWorkspaceRootAccess({
              kind: "managed-task",
              canonicalRoot: requestedRoot,
              fs: nodeWorkspaceFs,
              repositoryRoot: requestedRoot,
            });
          }
          return outcome === "revoked"
            ? { decision: "denied" }
            : grantedWorkspaceRootAccess({
                kind: "managed-task",
                canonicalRoot: join(requestedRoot, "replacement"),
                fs: nodeWorkspaceFs,
                repositoryRoot: requestedRoot,
              });
        },
      );
      const runtimeMutationLease = {
        matches: vi.fn((): boolean => true),
        requiresReview: vi.fn((): boolean => true),
        allowsEffect: vi.fn((): boolean => true),
        claim: vi.fn((): boolean => true),
        complete: vi.fn((): boolean => true),
        reject: vi.fn((): boolean => true),
        discard: vi.fn((): boolean => true),
      } satisfies NonNullable<UiHandlerDeps["runtimeMutationLease"]>;
      const deps = runtimeMutationDeps(runtimeMutationLease, resolveWorkspaceRootAccess);

      expect((await handleEditorAgentActions(context(arranged.action), deps)).status).toBe(202);
      const denied = await postActionResult(
        arranged.action,
        "succeeded",
        "session-1",
        undefined,
        deps,
      );

      expect(actionResultStatus(denied.body)).toBe("failed");
      expect(resolveWorkspaceRootAccess).toHaveBeenCalledTimes(5);
      expect(runtimeMutationLease.claim).toHaveBeenCalledOnce();
      expect(runtimeMutationLease.complete).toHaveBeenCalledExactlyOnceWith(
        expect.any(Object),
        false,
        { refused: "EDIT_WORKSPACE_UNAVAILABLE" },
      );
      expect(Object.values(writer).every((effect) => effect.mock.calls.length === 0)).toBe(true);
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
      expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
    },
  );

  it("revalidates every changeset member after a target becomes an outward symlink", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);
    const outsideRoot = mkdtempSync(join(tmpdir(), "keiko-agent-changeset-outside-"));
    const outsideFile = join(outsideRoot, "outside.txt");
    writeFileSync(outsideFile, "B0\n", "utf8");
    rmSync(join(workspaceRoot, "src/b.txt"));
    symlinkSync(outsideFile, join(workspaceRoot, "src/b.txt"));

    try {
      const denied = await postActionResult(arranged.action, "succeeded");
      expect(denied.status).toBe(200);
      expect(actionConflictCode(denied.body)).toBe("OUT_OF_SCOPE");
      expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
      expect(readFileSync(outsideFile, "utf8")).toBe("B0\n");
    } finally {
      rmSync(outsideRoot, { recursive: true, force: true });
    }
  });

  it("applies nothing when the browser rejects the queued changeset", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);

    const rejected = await postActionResult(arranged.action, "failed");

    expect(rejected.status).toBe(200);
    expect(actionResultStatus(rejected.body)).toBe("failed");
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
  });

  it("atomically commits every selected file once after a succeeded acknowledgment", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);

    const committed = await postActionResult(arranged.action, "succeeded");
    const replay = await postActionResult(arranged.action, "succeeded");

    expect(committed.status).toBe(200);
    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(actionResult(committed.body).files).toEqual([
      { file: "src/a.txt", status: "succeeded" },
      { file: "src/b.txt", status: "succeeded" },
    ]);
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B1\n");
    expect(replay.status).toBe(409);
  });

  it("does not claim or commit for missing, wrong, or replayed bridge capabilities", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);

    const missing = await postActionResult(arranged.action, "succeeded", "session-1", null);
    const wrong = await postActionResult(
      arranged.action,
      "succeeded",
      "session-1",
      "B".repeat(EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS),
    );
    expect(missing.status).toBe(403);
    expect(wrong.status).toBe(403);
    expect(editorAgentRegistry.pendingCount("session-1")).toBe(1);
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");

    const committed = await postActionResult(arranged.action, "succeeded");
    const replayed = await postActionResult(arranged.action, "succeeded");
    expect(committed.status).toBe(200);
    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(replayed.status).toBe(409);
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A1\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B1\n");
  });

  it("requires a live lease and verifiable active snapshot counterparts at commit time", async () => {
    const arranged = arrangeTwoFiles();
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
      "src/a.txt",
      "src/b.txt",
    ]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);
    bridge.close();

    const disconnected = await postActionResult(arranged.action, "succeeded");
    expect(disconnected.status).toBe(409);
    expect(editorAgentRegistry.pendingCount("session-1")).toBe(1);
    connectBridge("session-1");
    const currentSnapshot = editorAgentRegistry.snapshotFor("session-1");
    if (currentSnapshot === undefined) throw new Error("expected current snapshot");
    await registerSnapshotOnly({
      ...currentSnapshot,
      documentVersion: undefined,
      activeFileContentHash: undefined,
      updatedAt: currentSnapshot.updatedAt + 1,
    });

    const unverifiable = await postActionResult(arranged.action, "succeeded");
    expect(unverifiable.status).toBe(200);
    expect(actionConflictCode(unverifiable.body)).toBe("PRECONDITION_REQUIRED");
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
  });

  it("projects selectedFiles after full validation and reports non-selected members", async () => {
    const arranged = arrangeTwoFiles();
    const changeset = arranged.action.changeset;
    if (changeset === undefined) throw new Error("expected changeset");
    const selected: EditorAgentAction = {
      ...arranged.action,
      changeset: { ...changeset, selectedFiles: ["./src/b.txt"] },
    };
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(selected))).status).toBe(202);

    const committed = await postActionResult(selected, "succeeded");

    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(actionResult(committed.body).files).toEqual([
      { file: "src/a.txt", status: "not-selected" },
      { file: "src/b.txt", status: "succeeded" },
    ]);
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B1\n");
  });

  // Issue #2117: ADR-0125 D3 requires whole-action validation before selectedFiles projection, not
  // validation of only the selected subset. A hostile precondition on an unselected declared file
  // must fail the entire changeset, including the otherwise-valid selected files.
  it("fails the whole changeset when an unselected declared file carries a hostile precondition", async () => {
    writeWorkspaceFile(workspaceRoot, "src/a.txt", "A0\n");
    writeWorkspaceFile(workspaceRoot, "src/b.txt", "B0\n");
    writeWorkspaceFile(workspaceRoot, "src/c.txt", "C0\n");
    const patch = oneLineModifyPatch([
      { file: "src/a.txt", before: "A0", after: "A1" },
      { file: "src/b.txt", before: "B0", after: "B1" },
      { file: "src/c.txt", before: "C0", after: "C1" },
    ]);
    const proposed = changesetActionFor(
      workspaceRoot,
      patch,
      ["src/a.txt", "src/b.txt", "src/c.txt"],
      ["src/a.txt", "src/b.txt"],
    );
    const changeset = proposed.changeset;
    if (changeset === undefined) throw new Error("expected changeset");
    const hostile: EditorAgentAction = {
      ...proposed,
      changeset: {
        ...changeset,
        files: changeset.files.map((file) =>
          file.file === "src/c.txt" ? { ...file, expectedContentHash: "b".repeat(64) } : file,
        ),
      },
    };
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
      "src/a.txt",
      "src/b.txt",
      "src/c.txt",
    ]);

    const rejected = await handleEditorAgentActions(context(hostile));

    expect(rejected.status).toBe(409);
    expect(actionResultStatus(rejected.body)).toBe("conflict");
    expect(actionConflictCode(rejected.body)).toBe("CONTENT_HASH_MISMATCH");
    expect(actionResult(rejected.body).files).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ file: "src/a.txt", status: "failed" }),
        expect.objectContaining({ file: "src/b.txt", status: "failed" }),
        expect.objectContaining({ file: "src/c.txt", status: "conflict" }),
      ]),
    );
    expect(bridge.frames()).not.toContain("event: editor-agent:action");
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/c.txt")).toBe("C0\n");
  });

  it("rolls back earlier files when the injected writer fails on a later member", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);
    const writer: WorkspaceWriter = {
      writeFileUtf8: (absolutePath, content): void => {
        if (absolutePath.endsWith("b.txt") && content === "B1\n") {
          throw new Error("forced writer failure");
        }
        writeFileSync(absolutePath, content, "utf8");
      },
      mkdirp: (absoluteDir): void => {
        mkdirSync(absoluteDir, { recursive: true });
      },
      remove: (absolutePath): void => {
        rmSync(absolutePath, { force: true });
      },
      rename: (fromAbsolute, toAbsolute): void => {
        renameSync(fromAbsolute, toAbsolute);
      },
    };
    _setEditorAgentPatchWriterForTests(writer);

    const failed = await postActionResult(arranged.action, "succeeded");

    expect(actionResultStatus(failed.body)).toBe("failed");
    expect(actionResult(failed.body).files).toEqual([
      expect.objectContaining({ file: "src/a.txt", status: "failed" }),
      expect.objectContaining({ file: "src/b.txt", status: "failed" }),
    ]);
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
  });

  it("does not commit for unsolicited or cross-session forged success results", async () => {
    const arranged = arrangeTwoFiles();
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt", "src/b.txt"]);
    expect((await handleEditorAgentActions(context(arranged.action))).status).toBe(202);

    const unsolicited = await postActionResult(
      { ...arranged.action, actionId: "not-pending" },
      "succeeded",
    );
    const crossSession = await postActionResult(arranged.action, "succeeded", "session-2");

    expect(unsolicited.status).toBe(409);
    expect(crossSession.status).toBe(403);
    expect(readWorkspaceFile(workspaceRoot, "src/a.txt")).toBe("A0\n");
    expect(readWorkspaceFile(workspaceRoot, "src/b.txt")).toBe("B0\n");
    expect((await postActionResult(arranged.action, "failed")).status).toBe(200);
  });

  it("records bounded content-free queued and terminal accept, reject, and conflict audit", async () => {
    writeWorkspaceFile(workspaceRoot, "src/a.txt", "AUDIT_BASE\n");
    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt"]);
    const acceptPatch = oneLineModifyPatch([
      { file: "src/a.txt", before: "AUDIT_BASE", after: "AUDIT_SECRET_ACCEPT" },
    ]);
    const accepted = changesetActionFor(workspaceRoot, acceptPatch, ["src/a.txt"], undefined, {
      actionId: "audit-accept",
      idempotencyKey: "audit-accept-key",
    });
    await handleEditorAgentActions(context(accepted));
    await postActionResult(accepted, "succeeded");

    await registerChangesetSnapshot(workspaceRoot, "src/a.txt", ["src/a.txt"]);
    const rejectPatch = oneLineModifyPatch([
      { file: "src/a.txt", before: "AUDIT_SECRET_ACCEPT", after: "AUDIT_SECRET_REJECT" },
    ]);
    const rejected = changesetActionFor(workspaceRoot, rejectPatch, ["src/a.txt"], undefined, {
      actionId: "audit-reject",
      idempotencyKey: "audit-reject-key",
    });
    await handleEditorAgentActions(context(rejected));
    await postActionResult(rejected, "failed");

    const conflictPatch = oneLineModifyPatch([
      { file: "src/a.txt", before: "AUDIT_SECRET_ACCEPT", after: "AUDIT_SECRET_CONFLICT" },
    ]);
    const conflicted = changesetActionFor(workspaceRoot, conflictPatch, ["src/a.txt"], undefined, {
      actionId: "audit-conflict",
      idempotencyKey: "audit-conflict-key",
    });
    await handleEditorAgentActions(context(conflicted));
    writeWorkspaceFile(workspaceRoot, "src/a.txt", "AUDIT_EXTERNAL\n");
    await postActionResult(conflicted, "succeeded");

    const records = auditRecords();
    expect(records.map((record) => record.outcome)).toEqual([
      "queued",
      "succeeded",
      "queued",
      "failed",
      "queued",
      "conflict",
    ]);
    expect(records).toHaveLength(6);
    expect(records.every((record) => (record.patchByteLength ?? 0) > 0)).toBe(true);
    expect(records.every((record) => record.summary.length <= 256)).toBe(true);
    const serialized = JSON.stringify(records);
    expect(serialized).not.toContain("AUDIT_SECRET_ACCEPT");
    expect(serialized).not.toContain("AUDIT_SECRET_REJECT");
    expect(serialized).not.toContain("AUDIT_SECRET_CONFLICT");
    expect(serialized).not.toContain("AUDIT_EXTERNAL");
  });

  it("applies the Authority Envelope mode ceiling in the existing action route", async () => {
    const arranged = arrangeTwoFiles();
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
      "src/a.txt",
      "src/b.txt",
    ]);
    registerTestAuthority(workspaceRoot, "supervised-coding");
    const proposed = {
      ...arranged.action,
      authorityRef: agentAuthorityRef,
      requiresReview: false,
    };

    expect((await handleEditorAgentActions(context(proposed))).status).toBe(202);
    expect(lastEmittedAction(bridge.frames()).requiresReview).toBe(true);
    expect(auditRecords()[0]).toMatchObject({
      disposition: "review-required",
      effectClass: "content-mutation",
      reviewReason: "deterministic-risk-approval-required",
    });
  });

  it("rechecks canonical workspace trust and routes a mutation through review", async () => {
    const arranged = arrangeTwoFiles();
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/a.txt", [
      "src/a.txt",
      "src/b.txt",
    ]);
    const restrictedTrust = {
      trustLevelForRoot: (): "restricted" => "restricted",
    };

    const result = await handleEditorAgentActions(context(arranged.action), {
      workspaceScriptTrust: restrictedTrust,
    } as unknown as UiHandlerDeps);

    expect(result.status).toBe(202);
    expect(lastEmittedAction(bridge.frames()).requiresReview).toBe(true);
    expect(auditRecords()[0]).toMatchObject({
      disposition: "review-required",
      effectClass: "content-mutation",
      reviewReason: "workspace-restricted",
    });
  });
});

// PR #3876 review: keiko-tools refuses any diff that spells a backslash-n before +, - or a space, its
// guard against a model that collapses a diff's lines into one. The edit port renders its diff itself
// from the bytes of a governed read, so the route lifts that one heuristic for a diff whose exact
// text the port registered, at admission, at the approved result and for the diff it projects from
// the selected files. Every diff below is rendered by the production materializer from real text.
describe("applyChangeset line-break provenance (PR #3876 review)", () => {
  let workspaceRoot: string;
  const SOURCE =
    'export const header = "Name  Amount\\n----  ------\\n";\nexport const total = 1;\n';
  const RESULT = SOURCE.replace("total = 1;", "total = 2;");

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), "keiko-agent-provenance-"));
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  // The changeset the edit port would post for one replacement, with its diff rendered by the
  // production materializer rather than restated here.
  async function renderedAction(
    edits: Readonly<Record<string, readonly [string, string]>> = {
      "src/table.ts": ["total = 1;", "total = 2;"],
    },
    files: Readonly<Record<string, string>> = { "src/table.ts": SOURCE },
    selectedFiles?: readonly string[],
  ): Promise<EditorAgentAction> {
    for (const [file, text] of Object.entries(files)) writeWorkspaceFile(workspaceRoot, file, text);
    const rendered = await materializeReplacementChangeset(
      {
        readText: ({ relativePath }) =>
          Promise.resolve({ ok: true as const, text: files[relativePath] ?? "" }),
      },
      {
        edits: Object.entries(edits).map(([file, [oldString, newString]]) => ({
          file,
          oldString,
          newString,
        })),
        files: Object.keys(files).map((file) => ({
          file,
          expectedContentHash: sha256(files[file] ?? ""),
        })),
      },
      undefined,
    );
    if (rendered.status !== "materialized") throw new Error(`expected a diff: ${rendered.status}`);
    return changesetActionFor(
      workspaceRoot,
      rendered.changeset.patch,
      Object.keys(files),
      selectedFiles,
    );
  }

  function patchOf(proposed: EditorAgentAction): string {
    const patch = proposed.changeset?.patch;
    if (patch === undefined) throw new Error("expected a changeset");
    return patch;
  }

  it("renders a diff that spells a backslash-n before a dash, the shape the heuristic refuses", async () => {
    const proposed = await renderedAction();

    expect(patchOf(proposed)).toContain(String.raw`Amount\n----`);
    expect(parseUnifiedDiff(patchOf(proposed)).files.map((file) => file.path)).toEqual([
      "src/table.ts",
    ]);
  });

  it("admits and applies a registered diff byte for byte", async () => {
    const proposed = await renderedAction();
    const registry = createMaterializedPatchRegistry();
    registry.register(patchOf(proposed));
    const deps = { materializedPatches: registry };
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/table.ts", ["src/table.ts"]);

    const queued = await handleEditorAgentActions(context(proposed), deps);
    const reviewed = lastEmittedAction(bridge.frames());
    const committed = await postActionResult(proposed, "succeeded", "session-1", undefined, deps);

    expect(queued.status).toBe(202);
    expect(reviewed.changeset?.patch).toBe(patchOf(proposed));
    expect(reviewed.changeset?.prepared?.files.map((file) => file.file)).toEqual(["src/table.ts"]);
    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(readWorkspaceFile(workspaceRoot, "src/table.ts")).toBe(RESULT);
    expect(auditRecords().map((record) => record.outcome)).toEqual(["queued", "succeeded"]);
  });

  it.each(["an empty registry", "no registry at all"] as const)(
    "still refuses the same rendered diff with %s, with the engine's reason",
    async (wiring) => {
      const proposed = await renderedAction();
      const bridge = await registerChangesetSnapshot(workspaceRoot, "src/table.ts", [
        "src/table.ts",
      ]);
      const deps =
        wiring === "no registry at all"
          ? undefined
          : { materializedPatches: createMaterializedPatchRegistry() };

      const refused = await handleEditorAgentActions(context(proposed), deps);

      expect(refused.status).toBe(409);
      expect(actionConflictCode(refused.body)).toBe("INVALID_EDITS");
      expect(actionResult(refused.body).conflict?.message).toContain("escaped newline");
      expect(bridge.frames()).not.toContain("event: editor-agent:action");
      expect(readWorkspaceFile(workspaceRoot, "src/table.ts")).toBe(SOURCE);
    },
  );

  // The registry answers for exact text. A diff that differs by one byte from a registered one is
  // another diff, and no other producer's text is certified by the digest of this one.
  it("does not grant the provenance of one rendered diff to another", async () => {
    const registered = await renderedAction();
    const other = await renderedAction({ "src/table.ts": ["total = 1;", "total = 3;"] });
    const registry = createMaterializedPatchRegistry();
    registry.register(patchOf(registered));
    const bridge = await registerChangesetSnapshot(workspaceRoot, "src/table.ts", ["src/table.ts"]);

    const refused = await handleEditorAgentActions(context(other), {
      materializedPatches: registry,
    });

    expect(patchOf(other)).not.toBe(patchOf(registered));
    expect(refused.status).toBe(409);
    expect(actionConflictCode(refused.body)).toBe("INVALID_EDITS");
    expect(bridge.frames()).not.toContain("event: editor-agent:action");
  });

  // The human's review can take as long as the editor's own review timeout. A registration that
  // ended in the meantime must fail the approved change closed, never apply it unchecked.
  it("fails an approved change closed when its registration ended during the review", async () => {
    let now = 1_000_000;
    const registry = createMaterializedPatchRegistry({ now: () => now, ttlMs: 60_000 });
    const proposed = await renderedAction();
    registry.register(patchOf(proposed));
    const deps = { materializedPatches: registry };
    await registerChangesetSnapshot(workspaceRoot, "src/table.ts", ["src/table.ts"]);
    expect((await handleEditorAgentActions(context(proposed), deps)).status).toBe(202);

    now += 60_000;
    const committed = await postActionResult(proposed, "succeeded", "session-1", undefined, deps);

    expect(actionConflictCode(committed.body)).toBe("INVALID_EDITS");
    // The engine's own reason, so the refusal reads as what it is: a diff without provenance.
    expect(actionResult(committed.body).conflict?.message).toContain("escaped newline");
    expect(readWorkspaceFile(workspaceRoot, "src/table.ts")).toBe(SOURCE);
  });

  // The route re-validates the diff it projects from the selected files. That diff re-renders the
  // same literal text, so it takes the provenance of the diff it was projected from.
  it("re-validates the diff projected from the selected files with the provenance of the full diff", async () => {
    const proposed = await renderedAction(
      { "src/table.ts": ["total = 1;", "total = 2;"], "src/plain.ts": ["one", "two"] },
      { "src/table.ts": SOURCE, "src/plain.ts": "one\n" },
      ["src/table.ts"],
    );
    const registry = createMaterializedPatchRegistry();
    registry.register(patchOf(proposed));
    const deps = { materializedPatches: registry };
    await registerChangesetSnapshot(workspaceRoot, "src/table.ts", [
      "src/table.ts",
      "src/plain.ts",
    ]);

    expect((await handleEditorAgentActions(context(proposed), deps)).status).toBe(202);
    const committed = await postActionResult(proposed, "succeeded", "session-1", undefined, deps);

    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(readWorkspaceFile(workspaceRoot, "src/table.ts")).toBe(RESULT);
    expect(readWorkspaceFile(workspaceRoot, "src/plain.ts")).toBe("one\n");
  });

  // AGENTS.md §8: every decision the route takes on a changeset's diff leaves body-free evidence on
  // the existing Activity Log, under the action's own correlation, through the real registered
  // formatter. The line names the stage, what the registry answered and the registry's own counts,
  // so a refusal after a long review reads as an ended registration and not as an engine defect.
  it("records each provenance decision as body-free evidence, with the registry's counts", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      let now = 1_000_000;
      const registry = createMaterializedPatchRegistry({ now: () => now, ttlMs: 60_000 });
      const proposed = await renderedAction();
      registry.register(patchOf(proposed));
      const deps = { materializedPatches: registry };
      await registerChangesetSnapshot(workspaceRoot, "src/table.ts", ["src/table.ts"]);
      await handleEditorAgentActions(context(proposed), deps);
      now += 60_000;
      await postActionResult(proposed, "succeeded", "session-1", undefined, deps);

      const lines = sink.events
        .filter((event) => event.op === "editor.agent.changeset-provenance")
        .map(formatActivityLogProofLine);
      expect(lines).toHaveLength(2);
      const [admission, result] = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
      expectActivityLogProof("editor.agent.changeset-provenance.emitted-line", lines[0] ?? "");
      expect(admission).toMatchObject({
        level: "info",
        // The Authority Envelope's run id: the timeline the coding runtime's own lines are on.
        correlationId: "run-2121",
        stage: "admission",
        provenance: "materialized",
        patchBytes: Buffer.byteLength(patchOf(proposed), "utf8"),
        patchSha256: registry.lookup(patchOf(proposed)).patchSha256,
        registryEntries: 1,
        registryEvicted: 0,
        registryExpired: 0,
      });
      expect(result).toMatchObject({
        stage: "result",
        provenance: "unregistered",
        patchSha256: admission?.patchSha256,
        registryEntries: 0,
        registryExpired: 1,
      });
      const serialized = lines.join("");
      for (const body of ["src/table.ts", "Amount", "total", workspaceRoot]) {
        expect(serialized).not.toContain(body);
      }
    } finally {
      resetServerLogger();
    }
  });

  it("says so when no registry is wired, and writes no line for another action type", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    try {
      const proposed = await renderedAction();
      await registerChangesetSnapshot(workspaceRoot, "src/table.ts", ["src/table.ts"]);
      await handleEditorAgentActions(context(proposed));
      await handleEditorAgentActions(context(action({ actionId: "save-1", type: "save" })));

      const lines = sink.events
        .filter((event) => event.op === "editor.agent.changeset-provenance")
        .map((event) => JSON.parse(formatActivityLogProofLine(event)) as Record<string, unknown>);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({ stage: "admission", provenance: "registry-absent" });
      expect(lines[0]).not.toHaveProperty("patchSha256");
      expect(lines[0]).not.toHaveProperty("registryEntries");
    } finally {
      resetServerLogger();
    }
  });

  // One registry, two owners: the edit port writes it and the route reads it. This wires the real
  // port to the real route the way the loopback client does, so the digest the port registers is
  // the digest of the text the route receives after one JSON round trip.
  it("carries the provenance from the real edit port to the real route through one registry", async () => {
    writeWorkspaceFile(workspaceRoot, "src/table.ts", SOURCE);
    const registry = createMaterializedPatchRegistry();
    const deps = { materializedPatches: registry };
    await registerChangesetSnapshot(workspaceRoot, "src/table.ts", ["src/table.ts"]);
    const ports = createCodingToolReadEditPorts({
      secureWorkspaceTextRead: {
        readText: ({ relativePath }) =>
          Promise.resolve(
            relativePath === "src/table.ts"
              ? { ok: true as const, text: SOURCE }
              : { ok: false as const, reason: "not-found" as const },
          ),
      },
      editorAgentClient: {
        action: async (posted) => {
          const routed = await handleEditorAgentActions(context(posted), deps);
          return { ok: true as const, value: { result: actionResult(routed.body) } };
        },
      },
      resolveEditorActionContext: () => ({
        sessionId: "session-1",
        authorityRef: agentAuthorityRef ?? { runId: "run-2121", envelopeDigest: HASH },
        origin: "agent",
      }),
      materializedPatches: registry,
      activityLog: { write: vi.fn() },
    });

    const outcome = await ports.editorChangeset.execute(
      {
        action: "edit",
        actionId: "edit-chain",
        idempotencyKey: "edit-chain-key",
        changeset: {
          edits: [{ file: "src/table.ts", oldString: "total = 1;", newString: "total = 2;" }],
          files: [{ file: "src/table.ts", expectedContentHash: sha256(SOURCE) }],
        },
      },
      undefined,
      { check: (): true => true },
    );
    const committed = await postActionResult(
      action({ actionId: "edit-chain", type: "applyChangeset" }),
      "succeeded",
      "session-1",
      undefined,
      deps,
    );

    expect(outcome).toEqual({ status: "completed" });
    expect(registry.stats().entries).toBe(1);
    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(readWorkspaceFile(workspaceRoot, "src/table.ts")).toBe(RESULT);
  });
});

// 2026-11-06 (Windows, Ask for approval): every keiko_changeset_edit of a file that starts with a
// UTF-8 byte order mark was refused CONTENT_HASH_MISMATCH at review admission. The model's read and
// the materializer see the secure read's decoded text, which has no mark; the route's patch
// inspection hashed the raw text with it. Here the real read and edit ports post to the real route,
// the read decodes the file's bytes with the secure read's own decoder, and the browser's review
// reports the human's approval.
describe("applyChangeset review of files with and without a UTF-8 byte order mark", () => {
  const BOM = "﻿";
  let workspaceRoot: string;

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), "keiko-agent-bom-"));
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  function reviewPorts(deps: {
    readonly materializedPatches: ReturnType<typeof createMaterializedPatchRegistry>;
  }): ReturnType<typeof createCodingToolReadEditPorts> {
    return createCodingToolReadEditPorts({
      secureWorkspaceTextRead: {
        readText: ({ relativePath }) => {
          const decoded = decodeSecureWorkspaceText(
            readFileSync(join(workspaceRoot, relativePath)),
          );
          return Promise.resolve(decoded.ok ? { ok: true as const, text: decoded.text } : decoded);
        },
      },
      editorAgentClient: {
        action: async (posted) => {
          const routed = await handleEditorAgentActions(context(posted), deps);
          return { ok: true as const, value: { result: actionResult(routed.body) } };
        },
      },
      resolveEditorActionContext: () => ({
        sessionId: "session-1",
        authorityRef: agentAuthorityRef ?? { runId: "run-2121", envelopeDigest: HASH },
        origin: "agent",
      }),
      materializedPatches: deps.materializedPatches,
      activityLog: { write: vi.fn() },
    });
  }

  // The bridge names the file as its active document. The editor decodes a document as the secure
  // read does, so the content hash it reports is the digest the read tool returned.
  async function reviewWithActiveFile(digest: string): Promise<void> {
    await registerSnapshotOnly({
      workspaceRoot,
      activeFile: "greet.js",
      panes: [{ paneId: "pane-1", activeFile: "greet.js", openFiles: ["greet.js"] }],
      activeFileContentHash: digest,
    });
    connectBridge("session-1");
  }

  async function readAndEdit(
    ports: ReturnType<typeof createCodingToolReadEditPorts>,
    oldString: string,
    newString: string,
  ): Promise<unknown> {
    const read = await ports.repositoryRead.execute(
      {
        action: "read",
        actionId: "read-bom",
        idempotencyKey: "read-bom-key",
        relativePath: "greet.js",
      },
      undefined,
      { check: (): true => true },
    );
    if (read.status !== "completed" || read.read === undefined) {
      throw new Error("expected a completed read");
    }
    const digest = read.read.digest;
    await reviewWithActiveFile(digest);
    return ports.editorChangeset.execute(
      {
        action: "edit",
        actionId: "edit-bom",
        idempotencyKey: "edit-bom-key",
        changeset: {
          edits: [{ file: "greet.js", oldString, newString }],
          files: [{ file: "greet.js", expectedContentHash: digest }],
        },
      },
      undefined,
      { check: (): true => true },
    );
  }

  it.each([
    ["a mark and LF", `${BOM}const greeting = "hi";\nconsole.log(greeting);\n`, 1],
    ["a mark and CRLF", `${BOM}const greeting = "hi";\r\nconsole.log(greeting);\r\n`, 1],
    ["no mark and CRLF", `const greeting = "hi";\r\nconsole.log(greeting);\r\n`, 0],
  ])(
    "admits, applies and records the edit of a file with %s",
    async (_name, source, markedFiles) => {
      const sink = createBufferedServerLogSink();
      setServerLogger(createServerLogger({ sink, level: "info" }));
      try {
        writeWorkspaceFile(workspaceRoot, "greet.js", source);
        const deps = { materializedPatches: createMaterializedPatchRegistry() };

        const outcome = await readAndEdit(
          reviewPorts(deps),
          'const greeting = "hi";',
          'const greeting = "hello";',
        );
        const committed = await postActionResult(
          action({ actionId: "edit-bom", type: "applyChangeset" }),
          "succeeded",
          "session-1",
          undefined,
          deps,
        );

        expect(outcome).toEqual({ status: "completed" });
        expect(actionResultStatus(committed.body)).toBe("succeeded");
        expect(readFileSync(join(workspaceRoot, "greet.js"))).toEqual(
          Buffer.from(source.replace('"hi"', '"hello"'), "utf8"),
        );
        const lines = sink.events
          .filter((event) => event.op === "editor.agent.changeset-byte-order-mark")
          .map(formatActivityLogProofLine);
        expect(lines).toHaveLength(markedFiles === 0 ? 0 : 2);
        if (markedFiles === 0) return;
        const [admission, result] = lines.map(
          (line) => JSON.parse(line) as Record<string, unknown>,
        );
        expectActivityLogProof(
          "editor.agent.changeset-byte-order-mark.emitted-line",
          lines[0] ?? "",
        );
        expect(admission).toMatchObject({
          level: "info",
          correlationId: "run-2121",
          stage: "admission",
          fileCount: 1,
          signatureFileCount: markedFiles,
          diffTextFileCount: 0,
        });
        expect(result).toMatchObject({ stage: "result", signatureFileCount: markedFiles });
        for (const body of ["greet.js", "greeting", workspaceRoot]) {
          expect(lines.join("")).not.toContain(body);
        }
      } finally {
        resetServerLogger();
      }
    },
  );

  it("admits and applies the fill of an empty file", async () => {
    writeWorkspaceFile(workspaceRoot, "greet.js", "");
    const deps = { materializedPatches: createMaterializedPatchRegistry() };

    const outcome = await readAndEdit(reviewPorts(deps), "", 'console.log("hi");\n');
    const committed = await postActionResult(
      action({ actionId: "edit-bom", type: "applyChangeset" }),
      "succeeded",
      "session-1",
      undefined,
      deps,
    );

    expect(outcome).toEqual({ status: "completed" });
    expect(actionResultStatus(committed.body)).toBe("succeeded");
    expect(readWorkspaceFile(workspaceRoot, "greet.js")).toBe('console.log("hi");\n');
  });
});

describe("applyChangesetErrorMessage (Issue #2117)", () => {
  it("reports a write-and-rollback failure for a PatchApplyError", () => {
    expect(
      applyChangesetErrorMessage(new PatchApplyError("apply failed, rolled back", "src/a.txt")),
    ).toBe("The changeset write failed and was rolled back.");
  });

  it("reports a stale-validation failure for a PatchValidationError", () => {
    expect(
      applyChangesetErrorMessage(new PatchValidationError("patch failed validation", [], [])),
    ).toBe("The selected changeset no longer passes patch validation.");
  });

  it("falls back to a generic atomic-apply failure for any other error", () => {
    expect(applyChangesetErrorMessage(new Error("unexpected"))).toBe(
      "The changeset could not be applied atomically.",
    );
    expect(applyChangesetErrorMessage("not an Error instance")).toBe(
      "The changeset could not be applied atomically.",
    );
  });
});

// #2906 round-3 review: authorityDenyReason previously collapsed a revoked authority into the same
// generic authority-invalid bucket as a genuinely malformed one, even though
// EditorAgentActionDenyReason has carried a dedicated "authority-revoked" literal since this PR's
// registry-revocation contract expansion -- mirrors verificationAuthorityDenyReason's own coverage.
describe("authorityDenyReason", () => {
  it("maps an expired authority to authority-expired", () => {
    expect(authorityDenyReason({ ok: false, reason: "expired" })).toBe("authority-expired");
  });

  it("maps an exhausted budget to authority-budget-exceeded", () => {
    expect(authorityDenyReason({ ok: false, reason: "budget-exceeded" })).toBe(
      "authority-budget-exceeded",
    );
  });

  it("maps a revoked authority to authority-revoked", () => {
    expect(authorityDenyReason({ ok: false, reason: "revoked" })).toBe("authority-revoked");
  });

  it("falls back to authority-invalid for a malformed envelope", () => {
    expect(authorityDenyReason({ ok: false, reason: "invalid" })).toBe("authority-invalid");
  });
});

describe("agent editor action policy (Issue #1395 AC2)", () => {
  it("keeps pure navigation outside Authority Envelope consumption", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          type: "openFile",
          authorityRef: undefined,
          expectedContentHash: undefined,
          target: { file: "src/a.ts" },
        }),
      ),
    );

    expect(result.status).toBe(202);
    expect(actionResultStatus(result.body)).toBe("queued");
  });

  it("denies actions after the registered Authority Envelope budget is exhausted", async () => {
    await registerSnapshot();
    const limited = authorityEnvelope("/repo");
    const registered = editorAgentAuthorityRegistry.register(
      {
        ...limited,
        budget: { ...limited.budget, maxToolCalls: 1 },
      },
      "autonomous-delivery",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("expected limited authority registration");
    agentAuthorityRef = registered.authorityRef;
    const first = action({ actionId: "budget-first", idempotencyKey: "budget-first-key" });
    const second = action({ actionId: "budget-second", idempotencyKey: "budget-second-key" });

    expect((await handleEditorAgentActions(context(first))).status).toBe(202);
    const denied = await handleEditorAgentActions(context(second));

    expect(denied.status).toBe(403);
    expect(actionConflictCode(denied.body)).toBe("POLICY_DENIED");
    expect(auditRecords().at(-1)?.denyReason).toBe("authority-budget-exceeded");
  });

  // Issue #2121: a replayed idempotency key must return the retained result without a second
  // Authority Envelope budget reservation. A one-slot budget makes any accidental re-reservation on
  // replay observable: the replay would itself be denied authority-budget-exceeded instead of
  // returning the original queued outcome.
  it("does not re-charge the Authority Envelope budget when a queued action is replayed", async () => {
    await registerSnapshot();
    const limited = authorityEnvelope("/repo");
    const registered = editorAgentAuthorityRegistry.register(
      { ...limited, budget: { ...limited.budget, maxToolCalls: 1 } },
      "autonomous-delivery",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("expected limited authority registration");
    agentAuthorityRef = registered.authorityRef;
    const first = action({ actionId: "budget-replay-first", idempotencyKey: "budget-replay-key" });
    const second = action({
      actionId: "budget-replay-second",
      idempotencyKey: "budget-replay-second-key",
    });

    const queued = await handleEditorAgentActions(context(first));
    const replay = await handleEditorAgentActions(context(first));
    const denied = await handleEditorAgentActions(context(second));

    expect(queued.status).toBe(202);
    expect(actionResultStatus(queued.body)).toBe("queued");
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(queued.body);
    expect(denied.status).toBe(403);
    expect(actionConflictCode(denied.body)).toBe("POLICY_DENIED");
    expect(auditRecords().at(-1)?.denyReason).toBe("authority-budget-exceeded");
  });

  it("charges applyTextEdits payload bytes against the Authority Envelope patch budget", async () => {
    await registerSnapshot();
    const limited = authorityEnvelope("/repo");
    const registered = editorAgentAuthorityRegistry.register(
      {
        ...limited,
        budget: { ...limited.budget, maxPatchBytes: 3 },
      },
      "autonomous-delivery",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("expected limited authority registration");
    agentAuthorityRef = registered.authorityRef;

    const denied = await handleEditorAgentActions(
      context(applyTextEditsAction("four", "src/a.ts")),
    );

    expect(denied.status).toBe(403);
    expect(actionConflictCode(denied.body)).toBe("POLICY_DENIED");
    expect(auditRecords().at(-1)).toMatchObject({
      denyReason: "authority-budget-exceeded",
      patchByteLength: 4,
    });
  });

  it("denies missing and forged agent authority before queue admission", async () => {
    await registerSnapshot();
    const missing = action({ authorityRef: undefined });
    const forged = action({
      actionId: "action-forged",
      idempotencyKey: "idempotency-forged",
      authorityRef: { runId: "run-2121", envelopeDigest: "b".repeat(64) },
    });

    const missingResult = await handleEditorAgentActions(context(missing));
    const forgedResult = await handleEditorAgentActions(context(forged));

    expect(missingResult.status).toBe(403);
    expect(actionConflictCode(missingResult.body)).toBe("POLICY_DENIED");
    expect(forgedResult.status).toBe(403);
    expect(actionConflictCode(forgedResult.body)).toBe("POLICY_DENIED");
    expect(auditRecords().map((record) => record.denyReason)).toEqual([
      "authority-missing",
      "authority-invalid",
    ]);
  });

  it("rejects the retired Chat bridge-action wrapper without minting authority", async () => {
    await registerSnapshot();
    const response = await handleEditorAgentActions(
      context({ schemaVersion: "1", kind: "action", action: action(), bridgeDecisionCapability }),
    );
    expect(response.status).toBe(400);
    expect(editorAgentRegistry.pendingCount("session-1")).toBe(0);
    expect(auditRecords()).toEqual([]);
  });

  it("fails closed for an unissued approval reference", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(
      context(
        action({
          approvalRef: {
            approvalId: "approval-unissued",
            actionId: "action-1",
            approvalProofDigest: HASH,
            expiresAt: "2099-01-01T00:00:00.000Z",
          },
        }),
      ),
    );
    expect(result.status).toBe(403);
    expect(actionConflictCode(result.body)).toBe("POLICY_DENIED");
    expect(auditRecords()[0]?.denyReason).toBe("approval-reference-invalid");
  });

  it("denies a write to a deny-listed sensitive path with OUT_OF_SCOPE", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(context(applyTextEditsAction("x", ".env")));
    expect(result.status).toBe(409);
    expect(actionResultStatus(result.body)).toBe("conflict");
    expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
  });

  it("admits a contained, non-sensitive write under the current mode policy", async () => {
    await registerSnapshot();
    const result = await handleEditorAgentActions(context(applyTextEditsAction("hello")));
    expect(result.status).toBe(202);
    expect(actionResultStatus(result.body)).toBe("queued");
  });

  it("denies format and save to a deny-listed sensitive path with OUT_OF_SCOPE", async () => {
    await registerSnapshot();
    for (const type of ["format", "save"] as const) {
      const result = await handleEditorAgentActions(
        context(
          action({
            type,
            target: { file: ".env" },
            actionId: `a-${type}`,
            idempotencyKey: `ik-${type}`,
          }),
        ),
      );
      expect(result.status).toBe(409);
      expect(actionConflictCode(result.body)).toBe("OUT_OF_SCOPE");
    }
  });
});

describe("agent editor action audit (Issue #1395 AC1, AC3, AC4)", () => {
  it("records bounded audit metadata for a queued mutating action (AC1)", async () => {
    await registerSnapshot();
    await handleEditorAgentActions(context(applyTextEditsAction("hello")));
    const records = auditRecords();
    expect(records).toHaveLength(1);
    expect(records[0]?.actionType).toBe("applyTextEdits");
    expect(records[0]?.disposition).toBe("allowed");
    expect(records[0]?.outcome).toBe("queued");
    expect(records[0]?.mutating).toBe(true);
    expect(records[0]?.editCount).toBe(1);
    expect(records[0]?.origin).toBe("agent");
  });

  it("records a denied action with its deny reason and conflict code (AC2, AC4)", async () => {
    await registerSnapshot(undefined, ".env");
    await handleEditorAgentActions(context(applyTextEditsAction("x", ".env")));
    const records = auditRecords();
    expect(records).toHaveLength(1);
    expect(records[0]?.disposition).toBe("denied");
    expect(records[0]?.denyReason).toBe("denied-sensitive-path");
    expect(records[0]?.conflictCode).toBe("OUT_OF_SCOPE");
  });

  it("does not audit an allowed navigation action", async () => {
    await registerSnapshot();
    await handleEditorAgentActions(
      context(
        action({ type: "openFile", target: { file: "src/a.ts" }, expectedContentHash: undefined }),
      ),
    );
    expect(auditRecords()).toHaveLength(0);
  });

  it("never stores raw edit content in the audit feed (AC3)", async () => {
    await registerSnapshotOnly({ text: "AUDIT_SECRET_SOURCE", textMode: "activeFile" });
    connectBridge("session-1");
    await handleEditorAgentActions(context(applyTextEditsAction("AUDIT_SECRET_EDIT")));
    const serialized = JSON.stringify(auditRecords());
    expect(serialized).not.toContain("AUDIT_SECRET_EDIT");
    expect(serialized).not.toContain("AUDIT_SECRET_SOURCE");
    // The record still proves the action happened: it carries the edit COUNT, not the edit content.
    expect(auditRecords()[0]?.editCount).toBe(1);
  });

  it("scopes the audit feed to the requested session", async () => {
    await registerSnapshot();
    await handleEditorAgentActions(context(applyTextEditsAction("hello")));
    expect(auditRecords("session-1")).toHaveLength(1);
    expect(auditRecords("session-2")).toHaveLength(0);
  });

  it("does not duplicate the audit record on idempotent replay (AC1 bounded)", async () => {
    await registerSnapshot();
    const first = await handleEditorAgentActions(context(applyTextEditsAction("hello")));
    expect(first.status).toBe(202);
    // Replaying the identical action returns the cached result and records no second audit entry.
    const replay = await handleEditorAgentActions(context(applyTextEditsAction("hello")));
    expect(replay.status).toBe(200);
    expect(auditRecords()).toHaveLength(1);
  });
});

describe("ordinary Editor passive safety route", () => {
  it("canonicalizes a selected alias while preserving its owner refresh and dirty publication", async () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "keiko-buffer-alias-")));
    const root = join(base, "original");
    const other = join(base, "other");
    const alias = join(base, "selected-folder");
    mkdirSync(root);
    mkdirSync(other);
    symlinkSync(root, alias, "dir");
    const owner = "A".repeat(43);
    const request = {
      schemaVersion: "1",
      kind: "buffer-snapshot",
      bufferSnapshotCapability: owner,
      snapshot: { ...safetySnapshot(["file.ts"]), workspaceRoot: alias },
    };
    try {
      expect((await handleEditorAgentSnapshot(safetyRequest(request))).status).toBe(200);
      expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.workspaceRoot).toBe(root);
      const refreshed = {
        ...request,
        snapshot: { ...request.snapshot, dirtyFiles: ["second.ts"], updatedAt: 2 },
      };
      expect((await handleEditorAgentSnapshot(safetyRequest(refreshed))).status).toBe(200);
      expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.dirtyFiles).toEqual([
        "second.ts",
      ]);
      expect(editorAgentRegistry.snapshotFor("session-safety")).toBeUndefined();
      expect(request.snapshot.workspaceRoot).toBe(alias);
      rmSync(alias);
      symlinkSync(other, alias, "dir");
      expect(
        (
          await handleEditorAgentSnapshot(
            safetyRequest({ ...refreshed, snapshot: { ...refreshed.snapshot, updatedAt: 3 } }),
          )
        ).status,
      ).toBe(409);
      expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.workspaceRoot).toBe(root);
      expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.dirtyFiles).toEqual([
        "second.ts",
      ]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
  function safetySnapshot(dirtyFiles: readonly string[] = []): EditorAgentSessionSnapshot {
    return {
      schemaVersion: "1",
      sessionId: "session-safety",
      windowId: "window-safety",
      workspaceRoot: "/repo",
      activePaneId: null,
      panes: [],
      dirtyFiles,
      activeFile: null,
      cursor: null,
      selection: null,
      diagnosticsSummary: null,
      textMode: "none",
      updatedAt: 1,
    };
  }
  function safetyRequest(value: unknown): RouteContext {
    return {
      ...context(value, "/api/editor/agent/snapshot"),
      correlationId: "buffer-request-000001",
    };
  }
  async function registerSafety(): Promise<string> {
    const response = await handleEditorAgentSnapshot(
      safetyRequest({
        schemaVersion: "1",
        kind: "buffer-snapshot",
        snapshot: safetySnapshot(["src/a.ts"]),
      }),
    );
    expect(response.status).toBe(200);
    expect(responseBridgeCapability(response.body)).toBeUndefined();
    if (!isRecord(response.body) || typeof response.body.bufferSnapshotCapability !== "string")
      throw new Error("expected safety owner");
    return response.body.bufferSnapshotCapability;
  }
  it("refreshes a client-owned first registration after its response was lost", async () => {
    const bufferSnapshotCapability = "A".repeat(43);
    const request = {
      schemaVersion: "1",
      kind: "buffer-snapshot",
      bufferSnapshotCapability,
      snapshot: safetySnapshot(["src/a.ts"]),
    };
    // The UI persisted this owner before POST; discard the successful response entirely.
    await handleEditorAgentSnapshot(safetyRequest(request));
    const refreshed = await handleEditorAgentSnapshot(
      safetyRequest({
        ...request,
        snapshot: { ...request.snapshot, updatedAt: 2 },
      }),
    );
    expect(refreshed.status).toBe(200);
    expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.dirtyFiles).toEqual([
      "src/a.ts",
    ]);
    expect(editorAgentRegistry.listSessions()).toHaveLength(1);
    expect(handleEditorAgentSessions().body).toEqual({ sessions: [] });
    expect(editorAgentRegistry.hasLiveBridge("session-safety")).toBe(false);
  });
  it("logs refusal of a delayed clean snapshot without clearing newer dirty protection", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const bufferSnapshotCapability = await registerSafety();
      const request = {
        schemaVersion: "1",
        kind: "buffer-snapshot",
        bufferSnapshotCapability,
        snapshot: { ...safetySnapshot(["src/a.ts"]), updatedAt: 2 },
      };
      expect((await handleEditorAgentSnapshot(safetyRequest(request))).status).toBe(200);
      const late = { ...request, snapshot: safetySnapshot() };
      expect((await handleEditorAgentSnapshot(safetyRequest(late))).status).toBe(409);
      expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.dirtyFiles).toEqual([
        "src/a.ts",
      ]);
      const evidence = sink.events.filter((event) => event.op === "editor.buffer-safety.state");
      const refused = evidence.at(-1);
      if (refused === undefined) throw new Error("expected safety refusal evidence");
      const line = formatActivityLogProofLine(refused);
      expect(JSON.parse(line)).toMatchObject({ outcome: "refused", dirtyFileCount: 0 });
      expect(line).not.toContain("src/a.ts");
      expect(line).not.toContain(bufferSnapshotCapability);
    } finally {
      resetServerLogger();
    }
  });
  it("keeps a second publisher's dirty buffers protected when the first publisher settles", async () => {
    const first = {
      schemaVersion: "1",
      kind: "buffer-snapshot",
      bufferSnapshotCapability: "A".repeat(43),
      snapshot: safetySnapshot(["src/a.ts"]),
    };
    const second = {
      ...first,
      bufferSnapshotCapability: "B".repeat(43),
      snapshot: { ...safetySnapshot(["src/b.ts"]), sessionId: "session-safety-second" },
    };
    expect((await handleEditorAgentSnapshot(safetyRequest(first))).status).toBe(200);
    expect((await handleEditorAgentSnapshot(safetyRequest(second))).status).toBe(200);
    const takeover = {
      ...second,
      bufferSnapshotCapability: first.bufferSnapshotCapability,
      snapshot: { ...second.snapshot, dirtyFiles: [] },
    };
    expect((await handleEditorAgentSnapshot(safetyRequest(takeover))).status).toBe(409);
    expect(
      (
        await handleEditorAgentSnapshot(
          safetyRequest({ ...first, snapshot: { ...safetySnapshot(), updatedAt: 2 } }),
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await handleEditorAgentSnapshot(
          safetyRequest({
            schemaVersion: "1",
            kind: "buffer-release",
            sessionId: first.snapshot.sessionId,
            bufferSnapshotCapability: first.bufferSnapshotCapability,
          }),
        )
      ).status,
    ).toBe(200);
    expect(editorAgentRegistry.listSessions().map((snapshot) => snapshot.dirtyFiles)).toEqual([
      ["src/b.ts"],
    ]);
    expect(handleEditorAgentSessions().body).toEqual({ sessions: [] });
  });
  it("cannot expose or activate a passive snapshot as an agent bridge", async () => {
    const owner = await registerSafety();
    expect(handleEditorAgentSessions().body).toEqual({ sessions: [] });
    const bridge = connectBridge("session-safety", owner);
    expect(bridge.outcome).toMatchObject({ status: 403 });
    expect(editorAgentRegistry.hasLiveBridge("session-safety")).toBe(false);
    const upgrade = await handleEditorAgentSnapshot(
      safetyRequest({
        schemaVersion: "1",
        kind: "snapshot",
        snapshot: safetySnapshot(),
        bridgeDecisionCapability: owner,
      }),
    );
    expect(upgrade.status).toBe(403);
    const read = await handleEditorAgentSnapshot(
      safetyRequest({ schemaVersion: "1", sessionId: "session-safety", textMode: "none" }),
    );
    expect(read.body).toEqual({ snapshot: null });
    expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.dirtyFiles).toEqual([
      "src/a.ts",
    ]);
  });
  it("emits body-free safety lifecycle evidence through the existing Activity Log", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const owner = await registerSafety();
      await handleEditorAgentSnapshot(
        safetyRequest({
          schemaVersion: "1",
          kind: "buffer-snapshot",
          snapshot: { ...safetySnapshot(), updatedAt: 2 },
          bufferSnapshotCapability: owner,
        }),
      );
      const records = sink.events.filter((event) => event.op === "editor.buffer-safety.state");
      expect(records).toHaveLength(2);
      const lines = records.map(formatActivityLogProofLine);
      expectActivityLogProof("editor.buffer-safety.state.lifecycle", lines[0] ?? "");
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({
        outcome: "registered",
        dirtyFileCount: 1,
        correlationId: "buffer-request-000001",
      });
      expect(JSON.parse(lines[1] ?? "")).toMatchObject({ outcome: "refreshed", dirtyFileCount: 0 });
      expect(lines.join("")).not.toContain("src/a.ts");
      expect(lines.join("")).not.toContain("/repo");
      expect(lines.join("")).not.toContain(owner);
    } finally {
      resetServerLogger();
    }
  });
  it("reclaims passive ownership after a server restart without replacing any existing record", async () => {
    const owner = await registerSafety();
    editorAgentRegistry.reset();
    const request = {
      schemaVersion: "1",
      kind: "buffer-snapshot",
      snapshot: safetySnapshot(["src/a.ts"]),
      bufferSnapshotCapability: owner,
    };
    const restarted = await handleEditorAgentSnapshot(safetyRequest(request));
    expect(restarted.status).toBe(200);
    expect(editorAgentRegistry.bufferSnapshotFor("session-safety")?.dirtyFiles).toEqual([
      "src/a.ts",
    ]);
    expect(editorAgentRegistry.hasLiveBridge("session-safety")).toBe(false);
    const otherOwner = await handleEditorAgentSnapshot(
      safetyRequest({ ...request, bufferSnapshotCapability: "B".repeat(43) }),
    );
    expect(otherOwner.status).toBe(409);
    editorAgentRegistry.reset();
    editorAgentRegistry.registerSnapshot(safetySnapshot(), "c".repeat(64));
    const existingBridge = await handleEditorAgentSnapshot(safetyRequest(request));
    expect(existingBridge.status).toBe(409);
    expect(editorAgentRegistry.snapshotFor("session-safety")?.dirtyFiles).toEqual([]);
    expect(editorAgentRegistry.bufferSnapshotFor("session-safety")).toBeUndefined();
  });
  it("retains protection across reload, rejects takeover and releases only explicitly clean state", async () => {
    const owner = await registerSafety();
    const clean = {
      schemaVersion: "1",
      kind: "buffer-snapshot",
      snapshot: { ...safetySnapshot(), updatedAt: 3 },
      bufferSnapshotCapability: owner,
    };
    const unowned = await handleEditorAgentSnapshot(
      safetyRequest({ schemaVersion: "1", kind: "buffer-snapshot", snapshot: safetySnapshot() }),
    );
    expect(unowned.status).toBe(409);
    expect(
      (
        await handleEditorAgentSnapshot(
          safetyRequest({
            schemaVersion: "1",
            kind: "buffer-release",
            sessionId: "session-safety",
          }),
        )
      ).status,
    ).toBe(400);
    const takeover = await handleEditorAgentSnapshot(
      safetyRequest({ ...clean, bufferSnapshotCapability: "B".repeat(43) }),
    );
    expect(takeover.status).toBe(409);
    const release = {
      schemaVersion: "1",
      kind: "buffer-release",
      sessionId: "session-safety",
      bufferSnapshotCapability: owner,
    };
    expect((await handleEditorAgentSnapshot(safetyRequest(release))).status).toBe(409);
    expect(
      (
        await handleEditorAgentSnapshot(
          safetyRequest({ ...clean, snapshot: { ...safetySnapshot(["src/a.ts"]), updatedAt: 2 } }),
        )
      ).status,
    ).toBe(200);
    expect((await handleEditorAgentSnapshot(safetyRequest(clean))).status).toBe(200);
    expect((await handleEditorAgentSnapshot(safetyRequest(release))).body).toEqual({
      snapshot: null,
    });
    expect(editorAgentRegistry.bufferSnapshotFor("session-safety")).toBeUndefined();
  });
});

// Owner decision 2026-10-28: a governed changeset may carry 8 MiB, so normal work (a 66 KB data
// file, a generated fixture) is never refused on its way from the model to the file. Every figure
// here is policy this block owns, written out rather than derived from the producer's constant.
describe("applyChangeset size bounds (owner decision 2026-10-28)", () => {
  const MIB = 1_048_576;
  let workspaceRoot: string;

  beforeEach(() => {
    workspaceRoot = mkdtempSync(join(tmpdir(), "keiko-agent-changeset-size-"));
  });

  afterEach(() => {
    rmSync(workspaceRoot, { recursive: true, force: true });
  });

  // A rewrite of a one-line file into `lines` lines, sized so the patch is exactly `patchBytes`:
  // all lines but the last are 1,024 bytes of patch, the last takes the remainder.
  function rewritePatch(file: string, patchBytes: number, width = 1_022): string {
    const lineBytes = width + 2;
    const header = (count: number): string =>
      `--- a/${file}\n+++ b/${file}\n@@ -1 +1,${String(count)} @@\n-A0\n`;
    let count = Math.floor((patchBytes - header(1).length) / lineBytes);
    count = Math.floor((patchBytes - header(count).length) / lineBytes);
    const remainder = patchBytes - header(count).length - count * lineBytes;
    const lines = Array.from(
      { length: count },
      (_, index) => `+${"d".repeat(index === count - 1 ? width + remainder : width)}\n`,
    );
    const patch = header(count) + lines.join("");
    expect(Buffer.byteLength(patch, "utf8")).toBe(patchBytes);
    return patch;
  }

  function expectedContent(patch: string): string {
    return patch
      .split("\n")
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .map((line) => `${line.slice(1)}\n`)
      .join("");
  }

  async function propose(
    patchBytes: number,
    width?: number,
  ): Promise<{
    readonly proposed: EditorAgentAction;
    readonly patch: string;
    readonly bridge: ReturnType<typeof connectBridge>;
  }> {
    const file = "data/big.csv";
    writeWorkspaceFile(workspaceRoot, file, "A0\n");
    const patch = rewritePatch(file, patchBytes, width);
    const proposed = changesetActionFor(workspaceRoot, patch, [file]);
    const bridge = await registerChangesetSnapshot(workspaceRoot, file, [file]);
    return { proposed, patch, bridge };
  }

  it.each([66 * 1_024, MIB, 8 * MIB])(
    "queues, reviews and applies a %i-byte single-file changeset",
    async (patchBytes) => {
      const { proposed, patch, bridge } = await propose(patchBytes);

      const queued = await handleEditorAgentActions(context(proposed));

      expect(queued.status).toBe(202);
      expect(actionResultStatus(queued.body)).toBe("queued");
      expect(readWorkspaceFile(workspaceRoot, "data/big.csv")).toBe("A0\n");
      const emitted = lastEmittedAction(bridge.frames());
      expect(emitted.changeset?.prepared?.files).toHaveLength(1);
      // The review shows the whole changeset: the UI parser's default 512 KB cut would hide most of it.
      expect(Buffer.byteLength(emitted.changeset?.patch ?? "", "utf8")).toBe(patchBytes);

      expect((await postActionResult(proposed, "succeeded")).status).toBe(200);

      expect(readWorkspaceFile(workspaceRoot, "data/big.csv")).toBe(expectedContent(patch));
    },
  );

  it("admits a 66 KB data file of short lines, over the old 2,000 changed-line limit", async () => {
    // 4,000 lines of 14 patch bytes each: 56 KB, and twice the old changed-line limit.
    const { proposed, patch } = await propose(4_000 * 16, 14);

    expect((await handleEditorAgentActions(context(proposed))).status).toBe(202);
    expect((await postActionResult(proposed, "succeeded")).status).toBe(200);
    expect(readWorkspaceFile(workspaceRoot, "data/big.csv")).toBe(expectedContent(patch));
  });

  it("refuses a patch one byte over 8 MiB before it is queued or written", async () => {
    const file = "data/big.csv";
    writeWorkspaceFile(workspaceRoot, file, "A0\n");
    const patch = rewritePatch(file, 8 * MIB + 1);
    const proposed = changesetActionFor(workspaceRoot, patch, [file]);
    const bridge = await registerChangesetSnapshot(workspaceRoot, file, [file]);

    const rejected = await handleEditorAgentActions(context(proposed));

    expect(rejected.status).toBeGreaterThanOrEqual(400);
    expect(rejected.status).toBeLessThan(500);
    expect(bridge.frames()).not.toContain("event: editor-agent:action");
    expect(readWorkspaceFile(workspaceRoot, file)).toBe("A0\n");
  });

  it("reads an action body up to its bound and answers 413 beyond it", async () => {
    // The body bound carries a patch and its prepared preview at the cap with room to spare.
    expect(EDITOR_AGENT_ACTION_MAX_BODY_BYTES).toBeGreaterThanOrEqual(3 * 8 * MIB);
    const oversized = context({}, "/api/editor/agent/actions");
    (oversized as { req: unknown }).req = Object.assign(
      Readable.from([Buffer.alloc(EDITOR_AGENT_ACTION_MAX_BODY_BYTES + 1, 0x20)]),
      { method: "POST" },
    );

    const rejected = await handleEditorAgentActions(oversized);

    expect(rejected.status).toBe(413);
  });
});

describe("Coding Workbench bridge registration evidence (#4117)", () => {
  function bridgeRequest(
    root: string,
    correlationId: string,
    rootBinding?: Record<string, unknown>,
  ): RouteContext {
    return {
      ...context(
        {
          schemaVersion: "1",
          kind: "snapshot",
          snapshot: {
            schemaVersion: "1",
            sessionId: "coding-workbench-edit-run-4117",
            windowId: "coding-workbench",
            workspaceRoot: root,
            ...(rootBinding === undefined ? {} : { rootBinding }),
            activePaneId: null,
            panes: [],
            dirtyFiles: [],
            activeFile: null,
            cursor: null,
            selection: null,
            diagnosticsSummary: null,
            textMode: "none",
            updatedAt: 1,
          },
        },
        "/api/editor/agent/snapshot",
      ),
      correlationId,
    };
  }

  function bridgeStoreFixture(): {
    readonly root: string;
    readonly store: ReturnType<typeof createInMemoryUiStore>;
    readonly deps: UiHandlerDeps;
    readonly sink: ReturnType<typeof createBufferedServerLogSink>;
    readonly cleanup: () => void;
  } {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-bridge-4117-")));
    const store = createInMemoryUiStore();
    store.createProject(root, "fixture");
    const deps = { store, redactor: buildRedactor({}), env: {} } as unknown as UiHandlerDeps;
    return {
      root,
      store,
      deps,
      sink,
      cleanup: (): void => {
        store.close();
        rmSync(root, { recursive: true, force: true });
        resetServerLogger();
      },
    };
  }

  function registrationLines(sink: ReturnType<typeof createBufferedServerLogSink>): string[] {
    return sink.events
      .filter((event) => event.op === "editor.agent.bridge-registration")
      .map(formatActivityLogProofLine);
  }

  function replaceFolder(root: string): void {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root);
  }

  function manifestRevision(
    store: ReturnType<typeof createInMemoryUiStore>,
    root: string,
  ): number | undefined {
    return store.findWorkspaceManifestRecordByProject(root)?.revision;
  }

  function currentRootBinding(
    store: ReturnType<typeof createInMemoryUiStore>,
    root: string,
  ): Record<string, unknown> {
    const record = store.findWorkspaceManifestRecordByProject(root);
    if (record === undefined) throw new Error("expected a workspace manifest");
    const manifest = JSON.parse(record.recordJson) as {
      workspaceId: string;
      manifestRef: string;
      revision: number;
      manifestDigest: string;
      roots: { rootRef: string; identityDigest: string }[];
    };
    const descriptor = manifest.roots[0];
    return {
      workspaceId: manifest.workspaceId,
      manifestRef: manifest.manifestRef,
      manifestRevision: manifest.revision,
      manifestDigest: manifest.manifestDigest,
      rootRef: descriptor?.rootRef,
      rootIdentityDigest: descriptor?.identityDigest,
    };
  }

  it("adopts a project folder replaced at the same path on its next registration", async () => {
    const fixture = bridgeStoreFixture();
    const { root, store, deps, sink } = fixture;
    try {
      const admitted = await handleEditorAgentSnapshot(bridgeRequest(root, "bridge-000001"), deps);
      expect(admitted.status).toBe(200);
      const before = manifestRevision(store, root);
      // The lab recreates its repository at the same path: a new folder object.
      replaceFolder(root);

      const adopted = await handleEditorAgentSnapshot(bridgeRequest(root, "bridge-000002"), deps);

      expect(adopted.status).toBe(200);
      expect(manifestRevision(store, root)).toBe((before ?? 0) + 1);
      const lines = registrationLines(sink);
      expect(lines).toHaveLength(3);
      expectActivityLogProof("editor.agent.bridge-registration.lifecycle", lines[1] ?? "");
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({
        level: "info",
        outcome: "registered",
        correlationId: "bridge-000001",
      });
      expect(JSON.parse(lines[1] ?? "")).toMatchObject({
        level: "info",
        outcome: "identity-refreshed",
        previousManifestRevision: before,
        manifestRevision: (before ?? 0) + 1,
        correlationId: "bridge-000002",
      });
      expect(JSON.parse(lines[2] ?? "")).toMatchObject({
        outcome: "rotated",
        correlationId: "bridge-000002",
      });
      expect(lines.join("")).not.toContain(root);
    } finally {
      fixture.cleanup();
    }
  });

  it("keeps a binding minted against the replaced folder invalid after the refresh", async () => {
    const fixture = bridgeStoreFixture();
    const { root, store, deps, sink } = fixture;
    try {
      const stale = currentRootBinding(store, root);
      replaceFolder(root);

      const refused = await handleEditorAgentSnapshot(
        bridgeRequest(root, "bridge-000005", stale),
        deps,
      );

      expect(refused).toMatchObject({
        status: 403,
        body: { error: { code: "EDITOR_AGENT_ROOT_BINDING_INVALID" } },
      });
      expect(JSON.parse(registrationLines(sink).at(-1) ?? "")).toMatchObject({
        outcome: "refused",
        reason: "root-binding-invalid",
      });
      const fresh = await handleEditorAgentSnapshot(
        bridgeRequest(root, "bridge-000006", currentRootBinding(store, root)),
        deps,
      );
      expect(fresh.status).toBe(200);
    } finally {
      fixture.cleanup();
    }
  });

  it("does not create a manifest revision for an unchanged folder", async () => {
    const fixture = bridgeStoreFixture();
    const { root, store, deps, sink } = fixture;
    try {
      const before = manifestRevision(store, root);
      await handleEditorAgentSnapshot(bridgeRequest(root, "bridge-000007"), deps);
      const again = await handleEditorAgentSnapshot(bridgeRequest(root, "bridge-000008"), deps);

      expect(again.status).toBe(200);
      expect(manifestRevision(store, root)).toBe(before);
      expect(registrationLines(sink).join("")).not.toContain("identity-refreshed");
    } finally {
      fixture.cleanup();
    }
  });

  it("refuses without refreshing when the replaced folder is gone or became an alias", async () => {
    const fixture = bridgeStoreFixture();
    const { root, store, deps, sink } = fixture;
    const elsewhere = realpathSync(mkdtempSync(join(tmpdir(), "keiko-bridge-4117-else-")));
    try {
      const before = manifestRevision(store, root);
      rmSync(root, { recursive: true, force: true });

      const missing = await handleEditorAgentSnapshot(bridgeRequest(root, "bridge-000009"), deps);

      symlinkSync(elsewhere, root);
      const aliased = await handleEditorAgentSnapshot(bridgeRequest(root, "bridge-000010"), deps);

      for (const refused of [missing, aliased]) {
        expect(refused).toMatchObject({
          status: 403,
          body: { error: { code: "EDITOR_AGENT_ROOT_BINDING_INVALID" } },
        });
      }
      expect(manifestRevision(store, root)).toBe(before);
      const lines = registrationLines(sink);
      expect(lines.join("")).not.toContain("identity-refreshed");
      expect(JSON.parse(lines[0] ?? "")).toMatchObject({
        level: "warn",
        errorKind: "authority-denied",
        outcome: "refused",
        reason: "root-binding-invalid",
        correlationId: "bridge-000009",
      });
      expect(lines.join("")).not.toContain(root);
    } finally {
      rmSync(elsewhere, { recursive: true, force: true });
      fixture.cleanup();
    }
  });

  it("names a lease another tab holds as capability-held", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const first = await handleEditorAgentSnapshot(bridgeRequest("/repo", "bridge-000003"));
      const capability = (first.body as { bridgeDecisionCapability?: string })
        .bridgeDecisionCapability;
      if (capability === undefined) throw new Error("expected a bridge capability");
      const stream = connectBridge("coding-workbench-edit-run-4117", capability);
      expect(stream.outcome).toBe(STREAMING);

      // A second tab registers the same run without the first tab's capability.
      const second = await handleEditorAgentSnapshot(bridgeRequest("/repo", "bridge-000004"));
      stream.close();

      expect(second).toMatchObject({
        status: 403,
        body: { error: { code: "BRIDGE_CAPABILITY_INVALID" } },
      });
      const last = sink.events
        .filter((event) => event.op === "editor.agent.bridge-registration")
        .map(formatActivityLogProofLine)
        .at(-1);
      expect(JSON.parse(last ?? "")).toMatchObject({
        level: "warn",
        errorKind: "conflict",
        outcome: "refused",
        reason: "capability-held",
        correlationId: "bridge-000004",
      });
    } finally {
      resetServerLogger();
    }
  });
});

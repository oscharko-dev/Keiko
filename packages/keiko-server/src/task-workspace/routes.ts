// BFF routes for managed task-workspace provisioning + lifecycle control (Issue #445, Epic #443).
//
//   POST /api/task-workspaces                     provision (create/resume) → { instance, binding }
//   GET  /api/task-workspaces/:workspaceId        read one persisted instance
//
// These are the controlled server-side mutating actions the Issue requires (no broad shell, no generic
// Git runner). CSRF is enforced by the server's global state-changing-request gate for POST, exactly
// like the command-runner routes; the GET is read-only. Domain failures map to the structured
// TaskWorkspaceError taxonomy; the response body is redacted before it reaches the browser.

import type { IncomingMessage } from "node:http";
import {
  isWorkspaceCleanupMode,
  isWorkspaceRecoveryStrategy,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import type {
  WorkspaceCleanupMode,
  WorkspaceRecoveryStrategy,
} from "@oscharko-dev/keiko-contracts";
import { errorBody, type RouteContext, type RouteResult } from "../routes.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { FilesError, resolveRoot } from "../files.js";
import {
  logWorkspaceLifecycle,
  runWithWorkspaceLifecycleFailureLogging,
  type WorkspaceLifecycleFailureInput,
} from "./activity-log.js";
import { isRegisteredLocalRoot } from "./canonical-root.js";
import { TaskWorkspaceError } from "./errors.js";
import {
  FOLDER_SELECTION_ATTEMPT_UNAVAILABLE,
  type FolderWorkspaceSelectionAttempt,
  type FolderWorkspaceSelectionIntent,
  type FolderWorkspaceSelectionSettlement,
} from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import {
  claimFolderSelectionAttempt,
  issueFolderSelectionAttempt,
  reconcileFolderSelectionAttempt,
  type FolderSelectionScope,
} from "./folder-selection-attempts.js";
import { assertSafeFieldValue } from "./field-safety.js";
import { IssueProvisioningError, issueProvisioningBase } from "./issueProvisioning.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { reserveLocalWorkspaceSelection } from "../workspace-write-guard.js";
import type {
  ActiveWorkspaceView,
  BoundWorkspaceView,
  SetActiveWorkspaceRequest,
  WorkspaceCleanupService,
  WorkspaceHealthService,
  WorkspaceLifecycleActionRequest,
  WorkspaceLifecycleService,
  WorkspaceProvisioningService,
  WorkspaceProvisionRequest,
  WorkspaceReconciliationService,
  WorkspaceRepairService,
} from "./types.js";

const MAX_BODY_BYTES = 16_000;
const MAX_FIELD_LENGTH = 512;

class WorkspaceBodyTooLargeError extends Error {
  public constructor() {
    super("task workspace request body too large");
    this.name = "WorkspaceBodyTooLargeError";
  }
}

function unavailable(): RouteResult {
  return {
    status: 503,
    body: errorBody(
      "WORKSPACE_PROVISIONING_UNAVAILABLE",
      "Task-workspace provisioning is not configured for this BFF.",
    ),
  };
}

type RouteOrService = RouteResult | WorkspaceProvisioningService;
type RouteOrLifecycle = RouteResult | WorkspaceLifecycleService;
type RouteOrReconciliation = RouteResult | WorkspaceReconciliationService;
type RouteOrRepair = RouteResult | WorkspaceRepairService;
type RouteOrHealth = RouteResult | WorkspaceHealthService;
type RouteOrCleanup = RouteResult | WorkspaceCleanupService;

function requireService(deps: UiHandlerDeps): RouteOrService {
  return deps.workspaceProvisioning ?? unavailable();
}

function requireLifecycle(deps: UiHandlerDeps): RouteOrLifecycle {
  return deps.workspaceLifecycle ?? unavailable();
}

function selectableWorkspace(lifecycle: WorkspaceLifecycleService, workspaceId: string): boolean {
  return (
    lifecycle.selectable?.(workspaceId) ??
    lifecycle.listAll().some((instance) => instance.workspaceId === workspaceId)
  );
}

function requireReconciliation(deps: UiHandlerDeps): RouteOrReconciliation {
  return deps.workspaceReconciliation ?? unavailable();
}

function requireRepair(deps: UiHandlerDeps): RouteOrRepair {
  return deps.workspaceRepair ?? unavailable();
}

function requireHealth(deps: UiHandlerDeps): RouteOrHealth {
  return deps.workspaceHealth ?? unavailable();
}

function requireCleanup(deps: UiHandlerDeps): RouteOrCleanup {
  return deps.workspaceCleanup ?? unavailable();
}

function isRouteResult(
  value:
    | RouteOrService
    | RouteOrLifecycle
    | RouteOrReconciliation
    | RouteOrRepair
    | RouteOrHealth
    | RouteOrCleanup,
): value is RouteResult {
  return typeof (value as { status?: unknown }).status === "number";
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let capped = false;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        if (!capped) {
          capped = true;
          chunks.length = 0;
          reject(new WorkspaceBodyTooLargeError());
          req.resume();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!capped) resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

async function readJsonObject(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (raw.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TaskWorkspaceError("INVALID_REQUEST", "request body is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new TaskWorkspaceError("INVALID_REQUEST", "request body must be a JSON object");
  }
  return parsed as Record<string, unknown>;
}

function boundedString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_FIELD_LENGTH
    ? value
    : undefined;
}

// Extract a REQUIRED free-form identity field (requestedBy / taskId): length-bounded AND free of
// control / zero-width / bidirectional-override code points (#449 PR #1587 follow-up). These values
// flow into the advisory lock owner, the active-pointer setBy, and operator-visible evidence, so the
// route boundary rejects rather than strips them (see field-safety.ts). Missing/empty/oversized fields
// keep the existing "missing or invalid field" message; a present-but-unsafe value throws a distinct
// "forbidden characters" reason.
function requireSafeField(value: unknown, field: string): string {
  const bounded = boundedString(value);
  if (bounded === undefined) {
    throw new TaskWorkspaceError("INVALID_REQUEST", `missing or invalid field: ${field}`);
  }
  assertSafeFieldValue(bounded, field);
  return bounded;
}

// As requireSafeField, but for an OPTIONAL field: absent → undefined, present → must be safe.
function optionalSafeField(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  const bounded = boundedString(value);
  if (bounded === undefined) {
    throw new TaskWorkspaceError("INVALID_REQUEST", `missing or invalid field: ${field}`);
  }
  assertSafeFieldValue(bounded, field);
  return bounded;
}

function mapError(error: unknown): RouteResult | undefined {
  if (error instanceof WorkspaceBodyTooLargeError) {
    return {
      status: 413,
      body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the size limit."),
    };
  }
  if (error instanceof TaskWorkspaceError) {
    const detail =
      error.reasons.length > 0 ? `${error.message}: ${error.reasons.join("; ")}` : error.message;
    // Surface the caller-facing failure class (#449, ADR-0093 D3) alongside the code so a BFF/UI caller
    // can branch on a stable signal (retryable / repairable / blocked / policy-denied / terminal) instead
    // of the raw code list. The base body stays the redacted { error: { code, message } } envelope.
    const base = errorBody(error.code, detail);
    return {
      status: error.status,
      body: {
        ...base,
        error: { ...base.error, failureClass: error.failureClass },
        ...(error instanceof IssueProvisioningError
          ? { issueBindingFailure: error.issueBindingFailure }
          : {}),
      },
    };
  }
  if (error instanceof FilesError) {
    return { status: error.status, body: errorBody(error.code, error.message) };
  }
  return undefined;
}

// Error responses are redacted with the SAME defense-in-depth scrubbing as success bodies, so a
// future failure detail that ever carries a path/secret-shaped value cannot leak to the browser.
async function runHandler(
  deps: UiHandlerDeps,
  work: () => Promise<RouteResult>,
): Promise<RouteResult> {
  try {
    return await work();
  } catch (error) {
    const mapped = mapError(error);
    if (mapped === undefined) throw error;
    return { status: mapped.status, body: redacted(deps, mapped.body) };
  }
}

function runLoggedMutationHandler(
  deps: UiHandlerDeps,
  failureInput: WorkspaceLifecycleFailureInput,
  work: () => Promise<RouteResult>,
): Promise<RouteResult> {
  return runHandler(deps, () => runWithWorkspaceLifecycleFailureLogging({}, failureInput, work));
}

function redacted<T>(deps: UiHandlerDeps, value: T): T {
  return deps.redactor(value) as T;
}

function parseProvisionBody(body: Record<string, unknown>): {
  readonly root: string;
  readonly taskId: string;
  readonly baseBranch: string;
  readonly requestedBy: string;
  readonly resumeOnly: boolean;
} {
  const root = boundedString(body.root);
  const taskId = boundedString(body.taskId);
  const baseBranch = boundedString(body.baseBranch);
  const requestedBy = boundedString(body.requestedBy);
  if (
    root === undefined ||
    taskId === undefined ||
    baseBranch === undefined ||
    requestedBy === undefined
  ) {
    const missing = Object.entries({ root, taskId, baseBranch, requestedBy })
      .filter(([, value]) => value === undefined)
      .map(([field]) => field);
    throw new TaskWorkspaceError(
      "INVALID_REQUEST",
      `missing or invalid fields: ${missing.join(", ")}`,
    );
  }
  // The free-form identity fields additionally reject control / zero-width / bidi code points.
  assertSafeFieldValue(taskId, "taskId");
  assertSafeFieldValue(requestedBy, "requestedBy");
  if (body.resumeOnly !== undefined && body.resumeOnly !== true) {
    throw new TaskWorkspaceError("INVALID_REQUEST", "resumeOnly must be true when supplied");
  }
  return { root, taskId, baseBranch, requestedBy, resumeOnly: body.resumeOnly === true };
}

async function resolveProvisionBody(
  deps: UiHandlerDeps,
  body: Record<string, unknown>,
  correlationId: string | undefined,
): Promise<ReturnType<typeof parseProvisionBody>> {
  if (body.source === undefined) return parseProvisionBody(body);
  if (
    body.baseBranch !== undefined ||
    Object.keys(body).some((key) => !["root", "taskId", "requestedBy", "source"].includes(key))
  ) {
    throw new TaskWorkspaceError(
      "INVALID_REQUEST",
      "Issue provisioning cannot select a base branch.",
    );
  }
  const root = requireSafeField(body.root, "root");
  const resolved = await resolveRoot(deps.store, root, deps.redactor, correlationId);
  const baseBranch = await issueProvisioningBase(
    deps,
    resolved.realRoot,
    body.source,
    correlationId,
  );
  return parseProvisionBody({ ...body, root, baseBranch });
}

async function provisionRequestFor(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  parsed: ReturnType<typeof parseProvisionBody>,
): Promise<WorkspaceProvisionRequest> {
  const resolvedRoot = await resolveRoot(deps.store, parsed.root, deps.redactor, ctx.correlationId);
  return {
    repositoryRequestPath: resolvedRoot.realRoot,
    taskId: parsed.taskId,
    baseBranch: parsed.baseBranch,
    requestedBy: parsed.requestedBy,
    resumeOnly: parsed.resumeOnly,
    correlationId: ctx.correlationId,
  };
}

// POST /api/task-workspaces — provision (create or resume) a managed task workspace.
export async function handleProvisionTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireService(deps);
  if (isRouteResult(guard)) return guard;
  return runLoggedMutationHandler(
    deps,
    {
      operation: "provision",
      workspaceIdentitySeed: "route-provision-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      if (
        body.source !== undefined &&
        resolveAppSessionReadAuthority(deps, ctx.req) === undefined
      ) {
        return {
          status: 403,
          body: errorBody(
            "AUTHORITY_DENIED",
            "Pair the app before issue provisioning.",
            ctx.correlationId,
          ),
        };
      }
      const parsed = await resolveProvisionBody(deps, body, ctx.correlationId);
      const request = await provisionRequestFor(ctx, deps, parsed);
      const result = await guard.provision(request);
      return {
        status: result.created ? 201 : 200,
        body: redacted(deps, {
          instance: result.instance,
          binding: result.binding,
          created: result.created,
        }),
      };
    },
  );
}

// GET /api/task-workspaces/:workspaceId — read one persisted WorkspaceInstance.
export function handleGetTaskWorkspace(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const guard = requireService(deps);
  if (isRouteResult(guard)) return guard;
  const workspaceId = ctx.params.workspaceId ?? "";
  const instance = guard.getInstance(workspaceId);
  if (instance === undefined) {
    return { status: 404, body: errorBody("WORKSPACE_NOT_FOUND", "Task workspace not found.") };
  }
  return { status: 200, body: redacted(deps, { instance }) };
}

// ─── #446 active-binding + lifecycle routes ──────────────────────────────────────────────────────
// The shared active-workspace binding the Studio/editor/runtime/Git-Delivery surfaces consume. These
// are registered BEFORE `GET /api/task-workspaces/:workspaceId` so the literal `active` and the
// collection (`?root`) paths win over the `:workspaceId` param route.

function parseLifecycleActionBody(
  workspaceId: string,
  body: Record<string, unknown>,
  correlationId: string | undefined,
): WorkspaceLifecycleActionRequest {
  const requestedBy = requireSafeField(body.requestedBy, "requestedBy");
  return { workspaceId, requestedBy, correlationId };
}

// GET /api/task-workspaces[?root=<repoRoot>] — list the persisted instances: every repository's
// when no root is given (the switcher's inventory — the active pointer is global, so a switch may
// target any repository), or one repository's for a resolved root.
export async function handleListTaskWorkspaces(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireLifecycle(deps);
  if (isRouteResult(guard)) return guard;
  return runHandler(deps, async () => {
    const rootInput = ctx.url.searchParams.get("root");
    if (rootInput === null || rootInput.trim().length === 0) {
      return { status: 200, body: redacted(deps, { instances: guard.listAll() }) };
    }
    const resolvedRoot = await resolveRoot(deps.store, rootInput, deps.redactor, ctx.correlationId);
    const instances = guard.list(resolvedRoot.realRoot);
    return { status: 200, body: redacted(deps, { instances }) };
  });
}

// GET /api/task-workspaces/active — the current active binding, or null in unbound mode.
export function handleGetActiveTaskWorkspace(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const guard = requireLifecycle(deps);
  if (isRouteResult(guard)) return guard;
  // The read threads the request's correlation into the lifecycle service and maps its classified
  // failures (a proof that could not run is a retryable 503, never the top-level 500) like every
  // mutation route does through runHandler (#3376 review).
  try {
    return {
      status: 200,
      body: redacted(deps, { active: guard.getActive(ctx.correlationId) ?? null }),
    };
  } catch (error) {
    const mapped = mapError(error);
    if (mapped === undefined) throw error;
    return { status: mapped.status, body: redacted(deps, mapped.body) };
  }
}

// POST /api/task-workspaces/active — atomic switch: activate/resume the target and set it active.
export async function handleSetActiveTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireLifecycle(deps);
  if (isRouteResult(guard)) return guard;
  return runLoggedMutationHandler(
    deps,
    {
      operation: "activate",
      workspaceIdentitySeed: "route-activation-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      const workspaceId = boundedString(body.workspaceId);
      const requestedBy = boundedString(body.requestedBy);
      if (workspaceId === undefined || requestedBy === undefined) {
        throw new TaskWorkspaceError(
          "INVALID_REQUEST",
          "missing or invalid fields: workspaceId, requestedBy",
        );
      }
      // requestedBy is persisted as the active-pointer setBy — reject control/zero-width/bidi chars.
      assertSafeFieldValue(requestedBy, "requestedBy");
      if (!selectableWorkspace(guard, workspaceId)) {
        throw new TaskWorkspaceError("WORKSPACE_NOT_FOUND", "workspace not found");
      }
      const unchanged = alreadyActiveWorkspace(deps, guard, ctx, workspaceId, body.acquireLock);
      if (unchanged !== undefined) return unchanged;
      const result = await setAdmittedActiveWorkspace(deps, guard, {
        workspaceId,
        requestedBy,
        acquireLock: body.acquireLock === true,
        preserveCheckout: body.preserveCheckout === true,
        placeChosen: placeChosen(body),
        correlationId: ctx.correlationId,
      });
      return {
        status: 200,
        body: redacted(deps, { instance: result.instance, binding: result.binding }),
      };
    },
  );
}

async function setAdmittedActiveWorkspace(
  deps: UiHandlerDeps,
  lifecycle: WorkspaceLifecycleService,
  request: SetActiveWorkspaceRequest,
): Promise<ActiveWorkspaceView> {
  const { workspaceId, correlationId } = request;
  assertRepositoryRegistered(deps, workspaceId, correlationId);
  const target = deps.workspaceProvisioning?.getInstance(workspaceId);
  if (target?.executionLocation === "local")
    lifecycle.assertOwnFolder?.(target.repositoryRoot, request.placeChosen === true);
  const checkoutRelease = await reserveStoredLocalSelection(deps, request);
  return withAdmittedSelection(
    deps,
    correlationId,
    () => lifecycle.setActive({ ...request, checkoutRelease }),
    checkoutRelease,
  );
}

async function reserveStoredLocalSelection(
  deps: UiHandlerDeps,
  { workspaceId, acquireLock, correlationId, preserveCheckout }: SetActiveWorkspaceRequest,
): Promise<(() => void) | undefined> {
  const instance = deps.workspaceProvisioning?.getInstance(workspaceId);
  if (instance?.executionLocation !== "local") return undefined;
  if (acquireLock)
    throw new TaskWorkspaceError(
      "LOCK_CONTENTION",
      "Local checkouts do not acquire managed locks.",
    );
  if (instance.workspaceKind === "folder") return undefined;
  return reserveLocalWorkspaceSelection(
    deps,
    { root: instance.repositoryRoot, branch: instance.taskBranch, preserveCheckout },
    correlationId,
    workspaceId,
  );
}

/**
 * A workspace left behind by a repository that was removed from Keiko is not selected again: only
 * adding the repository brings it back, exactly as for a Local checkout or a folder. Selected, a run
 * started in it would register the repository again unasked (#4667).
 */
function assertRepositoryRegistered(
  deps: UiHandlerDeps,
  workspaceId: string,
  correlationId: string | undefined,
): void {
  const instance = deps.workspaceProvisioning?.getInstance(workspaceId);
  if (instance !== undefined) assertRegisteredRoot(deps, instance.repositoryRoot, correlationId);
}

function assertRegisteredRoot(
  deps: UiHandlerDeps,
  root: string,
  correlationId: string | undefined,
): void {
  if (!isRegisteredLocalRoot(deps.store, root, correlationId)) {
    throw new TaskWorkspaceError("MISSING_REPOSITORY", "Select a registered repository.");
  }
}

/**
 * A selection ends a settled run's held undo window first (r4368730403); a run that is still live
 * keeps the workspace bound and the selection is refused. An admitted selection reserves the
 * Workbench until the returned release runs (see the orchestrator's `admitWorkspaceSelection`):
 * the caller holds it across every await up to its last write and releases it in `finally`.
 */
async function admitWorkspaceSelection(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  checkoutRelease?: () => void,
  readmit?: () => void,
): Promise<() => void> {
  const orchestrator = deps.codingRuntimeOrchestrator;
  if (orchestrator === undefined) return checkoutRelease ?? noReservation;
  try {
    const release = await orchestrator.admitWorkspaceSelection(correlationId, readmit);
    if (release === undefined)
      throw new TaskWorkspaceError("RUN_ACTIVE", "A coding run is still active.");
    return (): void => {
      try {
        release();
      } finally {
        checkoutRelease?.();
      }
    };
  } catch (error) {
    checkoutRelease?.();
    throw error;
  }
}

function noReservation(): void {
  // No coding runtime: nothing can start, so nothing is reserved.
}

/** Runs one admitted selection's remaining steps while its reservation holds. */
async function withAdmittedSelection<T>(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  step: () => T | Promise<T>,
  checkoutRelease?: () => void,
): Promise<T> {
  const release = await admitWorkspaceSelection(deps, correlationId, checkoutRelease);
  try {
    return await step();
  } finally {
    release();
  }
}

/** Only the literal `true` claims the person's choice of their own folder (`OwnFolderChoice`). */
function placeChosen(body: Record<string, unknown>): boolean {
  return body.placeChosen === true;
}

interface InPlaceSelection {
  readonly body: Record<string, unknown>;
  readonly realRoot: string;
  readonly requestedBy: string;
  /** The selection names the workspace that is already active: nothing is admitted or changed. */
  readonly current?: ActiveWorkspaceView;
  /** Ends the selection's reservation; the handler runs it in `finally` after its last write. */
  readonly release: () => void;
  readonly checkoutRelease?: (() => void) | undefined;
}

/**
 * The active view when the selection names the workspace that already is the active one: same
 * root and kind and, for a Local checkout, the branch the live checkout stands on (the active read
 * re-proves the checkout identity and branch). Selecting it again changes nothing, so it must not
 * end the settled run's undo window or purge its activity (U-3).
 */
function alreadyActiveSelection(
  active: ActiveWorkspaceView | undefined,
  realRoot: string,
  branch: string | undefined,
): ActiveWorkspaceView | undefined {
  if (active?.instance.repositoryRoot !== realRoot) return undefined;
  // A managed worktree of the same root and branch is another workspace: only an in-place
  // (Local or folder) workspace in state `active` counts, and `getActive` has re-proved its
  // registration, canonical root, branch and Git directory identity just before.
  if (active.instance.executionLocation !== "local" || active.instance.lifecycleState !== "active")
    return undefined;
  const folder = active.instance.workspaceKind === "folder";
  if (folder !== (branch === undefined)) return undefined;
  return folder || active.instance.taskBranch === branch ? active : undefined;
}

/** The timeline shows the repeat as an `activate` line with the closed outcome `unchanged`. */
function recordUnchangedSelection(
  deps: UiHandlerDeps,
  active: ActiveWorkspaceView,
  correlationId: string | undefined,
): void {
  logWorkspaceLifecycle(
    { activityLog: deps.activityLog },
    {
      operation: "activate",
      outcome: "unchanged",
      workspaceId: active.instance.workspaceId,
      taskId: active.instance.taskId,
      correlationId,
      attempt: 1,
      durationMs: 0,
      worktreeCount: 0,
      workspaceKind: active.instance.workspaceKind === "folder" ? "folder" : undefined,
    },
  );
}

// The live active read proves the binding for both Local and managed selections. A managed
// activation can acquire or release a lock, so only a lock-free repeat leaves Undo intact.
function alreadyActiveWorkspace(
  deps: UiHandlerDeps,
  guard: WorkspaceLifecycleService,
  ctx: RouteContext,
  workspaceId: string,
  acquireLock: unknown,
): RouteResult | undefined {
  if (acquireLock === true) return undefined;
  const current = activeForRepeatCheck(guard, ctx.correlationId);
  if (
    current?.instance.workspaceId !== workspaceId ||
    current.instance.lifecycleState !== "active" ||
    current.instance.lock !== null
  )
    return undefined;
  if (current.instance.executionLocation !== "local")
    assertRegisteredRoot(deps, current.instance.repositoryRoot, ctx.correlationId);
  recordUnchangedSelection(deps, current, ctx.correlationId);
  return {
    status: 200,
    body: redacted(deps, { instance: current.instance, binding: current.binding }),
  };
}

// The repeat check only asks whether the requested workspace is already the active one. An active
// workspace whose own proof fails (its repository became unreadable) is not that workspace, so its
// failure must not block selecting a different repository: the failure is already logged by the
// lifecycle read, and a selection of the unreadable workspace itself still fails closed in its own
// identity validation.
function activeForRepeatCheck(
  guard: WorkspaceLifecycleService,
  correlationId: string | undefined,
): ActiveWorkspaceView | undefined {
  try {
    return guard.getActive(correlationId);
  } catch (error) {
    if (error instanceof TaskWorkspaceError) return undefined;
    throw error;
  }
}

interface InPlaceSelectionRequest {
  readonly body: Record<string, unknown>;
  readonly withBranch: boolean;
  readonly readmit?: (() => void) | undefined;
  readonly preserveCheckout?: true | undefined;
  readonly confirmTaskBranch?: boolean | undefined;
}

// Reads an in-place selection (Local checkout, folder) and admits it against the coding runtime.
// Body parsing and root resolution yield to other requests, so the run check repeats immediately
// before the caller's synchronous mutation: a run started meanwhile cannot lose its bound workspace.
async function readInPlaceSelection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  guard: WorkspaceLifecycleService,
  { body, withBranch, readmit, preserveCheckout, confirmTaskBranch }: InPlaceSelectionRequest,
): Promise<InPlaceSelection> {
  const root = requireSafeField(body.root, "root");
  const requestedBy = requireSafeField(body.requestedBy, "requestedBy");
  const resolved = await resolveRoot(deps.store, root, deps.redactor, ctx.correlationId);
  readmit?.();
  const branch = withBranch ? requireSafeField(body.branch, "branch") : undefined;
  const current =
    confirmTaskBranch === true
      ? undefined
      : alreadyActiveSelection(
          activeForRepeatCheck(guard, ctx.correlationId),
          resolved.realRoot,
          branch,
        );
  if (current !== undefined) {
    recordUnchangedSelection(deps, current, ctx.correlationId);
    return { body, realRoot: resolved.realRoot, requestedBy, current, release: noReservation };
  }
  guard.assertOwnFolder?.(resolved.realRoot, placeChosen(body));
  const checkoutRelease =
    branch === undefined
      ? undefined
      : await reserveLocalWorkspaceSelection(
          deps,
          { root: resolved.realRoot, branch, preserveCheckout },
          ctx.correlationId,
        );
  const release = await admitWorkspaceSelection(deps, ctx.correlationId, checkoutRelease, readmit);
  return { body, realRoot: resolved.realRoot, requestedBy, release, checkoutRelease };
}

// The Workbench's Local choice binds the registered checkout itself. Git's ordinary safety checks
// govern branch switching; a failed switch never changes the active workspace pointer.
export async function handleSelectLocalCheckout(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireLifecycle(deps);
  if (isRouteResult(guard)) return guard;
  const selectLocal = guard.selectLocal;
  if (selectLocal === undefined) return unavailable();
  return runLoggedMutationHandler(
    deps,
    {
      operation: "activate",
      workspaceIdentitySeed: "route-local-checkout-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      const confirmTaskBranch = localBranchConfirmation(ctx, deps, body);
      const preserveCheckout = body.preserveCheckout === true || confirmTaskBranch !== undefined;
      const selection = await readInPlaceSelection(ctx, deps, guard, {
        body,
        withBranch: true,
        preserveCheckout: preserveCheckout ? true : undefined,
        confirmTaskBranch: confirmTaskBranch !== undefined,
      });
      try {
        if (selection.current !== undefined)
          return { status: 200, body: redacted(deps, { active: selection.current }) };
        const active = selectLocalCheckout(ctx, selectLocal, selection, {
          preserveCheckout,
          confirmTaskBranch,
        });
        return { status: 200, body: redacted(deps, { active }) };
      } finally {
        selection.release();
      }
    },
  );
}

function localBranchConfirmation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  body: Readonly<Record<string, unknown>>,
): ((workspace: BoundWorkspaceView) => void) | undefined {
  if (body.continueTaskId === undefined && body.previousTaskBranch === undefined) return undefined;
  const history = deps.codingHistory;
  const requireSession = (): void => {
    if (resolveAppSessionReadAuthority(deps, ctx.req, { refreshInactivity: false }) === undefined)
      throw new TaskWorkspaceError(
        "BROWSER_SESSION_REQUIRED",
        "Connect a browser to use this route.",
      );
  };
  requireSession();
  if (history === undefined)
    throw new TaskWorkspaceError("WORKSPACE_NOT_FOUND", "Task unavailable.");
  const id = requireSafeField(body.continueTaskId, "continueTaskId");
  const previous = requireSafeField(body.previousTaskBranch, "previousTaskBranch");
  return (view): void => {
    requireSession();
    history.confirmCheckoutTaskBranch(
      id,
      previous,
      view,
      ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
    );
  };
}

/**
 * The synchronous Local selection itself, after the selection's last await. The server's write
 * guard (`workspace-write-guard.ts`) runs inside `selectLocal`, right before the switch.
 */
function selectLocalCheckout(
  ctx: RouteContext,
  selectLocal: NonNullable<WorkspaceLifecycleService["selectLocal"]>,
  selection: InPlaceSelection,
  binding: Pick<
    Parameters<NonNullable<WorkspaceLifecycleService["selectLocal"]>>[0],
    "preserveCheckout" | "confirmTaskBranch"
  >,
): ActiveWorkspaceView {
  const { body, realRoot, requestedBy } = selection;
  const branch = requireSafeField(body.branch, "branch");
  try {
    return selectLocal({
      root: realRoot,
      branch,
      requestedBy,
      placeChosen: placeChosen(body),
      checkoutRelease: selection.checkoutRelease,
      ...binding,
      ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
    });
  } catch (error) {
    if (error instanceof TaskWorkspaceError) throw error;
    throw new TaskWorkspaceError(
      "PROVISIONING_FAILED",
      "The local checkout could not be selected. Check its branch and Git status.",
      [],
      { cause: error },
    );
  }
}

function folderSelectionScope(ctx: RouteContext, deps: UiHandlerDeps): FolderSelectionScope {
  const installation = deps.codingAppSessionChannel;
  const slot = ctx.workbenchSlot;
  const session = resolveAppSessionReadAuthority(deps, ctx.req, { refreshInactivity: false });
  if (installation === undefined || slot === undefined || session === undefined)
    throw new TaskWorkspaceError(
      "BROWSER_SESSION_REQUIRED",
      "Connect a browser to use this route.",
    );
  return { installation, sessionId: session.sessionId, slot };
}

function folderAttemptUnavailable(): TaskWorkspaceError {
  return new TaskWorkspaceError(
    FOLDER_SELECTION_ATTEMPT_UNAVAILABLE,
    "This folder selection is no longer available.",
  );
}

function folderSelectionIntent(body: Record<string, unknown>): FolderWorkspaceSelectionIntent {
  return {
    root: requireSafeField(body.root, "root"),
    requestedBy: requireSafeField(body.requestedBy, "requestedBy"),
    ...(placeChosen(body) ? { placeChosen: true as const } : {}),
  };
}

export function handleIssueFolderSelectionAttempt(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(deps, async () => {
    folderSelectionScope(ctx, deps);
    const guard = requireLifecycle(deps);
    if (isRouteResult(guard)) return guard;
    if (guard.selectFolder === undefined) return unavailable();
    const intent = folderSelectionIntent(await readJsonObject(ctx.req));
    const attemptToken = issueFolderSelectionAttempt(folderSelectionScope(ctx, deps), intent);
    if (attemptToken === undefined) {
      return {
        status: 503,
        body: errorBody("FOLDER_SELECTION_ATTEMPTS_BUSY", "Folder selection is busy. Try again."),
      };
    }
    const body: FolderWorkspaceSelectionAttempt = { attemptToken };
    return { status: 201, body, headers: { "cache-control": "no-store" } };
  });
}

export function handleReconcileFolderSelectionAttempt(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runHandler(deps, async () => {
    folderSelectionScope(ctx, deps);
    const { attemptToken } = await readJsonObject(ctx.req);
    const result = reconcileFolderSelectionAttempt(folderSelectionScope(ctx, deps), attemptToken);
    if (result === "unavailable") throw folderAttemptUnavailable();
    const body: FolderWorkspaceSelectionSettlement = { settled: result === "settled" };
    return { status: body.settled ? 200 : 202, body };
  });
}

export const folderSelectionAttemptRoutes = [
  {
    method: "POST",
    pattern: "/api/task-workspaces/folder/attempt",
    handler: handleIssueFolderSelectionAttempt,
  },
  {
    method: "POST",
    pattern: "/api/task-workspaces/folder/reconcile",
    handler: handleReconcileFolderSelectionAttempt,
  },
] as const;

async function applyClaimedFolderSelection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  guard: WorkspaceLifecycleService,
  selectFolder: NonNullable<WorkspaceLifecycleService["selectFolder"]>,
): Promise<RouteResult> {
  folderSelectionScope(ctx, deps);
  const body = await readJsonObject(ctx.req);
  const scope = folderSelectionScope(ctx, deps);
  const claim = claimFolderSelectionAttempt(scope, body.attemptToken, folderSelectionIntent(body));
  if (claim === undefined) throw folderAttemptUnavailable();
  const readmit = (): void => {
    if (!claim.isCurrent() || ctx.res.destroyed) throw folderAttemptUnavailable();
    const current = folderSelectionScope(ctx, deps);
    if (current.installation !== scope.installation || current.sessionId !== scope.sessionId)
      throw folderAttemptUnavailable();
  };
  try {
    readmit();
    const selection = await readInPlaceSelection(ctx, deps, guard, {
      body,
      withBranch: false,
      readmit,
    });
    try {
      readmit();
      const active =
        selection.current ??
        selectFolder({
          root: selection.realRoot,
          requestedBy: selection.requestedBy,
          placeChosen: placeChosen(body),
          ...(ctx.correlationId === undefined ? {} : { correlationId: ctx.correlationId }),
        });
      return { status: 200, body: redacted(deps, { active }) };
    } finally {
      selection.release();
    }
  } finally {
    claim.finish();
  }
}

// The Workbench's folder choice binds a registered ordinary folder that is not a Git repository,
// in place (owner decision 2026-10-30): no branch, no worktree. Like Local, it ends a settled run's
// held undo window first and is refused while a run is live.
export async function handleSelectFolderWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireLifecycle(deps);
  if (isRouteResult(guard)) return guard;
  const selectFolder = guard.selectFolder;
  if (selectFolder === undefined) return unavailable();
  return runLoggedMutationHandler(
    deps,
    {
      operation: "activate",
      workspaceIdentitySeed: "route-folder-workspace-request",
      correlationId: ctx.correlationId,
    },
    () => applyClaimedFolderSelection(ctx, deps, guard, selectFolder),
  );
}

// DELETE /api/task-workspaces/active — clear the active pointer → unbound mode. A running run's
// authority is bound to the active workspace, so clearing it is admitted like any selection: a
// settled run's undo window ends first and a run that still executes refuses it (RUN_ACTIVE),
// instead of failing closed at its next tool call (#4666). Nothing active means nothing to admit.
export function handleClearActiveTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireLifecycle(deps);
  if (isRouteResult(guard)) return Promise.resolve(guard);
  return runLoggedMutationHandler(
    deps,
    {
      operation: "activate",
      workspaceIdentitySeed: "route-clear-active-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      // The stored pointer decides, not its proof: a pointer whose binding cannot be proven right now
      // (a renamed checkout, an unreadable repository) still points at a workspace, and clearing it
      // is the way out of that drift. Left in place, the old binding would come back with its
      // directory (#4667).
      if (guard.activeWorkspaceId() !== undefined) {
        // The write guard runs right before the clear, while the reservation refuses every start.
        await withAdmittedSelection(deps, ctx.correlationId, () => {
          guard.clearActive({ correlationId: ctx.correlationId });
        });
      }
      return { status: 200, body: redacted(deps, { active: null }) };
    },
  );
}

type LifecycleAction = (
  request: WorkspaceLifecycleActionRequest,
) => Promise<{ readonly instance: unknown; readonly binding: unknown }>;

async function runLifecycleAction(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  operation: "pause" | "resume" | "handoff",
  pick: (lifecycle: WorkspaceLifecycleService) => LifecycleAction,
): Promise<RouteResult> {
  const guard = requireLifecycle(deps);
  if (isRouteResult(guard)) return guard;
  const workspaceId = ctx.params.workspaceId ?? "";
  return runLoggedMutationHandler(
    deps,
    {
      operation,
      workspaceIdentitySeed: workspaceId || `route-${operation}-request`,
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      const request = parseLifecycleActionBody(workspaceId, body, ctx.correlationId);
      // A resume moves the active binding; a pause or a handoff of the active workspace takes it
      // away. Each is a selection, so a live run refuses it exactly as it refuses a switch (#4667),
      // and its reservation refuses this Workbench's starts until the transition has settled.
      const selects = operation === "resume" || guard.activeWorkspaceId() === request.workspaceId;
      const release = selects
        ? await admitWorkspaceSelection(deps, ctx.correlationId)
        : noReservation;
      try {
        // The server's write guard runs inside the lifecycle, right before the transition's write.
        const result = await pick(guard)(request);
        return {
          status: 200,
          body: redacted(deps, { instance: result.instance, binding: result.binding }),
        };
      } finally {
        release();
      }
    },
  );
}

// POST /api/task-workspaces/:workspaceId/pause — active → paused (clears the pointer if it was active).
export function handlePauseTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runLifecycleAction(ctx, deps, "pause", (lifecycle) => lifecycle.pause);
}

// POST /api/task-workspaces/:workspaceId/resume — paused → active (sets the pointer).
export function handleResumeTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runLifecycleAction(ctx, deps, "resume", (lifecycle) => lifecycle.resume);
}

// POST /api/task-workspaces/:workspaceId/handoff — active|paused → handoff-ready (requires clean worktree).
export function handleHandoffTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  return runLifecycleAction(ctx, deps, "handoff", (lifecycle) => lifecycle.prepareHandoff);
}

// ─── #447 reconciliation + repair routes ───────────────────────────────────────────────────────
// A `root` of undefined reconciles/reports across ALL repositories; a provided root scopes to one
// repository (resolved + realpath'd through the same containment as the other routes).

async function resolveOptionalRoot(
  deps: UiHandlerDeps,
  rootInput: string | null | undefined,
  correlationId: string | undefined,
): Promise<string | undefined> {
  if (rootInput === null || rootInput === undefined || rootInput.length === 0) return undefined;
  const resolved = await resolveRoot(deps.store, rootInput, deps.redactor, correlationId);
  return resolved.realRoot;
}

// GET /api/task-workspaces/reconciliation[?root=<repoRoot>] — read-only reconciliation report derived
// from the persisted (content-free) instance fields, no filesystem/git IO.
export async function handleGetTaskWorkspaceReconciliation(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireReconciliation(deps);
  if (isRouteResult(guard)) return guard;
  return runHandler(deps, async () => {
    const root = await resolveOptionalRoot(
      deps,
      ctx.url.searchParams.get("root"),
      ctx.correlationId,
    );
    const report = guard.report(root);
    return { status: 200, body: redacted(deps, { report }) };
  });
}

// POST /api/task-workspaces/reconciliation — run a live reconciliation pass (verifies disk + git,
// persists the classification) and return the fresh report. CSRF is enforced for this POST.
export async function handleReconcileTaskWorkspaces(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireReconciliation(deps);
  if (isRouteResult(guard)) return guard;
  return runLoggedMutationHandler(
    deps,
    {
      operation: "reconcile",
      workspaceIdentitySeed: "route-reconciliation-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      const root = await resolveOptionalRoot(
        deps,
        optionalSafeField(body.root, "root"),
        ctx.correlationId,
      );
      const report = await guard.reconcile(root, ctx.correlationId);
      return { status: 200, body: redacted(deps, { report }) };
    },
  );
}

function parseRepairStrategy(value: unknown): WorkspaceRecoveryStrategy {
  if (!isWorkspaceRecoveryStrategy(value)) {
    throw new TaskWorkspaceError("INVALID_REQUEST", "missing or invalid field: strategy");
  }
  return value;
}

// POST /api/task-workspaces/:workspaceId/repair — controlled, operator-approval-gated repair.
export async function handleRepairTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireRepair(deps);
  if (isRouteResult(guard)) return guard;
  const workspaceId = ctx.params.workspaceId ?? "";
  return runLoggedMutationHandler(
    deps,
    {
      operation: "repair",
      workspaceIdentitySeed: workspaceId || "route-repair-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      const requestedBy = requireSafeField(body.requestedBy, "requestedBy");
      const strategy = parseRepairStrategy(body.strategy);
      // Abandoning the active workspace clears the active binding: a live run refuses it (#4667).
      const clearsActive =
        strategy === "abandon-and-cleanup" &&
        deps.workspaceLifecycle?.activeWorkspaceId() === workspaceId;
      const repair = (): ReturnType<typeof guard.repair> =>
        guard.repair({
          workspaceId,
          requestedBy,
          strategy,
          operatorApproved: body.operatorApproved === true,
          correlationId: ctx.correlationId,
        });
      const result = clearsActive
        ? await withAdmittedSelection(deps, ctx.correlationId, repair)
        : await repair();
      return {
        status: 200,
        body: redacted(deps, {
          instance: result.instance,
          binding: result.binding,
          strategy: result.strategy,
          applied: result.applied,
          outcome: result.outcome,
          status: result.status,
          driftMarkers: result.driftMarkers,
          operatorActionRequired: result.operatorActionRequired,
        }),
      };
    },
  );
}

// ─── #448 health + governed cleanup routes ──────────────────────────────────────────────────────
// The literal `health` and `cleanup/orphans` paths are registered BEFORE `:workspaceId` so they win by
// literal-segment specificity. A `root` of undefined scopes health/orphan-cleanup across ALL managed
// repositories; a provided root scopes to one (resolved + realpath'd through the same containment).

// GET /api/task-workspaces/health[?root=<repoRoot>] — content-free operational health + drift + orphan
// report (read-only; live filesystem + git probing, no persistence).
export async function handleGetTaskWorkspaceHealth(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireHealth(deps);
  if (isRouteResult(guard)) return guard;
  return runHandler(deps, async () => {
    const root = await resolveOptionalRoot(
      deps,
      ctx.url.searchParams.get("root"),
      ctx.correlationId,
    );
    // The route's own correlation id, so the health probe's git spawns and any termination
    // evidence they emit land on this request's timeline (AGENTS.md §8).
    const report = await guard.report(root, ctx.correlationId);
    return { status: 200, body: redacted(deps, { report }) };
  });
}

function parseCleanupMode(value: unknown): WorkspaceCleanupMode {
  if (isWorkspaceCleanupMode(value)) return value;
  throw new TaskWorkspaceError(
    "INVALID_REQUEST",
    "missing or invalid field: mode (expected 'request' or 'complete')",
  );
}

// POST /api/task-workspaces/:workspaceId/cleanup — request (settled → cleanup-pending) or complete
// (governed, live-verified physical removal). Operator-approval gated; CSRF inherited.
export async function handleCleanupTaskWorkspace(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireCleanup(deps);
  if (isRouteResult(guard)) return guard;
  const workspaceId = ctx.params.workspaceId ?? "";
  return runLoggedMutationHandler(
    deps,
    {
      operation: "cleanup",
      workspaceIdentitySeed: workspaceId || "route-cleanup-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      const requestedBy = requireSafeField(body.requestedBy, "requestedBy");
      const result = await guard.cleanup({
        workspaceId,
        requestedBy,
        operatorApproved: body.operatorApproved === true,
        mode: parseCleanupMode(body.mode),
        correlationId: ctx.correlationId,
      });
      return {
        status: 200,
        body: redacted(deps, {
          outcome: result.outcome,
          workspaceId: result.workspaceId,
          ...(result.instance !== undefined ? { instance: result.instance } : {}),
          ...(result.refusalReason !== undefined ? { refusalReason: result.refusalReason } : {}),
        }),
      };
    },
  );
}

// POST /api/task-workspaces/cleanup/orphans — governed removal of orphaned managed worktrees (on-disk
// directories with no persisted record). Operator-approval gated; CSRF inherited.
export async function handleCleanupOrphanTaskWorkspaces(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const guard = requireCleanup(deps);
  if (isRouteResult(guard)) return guard;
  return runLoggedMutationHandler(
    deps,
    {
      operation: "cleanup",
      workspaceIdentitySeed: "route-orphan-cleanup-request",
      correlationId: ctx.correlationId,
    },
    async () => {
      const body = await readJsonObject(ctx.req);
      const requestedBy = requireSafeField(body.requestedBy, "requestedBy");
      const root = await resolveOptionalRoot(
        deps,
        optionalSafeField(body.root, "root"),
        ctx.correlationId,
      );
      const result = await guard.cleanupOrphans({
        ...(root !== undefined ? { repositoryRoot: root } : {}),
        requestedBy,
        operatorApproved: body.operatorApproved === true,
        correlationId: ctx.correlationId,
      });
      return {
        status: 200,
        body: redacted(deps, { removed: result.removed, refused: result.refused }),
      };
    },
  );
}

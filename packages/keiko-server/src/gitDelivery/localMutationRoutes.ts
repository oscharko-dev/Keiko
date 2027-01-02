// Governed local Git branch + staging execution routes (Issue #475, Epic #470).
//
// Four additive POST handlers that EXECUTE a governed local mutation through the #472 kernel:
//   * POST /api/git-delivery/local-branch/create
//   * POST /api/git-delivery/local-branch/switch
//   * POST /api/git-delivery/staging/stage
//   * POST /api/git-delivery/staging/unstage
//
// Every handler runs the SAME chain: bounded body + envelope hardening (allowed keys,
// credential-shape + unsafe-format-char scans) →
// typed field validation → project authorization → executeGovernedMutation (live snapshot → kernel
// preflight/policy/approval/execute → evidence) → redacted content-free response. CSRF + JSON content
// type are enforced centrally by server.ts.

import type { IncomingMessage } from "node:http";
import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import type { GitMutationCommand } from "@oscharko-dev/keiko-tools";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { RouteContext, HumanRouteTableEntry, RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import { processServerLogSink } from "../process-log-sink.js";
import { resolveAppSessionReadAuthority } from "../coding-app-session/appSessionReadAuthority.js";
import { requiresConfiguredManagedWorkspaceAuthority } from "../task-workspace/workspace-root-access.js";
import {
  parseGitDeliveryApprovalRequest,
  resolveGitDeliveryApprovalRequirement,
  type ParsedGitDeliveryApprovalRequest,
} from "./approvalStore.js";
import {
  executeGovernedMutation,
  readOrReportFailure,
  gitCommandMovesCheckoutHead,
  logGitDeliveryNoSpawnRefusal,
  gitDeliveryMutationResponse,
  resolveProjectWorkspace,
  type GitDeliveryExecutionSeams,
  type GitDeliveryMutationResponseBody,
} from "./execution.js";
import { createdBranchKeepsFiles, switchHold, switchKeepsFiles } from "./headKeepingSwitch.js";
import { claimWorkbenchCheckout, workbenchRunsInCheckout } from "../workbench-checkout.js";
import {
  gitDeliveryAuthorityDenial,
  logGitDeliveryAuthorityAdmission,
  type GitDeliveryAuthorityTarget,
  busyRefusal,
} from "./requestPreparation.js";
import {
  hasOnlyAllowedKeys,
  isContainedPathspec,
  isNonEmptyString,
  isPlainObject,
  readParsedGitDeliveryBody,
  scanForbiddenStrings,
  scanUnsafeFormatChars,
  type GitDeliveryParsedBody,
  isValidUserInitiatedMarker,
} from "./requestGuards.js";

// ─── Error envelope (typed, content-free) ────────────────────────────────────────────────────

export type GitDeliveryLocalErrorCode =
  | "GIT_DELIVERY_LOCAL_BAD_REQUEST"
  | "GIT_DELIVERY_LOCAL_PAYLOAD_TOO_LARGE"
  | "GIT_DELIVERY_LOCAL_FORBIDDEN_PAYLOAD"
  | "GIT_DELIVERY_LOCAL_UNKNOWN_PROJECT"
  | "GIT_DELIVERY_LOCAL_WORKTREE_UNAVAILABLE";

export interface GitDeliveryLocalErrorBody {
  readonly error: { readonly code: GitDeliveryLocalErrorCode; readonly message: string };
}

const SAFE_MESSAGES: Readonly<Record<GitDeliveryLocalErrorCode, string>> = {
  GIT_DELIVERY_LOCAL_BAD_REQUEST: "The request body is not a valid governed local Git request.",
  GIT_DELIVERY_LOCAL_PAYLOAD_TOO_LARGE:
    "The governed local Git request exceeds the maximum permitted size.",
  GIT_DELIVERY_LOCAL_FORBIDDEN_PAYLOAD:
    "The request contained a forbidden field. Requests may not carry credentials, headers, or URLs.",
  GIT_DELIVERY_LOCAL_UNKNOWN_PROJECT: "The requested project is not a known workspace.",
  GIT_DELIVERY_LOCAL_WORKTREE_UNAVAILABLE:
    "The repository worktree could not be inspected. Confirm the project is a Git repository.",
};

const errResult = (status: number, code: GitDeliveryLocalErrorCode): RouteResult => ({
  status,
  body: { error: { code, message: SAFE_MESSAGES[code] } } satisfies GitDeliveryLocalErrorBody,
});

// ─── Per-action command parsing ───────────────────────────────────────────────────────────────
// Each spec declares its allowed request keys and a pure command parser. projectId + optional approval
// are shared; the command-specific fields are validated in `parse`.

type ParsedCommand =
  { readonly ok: true; readonly command: GitMutationCommand } | { readonly ok: false };

type LocalDeliveryOperation = "branch-create" | "branch-switch" | "stage" | "unstage";

interface LocalMutationSpec {
  readonly pattern: string;
  readonly operation?: LocalDeliveryOperation | undefined;
  readonly allowedKeys: ReadonlySet<string>;
  readonly parse: (obj: Record<string, unknown>) => ParsedCommand;
}

const sharedKeys = ["schemaVersion", "projectId", "approval", "userInitiated"] as const;

function localDeliveryOperationFor(
  command: GitMutationCommand,
): LocalDeliveryOperation | undefined {
  if (command.kind === "branch-create") return "branch-create";
  if (command.kind === "branch-switch") return "branch-switch";
  if (command.kind === "stage") return "stage";
  return command.kind === "unstage" ? "unstage" : undefined;
}

function localMutationAuthorityTarget(command: GitMutationCommand): GitDeliveryAuthorityTarget {
  if (command.kind === "branch-create") {
    return {
      headBranchName: command.branchName,
      baseBranchName: command.baseBranchName,
    };
  }
  return command.kind === "branch-switch" ? { headBranchName: command.branchName } : {};
}

type BranchCreatePayload = Record<string, unknown> & {
  readonly branchName: string;
  readonly baseBranchName: string;
  readonly startPointRefHash: string;
  readonly startPointKind?: "revision";
};

function isBranchCreatePayload(obj: Record<string, unknown>): obj is BranchCreatePayload {
  return (
    isNonEmptyString(obj.branchName) &&
    isNonEmptyString(obj.baseBranchName) &&
    isNonEmptyString(obj.startPointRefHash) &&
    (obj.startPointKind === undefined || obj.startPointKind === "revision") &&
    (obj.thenSwitch === undefined || typeof obj.thenSwitch === "boolean") &&
    // A revision start names its commit by object id, never by an expression Git would resolve.
    (obj.startPointKind !== "revision" || isGitObjectId(obj.startPointRefHash))
  );
}

const BRANCH_CREATE_SPEC: LocalMutationSpec = {
  pattern: "/api/git-delivery/local-branch/create",
  operation: "branch-create",
  allowedKeys: new Set([
    ...sharedKeys,
    "branchName",
    "baseBranchName",
    "startPointRefHash",
    "startPointKind",
    "thenSwitch",
  ]),
  parse: (obj) => {
    if (isBranchCreatePayload(obj)) {
      return {
        ok: true,
        command: {
          kind: "branch-create",
          branchName: obj.branchName,
          baseBranchName: obj.baseBranchName,
          startPointRefHash: obj.startPointRefHash,
          // A detached HEAD's commit names no local base branch; `baseBranchName` only labels it.
          ...(obj.startPointKind === "revision" ? { startPointKind: "revision" as const } : {}),
        },
      };
    }
    return { ok: false };
  },
};

const BRANCH_SWITCH_SPEC: LocalMutationSpec = {
  pattern: "/api/git-delivery/local-branch/switch",
  operation: "branch-switch",
  allowedKeys: new Set([...sharedKeys, "branchName"]),
  parse: (obj) =>
    isNonEmptyString(obj.branchName)
      ? { ok: true, command: { kind: "branch-switch", branchName: obj.branchName } }
      : { ok: false },
};

function parsePathspecs(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  if (!value.every(isContainedPathspec)) return undefined;
  return value;
}

const STAGE_SPEC: LocalMutationSpec = {
  pattern: "/api/git-delivery/staging/stage",
  operation: "stage",
  allowedKeys: new Set([...sharedKeys, "pathspecs", "includeUntracked", "hunkId"]),
  parse: (obj) => {
    const pathspecs = parsePathspecs(obj.pathspecs);
    if (pathspecs === undefined || typeof obj.includeUntracked !== "boolean") return { ok: false };
    if (
      obj.hunkId !== undefined &&
      (pathspecs.length !== 1 ||
        obj.includeUntracked ||
        typeof obj.hunkId !== "string" ||
        !/^[a-f0-9]{64}:\d{1,10}$/u.test(obj.hunkId))
    )
      return { ok: false };
    return {
      ok: true,
      command: {
        kind: "stage",
        pathspecs,
        includeUntracked: obj.includeUntracked,
        ...(obj.hunkId === undefined ? {} : { hunkId: obj.hunkId }),
      },
    };
  },
};

const UNSTAGE_SPEC: LocalMutationSpec = {
  pattern: "/api/git-delivery/staging/unstage",
  operation: "unstage",
  allowedKeys: new Set([...sharedKeys, "pathspecs"]),
  parse: (obj) => {
    const pathspecs = parsePathspecs(obj.pathspecs);
    return pathspecs === undefined
      ? { ok: false }
      : { ok: true, command: { kind: "unstage", pathspecs } };
  },
};

// ─── Shared validation ──────────────────────────────────────────────────────────────────────

interface ValidatedRequest {
  readonly projectId: string;
  readonly command: GitMutationCommand;
  readonly approval: ParsedGitDeliveryApprovalRequest;
  readonly userInitiated: boolean;
  /** The Git client switches to the new branch right after creating it. */
  readonly thenSwitch: boolean;
}

type Validation =
  | { readonly kind: "ok"; readonly value: ValidatedRequest }
  | { readonly kind: "err"; readonly result: RouteResult };

type ValidatedPayloadEnvelope = Record<string, unknown> & { readonly projectId: string };

type PayloadValidation =
  | { readonly kind: "ok"; readonly value: ValidatedPayloadEnvelope }
  | { readonly kind: "err"; readonly result: RouteResult };

function badLocalMutationRequest(): Validation {
  return {
    kind: "err",
    result: errResult(400, "GIT_DELIVERY_LOCAL_BAD_REQUEST"),
  };
}

function validatePayloadEnvelope(spec: LocalMutationSpec, parsed: unknown): PayloadValidation {
  const bad: PayloadValidation = {
    kind: "err",
    result: errResult(400, "GIT_DELIVERY_LOCAL_BAD_REQUEST"),
  };
  if (!isPlainObject(parsed) || !hasOnlyAllowedKeys(parsed, spec.allowedKeys)) return bad;
  if (parsed.schemaVersion !== "1") return bad;
  if (scanForbiddenStrings(parsed)) {
    return { kind: "err", result: errResult(400, "GIT_DELIVERY_LOCAL_FORBIDDEN_PAYLOAD") };
  }
  if (scanUnsafeFormatChars(parsed)) return bad;
  if (!isNonEmptyString(parsed.projectId)) return bad;
  if (!isValidUserInitiatedMarker(parsed.userInitiated)) return bad;
  return { kind: "ok", value: { ...parsed, projectId: parsed.projectId } };
}

function validate(spec: LocalMutationSpec, parsed: unknown): Validation {
  const payload = validatePayloadEnvelope(spec, parsed);
  if (payload.kind === "err") return payload;
  const parsedObject = payload.value;
  const approval = parseGitDeliveryApprovalRequest(parsedObject.approval);
  if (approval === undefined) return badLocalMutationRequest();
  const command = spec.parse(parsedObject);
  if (!command.ok) return badLocalMutationRequest();
  return {
    kind: "ok",
    value: {
      projectId: parsedObject.projectId,
      command: command.command,
      approval,
      userInitiated: parsedObject.userInitiated === true,
      thenSwitch: parsedObject.thenSwitch === true,
    },
  };
}

// ─── Handler factory ──────────────────────────────────────────────────────────────────────────

export interface GitDeliveryLocalRouteOptions {
  readonly execution?: GitDeliveryExecutionSeams;
}

const readParsed = (req: IncomingMessage): Promise<GitDeliveryParsedBody<RouteResult>> =>
  readParsedGitDeliveryBody(
    req,
    () => errResult(413, "GIT_DELIVERY_LOCAL_PAYLOAD_TOO_LARGE"),
    () => errResult(400, "GIT_DELIVERY_LOCAL_BAD_REQUEST"),
  );

// Final-audit F1/#3390 (ADR-0138 D2): a local mutation has no operation-independent mandatory
// downstream enforcement (the policy pack decides per command), so a lower mode's
// "approval-required" disposition is redeemed only by an actual matching claim — the SAME
// "local-mutation" claim this route already parses from its own request body (peeked, not
// consumed, here; the caller's `resolveGitDeliveryApprovalRequirement` call is the one real
// single-use consumption). `nowIso` is threaded from `seams.now` so the peek's expiry check runs
// against the SAME clock that consumption uses, rather than silently falling back to real
// wall-clock time and disagreeing with an injected one. Extracted purely to keep the handler under
// the repo's max-lines-per-function/complexity bar — no behavioral seam of its own.
interface LocalMutationAuthorityDenialInput {
  readonly ctx: RouteContext;
  readonly deps: UiHandlerDeps;
  readonly projectId: string;
  readonly workspace: WorkspaceInfo;
  readonly operation: LocalDeliveryOperation;
  readonly command: GitMutationCommand;
  readonly approval: ParsedGitDeliveryApprovalRequest;
  readonly userInitiated: boolean;
  readonly seams: GitDeliveryExecutionSeams;
}

function requiresRunAuthority(
  deps: UiHandlerDeps,
  workspace: WorkspaceInfo,
  userInitiated: boolean,
): boolean {
  return !userInitiated || requiresConfiguredManagedWorkspaceAuthority(deps, workspace.root);
}

function logUserInitiatedLocalMutationAdmission(
  ctx: RouteContext,
  operation: LocalDeliveryOperation,
  seams: GitDeliveryExecutionSeams,
): void {
  logGitDeliveryAuthorityAdmission(
    ctx,
    operation,
    "admission",
    seams.activityLog ?? processServerLogSink(),
    { source: "local-user" },
  );
}

function localMutationAuthorityDenial({
  ctx,
  deps,
  projectId,
  workspace,
  operation,
  command,
  approval,
  userInitiated,
  seams,
}: LocalMutationAuthorityDenialInput): RouteResult | undefined {
  if (!requiresRunAuthority(deps, workspace, userInitiated)) {
    logUserInitiatedLocalMutationAdmission(ctx, operation, seams);
    return undefined;
  }
  return gitDeliveryAuthorityDenial(
    ctx,
    deps,
    projectId,
    workspace,
    operation,
    localMutationAuthorityTarget(command),
    {
      nowIso: new Date((seams.now ?? Date.now)()).toISOString(),
      approval,
      approvalStore: seams.approvalStore,
      approvalBinding: { operation: "local-mutation", command },
    },
  );
}

interface LocalMutationExecutionInput {
  readonly deps: UiHandlerDeps;
  readonly projectId: string;
  readonly workspace: WorkspaceInfo;
  readonly command: GitMutationCommand;
  readonly approval: ParsedGitDeliveryApprovalRequest;
  readonly seams: GitDeliveryExecutionSeams;
  readonly correlationId: string | undefined;
  readonly switching: FollowingSwitch;
}

async function executeLocalMutationRoute({
  deps,
  projectId,
  workspace,
  command,
  approval,
  seams,
  correlationId,
  switching,
}: LocalMutationExecutionInput): Promise<RouteResult> {
  try {
    const held = await heldSwitch(deps, switching, correlationId);
    if (held !== undefined) return held;
    const result = await executeGovernedMutation(
      command,
      () =>
        resolveGitDeliveryApprovalRequirement(approval, {
          store: seams.approvalStore,
          binding: { projectId, operation: "local-mutation", command },
          nowMs: (seams.now ?? Date.now)(),
        }),
      workspace,
      deps,
      seams,
      correlationId,
    );
    return result === undefined
      ? errResult(400, "GIT_DELIVERY_LOCAL_BAD_REQUEST")
      : { status: 200, body: deps.redactor(gitDeliveryMutationResponse(result)) };
  } catch (error) {
    // The live worktree could not be read (not a git repository, git unavailable). The kernel itself
    // never throws — only the read-only snapshot step can — so this is a precondition failure, not a
    // mutation; nothing was executed.
    return busyRefusal(error) ?? errResult(409, "GIT_DELIVERY_LOCAL_WORKTREE_UNAVAILABLE");
  }
}

export const createHandleLocalMutation = (
  spec: LocalMutationSpec,
  options: GitDeliveryLocalRouteOptions = {},
): ((ctx: RouteContext, deps: UiHandlerDeps) => Promise<RouteResult>) => {
  const seams = options.execution ?? {};
  return async (ctx, deps): Promise<RouteResult> => {
    const read = await readParsed(ctx.req);
    if (!read.ok) return read.result;
    const validation = validate(spec, read.value);
    if (validation.kind === "err") return validation.result;
    const { projectId, command, approval, userInitiated, thenSwitch } = validation.value;
    const workspace = resolveProjectWorkspace(deps, projectId);
    if (workspace === undefined) return errResult(404, "GIT_DELIVERY_LOCAL_UNKNOWN_PROJECT");
    const operation = spec.operation ?? localDeliveryOperationFor(command);
    if (operation === undefined) return errResult(400, "GIT_DELIVERY_LOCAL_BAD_REQUEST");
    const authorityDenial = localMutationAuthorityDenial({
      ctx,
      deps,
      projectId,
      workspace,
      operation,
      command,
      approval,
      userInitiated,
      seams,
    });
    if (authorityDenial !== undefined) return authorityDenial;
    const follows = (): boolean =>
      canFollowHumanCheckoutBranch(ctx, deps, workspace, userInitiated);
    const hold = holdCheckoutForHeadMove(deps, workspace.root, command, ctx.correlationId);
    if (hold === "refused") return checkoutInUseResult(command);
    try {
      return await executeLocalMutationRoute({
        deps,
        projectId,
        workspace,
        command,
        approval,
        seams: localCheckoutMutationSeams(seams, hold, follows),
        correlationId: ctx.correlationId,
        switching: { workspace, command, thenSwitch, follows },
      });
    } finally {
      hold?.();
    }
  };
};

function canFollowHumanCheckoutBranch(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  workspace: WorkspaceInfo,
  userInitiated: boolean,
): boolean {
  return (
    !requiresRunAuthority(deps, workspace, userInitiated) &&
    resolveAppSessionReadAuthority(deps, ctx.req, { refreshInactivity: false }) !== undefined
  );
}

/** The route holds the claim across the HEAD move and the checked binding update. */
function localCheckoutMutationSeams(
  seams: GitDeliveryExecutionSeams,
  hold: (() => void) | undefined,
  followHumanCheckoutBranch: () => boolean,
): GitDeliveryExecutionSeams {
  return {
    ...seams,
    ...(hold === undefined ? {} : { checkoutClaimHeld: true }),
    followHumanCheckoutBranch,
  };
}

/**
 * A command that moves HEAD (`gitCommandMovesCheckoutHead`: a branch switch, or a branch created
 * from an unborn HEAD) rewrites the shared Local checkout, so it is refused while a Workbench runs or
 * starts there and holds the checkout until it has finished, so no Workbench starts in it meanwhile
 * (owner decision 2026-12-12). Other local mutations leave HEAD where it is and need no hold.
 */
function holdCheckoutForHeadMove(
  deps: UiHandlerDeps,
  repositoryRoot: string,
  command: GitMutationCommand,
  correlationId: string | undefined,
): (() => void) | "refused" | undefined {
  // The composed kernel claims before redeeming approval and retains the proved effect root.
  if (deps.reserveCodingCheckoutMutation !== undefined || !gitCommandMovesCheckoutHead(command))
    return undefined;
  return claimWorkbenchCheckout(
    repositoryRoot,
    (root) => workbenchRunsInCheckout(deps, root),
    correlationId,
  );
}

interface FollowingSwitch {
  readonly workspace: WorkspaceInfo;
  readonly command: GitMutationCommand;
  readonly thenSwitch: boolean;
  /** Whether the workspace binding follows the switch, which an offered Undo needs. */
  readonly follows: () => boolean;
}

// Relaxed only where the binding follows: an Undo is admitted for the branch the binding names.
async function followingSwitchKeepsFiles({
  command,
  workspace,
  follows,
}: FollowingSwitch): Promise<boolean> {
  if (!follows()) return false;
  return command.kind === "branch-create"
    ? createdBranchKeepsFiles(command.branchName, command.startPointRefHash, workspace)
    : switchKeepsFiles(command, workspace, undefined);
}

/**
 * Answers a switch the checkout cannot take before anything is written, so a new branch is not left
 * behind unswitched, and names an offered Undo as its cause.
 */
async function heldSwitch(
  deps: UiHandlerDeps,
  request: FollowingSwitch,
  correlationId: string | undefined,
): Promise<RouteResult | undefined> {
  const { workspace, command, thenSwitch } = request;
  const reserve = deps.reserveCodingCheckoutMutation;
  const creates = command.kind === "branch-create" && thenSwitch;
  if (reserve === undefined || (!creates && command.kind !== "branch-switch")) return undefined;
  const log = deps.activityLog ?? processServerLogSink();
  const keepsFiles = await readOrReportFailure(
    () => followingSwitchKeepsFiles(request),
    log,
    command.kind,
    correlationId,
  );
  const hold = switchHold(reserve, workspace.root, keepsFiles);
  // A plain switch another operation holds is refused by the kernel, as every head move is.
  if (hold === undefined || (!creates && hold !== "offered-undo")) return undefined;
  logGitDeliveryNoSpawnRefusal(log, command.kind, correlationId, hold);
  const body: GitDeliveryMutationResponseBody = {
    schemaVersion: "1",
    status: "blocked",
    actionKind: command.kind,
    phaseReached: "preflight",
    policyOutcome: "allowed",
    blockReason: "checkout-busy",
    ...(hold === "offered-undo" ? { heldBy: hold } : {}),
  };
  return { status: 200, body };
}

// The Git Client's own closed answer for "another operation uses this repository": a failed local
// action with `conflict`, which it explains in words, and nothing was executed.
function checkoutInUseResult(command: GitMutationCommand): RouteResult {
  const body: GitDeliveryMutationResponseBody = {
    schemaVersion: "1",
    status: "failed",
    actionKind: command.kind,
    phaseReached: "preflight",
    policyOutcome: "allowed",
    executionErrorCode: "conflict",
  };
  return { status: 200, body };
}

export const createGitDeliveryLocalMutationRouteGroup = (
  options: GitDeliveryLocalRouteOptions = {},
): readonly HumanRouteTableEntry[] =>
  [BRANCH_CREATE_SPEC, BRANCH_SWITCH_SPEC, STAGE_SPEC, UNSTAGE_SPEC].map((spec) => ({
    method: "POST",
    pattern: spec.pattern,
    handler: createHandleLocalMutation(spec, options),
  }));

// Mechanically-mergeable route group spread into API_ROUTES by routes.ts.
export const GIT_DELIVERY_LOCAL_MUTATION_ROUTE_GROUP: readonly HumanRouteTableEntry[] =
  createGitDeliveryLocalMutationRouteGroup();

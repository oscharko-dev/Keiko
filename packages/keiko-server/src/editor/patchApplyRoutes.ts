// BFF route for governed, editor-driven patch APPLY + post-apply VERIFICATION (Issue #1204,
// ADR-0042 D7, ADR-0043).
//
//   POST /api/editor/patch-apply — apply or reject a reviewed candidate patch, then (for an apply) run
//                                  post-apply verification in an enforced, deny-by-default egress
//                                  boundary and record proposal/apply/verification evidence.
//
// Wave-2 surface, shipped switched OFF (ADR-0042 D7): patch apply and the verification that follows it
// EXECUTE untrusted, model-generated test code, so they are gated behind a default-off feature flag
// enabled only once the enforced egress boundary (delivered by #1202, ADR-0043) is available. Off
// (default) → `disabled`: no validation, write, or execution.
//
// Apply is fail-closed and explicit (AC1): a patch is applied only on an explicit `"apply"` decision and
// only after it passes keiko-tools validation (scope containment AC2, per-hunk write-conflict detection,
// size/line/file limits, and the no-silent-overwrite guardrail AC7/AC14). The diff is round-tripped from
// the generation response and re-validated from scratch — the client's framing is never trusted. On a
// failed verification a guarded restore proposal for explicit re-apply is surfaced; the server never
// reverts silently (AC5).

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type {
  EditorPatchApplyChangeCounts,
  EditorPatchApplyEvidenceRefs,
  EditorPatchApplyRejection,
  EditorPatchApplyWireRequest,
  EditorPatchApplyWireResponse,
  EditorPatchRejectionReason,
  EditorPatchRevertProposal,
  EditorPatchVerificationSummary,
} from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_PATCH_APPLY_SCHEMA_VERSION,
  parseEditorPatchApplyRequest,
} from "@oscharko-dev/keiko-contracts/runtime/editor-patch-apply";
import {
  applyPatch,
  buildRestorePatch,
  validatePatch,
  type PatchApplyResult,
  type PatchFileChange,
  type PatchRejection,
  type PatchValidation,
} from "@oscharko-dev/keiko-tools";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { detectWorkspaceAt, type WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import { errorBody, type RouteContext, type RouteResult } from "../routes.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  FilesError,
  readJsonObject,
  requestRootAccessResolver,
  resolveRequestRoot,
  runFilesHandler,
  runHumanWriteOrBusy,
} from "../files.js";
import { DENIED_MESSAGE } from "../files-deny.js";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import { clientAbortSignal } from "./languageRoutes.js";
import {
  captureEditorLocalHistorySafely,
  emitEditorLocalHistoryCaptureFailure,
} from "./localHistory/localHistoryCapture.js";
import { recordPatchApplyEvidence, recordPatchVerificationEvidence } from "./patchApplyEvidence.js";
import {
  defaultPostApplyVerification,
  defaultPostApplyVerificationPreflight,
  skippedVerificationSummary,
  type PostApplyVerificationPreflightPort,
  type PostApplyVerificationPort,
} from "./postApplyVerification.js";
import { editorAiStatusActive, resolveEditorAiAssistStatusForRoot } from "./aiAssistActivation.js";
import { strictRedactor } from "../content-redactor.js";

// A unified diff plus the apply envelope; bounded generously (validatePatch enforces the real patch
// byte/line/file limits). The diff is held to the shared governed patch cap, so the body must carry a
// cap-sized diff after JSON escaping of its quotes and line breaks (at most doubling it) plus a
// mebibyte of envelope; a smaller body bound would refuse at the transport what validation accepts
// (#4110).
const MAX_PATCH_APPLY_BODY_BYTES = 2 * GOVERNED_PATCH_MAX_BYTES + 1_048_576;

// Gate A — deployment ceiling (default OFF: this mutating wave-2 feature remains unavailable unless
// the operator explicitly permits it; M7 settings still provide the separate explicit opt-in).
const PATCH_APPLY_POLICY_ENV = "KEIKO_EDITOR_PATCH_APPLY";
// Post-apply verification runs by DEFAULT; a deployment disables it only by setting this to a disable
// token (the other branch of AC: "skipped only when explicitly disabled by configured policy").
const PATCH_APPLY_VERIFICATION_ENV = "KEIKO_EDITOR_PATCH_APPLY_VERIFICATION";
const ENABLE_TOKENS: ReadonlySet<string> = new Set(["1", "true", "on", "yes", "enabled"]);
const DISABLE_TOKENS: ReadonlySet<string> = new Set(["0", "false", "off", "no", "disabled"]);

const DISABLED_REASON =
  "Editor-driven patch apply is disabled in this build. It is a wave-2 feature gated behind an enforced network-egress boundary (ADR-0042 D7).";
const DISABLED_PATCH_ID = "disabled";
const REJECTED_REASON = "The candidate patch was rejected; the workspace was not modified.";
const FAILED_REASON = "The patch could not be applied. The editor is still usable.";
const REVERT_REASON =
  "Post-apply verification failed. Review this revert proposal and apply it to restore the previous state; nothing was reverted automatically.";

/** Injectable options for the route (tests supply a deterministic verification port and a fixed clock). */
export interface EditorPatchApplyRouteOptions {
  readonly verification?: PostApplyVerificationPort | undefined;
  readonly verificationPreflight?: PostApplyVerificationPreflightPort | undefined;
  readonly now?: (() => number) | undefined;
}

function envToken(value: string | undefined): string | undefined {
  return value === undefined ? undefined : value.trim().toLowerCase();
}

/** Whether editor-driven patch apply is permitted by deployment policy (Gate A; default off). */
export function isPatchApplyEnabledByPolicy(env: EnvSource | undefined): boolean {
  const token = envToken(env?.[PATCH_APPLY_POLICY_ENV]);
  return token !== undefined && ENABLE_TOKENS.has(token);
}

/** Whether post-apply verification runs (default on; off only when explicitly disabled by policy). */
export function isPatchApplyVerificationEnabledByPolicy(env: EnvSource | undefined): boolean {
  const token = envToken(env?.[PATCH_APPLY_VERIFICATION_ENV]);
  return token === undefined || !DISABLE_TOKENS.has(token);
}

function isRouteResult(value: unknown): value is RouteResult {
  return typeof value === "object" && value !== null && "status" in value && "body" in value;
}

// ─── Response builders ───────────────────────────────────────────────────────────────────────────

function disabledResponse(): EditorPatchApplyWireResponse {
  return {
    schemaVersion: EDITOR_PATCH_APPLY_SCHEMA_VERSION,
    status: "disabled",
    patchId: DISABLED_PATCH_ID,
    reason: DISABLED_REASON,
  };
}

function rejectedResponse(
  patchId: string,
  evidence: EditorPatchApplyEvidenceRefs,
): EditorPatchApplyWireResponse {
  return {
    schemaVersion: EDITOR_PATCH_APPLY_SCHEMA_VERSION,
    status: "rejected",
    patchId,
    reason: REJECTED_REASON,
    evidence,
  };
}

function conflictResponse(
  patchId: string,
  rejections: readonly EditorPatchApplyRejection[],
  evidence: EditorPatchApplyEvidenceRefs,
): EditorPatchApplyWireResponse {
  return {
    schemaVersion: EDITOR_PATCH_APPLY_SCHEMA_VERSION,
    status: "conflict",
    patchId,
    rejections,
    evidence,
  };
}

function failedResponse(
  patchId: string,
  evidence: EditorPatchApplyEvidenceRefs,
): EditorPatchApplyWireResponse {
  return {
    schemaVersion: EDITOR_PATCH_APPLY_SCHEMA_VERSION,
    status: "failed",
    patchId,
    reason: FAILED_REASON,
    evidence,
  };
}

// ─── Rejection mapping (PatchValidation → content-free editor rejections) ──────────────────────────

function mapRejectionReason(reason: PatchRejection): EditorPatchRejectionReason {
  if (reason.code === "path-unsafe" || reason.code === "path-denied") {
    return "out-of-scope";
  }
  if (reason.message.includes("does not contain any file changes")) {
    return "empty-patch";
  }
  return "invalid-patch";
}

function toRejections(validation: PatchValidation): readonly EditorPatchApplyRejection[] {
  const rejections: EditorPatchApplyRejection[] = [];
  for (const reason of validation.reasons) {
    rejections.push({
      reason: mapRejectionReason(reason),
      ...(reason.path === undefined ? {} : { path: reason.path }),
      detail: reason.message,
    });
  }
  for (const conflict of validation.conflicts) {
    rejections.push({
      reason:
        conflict.reason === "create target already exists" ? "would-overwrite" : "write-conflict",
      path: conflict.path,
      detail: conflict.reason,
    });
  }
  return rejections;
}

function changeCounts(result: PatchApplyResult): EditorPatchApplyChangeCounts {
  return {
    changedFiles: result.changedFiles.length,
    created: result.created.length,
    deleted: result.deleted.length,
  };
}

// The applied test files to verify: every changed file that was not deleted (deleted paths have no test
// to run). The generated candidate creates/rewrites test files, so these are the targeted-test inputs.
function verifiableFiles(result: PatchApplyResult): readonly string[] {
  const deleted = new Set(result.deleted);
  return result.changedFiles.filter((path) => !deleted.has(path));
}

function captureAppliedHistory(ctx: ApplyContext, result: PatchApplyResult): void {
  for (const relativePath of verifiableFiles(result)) {
    const absolutePath = resolve(ctx.realRoot, ...relativePath.split("/"));
    let content: string;
    try {
      content = readFileSync(absolutePath, "utf8");
    } catch (error) {
      emitEditorLocalHistoryCaptureFailure(
        ctx.deps,
        "agent-apply",
        error,
        ctx.nowMs,
        ctx.correlationId,
      );
      continue;
    }
    captureEditorLocalHistorySafely({
      deps: ctx.deps,
      realRoot: ctx.realRoot,
      relativePath,
      absolutePath,
      content,
      origin: "agent-apply",
      nowMs: ctx.nowMs,
      correlationId: ctx.correlationId,
    });
  }
}

function verifiableValidationFiles(files: readonly PatchFileChange[]): readonly string[] {
  return files.filter((file) => file.kind !== "delete").map((file) => file.path);
}

function buildRevertProposal(
  request: EditorPatchApplyWireRequest,
  restoreDiff: string,
  result: PatchApplyResult,
): EditorPatchRevertProposal | undefined {
  return {
    patchId: request.patchId,
    diff: restoreDiff,
    changedFiles: result.changedFiles,
    reason: REVERT_REASON,
  };
}

// ─── Apply handling ────────────────────────────────────────────────────────────────────────────────

interface ApplyContext {
  readonly request: EditorPatchApplyWireRequest;
  readonly deps: UiHandlerDeps;
  readonly realRoot: string;
  readonly fs: WorkspaceFs;
  readonly signal: AbortSignal;
  readonly nowMs: number;
  readonly options: EditorPatchApplyRouteOptions;
  // The request's own correlation id (ADR-0173 D5 / g12), threaded down so a local-history
  // capture failure joins the SAME id as the rest of this request's trail.
  readonly correlationId: string | undefined;
  // The operation-scoped root prover bound to THIS request's admission (#3347). `realRoot`/`fs`
  // above are the admission-time capability and are correct for validation and preflight; the
  // mutation re-proves through this seam instead, so a root revoked or replaced during the
  // preflight await cannot be written on stale authority.
  readonly resolveAccess: () => WorkspaceRootAccess | undefined;
}

async function runVerificationPhase(
  ctx: ApplyContext,
  result: PatchApplyResult,
): Promise<{ readonly summary: EditorPatchVerificationSummary; readonly command: string }> {
  if (!isPatchApplyVerificationEnabledByPolicy(ctx.deps.env)) {
    return { summary: skippedVerificationSummary(), command: "none" };
  }
  const port = ctx.options.verification ?? defaultPostApplyVerification;
  return port({
    realRoot: ctx.realRoot,
    fs: ctx.fs,
    appliedTestFiles: verifiableFiles(result),
    signal: ctx.signal,
    correlationId: ctx.correlationId,
  });
}

function conflictOutcome(
  ctx: ApplyContext,
  validation: PatchValidation,
): EditorPatchApplyWireResponse {
  const rejections = toRejections(validation);
  const applyRunId = recordPatchApplyEvidence(
    ctx.deps.evidenceStore,
    strictRedactor(ctx.deps),
    {
      patchId: ctx.request.patchId,
      decision: "apply",
      status: "conflict",
      applied: false,
      rejections,
      allowOverwrite: ctx.request.allowOverwrite === true,
    },
    ctx.nowMs,
  );
  return conflictResponse(ctx.request.patchId, rejections, { applyRunId });
}

function failureOutcome(ctx: ApplyContext): EditorPatchApplyWireResponse {
  const applyRunId = recordPatchApplyEvidence(
    ctx.deps.evidenceStore,
    strictRedactor(ctx.deps),
    {
      patchId: ctx.request.patchId,
      decision: "apply",
      status: "failed",
      applied: false,
      allowOverwrite: ctx.request.allowOverwrite === true,
    },
    ctx.nowMs,
  );
  return failedResponse(ctx.request.patchId, { applyRunId });
}

async function verificationPreflightOutcome(
  ctx: ApplyContext,
  validation: PatchValidation,
): Promise<EditorPatchApplyWireResponse | undefined> {
  if (!isPatchApplyVerificationEnabledByPolicy(ctx.deps.env)) {
    return undefined;
  }
  const port = ctx.options.verificationPreflight ?? defaultPostApplyVerificationPreflight;
  const preflight = await port({
    realRoot: ctx.realRoot,
    fs: ctx.fs,
    appliedTestFiles: verifiableValidationFiles(validation.files),
    correlationId: ctx.correlationId,
  });
  if (preflight.ok) {
    return undefined;
  }
  const applyRunId = recordPatchApplyEvidence(
    ctx.deps.evidenceStore,
    strictRedactor(ctx.deps),
    {
      patchId: ctx.request.patchId,
      decision: "apply",
      status: "failed",
      applied: false,
      allowOverwrite: ctx.request.allowOverwrite === true,
    },
    ctx.nowMs,
  );
  const verificationRunId = recordPatchVerificationEvidence(
    ctx.deps.evidenceStore,
    strictRedactor(ctx.deps),
    {
      patchId: ctx.request.patchId,
      rootRealPath: ctx.realRoot,
      command: preflight.command,
      summary: preflight.summary,
    },
    ctx.nowMs,
  );
  return failedResponse(ctx.request.patchId, { applyRunId, verificationRunId });
}

async function appliedOutcome(
  ctx: ApplyContext,
  result: PatchApplyResult,
  restoreDiff: string | undefined,
): Promise<EditorPatchApplyWireResponse> {
  const { request, deps, nowMs } = ctx;
  const counts = changeCounts(result);
  const applyRunId = recordPatchApplyEvidence(
    deps.evidenceStore,
    strictRedactor(deps),
    {
      patchId: request.patchId,
      decision: "apply",
      status: "applied",
      applied: true,
      counts,
      allowOverwrite: request.allowOverwrite === true,
    },
    nowMs,
  );
  const { summary, command } = await runVerificationPhase(ctx, result);
  const verificationRunId = recordPatchVerificationEvidence(
    deps.evidenceStore,
    strictRedactor(deps),
    { patchId: request.patchId, rootRealPath: ctx.realRoot, command, summary },
    nowMs,
  );
  const revertProposal =
    summary.outcome === "failed" && restoreDiff !== undefined
      ? buildRevertProposal(request, restoreDiff, result)
      : undefined;
  return {
    schemaVersion: EDITOR_PATCH_APPLY_SCHEMA_VERSION,
    status: "applied",
    patchId: request.patchId,
    applied: counts,
    verification: summary,
    ...(revertProposal === undefined ? {} : { revertProposal }),
    evidence: { applyRunId, verificationRunId },
  };
}

async function handleApply(ctx: ApplyContext): Promise<EditorPatchApplyWireResponse> {
  const allowOverwrite = ctx.request.allowOverwrite === true;
  const workspace = detectWorkspaceAt(ctx.realRoot, ctx.fs);
  const validation = validatePatch(workspace, ctx.request.diff, {
    fs: ctx.fs,
    allowOverwrite,
  });
  if (!validation.ok) {
    return conflictOutcome(ctx, validation);
  }
  const preflightResponse = await verificationPreflightOutcome(ctx, validation);
  if (preflightResponse !== undefined) {
    return preflightResponse;
  }
  // ADR-0133 D7: revocation discards in-flight work at the activation revision boundary. The
  // preflight await above is the only async gap before the write; re-check status immediately
  // before applying so a mid-flight revoke prevents the mutation rather than merely hiding it.
  const stillActive = editorAiStatusActive(
    await resolveEditorAiAssistStatusForRoot(ctx.deps, ctx.realRoot, "patchApply"),
  );
  if (!stillActive) {
    return disabledResponse();
  }
  return mutateThroughReprovedRoot(ctx, validation);
}

// Everything above ran on the capability proved once, at admission, and both the verification
// preflight and the activation re-check are real async gaps. Editor AI activation is not the root's
// authority: a managed root revoked, archived or identity-replaced inside that window still had a
// live `patchApply` setting, so re-checking activation alone left the write on stale path authority
// (#3347). Re-prove the root here and run the restore-patch build AND the apply through that fresh
// capability. A denial fails closed as a 403 before any workspace is detected, any restore patch is
// built, or any writer is constructed.
async function mutateThroughReprovedRoot(
  ctx: ApplyContext,
  validation: PatchValidation,
): Promise<EditorPatchApplyWireResponse> {
  const access = ctx.resolveAccess();
  if (access === undefined) throw new FilesError(403, "DENIED", DENIED_MESSAGE);
  const allowOverwrite = ctx.request.allowOverwrite === true;
  const workspace = detectWorkspaceAt(access.canonicalRoot, access.fs);
  let restoreDiff: string | undefined;
  try {
    restoreDiff = buildRestorePatch(workspace, validation.normalizedDiff ?? ctx.request.diff, {
      fs: access.fs,
      allowOverwrite,
    });
  } catch {
    return failureOutcome(ctx);
  }
  let result: PatchApplyResult;
  try {
    // A patch a person applies waits for a runtime revert write in flight and lands after it.
    result = await runHumanWriteOrBusy(
      access.canonicalRoot,
      () =>
        Promise.resolve(
          applyPatch(workspace, ctx.request.diff, {
            applyEnabled: true,
            signal: ctx.signal,
            allowOverwrite,
            fs: access.fs,
          }),
        ),
      ctx.correlationId,
    );
  } catch (error) {
    // A write the gate refused is the route's own retryable answer, not a failed patch.
    if (error instanceof FilesError) throw error;
    return failureOutcome(ctx);
  }
  captureAppliedHistory(ctx, result);
  return appliedOutcome(ctx, result, restoreDiff);
}

function rejectedDecisionRouteResult(
  request: EditorPatchApplyWireRequest,
  deps: UiHandlerDeps,
  nowMs: number,
): RouteResult {
  const applyRunId = recordPatchApplyEvidence(
    deps.evidenceStore,
    strictRedactor(deps),
    {
      patchId: request.patchId,
      decision: "reject",
      status: "rejected",
      applied: false,
      allowOverwrite: request.allowOverwrite === true,
    },
    nowMs,
  );
  return {
    status: 200,
    body: deps.redactor(rejectedResponse(request.patchId, { applyRunId })),
  };
}

export async function handleEditorPatchApply(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  options: EditorPatchApplyRouteOptions = {},
): Promise<RouteResult> {
  // Gate A — default OFF: surface disabled without reading, parsing, validation, writes, or execution.
  if (!isPatchApplyEnabledByPolicy(deps.env)) {
    return { status: 200, body: deps.redactor(disabledResponse()) };
  }
  const body = await readJsonObject(ctx.req, MAX_PATCH_APPLY_BODY_BYTES);
  if (isRouteResult(body)) {
    return body;
  }
  const parsed = parseEditorPatchApplyRequest(body);
  if (!parsed.ok) {
    return { status: 400, body: errorBody("INVALID_REQUEST", parsed.errors.join("; ")) };
  }
  const request = parsed.value;
  return runFilesHandler(async () => {
    const root = await resolveRequestRoot(ctx, deps, request.root);
    const { canonicalRoot, fs } = root.access;
    const resolveAccess = requestRootAccessResolver(ctx, deps, root);
    const activation = await resolveEditorAiAssistStatusForRoot(deps, canonicalRoot, "patchApply");
    if (!editorAiStatusActive(activation)) {
      return { status: 200, body: deps.redactor(disabledResponse()) };
    }
    const nowMs = (options.now ?? Date.now)();
    const signal = clientAbortSignal(ctx);
    if (request.decision === "reject") {
      return rejectedDecisionRouteResult(request, deps, nowMs);
    }
    const response = await handleApply({
      request,
      deps,
      realRoot: canonicalRoot,
      fs,
      signal,
      nowMs,
      options,
      correlationId: ctx.correlationId,
      resolveAccess,
    });
    return { status: 200, body: deps.redactor(response) };
  });
}

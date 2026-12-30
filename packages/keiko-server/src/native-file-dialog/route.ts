// Epic #1941 — native dialog BFF route (ADR-0118 D1/D2).
//
// `POST /api/native-file-dialog/open` is the only surface through which the browser can request a
// native picker, and `GET /api/native-file-dialog/capability` is how it learns whether the BFF
// host platform has an adapter at all. Adapter output is UNTRUSTED until this module validates it:
// selection count per mode, NUL rejection, absolute shape, existence, expected kind, realpath,
// deny-list, and metadata-redaction safety — directories go through the exact same `resolveRoot`
// policy as every `/api/files/*` root, files mirror that chain (files.ts only models directory
// roots). Errors are stable codes with generic messages; selected paths and adapter stderr never
// appear in error bodies, diagnostics, or evidence.

import { dirname } from "node:path";
import { realpath, stat } from "node:fs/promises";
import type {
  NativeFileDialogCapability,
  NativeFileDialogMode,
  NativeFileDialogRequest,
  NativeFileDialogResponse,
  NativeFileDialogSelection,
  NativeFileDialogSelectionKind,
} from "@oscharko-dev/keiko-contracts";
import {
  NATIVE_FILE_DIALOG_MODES,
  nativeFileDialogExpectedKind,
  nativeFileDialogSelectionBounds,
  validateNativeFileDialogRequest,
} from "@oscharko-dev/keiko-contracts/runtime/native-file-dialog";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { UiHandlerDeps } from "../deps.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { pathDeniedAsyncRecorded } from "../files-deny.js";
import { FilesError, metadataIsSafe, readJsonObject, resolveRoot } from "../files.js";
import type { ServerLogSink } from "../observability/index.js";
import { processServerLogSink } from "../process-log-sink.js";
import { eachInSequence } from "../sequential.js";
import { errorBody, type RouteContext, type RouteResult } from "../routes.js";
import {
  createNativeFileDialogAdapter,
  NativeFileDialogAdapterError,
  nativeFileDialogModes,
  nativeFileDialogSupported,
  type DialogTiming,
  type NativeFileDialogAdapter,
  type NativeDialogActivationRequest,
  type NativeDialogLegacyActivation,
  type NativeFileDialogAdapterResult,
} from "./adapter.js";

const MAX_NATIVE_FILE_DIALOG_BODY_BYTES = 16_384;

const NATIVE_FILE_DIALOG_SELECTION_PROJECTED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "native-file-dialog.selection.projected",
  category: "diagnostic",
  owner: "keiko-server",
  emitter: "native-file-dialog.route.emitSelectionProjected",
  fields: {
    outcome: {
      type: "string",
      dataClass: "completeness-state",
      required: true,
      values: ["complete", "partial"],
    },
    dialogBeforeSpawnMs: { type: "integer", dataClass: "duration", required: false },
    dialogHostMs: { type: "integer", dataClass: "duration", required: false },
    dialogConfigMs: { type: "integer", dataClass: "duration", required: false },
    dialogFormsMs: { type: "integer", dataClass: "duration", required: false },
    dialogCompileMs: { type: "integer", dataClass: "duration", required: false },
    dialogSetupMs: { type: "integer", dataClass: "duration", required: false },
    dialogShowCallMs: { type: "integer", dataClass: "duration", required: false },
    dialogVisibleMs: { type: "integer", dataClass: "duration", required: false },
    rejectedSelectionCount: { type: "integer", dataClass: "count", required: true },
    selectionCount: { type: "integer", dataClass: "count", required: true },
    // How many of the accepted selections are folders; the rest are files. Only the combined
    // files-and-folders mode can mix them.
    directorySelectionCount: { type: "integer", dataClass: "count", required: true },
    // Which dialog the person used: one of the closed request modes.
    dialogMode: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["open-file", "open-files", "open-directory", "open-files-or-directories"],
    },
    // How the dialog ended: a cancelled dialog selects nothing; "malformed" is a validated helper
    // result whose path count does not fit the mode (refused with 422).
    dialogResult: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["picked", "cancelled", "malformed"],
    },
    // A post-close observation: whether the dialog helper was the active application when the
    // dialog returned. It says nothing about the time the dialog was open; "unknown" means the
    // helper took no sample (Windows, or a failed sample).
    helperActiveAtClose: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["active", "inactive", "unknown"],
    },
    // Which AppKit activation the macOS helper could request before it opened the dialog — a
    // request, not a confirmed activation (macOS activates asynchronously): "requested",
    // "policy-refused" (the accessory policy was refused, activation still requested), "failed"
    // (the AppKit calls threw); "unknown" means no report (Windows).
    helperActivationRequest: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["requested", "policy-refused", "failed", "unknown"],
    },
    // Whether the legacy `app.activate()` call the macOS helper makes after the AppKit request
    // returned or threw — again a request, not an observed activation; "unknown" means no report.
    helperLegacyActivation: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["returned", "failed", "unknown"],
    },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["native-file-dialog-projection"],
  proofIds: ["native-file-dialog.selection.projected.counts"],
  releaseImpact: "patch",
});

// Route-level single flight: one BFF process can sensibly host one native dialog at a time.
// State lives in an injectable object (not a module `let`) so tests stay hermetic under
// concurrency; production uses the module-level default instance.
export interface NativeFileDialogRouteState {
  active: boolean;
}

export function createNativeFileDialogRouteState(): NativeFileDialogRouteState {
  return { active: false };
}

const defaultRouteState = createNativeFileDialogRouteState();

// Test seam, mirroring `gitRouteOptions`: production leaves this undefined and the route lazily
// selects the platform adapter and the module-level single-flight state.
export interface NativeFileDialogRouteOptions {
  readonly adapter?: NativeFileDialogAdapter | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly state?: NativeFileDialogRouteState | undefined;
}

function isRouteResult(value: unknown): value is RouteResult {
  return typeof value === "object" && value !== null && "status" in value && "body" in value;
}

function dialogError(
  status: number,
  code: string,
  message: string,
  correlationId: string | undefined,
): RouteResult {
  return { status, body: errorBody(code, message, correlationId) };
}

const INVALID_SELECTION_MESSAGE = "The native dialog returned a selection Keiko cannot accept.";
const DENIED_SELECTION_MESSAGE = "The selected path is excluded from Keiko's read surface.";

// A deny-listed selection has its own code, so the client can say in plain words that Keiko may
// not use that folder or file (#4616); every other refused selection stays an invalid one.
const SELECTION_REJECTIONS = {
  invalid: { code: "NATIVE_DIALOG_INVALID_SELECTION", message: INVALID_SELECTION_MESSAGE },
  denied: { code: "NATIVE_DIALOG_SELECTION_DENIED", message: DENIED_SELECTION_MESSAGE },
} as const;

class SelectionRejection extends Error {
  readonly code: (typeof SELECTION_REJECTIONS)[keyof typeof SELECTION_REJECTIONS]["code"];

  constructor(kind: keyof typeof SELECTION_REJECTIONS) {
    super(SELECTION_REJECTIONS[kind].message);
    this.name = "SelectionRejection";
    this.code = SELECTION_REJECTIONS[kind].code;
  }
}

// Best-effort hygiene for the starting-location HINT: forward only an existing directory (a file
// hint collapses to its parent), otherwise drop it. No deny-check here — the hint only positions
// a dialog that can browse the whole filesystem anyway; policy applies on the RETURN path.
async function normalizeDefaultPath(value: string | undefined): Promise<string | undefined> {
  if (value === undefined) return undefined;
  try {
    const stats = await stat(value);
    if (stats.isDirectory()) return value;
    if (stats.isFile()) return dirname(value);
    return undefined;
  } catch {
    return undefined;
  }
}

// Mirrors `resolveArbitraryRoot` for FILE targets (files.ts only models directory roots), in the
// SAME order that function uses so the two "same invariant" chains cannot silently diverge:
// metadata-redaction safety on the raw path, deny on the raw path, realpath, metadata-redaction
// safety on the resolved target, deny on the resolved target, expected-kind stat. Reuses
// files.ts's `metadataIsSafe` rather than re-deriving the redactor no-op check.
async function validateFileSelection(
  path: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): Promise<void> {
  if (!metadataIsSafe(path, deps.redactor)) throw new SelectionRejection("denied");
  if (await pathDeniedAsyncRecorded(path, correlationId)) throw new SelectionRejection("denied");
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new SelectionRejection("invalid");
  }
  if (!metadataIsSafe(real, deps.redactor)) throw new SelectionRejection("denied");
  if (await pathDeniedAsyncRecorded(real, correlationId)) throw new SelectionRejection("denied");
  const stats = await stat(real).catch(() => {
    throw new SelectionRejection("invalid");
  });
  if (!stats.isFile()) throw new SelectionRejection("invalid");
}

// Directory selections reuse the Files BFF root policy VERBATIM so a folder picked natively is
// accepted under exactly the rules `/api/files/*` applies to roots (absolute, deny raw + real,
// realpath, redaction-safe).
async function validateDirectorySelection(
  path: string,
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): Promise<void> {
  try {
    await resolveRoot(deps.store, path, deps.redactor, correlationId);
  } catch (error) {
    if (error instanceof FilesError) {
      const denied = error.code === "DENIED";
      throw new SelectionRejection(denied ? "denied" : "invalid");
    }
    throw error;
  }
}

// The combined files-and-folders dialog returns both kinds; each selection is classified by what it
// is on disk, then validated by exactly the rule its kind has in the single-kind modes. A path that
// cannot be read at all is refused as invalid.
async function selectionKindOf(
  path: string,
  expected: NativeFileDialogSelectionKind | "any",
): Promise<NativeFileDialogSelectionKind> {
  if (expected !== "any") return expected;
  const stats = await stat(path).catch(() => {
    throw new SelectionRejection("invalid");
  });
  return stats.isDirectory() ? "directory" : "file";
}

async function validateSelection(
  path: string,
  expected: NativeFileDialogSelectionKind | "any",
  deps: UiHandlerDeps,
  correlationId: string | undefined,
): Promise<NativeFileDialogSelection> {
  if (path.includes("\0") || path.trim().length === 0) {
    throw new SelectionRejection("invalid");
  }
  // Both platform dialogs return platform-absolute paths; anything else means a broken helper.
  const looksAbsolute =
    path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path) || path.startsWith("\\\\");
  if (!looksAbsolute) throw new SelectionRejection("invalid");
  const kind = await selectionKindOf(path, expected);
  if (kind === "directory") {
    await validateDirectorySelection(path, deps, correlationId);
  } else {
    await validateFileSelection(path, deps, correlationId);
  }
  return { path, kind };
}

// #2906 review (comment 3863185762): the response used to return only the valid subset with no
// indication anything was rejected — a mixed pick silently shrank with no client-observable signal
// (a rejected path never reaches the wire, so the client cannot even infer it from a count
// mismatch against what the user selected). `rejectedSelectionCount`/`partial` close that gap.
interface HelperEvidence {
  readonly timing?: DialogTiming | undefined;
  readonly helperActiveAtClose: "active" | "inactive" | "unknown";
  readonly helperActivationRequest: NativeDialogActivationRequest | "unknown";
  readonly helperLegacyActivation: NativeDialogLegacyActivation | "unknown";
}

function sampledActivity(
  activeAtClose: boolean | undefined,
): HelperEvidence["helperActiveAtClose"] {
  if (activeAtClose === undefined) return "unknown";
  return activeAtClose ? "active" : "inactive";
}

function helperEvidenceOf(adapterResult: NativeFileDialogAdapterResult): HelperEvidence {
  return {
    timing: adapterResult.timing,
    helperActiveAtClose: sampledActivity(adapterResult.activeAtClose),
    helperActivationRequest: adapterResult.activationRequest ?? "unknown",
    helperLegacyActivation: adapterResult.legacyActivation ?? "unknown",
  };
}

interface DialogSettlement {
  readonly mode: NativeFileDialogMode;
  readonly result: "picked" | "cancelled" | "malformed";
  readonly selectionCount: number;
  readonly directorySelectionCount: number;
  readonly rejectedSelectionCount: number;
}

function cancelledSettlement(mode: NativeFileDialogMode): DialogSettlement {
  return {
    mode,
    result: "cancelled",
    selectionCount: 0,
    directorySelectionCount: 0,
    rejectedSelectionCount: 0,
  };
}

// A malformed result returned nothing usable, so it is never complete.
function settlementOutcome(settlement: DialogSettlement): "complete" | "partial" {
  if (settlement.result === "malformed") return "partial";
  return settlement.rejectedSelectionCount > 0 ? "partial" : "complete";
}

function emitSelectionProjected(
  activityLog: ServerLogSink,
  correlationId: string | undefined,
  settlement: DialogSettlement,
  helper: HelperEvidence,
): void {
  activityLog.write(
    activityLogEvent(
      NATIVE_FILE_DIALOG_SELECTION_PROJECTED_OPERATION,
      { correlationId: correlationId ?? UNKNOWN_CORRELATION_ID },
      {
        outcome: settlementOutcome(settlement),
        selectionCount: settlement.selectionCount,
        directorySelectionCount: settlement.directorySelectionCount,
        rejectedSelectionCount: settlement.rejectedSelectionCount,
        dialogResult: settlement.result,
        dialogMode: settlement.mode,
        ...helper.timing,
        helperActiveAtClose: helper.helperActiveAtClose,
        helperActivationRequest: helper.helperActivationRequest,
        helperLegacyActivation: helper.helperLegacyActivation,
      },
    ),
  );
}

interface ValidatedSelections {
  readonly selections: readonly NativeFileDialogSelection[];
  readonly firstRejection: SelectionRejection | undefined;
  readonly rejectedSelectionCount: number;
}

async function validateSelections(
  paths: readonly string[],
  kind: Parameters<typeof validateSelection>[1],
  deps: Parameters<typeof validateSelection>[2],
  correlationId: string | undefined,
): Promise<ValidatedSelections> {
  const selections: NativeFileDialogSelection[] = [];
  let firstRejection: SelectionRejection | undefined;
  let rejectedSelectionCount = 0;
  await eachInSequence(paths, async (path) => {
    try {
      selections.push(await validateSelection(path, kind, deps, correlationId));
    } catch (error) {
      if (!(error instanceof SelectionRejection)) throw error;
      firstRejection ??= error;
      rejectedSelectionCount += 1;
    }
  });
  return { selections, firstRejection, rejectedSelectionCount };
}

function rejectMalformedSelection(
  request: NativeFileDialogRequest,
  adapterResult: NativeFileDialogAdapterResult,
  activityLog: ServerLogSink,
  correlationId: string | undefined,
): never {
  emitSelectionProjected(
    activityLog,
    correlationId,
    {
      mode: request.mode,
      result: "malformed",
      selectionCount: 0,
      directorySelectionCount: 0,
      rejectedSelectionCount: adapterResult.paths.length,
    },
    helperEvidenceOf(adapterResult),
  );
  throw new SelectionRejection("invalid");
}

async function projectSelections(
  request: NativeFileDialogRequest,
  adapterResult: NativeFileDialogAdapterResult,
  deps: UiHandlerDeps & { readonly activityLog?: ServerLogSink | undefined },
  correlationId: string | undefined,
): Promise<NativeFileDialogResponse> {
  const bounds = nativeFileDialogSelectionBounds(request.mode);
  const activityLog = deps.activityLog ?? processServerLogSink();
  if (adapterResult.paths.length < bounds.min || adapterResult.paths.length > bounds.max) {
    rejectMalformedSelection(request, adapterResult, activityLog, correlationId);
  }
  const kind = nativeFileDialogExpectedKind(request.mode);
  // KEIKO-0817: keep validating every selection independently instead of aborting the whole batch
  // on the first SelectionRejection. A multi-file pick where one entry is deny-listed no longer
  // discards every already-validated entry behind one generic 422. When every entry fails the
  // request still reports a rejection (rather than "success with zero selections") to preserve
  // the existing all-or-nothing fail-closed behaviour for empty results.
  const { selections, firstRejection, rejectedSelectionCount } = await validateSelections(
    adapterResult.paths,
    kind,
    deps,
    correlationId,
  );
  // Recorded before the all-rejected 422 below, so a dialog the person finished always leaves its
  // result and focus on the log.
  emitSelectionProjected(
    activityLog,
    correlationId,
    {
      mode: request.mode,
      result: "picked",
      selectionCount: selections.length,
      directorySelectionCount: selections.filter((entry) => entry.kind === "directory").length,
      rejectedSelectionCount,
    },
    helperEvidenceOf(adapterResult),
  );
  if (selections.length === 0) {
    throw firstRejection ?? new SelectionRejection("invalid");
  }
  return {
    cancelled: false,
    selections,
    rejectedSelectionCount,
    partial: rejectedSelectionCount > 0,
  };
}

function emitAdapterDiagnostic(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: NativeFileDialogAdapterError,
): void {
  // Operator record only: the AdapterError message is content-free by construction (exit codes and
  // byte counts), and the redactor guards against future drift. Nothing reaches the browser body.
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId: ctx.correlationId ?? UNKNOWN_CORRELATION_ID,
      operation: "POST /api/native-file-dialog/open",
      source: "native-file-dialog",
      error,
      redact: (message) => String(deps.redactor(message)),
    }),
  );
}

function mapAdapterError(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  error: NativeFileDialogAdapterError,
): RouteResult {
  emitAdapterDiagnostic(ctx, deps, error);
  if (error.reason === "unsupported") {
    return dialogError(
      501,
      "NATIVE_DIALOG_UNSUPPORTED",
      "Native dialogs are not supported on this platform.",
      ctx.correlationId,
    );
  }
  if (error.reason === "timeout") {
    return dialogError(
      504,
      "NATIVE_DIALOG_TIMEOUT",
      "The native dialog timed out and was closed.",
      ctx.correlationId,
    );
  }
  return dialogError(
    502,
    "NATIVE_DIALOG_FAILED",
    "The native dialog could not be opened.",
    ctx.correlationId,
  );
}

const CANCELLED_RESPONSE: NativeFileDialogResponse = {
  cancelled: true,
  selections: [],
  rejectedSelectionCount: 0,
  partial: false,
};

async function openAndProject(
  ctx: RouteContext,
  deps: UiHandlerDeps & { readonly activityLog?: ServerLogSink | undefined },
  request: NativeFileDialogRequest,
  adapter: NativeFileDialogAdapter,
  routeStart: number,
  isDisconnected: () => boolean,
): Promise<RouteResult> {
  const defaultPath = await normalizeDefaultPath(request.defaultPath);
  const adapterRequest: NativeFileDialogRequest = {
    mode: request.mode,
    ...(request.title !== undefined ? { title: request.title } : {}),
    ...(defaultPath !== undefined ? { defaultPath } : {}),
    ...(request.filters !== undefined ? { filters: request.filters } : {}),
  };
  // #2906 round 2: default-path normalization above is an `await` -- the one other yield point,
  // besides the request-body read latched the same way by the caller, between the disconnect
  // listener being armed and adapter.open() actually starting. `cancelTarget?.cancel()` alone
  // cannot observe either window: it is either still undefined (body read) or, even once assigned,
  // `cancellableAdapter` has not created ITS OWN internal AbortController yet (open() hasn't run),
  // so cancel() would be a no-op against it. Checking the latched flag here refuses to start the
  // platform dialog process at all for a client that is already gone, in both windows.
  if (isDisconnected()) return { status: 200, body: CANCELLED_RESPONSE };
  try {
    const adapterResult = await adapter.open(adapterRequest, routeStart);
    if (adapterResult.cancelled) {
      emitSelectionProjected(
        deps.activityLog ?? processServerLogSink(),
        ctx.correlationId,
        cancelledSettlement(request.mode),
        helperEvidenceOf(adapterResult),
      );
      return { status: 200, body: CANCELLED_RESPONSE };
    }
    return {
      status: 200,
      body: await projectSelections(request, adapterResult, deps, ctx.correlationId),
    };
  } catch (error) {
    if (error instanceof NativeFileDialogAdapterError) return mapAdapterError(ctx, deps, error);
    if (error instanceof SelectionRejection) {
      return dialogError(422, error.code, error.message, ctx.correlationId);
    }
    throw error;
  }
}

type OpenGate =
  | {
      readonly ok: true;
      readonly adapter: NativeFileDialogAdapter;
      readonly state: NativeFileDialogRouteState;
    }
  | { readonly ok: false; readonly result: RouteResult };

// An injected test adapter counts as supported regardless of the host platform.
function resolveAdapter(
  options: NativeFileDialogRouteOptions | undefined,
): NativeFileDialogAdapter | undefined {
  if (options?.adapter !== undefined) return options.adapter;
  const platform = options?.platform ?? process.platform;
  return nativeFileDialogSupported(platform) ? createNativeFileDialogAdapter(platform) : undefined;
}

// The modes the host can open. An injected test adapter opens every mode unless the test also names
// a supported platform, so that platform's refusal stays testable without spawning anything.
function openableModes(
  options: NativeFileDialogRouteOptions | undefined,
): readonly NativeFileDialogMode[] {
  const platform = options?.platform ?? process.platform;
  const injected = options?.adapter !== undefined;
  if (injected && (options.platform === undefined || !nativeFileDialogSupported(platform))) {
    return NATIVE_FILE_DIALOG_MODES;
  }
  return nativeFileDialogModes(platform);
}

// Platform-support and single-flight gate, evaluated BEFORE any adapter work. A mode the platform
// has no dialog for (the combined files-and-folders pick on Windows) is unsupported, never spawned.
function gateOpen(
  ctx: RouteContext,
  options: NativeFileDialogRouteOptions | undefined,
  mode: NativeFileDialogMode,
): OpenGate {
  const adapter = resolveAdapter(options);
  if (adapter === undefined || !openableModes(options).includes(mode)) {
    return {
      ok: false,
      result: dialogError(
        501,
        "NATIVE_DIALOG_UNSUPPORTED",
        "Native dialogs are not supported on this platform.",
        ctx.correlationId,
      ),
    };
  }
  const state = options?.state ?? defaultRouteState;
  if (state.active) {
    return {
      ok: false,
      result: dialogError(
        409,
        "NATIVE_DIALOG_ALREADY_OPEN",
        "A native dialog is already open.",
        ctx.correlationId,
      ),
    };
  }
  return { ok: true, adapter, state };
}

export async function handleNativeFileDialogOpen(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const routeStart = Date.now();
  // KEIKO-0599 / #2906: registered BEFORE any body consumption, and on both the request's
  // 'aborted' and the response's own 'close' -- 'aborted' fires only for a premature BODY
  // termination (so a listener attached after readJsonObject has already consumed the body can
  // never see it at all), while a client that disconnects once the body is long since read and
  // the dialog is genuinely open (the common case: a slow interactive pick, then the tab closes)
  // fires only 'close', never 'aborted'. Nothing in this handler ever writes ctx.res itself (the
  // caller does, from the returned RouteResult, once this promise settles), so a 'close' observed
  // while we are still running can only mean the underlying connection was torn down early.
  // #2906 round 2: `cancelTarget?.cancel()` alone is NOT a safe no-op during body reading or gate
  // admission -- it silently drops the signal instead of merely having nothing to do yet, because
  // (a) `cancelTarget` is undefined so the optional call never fires at all, and (b) even once it
  // is assigned, cancel() targets `cancellableAdapter`'s per-open() AbortController, which does not
  // exist until adapter.open() itself runs. `disconnected` is latched independently of
  // `cancelTarget` so openAndProject can refuse to start the adapter at all once the client is
  // already gone, regardless of which of those two windows the disconnect landed in.
  let cancelTarget: NativeFileDialogAdapter | undefined;
  let disconnected = false;
  const onDisconnect = (): void => {
    disconnected = true;
    cancelTarget?.cancel();
  };
  ctx.req.on("aborted", onDisconnect);
  ctx.res.on("close", onDisconnect);
  try {
    const body = await readJsonObject(ctx.req, MAX_NATIVE_FILE_DIALOG_BODY_BYTES);
    if (isRouteResult(body)) return body;
    const parsed = validateNativeFileDialogRequest(body);
    if (!parsed.ok) {
      return dialogError(400, "BAD_REQUEST", parsed.error, ctx.correlationId);
    }
    const gate = gateOpen(ctx, deps.nativeFileDialog, parsed.value.mode);
    if (!gate.ok) return gate.result;
    gate.state.active = true;
    cancelTarget = gate.adapter;
    // #2906: the single-flight lock is released ONLY here, once openAndProject's awaited
    // adapter.open() call has itself settled -- including the case where onDisconnect just fired
    // adapter.cancel() above. A real adapter's cancel() kills the underlying platform process,
    // which settles open() (as a rejection) promptly; an abandoned tab therefore no longer holds
    // the gate for the full 10-minute interaction timeout, AND the orphaned dialog process is
    // actually torn down instead of merely being forgotten about.
    try {
      return await openAndProject(
        ctx,
        deps,
        parsed.value,
        gate.adapter,
        routeStart,
        () => disconnected,
      );
    } finally {
      gate.state.active = false;
    }
  } finally {
    ctx.req.off("aborted", onDisconnect);
    ctx.res.off("close", onDisconnect);
  }
}

export function handleNativeFileDialogCapability(
  _ctx: RouteContext,
  deps: UiHandlerDeps,
): RouteResult {
  const options = deps.nativeFileDialog;
  const supported =
    options?.adapter !== undefined ||
    nativeFileDialogSupported(options?.platform ?? process.platform);
  const body: NativeFileDialogCapability = {
    supported,
    modes: supported ? openableModes(options) : [],
  };
  return { status: 200, body };
}

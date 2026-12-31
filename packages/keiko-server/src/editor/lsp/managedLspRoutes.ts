import type {
  ManagedLspControlMutation,
  ManagedLspControlResponse,
  ManagedLspControlResult,
  ManagedLspControlSnapshot,
  ManagedLspProcessHealthSnapshot,
} from "@oscharko-dev/keiko-contracts";
import {
  parseManagedLspControlRequest,
  parseManagedLspRevisionEtag,
} from "@oscharko-dev/keiko-contracts/runtime/managed-lsp-route";
import { resolveManagedLspActivation } from "@oscharko-dev/keiko-contracts/runtime/managed-lsp-activation";

import type { UiHandlerDeps } from "../../deps.js";
import {
  FilesError,
  readJsonObject,
  requestRootAccessResolver,
  resolveRequestRoot,
  runFilesHandler,
} from "../../files.js";
import { DENIED_MESSAGE } from "../../files-deny.js";
import { errorBody, type RouteContext, type RouteResult } from "../../routes.js";
import { listHostLspHealthSnapshotsForRoot } from "./hostLanguageOperation.js";
import { managedLspConfigurationDefaults } from "./managedLspConfigurationDefaults.js";
import {
  detectPythonConfigurationPrecedence,
  resolvePythonRuntimeIdentitySource,
} from "./providers/pythonProvider.js";

const MAX_CONTROL_BODY_BYTES = 64 * 1024;
const MAX_IDEMPOTENCY_KEY_CHARS = 128;

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRouteResult(value: unknown): value is RouteResult {
  return isRecord(value) && typeof value.status === "number" && "body" in value;
}

function singleHeader(ctx: RouteContext, name: "idempotency-key" | "if-match"): string | undefined {
  const value = ctx.req.headers[name];
  if (Array.isArray(value)) return value.length === 1 ? value[0] : undefined;
  return value;
}

function idempotencyKey(ctx: RouteContext): string | undefined {
  const value = singleHeader(ctx, "idempotency-key")?.trim();
  if (value === undefined || value.length === 0 || value.length > MAX_IDEMPOTENCY_KEY_CHARS) {
    return undefined;
  }
  return hasControlCharacter(value) ? undefined : value;
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.codePointAt(index);
    if (code !== undefined && (code <= 31 || code === 127)) return true;
  }
  return false;
}

function revisionPrecondition(ctx: RouteContext, expectedRevision: number): string | undefined {
  return parseManagedLspRevisionEtag(singleHeader(ctx, "if-match"), expectedRevision);
}

function resultToRoute(result: ManagedLspControlResult): RouteResult {
  if (result.kind === "ok") {
    return {
      status: 200,
      body: result,
      headers: { ETag: result.etag, "Cache-Control": "no-store" },
    };
  }
  if (result.kind === "denied") {
    return {
      status: 403,
      body: errorBody(
        "LSP_ACTIVATION_DENIED",
        "The language activation policy denied this request.",
      ),
      headers: { ETag: result.etag },
    };
  }
  if (result.kind === "conflict") {
    return {
      status: 412,
      body: errorBody(result.code, "The managed language settings revision is stale."),
      headers: { ETag: result.etag },
    };
  }
  if (result.kind === "idempotencyConflict") {
    return {
      status: 409,
      body: errorBody(result.code, "The idempotency key was already used for another request."),
      headers: { ETag: result.etag },
    };
  }
  if (result.kind === "invalid") {
    return {
      status: 400,
      body: errorBody(result.code, "The managed language request is invalid."),
    };
  }
  return {
    status: 503,
    body: errorBody(result.code, "Managed language settings are temporarily unavailable."),
  };
}

export async function handleGetManagedLspControl(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  if (deps.managedLspControl === undefined) {
    return {
      status: 503,
      body: errorBody("STATE_UNAVAILABLE", "Managed language settings are unavailable."),
    };
  }
  return runFilesHandler(async () => {
    const resolved = await resolveRequestRoot(ctx, deps, ctx.url.searchParams.get("root"));
    const resolveAccess = requestRootAccessResolver(ctx, deps, resolved);
    // Mirrors the PUT handler's second re-proof, and must stay AHEAD of the governed read the same
    // way that one stays ahead of mutate(): root admission above is a single point-in-time check,
    // and reading managed language settings is itself an effect on the resolved root. Re-prove
    // first, then run the read and every downstream lookup through the freshly proven capability
    // rather than the admission-time path string (#3347).
    const access = resolveAccess();
    if (access === undefined) throw new FilesError(403, "DENIED", DENIED_MESSAGE);
    const snapshot = await deps.managedLspControl?.read(access.canonicalRoot);
    if (snapshot === undefined) throw new Error("managed LSP control disappeared");
    const health = listHostLspHealthSnapshotsForRoot(access.canonicalRoot);
    const response = {
      ...snapshot,
      languages: projectManagedLspLiveLanguages(snapshot, health),
      configurationDefaults: managedLspConfigurationDefaults(snapshot.revision, snapshot.etag),
      health: currentManagedLspHealth(snapshot, health),
      providerMetadata: [
        {
          language: "python",
          configurationSource: detectPythonConfigurationPrecedence(access.canonicalRoot, access.fs),
          runtimeIdentitySource: pythonRuntimeIdentitySourceFor(snapshot),
        },
      ],
    } satisfies ManagedLspControlResponse;
    return {
      status: 200,
      body: response,
      headers: { ETag: snapshot.etag, "Cache-Control": "no-store" },
    };
  });
}

function pythonRuntimeIdentitySourceFor(
  snapshot: ManagedLspControlSnapshot,
): "venv" | "interpreter" {
  const configuration = snapshot.configurations.find((entry) => entry.language === "python");
  return configuration?.language === "python"
    ? resolvePythonRuntimeIdentitySource(configuration.settings)
    : "interpreter";
}

export function projectManagedLspLiveLanguages(
  snapshot: ManagedLspControlSnapshot,
  health: readonly ManagedLspProcessHealthSnapshot[],
): ManagedLspControlSnapshot["languages"] {
  return snapshot.languages.map((current) => liveLanguage(current, snapshot, health));
}

// A saved change disposes the running server, and its last sample can outlive it. While the restart
// is pending that sample describes nothing. Without a pending restart it stays: a disposal that
// could not confirm the process is gone keeps the entry, and the language must not look available.
export function currentManagedLspHealth(
  snapshot: ManagedLspControlSnapshot,
  health: readonly ManagedLspProcessHealthSnapshot[],
): readonly ManagedLspProcessHealthSnapshot[] {
  return health.filter(
    (entry) =>
      entry.status !== "DISPOSED" ||
      snapshot.settings.find((item) => item.language === entry.language)?.restartRequired !== true,
  );
}

function liveLanguage(
  current: ManagedLspControlSnapshot["languages"][number],
  snapshot: ManagedLspControlSnapshot,
  health: readonly ManagedLspProcessHealthSnapshot[],
): ManagedLspControlSnapshot["languages"][number] {
  if (!current.ok || !liveProjectableState(current.state)) return current;
  const runtime = currentManagedLspHealth(snapshot, health).find(
    (entry) => entry.language === current.language,
  );
  const settings = snapshot.settings.find((entry) => entry.language === current.language);
  const restartRequired = settings?.restartRequired ?? false;
  const restartAfterDisposal = restartRequired && runtime === undefined;
  return resolveManagedLspActivation({
    schemaVersion: "1",
    language: current.language,
    configurationRevision: current.configurationRevision,
    productSupport: "supported",
    deploymentPolicy: "allowed",
    provisioning: "provisioned",
    workspaceActivation: settings?.workspaceActivation === "enabled" ? "enabled" : "unset",
    legacyEnvironment: "unset",
    // An accepted configuration update intentionally disposes this pool entry. With no health
    // sample, preserve the persisted desired-state transition without fabricating capabilities;
    // the response's health array remains empty until the explicit restart starts a new process.
    negotiation: restartAfterDisposal ? "negotiated" : negotiationState(runtime),
    runtimeHealth: restartAfterDisposal ? "healthy" : runtimeHealth(runtime),
    restartRequired,
    // A projectable control status has already proven current server-owned trust. Restricted
    // statuses return above and therefore cannot be widened by this live-health projection.
    workspaceTrust: "trusted",
  });
}

function liveProjectableState(state: string): boolean {
  return ["available", "starting", "active", "degraded", "unhealthy", "restartRequired"].includes(
    state,
  );
}

function negotiationState(
  health: ManagedLspProcessHealthSnapshot | undefined,
): "notStarted" | "starting" | "negotiated" | "requiredCapabilityMissing" {
  if (health === undefined) return "notStarted";
  if (health.status === "STARTING" || health.status === "INITIALIZING") return "starting";
  if (health.status !== "READY") return "negotiated";
  return health.negotiatedOperations.length === 0 ? "requiredCapabilityMissing" : "negotiated";
}

function runtimeHealth(
  health: ManagedLspProcessHealthSnapshot | undefined,
): "unknown" | "healthy" | "degraded" | "unhealthy" {
  if (health === undefined || health.status === "STARTING" || health.status === "INITIALIZING") {
    return "unknown";
  }
  if (health.status === "READY") return health.failureCount > 0 ? "degraded" : "healthy";
  return ["CRASHED", "RESTART_THROTTLED", "INITIALIZE_TIMEOUT"].includes(health.status)
    ? "unhealthy"
    : "degraded";
}

export async function handlePutManagedLspControl(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  if (deps.managedLspControl === undefined) {
    return {
      status: 503,
      body: errorBody("STATE_UNAVAILABLE", "Managed language settings are unavailable."),
    };
  }
  const raw = await readJsonObject(ctx.req, MAX_CONTROL_BODY_BYTES);
  if (isRouteResult(raw)) return raw;
  const parsedBody = parseManagedLspControlRequest(raw);
  const body = parsedBody.ok ? parsedBody.value : undefined;
  const key = idempotencyKey(ctx);
  const expectedEtag =
    body === undefined ? undefined : revisionPrecondition(ctx, body.expectedRevision);
  if (body === undefined || key === undefined || expectedEtag === undefined) {
    return {
      status: 400,
      body: errorBody("INVALID_REQUEST", "The managed language request is invalid."),
    };
  }
  return runFilesHandler(async () => {
    const resolved = await resolveRequestRoot(ctx, deps, body.root);
    const resolveAccess = requestRootAccessResolver(ctx, deps, resolved);
    const mutation: ManagedLspControlMutation = {
      ...body,
      root: resolved.realRoot,
      expectedEtag,
      idempotencyKey: key,
      actorClass: "localHuman",
    };
    // Mirrors the GET handler's second re-proof: root admission above is a single point-in-time
    // check, but this mutation can run after a long-lived client interaction. Re-prove authority
    // immediately before the effectful mutate() call so a revoked/rotated root cannot mutate
    // managed language settings on stale capability.
    if (resolveAccess() === undefined) throw new FilesError(403, "DENIED", DENIED_MESSAGE);
    const result = await deps.managedLspControl?.mutate(mutation);
    return result === undefined
      ? {
          status: 503,
          body: errorBody("STATE_UNAVAILABLE", "Managed language settings are unavailable."),
        }
      : resultToRoute(result);
  });
}

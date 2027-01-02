import {
  ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
  thrownActivityFields,
  activityStateLevel,
} from "./activity-line-fields.js";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, openSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { RegistryLoginNoticeKind, RegistryLoginObserver } from "@oscharko-dev/keiko-security";
import { FILE_MODE } from "@oscharko-dev/keiko-security/fs-hardening";
import { readJsonObject } from "./files.js";
import { errorBody } from "./route-error.js";
import { newCorrelationId } from "./correlation.js";
import { processServerLogSink } from "./process-log-sink.js";
import type { RouteContext, RouteResult } from "./routes.js";

const LOGIN_NOTICE = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "workspace.registry-login",
  category: "security",
  owner: "keiko-server",
  emitter: "registry-login-notice.observe",
  fields: {
    kind: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["internal-http", "https-required", "storage-unavailable"],
    },
    failureKind: { type: "string", dataClass: "error-kind", required: false, maxLength: 64 },
    ...ACTIVITY_FAILURE_DIAGNOSTIC_FIELDS,
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  diagnosticWhen: [{ field: "kind", values: ["storage-unavailable"] }],
  failureClasses: ["workspace-registry-login"],
  proofIds: ["workspace.registry-login.line"],
  releaseImpact: "patch",
});

export interface RegistryNoticeSource {
  readonly uiDbPath?: string | undefined;
  readonly activityLog?: ServerLogSink | undefined;
}

function recordRegistryLogin(
  deps: RegistryNoticeSource,
  kind: RegistryLoginNoticeKind | "storage-unavailable",
  correlationId: string,
  error?: unknown,
): void {
  (deps.activityLog ?? processServerLogSink()).write(
    activityLogEvent(
      LOGIN_NOTICE,
      { correlationId, ...activityStateLevel(kind === "storage-unavailable" ? "failed" : "ok") },
      { kind, ...thrownActivityFields(error), completeness: "complete", loss: "none" },
    ),
  );
}

interface Delivery {
  readonly kind: RegistryLoginNoticeKind;
  readonly id: string;
  readonly marker: string | undefined;
  claimed?: number;
}

interface Notices {
  readonly pending: Map<string, Delivery>;
  readonly seen: Set<string>;
}

const installations = new Map<string, Notices>();

function queueFor(path: string): Notices {
  const prior = installations.get(path);
  if (prior !== undefined) return prior;
  const notices: Notices = { pending: new Map(), seen: new Set() };
  installations.set(path, notices);
  return notices;
}

function markerFor(database: string, digest: string): string | undefined {
  if (database === ":memory:") return undefined;
  return join(dirname(database), `registry-login-${digest}.seen`);
}

export function registryLoginObserver(
  deps: RegistryNoticeSource,
  base: string,
  correlationId = newCorrelationId(),
): RegistryLoginObserver {
  const installation = deps.uiDbPath;
  const url = new URL(base);
  const digest = createHash("sha256")
    .update(url.origin + url.pathname)
    .digest("hex");
  const marker = installation === undefined ? undefined : markerFor(installation, digest);
  return (kind): void => {
    if (installation === undefined) {
      recordRegistryLogin(deps, kind, correlationId);
      return;
    }
    const queue = queueFor(installation);
    const key = kind === "https-required" ? kind : digest;
    if (queue.pending.has(key) || queue.seen.has(key)) return;
    if (kind === "internal-http" && marker !== undefined && existsSync(marker)) {
      queue.seen.add(key);
      return;
    }
    recordRegistryLogin(deps, kind, correlationId);
    queue.pending.set(key, { kind, id: randomUUID(), marker });
  };
}

function available(delivery: Delivery, now: number): boolean {
  return delivery.claimed === undefined || now - delivery.claimed >= 60_000;
}

// A closed window or lost reply releases its offer on the next health poll. The UI confirms
// after rendering. No host name, path or marker digest crosses the server boundary.
function offer(queue: Notices, refusalsOnly: boolean): Pick<Delivery, "kind" | "id"> | null {
  const now = Date.now();
  const urgent = queue.pending.get("https-required");
  if (urgent !== undefined && available(urgent, now)) {
    urgent.claimed = now;
    return { kind: urgent.kind, id: urgent.id };
  }
  for (const delivery of queue.pending.values()) {
    if (refusalsOnly && delivery.kind !== "https-required") return null;
    if (!available(delivery, now)) continue;
    delivery.claimed = now;
    return { kind: delivery.kind, id: delivery.id };
  }
  return null;
}

function remember(marker: string, deps: RegistryNoticeSource, correlationId: string): void {
  try {
    closeSync(openSync(marker, "wx", FILE_MODE));
  } catch (error) {
    if (!(
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "EEXIST"
    ))
      recordRegistryLogin(deps, "storage-unavailable", correlationId, error);
  }
}

function displayed(
  queue: Notices,
  id: string,
  deps: RegistryNoticeSource,
  ctx: RouteContext,
): void {
  for (const [key, delivery] of queue.pending) {
    if (delivery.id !== id || delivery.claimed === undefined) continue;
    queue.pending.delete(key);
    if (delivery.kind === "internal-http") queue.seen.add(key);
    if (delivery.kind === "internal-http" && delivery.marker !== undefined)
      remember(delivery.marker, deps, ctx.correlationId ?? newCorrelationId());
    return;
  }
}

export async function claimRegistryLoginNotice(
  ctx: RouteContext,
  deps: RegistryNoticeSource,
): Promise<RouteResult> {
  const body = await readJsonObject(ctx.req, 256);
  const queue = deps.uiDbPath === undefined ? undefined : installations.get(deps.uiDbPath);
  if ("status" in body && body.status === 413)
    return {
      status: 413,
      body: errorBody("PAYLOAD_TOO_LARGE", "Request body exceeds the allowed size."),
    };
  if ("status" in body) return invalidRequest();
  return handleNoticeRequest(body, queue, deps, ctx);
}

function invalidRequest(): RouteResult {
  return { status: 400, body: errorBody("BAD_REQUEST", "Invalid registry notice request.") };
}

function handleNoticeRequest(
  body: Readonly<Record<string, unknown>>,
  queue: Notices | undefined,
  deps: RegistryNoticeSource,
  ctx: RouteContext,
): RouteResult {
  let notice: ReturnType<typeof offer> = null;
  const count = Object.keys(body).length;
  const urgentOnly = count === 1 && body.refused === true;
  if (count === 0 || urgentOnly) {
    if (queue !== undefined) notice = offer(queue, urgentOnly);
  } else if (typeof body.shown === "string" && count === 1) {
    if (queue !== undefined) displayed(queue, body.shown, deps, ctx);
  } else return invalidRequest();
  return { status: 200, body: { notice }, headers: { "Cache-Control": "no-store" } };
}

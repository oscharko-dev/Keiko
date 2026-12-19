// MemoriaViva BFF route handlers (Issue #211 / Epic #204).
//
// These handlers wire the /api/memory/* routes to the three memory packages:
//   - @oscharko-dev/keiko-memory-vault   → persistence (list / get / update / delete)
//   - @oscharko-dev/keiko-memory-governance → pure operation builders (pin, archive, forget, correct)
//   - @oscharko-dev/keiko-memory-retrieval → only the standing-profile succession rule (#4228)
//
// ADR-0019 direction rule 6a: keiko-server may import memory-vault, memory-governance, and
// memory-retrieval. Rule 8: the browser tier (keiko-ui) imports only keiko-contracts types
// via the BFF wire — never the domain packages directly.
//
// CSRF is enforced for all state-changing methods (POST/PATCH/DELETE) by the server dispatch
// layer in server.ts — handlers do NOT need to re-check.
//
// Every response is redacted through `deps.redactor` before serialisation to honour D9.

import { liveCodingSessionKeeps } from "./memory-live-coding-session.js";
import type {
  MemoryWindowClearPreviewWire,
  PersonalMemoryProfileEntryWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import type { IncomingMessage } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import {
  createMemoryVault,
  MEMORY_CENTER_PAGE_LIMIT,
  MEMORY_CENTER_FORGETTER_SURFACE,
  MEMORY_CHAT_STATEMENT_FORGETTER_SURFACE,
  MemoryStorageError,
  MemoryStoragePreconditionError,
  MemoryStorageValidationError,
  type MemoryCenterPage,
  type MemoryTombstone,
  type MemoryTombstoneLedgerCursor,
  type MemoryVaultStore,
} from "@oscharko-dev/keiko-memory-vault";
import {
  GovernanceError,
  buildForgetOperations,
  buildPinOperation,
  buildUnpinOperation,
  selectMemoriesForForget,
  type ForgetSelector,
} from "@oscharko-dev/keiko-memory-governance";
import type {
  MemoryConversationId,
  MemoryForgetReason,
  MemoryId,
  MemoryRecord,
  MemoryReviewerId,
  MemoryScope,
  MemoryScopeKind,
  MemorySensitivity,
  MemoryStatus,
  MemoryType,
} from "@oscharko-dev/keiko-contracts";
import {
  CORRECTED_MEMORY_REASON,
  MEMORY_FORGET_REASON_EXPLICIT_USER_REQUEST,
  MEMORY_FORGET_REASON_USER_REQUEST,
  MEMORY_SCOPE_KINDS,
  MEMORY_STATUSES,
  MEMORY_TYPES,
  MEMORY_SENSITIVITIES,
  PROFILE_EXCLUDED_MEMORY_TAG,
  isMemoryRecord,
  isShortTechnicalMemoryName,
  personMemoryTags,
  type MemoryStructuredPayload,
  validateMemoryScope,
} from "@oscharko-dev/keiko-contracts/runtime/memory";
import { currentAuditRedactString, type UiHandlerDeps } from "./deps.js";
import type { ApiError, RouteContext, RouteResult } from "./routes.js";
import { errorBody } from "./routes.js";
import { assertMemoryAuditWritable, recordMemoryAudit } from "./memory-audit-handler.js";
import {
  MemoryCaptureProjectionReadError,
  projectMemoryCaptureDecisions,
  replayMemoryCaptureAuditLedger,
  type MemoryCaptureDecision,
} from "./memory-capture-projection.js";
import {
  embedAndStoreMemory,
  embedMemoryText,
  refreshMemoryEmbeddingAfterBodyEdit,
} from "./memory-embedding.js";
import { supersedeMemoryFact } from "./memory-learned-facts.js";
import { readJsonRequestBodyOutcome, type JsonRequestBodyOutcome } from "./bounded-request-body.js";
import { processServerLogSink, processServerLogSinkFor } from "./process-log-sink.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { getServerLogger } from "./observability/index.js";
import { PRIVATE_MEMORY_SCOPE } from "./memory-conversation-context.js";
import { readStandingProfileForUser } from "./memory-profile.js";
import { earlierValues, hasStoredSuccessor } from "./memory-lineage.js";
import { logExplicitMemoryForget } from "./memory-explicit-statement-log.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const MAX_MEMORY_BODY_BYTES = 64_000;
const DEFAULT_REVIEWER_ID = "local-operator" as MemoryReviewerId;
const MAX_LIST_LIMIT = MEMORY_CENTER_PAGE_LIMIT;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_QUERY_CHARS = 200;
const MAX_RECENT_SINCE_CHARS = 13;
const MAX_MEMORY_EXCERPT_CHARS = 240;
const MAX_TOMBSTONE_CURSOR_CHARS = 1_024;
const MAX_TOMBSTONE_ID_CHARS = 200;
const MAX_MEMORY_EDIT_ATTEMPTS = 3;
const MEMORY_EDIT_FAILURE_STATUS: Partial<Record<MemoryStorageError["code"], number>> = {
  "not-found": 404,
  "precondition-failed": 409,
};

const MEMORY_VAULT_RECORDS_SELECTED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "memory.vault.records.selected",
  category: "memory",
  owner: "keiko-server",
  emitter: "memory-handlers.logVaultRecordSelection",
  fields: {
    selection: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["list", "review-queue", "clear-preview"],
    },
    decodedCount: { type: "integer", dataClass: "count", required: true },
    selectedCount: { type: "integer", dataClass: "count", required: true },
    metadataMatchCount: { type: "integer", dataClass: "count", required: false },
    listDecodedCount: { type: "integer", dataClass: "count", required: false },
    profileDecodedCount: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-vault-selection"],
  proofIds: ["memory.vault.records.selected.line"],
  releaseImpact: "patch",
});

interface VaultSelectionCounts {
  readonly metadataMatchCount: number;
  readonly listDecodedCount: number;
  readonly profileDecodedCount: number;
  readonly selectedCount: number;
}

function logVaultRecordSelection(
  ctx: RouteContext,
  selection: "list" | "clear-preview",
  counts: VaultSelectionCounts,
): void {
  getServerLogger().debug(() =>
    activityLogEvent(
      MEMORY_VAULT_RECORDS_SELECTED,
      { correlationId: handlerCorrelationId(ctx) },
      { selection, decodedCount: counts.listDecodedCount + counts.profileDecodedCount, ...counts },
    ),
  );
}

const MEMORY_EDIT_SETTLED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "memory.edit.settled",
  category: "memory",
  owner: "keiko-server",
  emitter: "memory-handlers.logMemoryEditSettlement",
  fields: {
    attemptCount: { type: "integer", dataClass: "count", required: true },
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["updated", "not-found", "conflict"],
    },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["memory-edit-conflict"],
  proofIds: ["memory.edit.settled.line"],
  releaseImpact: "patch",
});

function logMemoryEditSettlement(
  ctx: RouteContext,
  attemptCount: number,
  outcome: "updated" | "not-found" | "conflict",
): void {
  getServerLogger().info(() =>
    activityLogEvent(
      MEMORY_EDIT_SETTLED,
      { correlationId: handlerCorrelationId(ctx) },
      { attemptCount, outcome },
    ),
  );
}

// ─── Type guards / helpers ─────────────────────────────────────────────────────

// Sanitise GovernanceError into a code-keyed safe response body. GovernanceError.message
// is composed as `GovernanceError(${code}): ${detail}` and can embed memory UUIDs from
// the inner detail string; the public surface should only expose the stable enum `code`.
function governanceErrorBody(err: GovernanceError): ApiError {
  return errorBody("GOVERNANCE_ERROR", `Governance constraint violated (${err.code}).`);
}

// Operator diagnostic for a memory-handler failure that is about to become an opaque 500 (or a
// 404/409 whose cause is still worth tracing). Mirrors `reportProjectTrustGrantFailure`
// (store-handlers.ts) and `reportRetentionPolicyFailure` (memory-maintenance-handlers.ts): the raw
// error stays server-side (`serverDiagnosticFromError` extracts only its content-free class/code),
// and the SAME `deps.redactor` closure the response body already goes through is reused so the
// diagnostic can never be less redacted than the client-facing response it accompanies.
// `RouteContext.correlationId` is optional so existing `RouteContext` test literals keep compiling
// (routes.ts); every failure-reporting call site below needs a concrete id to key its diagnostic
// on, so this is the ONE place the `?? randomUUID()` fallback is written — isolating it in its own
// function (rather than inlining `ctx.correlationId ?? randomUUID()` at each call site) keeps that
// nullish-coalescing branch out of every handler's own cyclomatic-complexity count.
function handlerCorrelationId(ctx: RouteContext): string {
  return ctx.correlationId ?? randomUUID();
}

function reportMemoryHandlerFailure(
  deps: UiHandlerDeps,
  correlationId: string,
  operation: string,
  source: string,
  error: unknown,
): void {
  emitServerDiagnostic(
    deps.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation,
      source,
      error,
      redact: (message: string): string => {
        const redacted = deps.redactor(message);
        return typeof redacted === "string" ? redacted : "[REDACTED]";
      },
    }),
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMemoryScopeKind(value: unknown): value is MemoryScopeKind {
  return typeof value === "string" && (MEMORY_SCOPE_KINDS as readonly string[]).includes(value);
}

function isMemoryStatus(value: unknown): value is MemoryStatus {
  return typeof value === "string" && (MEMORY_STATUSES as readonly string[]).includes(value);
}

function isMemoryType(value: unknown): value is MemoryType {
  return typeof value === "string" && (MEMORY_TYPES as readonly string[]).includes(value);
}

function isMemorySensitivity(value: unknown): value is MemorySensitivity {
  return typeof value === "string" && (MEMORY_SENSITIVITIES as readonly string[]).includes(value);
}

function isScopeKindArray(value: unknown): value is MemoryScopeKind[] {
  return Array.isArray(value) && value.every(isMemoryScopeKind);
}

function isStatusArray(value: unknown): value is MemoryStatus[] {
  return Array.isArray(value) && value.every(isMemoryStatus);
}

function isTypeArray(value: unknown): value is MemoryType[] {
  return Array.isArray(value) && value.every(isMemoryType);
}

function isSensitivityArray(value: unknown): value is MemorySensitivity[] {
  return Array.isArray(value) && value.every(isMemorySensitivity);
}

function parseIntQuery(raw: string | null, defaultValue: number, max: number): number {
  if (raw === null) return defaultValue;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 1) return defaultValue;
  return Math.min(n, max);
}

function invalidTombstoneCursorResult(): RouteResult {
  return { status: 400, body: errorBody("BAD_REQUEST", "Tombstone cursor is invalid.") };
}

function isBoundedCursorString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

interface TombstoneRouteCursor extends MemoryTombstoneLedgerCursor {
  readonly scopeDigest: string;
}

function isTombstoneCursorRecord(value: unknown): value is TombstoneRouteCursor {
  if (!isRecord(value)) return false;
  if (!Number.isSafeInteger(value.forgottenAt) || (value.forgottenAt as number) < 0) return false;
  return (
    isBoundedCursorString(value.id, MAX_TOMBSTONE_ID_CHARS) &&
    typeof value.scopeDigest === "string" &&
    /^[0-9a-f]{64}$/u.test(value.scopeDigest)
  );
}

function parseTombstoneCursor(
  raw: string | null,
  scopeDigest: string,
): MemoryTombstoneLedgerCursor | RouteResult | undefined {
  if (raw === null) return undefined;
  if (raw.length === 0 || raw.length > MAX_TOMBSTONE_CURSOR_CHARS || !/^[\w-]+$/u.test(raw)) {
    return invalidTombstoneCursorResult();
  }
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as unknown;
    if (!isTombstoneCursorRecord(parsed) || parsed.scopeDigest !== scopeDigest) {
      return invalidTombstoneCursorResult();
    }
    return { forgottenAt: parsed.forgottenAt, id: parsed.id };
  } catch {
    return invalidTombstoneCursorResult();
  }
}

function tombstoneCursor(tombstone: MemoryTombstone, scopeDigest: string): string {
  const cursor: TombstoneRouteCursor = {
    forgottenAt: tombstone.forgottenAt,
    id: tombstone.id,
    scopeDigest,
  };
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

function splitComma(raw: string | null): string[] {
  if (raw === null || raw.trim().length === 0) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function parseScope(raw: unknown): MemoryScope | RouteResult {
  if (!isRecord(raw)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "selector.scope must be an object.") };
  }
  if (!validateMemoryScope(raw).ok) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "selector.scope must be a valid memory scope."),
    };
  }
  return raw as MemoryScope;
}

// ─── Body reading ──────────────────────────────────────────────────────────────
// Consolidated onto the shared bounded reader (#2902 w5-sse-counters) — the caps below are
// unchanged, only the ad hoc listener wiring is gone. The read-parse-validate wrapper itself is
// also consolidated (#2902 audit finding 3): `readJsonRequestBodyOutcome` (bounded-request-body.ts) is
// the one owner of "bounded read, then parse+validate as a JSON object", previously hand-rolled
// identically in this file, memory-conv-handlers.ts and memory-consolidation-handlers.ts.

function readJsonBody(
  req: IncomingMessage,
  correlationId?: string,
): Promise<JsonRequestBodyOutcome> {
  return readJsonRequestBodyOutcome(req, MAX_MEMORY_BODY_BYTES, correlationId);
}

function isRouteResult(v: unknown): v is RouteResult {
  return isRecord(v) && typeof v.status === "number";
}

// ─── Vault access ──────────────────────────────────────────────────────────────

// The memory vault is optional in UiHandlerDeps (tests that do not exercise memory routes
// do not need it). At runtime it is created lazily inside the BFF server process.
// Handlers resolve it here; if absent we return 503 so integration tests that run with a
// minimal deps fixture still get a predictable status code rather than a crash.

function resolveVault(deps: UiHandlerDeps): MemoryVaultStore | RouteResult {
  if (deps.memoryVault === undefined) {
    return {
      status: 503,
      body: errorBody("MEMORY_UNAVAILABLE", "Memory vault is not configured."),
    };
  }
  return deps.memoryVault;
}

// ─── Redaction helper ──────────────────────────────────────────────────────────

function redactMemory(deps: UiHandlerDeps, record: MemoryRecord): MemoryRecord {
  const redacted = deps.redactor(memoryWithChatTitle(deps, record));
  if (!isMemoryRecord(redacted)) {
    throw new TypeError("Memory redaction produced an invalid record shape.");
  }
  return redacted;
}

function memoryWithChatTitle(
  deps: UiHandlerDeps,
  record: MemoryRecord,
): MemoryRecord & { readonly sourceChatTitle?: string } {
  const id = record.provenance.sourceConversationId;
  const title = id === undefined ? undefined : deps.store.findChatById(id)?.title;
  return title === undefined ? record : { ...record, sourceChatTitle: title };
}

function refusedMemoryMutationResponse(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  reason: "not-found" | "revision-changed",
): RouteResult {
  const missing = reason === "not-found";
  const cause = missing
    ? new MemoryStorageError("not-found", "Saved memory is unavailable.")
    : new MemoryStoragePreconditionError("selection");
  reportMemoryHandlerFailure(
    deps,
    handlerCorrelationId(ctx),
    "memory.edit.response",
    "memory-handlers.currentMemoryMutationResponse",
    cause,
  );
  return missing
    ? { status: 404, body: errorBody("NOT_FOUND", "Memory not found.") }
    : changedMemoryResult();
}

/** Async post-write work can outlive the revision or its grant. Read again before disclosure. */
function currentMemoryMutationResponse(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  saved: MemoryRecord,
): MemoryRecord | RouteResult {
  const current = vault.getMemory(saved.id, deps.memoryAuthorization?.authorizedScopes());
  if (current === undefined) return refusedMemoryMutationResponse(ctx, deps, "not-found");
  if (
    current.updatedAt !== saved.updatedAt ||
    current.status !== saved.status ||
    scopeKey(current.scope) !== scopeKey(saved.scope)
  ) {
    return refusedMemoryMutationResponse(ctx, deps, "revision-changed");
  }
  return current;
}

function redactMemories(deps: UiHandlerDeps, records: readonly MemoryRecord[]): unknown {
  return deps.redactor(records.map((record) => memoryWithChatTitle(deps, record)));
}

// ─── Scope enumeration helper ──────────────────────────────────────────────────
interface ListAcrossScopesOptions {
  readonly scopeKinds?: readonly MemoryScopeKind[];
  readonly types?: readonly MemoryType[];
  readonly statuses?: readonly MemoryStatus[];
  readonly sensitivities?: readonly MemorySensitivity[];
}

function sortMemories(records: readonly MemoryRecord[]): readonly MemoryRecord[] {
  return [...records].sort((a, b) => {
    if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });
}

function normalizeListQuery(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const trimmed = raw.trim().slice(0, MAX_LIST_QUERY_CHARS);
  return trimmed.length === 0 ? undefined : trimmed.toLocaleLowerCase("und");
}

function memoryMatchesQuery(record: MemoryRecord, query: string | undefined): boolean {
  if (query === undefined) return true;
  const haystack = [
    record.body,
    ...personMemoryTags(record.tags),
    record.type,
    record.status,
    record.scope.kind,
    record.provenance.sensitivity,
  ]
    .join("\n")
    .toLocaleLowerCase("und");
  return haystack.includes(query);
}

function listMemoryCandidates(
  vault: MemoryVaultStore,
  options: ListAcrossScopesOptions,
  permittedScopes?: readonly MemoryScope[],
): readonly MemoryRecord[] {
  const scopes = (permittedScopes ?? vault.listMemoryScopes()).filter(
    (scope) =>
      options.scopeKinds === undefined ||
      options.scopeKinds.length === 0 ||
      options.scopeKinds.includes(scope.kind),
  );
  return vault.listMemoriesAcrossScopes(scopes, {
    ...(options.types !== undefined && options.types.length > 0 ? { type: options.types } : {}),
    ...(options.statuses !== undefined && options.statuses.length > 0
      ? { status: options.statuses }
      : {}),
    ...(options.sensitivities === undefined ? {} : { sensitivity: options.sensitivities }),
    includeExpired: true,
  });
}

// ─── Handler: GET /api/memory ─────────────────────────────────────────────────

interface LegacyListParams {
  readonly kind: "legacy";
  readonly scopeKinds: string[];
  readonly types: string[];
  readonly statuses: string[];
  readonly sensitivities: string[];
  readonly query?: string;
  readonly limit: number;
  readonly offset: number;
}

interface RecentListParams {
  readonly kind: "recent";
  readonly scopeKinds: string[];
  readonly since: number;
  readonly order: "asc" | "desc";
  readonly limit: number;
}

type ListParams = LegacyListParams | RecentListParams;

function parseLegacyListParams(ctx: RouteContext): LegacyListParams | RouteResult {
  const scopeKinds = splitComma(ctx.url.searchParams.get("scope"));
  const types = splitComma(ctx.url.searchParams.get("type"));
  const statuses = splitComma(ctx.url.searchParams.get("status"));
  const sensitivities = splitComma(ctx.url.searchParams.get("sensitivity"));
  const query = normalizeListQuery(ctx.url.searchParams.get("q"));

  if (scopeKinds.length > 0 && !isScopeKindArray(scopeKinds)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", `scope must be a comma-separated list of valid scope kinds.`),
    };
  }
  if (types.length > 0 && !isTypeArray(types)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", `type must be a comma-separated list of valid memory types.`),
    };
  }
  if (statuses.length > 0 && !isStatusArray(statuses)) {
    return {
      status: 400,
      body: errorBody(
        "BAD_REQUEST",
        `status must be a comma-separated list of valid memory statuses.`,
      ),
    };
  }
  if (sensitivities.length > 0 && !isSensitivityArray(sensitivities)) {
    return {
      status: 400,
      body: errorBody(
        "BAD_REQUEST",
        `sensitivity must be a comma-separated list of valid sensitivity values.`,
      ),
    };
  }

  return {
    kind: "legacy",
    scopeKinds,
    types,
    statuses,
    sensitivities,
    ...(query !== undefined ? { query } : {}),
    limit: parseIntQuery(ctx.url.searchParams.get("limit"), DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT),
    offset: parseIntQuery(ctx.url.searchParams.get("offset"), 0, Number.MAX_SAFE_INTEGER),
  };
}

function invalidSinceResult(): RouteResult {
  return {
    status: 400,
    body: errorBody("BAD_REQUEST", "since must be an epoch-millisecond timestamp."),
  };
}

function parseRecentSince(ctx: RouteContext): number | null | RouteResult {
  const values = ctx.url.searchParams.getAll("since");
  let result: number | null | RouteResult = null;
  if (values.length > 0) {
    const raw = values[0];
    if (
      values.length !== 1 ||
      raw === undefined ||
      raw.length === 0 ||
      raw.length > MAX_RECENT_SINCE_CHARS ||
      !/^\d+$/.test(raw)
    ) {
      result = invalidSinceResult();
    } else {
      const since = Number(raw);
      result = Number.isSafeInteger(since) ? since : invalidSinceResult();
    }
  }
  return result;
}

function parseRecentOrder(ctx: RouteContext): "asc" | "desc" | RouteResult {
  const values = ctx.url.searchParams.getAll("order");
  let result: "asc" | "desc" | RouteResult = "desc";
  if (values.length === 1 && (values[0] === "asc" || values[0] === "desc")) {
    result = values[0];
  } else if (values.length > 0) {
    result = {
      status: 400,
      body: errorBody("BAD_REQUEST", "order must be either asc or desc."),
    };
  }
  return result;
}

function hasUnsupportedRecentFilter(ctx: RouteContext): boolean {
  return ["type", "status", "sensitivity", "q", "offset"].some((key) =>
    ctx.url.searchParams.has(key),
  );
}

function parseRecentListParams(ctx: RouteContext, since: number): RecentListParams | RouteResult {
  if (hasUnsupportedRecentFilter(ctx)) {
    return {
      status: 400,
      body: errorBody(
        "BAD_REQUEST",
        "Recent capture mode supports only since, order, scope, and limit.",
      ),
    };
  }
  const scopeKinds = splitComma(ctx.url.searchParams.get("scope"));
  if (scopeKinds.length > 0 && !isScopeKindArray(scopeKinds)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "scope must contain valid memory scope kinds."),
    };
  }
  const order = parseRecentOrder(ctx);
  if (isRouteResult(order)) return order;
  return {
    kind: "recent",
    scopeKinds,
    since,
    order,
    limit: parseIntQuery(ctx.url.searchParams.get("limit"), DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT),
  };
}

function parseListParams(ctx: RouteContext): ListParams | RouteResult {
  const since = parseRecentSince(ctx);
  if (isRouteResult(since)) return since;
  if (since !== null) return parseRecentListParams(ctx, since);
  if (ctx.url.searchParams.has("order")) {
    return invalidSinceResult();
  }
  return parseLegacyListParams(ctx);
}

function listAuthorizedRecords(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[],
): readonly MemoryRecord[] {
  return vault.listMemoriesAcrossScopes(scopes, { includeExpired: true });
}

function governedExcerptMap(
  deps: UiHandlerDeps,
  records: readonly MemoryRecord[],
): ReadonlyMap<string, string> {
  const redacted = deps.redactor(records);
  if (!Array.isArray(redacted)) return new Map();
  const excerpts = new Map<string, string>();
  for (const value of redacted) {
    if (!isRecord(value) || typeof value.id !== "string" || typeof value.body !== "string")
      continue;
    excerpts.set(value.id, value.body.slice(0, MAX_MEMORY_EXCERPT_CHARS));
  }
  return excerpts;
}

function attachGovernedExcerpts(
  decisions: readonly MemoryCaptureDecision[],
  excerpts: ReadonlyMap<string, string>,
): readonly unknown[] {
  return decisions.map((decision) => {
    const excerpt = decision.memoryId === undefined ? undefined : excerpts.get(decision.memoryId);
    return excerpt === undefined ? decision : { ...decision, bodyExcerpt: excerpt };
  });
}

// Recent-captures pages only ever reference a handful of records; redacting the whole authorized
// vault before slicing to the page made this endpoint O(authorized vault size) on every request.
function recordsForPage(
  liveRecords: readonly MemoryRecord[],
  page: readonly MemoryCaptureDecision[],
): readonly MemoryRecord[] {
  const pageIds = new Set(
    page.flatMap((decision) => (decision.memoryId === undefined ? [] : [decision.memoryId])),
  );
  return liveRecords.filter((record) => pageIds.has(String(record.id)));
}

function handleRecentMemories(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  params: RecentListParams,
  personal: boolean,
): RouteResult {
  const authorized = (
    personal ? personalMemoryScopes(deps) : authorizedMemoryScopes(deps, vault)
  ).filter((scope) => params.scopeKinds.length === 0 || params.scopeKinds.includes(scope.kind));
  const liveRecords = listAuthorizedRecords(vault, authorized);
  const events = replayMemoryCaptureAuditLedger(deps.evidenceStore, params.since);
  const projected = projectMemoryCaptureDecisions(events, {
    since: params.since,
    order: params.order,
    authorizedScopes: authorized,
    liveRecords,
  });
  const page = projected.slice(0, params.limit);
  const captures = attachGovernedExcerpts(
    page,
    governedExcerptMap(deps, recordsForPage(liveRecords, page)),
  );
  return {
    status: 200,
    body: {
      captures,
      total: projected.length,
      limit: params.limit,
      since: params.since,
      order: params.order,
    },
  };
}

function personalMemoryScopes(deps: UiHandlerDeps): readonly MemoryScope[] {
  const grant = deps.memoryAuthorization;
  return grant === undefined || scopeAuthorized(PRIVATE_MEMORY_SCOPE, grant.authorizedScopes())
    ? [PRIVATE_MEMORY_SCOPE]
    : [];
}

interface MemoryWindowView {
  readonly scopes: readonly MemoryScope[];
  readonly profile: readonly PersonalMemoryProfileEntryWire[];
  readonly profileDecodedCount: number;
}

function windowScopes(deps: UiHandlerDeps, vault: MemoryVaultStore): readonly MemoryScope[] {
  const allowed = authorizedMemoryScopes(deps, vault).filter(
    (scope) => scope.kind !== "user" || scopeKey(scope) === scopeKey(PRIVATE_MEMORY_SCOPE),
  );
  return [...new Map(allowed.map((scope) => [scopeKey(scope), scope])).values()];
}

// The only non-private records in this window are held proposals. Apply this boundary before
// counting, paging or returning a record, and use the same selection for an acknowledged clear.
function windowRecord(record: Pick<MemoryRecord, "scope" | "status">): boolean {
  return record.scope.kind === "user" || record.status === "proposed";
}

function windowClearPreview(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
): MemoryWindowClearPreviewWire {
  const rows = windowScopes(deps, vault).flatMap((scope) => {
    const filter =
      scope.kind === "user"
        ? { includeExpired: true }
        : { includeExpired: true, status: ["proposed"] as const };
    return vault.listMemoryMetadataByScope(scope, filter);
  });
  const revisions = rows
    .filter((row) => row.status !== "forgotten")
    .map(({ id, scope, status, updatedAt }) =>
      JSON.stringify([id, scopeKey(scope), status, updatedAt]),
    )
    .sort(compareStrings);
  return {
    count: revisions.length,
    revision: createHash("sha256").update(JSON.stringify(revisions), "utf8").digest("hex"),
  };
}

function assertWindowClearRevision(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  expected: string,
): void {
  if (windowClearPreview(deps, vault).revision !== expected) {
    throw new MemoryStoragePreconditionError("selection");
  }
}

function personalMemoryView(deps: UiHandlerDeps, vault: MemoryVaultStore): MemoryWindowView {
  const scopes = windowScopes(deps, vault);
  const selected = scopeAuthorized(PRIVATE_MEMORY_SCOPE, scopes)
    ? readStandingProfileForUser(vault, PRIVATE_MEMORY_SCOPE.userId, Date.now())
    : undefined;
  return {
    scopes,
    profile: (selected?.profile.entries ?? []).map(({ id, text, pinned }) => ({
      memoryId: id,
      text,
      pinned,
    })),
    profileDecodedCount: selected?.decodedCount ?? 0,
  };
}

function listWindowCandidates(
  vault: MemoryVaultStore,
  options: ListAcrossScopesOptions,
  scopes: readonly MemoryScope[],
): readonly MemoryRecord[] {
  const personal = listMemoryCandidates(
    vault,
    options,
    scopes.filter((scope) => scope.kind === "user"),
  );
  const statuses = options.statuses ?? [];
  if (statuses.length > 0 && !statuses.includes("proposed")) return personal;
  const proposals = listMemoryCandidates(
    vault,
    { ...options, statuses: ["proposed"] },
    scopes.filter((scope) => scope.kind !== "user"),
  );
  return [...personal, ...proposals];
}

function readMemoryListPage(
  vault: MemoryVaultStore,
  params: LegacyListParams,
  scopes: readonly MemoryScope[] | undefined,
  view?: MemoryWindowView,
): MemoryCenterPage & Pick<VaultSelectionCounts, "metadataMatchCount" | "listDecodedCount"> {
  const { query, limit, offset } = params;
  const scopeKinds = params.scopeKinds as readonly MemoryScopeKind[];
  const type = params.types as readonly MemoryType[];
  const status = params.statuses as readonly MemoryStatus[];
  const sensitivity = params.sensitivities as readonly MemorySensitivity[];
  if (query === undefined) {
    const profileIds = new Set(view?.profile.map((entry) => entry.memoryId));
    const page = vault.listMemoryCenterPage({
      scopeKinds,
      type,
      status,
      sensitivity,
      limit,
      offset,
      ...(scopes === undefined ? {} : { scopes }),
      ...(view === undefined
        ? {}
        : {
            includeRecord: (record): boolean => windowRecord(record) && !profileIds.has(record.id),
          }),
    });
    return { ...page, metadataMatchCount: page.total, listDecodedCount: page.memories.length };
  }
  const filters = { scopeKinds, types: type, statuses: status, sensitivities: sensitivity };
  const candidates =
    view === undefined
      ? listMemoryCandidates(vault, filters, scopes)
      : listWindowCandidates(vault, filters, view.scopes);
  const matches = sortMemories(candidates.filter((record) => memoryMatchesQuery(record, query)));
  return {
    memories: matches.slice(offset, offset + limit),
    total: matches.length,
    metadataMatchCount: candidates.length,
    listDecodedCount: candidates.length,
  };
}

function handleLegacyMemories(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  params: LegacyListParams,
  personal: boolean,
): RouteResult {
  const view = personal ? personalMemoryView(deps, vault) : undefined;
  const scopes = view?.scopes ?? deps.memoryAuthorization?.authorizedScopes();
  const page = readMemoryListPage(vault, params, scopes, view);
  logVaultRecordSelection(ctx, "list", {
    metadataMatchCount: page.metadataMatchCount,
    listDecodedCount: page.listDecodedCount,
    profileDecodedCount: view?.profileDecodedCount ?? 0,
    selectedCount: page.memories.length,
  });
  return {
    status: 200,
    body: {
      memories: redactMemories(deps, page.memories),
      total: page.total,
      limit: params.limit,
      offset: params.offset,
      ...(view === undefined ? {} : { profile: deps.redactor(view.profile) }),
    },
  };
}

export function handleListMemories(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return vault;

  const params = parseListParams(ctx);
  if (isRouteResult(params)) return params;

  try {
    const personal = ctx.url.searchParams.get("view") === "personal";
    if (personal && ctx.url.searchParams.get("summary") === "clear") {
      const preview = windowClearPreview(deps, vault);
      logVaultRecordSelection(ctx, "clear-preview", {
        metadataMatchCount: preview.count,
        listDecodedCount: 0,
        profileDecodedCount: 0,
        selectedCount: 0,
      });
      return { status: 200, body: preview };
    }
    if (params.kind === "recent") return handleRecentMemories(deps, vault, params, personal);
    return handleLegacyMemories(ctx, deps, vault, params, personal);
  } catch (err) {
    const correlationId = handlerCorrelationId(ctx);
    if (err instanceof MemoryCaptureProjectionReadError) {
      reportMemoryHandlerFailure(
        deps,
        correlationId,
        "memory.list",
        "memory-handlers.handleListMemories",
        err,
      );
      return {
        status: 500,
        body: errorBody("MEMORY_AUDIT_UNAVAILABLE", "Recent memory history is unavailable."),
      };
    }
    if (err instanceof MemoryStorageError) {
      reportMemoryHandlerFailure(
        deps,
        correlationId,
        "memory.list",
        "memory-handlers.handleListMemories",
        err,
      );
      return { status: 500, body: errorBody("MEMORY_ERROR", "Failed to list memories.") };
    }
    throw err;
  }
}

function loadTombstonePage(
  vault: MemoryVaultStore,
  authorizedScopes: readonly MemoryScope[],
  limit: number,
  after: MemoryTombstoneLedgerCursor | undefined,
): ReturnType<MemoryVaultStore["listTombstonesPage"]> | RouteResult {
  try {
    return vault.listTombstonesPage(authorizedScopes, limit + 1, after);
  } catch (error) {
    if (after !== undefined && error instanceof MemoryStorageValidationError) {
      return invalidTombstoneCursorResult();
    }
    throw error;
  }
}

export function handleListMemoryTombstones(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return vault;
  if (deps.memoryAuthorization === undefined) {
    return {
      status: 403,
      body: errorBody(
        "MEMORY_AUTHORIZATION_REQUIRED",
        "Memory tombstone access requires an authorized caller.",
      ),
    };
  }
  const rawLimit = ctx.url.searchParams.get("limit");
  const limit = parseIntQuery(rawLimit, DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
  const authorizedScopes = authorizedMemoryScopes(deps, vault);
  const scopeDigest = authorizedScopeDigest(authorizedScopes);
  const after = parseTombstoneCursor(ctx.url.searchParams.get("cursor"), scopeDigest);
  if (isRouteResult(after)) return after;
  const page = loadTombstonePage(vault, authorizedScopes, limit, after);
  if (isRouteResult(page)) return page;
  const tombstones = page.tombstones.slice(0, limit);
  const last = tombstones.at(-1);
  const nextCursor =
    page.tombstones.length > limit && last !== undefined
      ? tombstoneCursor(last, scopeDigest)
      : null;
  const projection = tombstones.map((tombstone) => ({
    id: tombstone.id,
    memoryId: tombstone.memoryId,
    scopeKind: tombstone.scopeKind,
    scopeCoordinate: tombstone.scopeCoordinate,
    type: tombstone.type,
    forgottenAt: tombstone.forgottenAt,
    forgetterSurface: tombstone.forgetterSurface,
    reviewerId: tombstone.reviewerId,
    originalStatus: tombstone.originalStatus,
    reason: tombstone.reason,
  }));
  return {
    status: 200,
    body: {
      tombstones: deps.redactor(projection),
      total: page.total,
      limit,
      nextCursor,
    },
  };
}

// ─── Handler: GET /api/memory/:id ─────────────────────────────────────────────

export function handleGetMemory(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return vault;

  const { id } = ctx.params;
  if (id === undefined || id.length === 0) {
    return { status: 400, body: errorBody("BAD_REQUEST", "Memory id is required.") };
  }

  try {
    const record = vault.getMemory(id as MemoryId, deps.memoryAuthorization?.authorizedScopes());
    if (record === undefined) {
      return { status: 404, body: errorBody("NOT_FOUND", "Memory not found.") };
    }
    return { status: 200, body: { memory: redactMemory(deps, record) } };
  } catch (err) {
    if (err instanceof MemoryStorageError) {
      reportMemoryHandlerFailure(
        deps,
        handlerCorrelationId(ctx),
        "memory.get",
        "memory-handlers.handleGetMemory",
        err,
      );
      return { status: 500, body: errorBody("MEMORY_ERROR", "Failed to read memory.") };
    }
    throw err;
  }
}

// ─── Handler: PATCH /api/memory/:id ───────────────────────────────────────────

interface EditInput {
  readonly newBody: string | undefined;
  readonly expectedUpdatedAt: number | undefined;
  readonly expectedStatus: "accepted" | undefined;
  readonly tags: readonly string[] | undefined;
  readonly sensitivity: unknown;
  readonly technicalName: string | null | undefined;
}

function isOptionalEditBody(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === "string" && value.trim().length > 0);
}

function isOptionalEditRevision(value: unknown): value is number | undefined {
  return (
    value === undefined || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
  );
}

function isOptionalEditTags(value: unknown): value is readonly string[] | undefined {
  return (
    value === undefined || (Array.isArray(value) && value.every((tag) => typeof tag === "string"))
  );
}

function isOptionalAcceptedStatus(value: unknown): value is "accepted" | undefined {
  return value === undefined || value === "accepted";
}

function parseEditInput(
  raw: Record<string, unknown>,
  technicalName?: string | null,
): EditInput | RouteResult {
  const { body: newBody, tags, sensitivity, expectedUpdatedAt, expectedStatus } = raw;

  if ([newBody, tags, sensitivity, technicalName].every((field) => field === undefined)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "At least one memory edit field must be provided."),
    };
  }
  if (!isOptionalEditBody(newBody)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "body must be a non-empty string.") };
  }
  if (sensitivity !== undefined && !isMemorySensitivity(sensitivity)) {
    return {
      status: 400,
      body: errorBody(
        "BAD_REQUEST",
        `sensitivity must be one of: ${MEMORY_SENSITIVITIES.join(", ")}.`,
      ),
    };
  }
  if (!isOptionalEditTags(tags)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "tags must be an array of strings.") };
  }
  if (!isOptionalEditRevision(expectedUpdatedAt)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "expectedUpdatedAt must be a nonnegative safe integer."),
    };
  }
  if (!isOptionalAcceptedStatus(expectedStatus)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "expectedStatus must be accepted."),
    };
  }
  return {
    newBody,
    expectedUpdatedAt,
    expectedStatus,
    tags,
    sensitivity,
    technicalName,
  };
}

// A memory the person rewrote is their own statement: it no longer carries the words Keiko learned
// it from, so a later learned fact cannot replace it (ADR-0146 D4c).
function humanEditedProvenance(provenance: MemoryRecord["provenance"]): MemoryRecord["provenance"] {
  const { evidenceSpan, ...rest } = provenance;
  return evidenceSpan === undefined ? provenance : rest;
}

function editTechnicalName(
  payload: MemoryStructuredPayload | undefined,
  technicalName: string | null,
): MemoryStructuredPayload | undefined {
  if (technicalName !== null) {
    return payload === undefined
      ? { kind: "technical-name", technicalName }
      : { ...payload, technicalName };
  }
  if (payload === undefined || payload.kind === "technical-name") return undefined;
  const { technicalName: _removed, ...structuredData } = payload;
  return structuredData;
}

function buildEditPatch(input: EditInput, existing: MemoryRecord): Record<string, unknown> {
  const { newBody, tags, sensitivity, technicalName } = input;
  const patch: Record<string, unknown> = {};
  const bodyEdited = typeof newBody === "string" && newBody.trim().length > 0;
  if (bodyEdited) patch.body = newBody.trim();
  if (tags !== undefined) {
    // The person edits their own tags; Keiko's profile exclusion stays as it was (#4228).
    const own = personMemoryTags(tags);
    patch.tags = existing.tags.includes(PROFILE_EXCLUDED_MEMORY_TAG)
      ? [...own, PROFILE_EXCLUDED_MEMORY_TAG]
      : own;
  }
  const provenance = isMemorySensitivity(sensitivity)
    ? { ...existing.provenance, sensitivity }
    : existing.provenance;
  const settled = bodyEdited ? humanEditedProvenance(provenance) : provenance;
  if (settled !== existing.provenance) patch.provenance = settled;
  if (technicalName !== undefined)
    patch.payload = editTechnicalName(existing.payload, technicalName);
  return patch;
}

function memoryIdFromParams(ctx: RouteContext): MemoryId | RouteResult {
  const { id } = ctx.params;
  let result: MemoryId | RouteResult;
  if (id === undefined || id.length === 0) {
    result = { status: 400, body: errorBody("BAD_REQUEST", "Memory id is required.") };
  } else {
    result = id as MemoryId;
  }
  return result;
}

interface MemoryBodyRequest {
  readonly vault: MemoryVaultStore;
  readonly id: MemoryId;
  readonly body: Record<string, unknown>;
}

// The shared start of a mutation on one memory: the vault, the id from the route, the JSON body.
async function readMemoryBodyRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<MemoryBodyRequest | RouteResult> {
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return vault;
  const id = memoryIdFromParams(ctx);
  if (isRouteResult(id)) return id;
  const outcome = await readJsonBody(ctx.req, ctx.correlationId);
  if (outcome.kind === "rejected") return outcome.response;
  return { vault, id, body: outcome.value };
}

async function readEditRouteInput(ctx: RouteContext): Promise<EditInput | RouteResult> {
  const outcome = await readJsonBody(ctx.req, ctx.correlationId);
  if (outcome.kind === "rejected") return outcome.response;
  const { technicalName } = outcome.value;
  if (
    technicalName === undefined ||
    technicalName === null ||
    isShortTechnicalMemoryName(technicalName)
  )
    return parseEditInput(outcome.value, technicalName);
  return {
    status: 400,
    body: errorBody("BAD_REQUEST", "technicalName must be a short technical name or null."),
  };
}

function updateEditedMemory(
  vault: MemoryVaultStore,
  existing: MemoryRecord,
  input: EditInput,
): MemoryRecord {
  const [updated] = vault.updateMemories([
    {
      id: existing.id,
      patch: buildEditPatch(input, existing),
      nowMs: Date.now(),
      expectedUpdatedAt: input.expectedUpdatedAt ?? existing.updatedAt,
      ...(input.expectedStatus === undefined ? {} : { expectedStatus: input.expectedStatus }),
    },
  ]);
  if (updated === undefined) throw new TypeError("Memory edit produced no record.");
  return updated;
}

function logMemoryEditRefusal(ctx: RouteContext, attempt: number, error: unknown): void {
  if (error instanceof MemoryStoragePreconditionError) {
    logMemoryEditSettlement(ctx, attempt, "conflict");
  } else if (error instanceof MemoryStorageError && error.code === "not-found") {
    logMemoryEditSettlement(ctx, attempt, "not-found");
  }
}

function editCurrentMemoryVersion(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  id: MemoryId,
  input: EditInput,
): MemoryRecord | undefined {
  const attempts = input.expectedUpdatedAt === undefined ? MAX_MEMORY_EDIT_ATTEMPTS : 1;
  for (let attempt = 1; ; attempt += 1) {
    const existing = vault.getMemory(id, deps.memoryAuthorization?.authorizedScopes());
    if (existing === undefined) {
      logMemoryEditSettlement(ctx, attempt, "not-found");
      return undefined;
    }
    try {
      const updated = updateEditedMemory(vault, existing, input);
      logMemoryEditSettlement(ctx, attempt, "updated");
      return updated;
    } catch (error) {
      if (
        error instanceof MemoryStoragePreconditionError &&
        error.field === "updatedAt" &&
        attempt < attempts
      ) {
        continue;
      }
      logMemoryEditRefusal(ctx, attempt, error);
      throw error;
    }
  }
}

async function applyMemoryEdit(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  id: MemoryId,
  input: EditInput,
): Promise<RouteResult> {
  const updated = editCurrentMemoryVersion(ctx, deps, vault, id, input);
  if (updated === undefined) {
    return { status: 404, body: errorBody("NOT_FOUND", "Memory not found.") };
  }
  if (
    typeof input.newBody === "string" ||
    (input.sensitivity !== undefined && updated.provenance.sensitivity !== "public")
  ) {
    await refreshMemoryEmbeddingAfterBodyEdit(deps, vault, updated.id, updated.body);
  }
  const current = currentMemoryMutationResponse(ctx, deps, vault, updated);
  if (isRouteResult(current)) return current;
  return { status: 200, body: { memory: redactMemory(deps, current) } };
}

export async function handleEditMemory(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return vault;

  const id = memoryIdFromParams(ctx);
  if (isRouteResult(id)) return id;
  const input = await readEditRouteInput(ctx);
  if (isRouteResult(input)) return input;

  try {
    return await applyMemoryEdit(ctx, deps, vault, id, input);
  } catch (err) {
    if (err instanceof MemoryStoragePreconditionError && input.expectedStatus === "accepted") {
      return changedMemoryResult();
    }
    if (err instanceof MemoryStorageError) {
      reportMemoryHandlerFailure(
        deps,
        handlerCorrelationId(ctx),
        "memory.edit",
        "memory-handlers.handleEditMemory",
        err,
      );
      return {
        status: MEMORY_EDIT_FAILURE_STATUS[err.code] ?? 500,
        body: errorBody("MEMORY_ERROR", "Failed to update memory."),
      };
    }
    throw err;
  }
}

function correctedRecord(existing: MemoryRecord, input: EditInput, nowMs: number): MemoryRecord {
  const successor = {
    ...existing,
    ...buildEditPatch(input, existing),
    id: randomUUID() as MemoryId,
    createdAt: nowMs,
    updatedAt: nowMs,
    validity: { ...existing.validity, validFrom: Math.max(nowMs, existing.validity.validFrom) },
  };
  delete successor.payload;
  delete successor.staleReason;
  return successor;
}

function memoryCorrectionRefusal(
  ctx: RouteContext,
  existing: MemoryRecord,
  input: EditInput,
  nowMs: number,
): RouteResult | undefined {
  if (
    existing.status !== "accepted" ||
    (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== existing.updatedAt) ||
    (existing.validity.validUntil !== undefined && nowMs >= existing.validity.validUntil)
  ) {
    logMemoryEditSettlement(ctx, 1, "conflict");
    return changedMemoryResult();
  }
  if (typeof input.newBody !== "string" || input.newBody.trim() === existing.body.trim()) {
    return { status: 400, body: errorBody("BAD_REQUEST", "Enter a new wording for this memory.") };
  }
  return undefined;
}

async function commitMemoryCorrection(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  existing: MemoryRecord,
  input: EditInput,
): Promise<RouteResult> {
  const reason = CORRECTED_MEMORY_REASON;
  const nowMs = Math.max(Date.now(), existing.updatedAt + 1);
  const refusal = memoryCorrectionRefusal(ctx, existing, input, nowMs);
  if (refusal !== undefined) return refusal;
  const candidate = correctedRecord(existing, input, nowMs);
  const { record } = supersedeMemoryFact(
    vault,
    candidate,
    existing,
    {
      status: "accepted",
      updatedAt: input.expectedUpdatedAt ?? existing.updatedAt,
    },
    reason,
  );
  logMemoryEditSettlement(ctx, 1, "updated");
  recordMemoryAudit(
    { evidenceStore: deps.evidenceStore, redactString: currentAuditRedactString(deps) },
    {
      schemaVersion: "1",
      kind: "memory:superseded",
      eventId: randomUUID(),
      occurredAt: record.createdAt,
      initiatorSurface: "memory-center",
      summary: reason,
      oldMemoryId: existing.id,
      newMemoryId: record.id,
      scope: record.scope,
    },
  );
  await embedAndStoreMemory(deps, vault, record.id, record.body);
  const current = currentMemoryMutationResponse(ctx, deps, vault, record);
  if (isRouteResult(current)) return current;
  return {
    status: 201,
    body: { correction: redactMemory(deps, current), originalMemoryId: existing.id },
  };
}

export async function handleCorrectMemory(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const request = await readMemoryBodyRequest(ctx, deps);
  if (isRouteResult(request)) return request;
  const { vault, id, body } = request;
  const input = parseEditInput(body);
  if (isRouteResult(input)) return input;
  const existing = vault.getMemory(id);
  if (existing === undefined)
    return { status: 404, body: errorBody("NOT_FOUND", "Memory not found.") };
  if (!scopeAuthorized(existing.scope, authorizedMemoryScopes(deps, vault))) {
    return forbiddenMemoryScopeResult();
  }
  try {
    return await commitMemoryCorrection(ctx, deps, vault, existing, input);
  } catch (error) {
    if (error instanceof MemoryStoragePreconditionError)
      logMemoryEditSettlement(ctx, 1, "conflict");
    return memoryMutationErrorBody(
      deps,
      handlerCorrelationId(ctx),
      "memory.correct",
      error,
      "Failed to correct memory.",
    );
  }
}

// ─── Handlers: POST /api/memory/:id/pin and /unpin ────────────────────────────

function updateMemoryPin(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  id: MemoryId,
  pinned: boolean,
): RouteResult {
  const record = vault.getMemory(id, deps.memoryAuthorization?.authorizedScopes());
  if (record === undefined) {
    return { status: 404, body: errorBody("NOT_FOUND", "Memory not found.") };
  }
  const buildOperation = pinned ? buildPinOperation : buildUnpinOperation;
  buildOperation(record, { reviewerId: reviewerIdForMemoryMutation(deps), nowMs: Date.now() });
  // Unpinning takes the fact out of the standing profile until the person pins it again (#4228).
  const personTags = personMemoryTags(record.tags);
  const tags = pinned ? personTags : [...personTags, PROFILE_EXCLUDED_MEMORY_TAG];
  const updated = vault.updateMemory(id, { pinned, tags }, Date.now());
  return { status: 200, body: { memory: redactMemory(deps, updated) } };
}

function setMemoryPinned(ctx: RouteContext, deps: UiHandlerDeps, pinned: boolean): RouteResult {
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return vault;
  const id = memoryIdFromParams(ctx);
  if (isRouteResult(id)) return id;
  try {
    return updateMemoryPin(deps, vault, id, pinned);
  } catch (err) {
    if (err instanceof MemoryStoragePreconditionError) return changedMemoryResult();
    if (err instanceof GovernanceError) {
      return err.code === "idempotent-noop"
        ? changedMemoryResult()
        : { status: 400, body: governanceErrorBody(err) };
    }
    if (!(err instanceof MemoryStorageError)) throw err;
    const { operation, handler } = pinned
      ? { operation: "pin", handler: "handlePinMemory" }
      : { operation: "unpin", handler: "handleUnpinMemory" };
    reportMemoryHandlerFailure(
      deps,
      handlerCorrelationId(ctx),
      `memory.${operation}`,
      `memory-handlers.${handler}`,
      err,
    );
    return { status: 500, body: errorBody("MEMORY_ERROR", `Failed to ${operation} memory.`) };
  }
}

export function handlePinMemory(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  return setMemoryPinned(ctx, deps, true);
}

export function handleUnpinMemory(ctx: RouteContext, deps: UiHandlerDeps): RouteResult {
  return setMemoryPinned(ctx, deps, false);
}

// ─── Handler: POST /api/memory/:id/forget + POST /api/memory/forget ───────────
// The public destructive surfaces all use the same governed path:
//   1. require explicit acknowledgement,
//   2. let the governance selector protect pinned/forgotten records (the one exception is an entry
//      the person picked in the Memory window; see `ForgetCaller`),
//   3. delete with an audit tombstone.

interface DestructiveInput {
  readonly reason: MemoryForgetReason;
}

type RevisionedForgetSelector = ForgetSelector & { readonly expectedUpdatedAt?: number };
type MemoryWindowForgetSelector =
  | RevisionedForgetSelector
  | {
      readonly kind: "all-in-window";
      readonly expectedRevision: string;
    };

interface ForgetSelectionInput extends DestructiveInput {
  readonly selector: MemoryWindowForgetSelector;
}

function parseDestructiveInput(raw: Record<string, unknown>): DestructiveInput | RouteResult {
  if (raw.acknowledged !== true) {
    return {
      status: 400,
      body: errorBody(
        "BAD_REQUEST",
        "acknowledged must be true to confirm the destructive operation.",
      ),
    };
  }
  return { reason: MEMORY_FORGET_REASON_USER_REQUEST };
}

function parseByIdForgetSelector(raw: Record<string, unknown>): ForgetSelector | RouteResult {
  if (typeof raw.memoryId !== "string" || raw.memoryId.trim().length === 0) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "selector.memoryId must be a non-empty string."),
    };
  }
  return { kind: "by-id", memoryId: raw.memoryId as MemoryId };
}

function parseByScopeForgetSelector(raw: Record<string, unknown>): ForgetSelector | RouteResult {
  const scope = parseScope(raw.scope);
  if (isRouteResult(scope)) return scope;
  return { kind: "by-scope", scope };
}

function parseByTypeForgetSelector(raw: Record<string, unknown>): ForgetSelector | RouteResult {
  const scope = parseScope(raw.scope);
  if (isRouteResult(scope)) return scope;
  if (!isMemoryType(raw.type)) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "selector.type must be a valid memory type."),
    };
  }
  return { kind: "by-type", scope, type: raw.type };
}

function parseBySourceConversationForgetSelector(
  raw: Record<string, unknown>,
): ForgetSelector | RouteResult {
  const scope = parseScope(raw.scope);
  if (isRouteResult(scope)) return scope;
  if (
    typeof raw.sourceConversationId !== "string" ||
    raw.sourceConversationId.trim().length === 0
  ) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "selector.sourceConversationId must be a non-empty string."),
    };
  }
  return {
    kind: "by-source-conversation",
    scope,
    sourceConversationId: raw.sourceConversationId as MemoryConversationId,
  };
}

function parseByTimeWindowForgetSelector(
  raw: Record<string, unknown>,
): ForgetSelector | RouteResult {
  const scope = parseScope(raw.scope);
  if (isRouteResult(scope)) return scope;
  if (
    typeof raw.olderThanMs !== "number" ||
    !Number.isFinite(raw.olderThanMs) ||
    raw.olderThanMs < 0
  ) {
    return {
      status: 400,
      body: errorBody("BAD_REQUEST", "selector.olderThanMs must be a finite non-negative number."),
    };
  }
  return { kind: "by-time-window", scope, olderThanMs: raw.olderThanMs };
}

function parseForgetSelector(raw: unknown): ForgetSelector | RouteResult {
  if (!isRecord(raw)) {
    return { status: 400, body: errorBody("BAD_REQUEST", "selector must be an object.") };
  }
  switch (raw.kind) {
    case "by-id":
      return parseByIdForgetSelector(raw);
    case "by-scope":
      return parseByScopeForgetSelector(raw);
    case "by-type":
      return parseByTypeForgetSelector(raw);
    case "by-source-conversation":
      return parseBySourceConversationForgetSelector(raw);
    case "by-time-window":
      return parseByTimeWindowForgetSelector(raw);
    default:
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "selector.kind is not supported."),
      };
  }
}

function parseForgetSelectionInput(
  raw: Record<string, unknown>,
): ForgetSelectionInput | RouteResult {
  const destructive = parseDestructiveInput(raw);
  if (isRouteResult(destructive)) return destructive;
  if (isRecord(raw.selector) && raw.selector.kind === "all-in-window") {
    if (Object.keys(raw.selector).length !== 1) {
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "The whole-window selector takes no filters."),
      };
    }
    const expectedRevision = raw.expectedRevision;
    if (typeof expectedRevision !== "string" || !/^[a-f0-9]{64}$/u.test(expectedRevision)) {
      return {
        status: 400,
        body: errorBody("BAD_REQUEST", "The clear preview revision is required."),
      };
    }
    return { ...destructive, selector: { kind: "all-in-window", expectedRevision } };
  }
  const selector = parseForgetSelector(raw.selector);
  if (isRouteResult(selector)) return selector;
  return { ...destructive, selector };
}

function reviewerIdForMemoryMutation(deps: UiHandlerDeps): MemoryReviewerId {
  return deps.memoryAuthorization?.reviewerId ?? DEFAULT_REVIEWER_ID;
}

function authorizedMemoryScopes(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
): readonly MemoryScope[] {
  return deps.memoryAuthorization?.authorizedScopes() ?? vault.listMemoryScopes();
}

function authorizedScopeDigest(scopes: readonly MemoryScope[]): string {
  const keys = [...new Set(scopes.map(scopeKey))].sort((left, right) =>
    left.localeCompare(right, "en"),
  );
  return createHash("sha256").update(JSON.stringify(keys), "utf8").digest("hex");
}

function selectorScope(selector: MemoryWindowForgetSelector): MemoryScope | undefined {
  switch (selector.kind) {
    case "all-in-window":
    case "by-id":
      return undefined;
    case "by-scope":
    case "by-type":
    case "by-source-conversation":
    case "by-time-window":
      return selector.scope;
  }
}

function scopeAuthorized(scope: MemoryScope, authorizedScopes: readonly MemoryScope[]): boolean {
  const key = scopeKey(scope);
  return authorizedScopes.some((authorized) => scopeKey(authorized) === key);
}

function forbiddenMemoryScopeResult(): RouteResult {
  return {
    status: 403,
    body: errorBody(
      "MEMORY_SCOPE_FORBIDDEN",
      "The requested memory scope is not authorized for this caller.",
    ),
  };
}

function listForgetCandidates(
  vault: MemoryVaultStore,
  selector: ForgetSelector,
): readonly MemoryRecord[] | RouteResult {
  if (selector.kind === "by-id") {
    const record = vault.getMemory(selector.memoryId);
    if (record === undefined) {
      return { status: 404, body: errorBody("NOT_FOUND", "Memory not found.") };
    }
    return [record];
  }
  return sortMemories(vault.listMemoriesByScope(selector.scope, { includeExpired: true }));
}

// Who asks for a forget decides whether a pin protects the entry. Only the Memory window shows the
// person a row they pick and confirm, so only there does a by-id forget ignore the pin (#4214). In a
// Chat the id comes from words that matched a record or from what "das" refers to, which is a
// heuristic: the pin stays the person's protection against it (ADR-0146 D4b). The exemption is a
// property of the call site, never of the selector kind.
interface ForgetCaller {
  readonly forgetterSurface: string;
  readonly personPickedEntry: boolean;
}

const MEMORY_WINDOW_FORGET_CALLER: ForgetCaller = {
  forgetterSurface: MEMORY_CENTER_FORGETTER_SURFACE,
  personPickedEntry: true,
};

const CHAT_STATEMENT_FORGET_CALLER: ForgetCaller = {
  forgetterSurface: MEMORY_CHAT_STATEMENT_FORGETTER_SURFACE,
  personPickedEntry: false,
};

// A refused forget keeps the scope kind of what it reached, so its line on the Activity Log says
// where it stopped without reading the record a second time.
interface ForgetRefusal {
  readonly route: RouteResult;
  readonly scopeKind: MemoryScopeKind | undefined;
}

interface ForgetDone {
  readonly memoryIds: readonly MemoryId[];
  readonly scopeKind: MemoryScopeKind | undefined;
  /** Earlier values in another scope that the forget did not follow. */
  readonly crossScopeSkipped: number;
}

function isForgetRefusal(value: object): value is ForgetRefusal {
  return "route" in value;
}

// A fact and the earlier values it replaced are one fact (#4223): forgetting the newest value by id
// forgets every earlier value still stored in its scope, whatever its status now (a history row may
// have been archived or expired since), each with its own tombstone, so no earlier value can be
// learned again unattended. A history row picked on its own is forgotten alone. A pin that protects
// the newest value protects its history too, because nothing is selected then.
interface ForgetTargets {
  readonly records: readonly MemoryRecord[];
  readonly crossScopeSkipped: number;
}

function withEarlierValues(
  vault: MemoryVaultStore,
  selected: readonly MemoryRecord[],
  caller: ForgetCaller,
): ForgetTargets | RouteResult {
  const [record] = selected;
  if (record === undefined || record.status === "proposed")
    return { records: selected, crossScopeSkipped: 0 };
  const history = earlierValues(vault, record);
  if (hasStoredSuccessor(vault, record, history.records)) {
    return { records: selected, crossScopeSkipped: 0 };
  }
  if (!history.complete) {
    return {
      status: 409,
      body: errorBody(
        "MEMORY_LINEAGE_LIMIT",
        "The history of this memory is too long to forget in one step.",
      ),
    };
  }
  const keepPinned = !caller.personPickedEntry;
  return {
    records: [...selected, ...history.records.filter((earlier) => !(keepPinned && earlier.pinned))],
    crossScopeSkipped: history.crossScopeSkipped,
  };
}

interface ForgetCandidates {
  readonly records: readonly MemoryRecord[];
  readonly scopeKind: MemoryScopeKind | undefined;
}

function forgetLookupFailure(
  result: RouteResult,
  expectedUpdatedAt: number | undefined,
): RouteResult {
  return result.status === 404 && expectedUpdatedAt !== undefined ? changedMemoryResult() : result;
}

function hasExpectedForgetRevision(
  selector: RevisionedForgetSelector,
  record: MemoryRecord | undefined,
): boolean {
  return (
    selector.kind !== "by-id" ||
    selector.expectedUpdatedAt === undefined ||
    record?.updatedAt === selector.expectedUpdatedAt
  );
}

// The records a selector reaches, or why the caller may not forget them.
function authorizedForgetCandidates(
  vault: MemoryVaultStore,
  selector: RevisionedForgetSelector,
  authorizedScopes: readonly MemoryScope[],
): ForgetCandidates | ForgetRefusal {
  const requestedScope = selectorScope(selector);
  if (requestedScope !== undefined && !scopeAuthorized(requestedScope, authorizedScopes)) {
    return { route: forbiddenMemoryScopeResult(), scopeKind: requestedScope.kind };
  }
  const records = listForgetCandidates(vault, selector);
  if (isRouteResult(records)) {
    return {
      route: forgetLookupFailure(records, selector.expectedUpdatedAt),
      scopeKind: requestedScope?.kind,
    };
  }
  const scopeKind = requestedScope?.kind ?? records[0]?.scope.kind;
  if (records.some((record) => !scopeAuthorized(record.scope, authorizedScopes))) {
    return { route: forbiddenMemoryScopeResult(), scopeKind };
  }
  if (!hasExpectedForgetRevision(selector, records[0])) {
    return { route: changedMemoryResult(), scopeKind };
  }
  return { records, scopeKind };
}

function selectForgetTargets(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  selector: MemoryWindowForgetSelector,
  caller: ForgetCaller,
  nowMs: number,
): ForgetTargets | ForgetRefusal {
  if (selector.kind === "all-in-window") {
    const scopes = windowScopes(deps, vault);
    const records = listWindowCandidates(vault, {}, scopes).filter(
      (record) => record.status !== "forgotten",
    );
    return { records, crossScopeSkipped: 0 };
  }
  const found = authorizedForgetCandidates(vault, selector, authorizedMemoryScopes(deps, vault));
  if (isForgetRefusal(found)) return found;
  const { records, scopeKind } = found;
  // Pinning protects a fact from a sweep by scope or type and from a Chat's word match. An entry the
  // person picked in the Memory window is their own decision: it is forgotten pinned or not.
  const candidates = selectMemoriesForForget(records, selector, {
    nowMs,
    protectPinned: !(caller.personPickedEntry && selector.kind === "by-id"),
  });
  if (candidates.length === 0) {
    const none = errorBody("GOVERNANCE_ERROR", "No matching memories can be forgotten.");
    return { route: { status: 409, body: none }, scopeKind };
  }
  if (selector.kind !== "by-id") return { records: candidates, crossScopeSkipped: 0 };
  const targets = withEarlierValues(vault, candidates, caller);
  return isRouteResult(targets) ? { route: targets, scopeKind } : targets;
}

// A forget by id names its entry, in the Memory window by a pick and in a Chat by the person's own
// words, so that naming is the acknowledgement the governance layer demands for an archived record
// (the entry and its archived history). A sweep names no entry and acknowledges none.
function acknowledgedArchivedIds(
  acknowledged: boolean,
  targets: readonly MemoryRecord[],
): MemoryId[] {
  if (!acknowledged) return [];
  return targets.filter((record) => record.status === "archived").map((record) => record.id);
}

function deleteSelectedMemories(
  vault: MemoryVaultStore,
  targets: readonly MemoryRecord[],
  operations: ReturnType<typeof buildForgetOperations>,
  forgetterSurface: string,
  assertSelection?: () => void,
): void {
  // The vault keeps the chain whole: a forgotten history row's earlier values stay linked to the
  // newer ones, whichever selector removed it.
  const versions = new Map(
    targets.map(({ id, scope, status, updatedAt }) => [
      id,
      { expected: { scope, status, updatedAt } },
    ]),
  );
  vault.deleteMemories(
    operations.map((operation) => ({
      id: operation.memoryId,
      ...versions.get(operation.memoryId),
      options: {
        tombstone: true,
        reviewerId: operation.reviewerId,
        reason: operation.reason,
        forgetterSurface: forgetterSurface,
        nowMs: operation.forgottenAt,
      },
    })),
    assertSelection,
  );
}

function executeForgetSelection(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  selector: MemoryWindowForgetSelector,
  reason: MemoryForgetReason,
  caller: ForgetCaller,
): ForgetDone | ForgetRefusal {
  const nowMs = Date.now();
  const assertClear =
    selector.kind === "all-in-window"
      ? (): void => {
          assertWindowClearRevision(deps, vault, selector.expectedRevision);
        }
      : undefined;
  assertClear?.();
  const selected = selectForgetTargets(deps, vault, selector, caller, nowMs);
  if (isForgetRefusal(selected)) return selected;
  const { records: targets, crossScopeSkipped } = selected;
  const scopeKind = selector.kind === "all-in-window" ? undefined : targets[0]?.scope.kind;
  let operations: ReturnType<typeof buildForgetOperations>;
  try {
    operations = buildForgetOperations(
      targets,
      { reviewerId: reviewerIdForMemoryMutation(deps), nowMs },
      {
        reason,
        writeTombstone: true,
        acknowledgedArchivedMemoryIds: acknowledgedArchivedIds(
          selector.kind === "by-id" || selector.kind === "all-in-window",
          targets,
        ),
      },
    );
  } catch (error) {
    if (!(error instanceof GovernanceError)) throw error;
    return { route: { status: 400, body: governanceErrorBody(error) }, scopeKind };
  }
  deleteSelectedMemories(vault, targets, operations, caller.forgetterSurface, assertClear);
  return {
    memoryIds: operations.map((operation) => operation.memoryId),
    scopeKind,
    crossScopeSkipped,
  };
}

// What a thrown failure of a forget was: a governance refusal or a storage not-found is answered
// with 400 or 404 by the route, so it is `refused` or `not-found`; only a technical fault is
// `failed` (#4223).
function forgetFailureOutcome(error: unknown): "refused" | "not-found" | "failed" {
  if (error instanceof GovernanceError || error instanceof MemoryStoragePreconditionError)
    return "refused";
  if (error instanceof MemoryStorageError && error.code === "not-found") return "not-found";
  return "failed";
}

function forgetRouteOutcome(result: RouteResult): "not-found" | "refused" {
  return result.status === 404 ? "not-found" : "refused";
}

// A cross-scope edge the forget did not follow is recorded as a count, never silently.
function skippedField(done: ForgetDone): { readonly lineageSkippedCount?: number } {
  return done.crossScopeSkipped > 0 ? { lineageSkippedCount: done.crossScopeSkipped } : {};
}

// The counts of a forget that ended without forgetting anything.
const NOTHING_FORGOTTEN = {
  tombstoneWritten: false,
  forgottenCount: 0,
  tombstoneCount: 0,
} as const;

// A forget from the Memory window (Journal and Memory Center) through the one forget path, leaving
// its own body-free line on the Activity Log (#4206 AC 5). A thrown failure is recorded as `failed`
// (a governance refusal or a storage not-found as `refused` or `not-found`, as the route answers
// it) and rethrown, so the route's existing diagnostic and opaque 500 are unchanged.
function forgetFromMemoryWindow(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  selector: MemoryWindowForgetSelector,
  reason: MemoryForgetReason,
  correlationId: string,
): { readonly memoryIds: readonly MemoryId[] } | RouteResult {
  const line = { surface: "memory-center", selectorKind: selector.kind } as const;
  try {
    const result = executeForgetSelection(deps, vault, selector, reason, {
      ...MEMORY_WINDOW_FORGET_CALLER,
    });
    if (isForgetRefusal(result)) {
      const detail = { ...line, ...NOTHING_FORGOTTEN, scopeKind: result.scopeKind };
      logExplicitMemoryForget(forgetRouteOutcome(result.route), correlationId, detail);
      return result.route;
    }
    const count = result.memoryIds.length;
    logExplicitMemoryForget("forgotten", correlationId, {
      ...line,
      scopeKind: result.scopeKind,
      tombstoneWritten: count > 0,
      forgottenCount: count,
      tombstoneCount: count,
      ...skippedField(result),
    });
    return { memoryIds: result.memoryIds };
  } catch (error) {
    const detail = { ...line, ...NOTHING_FORGOTTEN, scopeKind: selectorScope(selector)?.kind };
    logExplicitMemoryForget(forgetFailureOutcome(error), correlationId, detail);
    throw error;
  }
}

// A Memory window forget that ended before any selection (vault unavailable, invalid id, rejected
// body, missing acknowledgement, rejected selector, refused audit preflight): nothing was forgotten
// and no tombstone written. An unavailable service (5xx) is `failed`, a rejected request `refused`.
function logMemoryWindowForgetEarlyExit(result: RouteResult, correlationId: string): RouteResult {
  logExplicitMemoryForget(result.status >= 500 ? "failed" : "refused", correlationId, {
    surface: "memory-center",
    tombstoneWritten: false,
  });
  return result;
}

function formatForgetBody(
  deps: UiHandlerDeps,
  memoryIds: readonly MemoryId[],
): Record<string, unknown> {
  return {
    forgotten: true,
    memoryIds,
    count: memoryIds.length,
    ...(memoryIds.length === 1 ? { memoryId: memoryIds[0] } : {}),
    ...liveCodingSessionKeeps(deps, memoryIds),
  };
}

function changedMemoryResult(): RouteResult {
  return {
    status: 409,
    body: errorBody("CONFLICT", "The selected memory changed. Refresh and try again."),
  };
}

function memoryMutationErrorBody(
  deps: UiHandlerDeps,
  correlationId: string,
  operation: string,
  err: unknown,
  fallbackMessage: string,
): RouteResult {
  if (err instanceof MemoryStoragePreconditionError) return changedMemoryResult();
  if (err instanceof GovernanceError) {
    return { status: 400, body: governanceErrorBody(err) };
  }
  if (err instanceof MemoryStorageError) {
    reportMemoryHandlerFailure(deps, correlationId, operation, "memory-handlers", err);
    return {
      status: err.code === "not-found" ? 404 : 500,
      body: errorBody("MEMORY_ERROR", fallbackMessage),
    };
  }
  throw err;
}

function preflightPrivacyCriticalAudit(
  deps: UiHandlerDeps,
  correlationId: string,
): RouteResult | undefined {
  try {
    assertMemoryAuditWritable(deps.evidenceStore, Date.now());
    return undefined;
  } catch (error) {
    reportMemoryHandlerFailure(
      deps,
      correlationId,
      "memory.audit.preflight",
      "memory-handlers.preflightPrivacyCriticalAudit",
      error,
    );
    return {
      status: 500,
      body: errorBody(
        "MEMORY_AUDIT_UNAVAILABLE",
        "Memory audit evidence is unavailable; destructive memory action was not applied.",
      ),
    };
  }
}

export type ExplicitMemoryForgetResult = "forgotten" | "refused" | "failed";

const CHAT_BY_ID_LINE = { surface: "chat", selectorKind: "by-id" } as const;

// A person's clear "Vergiss das" in a chat, through the one forget implementation: the same audit
// preflight, authorization, tombstone and deletion as the Memory window, except that a pin keeps
// protecting (the id came from the person's words, not from a row they picked). It never throws,
// because the chat answer is already there; the caller shows the result in a plain sentence. The
// forget leaves its own line on the Activity Log.
/**
 * A Chat forget by ID that removed memories: every version it removed, the chosen record and the
 * older versions with it, so a caller warns about each one a live Coding run may hold (#4698 review).
 */
export interface ForgottenById {
  readonly forgotten: readonly MemoryId[];
}

export function forgetMemoryFromStatement(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  memoryId: MemoryId,
  correlationId: string,
): ForgottenById | Exclude<ExplicitMemoryForgetResult, "forgotten"> {
  if (preflightPrivacyCriticalAudit(deps, correlationId) !== undefined) {
    logExplicitMemoryForget("failed", correlationId, { ...CHAT_BY_ID_LINE, ...NOTHING_FORGOTTEN });
    return "failed";
  }
  try {
    const result = executeForgetSelection(
      deps,
      vault,
      { kind: "by-id", memoryId },
      MEMORY_FORGET_REASON_EXPLICIT_USER_REQUEST,
      CHAT_STATEMENT_FORGET_CALLER,
    );
    if (isForgetRefusal(result)) {
      const detail = { ...CHAT_BY_ID_LINE, ...NOTHING_FORGOTTEN, scopeKind: result.scopeKind };
      logExplicitMemoryForget(forgetRouteOutcome(result.route), correlationId, detail);
      return "refused";
    }
    const count = result.memoryIds.length;
    logExplicitMemoryForget("forgotten", correlationId, {
      ...CHAT_BY_ID_LINE,
      scopeKind: result.scopeKind,
      tombstoneWritten: true,
      forgottenCount: count,
      tombstoneCount: count,
      ...skippedField(result),
    });
    return { forgotten: result.memoryIds };
  } catch (error) {
    return reportFailedChatForget(deps, correlationId, error, {
      operation: "memory.forget.statement",
      site: "memory-handlers.forgetMemoryFromStatement",
      line: CHAT_BY_ID_LINE,
    });
  }
}

interface ChatForgetFailure {
  readonly operation: string;
  readonly site: string;
  readonly line: { readonly surface: "chat"; readonly selectorKind: "by-id" | "statement" };
}

// A thrown failure of a Chat forget: a governance refusal is a plain "not applied", not a fault; any
// other failure is reported and the Chat is told it failed.
function reportFailedChatForget(
  deps: UiHandlerDeps,
  correlationId: string,
  error: unknown,
  failure: ChatForgetFailure,
): Exclude<ExplicitMemoryForgetResult, "forgotten"> {
  const outcome = forgetFailureOutcome(error);
  logExplicitMemoryForget(outcome, correlationId, { ...failure.line, ...NOTHING_FORGOTTEN });
  if (outcome !== "failed") return "refused";
  reportMemoryHandlerFailure(deps, correlationId, failure.operation, failure.site, error);
  return "failed";
}

// The line of a statement forgotten before it was learned: one tombstone per scope, no memory. The
// scope kind is named only when every tombstone is in one kind.
function logStatementForgotten(
  correlationId: string,
  scopes: readonly MemoryScope[],
  tombstoneCount: number,
): void {
  const kinds = new Set(scopes.map((scope) => scope.kind));
  const [onlyKind] = kinds;
  logExplicitMemoryForget("forgotten", correlationId, {
    surface: "chat",
    selectorKind: "statement",
    ...(kinds.size === 1 ? { scopeKind: onlyKind } : {}),
    tombstoneWritten: true,
    forgottenCount: 0,
    tombstoneCount,
  });
}

// "Vergiss das" about a statement nothing was stored from: leaves a tombstone in every scope a later
// learning pass could choose, so that pass stores nothing. A statement carrying a credential keeps
// its hash only and never reaches the embedding endpoint. Its line records one tombstone per scope
// and no forgotten memory.
export async function forgetStatementNotLearned(
  deps: UiHandlerDeps,
  vault: MemoryVaultStore,
  body: string,
  scopes: readonly MemoryScope[],
  correlationId: string,
): Promise<ExplicitMemoryForgetResult> {
  const line = { surface: "chat", selectorKind: "statement" } as const;
  if (preflightPrivacyCriticalAudit(deps, correlationId) !== undefined) {
    logExplicitMemoryForget("failed", correlationId, { ...line, ...NOTHING_FORGOTTEN });
    return "failed";
  }
  try {
    // Unlike a stored memory, the statement's scopes need not hold anything yet, so an installation
    // without scope authorization allows the conversation's own scopes.
    const { memoryAuthorization } = deps;
    const allowed =
      memoryAuthorization === undefined
        ? scopes
        : scopes.filter((scope) => scopeAuthorized(scope, memoryAuthorization.authorizedScopes()));
    if (allowed.length === 0) {
      logExplicitMemoryForget("refused", correlationId, { ...line, ...NOTHING_FORGOTTEN });
      return "refused";
    }
    // The embedding egress rule inside embedMemoryText keeps a secret, and text the provider may
    // not receive, from the provider; the statement is then kept without a vector.
    const embedding = await embedMemoryText(deps, body, "document");
    const nowMs = Date.now();
    const written = vault.recordForgottenStatements(
      allowed.map((scope) => ({
        scope,
        body,
        forgetterSurface: MEMORY_CHAT_STATEMENT_FORGETTER_SURFACE,
        reviewerId: reviewerIdForMemoryMutation(deps),
        reason: MEMORY_FORGET_REASON_EXPLICIT_USER_REQUEST,
        nowMs,
        ...(embedding === null ? {} : { bodyEmbedding: embedding }),
      })),
    );
    logStatementForgotten(correlationId, allowed, written.length);
    return "forgotten";
  } catch (error) {
    return reportFailedChatForget(deps, correlationId, error, {
      operation: "memory.forget.statement",
      site: "memory-handlers.forgetStatementNotLearned",
      line,
    });
  }
}

interface ForgetByIdRequest {
  readonly vault: MemoryVaultStore;
  readonly id: MemoryId;
  readonly selector: RevisionedForgetSelector;
  readonly reason: MemoryForgetReason;
  readonly correlationId: string;
}

// The shared start of forgetting one memory. The correlation id is minted once, so the preflight
// check and a later mutation failure report under the SAME id (ADR-0173 D5 / g12), mirroring
// handleRunMaintenance's correlationId reuse.
async function readForgetByIdRequest(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<ForgetByIdRequest | RouteResult> {
  const correlationId = handlerCorrelationId(ctx);
  const request = await readMemoryBodyRequest(ctx, deps);
  if (isRouteResult(request)) return logMemoryWindowForgetEarlyExit(request, correlationId);
  const input = parseDestructiveInput(request.body);
  if (isRouteResult(input)) return logMemoryWindowForgetEarlyExit(input, correlationId);
  const expectedUpdatedAt = request.body.expectedUpdatedAt;
  if (!isOptionalEditRevision(expectedUpdatedAt)) {
    const body = errorBody("BAD_REQUEST", "Invalid memory revision.", correlationId);
    return logMemoryWindowForgetEarlyExit({ status: 400, body }, correlationId);
  }
  const auditReady = preflightPrivacyCriticalAudit(deps, correlationId);
  if (auditReady !== undefined) return logMemoryWindowForgetEarlyExit(auditReady, correlationId);
  const selector: RevisionedForgetSelector = {
    kind: "by-id",
    memoryId: request.id,
    ...(expectedUpdatedAt === undefined ? {} : { expectedUpdatedAt }),
  };
  return { vault: request.vault, id: request.id, selector, reason: input.reason, correlationId };
}

export async function handleForgetMemory(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const request = await readForgetByIdRequest(ctx, deps);
  if (isRouteResult(request)) return request;
  const { vault, selector, reason, correlationId } = request;

  try {
    const result = forgetFromMemoryWindow(deps, vault, selector, reason, correlationId);
    if (isRouteResult(result)) return result;
    return { status: 200, body: formatForgetBody(deps, result.memoryIds) };
  } catch (err) {
    return memoryMutationErrorBody(
      deps,
      correlationId,
      "memory.forget",
      err,
      "Failed to forget memory.",
    );
  }
}

export async function handleForgetMemories(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const correlationId = handlerCorrelationId(ctx);
  const vault = resolveVault(deps);
  if (isRouteResult(vault)) return logMemoryWindowForgetEarlyExit(vault, correlationId);

  const outcome = await readJsonBody(ctx.req, ctx.correlationId);
  if (outcome.kind === "rejected") {
    return logMemoryWindowForgetEarlyExit(outcome.response, correlationId);
  }
  const body = outcome.value;

  const input = parseForgetSelectionInput(body);
  if (isRouteResult(input)) return logMemoryWindowForgetEarlyExit(input, correlationId);
  const auditReady = preflightPrivacyCriticalAudit(deps, correlationId);
  if (auditReady !== undefined) return logMemoryWindowForgetEarlyExit(auditReady, correlationId);

  try {
    const result = forgetFromMemoryWindow(deps, vault, input.selector, input.reason, correlationId);
    if (isRouteResult(result)) return result;
    return { status: 200, body: formatForgetBody(deps, result.memoryIds) };
  } catch (err) {
    return memoryMutationErrorBody(
      deps,
      correlationId,
      "memory.forget.batch",
      err,
      "Failed to forget memories.",
    );
  }
}

// ─── Handler: DELETE /api/memory/:id ──────────────────────────────────────────
// DELETE is a convenience alias for governed, tombstoned deletion. It does not expose hard delete.

export async function handleDeleteMemory(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): Promise<RouteResult> {
  const request = await readForgetByIdRequest(ctx, deps);
  if (isRouteResult(request)) return request;
  const { vault, id, selector, reason, correlationId } = request;

  try {
    const result = forgetFromMemoryWindow(deps, vault, selector, reason, correlationId);
    if (isRouteResult(result)) return result;
    return {
      status: 200,
      body: {
        deleted: true,
        memoryId: id,
        memoryIds: result.memoryIds,
        count: result.memoryIds.length,
        ...liveCodingSessionKeeps(deps, result.memoryIds),
      },
    };
  } catch (err) {
    return memoryMutationErrorBody(
      deps,
      correlationId,
      "memory.delete",
      err,
      "Failed to delete memory.",
    );
  }
}

function scopeKey(scope: MemoryScope): string {
  switch (scope.kind) {
    case "user":
      return `user:${scope.userId}`;
    case "workspace":
      return `workspace:${scope.workspaceId}`;
    case "project":
      return `project:${scope.projectId}`;
    case "workflow":
      return `workflow:${scope.workflowDefinitionId}`;
    case "global":
      return "global";
  }
}

// ─── Vault factory helper (called by buildUiHandlerDeps) ──────────────────────
// Exported so deps.ts can wire it without importing the vault directly. The `redactString`
// is the same closure used by the audit redactor; re-using it here keeps redaction in one
// place (D9).

export function createBffMemoryVault(
  redactString: (s: string) => string,
  onMemoryEvent?: (event: import("@oscharko-dev/keiko-memory-vault").MemoryEvent) => void,
  onDeleteEventsBeforeCommit?: (
    events: readonly import("@oscharko-dev/keiko-memory-vault").MemoryEvent[],
  ) => void,
  env?: Readonly<Record<string, string | undefined>>,
  bootstrapCorrelationId?: string,
): MemoryVaultStore {
  // Optional onMemoryEvent (#214) wires every successful vault mutation into the audit
  // ledger. When undefined, the vault still fires its internal NOOP sink, so the absence
  // of an audit hook is fully backward-compatible with the pre-#214 BFF wiring.
  //
  // `logSink` (w4a-memory-vault-fingerprint, epic #3233 §8/g18): wires the process-wide activity
  // log into the vault's own structural `MemoryVaultLogSink` port (ADR-0019 — see
  // `keiko-memory-vault/src/vault-log.ts`), so vault-open (with the retained key-resolution
  // tier), a corruption quarantine, and an encryption migration all land in `server.log` instead
  // of being unobservable, mirroring `local-knowledge-store-open.ts`'s identical wiring.
  //
  // `securityLogSink` (Wave 4a, epic #3233 §8): the SAME sink threaded into the vault's own
  // structural `SecurityLogSink` port (`@oscharko-dev/keiko-security/log-port.ts`) so the shared
  // bounded macOS Keychain tier (`cipher.ts`'s `keyFromKeychain`) reports a fall-through to the
  // keyfile tier as `security.keychain.fallback` instead of failing silently. `keiko-memory-vault`
  // depends on `keiko-security` (ADR-0019), so importing the port's type here is legal.
  const activityLog =
    bootstrapCorrelationId === undefined
      ? processServerLogSink()
      : processServerLogSinkFor(bootstrapCorrelationId);
  return createMemoryVault({
    redactString,
    ...(onMemoryEvent === undefined ? {} : { onMemoryEvent }),
    ...(onDeleteEventsBeforeCommit === undefined ? {} : { onDeleteEventsBeforeCommit }),
    ...(env === undefined ? {} : { env }),
    logSink: activityLog,
    securityLogSink: activityLog,
  });
}

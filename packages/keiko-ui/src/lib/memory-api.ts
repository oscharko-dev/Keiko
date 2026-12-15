// Issue #211 — typed BFF helpers for the MemoriaViva surface.
// Wraps the MemoriaViva /api/memory/* routes from packages/keiko-server/src/memory-handlers.ts.
// Browser-safe: imports only from @oscharko-dev/keiko-contracts (ADR-0019 rule 8).
// CSRF header added automatically for all mutating methods.

import { measureMemoryWindowAction } from "./memory-window-diagnostics";
import { bffFetchJson } from "./http";
import { notifyMemoryVaultViewChange } from "./memory-vault-view-changes";
import type { LiveCodingSessionMemoryHold } from "./live-coding-session";
import type {
  MemoryEnablementWire,
  MemoryJournalForgetterSurfaceWire,
  MemoryWindowClearPreviewWire,
  MemoryWindowRecord,
  PersonalMemoryProfileEntryWire,
  UpdateMemoryEnablementWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  CodingWorkbenchMode,
  MemoryId,
  MemoryScope,
  MemorySensitivity,
  MemorySourceKind,
  MemoryStatus,
} from "@oscharko-dev/keiko-contracts";

export function fetchMemoryEnablement(signal: AbortSignal): Promise<MemoryEnablementWire> {
  return bffFetchJson<MemoryEnablementWire>("/api/memory/enablement", { signal });
}

export async function writeMemoryEnablement(
  update: UpdateMemoryEnablementWire,
): Promise<MemoryEnablementWire> {
  const result = await bffFetchJson<MemoryEnablementWire>("/api/memory/enablement", {
    method: "PUT",
    body: JSON.stringify(update),
  });
  // Switching memory on or off changes what every memory view may show.
  notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
  return result;
}

// ---------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------

export interface MemoryListResponse {
  readonly profile?: readonly PersonalMemoryProfileEntryWire[];
  readonly memories: readonly MemoryWindowRecord[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

export interface MemoryDetailResponse {
  readonly memory: MemoryWindowRecord;
}

// Chat uses the same governed forget operation without loading this window's bundle.
export { forgetMemory } from "./memory-session-api";
import type { MemoryForgetResponse } from "./memory-session-api";

export interface MemoryDeleteResponse {
  readonly deleted: true;
  readonly memoryId: string;
  readonly memoryIds: readonly string[];
  readonly count: number;
  /** A Coding run that is still live holds, or may hold, this memory until it ends. */
  readonly liveCodingSessionKeeps?: LiveCodingSessionMemoryHold;
}

export interface MemoryListFilters {
  readonly query?: string;
  readonly status?: readonly MemoryStatus[];
  readonly limit?: number;
  readonly offset?: number;
}

// `forgotten` is a memory the person forgot; like a refusal it names no record (#4206).
export type MemoryRecentCaptureOutcome =
  "captured" | "proposed" | "auto-accepted" | "rejected" | "forgotten";

export interface MemoryRecentCapture {
  readonly eventId: string;
  readonly outcome: MemoryRecentCaptureOutcome;
  readonly scope: MemoryScope;
  readonly mode?: CodingWorkbenchMode;
  readonly provenance: {
    readonly sourceSurface?: MemoryWindowRecord["provenance"]["sourceSurface"];
    readonly forgetterSurface?: MemoryJournalForgetterSurfaceWire;
    readonly initiatorSurface: string;
    readonly sourceKind: MemorySourceKind;
  };
  readonly occurredAt: number;
  readonly reason: string;
  readonly memoryId?: MemoryId;
  readonly bodyExcerpt?: string;
  // The record's status RIGHT NOW, reconciled server-side against the live vault. `outcome` stays
  // the capture-time audit decision, including for records subsequently changed on older installations.
  // Absent for a record-free rejection and for pre-reconciliation server builds.
  readonly currentStatus?: MemoryStatus;
  readonly currentUpdatedAt?: number;
}

export interface MemoryRecentCapturesResponse {
  readonly captures: readonly MemoryRecentCapture[];
  readonly total: number;
  readonly limit: number;
  readonly since: number;
  readonly order: "asc" | "desc";
}

export interface MemoryRecentCaptureFilters {
  readonly since?: number;
  readonly limit?: number;
}

// ---------------------------------------------------------------------------
// Internal fetch wrapper — thin delegation to the shared BFF scaffold (GEN-DUP-NEAR-004).
// Kept as a named private generic so the `fetchImpl = fetchJson<T>` default-param test seam every
// helper below relies on stays intact. The shared helper applies the same header union (CSRF + JSON
// content-type on state-changing methods AND JSON content-type whenever a body is present) and the
// same machine `HTTP <status>` parse-failure message; it additionally folds in the 204 → undefined
// short-circuit (a safe-forward improvement over the former non-204 path).
// ---------------------------------------------------------------------------

async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  return bffFetchJson<T>(path, init);
}

// ---------------------------------------------------------------------------
// Memory window list and journal
// ---------------------------------------------------------------------------

export async function fetchMemories(
  filters: MemoryListFilters = {},
  fetchImpl = fetchJson<MemoryListResponse>,
): Promise<MemoryListResponse> {
  const params = new URLSearchParams({ view: "personal" });
  if (filters.query !== undefined && filters.query.trim().length > 0) {
    params.set("q", filters.query.trim());
  }
  if (filters.status !== undefined && filters.status.length > 0) {
    params.set("status", filters.status.join(","));
  }
  if (filters.limit !== undefined) params.set("limit", filters.limit.toString());
  if (filters.offset !== undefined) params.set("offset", filters.offset.toString());
  const qs = params.toString();
  const suffix = qs.length > 0 ? `?${qs}` : "";
  return fetchImpl(`/api/memory${suffix}`);
}

export async function fetchRecentCaptures(
  filters: MemoryRecentCaptureFilters = {},
  fetchImpl = fetchJson<MemoryRecentCapturesResponse>,
): Promise<MemoryRecentCapturesResponse> {
  const params = new URLSearchParams({
    view: "personal",
    since: String(filters.since ?? 0),
    order: "desc",
  });
  if (filters.limit !== undefined) params.set("limit", String(filters.limit));
  return fetchImpl(`/api/memory?${params.toString()}`);
}

// ---------------------------------------------------------------------------
// Detail
// ---------------------------------------------------------------------------

export async function fetchMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryDetailResponse>,
): Promise<MemoryDetailResponse> {
  return fetchImpl(`/api/memory/${encodeURIComponent(id)}`);
}

// ---------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------

export interface EditMemoryInput {
  readonly expectedUpdatedAt?: number;
  readonly expectedStatus?: "accepted";
  readonly body?: string;
  readonly sensitivity?: MemorySensitivity;
  readonly tags?: readonly string[];
}

function notifyMemoryMutation(id: MemoryId, kind: "updated" | "edited", origin?: symbol): void {
  notifyMemoryVaultViewChange({ kind, ids: [id], ...(origin === undefined ? {} : { origin }) });
}

export async function correctMemory(
  id: MemoryId,
  input: EditMemoryInput & { readonly body: string },
  fetchImpl = fetchJson<{ readonly correction: MemoryWindowRecord }>,
  origin?: symbol,
): Promise<MemoryDetailResponse> {
  const { correction } = await measureMemoryWindowAction("entry corrected", () =>
    fetchImpl(`/api/memory/${encodeURIComponent(id)}/correct`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  );
  notifyMemoryMutation(id, "edited", origin);
  return { memory: correction };
}

export async function editMemory(
  id: MemoryId,
  input: EditMemoryInput,
  fetchImpl = fetchJson<MemoryDetailResponse>,
  origin?: symbol,
): Promise<MemoryDetailResponse> {
  const result = await measureMemoryWindowAction("entry corrected", () =>
    fetchImpl(`/api/memory/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(input),
    }),
  );
  if (result?.memory !== undefined) {
    const kind = input.body !== undefined ? "edited" : "updated";
    notifyMemoryMutation(id, kind, origin);
  }
  return result;
}

// ---------------------------------------------------------------------------
// Pin / unpin
// ---------------------------------------------------------------------------

export async function pinMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryDetailResponse>,
  origin?: symbol,
): Promise<MemoryDetailResponse> {
  const response = await measureMemoryWindowAction("entry pinned", () =>
    fetchImpl(`/api/memory/${encodeURIComponent(id)}/pin`, {
      method: "POST",
      body: "{}",
    }),
  );
  notifyMemoryMutation(id, "updated", origin);
  return response;
}

export async function unpinMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryDetailResponse>,
  origin?: symbol,
): Promise<MemoryDetailResponse> {
  const response = await measureMemoryWindowAction("entry unpinned", () =>
    fetchImpl(`/api/memory/${encodeURIComponent(id)}/unpin`, {
      method: "POST",
      body: "{}",
    }),
  );
  notifyMemoryMutation(id, "updated", origin);
  return response;
}

// ---------------------------------------------------------------------------
// Delete (governed tombstone delete)
// ---------------------------------------------------------------------------

export async function deleteMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryDeleteResponse>,
  expectedUpdatedAt?: number,
): Promise<MemoryDeleteResponse> {
  const result = await measureMemoryWindowAction("entry deleted", () =>
    fetchImpl(`/api/memory/${encodeURIComponent(id)}`, {
      method: "DELETE",
      body: JSON.stringify({
        acknowledged: true,
        expectedUpdatedAt,
      }),
    }),
  );
  if (result === undefined || result?.deleted === true) {
    notifyMemoryVaultViewChange({ kind: "removed", ids: result?.memoryIds ?? [id] });
  }
  return result;
}

export async function fetchMemoryClearPreview(): Promise<MemoryWindowClearPreviewWire> {
  return fetchJson<MemoryWindowClearPreviewWire>("/api/memory?view=personal&summary=clear");
}

export async function deleteAllWindowMemories(
  expectedRevision: string,
  fetchImpl = fetchJson<MemoryForgetResponse>,
): Promise<MemoryForgetResponse> {
  const result = await measureMemoryWindowAction("entries cleared", () =>
    fetchImpl("/api/memory/forget", {
      method: "POST",
      body: JSON.stringify({
        acknowledged: true,
        selector: { kind: "all-in-window" },
        expectedRevision,
      }),
    }),
  );
  notifyMemoryVaultViewChange({ kind: "cleared", ids: result.memoryIds });
  return result;
}

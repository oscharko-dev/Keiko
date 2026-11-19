// Issue #211 — typed BFF helpers for the MemoriaViva surface.
// Wraps the MemoriaViva /api/memory/* routes from packages/keiko-server/src/memory-handlers.ts.
// Browser-safe: imports only from @oscharko-dev/keiko-contracts (ADR-0019 rule 8).
// CSRF header added automatically for all mutating methods.

import { bffFetchJson } from "./http";
import { notifyMemoryVaultViewChange } from "./memory-vault-view-changes";
import type {
  CodingWorkbenchMode,
  MemoryId,
  MemoryRecord,
  MemoryScope,
  MemorySourceKind,
  MemoryStatus,
} from "@oscharko-dev/keiko-contracts";

// ---------------------------------------------------------------------------
// Wire shapes
// ---------------------------------------------------------------------------

export interface MemoryListResponse {
  readonly memories: readonly MemoryRecord[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
}

export interface MemoryDetailResponse {
  readonly memory: MemoryRecord;
}

// The calls the first-load desktop shell makes (chat proposals, forget) and the two response shapes
// they share live in memory-session-api.ts so this module — everything the lazily loaded MemoriaViva
// window needs — stays out of the initial chunk (PR #3602); the forget call is re-exported here so the
// Journal keeps one import surface.
export { forgetMemory } from "./memory-session-api";
import type { MemoryActionResponse } from "./memory-session-api";

export interface MemoryDeleteResponse {
  readonly deleted: true;
  readonly memoryId: string;
  readonly memoryIds: readonly string[];
  readonly count: number;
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
    readonly initiatorSurface: string;
    readonly sourceKind: MemorySourceKind;
  };
  readonly occurredAt: number;
  readonly reason: string;
  readonly memoryId?: MemoryId;
  readonly bodyExcerpt?: string;
  // The record's status RIGHT NOW, reconciled server-side against the live vault. `outcome` stays
  // the capture-time audit decision; a capture proposed then is routinely accepted afterwards.
  // Absent for a record-free rejection and for pre-reconciliation server builds.
  readonly currentStatus?: MemoryStatus;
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
// List + review queue
// ---------------------------------------------------------------------------

export async function fetchMemories(
  filters: MemoryListFilters = {},
  fetchImpl = fetchJson<MemoryListResponse>,
): Promise<MemoryListResponse> {
  const params = new URLSearchParams();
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
  readonly body?: string;
}

export async function editMemory(
  id: MemoryId,
  input: EditMemoryInput,
  fetchImpl = fetchJson<MemoryActionResponse>,
): Promise<MemoryActionResponse> {
  const result = await fetchImpl(`/api/memory/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify(input),
  });
  if (result?.memory !== undefined) {
    const kind = input.body !== undefined ? "edited" : "updated";
    notifyMemoryVaultViewChange({ kind, ids: [id] });
  }
  return result;
}

// ---------------------------------------------------------------------------
// Pin / unpin
// ---------------------------------------------------------------------------

export async function pinMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryActionResponse>,
): Promise<MemoryActionResponse> {
  return fetchImpl(`/api/memory/${encodeURIComponent(id)}/pin`, { method: "POST", body: "{}" });
}

export async function unpinMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryActionResponse>,
): Promise<MemoryActionResponse> {
  return fetchImpl(`/api/memory/${encodeURIComponent(id)}/unpin`, { method: "POST", body: "{}" });
}

// ---------------------------------------------------------------------------
// Delete (governed tombstone delete)
// ---------------------------------------------------------------------------

export async function deleteMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryDeleteResponse>,
): Promise<MemoryDeleteResponse> {
  const result = await fetchImpl(`/api/memory/${encodeURIComponent(id)}`, {
    method: "DELETE",
    body: JSON.stringify({
      acknowledged: true,
    }),
  });
  if (result === undefined || result?.deleted === true) {
    notifyMemoryVaultViewChange({ kind: "removed", ids: result?.memoryIds ?? [id] });
  }
  return result;
}

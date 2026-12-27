// The SQL clauses that keep a retrieval read inside the caller's scope: its sources and, for a
// caller-owned candidate set, its chunks. An empty filter matches nothing, never everything.

import type { KnowledgeCapsuleId, KnowledgeSourceId } from "@oscharko-dev/keiko-contracts";

export function sourceFilterClause(
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
  qualifier: string,
): string {
  if (sourceFilter === undefined) return "";
  if (sourceFilter.length === 0) return " AND 0";
  return ` AND ${qualifier}source_id IN (SELECT CAST(value AS TEXT) FROM json_each(:source_filter_json))`;
}

export function sourceParams(
  sourceFilter: readonly KnowledgeSourceId[] | undefined,
): Record<string, string> {
  if (sourceFilter === undefined || sourceFilter.length === 0) return {};
  return { source_filter_json: JSON.stringify(sourceFilter.map(String)) };
}

export function chunkFilterClause(
  chunkFilter: readonly string[] | undefined,
  qualifier: string,
): string {
  if (chunkFilter === undefined) return "";
  if (chunkFilter.length === 0) return " AND 0";
  return ` AND ${qualifier}chunk_id IN (SELECT CAST(value AS TEXT) FROM json_each(:chunk_filter_json))`;
}

export function chunkParams(chunkFilter: readonly string[] | undefined): Record<string, string> {
  if (chunkFilter === undefined || chunkFilter.length === 0) return {};
  return { chunk_filter_json: JSON.stringify(chunkFilter) };
}

/** One pod of a searched scope and, when the caller limits sources, the sources it may read. */
export interface PodScope {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly sourceFilter: readonly KnowledgeSourceId[] | undefined;
}

/** Restricts one statement to every pod of a scope at once, each pod to its own sources. */
export function podScopesClause(pods: readonly PodScope[], qualifier: string): string {
  if (pods.length === 0) return " AND 0";
  if (pods.every(({ sourceFilter }) => sourceFilter === undefined)) {
    return ` AND ${qualifier}capsule_id IN (SELECT CAST(value AS TEXT) FROM json_each(:pods_json))`;
  }
  return ` AND (${qualifier}capsule_id, ${qualifier}source_id) IN (SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]') FROM json_each(:pods_json))`;
}

export function podScopesParams(pods: readonly PodScope[]): Record<string, string> {
  if (pods.length === 0) return {};
  if (pods.every(({ sourceFilter }) => sourceFilter === undefined)) {
    return { pods_json: JSON.stringify(pods.map(({ capsuleId }) => String(capsuleId))) };
  }
  const pairs = pods.flatMap(({ capsuleId, sourceFilter }) =>
    (sourceFilter ?? []).map((sourceId) => [String(capsuleId), String(sourceId)]),
  );
  return { pods_json: JSON.stringify(pairs) };
}

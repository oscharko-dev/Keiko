// The desktop Chat loads only the forget action and its autonomy policy. The MemoriaViva window
// loads its list and editing routes lazily to keep them out of the initial desktop bundle.

import { bffFetchJson } from "./http";
import type { LiveCodingSessionMemoryHold } from "./live-coding-session";
import { notifyMemoryVaultViewChange } from "./memory-vault-view-changes";
import type {
  CodingWorkbenchMode,
  MemoryAutonomyPolicyWire,
  MemoryId,
} from "@oscharko-dev/keiko-contracts";

export interface MemoryForgetResponse {
  readonly forgotten: true;
  readonly memoryId?: string;
  readonly memoryIds: readonly string[];
  readonly count: number;
  /** A Coding run that is still live holds, or may hold, a forgotten memory until it ends. */
  readonly liveCodingSessionKeeps?: LiveCodingSessionMemoryHold;
}

// Thin delegation to the shared BFF scaffold, kept as a named private generic so the
// `fetchImpl = fetchJson<T>` default-param test seam every helper relies on stays intact.
async function fetchJson<T>(path: string, init?: RequestInit): Promise<T> {
  return bffFetchJson<T>(path, init);
}

export async function loadMemoryAutonomyMode(
  signal?: AbortSignal,
  fetchImpl = fetchJson<MemoryAutonomyPolicyWire>,
): Promise<MemoryAutonomyPolicyWire> {
  return signal === undefined
    ? fetchImpl("/api/memory/autonomy-policy")
    : fetchImpl("/api/memory/autonomy-policy", { signal });
}

export async function persistMemoryAutonomyMode(
  requestedMode: CodingWorkbenchMode,
  expectedRevision: number,
  signal?: AbortSignal,
  fetchImpl = fetchJson<MemoryAutonomyPolicyWire>,
): Promise<MemoryAutonomyPolicyWire> {
  return fetchImpl("/api/memory/autonomy-policy", {
    method: "PUT",
    body: JSON.stringify({ requestedMode, expectedRevision }),
    ...(signal === undefined ? {} : { signal }),
  });
}

export async function forgetMemory(
  id: MemoryId,
  fetchImpl = fetchJson<MemoryForgetResponse>,
  expectedUpdatedAt?: number,
): Promise<MemoryForgetResponse> {
  const result = await fetchImpl(`/api/memory/${encodeURIComponent(id)}/forget`, {
    method: "POST",
    body: JSON.stringify({
      acknowledged: true,
      expectedUpdatedAt,
    }),
  });
  if (result?.forgotten === true) {
    notifyMemoryVaultViewChange({ kind: "removed", ids: result.memoryIds ?? [id] });
  }
  return result;
}

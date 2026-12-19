import { MEMORY_STATUSES, isMemoryStatusRecallable } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryRecord, MemoryStatus } from "@oscharko-dev/keiko-contracts/memory";
import { randomUUID } from "node:crypto";
import { logRecallWindow } from "./memory-learned-facts-log.js";
import {
  DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
  retrieveMemoryContext,
  type MemoryRetrievalRequest,
  type MemoryRetrievalResult,
  type ListByScopeOptions,
  type MemoryQueryPort,
} from "@oscharko-dev/keiko-memory-retrieval";
import type { ListMemoriesOptions, MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";

// Only statuses recall can ever supply are read, so archived, proposed, rejected and other retired
// rows never take a place in the bounded read window ahead of a live record (#4223, lab
// scale-archiviert-de and scale-vorschlaege-en). History joins only when a caller asks for it.
const RECALL_HISTORY_STATUSES: readonly MemoryStatus[] =
  MEMORY_STATUSES.filter(isMemoryStatusRecallable);
const RECALL_LIST_STATUSES: readonly MemoryStatus[] = RECALL_HISTORY_STATUSES.filter(
  (status) => status !== "superseded",
);
function vaultListOptions(options: ListByScopeOptions | undefined): ListMemoriesOptions {
  const { maxResults, nowMs } = options ?? {};
  return {
    includeExpired: options?.includeExpired ?? false,
    ...(options?.expiredOnly === true ? { expiredOnly: true } : {}),
    ...(nowMs === undefined ? {} : { nowMs }),
    status: options?.includeSuperseded === true ? RECALL_HISTORY_STATUSES : RECALL_LIST_STATUSES,
    ...(maxResults === undefined ? {} : { limit: maxResults }),
  };
}

export function vaultAsQueryPort(vault: MemoryVaultStore): MemoryQueryPort {
  // Retrieval decides validity before the bound: it reads one window of rows valid at its clock
  // and one of expired rows, so it can omit those with a concrete reason while they never take a
  // place among the valid ones. Rows whose status alone keeps them out of recall are not read at
  // all, so they cannot fill the bounded window and are not reported as omitted either.
  return {
    listByScope: (scope, options): readonly MemoryRecord[] =>
      vault.listMemoriesByScope(scope, vaultListOptions(options)),
    // Expired rows are only omitted: read as fields, their bodies are never opened (#4698 review).
    listExpiredByScope: (scope, options) =>
      vault.listMemoryMetadataByScope(scope, vaultListOptions(options)),
    getMemory: (memoryId) => vault.getMemory(memoryId),
    listOutgoingEdges: (memoryId) => vault.listOutgoingEdges(memoryId),
    listIncomingEdges: (memoryId) => vault.listIncomingEdges(memoryId),
    listEdgesForMemories: (memoryIds) => vault.listEdgesForMemories(memoryIds),
  };
}

// Start before building the retrieval signals. Each requested scope has its own read limit.
// Only a full window needs an extra count. History never contributes to the active store.
export function beginVaultRecall(
  vault: MemoryVaultStore,
  correlationId?: string,
): (request: MemoryRetrievalRequest) => MemoryRetrievalResult {
  const started = performance.now();
  return (request): MemoryRetrievalResult => {
    const port = vaultAsQueryPort(vault);
    const readLimit = DEFAULT_LIST_BY_SCOPE_MAX_RESULTS;
    let activeCount = 0;
    let windowExceeded = false;
    const result = retrieveMemoryContext(request, {
      ...port,
      listByScope: (scope, options): readonly MemoryRecord[] => {
        const rows = port.listByScope(scope, options);
        const active =
          rows.length === readLimit
            ? vault.countMemoriesByStatus("accepted", { scope, nowMs: request.nowMs })
            : rows.filter((row) => row.status === "accepted").length;
        activeCount += active;
        if (active > readLimit) windowExceeded = true;
        return rows;
      },
    });
    if (request.budgetTokens !== 0 && request.maxIncluded !== 0) {
      logRecallWindow(
        {
          activeCount,
          windowExceeded,
          readLimit,
          durationMs: Math.round(performance.now() - started),
        },
        correlationId ?? randomUUID(),
      );
    }
    return result;
  };
}

import { MEMORY_STATUSES, isMemoryStatusRecallable } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryRecord, MemoryStatus } from "@oscharko-dev/keiko-contracts/memory";
import type { ListByScopeOptions, MemoryQueryPort } from "@oscharko-dev/keiko-memory-retrieval";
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
      options?.technicalName === undefined
        ? vault.listMemoriesByScope(scope, vaultListOptions(options))
        : vault.listMemoriesByTechnicalName(
            scope,
            options.technicalName,
            vaultListOptions(options),
          ),
    // Expired rows are only omitted: read as fields, their bodies are never opened (#4698 review).
    listExpiredByScope: (scope, options) =>
      vault.listMemoryMetadataByScope(scope, vaultListOptions(options)),
    getMemory: (memoryId) => vault.getMemory(memoryId),
    listOutgoingEdges: (memoryId) => vault.listOutgoingEdges(memoryId),
    listIncomingEdges: (memoryId) => vault.listIncomingEdges(memoryId),
    listEdgesForMemories: (memoryIds) => vault.listEdgesForMemories(memoryIds),
  };
}

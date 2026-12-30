import { randomUUID } from "node:crypto";
import type {
  MemoryAuditEvent,
  MemoryId,
  MemoryScope,
  MemoryStatus,
  MemoryWorkflowContext,
  MemoryWorkflowContextOptions,
  MemoryWorkflowPort,
} from "@oscharko-dev/keiko-contracts";
import { MEMORY_STATUSES, isMemoryStatusRecallable } from "@oscharko-dev/keiko-contracts/memory";
import {
  DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
  renderMemoryContextEntry,
  retrieveMemoryContext,
  type MemoryRetrievalRequest,
  type MemoryWordBackground,
} from "@oscharko-dev/keiko-memory-retrieval";
import { renderedVersionOf } from "./memory-admission.js";
import type { MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { recordMemoryAudit, recordMemoryAudits } from "./memory-audit-handler.js";
import { vaultAsQueryPort } from "./memory-query-port.js";
import { isValidCorrelationId } from "./correlation.js";

export type RecallScores = Pick<
  MemoryRetrievalRequest,
  "semanticById" | "semanticMinScore" | "scoredVersions"
>;

interface WorkflowMemoryPortOptions {
  readonly vault: MemoryVaultStore;
  readonly evidenceStore: EvidenceStore;
  readonly runId: string;
  readonly invocationId?: string | undefined;
  readonly redactString: (input: string) => string;
  readonly now?: (() => number) | undefined;
  readonly isEnabled?: (() => boolean) | undefined;
  readonly recallScores?: RecallScores | undefined;
  readonly strictRelevanceProfile?: MemoryRetrievalRequest["strictRelevanceProfile"];
  /** How often the person's own messages state a word, read afresh for each on-demand recall. */
  readonly wordBackground?: (() => MemoryWordBackground) | undefined;
}

function workflowAuditIdentity({ runId, invocationId }: WorkflowMemoryPortOptions): {
  readonly workflowRunId: string;
  readonly invocationId?: string;
} {
  return {
    workflowRunId: runId,
    ...(invocationId === undefined || !isValidCorrelationId(invocationId) ? {} : { invocationId }),
  };
}

function buildRetrievedAudit(
  options: WorkflowMemoryPortOptions,
  occurredAt: number,
  scopes: readonly MemoryScope[],
  matchedMemoryIds: readonly MemoryId[],
): MemoryAuditEvent | undefined {
  if (matchedMemoryIds.length === 0) {
    return undefined;
  }
  return {
    schemaVersion: "1",
    kind: "memory:retrieved",
    ...workflowAuditIdentity(options),
    eventId: randomUUID(),
    occurredAt,
    initiatorSurface: "workflow",
    summary:
      matchedMemoryIds.length === 1
        ? "Retrieved 1 memory for workflow context."
        : `Retrieved ${String(matchedMemoryIds.length)} memories for workflow context.`,
    scopes,
    matchedMemoryIds,
  };
}

function buildWorkflowOmittedAudit(
  options: WorkflowMemoryPortOptions,
  occurredAt: number,
  event: {
    readonly memoryId: MemoryId;
    readonly reason: string;
    readonly scopes: readonly MemoryScope[];
  },
): MemoryAuditEvent {
  return {
    schemaVersion: "1",
    kind: "memory:workflow-omitted",
    eventId: randomUUID(),
    occurredAt,
    initiatorSurface: "workflow",
    summary: `Workflow omitted memory (${event.reason}).`,
    ...workflowAuditIdentity(options),
    scopes: event.scopes,
    omittedMemoryId: event.memoryId,
    reason: event.reason,
  };
}

function recordWorkflowOmittedAudit(
  options: WorkflowMemoryPortOptions,
  now: () => number,
  event: {
    readonly memoryId: MemoryId;
    readonly reason: string;
    readonly scopes: readonly MemoryScope[];
  },
): void {
  recordMemoryAudit(
    {
      evidenceStore: options.evidenceStore,
      redactString: options.redactString,
      now,
    },
    buildWorkflowOmittedAudit(options, now(), event),
  );
}

interface OmittedMemory {
  readonly memoryId: MemoryId;
  readonly reason: string;
}

/**
 * The omission audit of one retrieval. The standing context names each memory it left out and
 * why. An on-demand question a model may repeat records one event with a count per reason, so its
 * audit work and the daily manifest it appends to stay bounded per question (#4698 review).
 */
function buildOmissionAudits(
  options: WorkflowMemoryPortOptions,
  occurredAt: number,
  scopes: readonly MemoryScope[],
  omitted: readonly OmittedMemory[],
  onDemand: boolean,
): readonly MemoryAuditEvent[] {
  if (!onDemand) {
    return omitted.map(({ memoryId, reason }) =>
      buildWorkflowOmittedAudit(options, occurredAt, { memoryId, reason, scopes }),
    );
  }
  if (omitted.length === 0) return [];
  const counts = new Map<string, number>();
  for (const { reason } of omitted) counts.set(reason, (counts.get(reason) ?? 0) + 1);
  return [
    {
      schemaVersion: "1",
      kind: "memory:workflow-omitted-count",
      eventId: randomUUID(),
      occurredAt,
      initiatorSurface: "workflow",
      summary:
        omitted.length === 1
          ? "Workflow question left out 1 memory."
          : `Workflow question left out ${String(omitted.length)} memories.`,
      ...workflowAuditIdentity(options),
      scopes,
      omittedCounts: [...counts].map(([reason, count]) => ({ reason, count })),
    },
  ];
}

function recordWorkflowRetrievalAudits(
  options: WorkflowMemoryPortOptions,
  now: () => number,
  scopes: readonly MemoryScope[],
  matchedMemoryIds: readonly MemoryId[],
  omitted: { readonly memories: readonly OmittedMemory[]; readonly onDemand: boolean },
): void {
  const occurredAt = now();
  const retrievedEvent = buildRetrievedAudit(options, occurredAt, scopes, matchedMemoryIds);
  const events: MemoryAuditEvent[] = retrievedEvent === undefined ? [] : [retrievedEvent];
  events.push(
    ...buildOmissionAudits(options, occurredAt, scopes, omitted.memories, omitted.onDemand),
  );
  recordMemoryAudits(
    {
      evidenceStore: options.evidenceStore,
      redactString: options.redactString,
      now,
    },
    events,
  );
}

// Recall never reads rows whose status keeps them out (#4223), so they cannot crowd a live record
// out of its bounded window. The workflow-omitted audit still names each of them, from its own read
// bounded like the recall window.
const RETIRED_STATUSES: readonly MemoryStatus[] = MEMORY_STATUSES.filter(
  (status) => !isMemoryStatusRecallable(status),
);

function listRetiredOmissions(
  vault: MemoryVaultStore,
  scopes: readonly MemoryScope[],
): readonly { readonly memoryId: MemoryId; readonly reason: string }[] {
  return scopes.flatMap((scope) =>
    vault
      .listMemoriesByScope(scope, {
        includeExpired: true,
        status: RETIRED_STATUSES,
        limit: DEFAULT_LIST_BY_SCOPE_MAX_RESULTS,
      })
      .map((record) => ({ memoryId: record.id, reason: "suppressed-by-status" })),
  );
}

function recordWorkflowUsedAudit(
  options: WorkflowMemoryPortOptions,
  now: () => number,
  event: Parameters<NonNullable<MemoryWorkflowPort["onMemoryUsed"]>>[0],
): void {
  recordMemoryAudit(
    {
      evidenceStore: options.evidenceStore,
      redactString: options.redactString,
      now,
    },
    {
      schemaVersion: "1",
      kind: "memory:workflow-used",
      eventId: randomUUID(),
      occurredAt: now(),
      initiatorSurface: "workflow",
      summary:
        event.memoryIds.length === 1
          ? `Workflow used 1 memory (${event.reason}).`
          : `Workflow used ${String(event.memoryIds.length)} memories (${event.reason}).`,
      ...workflowAuditIdentity(options),
      usedMemoryIds: event.memoryIds,
    },
  );
}

// One question's retrieval request: an on-demand question takes the strict floor, the profile and
// the person's word background; the standing context keeps the permissive floor.
function workflowRetrievalRequest(
  options: WorkflowMemoryPortOptions,
  nowMs: number,
  scopes: readonly MemoryScope[],
  ask: {
    readonly queryText: string | undefined;
    readonly budgetTokens: number | undefined;
    readonly onDemand: boolean;
  },
): MemoryRetrievalRequest {
  const { queryText, budgetTokens, onDemand } = ask;
  return {
    scopes,
    nowMs,
    ...(queryText === undefined ? {} : { queryText }),
    ...(budgetTokens === undefined ? {} : { budgetTokens }),
    ...(onDemand ? options.recallScores : {}),
    strictRelevanceFloor: onDemand,
    strictRelevanceProfile: onDemand ? options.strictRelevanceProfile : undefined,
    ...(onDemand && options.wordBackground !== undefined
      ? { wordBackground: options.wordBackground() }
      : {}),
  };
}

function recallCountsOf(
  result: ReturnType<typeof retrieveMemoryContext>,
): NonNullable<MemoryWorkflowContext["recallCounts"]> {
  return {
    selectedCount: result.included.length,
    belowThresholdCount: result.omitted.filter((item) => item.reason === "below-threshold").length,
    budgetOmittedCount: result.omitted.filter((item) => item.reason === "budget-exceeded").length,
  };
}

function createWorkflowContextGetter(
  options: WorkflowMemoryPortOptions,
  now: () => number,
  queryPort: ReturnType<typeof vaultAsQueryPort>,
): MemoryWorkflowPort["getContextForWorkflow"] {
  return (
    scopes: readonly MemoryScope[],
    queryText?: string,
    budgetTokens?: number,
    contextOptions?: MemoryWorkflowContextOptions,
  ): Promise<MemoryWorkflowContext> => {
    if (options.isEnabled?.() === false) {
      return Promise.resolve({ text: "", includedMemoryIds: [] });
    }
    const onDemand = contextOptions?.onDemand === true;
    const result = retrieveMemoryContext(
      workflowRetrievalRequest(options, now(), scopes, { queryText, budgetTokens, onDemand }),
      queryPort,
    );
    recordWorkflowRetrievalAudits(
      options,
      now,
      scopes,
      result.included.map((item) => item.memoryId),
      {
        // The retired inventory is the same for every question of a run: only the standing context
        // reads and names it.
        memories: onDemand
          ? result.omitted
          : [...result.omitted, ...listRetiredOmissions(options.vault, scopes)],
        onDemand,
      },
    );
    return Promise.resolve({
      ...(onDemand ? { recallCounts: recallCountsOf(result) } : {}),
      text: result.contextBlock.text,
      includedMemoryIds: result.contextBlock.memories.map((item) => item.memoryId),
      entries: result.contextBlock.memories.map((item) => ({
        memoryId: item.memoryId,
        text: renderMemoryContextEntry(item),
        version: renderedVersionOf(item),
      })),
    });
  };
}

export function createWorkflowMemoryPort(options: WorkflowMemoryPortOptions): MemoryWorkflowPort {
  const now = options.now ?? Date.now;
  const queryPort = vaultAsQueryPort(options.vault);

  return {
    getContextForWorkflow: createWorkflowContextGetter(options, now, queryPort),
    onMemoryUsed(event): void {
      if (options.isEnabled?.() === false) return;
      recordWorkflowUsedAudit(options, now, event);
    },
    onMemoryOmitted(event): void {
      if (options.isEnabled?.() === false) return;
      recordWorkflowOmittedAudit(options, now, {
        memoryId: event.memoryId,
        reason: event.reason,
        scopes: [],
      });
    },
  };
}

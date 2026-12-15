// Memory audit handler (Epic #204, Issue #214).
//
// Bridges the vault's structural `MemoryEvent` (memory:inserted / memory:updated /
// memory:deleted / memory:tombstoned / edge:* / embedding:upserted) into the SEMANTIC
// `MemoryAuditEvent` surface defined in @oscharko-dev/keiko-contracts. The handler:
//
//   1. Maps each structural event to one or more semantic kinds by reading the new
//      record's status, pinned flag, and comparing against an in-memory
//      `previousStatus: Map<MemoryId, MemoryStatus>` for transition derivation.
//   2. Builds a redacted summary string (via the BFF redactString closure).
//   3. Appends the audit event to the day's bounded segments in the existing keiko-evidence
//      ledger (runId = `memory-audit-YYYY-MM-DD`, then `….s000001`, …).
//
// Persistence shape: one UTC day is a run of bounded, hash-chained segments
// (memory-audit-ledger.ts); an append rewrites only the day's newest segment, under its lock.
//
// Failure mode: ordinary post-commit bridge errors are caught and reported to the server's redacted
// diagnostic sink (diagnostics-log.ts) so a noncritical audit sink cannot break already-committed
// writes — and so an evidence write that FAILS is visible to an operator instead of vanishing into a
// `console.error` default that production never overrode. Privacy-critical delete/forget uses
// `createMemoryAuditDeleteCommitHandler` below: it writes inside the vault's pre-commit delete hook
// and throws on persistence failure so the memory mutation rolls back instead of committing without
// its audit evidence.
// Corrupt audit manifests are never reset or overwritten; append attempts fail closed and
// preserve the existing artifact for operator investigation.
//
// The composition root seeds the in-memory pre-image cache from the vault's body-free metadata
// before it accepts mutations. That preserves semantic transition classification across restarts
// without loading or retaining memory bodies.
//
// Edge and embedding events are NOT bridged (out of audit scope per the audit invariant
// in @oscharko-dev/keiko-contracts/memory: audit records carry no body or payload, and
// edges + embeddings encode structural derivations the body-level audit already covers
// via the related record mutations).
//
// Retrieval/workflow-specific kinds are NOT vault-derived. The `recordMemoryAudit()`
// helper exported below is the single emission point for those direct audit signals.

import { randomUUID } from "node:crypto";
import type {
  MemoryAuditEvent,
  MemoryId,
  MemoryRecord,
  MemoryStatus,
} from "@oscharko-dev/keiko-contracts";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { MemoryEvent } from "@oscharko-dev/keiko-memory-vault";
import { isValidCorrelationId } from "./correlation.js";
import {
  buildDeletedEvent,
  buildInsertedEvent,
  buildTombstonedEvent,
  buildUpdatedEvent,
  type BuildContext,
} from "./memory-audit-event-builders.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import { sanitizeAuditEvent } from "./memory-scope-sanitizer.js";
import {
  appendMemoryAuditEvents,
  assertMemoryAuditDayWritable,
  auditRunIdFor,
} from "./memory-audit-ledger.js";

// ─── Public types ─────────────────────────────────────────────────────────────

type MemoryAuditSeedRecord = Pick<MemoryRecord, "id" | "status" | "pinned">;

export interface MemoryAuditHandlerOptions {
  readonly evidenceStore: EvidenceStore;
  readonly redactString: (input: string) => string;
  // Optional clock; defaults to Date.now. Injected so tests get deterministic occurredAt.
  readonly now?: () => number;
  // Optional event-id factory; defaults to randomUUID. Injected so tests get stable IDs.
  readonly newEventId?: () => string;
  // Operator diagnostic sink for persistence failures. When absent the shared default stderr sink in
  // diagnostics-log.ts is used — NEVER a bare console call carrying the raw error object.
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  // Explicit persistence-error observer. Overrides the diagnostic sink; kept as the injection seam
  // existing callers and regression pins use.
  readonly onPersistError?: (error: unknown) => void;
}

// Shape shared by both persistence paths below, so the failure reporter has exactly one implementation.
interface AuditPersistFailureContext {
  readonly redactString: (input: string) => string;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly onPersistError?: ((error: unknown) => void) | undefined;
}

// One redacted, correlation-keyed record for an audit-persistence failure.
//
// The previous default was `console.error("…", error)`: it handed the RAW error object (message and
// stack) to a channel no production assembly ever overrode. That made a failed evidence write both
// invisible to operators and capable of carrying the very content this module exists to redact.
// Routing through the server's single diagnostic sink fixes both — `serverDiagnosticFromError`
// extracts only the content-free shape (class, machine code) and never reads `.message`.
function reportAuditPersistFailure(
  options: AuditPersistFailureContext,
  source: string,
  runId: string,
  error: unknown,
): void {
  if (options.onPersistError !== undefined) {
    options.onPersistError(error);
    return;
  }
  // Reuses the date-bucket runId the failed append targeted (ADR-0173 D5 / g12, mirroring
  // gitDelivery/mutationEvidenceLedger.ts's `evidenceCorrelationId`) instead of a disconnected
  // fresh mint, so an operator can join this diagnostic back to the SAME bucket's other audit
  // evidence. Re-validated against `isValidCorrelationId` rather than trusted blindly.
  const correlationId = isValidCorrelationId(runId) ? runId : randomUUID();
  emitServerDiagnostic(
    options.diagnostics,
    serverDiagnosticFromError({
      correlationId,
      operation: "memory.audit.persist",
      source,
      error,
      summary: "Audit or evidence persistence failed.",
      redact: options.redactString,
    }),
  );
}

export type MemoryAuditHandler = ((event: MemoryEvent) => void) & {
  readonly seed: (records: readonly MemoryAuditSeedRecord[]) => void;
};

// ─── Persistence ──────────────────────────────────────────────────────────────
// The ledger's bounded, hash-chained day segments live in memory-audit-ledger.ts (#4698).

export { auditRunIdFor, RUNID_PREFIX, verifyMemoryAuditHashChain } from "./memory-audit-ledger.js";

function appendAuditEvents(
  store: EvidenceStore,
  runId: string,
  events: readonly MemoryAuditEvent[],
): void {
  appendMemoryAuditEvents(store, runId, events);
}

export function assertMemoryAuditWritable(store: EvidenceStore, nowMs: number): void {
  assertMemoryAuditDayWritable(store, auditRunIdFor(nowMs));
}

// ─── Public factory ───────────────────────────────────────────────────────────

export function createMemoryAuditHandler(options: MemoryAuditHandlerOptions): MemoryAuditHandler {
  const now = options.now ?? ((): number => Date.now());
  const newEventId = options.newEventId ?? ((): string => randomUUID());
  const previousStatus = new Map<MemoryId, MemoryStatus>();
  const previousPinned = new Map<MemoryId, boolean>();
  let seeded = false;
  let processedEvent = false;

  const handler = (event: MemoryEvent): void => {
    processedEvent = true;
    const ctx: BuildContext = {
      occurredAt: now(),
      newEventId,
      redactString: options.redactString,
    };
    const auditEvent = mapVaultEvent(event, previousStatus, previousPinned, ctx);
    updateStateCache(event, previousStatus, previousPinned);
    if (auditEvent === undefined) {
      return;
    }
    const runId = auditRunIdFor(auditEvent.occurredAt);
    try {
      appendAuditEvents(options.evidenceStore, runId, [
        sanitizeAuditEvent(auditEvent, options.redactString),
      ]);
    } catch (error) {
      reportAuditPersistFailure(options, "memory-audit-handler.bridge", runId, error);
    }
  };
  return Object.assign(handler, {
    seed: (records: readonly MemoryAuditSeedRecord[]): void => {
      if (seeded || processedEvent) {
        throw new Error("MemoryAuditHandler.seed() may only be called once before mutations.");
      }
      seeded = true;
      seedStateCache(records, previousStatus, previousPinned);
    },
  });
}

function seedStateCache(
  records: readonly MemoryAuditSeedRecord[],
  previousStatus: Map<MemoryId, MemoryStatus>,
  previousPinned: Map<MemoryId, boolean>,
): void {
  previousStatus.clear();
  previousPinned.clear();
  for (const record of records) {
    previousStatus.set(record.id, record.status);
    previousPinned.set(record.id, record.pinned);
  }
}

function mapVaultEvent(
  event: MemoryEvent,
  previousStatus: Map<MemoryId, MemoryStatus>,
  previousPinned: Map<MemoryId, boolean>,
  ctx: BuildContext,
): MemoryAuditEvent | undefined {
  switch (event.kind) {
    case "memory:inserted":
      return buildInsertedEvent(event.record, ctx);
    case "memory:updated":
      return mapUpdatedVaultEvent(event, previousStatus, previousPinned, ctx);
    case "memory:tombstoned":
      return buildTombstonedEvent(event.tombstone, ctx);
    case "memory:deleted":
      return mapDeletedVaultEvent(event, ctx);
    case "edge:inserted":
    case "edge:deleted":
    case "embedding:upserted":
      // Edge and embedding events are out of audit scope.
      return undefined;
    default:
      return undefined;
  }
}

function mapUpdatedVaultEvent(
  event: Extract<MemoryEvent, { readonly kind: "memory:updated" }>,
  previousStatus: ReadonlyMap<MemoryId, MemoryStatus>,
  previousPinned: ReadonlyMap<MemoryId, boolean>,
  ctx: BuildContext,
): MemoryAuditEvent | undefined {
  return buildUpdatedEvent(
    event.record,
    event.previous?.status ?? previousStatus.get(event.record.id),
    event.previous?.pinned ?? previousPinned.get(event.record.id),
    ctx,
  );
}

function mapDeletedVaultEvent(
  event: Extract<MemoryEvent, { readonly kind: "memory:deleted" }>,
  ctx: BuildContext,
): MemoryAuditEvent | undefined {
  return event.tombstoned ? undefined : buildDeletedEvent(event.memoryId, event.scope, ctx);
}

function updateStateCache(
  event: MemoryEvent,
  previousStatus: Map<MemoryId, MemoryStatus>,
  previousPinned: Map<MemoryId, boolean>,
): void {
  switch (event.kind) {
    case "memory:inserted":
    case "memory:updated":
      previousStatus.set(event.record.id, event.record.status);
      previousPinned.set(event.record.id, event.record.pinned);
      return;
    case "memory:deleted":
      previousStatus.delete(event.memoryId);
      previousPinned.delete(event.memoryId);
      return;
    case "memory:tombstoned":
      previousStatus.delete(event.tombstone.memoryId);
      previousPinned.delete(event.tombstone.memoryId);
      return;
    default:
      return;
  }
}

// ─── Direct emission helper ───────────────────────────────────────────────────
// Used by retrieval (#210) and workflow (#213) wiring to emit direct audit events,
// bypassing the vault bridge when no structural vault mutation exists.
// Failures are swallowed and reported through the same channel as the bridge.

export interface RecordMemoryAuditOptions {
  readonly evidenceStore: EvidenceStore;
  readonly now?: () => number;
  /**
   * REQUIRED — this is the evidence-redaction boundary, and it fails closed.
   *
   * This field used to be optional with `?? (input) => input`: an IDENTITY default. Every caller that
   * simply forgot it — `{ evidenceStore: deps.evidenceStore }` was the common shape — silently
   * persisted UNREDACTED summaries and scope coordinates into the on-disk audit ledger, and nothing
   * failed. A redactor that must be named cannot be forgotten: a caller with no redactor now does not
   * compile, rather than writing raw content to evidence.
   */
  readonly redactString: (input: string) => string;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly onPersistError?: (error: unknown) => void;
  readonly required?: boolean;
}

/**
 * The store-plus-redactor pair a subsystem threads when it emits audit events several call layers away
 * from the request that owns the redactor (the maintenance pass is the case this exists for). Threading
 * the pair instead of a bare `EvidenceStore` is what makes the redactor structurally impossible to drop
 * on the way down: there is no intermediate signature that carries a store WITHOUT its redactor.
 */
export interface MemoryAuditSink {
  readonly evidenceStore: EvidenceStore;
  readonly redactString: (input: string) => string;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}

export function recordMemoryAudit(
  options: RecordMemoryAuditOptions,
  event: MemoryAuditEvent,
): void {
  recordMemoryAudits(options, [event]);
}

export function recordMemoryAudits(
  options: RecordMemoryAuditOptions,
  events: readonly MemoryAuditEvent[],
): void {
  if (events.length === 0) {
    return;
  }
  const redactString = options.redactString;
  const eventsByRunId = new Map<string, MemoryAuditEvent[]>();
  for (const event of events) {
    const runId = auditRunIdFor(event.occurredAt);
    const bucket = eventsByRunId.get(runId);
    if (bucket === undefined) {
      eventsByRunId.set(runId, [sanitizeAuditEvent(event, redactString)]);
    } else {
      bucket.push(sanitizeAuditEvent(event, redactString));
    }
  }
  for (const [runId, bucket] of eventsByRunId) {
    try {
      appendAuditEvents(options.evidenceStore, runId, bucket);
    } catch (error) {
      if (options.required === true) {
        throw error;
      }
      reportAuditPersistFailure(options, "memory-audit-handler.direct", runId, error);
    }
  }
}

export function createMemoryAuditDeleteCommitHandler(
  options: MemoryAuditHandlerOptions,
): (events: readonly MemoryEvent[]) => void {
  const now = options.now ?? ((): number => Date.now());
  const newEventId = options.newEventId ?? ((): string => randomUUID());
  return (events: readonly MemoryEvent[]): void => {
    const auditEvents: MemoryAuditEvent[] = [];
    for (const event of events) {
      switch (event.kind) {
        case "memory:deleted":
          if (!event.tombstoned) {
            auditEvents.push(
              buildDeletedEvent(event.memoryId, event.scope, {
                occurredAt: now(),
                newEventId,
                redactString: options.redactString,
              }),
            );
          }
          break;
        case "memory:tombstoned":
          auditEvents.push(
            buildTombstonedEvent(event.tombstone, {
              occurredAt: now(),
              newEventId,
              redactString: options.redactString,
            }),
          );
          break;
        default:
          break;
      }
    }
    recordMemoryAudits(
      {
        evidenceStore: options.evidenceStore,
        redactString: options.redactString,
        required: true,
        ...(options.diagnostics === undefined ? {} : { diagnostics: options.diagnostics }),
        ...(options.onPersistError === undefined ? {} : { onPersistError: options.onPersistError }),
      },
      auditEvents,
    );
  };
}

// ─── No-op handler ────────────────────────────────────────────────────────────
// Used when no evidence store is configured (legacy tests, tooling). Keeps the
// `onMemoryEvent` port wired so the vault doesn't have to special-case undefined.

export function createNoopMemoryAuditHandler(): MemoryAuditHandler {
  return Object.assign((_: MemoryEvent): void => undefined, {
    seed: (_records: readonly MemoryAuditSeedRecord[]): void => undefined,
  });
}

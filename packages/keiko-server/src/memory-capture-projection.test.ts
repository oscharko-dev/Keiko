import { describe, expect, it, vi } from "vitest";
import { CODING_WORKBENCH_MODES } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import type {
  MemoryAuditEvent,
  MemoryId,
  MemoryRecord,
  MemoryScope,
} from "@oscharko-dev/keiko-contracts";
import {
  MEMORY_SCOPE_KINDS,
  MEMORY_SOURCE_KINDS,
  type UserId,
} from "@oscharko-dev/keiko-contracts/memory";
import { createAuditRedactor, createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import {
  MEMORY_CAPTURE_DECISION_LOG_MODES,
  MEMORY_CAPTURE_DECISION_LOG_OUTCOMES,
  MEMORY_CAPTURE_DECISION_LOG_REASONS,
  MEMORY_CAPTURE_DECISION_LOG_SCOPE_KINDS,
  MEMORY_CAPTURE_DECISION_LOG_SOURCE_KINDS,
} from "./memory-capture-decision-log.js";
import {
  buildMemoryCaptureDecisionAuditEvent,
  CAPTURE_DECISION_OUTCOMES,
  CAPTURE_DECISION_REASONS,
  MemoryCaptureProjectionReadError,
  projectMemoryCaptureDecisions,
  replayMemoryCaptureAuditLedger,
} from "./memory-capture-projection.js";
import { recordMemoryAudit } from "./memory-audit-handler.js";
import { sanitizeMemoryScope } from "./memory-scope-sanitizer.js";

function userId(value: string): UserId {
  return value as UserId;
}

const OWN_SCOPE: MemoryScope = { kind: "user", userId: userId("operator-a") };

// Real security-layer redactor: `recordMemoryAudit` requires one by name, so a fixture must not
// reinstate the identity default that made the evidence-redaction boundary fail open.
const TEST_AUDIT_REDACT: (input: string) => string = createAuditRedactor({}, {});

function memoryId(value: string): MemoryId {
  return value as MemoryId;
}

function record(id: string, scope: MemoryScope = OWN_SCOPE): MemoryRecord {
  return {
    id: memoryId(id),
    schemaVersion: "1",
    scope,
    type: "semantic-fact",
    body: `governed excerpt for ${id}`,
    provenance: {
      sourceKind: "system-default",
      capturedAt: 100,
      confidence: 0.8,
      sensitivity: "public",
    },
    validity: { validFrom: 100 },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: 100,
    updatedAt: 100,
  };
}

function captureEvent(
  id: string,
  occurredAt: number,
  outcome: "captured" | "proposed" | "auto-accepted" | "rejected" = "auto-accepted",
): MemoryAuditEvent {
  return buildMemoryCaptureDecisionAuditEvent({
    eventId: `event-${id}`,
    occurredAt,
    outcome,
    scope: OWN_SCOPE,
    mode: outcome === "proposed" ? "governed-assist" : "autonomous-delivery",
    initiatorSurface: "conversation-center",
    sourceKind: "system-default",
    reason: outcome === "proposed" ? "mode-requires-approval" : "governance-auto-accepted",
    memoryId: memoryId(id),
  });
}

type ForgottenAuditEvent = Extract<MemoryAuditEvent, { readonly kind: "memory:forgotten" }>;

// Mirrors buildTombstonedEvent: the vault derives every tombstone event, so its initiator surface
// is "system" and only the tombstone's forgetter surface says who asked for the forget. `null` is an
// event written before #4206, which carries no forgetter surface.
function forgottenEvent(
  id: string,
  occurredAt: number,
  forgetterSurface: string | null = "memory-center",
): ForgottenAuditEvent {
  return {
    schemaVersion: "1",
    kind: "memory:forgotten",
    eventId: `forgot-${id}-${String(occurredAt)}`,
    occurredAt,
    initiatorSurface: "system",
    summary: `memory forgotten (surface=${forgetterSurface ?? "unknown"})`,
    memoryId: memoryId(id),
    scope: OWN_SCOPE,
    tombstoned: true,
    ...(forgetterSurface === null ? {} : { forgetterSurface }),
  };
}

function permutations<T>(values: readonly T[]): readonly (readonly T[])[] {
  if (values.length <= 1) return [values];
  return values.flatMap((value, index) =>
    permutations(values.filter((_, candidateIndex) => candidateIndex !== index)).map((tail) => [
      value,
      ...tail,
    ]),
  );
}

describe("memory capture projection", () => {
  // The decision line names exactly what a capture decision can carry (#4206): the catalog generator
  // reads its closed values from the log module, so they are written out there and pinned here.
  it("logs every value a capture decision can carry, and nothing else", () => {
    expect(MEMORY_CAPTURE_DECISION_LOG_OUTCOMES).toEqual(CAPTURE_DECISION_OUTCOMES);
    expect(MEMORY_CAPTURE_DECISION_LOG_REASONS).toEqual(
      CAPTURE_DECISION_REASONS.filter((reason) => reason !== "forgotten-by-person"),
    );
    expect(MEMORY_CAPTURE_DECISION_LOG_MODES).toEqual(CODING_WORKBENCH_MODES);
    expect(MEMORY_CAPTURE_DECISION_LOG_SCOPE_KINDS).toEqual(MEMORY_SCOPE_KINDS);
    expect(MEMORY_CAPTURE_DECISION_LOG_SOURCE_KINDS).toEqual(MEMORY_SOURCE_KINDS);
  });

  it("replays capture decisions with deterministic newest-first ordering and stable ties", () => {
    const events = [
      captureEvent("older", 100),
      captureEvent("tie-first", 200, "proposed"),
      captureEvent("tie-second", 200),
    ];
    const options = {
      since: 0,
      order: "desc" as const,
      authorizedScopes: [OWN_SCOPE],
      liveRecords: [record("older"), record("tie-first"), record("tie-second")],
    };

    const first = projectMemoryCaptureDecisions(events, options);
    const replay = projectMemoryCaptureDecisions(events, options);

    expect(first).toEqual(replay);
    expect(first.map((decision) => decision.memoryId)).toEqual([
      "tie-second",
      "tie-first",
      "older",
    ]);
    expect(first.map((decision) => decision.outcome)).toEqual([
      "auto-accepted",
      "proposed",
      "auto-accepted",
    ]);
    expect(first[0]?.provenance).toEqual({
      initiatorSurface: "conversation-center",
      sourceKind: "system-default",
    });
    expect(
      projectMemoryCaptureDecisions(events, { ...options, order: "asc" }).map(
        (decision) => decision.memoryId,
      ),
    ).toEqual(["older", "tie-first", "tie-second"]);
  });

  it("suppresses a forgotten id monotonically across every capture/forget interleaving", () => {
    const capture = captureEvent("forgotten", 100);
    const forgotten = forgottenEvent("forgotten", 200);
    const unrelated = captureEvent("kept", 150);
    const liveRecords = [record("forgotten"), record("kept")];

    for (const events of permutations([capture, forgotten, unrelated])) {
      const projected = projectMemoryCaptureDecisions(events, {
        since: 0,
        order: "desc",
        authorizedScopes: [OWN_SCOPE],
        liveRecords,
      });
      // The forgotten record is never named again: its capture decision is gone, and the forget
      // itself is a record-free Journal entry (#4206).
      const captures = projected.filter((decision) => decision.outcome !== "forgotten");
      expect(captures.map((decision) => decision.memoryId)).toEqual(["kept"]);
      const forgets = projected.filter((decision) => decision.outcome === "forgotten");
      expect(forgets).toHaveLength(1);
      expect(forgets[0]).not.toHaveProperty("memoryId");
    }
  });

  it("shows a person's forget as a content-free Journal entry and leaves housekeeping out", () => {
    const deletedWithoutTombstone: ForgottenAuditEvent = {
      ...forgottenEvent("replaced", 260),
      tombstoned: false,
    };
    const otherScope: MemoryScope = { kind: "user", userId: userId("operator-b") };
    const elsewhere: ForgottenAuditEvent = {
      ...forgottenEvent("elsewhere", 270),
      scope: otherScope,
    };
    const projected = projectMemoryCaptureDecisions(
      [
        forgottenEvent("forgotten", 250),
        forgottenEvent("said-in-chat", 240, "chat-statement"),
        forgottenEvent("expired", 230, "retention"),
        forgottenEvent("swept", 220, "memory-maintenance"),
        forgottenEvent("before-4206", 210, null),
        deletedWithoutTombstone,
        elsewhere,
        { ...forgottenEvent("early", 10) },
      ],
      { since: 100, order: "desc", authorizedScopes: [OWN_SCOPE], liveRecords: [] },
    );
    // The Journal shows the scope the projection publishes, never the raw user id.
    const shownScope = sanitizeMemoryScope(OWN_SCOPE, (value) => value);
    expect(projected).toEqual([
      {
        eventId: "forgot-forgotten-250",
        outcome: "forgotten",
        scope: shownScope,
        provenance: {
          initiatorSurface: "system",
          sourceKind: "explicit-user-instruction",
          forgetterSurface: "memory-center",
        },
        occurredAt: 250,
        reason: "forgotten-by-person",
      },
      {
        eventId: "forgot-said-in-chat-240",
        outcome: "forgotten",
        scope: shownScope,
        provenance: {
          initiatorSurface: "system",
          sourceKind: "explicit-user-instruction",
          forgetterSurface: "chat-statement",
        },
        occurredAt: 240,
        reason: "forgotten-by-person",
      },
    ]);
    expect(JSON.stringify(projected)).not.toContain("operator-a");
  });

  it("drops absent persisted records but keeps record-free rejections content-free", () => {
    const rejected = buildMemoryCaptureDecisionAuditEvent({
      eventId: "event-rejected",
      occurredAt: 300,
      outcome: "rejected",
      scope: OWN_SCOPE,
      mode: "autonomous-delivery",
      initiatorSurface: "conversation-center",
      sourceKind: "system-default",
      reason: "credential-shape",
    });
    const decisions = projectMemoryCaptureDecisions([captureEvent("absent", 200), rejected], {
      since: 0,
      order: "desc",
      authorizedScopes: [OWN_SCOPE],
      liveRecords: [],
    });

    expect(decisions).toHaveLength(1);
    expect(decisions[0]).toEqual(
      expect.objectContaining({
        outcome: "rejected",
        mode: "autonomous-delivery",
        reason: "credential-shape",
      }),
    );
    expect(decisions[0]).not.toHaveProperty("memoryId");
    expect(decisions[0]).not.toHaveProperty("body");
    expect(decisions[0]).not.toHaveProperty("bodyExcerpt");
    expect(decisions[0]).not.toHaveProperty("currentStatus");
  });

  // The Journal is projected from the capture ledger, but the record keeps living after the
  // capture decision: it can be accepted from the review queue, the detail view, or the
  // maintenance sweep. The audit outcome stays what it was; the projection additionally reports
  // the record's CURRENT status so the Journal cannot present a stale disposition or offer an
  // action the record no longer admits.
  it.each([
    ["accepted" as const, "proposed" as const],
    ["proposed" as const, "proposed" as const],
    ["archived" as const, "auto-accepted" as const],
  ])("reports the live %s status alongside the original %s capture outcome", (status, outcome) => {
    const decisions = projectMemoryCaptureDecisions([captureEvent("m-1", 100, outcome)], {
      since: 0,
      order: "desc",
      authorizedScopes: [OWN_SCOPE],
      liveRecords: [{ ...record("m-1"), status }],
    });

    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.outcome).toBe(outcome);
    expect(decisions[0]?.currentStatus).toBe(status);
  });

  it("filters decisions by since and exact authorized scope coordinates", () => {
    const foreignScope: MemoryScope = { kind: "user", userId: userId("operator-b") };
    const foreign = buildMemoryCaptureDecisionAuditEvent({
      eventId: "event-foreign",
      occurredAt: 400,
      outcome: "auto-accepted",
      scope: foreignScope,
      mode: "supervised-coding",
      initiatorSurface: "conversation-center",
      sourceKind: "system-default",
      reason: "governance-auto-accepted",
      memoryId: memoryId("foreign"),
    });
    const decisions = projectMemoryCaptureDecisions([captureEvent("old", 100), foreign], {
      since: 200,
      order: "desc",
      authorizedScopes: [OWN_SCOPE],
      liveRecords: [record("old"), record("foreign", foreignScope)],
    });

    expect(decisions).toEqual([]);
  });

  it("replays the existing hash-chained evidence manifests", () => {
    const store = createInMemoryEvidenceStore();
    const event = captureEvent("chained", 100);
    recordMemoryAudit({ evidenceStore: store, redactString: TEST_AUDIT_REDACT }, event);

    const replayed = replayMemoryCaptureAuditLedger(store, 0);
    expect(replayed).toHaveLength(1);
    expect(replayed[0]).toEqual(
      expect.objectContaining({
        eventId: event.eventId,
        kind: event.kind,
        memoryId: memoryId("chained"),
        summary: event.summary,
      }),
    );
    expect(replayed[0]).toHaveProperty("integrity.sequence", 0);
    expect(replayed[0]).not.toEqual(expect.objectContaining({ scope: OWN_SCOPE }));
  });

  it.each([true, false])(
    "enumerates the evidence store only once (prefix support: %s)",
    (prefix) => {
      const store = createInMemoryEvidenceStore();
      const events = [captureEvent("first", 100), captureEvent("second", 86_400_000)];
      for (const event of events) {
        recordMemoryAudit({ evidenceStore: store, redactString: TEST_AUDIT_REDACT }, event);
      }
      const list = vi.fn(store.list);
      const listByPrefix = vi.fn((value: string) =>
        store.list().filter((id) => id.startsWith(value)),
      );
      const evidence = { ...store, list, ...(prefix ? { listByPrefix } : {}) };

      expect(replayMemoryCaptureAuditLedger(evidence, 0).map((event) => event.eventId)).toEqual(
        events.map((event) => event.eventId),
      );
      expect(list).toHaveBeenCalledTimes(prefix ? 0 : 1);
      expect(listByPrefix.mock.calls).toEqual(prefix ? [["memory-audit-"]] : []);
    },
  );

  it("fails closed when a relevant audit manifest is tampered", () => {
    const store = createInMemoryEvidenceStore();
    recordMemoryAudit(
      { evidenceStore: store, redactString: TEST_AUDIT_REDACT },
      captureEvent("tampered", 100),
    );
    const [runId] = store.list();
    expect(runId).toBeDefined();
    const original = store.get(runId ?? "") ?? "";
    store.put(runId ?? "", original.replace("auto-accepted", "captured"));

    expect(() => replayMemoryCaptureAuditLedger(store, 0)).toThrow(
      MemoryCaptureProjectionReadError,
    );
  });

  it("fails closed when an audit manifest disappears after the listing", () => {
    const store = createInMemoryEvidenceStore();
    recordMemoryAudit(
      { evidenceStore: store, redactString: TEST_AUDIT_REDACT },
      captureEvent("missing", 100),
    );
    const evidence = { ...store, get: (): undefined => undefined };

    expect(() => replayMemoryCaptureAuditLedger(evidence, 0)).toThrow(
      MemoryCaptureProjectionReadError,
    );
  });
});

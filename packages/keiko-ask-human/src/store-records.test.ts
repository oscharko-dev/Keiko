import { describe, expect, it } from "vitest";
import type { AskHumanRequestRecord, AskHumanSettlement } from "./ports.js";
import {
  readOpenRecords,
  readRequestRecord,
  readRunRecord,
  writeRequestRecord,
} from "./store-records.js";

const run = { surface: "chat", runId: "turn-1", revision: 1 } as const;
const request: AskHumanRequestRecord = {
  ...run,
  requestId: "question-1",
  kind: "needs_source",
  question: "Which revision is current?",
  why: "The signed copy is in an offline archive.",
  reference: "Release register",
  asker: { clientLabel: "Chat", modelLabel: "local" },
  createdAt: 100,
  repeatDigest: "a".repeat(64),
  correlationId: "request-1",
  presentation: "shown",
  resumeClaimed: false,
};
const attachment = {
  materialId: "attachment-1",
  title: "Errata",
  text: "Revision 9",
  provenance: "human-supplied",
  suppliedAt: "2026-12-01T10:00:00Z",
  digest: "b".repeat(64),
  bytes: 10,
  reduced: false,
} as const;

function row(value: AskHumanRequestRecord): Readonly<Record<string, unknown>> {
  const [id, surface, runId, revision, settled, digest, record] = writeRequestRecord(value);
  return { id, surface, run_id: runId, revision, settled, repeat_digest: digest, record };
}

function withRecord(value: unknown): string {
  return JSON.stringify(value);
}

describe("the request index and its persisted payload", () => {
  it("preserves open order and distinguishes a missing row from a corrupt one", () => {
    const next = { ...request, requestId: "question-2", runId: "turn-2" };
    expect(readOpenRecords([row(request), row(next)])).toStrictEqual([request, next]);
    expect(readRequestRecord(undefined)).toBeUndefined();
    expect(readRunRecord(undefined)).toBeUndefined();
    expect(() => readOpenRecords([row(request), { ...row(next), id: "question-1" }])).toThrow();
  });

  it.each<AskHumanSettlement>([
    { outcome: "answered", answer: { text: "See errata", material: [attachment] }, settledAt: 120 },
    { outcome: "declined", reason: "person_declined", settledAt: 125 },
    { outcome: "declined", reason: "stopped_asking", settledAt: 126 },
    { outcome: "dismissed", settledAt: 127 },
    { outcome: "run_ended", settledAt: 128 },
  ])("round-trips $outcome and the consumed receipt", (settlement) => {
    const finished = { ...request, settlement, revision: 3, resumeClaimed: true };
    const saved = row(finished);
    expect(saved).toMatchObject({ settled: 1, revision: 3, id: request.requestId });
    expect(readRequestRecord(saved)).toStrictEqual(finished);
    expect(() => readRequestRecord({ ...saved, settled: 0 })).toThrow();
  });

  it.each([
    { revision: 2 },
    { surface: "workbench" },
    { run_id: "another-turn" },
    { settled: 1 },
    { repeat_digest: "b".repeat(64) },
    { record: null },
    { record: "[]" },
    { record: "{" },
  ])("refuses a corrupt or misbound index row %o", (override) => {
    expect(() => readRequestRecord({ ...row(request), ...override })).toThrow();
  });

  it.each([
    { kind: "unknown" },
    { question: 3 },
    { reference: [] },
    { resumeClaimed: true },
    { resumeClaimed: "false" },
    { presentation: "hidden" },
    { asker: { clientLabel: 2 } },
    { createdAt: 9e15 },
    { internalNote: "unsupported" },
  ])("refuses an unsafe stored question %o", (change) => {
    const record = withRecord({ ...request, ...change });
    expect(() => readRequestRecord({ ...row(request), record })).toThrow();
  });
});

describe("answer material on restart", () => {
  it.each([
    { provenance: "model" },
    { bytes: -1 },
    { title: 9 },
    { reduced: 0 },
    { text: false },
    { metadata: "unexpected" },
  ])("rejects malformed or misattributed evidence %o", (change) => {
    const answer = { material: [{ ...attachment, ...change }] };
    const settlement = { outcome: "answered", settledAt: 104, answer };
    const record = withRecord({ ...request, settlement });
    expect(() => readRequestRecord({ ...row(request), settled: 1, record })).toThrow();
  });

  it.each([
    { outcome: "answered", answer: { material: {}, text: "n/a" } },
    { outcome: "answered", answer: { material: [], grant: true } },
    { outcome: "declined", reason: "other" },
    { outcome: "unknown" },
    { outcome: "dismissed", settledAt: 2.5 },
  ])("refuses an unsupported decision %o", (value) => {
    const record = withRecord({ ...request, settlement: { settledAt: 110, ...value } });
    expect(() => readRequestRecord({ ...row(request), settled: 1, record })).toThrow();
  });
});

describe("run records on restart", () => {
  const saved = { surface: run.surface, run_id: run.runId, revision: run.revision };
  const entry = { ...run, state: "active", requestCount: 1, openRequestId: request.requestId };

  it("retains the open request of the exact owning run", () => {
    expect(readRunRecord({ ...saved, record: withRecord(entry) })).toStrictEqual(entry);
  });

  it.each([{ state: "unknown" }, { requestCount: -1 }, { openRequestId: 1 }])(
    "refuses invalid recovery state %o",
    (patch) => {
      expect(() =>
        readRunRecord({ ...saved, record: withRecord({ ...entry, ...patch }) }),
      ).toThrow();
    },
  );
});

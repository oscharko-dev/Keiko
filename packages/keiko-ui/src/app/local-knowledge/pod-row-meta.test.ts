import { describe, expect, it } from "vitest";
import type { LocalKnowledgeCapsuleRunSummary } from "@oscharko-dev/keiko-contracts";
import { translateLocalKnowledge, type I18nTranslate } from "./local-knowledge-i18n";
import { rowRunMeta, rowRunProgress } from "./pod-row-meta";

const de: I18nTranslate = (key, values) => translateLocalKnowledge("de", key, values);
const en: I18nTranslate = (key, values) => translateLocalKnowledge("en", key, values);
const MIN = 60_000;
// 18:30 local time, so "today, 17:12" holds in every time zone the test runs in.
const CLOCK = new Date(2026, 11, 18, 18, 30).getTime();
const WHEN = { now: CLOCK, locale: "de-DE" } as const;

function run(
  overrides: Partial<LocalKnowledgeCapsuleRunSummary> = {},
): LocalKnowledgeCapsuleRunSummary {
  return {
    status: "running",
    startedAt: 0,
    totalDocuments: 5,
    processedDocuments: 2,
    failedDocuments: 0,
    skippedDocuments: 0,
    resumableDocuments: 0,
    ...overrides,
  };
}

describe("rowRunMeta", () => {
  it("says which document runs, and about how long is left only when an estimate exists", () => {
    const input = { kind: "processing", run: run(), documents: "5 Dokumente", ...WHEN } as const;
    expect(rowRunMeta({ ...input, remainingMs: undefined }, de)).toBe("Dokument 3 von 5");
    expect(rowRunMeta({ ...input, remainingMs: 25 * MIN }, de)).toBe(
      "Dokument 3 von 5 · noch etwa 25 Min.",
    );
    expect(rowRunMeta({ ...input, remainingMs: 25 * MIN }, en)).toBe(
      "Document 3 of 5 · about 25 min left",
    );
  });

  it("stops claiming the last document while discovery can still extend the total", () => {
    const input = {
      kind: "processing",
      run: run({ totalDocuments: 22, processedDocuments: 22 }),
      documents: "",
      remainingMs: undefined,
      ...WHEN,
    } as const;
    expect(rowRunMeta(input, en)).toBeUndefined();
  });

  it("names a measured search model wait in place of the estimate", () => {
    const input = {
      kind: "processing",
      run: run({ searchModelWaitMs: 12000 }),
      documents: "",
      remainingMs: MIN,
      ...WHEN,
    } as const;
    expect(rowRunMeta(input, en)).toBe("Search model answers slowly · Keiko keeps waiting (12 s)");
    expect(rowRunMeta(input, de)).toBe("Suchmodell antwortet langsam · Keiko wartet weiter (12 s)");
  });

  it("says that a pod which is processed again keeps answering", () => {
    const input = {
      kind: "processing",
      run: run(),
      documents: "",
      answering: true,
      ...WHEN,
    } as const;
    expect(rowRunMeta({ ...input, remainingMs: undefined }, de)).toBe(
      "Dokument 3 von 5 · antwortet weiter",
    );
    expect(rowRunMeta({ ...input, remainingMs: 25 * MIN }, en)).toBe(
      "Document 3 of 5 · about 25 min left · keeps answering",
    );
  });

  it("does not diagnose a network outage when the model may have declined a document", () => {
    const failed = {
      ...WHEN,
      kind: "failed",
      documents: "",
      remainingMs: undefined,
      run: run({ status: "failed", lastErrorCode: "EMBEDDING_ADAPTER_FAILED" }),
    } as const;
    expect(rowRunMeta(failed, en)).toBe("Stopped: the search model could not process this pod");
    expect(rowRunMeta(failed, de)).toBe(
      "Gestoppt: Das Suchmodell konnte diesen Pod nicht verarbeiten",
    );
  });

  it("uses the document count for a paused single document in both languages", () => {
    const paused = {
      ...WHEN,
      kind: "paused",
      documents: "",
      remainingMs: undefined,
      run: run({ status: "cancelled", totalDocuments: 1, processedDocuments: 0 }),
    } as const;
    expect(rowRunMeta(paused, de)).toBe("1 Dokument");
    expect(rowRunMeta(paused, en)).toBe("1 document");
  });

  it("names a kept place for a paused pod only when a checkpoint keeps one", () => {
    const paused = { kind: "paused", documents: "", remainingMs: undefined, ...WHEN } as const;
    expect(rowRunMeta({ ...paused, run: run({ status: "cancelled" }) }, de)).toBe("2 von 5 fertig");
    expect(
      rowRunMeta({ ...paused, run: run({ status: "cancelled", resumableDocuments: 1 }) }, de),
    ).toBe("2 von 5 fertig · Fortschritt gespeichert");
  });

  it("words the interrupted, partly read, failed and ready rows", () => {
    const base = { documents: "5 Dokumente", remainingMs: undefined, ...WHEN } as const;
    expect(rowRunMeta({ ...base, kind: "interrupted", run: run() }, de)).toBe(
      "Keiko wurde beendet · Fortschritt gespeichert",
    );
    expect(
      rowRunMeta(
        {
          ...base,
          kind: "partly-read",
          run: run({ status: "succeeded", processedDocuments: 4, failedDocuments: 1 }),
        },
        de,
      ),
    ).toBe("4 von 5 eingelesen · 1 Dokument nicht lesbar");
    // Documents the search model could not take are not unreadable files.
    expect(
      rowRunMeta(
        {
          ...base,
          kind: "partly-read",
          run: run({
            status: "succeeded",
            processedDocuments: 3,
            failedDocuments: 2,
            lastErrorCode: "EMBEDDING_ADAPTER_FAILED",
          }),
        },
        de,
      ),
    ).toBe("3 von 5 eingelesen · 2 vom Suchmodell nicht verarbeitet");
    expect(
      rowRunMeta(
        {
          ...base,
          kind: "failed",
          run: run({ status: "failed", lastErrorCode: "EMBEDDING_GATEWAY_UNAVAILABLE" }),
        },
        de,
      ),
    ).toBe("Gestoppt: Das Suchmodell ist nicht erreichbar");
    expect(rowRunMeta({ ...base, kind: "failed", run: run({ status: "failed" }) }, de)).toBe(
      "Öffne den Pod, um den Grund zu sehen",
    );
    expect(
      rowRunMeta(
        {
          ...base,
          kind: "ready",
          run: run({ status: "succeeded", finishedAt: CLOCK - 78 * MIN }),
        },
        de,
      ),
    ).toBe("5 Dokumente · eingelesen heute, 17:12");
  });

  it("falls back to what the pod holds without a run", () => {
    expect(
      rowRunMeta(
        { kind: "ready", run: undefined, documents: "x", remainingMs: undefined, ...WHEN },
        de,
      ),
    ).toBeUndefined();
  });
});

describe("rowRunProgress", () => {
  it("is the share of documents done for a running pod only", () => {
    expect(rowRunProgress("processing", run())).toBeCloseTo(0.4);
    expect(rowRunProgress("processing", run({ totalDocuments: 0 }))).toBeUndefined();
    expect(rowRunProgress("paused", run({ status: "cancelled" }))).toBeUndefined();
  });
});

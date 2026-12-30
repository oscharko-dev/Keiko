import { describe, expect, it } from "vitest";
import { formatServerLogLine } from "../server-log.js";
import {
  analyzeLogText,
  buildReproductionSeed,
  renderHumanReproductionSeed,
  renderHumanTimeline,
} from "./support-analyze.js";

const CHANGE = "support-model-change";
const POD = "b".repeat(16);
const MODEL = "e".repeat(16);
const NOW = new Date("2026-10-09T10:00:00.000Z");

function entry(
  phase: string,
  extra: Readonly<Record<string, unknown>> = {},
  child = false,
): string {
  return formatServerLogLine(
    {
      category: "indexing",
      op: `embedding-migration.${phase}`,
      correlationId: child ? "support-restart" : CHANGE,
      ...(child ? { parentCorrelationId: CHANGE } : {}),
      extra,
    },
    NOW,
  );
}

function timelineOf(text: string): ReturnType<typeof analyzeLogText>["timelines"][number] {
  const { timelines } = analyzeLogText(text);
  const match = timelines.find((timeline) => timeline.correlationId === CHANGE);
  if (match === undefined) throw new Error("Missing model change timeline");
  return match;
}

describe("support analyze — search model change", () => {
  it("follows a start through waiting and child completion in the log, report and seed", () => {
    const start = {
      targetModelDigest: MODEL,
      reindexPodCount: 1,
      deletePodCount: 1,
      leavePodCount: 2,
    };
    const ready = { capsuleIdDigest: POD, podState: "ready", chunkCount: 4, embeddedCount: 4 };
    const done = { activeModelDigest: MODEL, movedPodCount: 1, leftPodCount: 2 };
    const text = [
      entry("started", start),
      entry("waiting", { capsuleIdDigest: POD }),
      entry("pod-settled", ready),
      entry("cut-over", done, true),
    ].join("");
    const timeline = timelineOf(text);
    const phases = [
      { phase: "started", fields: start },
      { phase: "waiting", fields: { capsuleIdDigest: POD } },
      { phase: "pod-settled", fields: ready },
      { phase: "cut-over", fields: done },
    ];
    expect(timeline.embeddingMigration).toMatchObject(phases);
    expect(renderHumanTimeline(timeline)).toContain("  #4 cut-over ");
    expect(timeline.embeddingMigration?.map((step) => step.ordinal)).toEqual([1, 2, 3, 4]);
    expect(JSON.stringify(timeline.embeddingMigration)).toContain(MODEL);
    const seed = buildReproductionSeed(text, CHANGE, NOW);
    if (seed === undefined) throw new Error("Missing model change seed");
    expect(seed.embeddingMigration).toEqual(timeline.embeddingMigration);
    expect(renderHumanReproductionSeed(seed)).toContain("embeddingMigration:");
  });

  it("distinguishes a Pod deletion failure from a failed run and reports a later stop", () => {
    const text = [
      entry("run-failed", { capsuleIdDigest: POD, failureKind: "TypeError" }),
      entry("pod-settled", { podState: "failed", podErrorKind: "interrupted" }),
      entry("run-failed", { failureKind: "TypeError" }),
      entry("cancelled", { droppedShadowRowCount: 5 }, true),
    ].join("");
    expect(timelineOf(text).embeddingMigration).toMatchObject([
      { phase: "delete-failed", fields: { capsuleIdDigest: POD, failureKind: "TypeError" } },
      { phase: "pod-settled", fields: { podState: "failed", podErrorKind: "interrupted" } },
      { phase: "run-failed", fields: { failureKind: "TypeError" } },
      { phase: "cancelled", fields: { droppedShadowRowCount: 5 } },
    ]);
  });

  it.each(["target-changed", "target-not-configured", "unexpected"])(
    "names %s on a Pod settled after a stopped run",
    (podErrorKind) => {
      const timeline = timelineOf(
        entry("pod-settled", { podState: "failed", capsuleIdDigest: POD, podErrorKind }),
      );
      expect(timeline.embeddingMigration?.[0]?.fields).toMatchObject({ podErrorKind });
    },
  );

  it("orders the observed steps by process sequence and leaves a partial run open", () => {
    const event = (phase: string, seq: number): string =>
      JSON.stringify({
        schemaVersion: 2,
        ts: NOW.toISOString(),
        category: "indexing",
        level: "info",
        op: `embedding-migration.${phase}`,
        correlationId: CHANGE,
        pid: 7,
        instanceId: "deadbeef",
        seq,
      });
    const text = [event("waiting", 91), event("started", 90)].join("\n") + "\n";
    expect(timelineOf(text).embeddingMigration?.map((step) => step.phase)).toEqual([
      "started",
      "waiting",
    ]);
  });

  it("admits only known fields of the right type and omits unrelated operations", () => {
    const fields = { reason: "target-changed", message: "private example" };
    const refusal = entry("refused", fields);
    const unknown = entry("custom", { note: "private example" });
    const text = [
      refusal,
      unknown,
      entry("waiting", { capsuleIdDigest: "private example", chunkCount: 8 }),
      entry("started", { deletePodCount: -1, leavePodCount: 2.5, targetModelDigest: "invalid" }),
      entry("refused", { reason: "private example" }),
    ].join("");
    const steps = timelineOf(text).embeddingMigration;
    expect(steps).toMatchObject([
      { phase: "refused", fields: { reason: "target-changed" } },
      { phase: "waiting", fields: {} },
      { phase: "started", fields: {} },
      { phase: "refused", fields: {} },
    ]);
    expect(JSON.stringify(steps)).not.toMatch(/private example|chunkCount|leavePodCount|Digest/u);
    expect(renderHumanTimeline(timelineOf(text))).not.toContain("private example");
    expect(timelineOf(unknown)).not.toHaveProperty("embeddingMigration");
    const unrelated = timelineOf(refusal.replace("indexing", "search"));
    expect(unrelated).not.toHaveProperty("embeddingMigration");
  });
});

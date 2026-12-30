import { createFileServerLogSink, formatServerLogLine } from "@oscharko-dev/keiko-activity-log";
import { expect, it } from "vitest";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { tempState } from "./_support.js";
import { edgeEvent, recordEdge } from "./activity.js";

it("records the real cause classes of an edge failure without either message", () => {
  const parent = new RangeError("Synthetic parent body");
  const error = new TypeError("Synthetic failure body", { cause: parent });
  const event = edgeEvent({
    phase: "failed",
    reason: "state-open",
    errorKind: "unavailable",
    correlationId: "test-edge",
    error,
  });
  const line = JSON.parse(formatServerLogLine(event)) as unknown;
  expect(line).toMatchObject({
    op: "ask-human.standalone.edge",
    correlationId: "test-edge",
    reason: "state-open",
    errorKind: "unavailable",
    causeChain: ["TypeError", "RangeError"],
  });
  expect(JSON.stringify(line)).not.toContain("Synthetic");
});

it("persists an edge refusal through the shared Activity Log writer", () => {
  const state = tempState();
  const sink = createFileServerLogSink(state.directory);
  try {
    recordEdge(sink, {
      phase: "refused",
      reason: "foreign-origin",
      correlationId: "edge-origin-check",
    });
    sink.close?.();
    const [line] = persistedActivityLogLines(
      readPersistedActivityLog(state.directory),
      "ask-human.standalone.edge",
    );
    if (line === undefined) throw new Error("Missing the physical Ask Human edge line.");
    expect(expectActivityLogProof("ask-human.standalone.edge.line", line)).toMatchObject({
      correlationId: "edge-origin-check",
      phase: "refused",
      reason: "foreign-origin",
    });
  } finally {
    sink.close?.();
    state.close();
  }
});

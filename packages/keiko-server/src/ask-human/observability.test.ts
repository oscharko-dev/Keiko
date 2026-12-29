import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  analyzeSupportReport,
  createDesktopSupportReport,
} from "@oscharko-dev/keiko-activity-log/reader";
import { expect, it } from "vitest";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { createActivityLogSink } from "../observability/index.js";
import { openNodeUiDatabase } from "../store/db.js";
import { createProductAskHuman, type AskHumanTurn } from "./product.js";
import { createUiAskHumanStore } from "./store.js";

const turn: AskHumanTurn = {
  surface: "workbench",
  scopeId: "fixture-conversation",
  runId: "fixture-workbench-run",
  correlationId: "fixture-workbench-run",
};
const question = "Which edition does the private handbook require?";
const information = "The handbook requires edition eight.";

it("exposes the body-free owner and Workbench records in the real support timeline", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-ask-human-activity-"));
  const db = openNodeUiDatabase(":memory:");
  const sink = createActivityLogSink(root, { level: "debug" });
  try {
    const product = createProductAskHuman({
      store: createUiAskHumanStore(db),
      log: sink,
      secrets: () => [],
    });
    const pending = await product.ask(turn, {
      kind: "needs_source",
      question,
      why: "Compatibility.",
    });
    if (pending.status !== "pending") throw new Error("Expected a pending request.");
    product.recordWorkbench(turn.runId, pending.requestId, "parked");
    const decision = await product.respond(
      { ...turn, requestId: pending.requestId },
      { action: "answer", text: information },
      () => true,
    );
    expect(decision.accepted).toBe(true);
    expect(product.setEnabled(false, turn.correlationId, () => true)).toBe(true);
    product.recordWorkbench(turn.runId, pending.requestId, "waking");
    expect((await product.status(turn, pending.requestId)).resumed).toBe(true);
    product.recordWorkbench(turn.runId, pending.requestId, "delivered");
    sink.close?.();
    const lines = readPersistedActivityLog(root);
    const workbench = persistedActivityLogLines(lines, "ask-human.workbench");
    const timeline = workbench.map((line) =>
      expectActivityLogProof("ask-human.workbench.continuation", line),
    );
    expect(
      timeline.map(({ phase, requestId, correlationId }) => ({ phase, requestId, correlationId })),
    ).toEqual(
      ["parked", "waking", "delivered"].map((phase) => ({
        phase,
        requestId: pending.requestId,
        correlationId: turn.correlationId,
      })),
    );
    const [setting] = persistedActivityLogLines(lines, "ask-human.settings");
    expect(expectActivityLogProof("ask-human.settings.changed", setting ?? "")).toMatchObject({
      enabled: false,
    });
    const { reportJson } = createDesktopSupportReport(root, turn.runId);
    const analysis = analyzeSupportReport(reportJson).analysis;
    const operations = analysis.timelines.flatMap(({ lines }) => lines.map(({ op }) => op));
    expect(operations).toEqual(
      expect.arrayContaining(["ask-human.request", "ask-human.workbench", "ask-human.settings"]),
    );
    for (const body of [question, information]) {
      expect(JSON.stringify(lines).includes(body)).toBe(false);
      expect(reportJson.includes(body)).toBe(false);
    }
  } finally {
    sink.close?.();
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

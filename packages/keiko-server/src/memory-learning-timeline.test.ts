import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverLogProcessIdentity } from "@oscharko-dev/keiko-activity-log";
import {
  analyzeSupportReport,
  createDesktopSupportReport,
  supportReportTimeline,
} from "@oscharko-dev/keiko-activity-log/reader";
import { expect, it } from "vitest";
import { formatActivityLogProofLine } from "../../../tests/support/activity-log-proof.js";
import { writeFixtureSegment } from "../../../tests/support/activity-log-segments.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  emptyLearningPassTally,
  logLearningPassSettled,
  logLearningPassStarted,
} from "./memory-learning-log.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

it("keeps the learning backlog and its age on the selected support timeline", () => {
  const sink = createBufferedServerLogSink();
  const root = mkdtempSync(join(realpathSync(tmpdir()), "learning-test-"));
  try {
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const startMs = Date.now();
    const ids = { passId: "learning-pass", parentCorrelationId: "learning-request" };
    logLearningPassStarted(ids, { trigger: "inactivity", chatCount: 1 });
    logLearningPassSettled(ids, {
      trigger: "inactivity",
      outcome: "completed",
      tally: {
        ...emptyLearningPassTally(),
        chatCount: 1,
        turnCount: 3,
        learnedTurnCount: 3,
        backlogTurnCount: 3,
        oldestBacklogAgeMs: 1200,
        learnerCallCount: 1,
      },
      pendingChatCount: 0,
      durationMs: 42,
    });

    const lines = sink.events.map((event) => formatActivityLogProofLine(event).trimEnd());
    writeFixtureSegment(root, { ...serverLogProcessIdentity(), startMs, index: 1 }, lines);
    const { reportJson } = createDesktopSupportReport(root, ids.passId);
    const report = analyzeSupportReport(reportJson);
    const timeline = supportReportTimeline(
      report,
      report.incident.correlation.rootCorrelationId ?? "",
    );
    const settled = timeline?.lines.find((line) => line.op === "memory.learn.pass.settled");
    expect(settled?.extra).toMatchObject({
      backlogTurnCount: 3,
      oldestBacklogAgeMs: 1200,
      learnerCallCount: 1,
    });
  } finally {
    resetServerLogger();
    rmSync(root, { recursive: true, force: true });
  }
});

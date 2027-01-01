// The persisted loss summary (#3532): one registered, body-free line per changed heartbeat and one
// at exit; a failed summary write is counted and never retried through the path that failed.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVITY_LOG_LOSS_REASONS,
  type ActivityLogLossReason,
  activityLogLossCounters,
  recordActivityLogLoss,
  resetActivityLogLossCountersForTests,
} from "@oscharko-dev/keiko-contracts/runtime/observability";

import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { processExitingActivityLogEvent } from "../../keiko-cli/src/process-activity-log.js";
import { persistActivityLogEvents } from "./activity-log-persistence.js";
import {
  activityLogLossSummaryEvent,
  persistActivityLogLossSummary,
  resetActivityLogLossSummaryForTests,
} from "./activity-log-loss-summary.js";
import { analyzeLogText } from "./reader/support-analyze.js";
import { resetServerLogFailureNotices } from "./server-log.js";
import { resetServerLogger } from "./server-logger.js";

describe("Activity Log loss summary", () => {
  let stateDir: string;

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "keiko-loss-summary-"));
    vi.stubEnv("KEIKO_STATE_DIR", stateDir);
    resetServerLogger();
    resetActivityLogLossCountersForTests();
    resetActivityLogLossSummaryForTests();
    vi.spyOn(process.stderr, "write").mockReturnValue(true);
  });

  afterEach(() => {
    resetServerLogger();
    resetServerLogFailureNotices();
    resetActivityLogLossSummaryForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(stateDir, { recursive: true, force: true });
  });

  function lossLines(): readonly string[] {
    return persistedActivityLogLines(readPersistedActivityLog(stateDir), "activity-log.loss");
  }

  // What a support report concludes: the summary beside another event of the same process.
  function sufficiency(): ReturnType<typeof analyzeLogText>["sufficiency"] {
    const event = processExitingActivityLogEvent({ reason: "fatal-exception", uptimeMs: 12 });
    expect(persistActivityLogEvents(stateDir, [event])).toBe(true);
    return analyzeLogText(readPersistedActivityLog(stateDir)).sufficiency;
  }

  it("writes nothing on a heartbeat while nothing was lost", () => {
    expect(persistActivityLogLossSummary("heartbeat")).toBe("unchanged");
  });

  it("persists every counted reason on the next heartbeat, and only once", () => {
    recordActivityLogLoss("client-rejected", 3);
    recordActivityLogLoss("port-sink-failed");
    expect(persistActivityLogLossSummary("heartbeat")).toBe("persisted");
    expect(persistActivityLogLossSummary("heartbeat")).toBe("unchanged");
    const [line] = lossLines();
    expect(expectActivityLogProof("activity-log.loss.heartbeat-summary", line ?? "")).toMatchObject(
      {
        level: "warn",
        errorKind: "unavailable",
        trigger: "heartbeat",
        totalLost: 4,
        clientRejected: 3,
        portSinkFailed: 1,
        completeness: "partial",
        loss: "event-dropped",
      },
    );
  });

  it("persists deliberate limits as partial evidence without claiming an outage", () => {
    recordActivityLogLoss("client-post-throttled", 491);
    recordActivityLogLoss("client-rate-suppressed", 2);
    recordActivityLogLoss("client-rejection-suppressed", 2);
    expect(persistActivityLogLossSummary("heartbeat")).toBe("persisted");
    const [persisted] = lossLines();
    const line = expectActivityLogProof("activity-log.loss.heartbeat-summary", persisted ?? "");
    expect(line).toMatchObject({
      level: "info",
      totalLost: 495,
      clientPostThrottled: 491,
      clientRateSuppressed: 2,
      clientRejectionSuppressed: 2,
      completeness: "partial",
      loss: "event-dropped",
    });
    expect(line).not.toHaveProperty("errorKind");
    expect(sufficiency().status).toBe("complete");
  });

  it("warns when browser error evidence could be unreadable without inferring an outage", () => {
    recordActivityLogLoss("client-error-suppressed");
    const summary = activityLogLossSummaryEvent(activityLogLossCounters(), "exit");
    expect(summary).toMatchObject({ level: "warn", extra: { clientErrorSuppressed: 1 } });
    expect(summary).not.toHaveProperty("errorKind");
    expect(persistActivityLogLossSummary("exit")).toBe("persisted");
    expect(sufficiency().status).toBe("complete");
  });

  it("keeps a single write failure visible among saturated throttle counts", () => {
    recordActivityLogLoss("client-post-throttled", Number.MAX_SAFE_INTEGER);
    recordActivityLogLoss("persistence-failed");
    const summary = activityLogLossSummaryEvent(activityLogLossCounters(), "exit");
    expect(summary).toMatchObject({
      level: "warn",
      errorKind: "unavailable",
      extra: { clientPostThrottled: Number.MAX_SAFE_INTEGER, persistenceFailed: 1 },
    });
  });

  it("reports a write failure among deliberate limits as lost evidence", () => {
    recordActivityLogLoss("client-post-throttled", 491);
    recordActivityLogLoss("persistence-failed");
    expect(persistActivityLogLossSummary("exit")).toBe("persisted");
    expect(sufficiency()).toMatchObject({
      status: "degraded",
      reasons: expect.arrayContaining(["activity-log-loss"]) as unknown,
    });
  });

  it("persists a distinct count for every reason in the same line", () => {
    const counts = {
      "logger-write-failed": 1,
      "logger-unavailable": 2,
      "schema-rejected": 3,
      "persistence-failed": 4,
      "diagnostic-sink-failed": 5,
      "port-sink-failed": 6,
      "port-unwired": 7,
      "client-rejected": 8,
      "client-rate-suppressed": 9,
      "client-buffer-evicted": 10,
      "client-post-throttled": 11,
      "client-post-failed": 12,
      "client-rejection-suppressed": 13,
      "client-error-suppressed": 14,
      "collector-dropped": 15,
      "summary-write-failed": 16,
    } satisfies Record<ActivityLogLossReason, number>;
    for (const reason of ACTIVITY_LOG_LOSS_REASONS) {
      recordActivityLogLoss(reason, counts[reason]);
    }
    expect(persistActivityLogLossSummary("exit")).toBe("persisted");
    const line = expectActivityLogProof("activity-log.loss.exit-summary", lossLines()[0] ?? "");
    expect(line).toMatchObject({
      totalLost: 136,
      loggerWriteFailed: 1,
      loggerUnavailable: 2,
      schemaRejected: 3,
      persistenceFailed: 4,
      diagnosticSinkFailed: 5,
      portSinkFailed: 6,
      portUnwired: 7,
      clientRejected: 8,
      clientRateSuppressed: 9,
      clientBufferEvicted: 10,
      clientPostThrottled: 11,
      clientPostFailed: 12,
      clientRejectionSuppressed: 13,
      clientErrorSuppressed: 14,
      collectorDropped: 15,
      summaryWriteFailed: 16,
    });
  });

  it("always persists the exit summary, proving a clean process lost nothing", () => {
    expect(persistActivityLogLossSummary("exit")).toBe("persisted");
    expect(
      expectActivityLogProof("activity-log.loss.exit-summary", lossLines()[0] ?? ""),
    ).toMatchObject({ trigger: "exit", totalLost: 0, completeness: "complete", loss: "none" });
  });

  it("counts a failed summary write without writing through the failed path again", () => {
    recordActivityLogLoss("collector-dropped", 2);
    const persist = vi.fn(() => false);
    expect(persistActivityLogLossSummary("exit", { persist })).toBe("failed");
    expect(persist).toHaveBeenCalledTimes(1);
    expect(activityLogLossCounters()["summary-write-failed"]).toBe(1);
  });

  it("does not persist for an explicitly injected test writer", () => {
    vi.stubEnv("KEIKO_STATE_DIR", "");
    resetServerLogger();
    const persist = vi.fn(() => true);
    expect(persistActivityLogLossSummary("exit", { persist })).toBe("no-writer");
    expect(persist).not.toHaveBeenCalled();
  });
});

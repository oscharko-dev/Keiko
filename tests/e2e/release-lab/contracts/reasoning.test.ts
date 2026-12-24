import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  formatRegisteredServerLogLine,
  serverLogProcessIdentity,
  type ServerLogEvent,
} from "@oscharko-dev/keiko-activity-log";
import {
  analyzeSupportReport,
  buildSupportReport,
  DEFAULT_SUPPORT_QUERY_LIMITS,
  executeLocalSupportQuery,
  resolveSelectedSupportIncident,
  serializeSupportReport,
} from "@oscharko-dev/keiko-activity-log/reader";
import { supportIncidentPrivateProjection } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { prepareUnretainedUserReportDescriptor } from "../../../../packages/keiko-activity-log/src/support-incident.js";
import { CodingRuntimeHistory } from "../../../../packages/keiko-server/src/coding-runtime/codingRuntimeHistory.js";
import { createOpenCodeV2HistoryProjection } from "../../../../packages/keiko-server/src/coding-runtime/opencodeV2History.js";
import {
  createInMemoryUiStore,
  type UiStore,
} from "../../../../packages/keiko-server/src/store/index.js";
import {
  fixtureProcess,
  segmentIdentity,
  writeFixtureSegment,
} from "../../../support/activity-log-segments.js";
import { createBufferedServerLogSink } from "../../../support/buffered-server-log.js";

const runId = "b98ffdea-fc67-4e81-b1da-c5a987198123";
const marker = "PrivateReasoningProbe";
const answer = "RetainedAnswer";
const operator = "lab-operator";
const tick = Date.UTC(2026, 8, 30, 12);

function bindTask(store: UiStore, root: string): string {
  store.createProject(root);
  const task = store.codingHistory?.create({
    projectPath: root,
    title: "Lab task",
    modelId: "coding",
    workspaceId: "ws-1",
    taskId: "task-1",
    branch: "keiko/task/one",
    operatorDigest: createHash("sha256").update(operator).digest("hex"),
  });
  if (!task || !store.codingHistory) throw new Error("Missing task");
  store.codingHistory.bindRun(task.id, runId);
  store.codingHistory.append(task.id, runId, "intent", "user", "Inspect");
  return task.id;
}

function reportFor(root: string, events: readonly ServerLogEvent[]): readonly string[] {
  const writer = fixtureProcess(4242, "aabbccdd");
  const identity = {
    ...serverLogProcessIdentity(),
    pid: writer.pid,
    instanceId: writer.instanceId,
  };
  const lines = events.map((event, index) =>
    formatRegisteredServerLogLine(event, new Date(tick + index), {
      ...identity,
      seq: index + 1,
    }).trimEnd(),
  );
  writeFixtureSegment(root, segmentIdentity(writer, tick, 1), lines);
  const { result } = executeLocalSupportQuery(
    root,
    {
      kind: "closure",
      queryClass: "correlation",
      roots: [runId],
      windows: [],
      requiredClasses: { kind: "observed" },
      unresolved: false,
    },
    DEFAULT_SUPPORT_QUERY_LIMITS,
    { trigger: "export" },
  );
  const record = prepareUnretainedUserReportDescriptor(runId);
  const incident = supportIncidentPrivateProjection(resolveSelectedSupportIncident(record, result));
  const report = buildSupportReport(incident, result);
  const serialized = serializeSupportReport(report);
  const analyzed = analyzeSupportReport(serialized);
  const payload = inflateSync(Buffer.from(report.evidence.payload, "base64")).toString("utf8");
  expect(payload).toContain("reasoningSignalCount");
  return [lines.join("\n"), payload, serialized, JSON.stringify(analyzed)];
}

function inspect(reply?: string): readonly string[] {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-reasoning-"));
  const store = createInMemoryUiStore();
  try {
    const id = bindTask(store, root);
    const activityLog = createBufferedServerLogSink();
    const history = new CodingRuntimeHistory(store, () => operator, activityLog);
    const native = createOpenCodeV2HistoryProjection({
      runId,
      activityLog,
      captureMessages: (messages) => history.captureNative(runId, messages),
    });
    const events = native.project(
      "ses_private",
      [
        { id: "msg_user", type: "user", time: { created: 1 }, text: "Inspect" },
        {
          id: "msg_assistant",
          type: "assistant",
          time: { created: 2 },
          content: [
            { type: "reasoning", text: marker },
            ...(reply === undefined ? [] : [{ type: "text", text: reply }]),
          ],
        },
      ],
      undefined,
    );
    const live = events.map((event) => native.takeSignal(event));
    expect(live).toContainEqual(expect.objectContaining({ kind: "reasoning", text: marker }));
    const persisted = history.detail(id, "read-native-history");
    const messages = persisted?.messages.filter((message) => message.role === "assistant");
    expect(messages?.map((message) => message.content)).toEqual(reply === undefined ? [] : [reply]);
    return [
      JSON.stringify(events),
      JSON.stringify(persisted),
      ...reportFor(root, activityLog.events),
    ];
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

function contentFree(text: string): boolean {
  return text.length > 0 && !text.includes(marker);
}

describe("private reasoning and emitted evidence", () => {
  it("keeps live reasoning out of run events, saved answers, log lines and decoded support reports", () => {
    const surfaces = inspect(answer);
    expect(surfaces).toHaveLength(6);
    for (const surface of surfaces) expect(contentFree(surface)).toBe(true);
  });
  it("refuses a reasoning-only assistant history entry and sees the same text once it is an answer", () => {
    const surfaces = inspect();
    expect(surfaces).toHaveLength(6);
    for (const surface of surfaces) expect(contentFree(surface)).toBe(true);
    // As an answer the text belongs in the saved history, and still nowhere else.
    const answered = inspect(marker);
    expect(answered.map(contentFree)).toEqual([true, false, true, true, true, true]);
  });
});

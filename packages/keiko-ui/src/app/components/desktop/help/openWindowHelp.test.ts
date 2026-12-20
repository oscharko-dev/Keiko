import { afterEach, describe, expect, it, vi } from "vitest";
import { isClientStageIngestRequest } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { WorkspaceApi } from "../hooks/useWorkspace.types";
import type { AppWindow } from "../windows/types";
import { helpTopicsByWindowId } from "./helpTopics";
import { openWindowHelp, reportHelpWindowsClosed } from "./openWindowHelp";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const report = vi.mocked(reportClientDiagnostic);

afterEach(() => {
  report.mockReset();
});

// The wire body the installed reporter posts carries the stage report's fields at top level; the
// shared contract validator must accept it, or the server drops the line.
function wireBody(call: (typeof report.mock.calls)[number] | undefined): unknown {
  const stage = call?.[1]?.stageReport;
  return { kind: "stage", correlationId: call?.[1]?.correlationId, ...stage };
}

describe("openWindowHelp", () => {
  it.each(["click", "f1", "guide"] as const)(
    "opens the guide and logs topic and %s trigger on a started/settled pair",
    (trigger) => {
      const add = vi.fn(() => "help-1");
      expect(openWindowHelp({ add }, "localKnowledge", trigger)).toBe("help-1");
      expect(add).toHaveBeenCalledWith("help", { topic: "localKnowledge" });
      expect(report).toHaveBeenCalledTimes(2);
      const [started, settled] = report.mock.calls;
      const windowHelp = { action: "open", topic: "localKnowledge", trigger };
      expect(started?.[1]).toMatchObject({
        stageReport: { stage: "window help", phase: "started", ordinal: 1, windowHelp },
      });
      expect(settled?.[1]).toMatchObject({
        stageReport: {
          stage: "window help",
          phase: "settled",
          ordinal: 1,
          durationMs: 0,
          navigationOutcome: "applied",
          windowHelp,
        },
      });
      const correlationId = started?.[1]?.correlationId;
      expect(correlationId).toEqual(expect.any(String));
      expect(settled?.[1]?.correlationId).toBe(correlationId);
      expect(isClientStageIngestRequest(wireBody(started))).toBe(true);
      expect(isClientStageIngestRequest(wireBody(settled))).toBe(true);
    },
  );

  it("hands the guide the window it was asked from, and logs nothing about it", () => {
    const add = vi.fn<WorkspaceApi["add"]>(() => "help-1");
    openWindowHelp({ add }, "chat", "f1", "chat-7");
    expect(add).toHaveBeenCalledWith(
      "help",
      { topic: "chat", sourceWindowId: "chat-7" },
      expect.any(Function),
    );
    // The place it asks for is beside that window: right of it, with a gap.
    const source = { id: "chat-7", x: 100, y: 80, w: 600, h: 500, max: false } as AppWindow;
    const frame = { list: [source], vp: { x: 0, y: 0, w: 1600, h: 1000 }, w: 640, h: 720 };
    expect(add.mock.calls[0]?.[2]?.(frame)).toEqual({ x: 716, y: 80 });
    expect(JSON.stringify(report.mock.calls)).not.toContain("chat-7");
    expect(report.mock.calls[1]?.[1]?.stageReport?.windowHelp).toEqual({
      action: "open",
      topic: "chat",
      trigger: "f1",
    });
  });

  it("settles as unavailable when the workspace cannot open a window", () => {
    const add = vi.fn(() => null);
    expect(openWindowHelp({ add }, "chat", "click")).toBeNull();
    expect(report.mock.calls[1]?.[1]).toMatchObject({
      stageReport: { phase: "settled", navigationOutcome: "unavailable" },
    });
    expect(isClientStageIngestRequest(wireBody(report.mock.calls[1]))).toBe(true);
  });
});

describe("help window close evidence", () => {
  const help = (topic: unknown): Pick<AppWindow, "type" | "cfg"> => ({
    type: "help",
    cfg: { topic } as AppWindow["cfg"],
  });

  it("reads each Help window's topic and logs a close without a trigger", () => {
    const windows = new Map<string, Pick<AppWindow, "type" | "cfg">>([
      ["help-1", help("files")],
      ["help-2", help("not-a-topic")],
      ["chat-1", { type: "chat", cfg: { topic: "files" } }],
    ]);
    const topics = helpTopicsByWindowId(["help-1", "help-2", "chat-1", "gone"], windows);
    expect([...topics]).toEqual([["help-1", "files"]]);

    reportHelpWindowsClosed(["help-1", "chat-1"], topics);
    expect(report).toHaveBeenCalledTimes(2);
    const [started, settled] = report.mock.calls;
    const windowHelp = { action: "close", topic: "files" };
    expect(started?.[1]).toMatchObject({ stageReport: { phase: "started", windowHelp } });
    expect(settled?.[1]).toMatchObject({
      stageReport: { phase: "settled", navigationOutcome: "applied", windowHelp },
    });
    expect(settled?.[1]?.correlationId).toBe(started?.[1]?.correlationId);
    expect(isClientStageIngestRequest(wireBody(started))).toBe(true);
    expect(isClientStageIngestRequest(wireBody(settled))).toBe(true);
  });

  it("logs nothing for a Help window that did not close", () => {
    reportHelpWindowsClosed([], new Map([["help-1", "chat"]]));
    expect(report).not.toHaveBeenCalled();
  });
});

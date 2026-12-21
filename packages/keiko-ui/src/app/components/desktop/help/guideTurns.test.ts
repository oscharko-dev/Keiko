import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isClientStageIngestRequest,
  type ClientWindowHelpEvidence,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { createGuideTurns } from "./guideTurns";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const report = vi.mocked(reportClientDiagnostic);

interface Line {
  readonly correlationId: string | undefined;
  readonly phase: string | undefined;
  readonly durationMs: number | undefined;
  readonly turn: ClientWindowHelpEvidence["turn"];
}

/** The reported lines; every one of them must pass the server's own check. */
function lines(): readonly Line[] {
  return report.mock.calls.map(([, meta]) => {
    const stage = meta?.stageReport;
    expect(
      isClientStageIngestRequest({ kind: "stage", ...stage, correlationId: meta?.correlationId }),
    ).toBe(true);
    return {
      correlationId: meta?.correlationId,
      phase: stage?.phase,
      durationMs: stage !== undefined && "durationMs" in stage ? stage.durationMs : undefined,
      turn: stage?.windowHelp?.turn,
    };
  });
}

const endings = (): readonly Line["turn"][] =>
  lines()
    .filter(({ phase }) => phase === "settled")
    .map(({ turn }) => turn);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

const pass = (ms: number): void => {
  vi.advanceTimersByTime(ms);
};

describe("the record of a spoken turn", () => {
  it("measures every part of an answered turn under one correlation", () => {
    const turns = createGuideTurns("chat", () => "long");
    expect(turns.correlationId()).toBeUndefined();
    turns.heard();
    const turn = turns.open();
    expect(turns.correlationId()).toBe(turn.correlationId);
    pass(2_400);
    turn.reach("transcribeMs");
    pass(310);
    turn.reach("answerMs");
    pass(900);
    turn.reach("speakMs");
    pass(4_000);
    turns.end("answered");
    const [started, settled] = lines();
    expect(started).toMatchObject({ phase: "started", turn: { pause: "long" } });
    expect(settled).toEqual({
      correlationId: started?.correlationId,
      phase: "settled",
      durationMs: 7_610,
      turn: {
        pause: "long",
        bargeIn: "none",
        outcome: "answered",
        listenMs: 2_400,
        transcribeMs: 310,
        answerMs: 900,
        speakMs: 4_000,
      },
    });
    expect(turns.correlationId()).toBeUndefined();
  });

  it("leaves the parts out that a turn never reached", () => {
    const turns = createGuideTurns("chat", () => "normal");
    turns.heard();
    pass(500);
    turns.end("cancelled");
    expect(endings()).toEqual([
      { pause: "normal", bargeIn: "none", outcome: "cancelled", listenMs: 500 },
    ]);
  });

  it("ends an answer the person talks over and says so in the next turn", () => {
    const turns = createGuideTurns("chat", () => "normal");
    turns.heard();
    turns.open().reach("speakMs");
    turns.heard();
    turns.end("answered");
    expect(endings()).toEqual([
      expect.objectContaining({ bargeIn: "none", outcome: "interrupted" }),
      expect.objectContaining({ bargeIn: "answer", outcome: "answered" }),
    ]);
  });

  it.each(["before", "after"])("notes a reading talked over just %s the turn began", (order) => {
    const turns = createGuideTurns("chat", () => "normal");
    if (order === "before") turns.overReading();
    turns.heard();
    if (order === "after") turns.overReading();
    turns.end("answered");
    turns.heard();
    turns.end("answered");
    expect(endings().map((turn) => turn?.bargeIn)).toEqual(["reading", "none"]);
  });

  it("keeps the turn that is open when more speech is heard", () => {
    const turns = createGuideTurns("chat", () => "normal");
    turns.heard();
    const { correlationId } = turns.open();
    turns.heard();
    expect(turns.open().correlationId).toBe(correlationId);
    expect(lines()).toHaveLength(1);
  });

  it("ignores what reaches a turn after its end", () => {
    const turns = createGuideTurns("chat", () => "normal");
    const turn = turns.open();
    turns.end("cancelled");
    turn.reach("speakMs");
    turn.end("answered");
    turns.end("answered");
    expect(endings().map((ending) => ending?.outcome)).toEqual(["cancelled"]);
  });

  it("ends a turn only at the part asked for", () => {
    const turns = createGuideTurns("chat", () => "normal");
    const turn = turns.open();
    turns.end("cancelled", "speakMs");
    expect(endings()).toEqual([]);
    turn.reach("speakMs");
    turns.end("cancelled", "speakMs");
    expect(endings()).toHaveLength(1);
  });
});

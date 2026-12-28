import { describe, expect, it } from "vitest";
import type { CodingWorkbenchRuntimeFailureCode } from "@oscharko-dev/keiko-contracts";
import type {
  CodingWorkbenchRuntimeSnapshot,
  CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingSafeActivityVerificationOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { factsStateRunOutcome, turnFacts, type TurnFacts } from "./codingWorkbenchTurnFacts";

type RuntimeEvent = Extract<CodingWorkbenchRuntimeSseEvent, { kind: "runtime-event" }>;

const schemaVersion = "1" as const;
const runId = "run-turn";
const startedAt = "2026-12-20T08:40:00.000Z";
const endedAt = "2026-12-20T08:40:18.000Z";
const latestAt = "2026-12-20T08:40:12.000Z";
const baseSnapshot = {
  schemaVersion,
  state: "failed",
  revision: 3,
  updatedAt: endedAt,
  runId,
} as const satisfies CodingWorkbenchRuntimeSnapshot;

const feed: AvailableCodingSafeActivityFeed = {
  schemaVersion: "1",
  availability: "available",
  runId,
  updatedAt: endedAt,
  truncated: false,
  droppedEventCount: 0,
  turns: [
    { turnId: "first", messages: [], tools: [], truncated: false },
    {
      turnId: "final",
      messages: [
        { messageId: "user", role: "user", occurredAt: latestAt, truncated: false, segments: [] },
      ],
      tools: [],
      truncated: false,
    },
  ],
};

function verification(
  occurredAt: string,
  sequence: number,
  approved: boolean,
): CodingWorkbenchRuntimeSseEvent {
  return {
    schemaVersion,
    runId,
    cursor: `event-${String(sequence)}`,
    sequence,
    state: "running",
    revision: 2,
    kind: "runtime-event",
    occurredAt,
    eventKind: "verification-summarized",
    verificationSummary: {
      verifierId: "typecheck",
      status: approved ? "passed" : "failed",
      durationMs: 200,
      passedCount: approved ? 1 : 0,
      failedCount: approved ? 0 : 1,
      skippedCount: 0,
      deniedCount: approved ? 0 : 1,
    },
  };
}

function factsOf(
  snapshot: CodingWorkbenchRuntimeSnapshot | null,
  events: readonly CodingWorkbenchRuntimeSseEvent[],
  activity: AvailableCodingSafeActivityFeed | null,
  missedStepCount = 0,
): TurnFacts {
  return turnFacts(snapshot, events, activity, missedStepCount);
}

describe("the facts of the newest request", () => {
  it("leaves missing boundaries unmeasured", () => {
    expect(factsOf(baseSnapshot, [], { ...feed, turns: [] })).toEqual({
      durationMs: null,
      checks: [],
    });
  });

  it("keeps a settlement check warning alongside an earlier pass in the same turn", () => {
    const snapshot = {
      ...baseSnapshot,
      failureCode: "verification-not-evidenced",
      verificationGap: "check-not-started",
    } as const;
    const { checks } = factsOf(snapshot, [verification(latestAt, 2, true)], feed);
    expect(checks).toMatchObject([
      { verifierId: "typecheck", passed: 1, unchecked: 0 },
      { key: "settlement", passed: 0, unchecked: 1 },
    ]);
  });

  // A pass from before the last change must not look like the check of that change.
  it("keeps the line that no check ran on the last change beside an earlier pass", () => {
    const snapshot = {
      ...baseSnapshot,
      failureCode: "verification-not-evidenced",
      verificationGap: "no-check-run",
    } as const;
    const turn = feed.turns.at(-1);
    if (turn === undefined) throw new Error("Missing test turn.");
    const refused: CodingSafeActivityTool = {
      callId: "refused",
      tool: "keiko_verification",
      state: "failed",
      occurredAt: endedAt,
      presentation: { verificationOutcome: "waiting-for-trust" },
    };
    const passed = verification(latestAt, 2, true);
    const withRefusal = { ...feed, turns: [{ ...turn, tools: [refused] }] };
    expect(factsOf(snapshot, [passed], withRefusal).checks.map(({ key }) => key)).toEqual([
      "check-2",
      "tool-refused",
      "settlement",
    ]);
    expect(factsOf(snapshot, [], withRefusal).checks.map(({ key }) => key)).toEqual([
      "tool-refused",
    ]);
  });

  // Keiko asks for a missing check in a turn of its own; that turn is part of the same request.
  it("measures a turn Keiko continued as part of the request", () => {
    const turn = feed.turns.at(-1);
    if (turn === undefined) throw new Error("Missing test turn.");
    const continued: AvailableCodingSafeActivityFeed = {
      ...feed,
      turns: [
        turn,
        {
          turnId: "continuation",
          messages: [
            {
              messageId: "keiko",
              role: "user",
              origin: "keiko",
              occurredAt: endedAt,
              truncated: false,
              segments: [],
            },
          ],
          tools: [],
          truncated: false,
        },
      ],
    };
    const { checks, startedAt: asked } = factsOf(
      baseSnapshot,
      [verification(latestAt, 2, true)],
      continued,
    );
    expect(checks).toMatchObject([{ key: "check-2", passed: 1 }]);
    expect(asked).toBe(Date.parse(latestAt));
  });

  it("counts a measured unrun check once and keeps a separate preflight refusal", () => {
    const turn = feed.turns.at(-1);
    if (turn === undefined) throw new Error("Missing test turn.");
    const current: AvailableCodingSafeActivityFeed = {
      ...feed,
      turns: [
        {
          ...turn,
          tools: [
            {
              callId: "measured",
              tool: "keiko_verification",
              state: "failed",
              occurredAt: endedAt,
              presentation: { verificationOutcome: "isolation-unavailable" },
            },
            {
              callId: "refused",
              tool: "keiko_verification",
              state: "failed",
              occurredAt: endedAt,
              presentation: { verificationOutcome: "waiting-for-trust" },
            },
          ],
        },
      ],
    };
    const { checks } = factsOf(
      {
        ...baseSnapshot,
        failureCode: "verification-not-evidenced",
        verificationGap: "check-not-started",
      },
      [verification(endedAt, 2, false)],
      current,
    );
    expect(checks).toMatchObject([
      { verifierId: "typecheck", unchecked: 1, failed: 0, reason: "isolation-unavailable" },
      { key: "tool-refused", reason: "waiting-for-trust", unchecked: 1 },
    ]);
  });

  it.each(["waiting-for-trust", "runner-unavailable", "runner-refused"] as const)(
    "keeps a previous unrun report separate from a later %s result",
    (refusal) => {
      const turn = feed.turns.at(-1);
      if (turn === undefined) throw new Error("Missing test turn.");
      const current: AvailableCodingSafeActivityFeed = {
        ...feed,
        turns: [
          {
            ...turn,
            tools: [
              {
                callId: "refused",
                tool: "keiko_verification",
                state: "failed",
                occurredAt: endedAt,
                presentation: { verificationOutcome: refusal },
              },
            ],
          },
        ],
      };
      const { checks } = factsOf(baseSnapshot, [verification(latestAt, 2, false)], current);
      expect(checks).toMatchObject([
        { key: "check-2", verifierId: "typecheck", unchecked: 1, failed: 0 },
        { key: "tool-refused", reason: refusal, unchecked: 1 },
      ]);
    },
  );

  // Review of #4923: every attempt was listed, so a check that failed and then passed still showed
  // the failure at the end of the turn.
  it("shows where each check ended, not its earlier attempts", () => {
    const { checks } = factsOf(
      { ...baseSnapshot, state: "succeeded" },
      [verification(latestAt, 2, false), verification(endedAt, 3, true)],
      feed,
    );
    expect(checks).toEqual([
      { key: "check-3", verifierId: "typecheck", passed: 1, failed: 0, unchecked: 0 },
    ]);
  });

  describe("targeted tests, which may each cover other files", () => {
    const targeted = (
      at: string,
      sequence: number,
      approved = true,
    ): CodingWorkbenchRuntimeSseEvent => {
      const event = verification(at, sequence, approved);
      if (event.kind !== "runtime-event" || event.verificationSummary === undefined)
        throw new Error("Expected a verification event.");
      return {
        ...event,
        verificationSummary: { ...event.verificationSummary, verifierId: "targeted-test" },
      };
    };

    it("keeps every one", () => {
      const events = [targeted(latestAt, 2), targeted(endedAt, 3)];
      const { checks } = factsOf(baseSnapshot, events, feed);
      expect(checks.map(({ key }) => key)).toEqual(["check-2", "check-3"]);
    });

    // Review of #4923: a report took the newest call's outcome, also when that call never reported.
    it("names each one's own cause", () => {
      const turn = feed.turns.at(-1);
      if (turn === undefined) throw new Error("Missing test turn.");
      const call = (
        callId: string,
        occurredAt: string,
        verificationOutcome: CodingSafeActivityVerificationOutcome,
      ): CodingSafeActivityTool => ({
        callId,
        tool: "keiko_verification",
        state: "failed",
        occurredAt,
        presentation: { verificationOutcome },
      });
      const reasons = (
        tools: readonly CodingSafeActivityTool[],
        events: readonly CodingWorkbenchRuntimeSseEvent[],
      ): readonly unknown[] =>
        factsOf(baseSnapshot, events, { ...feed, turns: [{ ...turn, tools }] }).checks.map(
          ({ reason }) => reason,
        );
      const first = targeted(latestAt, 2, false);
      const ran = call("first", latestAt, "isolation-unavailable");
      expect(
        reasons([ran, call("second", endedAt, "passed")], [first, targeted(endedAt, 3, false)]),
      ).toEqual(["isolation-unavailable", undefined]);
      // Two calls at once: the one launched first may settle last.
      expect(reasons([call("slow", endedAt, "passed"), ran], [first])).toEqual([
        "isolation-unavailable",
        undefined,
      ]);
      expect(
        reasons(
          [call("first", latestAt, "passed"), call("late", endedAt, "isolation-unavailable")],
          [first],
        ),
      ).toEqual([undefined, "isolation-unavailable"]);
    });

    // The person sees where the same tests ended, not that they failed once on the way.
    it("replaces a run of the same tests by its rerun", () => {
      const turn = feed.turns.at(-1);
      if (turn === undefined) throw new Error("Missing test turn.");
      const call = (
        callId: string,
        occurredAt: string,
        verificationOutcome: CodingSafeActivityVerificationOutcome,
        paths: readonly string[],
        truncated = false,
      ): CodingSafeActivityTool => ({
        callId,
        tool: "keiko_verification",
        state: "succeeded",
        occurredAt,
        presentation: {
          input: {
            text: JSON.stringify({ verifierId: "targeted-test", paths }, null, 2),
            truncated,
          },
          verificationOutcome,
        },
      });
      const keys = (tools: readonly CodingSafeActivityTool[]): readonly string[] =>
        factsOf(baseSnapshot, [], { ...feed, turns: [{ ...turn, tools }] }).checks.map(
          ({ key }) => key,
        );
      const red = call("red", latestAt, "failed-check", ["a.test.ts"]);
      expect(keys([red, call("green", endedAt, "passed", ["a.test.ts"])])).toEqual(["tool-green"]);
      expect(keys([red, call("other", endedAt, "passed", ["b.test.ts"])])).toEqual([
        "tool-red",
        "tool-other",
      ]);
      // Arguments that were cut off may name other files.
      const cut = call("cut", latestAt, "failed-check", ["a.test.ts"], true);
      expect(keys([cut, call("green", endedAt, "passed", ["a.test.ts"], true)])).toEqual([
        "tool-cut",
        "tool-green",
      ]);
    });

    // After a reload some reports may be gone: the calls they came from still count.
    it("keeps the calls whose report is gone", () => {
      const turn = feed.turns.at(-1);
      if (turn === undefined) throw new Error("Missing test turn.");
      const tools = ["one", "two", "three"].map((callId): CodingSafeActivityTool => ({
        callId,
        tool: "keiko_verification",
        state: "succeeded",
        occurredAt: endedAt,
        presentation: {
          input: {
            text: JSON.stringify({ verifierId: "targeted-test", paths: [`${callId}.ts`] }, null, 2),
            truncated: false,
          },
          verificationOutcome: "passed",
        },
      }));
      const { checks } = factsOf(baseSnapshot, [targeted(latestAt, 2)], {
        ...feed,
        turns: [{ ...turn, tools }],
      });
      expect(checks.map(({ key }) => key)).toEqual(["check-2", "tool-two", "tool-three"]);
    });
  });

  // Seen in the running app: the summary said "Type check 1 passed" and forgot it on reload, because
  // the server then sends the tool calls without the check reports.
  it("keeps a check's result when only its tool call is left", () => {
    const turn = feed.turns[1];
    if (turn === undefined) throw new Error("expected the final turn");
    const call = (
      verifierId: string,
      verificationOutcome: CodingSafeActivityVerificationOutcome,
    ): CodingSafeActivityTool => ({
      callId: verifierId,
      tool: "keiko_verification",
      state: "succeeded",
      occurredAt: endedAt,
      presentation: {
        input: { text: JSON.stringify({ verifierId }, null, 2), truncated: false },
        verificationOutcome,
      },
    });
    const tools = [
      call("typecheck", "passed"),
      call("lint", "failed-check"),
      call("build", "isolation-unavailable"),
      call("unknown", "passed"),
    ];
    const recalled = { ...feed, turns: [{ ...turn, tools }] };
    expect(factsOf(baseSnapshot, [], recalled).checks).toMatchObject([
      {
        key: "tool-typecheck",
        verifierId: "typecheck",
        passed: 1,
        failed: 0,
        unchecked: 0,
      },
      { key: "tool-lint", verifierId: "lint", passed: 0, failed: 1, unchecked: 0 },
      {
        key: "tool-build",
        verifierId: "build",
        reason: "isolation-unavailable",
        passed: 0,
        failed: 0,
        unchecked: 1,
      },
    ]);
    const { checks } = factsOf(baseSnapshot, [verification(endedAt, 2, false)], recalled);
    expect(checks.filter(({ verifierId }) => verifierId === "typecheck")).toHaveLength(1);
  });

  // FU-1223-03.2: the row said a check passed and not that the run had changed what it checks with.
  describe("a check whose script changed during the run", () => {
    const changed = {
      verifierId: "typecheck",
      status: "passed",
      passedCount: 1,
      failedCount: 0,
      skippedCount: 0,
      durationMs: 200,
      scriptChanged: true,
    } as const;
    const recalled = (
      verificationOutcome: CodingSafeActivityVerificationOutcome,
    ): AvailableCodingSafeActivityFeed => {
      const turn = feed.turns.at(-1);
      if (turn === undefined) throw new Error("Missing test turn.");
      const tool = {
        callId: "first",
        tool: "keiko_verification",
        state: "succeeded",
        occurredAt: latestAt,
        presentation: {
          input: { text: '{\n  "verifierId": "typecheck"\n}', truncated: false },
          verificationOutcome,
        },
      } as const;
      return { ...feed, turns: [{ ...turn, tools: [tool] }] };
    };

    it("says so from its report", () => {
      const report = verification(latestAt, 2, true);
      const events = [{ ...report, verificationSummary: changed } as typeof report];
      expect(factsOf(baseSnapshot, events, feed).checks[0]?.scriptChanged).toBe(true);
      expect(factsOf(baseSnapshot, [report], feed).checks[0]).not.toHaveProperty("scriptChanged");
    });

    it("still says so after a reload, when only the settled run holds the report", () => {
      const settled = { ...baseSnapshot, state: "succeeded", latestChecks: [changed] } as const;
      const { checks } = factsOf(settled, [], recalled("passed"));
      expect(checks).toMatchObject([{ passed: 1, scriptChanged: true }]);
      const others = { ...settled, latestChecks: [{ ...changed, verifierId: "lint" }] } as const;
      expect(factsOf(others, [], recalled("passed")).checks[0]).not.toHaveProperty("scriptChanged");
      expect(factsOf(settled, [], recalled("not-run")).checks[0]).not.toHaveProperty(
        "scriptChanged",
      );
    });

    // Review of FU-1223-03.2: the settled run holds one result per verifier, so the row of the package
    // whose script had not changed said that it did.
    describe("when the settled run may hold the result of another call", () => {
      const settled = { ...baseSnapshot, state: "succeeded", latestChecks: [changed] } as const;
      const call = (
        callId: string,
        input: Readonly<Record<string, unknown>> | undefined,
        verificationOutcome: CodingSafeActivityVerificationOutcome = "passed",
      ): CodingSafeActivityTool => ({
        callId,
        tool: "keiko_verification",
        state: "succeeded",
        occurredAt: callId === "first" ? latestAt : endedAt,
        presentation: {
          ...(input === undefined
            ? {}
            : { input: { text: JSON.stringify(input, null, 2), truncated: false } }),
          verificationOutcome,
        },
      });
      const inA = { verifierId: "typecheck", packageDir: "packages/a" };
      const inB = { verifierId: "typecheck", packageDir: "packages/b" };
      const last = feed.turns.at(-1);
      if (last === undefined) throw new Error("Missing test turn.");
      const holding = (
        tools: readonly CodingSafeActivityTool[],
        earlier: readonly CodingSafeActivityTool[] = [],
      ): AvailableCodingSafeActivityFeed => ({
        ...feed,
        turns: [
          { turnId: "first", messages: [], tools: earlier, truncated: false },
          { ...last, tools },
        ],
      });
      const notes = (activity: AvailableCodingSafeActivityFeed): readonly unknown[] =>
        factsOf(settled, [], activity).checks.map(({ scriptChanged }) => scriptChanged);

      it("does not borrow a settled report when the feed dropped calls", () => {
        expect(notes({ ...holding([call("first", inA)]), droppedEventCount: 1 })).toEqual([
          undefined,
        ]);
      });

      it("does not attribute a possible native shell check to a governed call", () => {
        const shell: CodingSafeActivityTool = {
          callId: "native",
          tool: "shell",
          state: "succeeded",
          occurredAt: endedAt,
          presentation: { command: { text: "npm run typecheck", truncated: false } },
        };
        expect(notes(holding([call("first", inA), shell]))).toEqual([undefined]);
      });

      it("says nothing when the verifier ran in two packages", () => {
        expect(notes(holding([call("first", inA), call("second", inB)]))).toEqual([undefined]);
        const files = { ...changed, verifierId: "targeted-test" } as const;
        const tests = ["a", "b"].map((name) =>
          call(name, { verifierId: "targeted-test", paths: [`packages/${name}/x.test.ts`] }),
        );
        const { checks } = factsOf({ ...settled, latestChecks: [files] }, [], holding(tests));
        expect(checks.map(({ scriptChanged }) => scriptChanged)).toEqual([undefined, undefined]);
      });

      it("says nothing when an earlier request of the run checked another package", () => {
        expect(notes(holding([call("second", inB)], [call("first", inA)]))).toEqual([undefined]);
      });

      it("says nothing when another call does not show what it checked, or calls are missing", () => {
        expect(notes(holding([call("second", inA)], [call("first", undefined)]))).toEqual([
          undefined,
        ]);
        // Arguments cut off at the same place may name another package behind it.
        const input = { text: '{\n  "verifierId": "typecheck",\n  "pa', truncated: true };
        const cut = ["first", "second"].map((callId) => ({
          ...call(callId, undefined),
          presentation: { input, verificationOutcome: "passed" as const },
        }));
        expect(notes(holding(cut))).toEqual([undefined]);
        expect(notes(holding(cut.slice(1)))).toEqual([true]);
        const whole = holding([call("second", inA)]);
        expect(notes({ ...whole, truncated: true })).toEqual([undefined]);
        const turns = whole.turns.map((turn) => ({ ...turn, truncated: true }));
        expect(notes({ ...whole, turns })).toEqual([undefined]);
      });

      it("still says so after a rerun of the same check, another verifier or a refused call", () => {
        expect(notes(holding([call("first", inA, "failed-check"), call("second", inA)]))).toEqual([
          true,
        ]);
        const lint = call("first", { verifierId: "lint" });
        expect(notes(holding([lint, call("second", inA)]))).toEqual([undefined, true]);
        const refused = call("first", inB, "waiting-for-trust");
        expect(notes(holding([refused, call("second", inA)]))).toEqual([true]);
      });
    });
  });

  // Review of #4923: a check that timed out or was refused names no outcome. It was skipped, so the
  // earlier pass of the same check stood as the turn's result.
  describe("a later call that checked nothing", () => {
    const call = (
      callId: string,
      occurredAt: string,
      verificationOutcome?: CodingSafeActivityVerificationOutcome,
      text = '{\n  "verifierId": "typecheck"\n}',
    ): CodingSafeActivityTool => ({
      callId,
      tool: "keiko_verification",
      state: verificationOutcome === undefined ? "failed" : "succeeded",
      occurredAt,
      presentation: {
        input: { text, truncated: false },
        ...(verificationOutcome === undefined ? {} : { verificationOutcome }),
      },
    });
    const checksOf = (
      tools: readonly CodingSafeActivityTool[],
      events: readonly CodingWorkbenchRuntimeSseEvent[] = [],
    ): TurnFacts["checks"] => {
      const turn = feed.turns.at(-1);
      if (turn === undefined) throw new Error("Missing test turn.");
      return factsOf(baseSnapshot, events, { ...feed, turns: [{ ...turn, tools }] }).checks;
    };
    const timedOut = {
      key: "tool-second",
      verifierId: "typecheck",
      target: '{\n  "verifierId": "typecheck"\n}',
      passed: 0,
      failed: 0,
      unchecked: 1,
    };

    it("replaces the pass after a reload", () => {
      const tools = [call("first", latestAt, "passed"), call("second", endedAt)];
      expect(checksOf(tools)).toEqual([timedOut]);
    });

    it("replaces the pass while its report is still known", () => {
      const tools = [call("first", latestAt, "passed"), call("second", endedAt)];
      expect(checksOf(tools, [verification(latestAt, 2, true)])).toEqual([timedOut]);
    });

    // Review of a4fae768a: a check run in the shell reports without a verification call of its own.
    it("replaces a pass the shell reported", () => {
      const tools = [call("second", endedAt)];
      expect(checksOf(tools, [verification(latestAt, 2, true)])).toEqual([timedOut]);
    });

    // Second review: a timeout names no outcome, but its report still counted the failed step.
    it("keeps the failure its own report counted", () => {
      const tools = [call("second", endedAt)];
      const report = verification(latestAt, 2, false);
      if (report.kind !== "runtime-event" || report.verificationSummary === undefined)
        throw new Error("Missing check report.");
      const verificationSummary = { ...report.verificationSummary, deniedCount: 0 };
      expect(checksOf(tools, [{ ...report, verificationSummary }])).toMatchObject([
        { key: "check-2", failed: 1, unchecked: 0 },
      ]);
    });

    it("gives way to a pass that came after it", () => {
      const tools = [call("second", latestAt), call("first", endedAt, "passed")];
      expect(checksOf(tools)).toMatchObject([{ key: "tool-first", passed: 1, unchecked: 0 }]);
    });

    it("keeps a failure whose check is no longer named", () => {
      const tools = [
        {
          ...call("first", latestAt),
          presentation: { verificationOutcome: "failed-check" as const },
        },
        { ...call("second", endedAt), presentation: { verificationOutcome: "passed" as const } },
      ];
      expect(checksOf(tools)).toMatchObject([{ failed: 1 }, { passed: 1 }]);
    });

    it("waits for a call that still runs", () => {
      expect(checksOf([{ ...call("second", endedAt), state: "running" }])).toEqual([]);
    });
  });

  it("does not present a report without a single step as a pass", () => {
    const event = verification(endedAt, 2, true);
    if (event.kind !== "runtime-event" || event.verificationSummary === undefined)
      throw new Error("Expected a verification event.");
    const { checks } = factsOf(
      baseSnapshot,
      [{ ...event, verificationSummary: { ...event.verificationSummary, passedCount: 0 } }],
      feed,
    );
    expect(checks).toMatchObject([{ passed: 0, failed: 0, unchecked: 1 }]);
  });

  it("measures only the shown run and its own feed", () => {
    const foreign = { ...verification(endedAt, 2, true), runId: "run-other" };
    expect(factsOf(baseSnapshot, [foreign], feed).checks).toEqual([]);
    expect(
      factsOf(baseSnapshot, [verification(endedAt, 2, true)], { ...feed, runId: "other" }),
    ).toEqual({ durationMs: null, checks: [] });
  });

  it("times the newest request, not the whole run", () => {
    expect(factsOf(baseSnapshot, [], feed).durationMs).toBe(6_000);
    expect(factsOf(baseSnapshot, [], feed).startedAt).toBe(Date.parse(latestAt));
  });

  describe("what ended the run", () => {
    const failed = (
      failureCode: CodingWorkbenchRuntimeFailureCode,
      step?: RuntimeEvent["failureCode"],
      missedStepCount = 0,
    ): TurnFacts["failure"] => {
      const event: CodingWorkbenchRuntimeSseEvent = {
        schemaVersion,
        runId,
        cursor: "event-9",
        sequence: 9,
        state: "running",
        revision: 2,
        kind: "runtime-event",
        occurredAt: endedAt,
        eventKind: "failure-redacted",
        ...(step === undefined ? {} : { failureCode: step }),
      };
      return factsOf({ ...baseSnapshot, failureCode }, [event], feed, missedStepCount).failure;
    };

    it("takes the cause of a failed model step from the step itself", () => {
      expect(failed("model-turn-failed", "stream-incomplete")).toEqual({
        runId,
        code: "model-turn-failed",
        cause: "stream-incomplete",
      });
    });

    // keiko-lab #54: the run that ended on a too long conversation says so.
    it("names a too long conversation as the cause", () => {
      expect(failed("model-turn-failed", "context-overflow")).toEqual({
        runId,
        code: "model-turn-failed",
        cause: "context-overflow",
      });
    });

    // A step may fail and recover; the run then ended on something else.
    it("does not blame a model step that recovered", () => {
      expect(failed("runtime-failed", "stream-incomplete")).toEqual({
        runId,
        code: "runtime-failed",
        cause: undefined,
      });
    });

    it.each([
      ["provider-unavailable", "provider-unavailable"],
      ["envelope-duration-exhausted", "time-limit"],
      ["output-limit-reached", "output-exhausted"],
      ["output-exhausted-repeated", "output-exhausted"],
      ["edits-blocked", "edits-refused"],
      ["edit-retries-exhausted", "edits-refused"],
      ["authority-budget-exceeded", "budget-used"],
    ] as const)("takes the run's own cause for %s", (code, cause) => {
      expect(failed(code, "provider-failed")).toEqual({ runId, code, cause });
    });

    // A refused commit settles the run as failed; the missed step says what happened.
    it("leaves a run that lacks its delivery to the missed step", () => {
      expect(failed("delivery-not-evidenced", undefined, 1)).toBeUndefined();
      expect(failed("delivery-not-evidenced")).toMatchObject({ code: "delivery-not-evidenced" });
      expect(failed("runtime-failed", undefined, 1)).toMatchObject({ code: "runtime-failed" });
    });

    it("invents no cause for a failure that names none", () => {
      expect(failed("runtime-failed")).toEqual({ runId, code: "runtime-failed", cause: undefined });
    });

    it.each(["succeeded", "cancelled"] as const)("names none for a %s run", (state) => {
      expect(
        factsOf({ ...baseSnapshot, state, failureCode: "runtime-failed" }, [], feed).failure,
      ).toBeUndefined();
    });

    // Owner decision "no check run is not a failed run" (ADR-0137).
    it("does not call a run failed that only lacks a passing check", () => {
      expect(failed("verification-not-evidenced")).toBeUndefined();
    });
  });

  it.each([
    ["no-check-run", 0, 1],
    ["budget-exhausted", 0, 1],
    ["check-not-started", 0, 1],
    ["check-failed", 1, 0],
  ] as const)("carries the run's own verdict %s", (gap, failedCount, unchecked) => {
    const { checks } = factsOf(
      { ...baseSnapshot, failureCode: "verification-not-evidenced", verificationGap: gap },
      [],
      feed,
    );
    expect(checks).toEqual([
      { key: "settlement", verifierId: undefined, gap, passed: 0, failed: failedCount, unchecked },
    ]);
  });
});

describe("factsStateRunOutcome", () => {
  const checked = { key: "a", verifierId: "test", passed: 0, failed: 0, unchecked: 0 } as const;
  const facts = (over: Partial<TurnFacts>): TurnFacts => ({
    durationMs: 1,
    checks: [],
    ...over,
  });
  const failedWith = (
    failureCode: "runtime-failed" | "verification-not-evidenced",
  ): CodingWorkbenchRuntimeSnapshot => ({ ...baseSnapshot, state: "failed", failureCode });

  it("holds for a failure the facts name", () => {
    const failure = { runId, code: "runtime-failed", cause: undefined } as const;
    expect(factsStateRunOutcome(failedWith("runtime-failed"), facts({ failure }), 0)).toBe(true);
  });

  it.each([{ failed: 1 }, { unchecked: 1 }])("holds for a run that lacks a check: %o", (over) => {
    const checks = [{ ...checked, ...over }];
    const snapshot = failedWith("verification-not-evidenced");
    expect(factsStateRunOutcome(snapshot, facts({ checks }), 0)).toBe(true);
    // A run that failed for another reason is not explained by a check that did not run.
    expect(factsStateRunOutcome(failedWith("runtime-failed"), facts({ checks }), 0)).toBe(false);
  });

  it("holds for a run that lacks its delivery once a missed step says so", () => {
    const snapshot: CodingWorkbenchRuntimeSnapshot = {
      ...baseSnapshot,
      failureCode: "delivery-not-evidenced",
    };
    expect(factsStateRunOutcome(snapshot, facts({}), 1)).toBe(true);
    expect(factsStateRunOutcome(snapshot, facts({}), 0)).toBe(false);
  });

  it("does not hold while the facts show passed checks only, or none", () => {
    const snapshot = failedWith("verification-not-evidenced");
    const checks = [{ ...checked, passed: 1 }];
    expect(factsStateRunOutcome(snapshot, facts({ checks }), 0)).toBe(false);
    expect(factsStateRunOutcome(snapshot, facts({}), 0)).toBe(false);
    expect(factsStateRunOutcome(null, facts({}), 0)).toBe(false);
  });
});

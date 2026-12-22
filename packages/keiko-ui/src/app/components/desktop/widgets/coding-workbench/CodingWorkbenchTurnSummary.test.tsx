import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  type CodingWorkbenchRuntimeSnapshot,
  type CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingSafeActivityVerificationOutcome,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
import { CodingWorkbenchTurnSummary, turnFacts } from "./CodingWorkbenchTurnSummary";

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

describe("Workbench turn summary", () => {
  it("uses the last turn's request and check evidence, with a way to request verification again", () => {
    const facts = turnFacts(
      baseSnapshot,
      [verification(startedAt, 1, true), verification(endedAt, 2, false)],
      feed,
    );
    const onRequest = vi.fn();
    render(
      <CodingWorkbenchTurnSummary
        facts={facts}
        revert={null}
        onReview={vi.fn()}
        onPrepareCommit={undefined}
        onRequestCheck={onRequest}
        actions={null}
      />,
    );
    expect(screen.getByText("6 s")).toBeVisible();
    expect(screen.getByText("Not checked: Type check – this change is not verified")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Check again" }));
    expect(onRequest).toHaveBeenCalledExactlyOnceWith("typecheck");
    fireEvent.click(screen.getByText("Details", { selector: "summary" }));
    expect(
      screen.getByText("Not checked: Type check – this change is not verified").closest("li"),
    ).toHaveAttribute("data-tone", "warning");
  });

  it("leaves missing boundaries unmeasured", () => {
    expect(turnFacts(baseSnapshot, [], { ...feed, turns: [] })).toEqual({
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
    const { checks } = turnFacts(snapshot, [verification(latestAt, 2, true)], feed);
    expect(checks).toMatchObject([
      { verifierId: "typecheck", passed: 1, unchecked: 0 },
      { key: "settlement", passed: 0, unchecked: 1 },
    ]);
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
    const { checks } = turnFacts(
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

  // Review of #4923: every attempt was listed, so a check that failed and then passed still showed
  // the failure at the end of the turn.
  it("shows where each check ended, not its earlier attempts", () => {
    const { checks } = turnFacts(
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
      const { checks } = turnFacts(baseSnapshot, events, feed);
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
        turnFacts(baseSnapshot, events, { ...feed, turns: [{ ...turn, tools }] }).checks.map(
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
      ]);
      expect(
        reasons(
          [call("first", latestAt, "passed"), call("late", endedAt, "isolation-unavailable")],
          [first],
        ),
      ).toEqual([undefined]);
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
    expect(turnFacts(baseSnapshot, [], recalled).checks).toEqual([
      { key: "tool-typecheck", verifierId: "typecheck", passed: 1, failed: 0, unchecked: 0 },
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
    const { checks } = turnFacts(baseSnapshot, [verification(endedAt, 2, false)], recalled);
    expect(checks.filter(({ verifierId }) => verifierId === "typecheck")).toHaveLength(1);
  });

  it("does not present a report without a single step as a pass", () => {
    const event = verification(endedAt, 2, true);
    if (event.kind !== "runtime-event" || event.verificationSummary === undefined)
      throw new Error("Expected a verification event.");
    const { checks } = turnFacts(
      baseSnapshot,
      [{ ...event, verificationSummary: { ...event.verificationSummary, passedCount: 0 } }],
      feed,
    );
    expect(checks).toMatchObject([{ passed: 0, failed: 0, unchecked: 1 }]);
  });

  it("marks a real failure as one, with its counts", () => {
    const event = verification(endedAt, 2, false);
    if (event.kind !== "runtime-event" || event.verificationSummary === undefined)
      throw new Error("Expected a verification event.");
    render(
      <CodingWorkbenchTurnSummary
        facts={turnFacts(
          baseSnapshot,
          [{ ...event, verificationSummary: { ...event.verificationSummary, deniedCount: 0 } }],
          feed,
        )}
        revert={null}
        onReview={vi.fn()}
        onPrepareCommit={undefined}
        onRequestCheck={undefined}
        actions={null}
      />,
    );
    expect(screen.getByText(/0 passed · 1 failed · 0 not checked/u).closest("li")).toHaveAttribute(
      "data-tone",
      "failure",
    );
  });

  it("measures only the shown run and its own feed", () => {
    const foreign = { ...verification(endedAt, 2, true), runId: "run-other" };
    expect(turnFacts(baseSnapshot, [foreign], feed).checks).toEqual([]);
    expect(
      turnFacts(baseSnapshot, [verification(endedAt, 2, true)], { ...feed, runId: "other" }),
    ).toEqual({ durationMs: null, checks: [] });
  });

  it("says that an undone turn is undone instead of counting its changes", () => {
    const summary = (staged: boolean): ReactElement => (
      <CodingWorkbenchTurnSummary
        facts={{ durationMs: null, checks: [] }}
        revert={{ staged, fileCount: 2, additions: 5, deletions: 1 }}
        onReview={vi.fn()}
        onPrepareCommit={undefined}
        onRequestCheck={undefined}
        actions={null}
      />
    );
    const { rerender } = render(summary(false));
    expect(screen.getByText("2 changed files · +5 −1")).toBeVisible();
    rerender(summary(true));
    expect(screen.queryByText("2 changed files · +5 −1")).toBeNull();
    expect(screen.getByText("The changes of this turn are undone.")).toBeVisible();
  });
});

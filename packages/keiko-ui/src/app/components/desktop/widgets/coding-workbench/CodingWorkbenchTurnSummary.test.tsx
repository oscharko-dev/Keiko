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
        undefined,
      ]);
      expect(
        reasons(
          [call("first", latestAt, "passed"), call("late", endedAt, "isolation-unavailable")],
          [first],
        ),
      ).toEqual([undefined, "isolation-unavailable"]);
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
          input: { text: '{\n  "verifierId": "targeted-test"\n}', truncated: false },
          verificationOutcome: "passed",
        },
      }));
      const { checks } = turnFacts(baseSnapshot, [targeted(latestAt, 2)], {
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
    expect(turnFacts(baseSnapshot, [], recalled).checks).toEqual([
      {
        key: "tool-typecheck",
        verifierId: "typecheck",
        recalled: true,
        passed: 1,
        failed: 0,
        unchecked: 0,
      },
      { key: "tool-lint", verifierId: "lint", recalled: true, passed: 0, failed: 1, unchecked: 0 },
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
    ): ReturnType<typeof turnFacts>["checks"] => {
      const turn = feed.turns.at(-1);
      if (turn === undefined) throw new Error("Missing test turn.");
      return turnFacts(baseSnapshot, events, { ...feed, turns: [{ ...turn, tools }] }).checks;
    };
    const timedOut = {
      key: "tool-second",
      verifierId: "typecheck",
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

  it("says how a recalled check ended without inventing step counts", () => {
    render(
      <CodingWorkbenchTurnSummary
        facts={{
          durationMs: null,
          checks: [
            {
              key: "a",
              verifierId: "typecheck",
              recalled: true,
              passed: 1,
              failed: 0,
              unchecked: 0,
            },
            { key: "b", verifierId: undefined, recalled: true, passed: 0, failed: 1, unchecked: 0 },
          ],
        }}
        revert={null}
        onReview={vi.fn()}
        onPrepareCommit={undefined}
        onRequestCheck={undefined}
        actions={null}
      />,
    );
    const [passed, failed] = screen.getAllByRole("listitem");
    expect(passed).toHaveTextContent(/^Type check\s*passed$/u);
    expect(failed).toHaveTextContent(/^Check\s*failed$/u);
    expect(failed).toHaveAttribute("data-tone", "failure");
  });

  // Seen in the running app: the actions vanished at the first key typed into the message field.
  describe("while the message field holds text", () => {
    const summary = (
      commitOpensGit: boolean,
    ): Record<"prepare" | "request" | "review", () => void> => {
      const actions = { prepare: vi.fn(), request: vi.fn(), review: vi.fn() };
      render(
        <CodingWorkbenchTurnSummary
          facts={turnFacts(baseSnapshot, [verification(endedAt, 2, false)], feed)}
          revert={null}
          onReview={actions.review}
          onPrepareCommit={actions.prepare}
          onRequestCheck={actions.request}
          draftBlocked
          commitOpensGit={commitOpensGit}
          actions={null}
        />,
      );
      return actions;
    };
    const reason = "Send or clear the text in the message field first.";

    it("keeps the actions in place and says why they wait", () => {
      const { prepare, request, review } = summary(false);
      for (const name of ["Prepare commit", "Check again"]) {
        const button = screen.getByRole("button", { name });
        expect(button).toHaveAttribute("aria-disabled", "true");
        expect(button).toHaveAccessibleDescription(reason);
        fireEvent.click(button);
      }
      expect(prepare).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
      expect(review).toHaveBeenCalledOnce();
    });

    it("still opens the Git window, which needs no message", () => {
      const { prepare } = summary(true);
      fireEvent.click(screen.getByRole("button", { name: "Prepare commit" }));
      expect(prepare).toHaveBeenCalledOnce();
      expect(screen.getByText(reason)).toBeVisible();
    });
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

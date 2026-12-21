import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  type CodingWorkbenchRuntimeSnapshot,
  type CodingWorkbenchRuntimeSseEvent,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { AvailableCodingSafeActivityFeed } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";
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
      { verifierId: "typecheck", unchecked: 1, failed: 0 },
      { key: "tool-refused", reason: "waiting-for-trust", unchecked: 1 },
    ]);
  });
});

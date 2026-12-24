// Test support for this package's own tests: an owner over the in-memory store with recording
// doubles, a deterministic clock and sequential ids. Not compiled into the package.

import type { AskHumanRequestInput } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import {
  createAskHumanOwnerWithTestLimits,
  type AskHumanCallContext,
  type AskHumanOwner,
  type AskHumanOwnerOptions,
} from "./owner.js";
import type { AskHumanStore } from "./ports.js";
import {
  createInMemoryAskHumanStore,
  createManualClock,
  createRecordingAskHumanLogSink,
  createRecordingHumanChannel,
  createSequenceIds,
  type RecordedAskHumanLine,
} from "./testing.js";

export const RUN: AskHumanCallContext = {
  surface: "chat",
  runId: "run-a",
  correlationId: "corr-run-a-0001",
};

export const GUIDE: AskHumanRequestInput = {
  kind: "needs_internet",
  question: "Please paste the migration guide for foo 5.2.",
  why: "My knowledge ends before foo 5.2 was released.",
  reference: "foo 5.2",
};

export const FACT: AskHumanRequestInput = {
  kind: "missing_knowledge",
  question: "Which team owns the billing service?",
  why: "Nothing in the repository names an owner.",
};

export function target(
  requestId: string,
  surface: AskHumanCallContext["surface"] = "chat",
): {
  readonly surface: AskHumanCallContext["surface"];
  readonly requestId: string;
  readonly correlationId: string;
} {
  return { surface, requestId, correlationId: "corr-target-0001" };
}

export function ownerFixture(
  overrides: Partial<Omit<AskHumanOwnerOptions, "channel" | "log">> & {
    readonly store?: AskHumanStore;
  } = {},
): {
  readonly owner: AskHumanOwner;
  readonly store: AskHumanStore;
  readonly channel: ReturnType<typeof createRecordingHumanChannel>;
  readonly log: ReturnType<typeof createRecordingAskHumanLogSink>;
  readonly clock: ReturnType<typeof createManualClock>;
} {
  const store = overrides.store ?? createInMemoryAskHumanStore();
  const channel = createRecordingHumanChannel();
  const log = createRecordingAskHumanLogSink();
  const clock = createManualClock();
  // Tests may lower a limit to reach it in a few steps; production owners cannot.
  const owner = createAskHumanOwnerWithTestLimits({
    clock,
    ids: createSequenceIds(),
    ...overrides,
    store,
    channel,
    log,
  });
  return { owner, store, channel, log, clock };
}

/** The registered fields of a recorded line, with its op. */
export function fieldsOf(line: RecordedAskHumanLine): Readonly<Record<string, unknown>> {
  return { ...line.extra, op: line.op };
}

export function phases(lines: readonly RecordedAskHumanLine[]): readonly unknown[] {
  return lines.map((line) => line.extra?.phase ?? line.extra?.failureKind);
}

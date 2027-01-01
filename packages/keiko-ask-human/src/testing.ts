// Test doubles for compositions and the shared scenario table: the in-memory store, a recording
// human channel, a recording log sink, and deterministic clock and ids. Not for production use.

import type { AskHumanPresentedRequest } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type {
  AskHumanClock,
  AskHumanIds,
  AskHumanLogSink,
  AskHumanWithdrawReason,
  HumanChannel,
} from "./ports.js";

export { createInMemoryAskHumanStore, type InMemoryAskHumanStore } from "./in-memory-store.js";

/** A synthetic credential for exercising the credential floor in tests and scenarios. */
export function syntheticGithubToken(): string {
  return ["ghp_", "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123"].join("");
}

export interface RecordingHumanChannel extends HumanChannel {
  readonly presented: AskHumanPresentedRequest[];
  readonly withdrawn: { readonly requestId: string; readonly reason: AskHumanWithdrawReason }[];
  /** Every show and withdrawal in the order the channel received them. */
  readonly events: { readonly kind: "present" | "withdraw"; readonly requestId: string }[];
  /** While set, `present` throws this error instead of recording. */
  failPresentWith: Error | undefined;
  /** While set, `withdraw` throws this error instead of recording. */
  failWithdrawWith: Error | undefined;
}

export function createRecordingHumanChannel(): RecordingHumanChannel {
  const channel: RecordingHumanChannel = {
    presented: [],
    withdrawn: [],
    events: [],
    failPresentWith: undefined,
    failWithdrawWith: undefined,
    present: (request): Promise<void> => {
      if (channel.failPresentWith !== undefined) return Promise.reject(channel.failPresentWith);
      channel.presented.push(request);
      channel.events.push({ kind: "present", requestId: request.requestId });
      return Promise.resolve();
    },
    withdraw: (requestId, reason): Promise<void> => {
      if (channel.failWithdrawWith !== undefined) return Promise.reject(channel.failWithdrawWith);
      channel.withdrawn.push({ requestId, reason });
      channel.events.push({ kind: "withdraw", requestId });
      return Promise.resolve();
    },
  };
  return channel;
}

/** A bound Activity Log event: envelope and op at the top, registered fields under `extra`. */
export type RecordedAskHumanLine = Parameters<AskHumanLogSink["write"]>[0] & {
  readonly extra?: Readonly<Record<string, unknown>>;
};

export interface RecordingAskHumanLogSink extends AskHumanLogSink {
  readonly lines: RecordedAskHumanLine[];
  /** While set, `write` throws this error instead of recording. */
  failWith: Error | undefined;
}

export function createRecordingAskHumanLogSink(): RecordingAskHumanLogSink {
  const lines: RecordedAskHumanLine[] = [];
  const sink: RecordingAskHumanLogSink = {
    lines,
    failWith: undefined,
    write: (event): void => {
      if (sink.failWith !== undefined) throw sink.failWith;
      lines.push(event);
    },
  };
  return sink;
}

export interface ManualClock extends AskHumanClock {
  advance: (ms: number) => void;
}

export function createManualClock(startMs = Date.UTC(2026, 11, 22, 12, 0, 0)): ManualClock {
  let now = startMs;
  return {
    now: (): number => now,
    advance: (ms): void => {
      now += ms;
    },
  };
}

/** Sequential ids: deterministic for tests, never for production (production ids are unguessable). */
export function createSequenceIds(prefix = "ask"): AskHumanIds {
  let request = 0;
  let material = 0;
  return {
    requestId: (): string => {
      request += 1;
      return `${prefix}-request-${String(request)}`;
    },
    materialId: (): string => {
      material += 1;
      return `${prefix}-material-${String(material)}`;
    },
  };
}

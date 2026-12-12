import { describe, expect, it } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import type { DesktopChatModelStatusState } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import { chatModelWaitTrace, withChatOutageWindow } from "./chat-model-wait.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

function harness(
  writable = true,
  delivery: "stream-frame" | "polled-status" = "stream-frame",
): {
  readonly frames: DesktopChatModelStatusState[];
  readonly lines: ServerLogEvent[];
  readonly trace: ReturnType<typeof chatModelWaitTrace>;
} {
  const frames: DesktopChatModelStatusState[] = [];
  const lines: ServerLogEvent[] = [];
  const trace = chatModelWaitTrace(
    (state) => {
      if (!writable) return false;
      frames.push(state);
      return true;
    },
    "chat-turn-correlation",
    delivery,
    { write: (event): void => void lines.push(event) },
  );
  return { frames, lines, trace };
}

function observe(
  trace: ReturnType<typeof chatModelWaitTrace>,
): NonNullable<ReturnType<typeof chatModelWaitTrace>["policy"]["retryObserver"]> {
  const observer = trace.policy.retryObserver;
  if (observer === undefined) throw new Error("expected an observer");
  return observer;
}

describe("a Chat turn that waits for an overloaded model gateway", () => {
  it("asks the gateway to ride out an outage and to tell it so", () => {
    const { trace } = harness();
    expect(trace.policy.outagePolicy).toBe("outage-window");
    expect(trace.policy.retryObserver).toBeTypeOf("function");
  });

  it("tells the person once that Keiko keeps trying, and once that the model answers again", () => {
    const { frames, lines, trace } = harness();
    const observer = observe(trace);
    observer({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    observer({ kind: "scheduled", attempt: 2, retryPolicy: "outage-window" });
    observer({ kind: "admission-wait", reason: "provider-cooldown", retryPolicy: "outage-window" });
    observer({ kind: "settled", outcome: "answered" });
    expect(frames).toEqual(["retrying", "recovered"]);
    const proofs = lines.map((line) =>
      expectActivityLogProof(
        "chat.stream.model-status.emitted-line",
        formatActivityLogProofLine(line),
      ),
    );
    expect(proofs).toEqual([
      expect.objectContaining({
        state: "retrying",
        trigger: "retry-scheduled",
        attempt: 1,
        delivery: "stream-frame",
        written: true,
      }),
      expect.objectContaining({ state: "recovered", delivery: "stream-frame", written: true }),
    ]);
    expect(lines[0]?.correlationId).toBe("chat-turn-correlation");
    expect(lines[1]?.extra).not.toHaveProperty("attempt");
  });

  // Codex review #12: a buffered request stores its state for the window to poll. The line says
  // so, so a state that cleared between two polls is never read as one the person saw.
  it("records a buffered request's state as polled status, also when it clears before a poll", () => {
    const { frames, lines, trace } = harness(true, "polled-status");
    const observer = observe(trace);
    observer({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    observer({ kind: "settled", outcome: "answered" });
    expect(frames).toEqual(["retrying", "recovered"]);
    expect(
      lines.map((line) =>
        expectActivityLogProof(
          "chat.stream.model-status.emitted-line",
          formatActivityLogProofLine(line),
        ),
      ),
    ).toEqual([
      expect.objectContaining({ state: "retrying", delivery: "polled-status", written: true }),
      expect.objectContaining({ state: "recovered", delivery: "polled-status", written: true }),
    ]);
  });

  it("names a wait behind the breaker as an admission wait", () => {
    const { frames, lines, trace } = harness();
    observe(trace)({
      kind: "admission-wait",
      reason: "circuit-cooldown",
      retryPolicy: "outage-window",
    });
    expect(frames).toEqual(["retrying"]);
    expect(lines[0]?.extra).toMatchObject({ trigger: "admission-wait" });
    expect(lines[0]?.extra).not.toHaveProperty("attempt");
  });

  it("says nothing for a call that answered at once or that failed for good", () => {
    const answered = harness();
    observe(answered.trace)({ kind: "settled", outcome: "answered" });
    expect(answered.frames).toEqual([]);
    const failed = harness();
    const observer = observe(failed.trace);
    observer({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    observer({ kind: "settled", outcome: "failed" });
    // The turn's own error frame follows a failure; no `recovered` claims an answer that never came.
    expect(failed.frames).toEqual(["retrying"]);
  });

  it("records a frame the ended stream could not take as not written", () => {
    const { lines, trace } = harness(false);
    observe(trace)({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    expect(lines[0]?.extra).toMatchObject({ state: "retrying", written: false });
  });

  it("shows a second outage of the same turn again after it recovered", () => {
    const { frames, trace } = harness();
    const observer = observe(trace);
    observer({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    observer({ kind: "settled", outcome: "answered" });
    observer({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    observer({ kind: "settled", outcome: "answered" });
    expect(frames).toEqual(["retrying", "recovered", "retrying", "recovered"]);
  });

  it("reports a later outage again after a call that failed while it waited", () => {
    const { frames, trace } = harness();
    const observer = observe(trace);
    observer({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    observer({ kind: "settled", outcome: "failed" });
    observer({ kind: "scheduled", attempt: 1, retryPolicy: "outage-window" });
    expect(frames).toEqual(["retrying", "retrying"]);
  });
});

describe("withChatOutageWindow", () => {
  it("asks for the outage window on every buffered and streamed Chat call", async () => {
    const seen: unknown[] = [];
    const model = withChatOutageWindow({
      call: (request) => {
        seen.push(request.outagePolicy);
        return Promise.reject(new Error("not called further"));
      },
      callStream: (request) => {
        seen.push(request.outagePolicy);
        return [][Symbol.iterator]() as unknown as ReturnType<NonNullable<ModelPort["callStream"]>>;
      },
    });
    const request = { modelId: "m", messages: [] };
    await model.call(request, new AbortController().signal).catch(() => undefined);
    model.callStream?.(request, new AbortController().signal);
    expect(seen).toEqual(["outage-window", "outage-window"]);
  });
});

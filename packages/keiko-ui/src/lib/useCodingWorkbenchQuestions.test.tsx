import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ApiError } from "./api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "./client-diagnostics";
import {
  answerCodingWorkbenchRuntimeQuestion,
  listCodingWorkbenchRuntimeQuestions,
  newCodingWorkbenchRuntimeRequestId,
  rejectCodingWorkbenchRuntimeQuestion,
} from "./coding-workbench-runtime-api";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  redeemCodingAppSessionPairingNavigation,
  type CodingAppSessionPairingSeams,
} from "./coding-app-session-client";
import { useCodingWorkbenchQuestions } from "./useCodingWorkbenchQuestions";

vi.mock("./coding-workbench-runtime-api", () => ({
  answerCodingWorkbenchRuntimeQuestion: vi.fn(),
  listCodingWorkbenchRuntimeQuestions: vi.fn(),
  rejectCodingWorkbenchRuntimeQuestion: vi.fn(),
  newCodingWorkbenchRuntimeRequestId: vi.fn((): string => "ui-req"),
}));

// #2478: the list route serves the channel-carried payload with the session facet of the caller's
// own cookie; the question shapes and bounds inside are unchanged.
const pending = {
  session: "active",
  questions: [
    {
      id: "que_1",
      questions: [
        {
          header: "Decision",
          question: "Continue?",
          options: [{ label: "Continue", description: "Proceed once" }],
        },
      ],
    },
  ],
} as const;

const emptyActive = { session: "active", questions: [] } as const;

// A launcher re-pair that arrives without a page load (F65): a fragment, and a pair endpoint that
// acknowledges it.
const REPAIR_SEAMS: CodingAppSessionPairingSeams = {
  readFragment: (): string =>
    encodeCodingAppSessionPairingFragment({
      requestId: "req_re-pair",
      issuedAtMs: 1,
      claim: "e".repeat(64),
    }),
  stripFragment: (): void => undefined,
  postPairing: (): Promise<unknown> => Promise.resolve({ schemaVersion: "1" }),
};

const snapshot = { schemaVersion: "1", state: "paused", revision: 3, updatedAt: "x" } as const;

async function flush(): Promise<void> {
  await act(async () => Promise.resolve());
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve = (_value: T): void => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

// A stable identity keeps mutation refresh assertions independent from incidental rerenders.
const stableRefresh = vi.fn(() => Promise.resolve());

function activeInput(
  refreshSnapshot: () => Promise<void> = stableRefresh,
): Parameters<typeof useCodingWorkbenchQuestions>[0] {
  return {
    runId: "run-1",
    revision: 3,
    runState: "paused",
    runtimeEventSignal: 0,
    refreshSnapshot,
  };
}

describe("useCodingWorkbenchQuestions", () => {
  afterEach(() => vi.clearAllMocks());

  it("lists again after a re-pair without a page load (F65)", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions)
      .mockResolvedValueOnce({ session: "unpaired", questions: [] })
      .mockResolvedValue(pending);
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();
    expect(view.result.current).toMatchObject({ status: "unpaired" });

    await act(async () => {
      await redeemCodingAppSessionPairingNavigation(REPAIR_SEAMS);
    });
    await flush();

    expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
    expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });
    view.unmount();
  });

  it("lists the run's questions without refreshing the revision-stable read", async () => {
    const refreshSnapshot = vi.fn(() => Promise.resolve());
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(pending);
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput(refreshSnapshot)));
    await flush();

    expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });
    expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledWith(
      "run-1",
      { requestId: "ui-req", expectedRevision: 3 },
      expect.any(AbortSignal),
    );
    expect(refreshSnapshot).not.toHaveBeenCalled();
    view.unmount();
  });

  // #3627: another paired view answered the visible question. Its settlement arrives only as a
  // content-free runtime event, so a visible question re-lists too instead of staying actionable.
  it("re-lists a visible question when a runtime event signals it may have settled elsewhere", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(pending)
        .mockResolvedValue(emptyActive);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });

      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  // PR #3625 review: an answer event that arrives while a listing is in flight queues a resync.
  // The older listing may still return the question another view already answered; the queued
  // listing must run anyway instead of being dropped with that stale, non-empty answer.
  it("runs a resync queued during a listing even when that listing still finds the question", async () => {
    vi.useFakeTimers();
    try {
      let resolveInFlight: ((value: typeof pending) => void) | undefined;
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(pending)
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              resolveInFlight = resolve;
            }),
        )
        .mockResolvedValue(emptyActive);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });

      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
      view.rerender({ ...activeInput(), runtimeEventSignal: 2 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);

      await act(async () => {
        resolveInFlight?.(pending);
        await vi.advanceTimersByTimeAsync(0);
      });
      await flush();
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(3);
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  // #2386 regression: a required question is raised only AFTER the initial listing (the runtime
  // publishes a content-free observation event when it registers). Without the event-driven
  // resync the section stays on "no pending questions" forever and the run hangs on the question.
  it("re-lists when a runtime event signals question activity", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(pending);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });

      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1_500);
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(4);
      expect(newCodingWorkbenchRuntimeRequestId).toHaveBeenCalledTimes(4);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(4);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces same-run signals without aborting an in-flight list", async () => {
    vi.useFakeTimers();
    try {
      const inFlight = deferred<Awaited<ReturnType<typeof listCodingWorkbenchRuntimeQuestions>>>();
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockReturnValueOnce(inFlight.promise)
        .mockResolvedValueOnce(pending);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      const inFlightSignal = vi.mocked(listCodingWorkbenchRuntimeQuestions).mock.calls[1]?.[2];

      view.rerender({ ...activeInput(), runtimeEventSignal: 2 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
      expect(inFlightSignal?.aborted).toBe(false);

      await act(async () => {
        inFlight.resolve(emptyActive);
        await Promise.resolve();
      });
      await flush();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
      await flush();

      expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(3);
      expect(inFlightSignal?.aborted).toBe(false);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an initially empty run one-shot without polling", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(emptyActive);
      const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
      await flush();
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(1);

      for (const delay of [400, 500, 1_500, 3_000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
        await flush();
      }
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(60_000);
      });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(1);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resyncs when an active run first projects with runtime activity", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(pending);
      const view = renderHook(() =>
        useCodingWorkbenchQuestions({ ...activeInput(), runtimeEventSignal: 1 }),
      );
      await flush();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();

      expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resyncs when an inactive workbench activates without a retained runtime event", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(pending);
      const inactive: Parameters<typeof useCodingWorkbenchQuestions>[0] = {
        ...activeInput(),
        runId: undefined,
        revision: undefined,
        runState: undefined,
      };
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: inactive,
      });
      await flush();
      expect(listCodingWorkbenchRuntimeQuestions).not.toHaveBeenCalled();

      view.rerender(activeInput());
      await flush();
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();

      expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("caps an empty resync at three visibility retries", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(emptyActive);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();
      for (const delay of [500, 1_500, 3_000]) {
        await act(async () => {
          await vi.advanceTimersByTimeAsync(delay);
        });
        await flush();
      }

      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(5);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels bounded retries when the run changes", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(pending);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();

      view.rerender({ ...activeInput(), runId: "run-2", runtimeEventSignal: 0 });
      await flush();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });

      // No run-1 retry outlives the switch. The new run is listed, then resynced once after its
      // activation — a visible question resyncs too since #3627 (another view may settle it).
      expect(vi.mocked(listCodingWorkbenchRuntimeQuestions).mock.calls.map(([run]) => run)).toEqual(
        ["run-1", "run-1", "run-2", "run-2"],
      );
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels bounded retries on unmount", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(emptyActive);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();
      view.unmount();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops bounded retries when the app session is unpaired", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce({ session: "unpaired", questions: [] });
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await flush();

      expect(view.result.current.status).toBe("unpaired");
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops bounded retries when a resync request fails", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockRejectedValueOnce(new TypeError("offline"));
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      await flush();

      expect(view.result.current.status).toBe("offline");
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledTimes(2);
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports a failed listing body-free under the request's own correlation id", async () => {
    const reports: { readonly message: string; readonly meta: ClientDiagnosticMeta | undefined }[] =
      [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    try {
      const refused = new ApiError("CODING_RUNTIME_RUN_NOT_FOUND", "private failure text", 404);
      refused.correlationId = "corr-listing";
      vi.mocked(listCodingWorkbenchRuntimeQuestions).mockRejectedValue(refused);
      const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
      await flush();

      expect(view.result.current).toMatchObject({ status: "error", questions: [] });
      expect(reports).toHaveLength(1);
      expect(reports[0]?.message).toContain("questions channel read failed");
      expect(reports[0]?.meta?.correlationId).toBe("corr-listing");
      expect(JSON.stringify(reports)).not.toMatch(/private failure text|run-1/u);
      view.unmount();
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("reports nothing for a listing the run's end cancelled", async () => {
    const writer = vi.fn();
    setClientDiagnosticWriter(writer);
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions).mockImplementation(
        (_runId, _input, signal) =>
          new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          }),
      );
      const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
      await flush();
      expect(listCodingWorkbenchRuntimeQuestions).toHaveBeenCalledOnce();
      view.unmount();
      await flush();
      expect(writer).not.toHaveBeenCalled();
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  // Stability audit item 6: a failed re-list replaced the state with an empty list, which unmounted
  // the answer form and the draft typed into it. The last known questions stay, with the failure.
  it("keeps the last known questions when a re-list fails, and drops them for another run", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(pending)
        .mockRejectedValueOnce(new TypeError("offline"))
        .mockResolvedValue(emptyActive);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      expect(view.result.current.status).toBe("ready");

      view.rerender({ ...activeInput(), runtimeEventSignal: 1 });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();

      expect(view.result.current).toMatchObject({
        status: "offline",
        questions: pending.questions,
        errorCode: "CODING_RUNTIME_QUESTION_FAILED",
      });

      // Questions belong to one run: another run's failed listing must not inherit them.
      vi.mocked(listCodingWorkbenchRuntimeQuestions).mockRejectedValue(new TypeError("offline"));
      view.rerender({ ...activeInput(), runId: "run-2", runtimeEventSignal: 1 });
      await flush();
      expect(view.result.current).toMatchObject({ status: "offline", questions: [] });
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  // A question can also be raised while the run is paused (the in-flight turn keeps running); the
  // sticky-paused orchestrator suppresses adapter events, so the resume transition must re-list.
  it("re-lists when the run state transitions while active", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(listCodingWorkbenchRuntimeQuestions)
        .mockResolvedValueOnce(emptyActive)
        .mockResolvedValueOnce(pending);
      const view = renderHook((input) => useCodingWorkbenchQuestions(input), {
        initialProps: activeInput(),
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "empty", questions: [] });

      view.rerender({ ...activeInput(), runState: "running" });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      await flush();
      expect(view.result.current).toMatchObject({ status: "ready", questions: pending.questions });
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("never lists an inactive run and reports a terminal run distinctly", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(pending);
    const idle = renderHook(() =>
      useCodingWorkbenchQuestions({
        runId: "run-1",
        revision: 3,
        runState: "idle",
        runtimeEventSignal: 0,
        refreshSnapshot: stableRefresh,
      }),
    );
    await flush();
    expect(idle.result.current).toMatchObject({ status: "empty", questions: [] });
    expect(listCodingWorkbenchRuntimeQuestions).not.toHaveBeenCalled();
    idle.unmount();

    const done = renderHook(() =>
      useCodingWorkbenchQuestions({
        runId: "run-1",
        revision: 3,
        runState: "succeeded",
        runtimeEventSignal: 0,
        refreshSnapshot: stableRefresh,
      }),
    );
    await flush();
    expect(done.result.current.status).toBe("terminal");
    expect(listCodingWorkbenchRuntimeQuestions).not.toHaveBeenCalled();
    done.unmount();
  });

  it("answers once, drops the accepted question, and re-anchors", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(emptyActive);
    vi.mocked(answerCodingWorkbenchRuntimeQuestion).mockResolvedValue(snapshot);
    const refreshSnapshot = vi.fn(() => Promise.resolve());
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput(refreshSnapshot)));
    await flush();

    await act(async () => {
      await view.result.current.answer("que_1", [["Continue"]]);
    });
    expect(answerCodingWorkbenchRuntimeQuestion).toHaveBeenCalledWith(
      "run-1",
      { requestId: "ui-req", expectedRevision: 3, questionId: "que_1", answers: [["Continue"]] },
      expect.any(AbortSignal),
    );
    expect(refreshSnapshot).toHaveBeenCalled();
    view.unmount();
  });

  it("rejects a question through the reject route", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(emptyActive);
    vi.mocked(rejectCodingWorkbenchRuntimeQuestion).mockResolvedValue(snapshot);
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();

    await act(async () => {
      await view.result.current.reject("que_1");
    });
    expect(rejectCodingWorkbenchRuntimeQuestion).toHaveBeenCalledWith(
      "run-1",
      { requestId: "ui-req", expectedRevision: 3, questionId: "que_1" },
      expect.any(AbortSignal),
    );
    view.unmount();
  });

  it("fails closed offline on a list error and surfaces stale on a 409 answer", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockRejectedValueOnce(new TypeError("offline"));
    const offline = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();
    expect(offline.result.current).toMatchObject({ status: "offline", questions: [] });
    offline.unmount();

    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(pending);
    vi.mocked(answerCodingWorkbenchRuntimeQuestion).mockRejectedValue(
      new ApiError("CODING_RUNTIME_QUESTION_REVISION", "Stale.", 409),
    );
    const stale = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();
    await act(async () => {
      await stale.result.current.answer("que_1", [["Continue"]]);
    });
    expect(stale.result.current).toMatchObject({
      status: "stale",
      errorCode: "CODING_RUNTIME_QUESTION_STALE",
    });
    stale.unmount();
  });

  // F-09a: a refused answer/reject used to project `questions: []`, so the very question the
  // operator was answering vanished together with any way to retry it, and the transport's own
  // error code plus correlation id were dropped in favour of a projected code no surface rendered.
  // The mutation failure must name WHICH action failed — an unaccepted answer is not "questions
  // could not be refreshed" — and the pending question must survive it.
  it("keeps the pending question and names a refused answer with its code and correlation id", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(pending);
    const refused = new ApiError("CODING_RUNTIME_QUESTION_REJECTED", "Refused.", 422);
    refused.correlationId = "ui-correlation-11";
    vi.mocked(answerCodingWorkbenchRuntimeQuestion).mockRejectedValue(refused);
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();
    expect(view.result.current.questions).toEqual(pending.questions);

    await act(async () => {
      expect(await view.result.current.answer("que_1", [["Continue"]])).toBe(false);
    });

    expect(view.result.current.questions).toEqual(pending.questions);
    expect(view.result.current.mutationFailure).toEqual({
      action: "answer",
      code: "CODING_RUNTIME_QUESTION_REJECTED",
      correlationId: "ui-correlation-11",
    });
    view.unmount();
  });

  it("attributes a refused reject to the reject action and omits an absent correlation id", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(pending);
    vi.mocked(rejectCodingWorkbenchRuntimeQuestion).mockRejectedValue(
      new ApiError("CODING_RUNTIME_QUESTION_REJECTED", "Refused.", 500),
    );
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();

    await act(async () => {
      expect(await view.result.current.reject("que_1")).toBe(false);
    });

    expect(view.result.current.questions).toEqual(pending.questions);
    expect(view.result.current.mutationFailure).toEqual({
      action: "reject",
      code: "CODING_RUNTIME_QUESTION_REJECTED",
    });
    view.unmount();
  });

  // A revision race is the most common refusal and the one most likely to succeed on a retry, so
  // it is exactly the case where losing the question is worst. `errorCode` keeps its historic stale
  // projection for the listing surface; the mutation failure carries the transport's OWN code.
  it("keeps the question retryable after a stale revision refusal", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(pending);
    vi.mocked(answerCodingWorkbenchRuntimeQuestion).mockRejectedValue(
      new ApiError("CODING_RUNTIME_QUESTION_REVISION", "Stale.", 409),
    );
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();

    await act(async () => {
      await view.result.current.answer("que_1", [["Continue"]]);
    });

    expect(view.result.current).toMatchObject({
      status: "stale",
      errorCode: "CODING_RUNTIME_QUESTION_STALE",
      questions: pending.questions,
      mutationFailure: { action: "answer", code: "CODING_RUNTIME_QUESTION_REVISION" },
    });
    view.unmount();
  });

  it("clears a prior mutation failure once the question is answered", async () => {
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue(pending);
    vi.mocked(answerCodingWorkbenchRuntimeQuestion)
      .mockRejectedValueOnce(new ApiError("CODING_RUNTIME_QUESTION_REJECTED", "Refused.", 500))
      .mockResolvedValueOnce(snapshot);
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput()));
    await flush();
    await act(async () => {
      await view.result.current.answer("que_1", [["Continue"]]);
    });
    expect(view.result.current.mutationFailure).not.toBeNull();

    await act(async () => {
      expect(await view.result.current.answer("que_1", [["Continue"]])).toBe(true);
    });
    expect(view.result.current.mutationFailure).toBeNull();
    view.unmount();
  });

  // #2478: revocation/expiry surfaces as the honest re-pair state — never a silent empty list —
  // and the unpaired projection skips the snapshot re-anchor (the server never touched the run).
  it("surfaces an unpaired session distinctly from an empty question list", async () => {
    const refreshSnapshot = vi.fn(() => Promise.resolve());
    vi.mocked(listCodingWorkbenchRuntimeQuestions).mockResolvedValue({
      session: "unpaired",
      questions: [],
    });
    const view = renderHook(() => useCodingWorkbenchQuestions(activeInput(refreshSnapshot)));
    await flush();

    expect(view.result.current).toMatchObject({
      status: "unpaired",
      questions: [],
      errorCode: null,
    });
    expect(refreshSnapshot).not.toHaveBeenCalled();
    view.unmount();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingSafeActivityToolDetail } from "@oscharko-dev/keiko-contracts";
import {
  CODING_SAFE_ACTIVITY_MAX_RETAINED_TOOL_DETAIL_CHARS,
  validateCodingSafeActivityToolDetail,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

import { getCodingAppSessionToolDetail } from "./coding-app-session-channel-api";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "./client-diagnostics";
import {
  CodingWorkbenchToolDetailReader,
  TOOL_DETAIL_READ_CONCURRENCY,
  TOOL_DETAIL_READ_TIMEOUT_MS,
  toolDetailKey,
  type CodingWorkbenchToolDetails,
} from "./codingWorkbenchToolDetailReader";

vi.mock("./coding-app-session-channel-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./coding-app-session-channel-api")>();
  return { ...actual, getCodingAppSessionToolDetail: vi.fn() };
});

const detailRequest = vi.mocked(getCodingAppSessionToolDetail);
const RUN = "run-1";

function detail(callId: string): CodingSafeActivityToolDetail {
  return {
    schemaVersion: "1",
    runId: RUN,
    callId,
    command: { text: `echo ${callId} private-case`, truncated: false },
  };
}

let latest: CodingWorkbenchToolDetails = new Map();
let reports: string[] = [];
let reader: CodingWorkbenchToolDetailReader;

beforeEach(() => {
  reports = [];
  latest = new Map();
  setClientDiagnosticWriter((text) => reports.push(text));
  reader = new CodingWorkbenchToolDetailReader(RUN, (details) => {
    latest = details;
  });
});

afterEach(() => {
  reader.dispose();
  detailRequest.mockReset();
  resetClientDiagnosticWriter();
});

const settled = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("CodingWorkbenchToolDetailReader (#4586)", () => {
  it("reads a shown call once and holds its texts", async () => {
    detailRequest.mockImplementation(({ callId }) =>
      Promise.resolve({ schemaVersion: "1", detail: detail(callId) }),
    );
    reader.want(RUN, "call-1");
    reader.want(RUN, "call-1");
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({ status: "reading" });
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({
      status: "read",
      version: "",
      detail: detail("call-1"),
    });
    reader.want(RUN, "call-1");
    expect(detailRequest).toHaveBeenCalledTimes(1);
    expect(detailRequest).toHaveBeenCalledWith({ runId: RUN, callId: "call-1" }, expect.anything());
  });

  // Audit of #4586: a call shed while it ran was read and held with only its command; shed again
  // once it settled, its output was never read, and a call once gone stayed gone for good.
  it("reads a call again once its row's state moved, whether it was read or gone", async () => {
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: null });
    reader.want(RUN, "call-1", "running");
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({ status: "gone" });
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: detail("call-1") });
    reader.want(RUN, "call-1", "succeeded");
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({
      status: "read",
      version: "succeeded",
      detail: detail("call-1"),
    });
    reader.want(RUN, "call-1", "succeeded");
    expect(detailRequest).toHaveBeenCalledTimes(2);
  });

  it("lets a shown row reload its details after eviction without starting an automatic read", async () => {
    const fullDiff =
      "--- a/notes.txt\n+++ b/notes.txt\n@@ -0,0 +1,500 @@\n" +
      ("+" + "a".repeat(1_021) + "\n").repeat(500);
    const large = { schemaVersion: "1", runId: RUN, callId: "test", fullDiff } as const;
    expect(validateCodingSafeActivityToolDetail(large).ok).toBe(true);
    detailRequest.mockImplementation(async ({ runId, callId }) => ({
      schemaVersion: "1",
      detail: callId === "first" ? detail(callId) : { ...large, runId, callId },
    }));
    reader.want(RUN, "first", "succeeded");
    const count =
      Math.floor(CODING_SAFE_ACTIVITY_MAX_RETAINED_TOOL_DETAIL_CHARS / fullDiff.length) + 1;
    for (let index = 0; index < count; index += 1) {
      reader.want("earlier-run", `edit-${index}`);
    }
    await vi.waitFor(() =>
      expect(latest.get(toolDetailKey("earlier-run", `edit-${count - 1}`))?.status).toBe("read"),
    );
    expect(latest.get(toolDetailKey(RUN, "first"))).toEqual({ status: "evicted" });
    expect(detailRequest).toHaveBeenCalledTimes(count + 1);
    reader.retry(RUN, "first");
    await vi.waitFor(() =>
      expect(latest.get(toolDetailKey(RUN, "first"))).toMatchObject({
        status: "read",
        version: "succeeded",
      }),
    );
    expect(detailRequest).toHaveBeenCalledTimes(count + 2);
  });

  it("reads a call again when its row moved while the first read was in flight", async () => {
    let answer: (value: Awaited<ReturnType<typeof getCodingAppSessionToolDetail>>) => void = () =>
      undefined;
    detailRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    reader.want(RUN, "call-1", "running");
    reader.want(RUN, "call-1", "succeeded");
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: detail("call-1") });
    answer({ schemaVersion: "1", detail: null });
    await settled();
    await settled();
    expect(detailRequest).toHaveBeenCalledTimes(2);
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({
      status: "read",
      version: "succeeded",
      detail: detail("call-1"),
    });
  });

  // Audit of #4586: a read that broke for a version the row had already left marked the newer row
  // as failed, and a failed row waited for a retry its next version should not need.
  it("reads a call again when a broken read answered for an older version, or its row moved", async () => {
    let fail: (reason: Error) => void = () => undefined;
    detailRequest.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          fail = reject;
        }),
    );
    reader.want(RUN, "call-1", "running");
    reader.want(RUN, "call-1", "succeeded");
    detailRequest.mockRejectedValueOnce(new Error("network private-case"));
    fail(new Error("network private-case"));
    await settled();
    await settled();
    expect(detailRequest).toHaveBeenCalledTimes(2);
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({ status: "failed" });
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: detail("call-1") });
    reader.want(RUN, "call-1", "failed");
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({
      status: "read",
      version: "failed",
      detail: detail("call-1"),
    });
    expect(reports.join("")).not.toContain("call-1");
  });

  it("marks a call the server no longer holds as gone, without a diagnostic", async () => {
    detailRequest.mockResolvedValue({ schemaVersion: "1", detail: null });
    reader.want(RUN, "call-gone");
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-gone"))).toEqual({ status: "gone" });
    expect(reports).toEqual([]);
  });

  it("reports a failed read body-free and reads it again only on retry", async () => {
    detailRequest.mockRejectedValueOnce(new Error("network private-case"));
    reader.want(RUN, "call-1");
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({ status: "failed" });
    expect(reports).toHaveLength(1);
    expect(reports.join("")).not.toContain("call-1");
    reader.want(RUN, "call-1");
    expect(detailRequest).toHaveBeenCalledTimes(1);
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: detail("call-1") });
    reader.retry(RUN, "call-1");
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({
      status: "read",
      version: "",
      detail: detail("call-1"),
    });
    // A retry of a call that did not fail asks nothing.
    reader.retry(RUN, "call-1");
    expect(detailRequest).toHaveBeenCalledTimes(2);
  });

  it("reads at most a few calls at once and the rest as earlier reads end", async () => {
    const pending: (() => void)[] = [];
    detailRequest.mockImplementation(
      ({ callId }) =>
        new Promise((resolve) => {
          pending.push(() => {
            resolve({ schemaVersion: "1", detail: detail(callId) });
          });
        }),
    );
    for (let index = 0; index < TOOL_DETAIL_READ_CONCURRENCY + 3; index += 1) {
      reader.want(RUN, `call-${String(index)}`);
    }
    expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY);
    pending.shift()?.();
    await settled();
    expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY + 1);
  });

  it("publishes nothing after it is disposed", async () => {
    detailRequest.mockResolvedValue({ schemaVersion: "1", detail: detail("call-1") });
    reader.want(RUN, "call-1");
    reader.dispose();
    await settled();
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({ status: "reading" });
    reader.want(RUN, "call-2");
    expect(latest.has(toolDetailKey(RUN, "call-2"))).toBe(false);
  });

  // #4698 review: a continued task shows earlier runs' rows; a call id is unique within one run only.
  it("reads and holds each call under the run that made it", async () => {
    detailRequest.mockImplementation(({ runId, callId }) =>
      Promise.resolve({ schemaVersion: "1", detail: { ...detail(callId), runId } }),
    );
    reader.want(RUN, "call-1");
    reader.want("run-0", "call-1");
    await settled();
    expect(detailRequest.mock.calls.map(([call]) => call)).toEqual([
      { runId: RUN, callId: "call-1" },
      { runId: "run-0", callId: "call-1" },
    ]);
    expect(latest.get(toolDetailKey("run-0", "call-1"))).toEqual({
      status: "read",
      version: "",
      detail: { ...detail("call-1"), runId: "run-0" },
    });
    expect(latest.get(toolDetailKey(RUN, "call-1"))).toEqual({
      status: "read",
      version: "",
      detail: detail("call-1"),
    });
  });

  // #4698 review: four stalled reads held every place, so the row the person opened never read.
  it("ends a stalled read at its deadline as failed and gives its place to the next call", async () => {
    vi.useFakeTimers();
    try {
      const signals: AbortSignal[] = [];
      detailRequest.mockImplementation(
        (_call, signal) =>
          new Promise((_, reject) => {
            if (signal === undefined) return;
            signals.push(signal);
            signal.addEventListener("abort", () => {
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      );
      for (let index = 0; index <= TOOL_DETAIL_READ_CONCURRENCY; index += 1) {
        reader.want(RUN, `call-${String(index)}`);
      }
      expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY);
      await vi.advanceTimersByTimeAsync(TOOL_DETAIL_READ_TIMEOUT_MS - 1);
      expect(signals.some((signal) => signal.aborted)).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signals.slice(0, TOOL_DETAIL_READ_CONCURRENCY).every((s) => s.aborted)).toBe(true);
      expect(latest.get(toolDetailKey(RUN, "call-0"))).toEqual({ status: "failed" });
      expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY + 1);
      expect(reports.length).toBeGreaterThan(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

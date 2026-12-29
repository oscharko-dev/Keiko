import { afterEach, describe, expect, it, vi } from "vitest";
import * as api from "./api";
import {
  BUFFERED_MODEL_STATUS_POLL_MS,
  watchBufferedModelStatus,
} from "./chat-buffered-model-status";
import * as diagnostics from "./client-diagnostics";
import { expectDiagnosticWireAccepted } from "@/test-utils/diagnostic-wire";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("watchBufferedModelStatus", () => {
  it("publishes only a change of the buffered turn's retrying state", async () => {
    vi.useFakeTimers();
    const states = ["waiting", "retrying", "retrying", "waiting"] as const;
    const read = vi
      .spyOn(api, "readDesktopChatModelStatus")
      .mockImplementation(() =>
        Promise.resolve({ state: states[read.mock.calls.length - 1] ?? "waiting" }),
      );
    const published: boolean[] = [];
    const request = new AbortController();
    const stop = watchBufferedModelStatus(request.signal, (retrying) => {
      published.push(retrying);
    });
    for (let poll = 0; poll < states.length; poll += 1)
      await vi.advanceTimersByTimeAsync(BUFFERED_MODEL_STATUS_POLL_MS);
    stop();
    await vi.advanceTimersByTimeAsync(BUFFERED_MODEL_STATUS_POLL_MS * 3);
    expect(read).toHaveBeenCalledTimes(states.length);
    // Codex review #11: the watch reads its own request's status key, the one the request sends.
    expect(read.mock.calls[0]?.[0]).toBe(api.chatModelStatusKey(request.signal));
    expect(api.chatModelStatusKey(new AbortController().signal)).not.toBe(
      api.chatModelStatusKey(request.signal),
    );
    expect(published).toEqual([true, false]);
  });

  it("projects only a literal follow-up bit from the buffered status route", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    fetch.mockResolvedValueOnce(Response.json({ state: "waiting", searchingAgain: "true" }));
    fetch.mockResolvedValueOnce(Response.json({ state: "waiting", searchingAgain: true }));
    expect(await api.readDesktopChatModelStatus("request-one")).toEqual({ state: "waiting" });
    expect(await api.readDesktopChatModelStatus("request-two")).toEqual({
      state: "waiting",
      searchingAgain: true,
    });
  });

  it("reports each follow-up search transition even when the gateway stays healthy", async () => {
    vi.useFakeTimers();
    const read = vi.spyOn(api, "readDesktopChatModelStatus");
    read.mockResolvedValueOnce({ state: "waiting", searchingAgain: true });
    read.mockResolvedValueOnce({ state: "waiting", searchingAgain: true });
    read.mockResolvedValueOnce({ state: "retrying", searchingAgain: true });
    read.mockResolvedValueOnce({ state: "waiting", searchingAgain: true });
    read.mockResolvedValueOnce({ state: "waiting" });
    const publish = vi.fn();
    const stop = watchBufferedModelStatus(new AbortController().signal, publish);
    await vi.advanceTimersByTimeAsync(BUFFERED_MODEL_STATUS_POLL_MS * 5);
    stop();
    expect(publish.mock.calls).toEqual([[false, true], [true], [false, true], [false]]);
  });

  it("drops the search phase when a status read fails during a search", async () => {
    vi.useFakeTimers();
    vi.spyOn(diagnostics, "reportClientDiagnostic").mockImplementation(() => undefined);
    vi.spyOn(api, "readDesktopChatModelStatus")
      .mockResolvedValueOnce({ state: "waiting", searchingAgain: true })
      .mockRejectedValueOnce(new Error("offline"));
    const publish = vi.fn();
    const stop = watchBufferedModelStatus(new AbortController().signal, publish);
    await vi.advanceTimersByTimeAsync(BUFFERED_MODEL_STATUS_POLL_MS * 2);
    stop();
    expect(publish.mock.calls).toEqual([[false, true], [false]]);
  });

  it("ends with the request's own signal", async () => {
    vi.useFakeTimers();
    const read = vi
      .spyOn(api, "readDesktopChatModelStatus")
      .mockResolvedValue({ state: "retrying" });
    const request = new AbortController();
    const publish = vi.fn();
    watchBufferedModelStatus(request.signal, publish);
    request.abort();
    await vi.advanceTimersByTimeAsync(BUFFERED_MODEL_STATUS_POLL_MS * 3);
    expect(read).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it("reports a failed read as a body-free diagnostic and keeps watching", async () => {
    vi.useFakeTimers();
    const report = vi
      .spyOn(diagnostics, "reportClientDiagnostic")
      .mockImplementation(() => undefined);
    const read = vi
      .spyOn(api, "readDesktopChatModelStatus")
      .mockRejectedValueOnce(new api.ApiError("INTERNAL", "HTTP 500", 500))
      .mockResolvedValue({ state: "retrying" });
    const publish = vi.fn();
    const stop = watchBufferedModelStatus(new AbortController().signal, publish);
    await vi.advanceTimersByTimeAsync(BUFFERED_MODEL_STATUS_POLL_MS * 2);
    stop();
    expect(read).toHaveBeenCalledTimes(2);
    expect(report).toHaveBeenCalledWith(
      "Chat model status observation failed.",
      expect.objectContaining({ kind: "other" }),
    );
    expect(publish).toHaveBeenCalledWith(true);
    expect(JSON.stringify(report.mock.calls)).not.toContain("HTTP 500");
    await expectDiagnosticWireAccepted(
      report.mock.calls.map(([message, meta]) => ({ message, meta })),
    );
  });

  it("reports one diagnostic per run of failed reads, not one every poll", async () => {
    vi.useFakeTimers();
    const report = vi
      .spyOn(diagnostics, "reportClientDiagnostic")
      .mockImplementation(() => undefined);
    const failure = new api.ApiError("INTERNAL", "HTTP 500", 500);
    const read = vi
      .spyOn(api, "readDesktopChatModelStatus")
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ state: "waiting" })
      .mockRejectedValue(failure);
    const stop = watchBufferedModelStatus(new AbortController().signal, vi.fn());
    await vi.advanceTimersByTimeAsync(BUFFERED_MODEL_STATUS_POLL_MS * 6);
    stop();
    expect(read).toHaveBeenCalledTimes(6);
    // Three failed reads, a good one, two failed again: two runs, two diagnostics.
    expect(report).toHaveBeenCalledTimes(2);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";

const watch = vi.hoisted(() => ({
  stop: vi.fn(),
  start: vi.fn(),
}));

vi.mock("./chat-buffered-model-status", () => ({
  watchBufferedModelStatus: (
    signal: AbortSignal,
    publish: (retrying: boolean) => void,
  ): (() => void) => {
    watch.start(signal, publish);
    return watch.stop;
  },
}));

import { watchBufferedModelStatusLazily } from "./chat-buffered-model-status-lazy";

// The buffered Chat status watch loads with its request, not with the first-load shell (#4681).
describe("watchBufferedModelStatusLazily", () => {
  afterEach(() => {
    watch.start.mockReset();
    watch.stop.mockReset();
  });

  it("starts the watch once its module has loaded and stops it through the returned stop", async () => {
    const request = new AbortController();
    const publish = vi.fn();
    const stop = watchBufferedModelStatusLazily(request.signal, publish);
    await vi.waitFor(() => {
      expect(watch.start).toHaveBeenCalledTimes(1);
    });
    expect(watch.start).toHaveBeenCalledWith(request.signal, publish);
    stop();
    expect(watch.stop).toHaveBeenCalledTimes(1);
  });

  it("starts no watch when the request stopped before the module arrived", async () => {
    const request = new AbortController();
    const stop = watchBufferedModelStatusLazily(request.signal, vi.fn());
    stop();
    await import("./chat-buffered-model-status");
    await Promise.resolve();
    expect(watch.start).not.toHaveBeenCalled();
  });

  it("starts no watch for a request that was cancelled before the module arrived", async () => {
    const request = new AbortController();
    watchBufferedModelStatusLazily(request.signal, vi.fn());
    request.abort();
    await import("./chat-buffered-model-status");
    await Promise.resolve();
    expect(watch.start).not.toHaveBeenCalled();
  });
});

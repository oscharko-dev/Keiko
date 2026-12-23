import { afterEach, describe, expect, it, vi } from "vitest";
import { CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { openLauncherBrowser } from "./launcher-browser-client";

function serverAnswers(answer: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json(answer))),
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("openLauncherBrowser", () => {
  it("waits for the opener as long as the shared contract says", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    serverAnswers({ state: "opened" });
    await openLauncherBrowser();
    expect(timeout).toHaveBeenCalledWith(CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS);
  });

  it.each(["opened", "busy", "held"] as const)(
    "tells the caller that the server is %s",
    async (state) => {
      serverAnswers({ state });
      await expect(openLauncherBrowser()).resolves.toBe(state);
    },
  );

  it.each([{ state: "failed" }, { state: "unavailable" }, { state: 1 }, {}, null, "opened"])(
    "rejects the answer %j",
    async (answer) => {
      serverAnswers(answer);
      await expect(openLauncherBrowser()).rejects.toThrow("Browser launch unavailable.");
    },
  );
});

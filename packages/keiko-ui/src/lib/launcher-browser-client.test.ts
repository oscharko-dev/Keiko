import { afterEach, expect, it, vi } from "vitest";
import { CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { openLauncherBrowser } from "./launcher-browser-client";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("waits for the opener as long as the shared contract says", async () => {
  const timeout = vi.spyOn(AbortSignal, "timeout");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => Promise.resolve(Response.json({ state: "opened" }))),
  );
  await openLauncherBrowser();
  expect(timeout).toHaveBeenCalledWith(CODING_APP_SESSION_BROWSER_OPEN_WAIT_MS);
});

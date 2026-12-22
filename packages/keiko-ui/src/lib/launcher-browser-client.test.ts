import { afterEach, describe, expect, it, vi } from "vitest";
import { openLauncherBrowser } from "./launcher-browser-client";
import { bffFetchJson } from "./http";

vi.mock("./http", () => ({ bffFetchJson: vi.fn() }));

afterEach(() => vi.clearAllMocks());

describe("openLauncherBrowser", () => {
  it.each(["opened", "busy"] as const)("tells the caller that the server is %s", async (state) => {
    vi.mocked(bffFetchJson).mockResolvedValueOnce({ state });
    await expect(openLauncherBrowser()).resolves.toBe(state);
  });

  it.each([{ state: "failed" }, { state: "unavailable" }, { state: 1 }, {}, null, "opened"])(
    "rejects the answer %j",
    async (answer) => {
      vi.mocked(bffFetchJson).mockResolvedValueOnce(answer);
      await expect(openLauncherBrowser()).rejects.toThrow("Browser launch unavailable.");
    },
  );
});

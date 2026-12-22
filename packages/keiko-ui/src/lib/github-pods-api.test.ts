import { afterEach, describe, expect, it, vi } from "vitest";

import { listGitHubPods } from "./github-pods-api";

afterEach(() => {
  vi.unstubAllGlobals();
});

function answer(body: unknown): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    ),
  );
}

describe("listGitHubPods", () => {
  it("returns the listed Pods", async () => {
    const pod = { id: "gh-1", displayName: "Acme GitHub", connectionCurrent: true };
    answer({ pods: [pod] });
    await expect(listGitHubPods()).resolves.toEqual([pod]);
  });

  it.each([{}, { pods: null }, { pods: "none" }])(
    "fails a read whose answer carries no list (%j) instead of reading it as empty",
    async (body) => {
      answer(body);
      await expect(listGitHubPods()).rejects.toThrow("The GitHub Pods answer carries no list.");
    },
  );
});

import { afterEach, describe, expect, it, vi } from "vitest";

import * as http from "./http";
import { correlationIdOf } from "./client-error-summary";
import {
  endGitHubTokenRotation,
  listGitHubConnections,
  removeGitHubConnection,
  resumeGitHubTokenRotation,
  rotateGitHubToken,
  saveGitHubConnection,
  verifyGitHubConnection,
} from "./github-connectors-api";
import {
  GITHUB_CONNECTORS_CHANGED_EVENT,
  addGitHubPodRepository,
  createGitHubPod,
  listGitHubPods,
  removeGitHubPod,
  updateGitHubPod,
} from "./github-pods-api";

afterEach(() => {
  vi.restoreAllMocks();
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

  it("reads without repairing the session where the caller asks for that", async () => {
    answer({ pods: [] });
    const request = vi.spyOn(http, "bffFetchJson");
    await listGitHubPods(undefined, { repairSession: false });
    expect(request.mock.calls[0]?.[2]).toMatchObject({ repairSession: false });
    await listGitHubPods();
    expect(request.mock.calls[1]?.[2]).not.toHaveProperty("repairSession");
  });

  it.each([{}, { pods: null }, { pods: "none" }])(
    "fails a read whose answer carries no list (%j) instead of reading it as empty",
    async (body) => {
      answer(body);
      await expect(listGitHubPods()).rejects.toThrow("The answer carries no valid pods.");
    },
  );

  it.each([null, {}, { connections: null }])(
    "fails a read of the connections without their list (%j) under the answer's correlation id",
    async (body) => {
      answer(body);
      const failure: unknown = await listGitHubConnections().catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "CONTRACT_VALIDATION_FAILED" });
      expect(correlationIdOf(failure)).toBeDefined();
    },
  );
});

// FU-1216-03.1: a window that shows the Pods reads them again after every settled change, whichever
// form or card made it and however it ended.
describe("changing a GitHub Pod or connection", () => {
  const pod = { id: "gh-1", revision: 3 };
  const connection = { id: "connection-1", generation: 2 };
  const CHANGES: readonly (readonly [string, () => Promise<unknown>])[] = [
    [
      "creates a Pod",
      (): Promise<unknown> => createGitHubPod({} as Parameters<typeof createGitHubPod>[0]),
    ],
    [
      "updates a Pod",
      (): Promise<unknown> => updateGitHubPod("gh-1", {} as Parameters<typeof updateGitHubPod>[1]),
    ],
    ["removes a Pod", (): Promise<unknown> => removeGitHubPod(pod)],
    ["adds a repository", (): Promise<unknown> => addGitHubPodRepository(pod, "synthetic/one")],
    [
      "saves a connection",
      (): Promise<unknown> => saveGitHubConnection("https://github.example.test", "synthetic"),
    ],
    ["checks a connection", (): Promise<unknown> => verifyGitHubConnection(connection)],
    [
      "replaces a token",
      (): Promise<unknown> => rotateGitHubToken(connection, "synthetic", "attempt-1"),
    ],
    [
      "resumes a replacement",
      (): Promise<unknown> => resumeGitHubTokenRotation(connection, "operation-1"),
    ],
    [
      "ends a replacement",
      (): Promise<unknown> => endGitHubTokenRotation(connection, "operation-1"),
    ],
    ["removes a connection", (): Promise<unknown> => removeGitHubConnection(connection)],
  ];

  it.each(CHANGES)(
    "%s: tells the open windows once, also after a lost reply",
    async (_, change) => {
      const changed = vi.fn();
      window.addEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, changed);
      try {
        answer({ status: "saved" });
        const request = vi.spyOn(http, "bffFetchJson");
        await change();
        // A change is never sent a second time after a session repair.
        expect(request.mock.calls[0]?.[2]).toEqual({ repairSession: false });
        expect(changed).toHaveBeenCalledTimes(1);
        const lost = vi.fn(() => Promise.reject(new TypeError("Connection lost")));
        vi.stubGlobal("fetch", lost);
        await expect(change()).rejects.toThrow();
        expect(lost).toHaveBeenCalledOnce();
        expect(changed).toHaveBeenCalledTimes(2);
      } finally {
        window.removeEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, changed);
      }
    },
  );
});

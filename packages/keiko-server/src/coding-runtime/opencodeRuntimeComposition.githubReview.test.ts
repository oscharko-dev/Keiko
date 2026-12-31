import { CODING_JIRA_SERVER_NAME } from "./codingJiraPodBinding.js";
// #4659: the Coding runtime hands the approval card what GitHub told it about a review thread and
// hands the person the head-moved counts of a refused review, instead of opaque ids and a bare reason.
import { gitHubReviewRefusalMessage } from "@oscharko-dev/keiko-connectors/github-provider";
import { describe, expect, it, vi } from "vitest";

import { CODING_GITHUB_SERVER_NAME } from "./codingGitHubNativeCall.js";
import {
  githubWriteAsk,
  humanDecidedOutcome,
  JIRA_CREATE_ANYWAY_REFUSAL,
} from "./opencodeRuntimeComposition.js";

type Ask = Parameters<typeof githubWriteAsk>[0];
type Run = Parameters<typeof githubWriteAsk>[1];
type Request = Parameters<typeof githubWriteAsk>[2];
type Deps = Parameters<typeof githubWriteAsk>[3];

const ask = {
  effect: "ask",
  classification: { scope: "mcp" },
  event: {
    type: "permission-request",
    requestId: "per_1",
    nativeAction: { permission: "github_write", resources: ["*"] },
  },
} as unknown as Ask;

function runFor(toolName: string): Run {
  return {
    mcp: {
      actions: new Map([
        [
          "github_write",
          {
            risk: "write",
            remote: true,
            mutation: { serverName: CODING_GITHUB_SERVER_NAME, toolName },
          },
        ],
      ]),
    },
  } as unknown as Run;
}

const request = {
  permission: "github_write",
  mcpInput: { repository: "o/r", number: 7, threadId: "T_1" },
} as unknown as Request;

describe("a GitHub review write asked of the person", () => {
  it("carries the thread GitHub described on the approval card of a resolution", async () => {
    const proof = { digest: "digest-fixture", turnRef: "turn-fixture" };
    const describeThread = vi.fn(() =>
      Promise.resolve({ path: "src/a.ts", line: 12, author: "reviewer" }),
    );
    const owner = {
      previewThread: (): unknown => ({
        proof,
        resources: ["o/r#7"],
        thread: { repository: "o/r", number: 7, threadId: "T_1" },
      }),
      describeThread,
    };
    const result = await githubWriteAsk(
      ask,
      runFor("github.resolve-thread"),
      request,
      {
        githubWriteReview: owner,
      } as unknown as Deps,
      undefined,
    );
    expect(describeThread).toHaveBeenCalledTimes(1);
    if (!("decision" in result)) throw new TypeError("expected an ask");
    expect(result.decision.event.nativeAction).toMatchObject({
      githubThread: {
        repository: "o/r",
        number: 7,
        threadId: "T_1",
        path: "src/a.ts",
        line: 12,
        author: "reviewer",
      },
    });
  });

  it("refuses a resolution whose thread GitHub could not describe", async () => {
    const owner = {
      previewThread: (): unknown => ({
        proof: { digest: "digest-fixture", turnRef: "turn-fixture" },
        resources: [],
        thread: { repository: "o/r", number: 7, threadId: "T_1" },
      }),
      describeThread: (): Promise<undefined> => Promise.resolve(undefined),
    };
    await expect(
      githubWriteAsk(
        ask,
        runFor("github.resolve-thread"),
        request,
        {
          githubWriteReview: owner,
        } as unknown as Deps,
        undefined,
      ),
    ).resolves.toEqual({ reason: "confirmation-required" });
  });

  it.each(["primary-rate-limit", "unreachable", "invalid-arguments"] as const)(
    "tells the model why the thread read failed (%s) instead of asking for a confirmation",
    async (reason) => {
      const owner = {
        previewThread: (): unknown => ({
          proof: { digest: "digest-fixture", turnRef: "turn-fixture" },
          resources: [],
          thread: { repository: "o/r", number: 7, threadId: "T_1" },
        }),
        describeThread: (): Promise<{ readonly reason: typeof reason }> =>
          Promise.resolve({ reason }),
      };
      await expect(
        githubWriteAsk(
          ask,
          runFor("github.resolve-thread"),
          request,
          { githubWriteReview: owner } as unknown as Deps,
          undefined,
        ),
      ).resolves.toEqual({ reason });
    },
  );

  it("tells the person how far the head moved when the review is refused", async () => {
    const headDelta = { commits: 2, files: 1, filesAtLeast: false, rewritten: false } as const;
    const owner = {
      preview: (): Promise<unknown> =>
        Promise.resolve({ reason: "pull-request-changed", headDelta }),
    };
    const settled = await humanDecidedOutcome(
      runFor("github.submit-review"),
      ask,
      request,
      undefined,
      { githubWriteReview: owner } as unknown as Deps,
      {} as unknown as Parameters<typeof humanDecidedOutcome>[5],
    );
    expect(settled).toEqual({
      outcome: "authority-refused",
      refusal: gitHubReviewRefusalMessage("pull-request-changed", headDelta),
    });
    expect(gitHubReviewRefusalMessage("pull-request-changed", headDelta)).not.toBe(
      gitHubReviewRefusalMessage("pull-request-changed"),
    );
  });
});

describe("a Jira create beside an equally titled issue", () => {
  const run = {
    mcp: {
      actions: new Map([
        [
          "jira_create",
          {
            risk: "write",
            remote: true,
            mutation: { serverName: CODING_JIRA_SERVER_NAME, toolName: "jira.create" },
          },
        ],
      ]),
    },
  } as unknown as Run;
  const unasked = { effect: "allow" } as unknown as Parameters<typeof humanDecidedOutcome>[1];
  const settle = (mcpInput: Record<string, unknown>): ReturnType<typeof humanDecidedOutcome> =>
    humanDecidedOutcome(
      run,
      unasked,
      { permission: "jira_create", mcpInput } as unknown as Request,
      undefined,
      {} as unknown as Deps,
      { recheck: () => unasked } as unknown as Parameters<typeof humanDecidedOutcome>[5],
    );

  it("is refused where the run writes without asking, and only then", async () => {
    await expect(settle({ distinctFrom: ["SYN-4"] })).resolves.toEqual({
      outcome: "template-refused",
      refusal: JIRA_CREATE_ANYWAY_REFUSAL,
    });
    await expect(settle({})).resolves.toEqual({ outcome: "allowed" });
  });
});

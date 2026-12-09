import { describe, expect, it, vi } from "vitest";
import {
  createGitHubRepositoryScope,
  type GitHubEverydayWriteInput,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GitHubMutationConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  executeConfirmedGitHubWrite,
  type ConfirmedGitHubWriteSession,
} from "./confirmedGitHubWrite.js";

const repository = { id: 17, owner: "fixture", name: "repository" };
const binding = {
  accountId: 7,
  endpoints: {
    deployment: "github-com",
    webUrl: "https://github.com",
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
  },
  scope: createGitHubRepositoryScope([repository], 17, 1),
} as const;
const HEAD = "a".repeat(40);

function reply(body: unknown): Promise<unknown> {
  return Promise.resolve({ kind: "response", status: 200, headers: new Headers(), body });
}

interface Seen {
  readonly cards: GitHubMutationConfirmation[];
  readonly keys: string[];
}

function session(run: Readonly<Record<string, unknown>>, seen: Seen): ConfirmedGitHubWriteSession {
  return {
    failureLog: { record: vi.fn() },
    journal: {
      check: (key: string) => {
        seen.keys.push(key);
        return undefined;
      },
    },
    store: { find: () => undefined },
    read: (request: { readonly path: string }) =>
      request.path.endsWith("/pulls/7")
        ? reply({ number: 7, head: { sha: HEAD } })
        : reply({
            id: 900,
            name: "CI",
            event: "pull_request",
            head_sha: HEAD,
            status: "completed",
            conclusion: "failure",
            run_attempt: 1,
            repository: { id: 17 },
            ...run,
          }),
    write: vi.fn(),
    confirm: (card: GitHubMutationConfirmation) => {
      seen.cards.push(card);
      return Promise.resolve({ reason: "declined" });
    },
  } as unknown as ConfirmedGitHubWriteSession;
}

const input = {
  operation: "github.rerun-failed-jobs",
  arguments: { number: 7, runId: 900 },
  argumentsDigest: "digest",
  repository,
  binding,
} as unknown as GitHubEverydayWriteInput;

describe("the card and journal of a re-run", () => {
  it("shows the workflow, event, attempt and head, and keys the journal by the attempt", async () => {
    const seen: Seen = { cards: [], keys: [] };
    await executeConfirmedGitHubWrite(input, session({}, seen));
    await executeConfirmedGitHubWrite(input, session({ run_attempt: 2 }, seen));
    expect(seen.cards.map(({ rerun }) => rerun)).toEqual([
      { workflow: "CI", event: "pull_request", attempt: 1, head: HEAD },
      { workflow: "CI", event: "pull_request", attempt: 2, head: HEAD },
    ]);
    expect(seen.keys).toHaveLength(2);
    expect(seen.keys[0]).not.toBe(seen.keys[1]);
  });

  it("keeps the key of one attempt stable, so a repeated request of it is still caught", async () => {
    const seen: Seen = { cards: [], keys: [] };
    await executeConfirmedGitHubWrite(input, session({}, seen));
    await executeConfirmedGitHubWrite(input, session({}, seen));
    expect(seen.keys[0]).toBe(seen.keys[1]);
  });

  it("refuses a run that is still running with its own reason and shows no card", async () => {
    const seen: Seen = { cards: [], keys: [] };
    const result = await executeConfirmedGitHubWrite(
      input,
      session({ status: "in_progress", conclusion: null }, seen),
    );
    expect(result).toMatchObject({
      isError: true,
      data: {
        outcome: "refused",
        reason: "run-in-progress",
        message:
          "The workflow run has not finished. Nothing was changed on GitHub. Tell the person to wait until it ends.",
      },
    });
    expect(seen.cards).toHaveLength(0);
  });

  it.each([
    ["a green run", { conclusion: "success" }, "invalid-arguments"],
    // A run of an older commit is not the pull request's current run (#4659 review).
    [
      "a run of another head than the pull request",
      { head_sha: "b".repeat(40) },
      "run-not-current",
    ],
  ])("refuses %s while the card is prepared, so nobody approves it", async (_name, run, reason) => {
    const seen: Seen = { cards: [], keys: [] };
    const result = await executeConfirmedGitHubWrite(input, session(run, seen));
    expect(result).toMatchObject({ isError: true, data: { outcome: "refused", reason } });
    expect(seen.cards).toHaveLength(0);
  });
});

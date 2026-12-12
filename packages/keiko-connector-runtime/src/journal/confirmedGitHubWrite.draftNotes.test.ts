import { describe, expect, it, vi } from "vitest";
import {
  createGitHubReadProvider,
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
const context = {
  correlationId: "draft-notes-correlation",
  invocationId: "draft-notes-invocation",
  signal: new AbortController().signal,
  beforeEffect: (): boolean => true,
};
const NOTES = "## What's Changed\n* A fix by Keiko (#12)";

/** The card a draft would show for these arguments; the person declines, so nothing is sent. */
async function draftCard(body: string): Promise<GitHubMutationConfirmation> {
  let shown: GitHubMutationConfirmation | undefined;
  const session = {
    failureLog: { record: vi.fn() },
    journal: { check: () => undefined },
    store: { find: () => undefined },
    read: vi.fn(),
    write: vi.fn(),
    confirm: (preview: GitHubMutationConfirmation) => {
      shown = preview;
      return Promise.resolve({ reason: "declined" });
    },
  } as unknown as ConfirmedGitHubWriteSession;
  const input = {
    operation: "github.create-release",
    arguments: { tag: "v3.0.0", title: "v3.0.0", body },
    argumentsDigest: "digest",
    repository,
    binding,
  } as unknown as GitHubEverydayWriteInput;
  await executeConfirmedGitHubWrite(input, session);
  if (shown === undefined) throw new Error("The card was not shown");
  return shown;
}

describe("a draft release card and generated notes", () => {
  it("says the notes are generated only for notes Keiko showed, unchanged", async () => {
    const request = vi.fn(() =>
      Promise.resolve({
        kind: "response" as const,
        status: 200,
        headers: new Headers(),
        body: { name: "v3.0.0", body: NOTES },
        more: false,
      }),
    );
    const provider = createGitHubReadProvider({
      binding: () => binding,
      request,
      activity: { recordRead: vi.fn() },
      maxTextBytes: () => 4096,
    });
    const notes = provider.tools().find(({ name }) => name === "github.release-notes");
    if (notes === undefined) throw new Error("Missing notes read");
    expect((await draftCard(NOTES)).notesGenerated).toBeUndefined();
    await notes.execute({ tag: "v3.0.0" }, context);
    expect((await draftCard(NOTES)).notesGenerated).toBe(true);
    expect((await draftCard(`${NOTES}\n* Added by hand`)).notesGenerated).toBeUndefined();
    expect((await draftCard("")).notesGenerated).toBeUndefined();
  });
});

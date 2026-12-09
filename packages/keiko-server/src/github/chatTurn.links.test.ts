import { describe, expect, it } from "vitest";
import { githubConnectionEndpoints } from "@oscharko-dev/keiko-connectors";
import {
  explicitPull,
  foreignLinkBesideOwnGuidance,
  foreignLinkOfTurn,
  foreignPullLink,
  foreignPullLinkBesideOwn,
} from "./chatTurn.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";

const endpoints = githubConnectionEndpoints("https://github.com");
if (endpoints === undefined) throw new TypeError("Invalid fixture URL");

interface Repository {
  readonly id: number;
  readonly owner: string;
  readonly name: string;
}

const UPSTREAM: Repository = { id: 1, owner: "upstream-organization", name: "primary" };
const FORK: Repository = { id: 2, owner: "fork-owner", name: "primary" };
const SECONDARY: Repository = { id: 3, owner: "upstream-organization", name: "secondary" };

// Only the parts of a resolved Pod the link reader looks at.
function podOf(repositories: readonly Repository[]): ResolvedGitHubPod {
  return { pod: { repositories }, binding: { endpoints } } as unknown as ResolvedGitHubPod;
}

const LINK = "https://github.com/upstream-organization/secondary/pull/7";
const read = (
  message: string,
  repositories: readonly Repository[] = [UPSTREAM, FORK, SECONDARY],
): ReturnType<typeof explicitPull> => explicitPull(`${LINK} ${message}`, podOf(repositories));

describe("what a message with one pull request link says about other targets", () => {
  it("binds a further number to the repository written beside it", () => {
    expect(read("and PR #9 in fork-owner/primary.")).toMatchObject({
      repository: "upstream-organization/secondary",
      number: 7,
      numbers: [9],
      paired: { "9": ["fork-owner/primary"] },
    });
  });

  it("reads a number written directly after a repository", () => {
    expect(read("and fork-owner/primary#9")).toMatchObject({
      numbers: [9],
      paired: { "9": ["fork-owner/primary"] },
    });
  });

  it("gives a number beside a name two repositories share no repository", () => {
    const reference = read("and PR #9 in primary");
    // Recorded as paired, with no target: it must not fall back to the Pod's default.
    expect(reference?.paired).toEqual({ "9": [] });
    // The shared name names no repository for a read without a number either.
    expect(reference?.repositories).toEqual([]);
  });

  it("does not let the order of the Pod's repositories decide a shared name", () => {
    const forward = read("and PR #9 in primary", [UPSTREAM, FORK, SECONDARY]);
    const backward = read("and PR #9 in primary", [SECONDARY, FORK, UPSTREAM]);
    expect(backward?.paired).toEqual(forward?.paired);
    expect(backward?.repositories).toEqual(forward?.repositories);
  });

  it("lets an owner-qualified name settle what the bare name leaves open", () => {
    expect(
      read("and PR #9 in primary, I mean PR #9 in upstream-organization/primary"),
    ).toMatchObject({ paired: { "9": ["upstream-organization/primary"] } });
  });

  it("binds a bare name only one repository carries", () => {
    expect(read("and PR #9 in primary", [UPSTREAM, SECONDARY])).toMatchObject({
      paired: { "9": ["upstream-organization/primary"] },
      repositories: ["upstream-organization/primary"],
    });
  });

  it("keeps the linked number in the linked repository when a shared name stands beside it", () => {
    expect(read("see PR 7 in primary")).toMatchObject({ others: [], numbers: [] });
  });

  it.each([
    ["a longer name", "and PR #9 in secondary-archive", {}],
    ["a file name", "and PR #9 in secondary.js", {}],
    // A written "owner/name" is its own target; it is never the Pod's "secondary".
    ["another slug", "and PR #9 in secondary/docs", { "9": ["secondary/docs"] }],
  ])(
    "does not pair a number with a repository that is only the start of %s",
    (_label, message, paired) => {
      expect(read(message, [UPSTREAM, SECONDARY])?.paired).toEqual(paired);
    },
  );

  it("pairs a number with a repository at the end of a sentence", () => {
    expect(read("and PR #9 in primary.", [UPSTREAM, SECONDARY])).toMatchObject({
      paired: { "9": ["upstream-organization/primary"] },
    });
  });

  it("names no number for a word that only ends in a pull request word", () => {
    const reference = read("the expr 9 in primary is odd", [UPSTREAM, SECONDARY]);
    expect(reference?.numbers).toEqual([]);
    expect(reference?.paired).toEqual({});
  });

  it("does not pair a number with the repository that follows another repository's number", () => {
    // "#9" belongs to the fork; "in primary" continues the sentence, not the number.
    expect(
      read("and fork-owner/primary#9 in secondary", [UPSTREAM, FORK, SECONDARY]),
    ).toMatchObject({ paired: { "9": ["fork-owner/primary"] } });
  });

  it("keeps every pull request a message links", () => {
    const second = "https://github.com/fork-owner/primary/pull/8";
    const reference = read(`and ${second}, also PR #7, PR #8 and PR #9`);
    expect(reference?.links).toEqual([
      { repository: "upstream-organization/secondary", number: 7 },
      { repository: "fork-owner/primary", number: 8 },
    ]);
    // A linked number is no further number; only the ninth is.
    expect(reference?.numbers).toEqual([9]);
    expect(reference?.others).toEqual([]);
  });

  it("keeps a repository written beside a linked number as one more target of it", () => {
    const second = "https://github.com/fork-owner/primary/pull/8";
    const reference = read(`and ${second}, and also upstream-organization/primary#7`);
    expect(reference?.links).toHaveLength(2);
    expect(reference?.paired).toEqual({ "7": ["upstream-organization/primary"] });
    // The linked number stays a linked one; it is not counted among the further numbers.
    expect(reference?.numbers).toEqual([]);
  });

  it("records one link written twice as one target without a list", () => {
    const reference = read(`and again ${LINK}`);
    expect(reference).toMatchObject({ repository: "upstream-organization/secondary", number: 7 });
    expect(reference?.links).toBeUndefined();
  });

  it("holds a bounded number of linked pull requests", () => {
    const many = Array.from(
      { length: 40 },
      (_, index) => `https://github.com/upstream-organization/primary/pull/${String(100 + index)}`,
    ).join(" ");
    expect(read(many)?.links).toHaveLength(16);
  });

  it("looks up the repositories of a bounded number of further pull numbers", () => {
    const many = Array.from({ length: 40 }, (_, index) => `PR #${String(100 + index)}`).join(", ");
    expect(read(`and ${many}`)?.numbers).toHaveLength(16);
  });
});

describe("a pull request link that belongs to another GitHub than the Pod's", () => {
  const pod = podOf([UPSTREAM]);

  it.each([
    [
      "a GitHub Enterprise Cloud tenant",
      "https://octo.ghe.com/upstream-organization/primary/pull/7",
    ],
    [
      "a self-hosted server",
      "https://forge.example.test:8443/upstream-organization/primary/pull/7",
    ],
    ["a files tab", "https://octo.ghe.com/upstream-organization/primary/pull/7/files"],
  ])("is recognised for %s and names only the Pod's host", (_label, link) => {
    expect(foreignPullLink(`Please review ${link} today`, pod)).toEqual({
      podHost: "github.com",
      linkHost: new URL(link).host,
    });
    // It is never resolved as a pull request of the Pod's own repositories.
    expect(explicitPull(`Please review ${link} today`, pod)).toBeUndefined();
  });

  it("finds a foreign link behind trailing punctuation", () => {
    const foreign = "https://octo.ghe.com/upstream-organization/primary/pull/7).";
    expect(foreignPullLink(`Compare ${foreign}`, pod)).toEqual({
      podHost: "github.com",
      linkHost: "octo.ghe.com",
    });
  });

  it("does not block a turn that also links a pull request of the Pod's own GitHub", () => {
    const own = "https://github.com/upstream-organization/primary/pull/7";
    const foreign = "https://octo.ghe.com/upstream-organization/primary/pull/7";
    expect(foreignPullLink(`${own} and ${foreign}`, pod)).toBeUndefined();
    expect(foreignPullLink(`${foreign} and ${own}`, pod)).toBeUndefined();
  });

  it("still names the foreign link beside the Pod's own one so it is explained as not covered", () => {
    const own = "https://github.com/upstream-organization/primary/pull/7";
    const foreign = "https://octo.ghe.com/upstream-organization/primary/pull/7";
    const expected = { podHost: "github.com", linkHost: "octo.ghe.com" };
    expect(foreignPullLinkBesideOwn(`${own} and ${foreign}`, pod)).toEqual(expected);
    expect(foreignPullLinkBesideOwn(`${foreign} and ${own}`, pod)).toEqual(expected);
    expect(foreignPullLinkBesideOwn(`Only ${foreign}`, pod)).toBeUndefined();
    expect(foreignPullLinkBesideOwn(`Only ${own}`, pod)).toBeUndefined();
  });

  it("tells the model the foreign link is not covered, only when the Pod's own link is beside it", () => {
    const own = "https://github.com/upstream-organization/primary/pull/7";
    const foreign = "https://octo.ghe.com/upstream-organization/primary/pull/7";
    const context = { pod } as unknown as Parameters<typeof foreignLinkBesideOwnGuidance>[0];
    const said = (content: string): string | undefined =>
      foreignLinkBesideOwnGuidance(context, { content } as Parameters<
        typeof foreignLinkBesideOwnGuidance
      >[1]);
    expect(said(`${own} and ${foreign}`)).toMatch(/octo\.ghe\.com.*not covered/u);
    expect(said(`Only ${foreign}`)).toBeUndefined();
    expect(said(`Only ${own}`)).toBeUndefined();
  });

  it.each(["https://www.github.com", "https://redirect.github.com"])(
    "counts %s as the Pod's own GitHub, not as another one",
    (origin) => {
      const own = `${origin}/upstream-organization/primary/pull/7`;
      expect(foreignPullLink(`Review ${own}`, pod)).toBeUndefined();
      expect(explicitPull(`Review ${own}`, pod)).toBeDefined();
    },
  );

  it.each([
    "Review https://github.com/upstream-organization/primary/pull/7 now",
    "Read https://octo.ghe.com/upstream-organization/primary/issues/7",
    "Read https://example.test/docs/page and PR #7",
    "No link, only PR #7",
    "",
  ])("is absent from %j", (message) => {
    expect(foreignPullLink(message, pod)).toBeUndefined();
  });

  it("finds a foreign link after many other links", () => {
    const filler = Array.from(
      { length: 40 },
      (_, index) => `https://example.test/page/${String(index)}`,
    ).join(" ");
    expect(
      foreignPullLink(`${filler} https://octo.ghe.com/upstream-organization/primary/pull/7`, pod),
    ).toEqual({ podHost: "github.com", linkHost: "octo.ghe.com" });
  });
});

describe("a link inside the text of a comment command", () => {
  const hosted = githubConnectionEndpoints("https://ghe.example.test");
  if (hosted === undefined) throw new TypeError("Invalid fixture URL");
  const pod = {
    pod: { repositories: [UPSTREAM] },
    binding: { endpoints: hosted },
  } as unknown as ResolvedGitHubPod;
  const COMMENT = "Comment on PR #7: fixed upstream in https://github.com/org/lib/pull/42";

  it("does not refuse the turn: only the write target decides", () => {
    // The Pod's own #7 is the target; the link to another GitHub is part of the comment text.
    expect(foreignPullLink(COMMENT, pod)).toEqual({
      podHost: "ghe.example.test",
      linkHost: "github.com",
    });
    expect(foreignLinkOfTurn(COMMENT, pod)).toBeUndefined();
  });

  it("still names a foreign link in the target of the command and in an ordinary request", () => {
    const foreign = "https://github.com/org/lib/pull/42";
    expect(foreignLinkOfTurn(`Please review ${foreign}`, pod)).toEqual({
      podHost: "ghe.example.test",
      linkHost: "github.com",
    });
    expect(foreignLinkOfTurn(`Comment on PR #7: fine. Also see ${foreign}`, pod)).toBeUndefined();
  });

  const FOREIGN = "https://github.com/org/lib/pull/42";
  const said = (content: string): string | undefined =>
    foreignLinkBesideOwnGuidance(
      { pod } as unknown as Parameters<typeof foreignLinkBesideOwnGuidance>[0],
      {
        content,
      } as Parameters<typeof foreignLinkBesideOwnGuidance>[1],
    );

  it.each([
    `Comment on PR #7: done.\n\nThen summarize ${FOREIGN} for me`,
    `Kommentiere PR #7: erledigt.\n\nFasse dann ${FOREIGN} zusammen`,
    `Kommentiere PR #7 in team/lib: erledigt. Siehe ${FOREIGN}`,
  ])("does not refuse the turn but names the uncovered link in %j", (content) => {
    expect(foreignLinkOfTurn(content, pod)).toBeUndefined();
    expect(said(content)).toMatch(/github\.com.*not covered/u);
  });

  it("still refuses a foreign link in the German command's target", () => {
    expect(foreignLinkOfTurn(`Kommentiere ${FOREIGN}: erledigt`, pod)).toBeDefined();
  });
});

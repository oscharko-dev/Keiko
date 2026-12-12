import { describe, expect, it, vi } from "vitest";
import { readGitHubThreadTarget } from "./everydayThread.js";
import type { GitHubReviewRead } from "./reviewPull.js";

const repository = { id: 17, owner: "fixture", name: "sample" };
const IDENTITY = { id: 17, node_id: "R_17", full_name: "fixture/sample" };

function response(body: unknown): Awaited<ReturnType<GitHubReviewRead>> {
  return { kind: "response", status: 200, body, headers: new Headers() } as never;
}

function threadBody(row: Record<string, unknown>): unknown {
  return {
    data: {
      node: {
        databaseId: 17,
        pullRequest: {
          reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [row] },
        },
      },
    },
  };
}

function readOf(
  row: Record<string, unknown>,
  exposesCredential?: (text: string) => boolean,
): GitHubReviewRead {
  const page = response(threadBody(row));
  return vi
    .fn<GitHubReviewRead>()
    .mockResolvedValueOnce(response(IDENTITY))
    .mockResolvedValueOnce(
      exposesCredential === undefined ? page : ({ ...page, exposesCredential } as never),
    );
}

function opened(comment: Record<string, unknown>, path = "src/a.ts"): Record<string, unknown> {
  return {
    id: "PRRT_x",
    isResolved: false,
    path,
    line: 7,
    comments: { totalCount: 1, nodes: [comment] },
  };
}

describe("readGitHubThreadTarget (#4659)", () => {
  it("names the file, line and the start of the opening comment", async () => {
    const body = "one\ntwo\nthree\nfour\nfive";
    const target = await readGitHubThreadTarget(
      readOf({
        id: "PRRT_x",
        isResolved: false,
        path: "src/a.ts",
        line: 12,
        comments: { totalCount: 1, nodes: [{ body, author: { login: "fixture-reviewer" } }] },
      }),
      repository,
      3,
      "PRRT_x",
    );
    expect(target).toEqual({
      path: "src/a.ts",
      line: 12,
      author: "fixture-reviewer",
      excerpt: "one\ntwo\nthree\nfour",
      excerptTruncated: true,
    });
  });

  it("keeps a missing line as null and is undefined for an unknown thread", async () => {
    const row = {
      id: "PRRT_x",
      isResolved: false,
      path: "src/a.ts",
      line: null,
      comments: { totalCount: 1, nodes: [{ body: "Short" }] },
    };
    expect(await readGitHubThreadTarget(readOf(row), repository, 3, "PRRT_x")).toEqual({
      path: "src/a.ts",
      line: null,
      excerpt: "Short",
    });
    expect(await readGitHubThreadTarget(readOf(row), repository, 3, "PRRT_other")).toBeUndefined();
  });
  it("leaves out the author of a deleted account", async () => {
    const target = await readGitHubThreadTarget(
      readOf(opened({ body: "Gone", author: null })),
      repository,
      3,
      "PRRT_x",
    );
    expect(target).toEqual({ path: "src/a.ts", line: 7, excerpt: "Gone" });
  });

  it("drops bidi and zero-width characters from the excerpt and refuses a forged label", async () => {
    const spoofed = "Fix\u202Eexe.ts\u200B";
    expect(
      await readGitHubThreadTarget(
        readOf(opened({ body: spoofed, author: { login: "fixture-reviewer" } })),
        repository,
        3,
        "PRRT_x",
      ),
    ).toEqual({ path: "src/a.ts", line: 7, author: "fixture-reviewer", excerpt: "Fixexe.ts" });
    expect(
      await readGitHubThreadTarget(
        readOf(opened({ body: "x", author: { login: "fixture\u202Ereviewer" } })),
        repository,
        3,
        "PRRT_x",
      ),
    ).toEqual({ path: "src/a.ts", line: 7, excerpt: "x" });
    expect(
      await readGitHubThreadTarget(
        readOf(opened({ body: "x" }, "src/\u202Ea.ts")),
        repository,
        3,
        "PRRT_x",
      ),
    ).toBeUndefined();
  });

  it("shows nothing of a thread whose author, path or comment reflects a credential", async () => {
    const reflects = (text: string): boolean => text.includes("fixture-credential-shape");
    for (const comment of [
      { body: "fixture-credential-shape", author: { login: "fixture-reviewer" } },
      { body: "Plain", author: { login: "fixture-credential-shape" } },
    ])
      expect(
        await readGitHubThreadTarget(readOf(opened(comment), reflects), repository, 3, "PRRT_x"),
      ).toBeUndefined();
    expect(
      await readGitHubThreadTarget(
        readOf(opened({ body: "Plain", author: { login: "fixture-reviewer" } }), reflects),
        repository,
        3,
        "PRRT_x",
      ),
    ).toMatchObject({ author: "fixture-reviewer", excerpt: "Plain" });
  });
});

import { describe, expect, it } from "vitest";
import { projectGitHubOperation } from "./projections.js";

const SHA = "a".repeat(40);
// Assembled at runtime, so no credential-shaped literal is committed; it has no known token shape.
const TOKEN = ["vault", "custodied", "fixture", "value"].join("-");
const ZERO_WIDTH_SPACE = String.fromCodePoint(0x200b);
const OPTIONS = {
  baseURL: "https://github.com",
  repository: { id: 33, owner: "fixture", name: "allowed" },
  accountId: 7,
  arguments: { commit: SHA },
  maxTextBytes: 48_000,
} as const;

function encoded(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function exposesToken(text: string): boolean {
  return text.includes(TOKEN);
}

describe("GitHub content credential floor", () => {
  const body = (text: string): unknown => ({
    type: "file",
    path: "src/fixture.ts",
    encoding: "base64",
    content: encoded(text),
  });

  it("refuses decoded content that spells the configured credential", () => {
    const page = projectGitHubOperation("github.content", body(`const k = "${TOKEN}";`), {
      ...OPTIONS,
      exposesCredential: exposesToken,
    });
    expect(page).toBeUndefined();
  });

  it("refuses a credential that only appears once hidden characters are removed", () => {
    const split = `${TOKEN.slice(0, 10)}${ZERO_WIDTH_SPACE}${TOKEN.slice(10)}`;
    const page = projectGitHubOperation("github.content", body(split), {
      ...OPTIONS,
      exposesCredential: exposesToken,
    });
    expect(page).toBeUndefined();
    expect(JSON.stringify(page ?? {})).not.toContain(TOKEN);
  });

  it("passes clean content through untouched", () => {
    const page = projectGitHubOperation("github.content", body("clean text"), {
      ...OPTIONS,
      exposesCredential: exposesToken,
    });
    expect(page?.items).toMatchObject([{ text: "clean text" }]);
  });
});

describe("GitHub compare projection", () => {
  const COMMIT = { sha: SHA, commit: { message: "Synthetic commit" }, author: { login: "dev" } };
  const FILE = { filename: "src/fixture.ts", patch: "+fixture" };

  it("projects commits and comparison status on a page that carries no files", () => {
    const page = projectGitHubOperation(
      "github.compare",
      { status: "ahead", ahead_by: 2, behind_by: 1, total_commits: 2, commits: [COMMIT] },
      OPTIONS,
    );
    expect(page?.items).toMatchObject([
      { status: "ahead", aheadBy: 2, behindBy: 1, commitCount: 2 },
      { commit: SHA, text: "Synthetic commit", author: "dev" },
    ]);
  });

  it("projects commits and files together on the first page", () => {
    const page = projectGitHubOperation(
      "github.compare",
      { status: "diverged", ahead_by: 1, behind_by: 1, commits: [COMMIT], files: [FILE] },
      OPTIONS,
    );
    expect(page?.items.map((item) => item.path ?? item.commit ?? item.status)).toEqual([
      "diverged",
      SHA,
      "src/fixture.ts",
    ]);
  });

  it("surfaces GitHub's three hundred file cap as an incomplete file list", () => {
    const files = Array.from({ length: 300 }, (_, index) => ({ filename: `f${String(index)}.ts` }));
    const page = projectGitHubOperation("github.compare", { status: "ahead", files }, OPTIONS);
    expect(page?.truncated).toBe(true);
    expect(page?.incompleteReason).toBe("compare-file-cap");
  });

  it("does not flag a file list below the cap", () => {
    const page = projectGitHubOperation("github.compare", { files: [FILE] }, OPTIONS);
    expect(page?.incompleteReason).toBeUndefined();
  });

  it("still refuses a body that carries neither commits nor files", () => {
    expect(projectGitHubOperation("github.compare", { status: "ahead" }, OPTIONS)).toBeUndefined();
  });
});

describe("GitHub item number", () => {
  // GitHub counts issues and pull requests from 1. A malformed answer must not become "#0".
  it.each(["github.pull-request", "github.issue"] as const)(
    "names no number and no address for 0 (%s)",
    (tool) => {
      const read = (number: number): unknown =>
        projectGitHubOperation(
          tool,
          { id: 5, number, title: "Synthetic", state: "open" },
          { ...OPTIONS, arguments: { number } },
        )?.items[0];
      expect(read(7)).toMatchObject({ number: 7, url: expect.stringMatching(/\/7$/u) as unknown });
      expect(read(0)).not.toHaveProperty("number");
      expect(read(0)).not.toHaveProperty("url");
    },
  );
});

describe("GitHub review queue completeness", () => {
  it("never presents a partial empty search as a complete queue", () => {
    const page = projectGitHubOperation(
      "github.review-queue",
      { incomplete_results: true, total_count: 0, items: [] },
      OPTIONS,
    );
    expect(page?.items).toEqual([]);
    expect(page?.truncated).toBe(true);
    expect(page?.incompleteReason).toBe("search-incomplete");
  });

  it("marks a partial non-empty search incomplete too", () => {
    const page = projectGitHubOperation(
      "github.review-queue",
      { incomplete_results: true, items: [{ number: 1, title: "t", state: "open" }] },
      OPTIONS,
    );
    expect(page?.truncated).toBe(true);
    expect(page?.incompleteReason).toBe("search-incomplete");
  });

  it("keeps a complete empty search complete", () => {
    const page = projectGitHubOperation(
      "github.review-queue",
      { incomplete_results: false, items: [] },
      OPTIONS,
    );
    expect(page?.truncated).toBe(false);
    expect(page?.incompleteReason).toBeUndefined();
  });
});

describe("GitHub review thread repository binding", () => {
  const thread = { id: "t", isResolved: false, comments: { totalCount: 0, nodes: [] } };
  const graph = (databaseId: unknown): unknown => ({
    data: {
      node: {
        databaseId,
        pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [thread] } },
      },
    },
  });

  it("projects threads of the approved repository read from data.node", () => {
    const page = projectGitHubOperation(
      "github.review-threads",
      graph(OPTIONS.repository.id),
      OPTIONS,
    );
    expect(page?.items).toEqual([expect.objectContaining({ id: "t" })]);
  });

  it.each([OPTIONS.repository.id + 1, undefined, "11"])(
    "refuses a thread page whose repository database ID is %j",
    (databaseId) => {
      expect(
        projectGitHubOperation("github.review-threads", graph(databaseId), OPTIONS),
      ).toBeUndefined();
    },
  );

  it("does not read the retired repository(owner, name) shape", () => {
    const retired = { data: { repository: (graph(1) as { data: { node: unknown } }).data.node } };
    expect(projectGitHubOperation("github.review-threads", retired, OPTIONS)).toBeUndefined();
  });
});

describe("GitHub release projection", () => {
  it("reports a release's target_commitish as its base, never as a commit", () => {
    const page = projectGitHubOperation(
      "github.releases",
      [{ id: 501, name: "Spring", tag_name: "v1.2.0", target_commitish: "main", draft: true }],
      OPTIONS,
    );
    const [item] = page?.items ?? [];
    expect(item).toMatchObject({ name: "v1.2.0", base: "main" });
    expect(item).not.toHaveProperty("commit");
  });
});

describe("GitHub code text keeps an HTML comment opener", () => {
  // #4659 review: the Markdown comment stripper cut code between "<!--" and "-->" and, when
  // unterminated, everything after it, so a pull request author could hide code from review.
  const CODE = 'a = "<!--";\ndeleteEverything();\nb = "-->";\ntail();';

  it("keeps every line of file content and of a diff", () => {
    const content = projectGitHubOperation(
      "github.content",
      { type: "file", path: "src/a.ts", encoding: "base64", content: encoded(CODE) },
      OPTIONS,
    );
    expect(content?.items).toMatchObject([{ text: CODE }]);
    const diff = projectGitHubOperation("github.pull-request-diff", `+${CODE}`, OPTIONS);
    expect(JSON.stringify(diff?.items)).toContain("deleteEverything");
  });

  it("keeps the code after an unterminated opener and a changed file's patch", () => {
    const open = 'x = "<!--";\nsecond();\n';
    const content = projectGitHubOperation(
      "github.content",
      { type: "file", path: "src/a.ts", encoding: "base64", content: encoded(open) },
      OPTIONS,
    );
    expect(content?.items).toMatchObject([{ text: open }]);
    const files = projectGitHubOperation(
      "github.pull-request-files",
      [{ filename: "src/a.ts", status: "modified", patch: `@@ -1 +1,2 @@\n+${open}` }],
      { ...OPTIONS, arguments: { number: 1 } },
    );
    expect(JSON.stringify(files?.items)).toContain("second();");
  });
});

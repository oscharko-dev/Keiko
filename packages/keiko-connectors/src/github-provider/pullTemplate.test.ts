import { describe, expect, it } from "vitest";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import {
  previewGitHubPullTemplate,
  pullTemplateResult,
  readGitHubPullRequestTemplate,
} from "./pullTemplate.js";
import type { GitHubHttpReadResult } from "./provider.js";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";

const repository = { id: 1, owner: "fixture", name: "work" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing endpoints");
const binding = { accountId: 7, endpoints, scope: createGitHubRepositoryScope([repository], 1, 1) };

const TEMPLATE = "## Summary\n\nWhat changed?\n\n## Tests\n\nHow was it checked?\n";

function entry(path: string, type: "file" | "dir" = "file"): Record<string, unknown> {
  return { name: path.split("/").at(-1), path, type };
}
function file(path: string, text: string): Record<string, unknown> {
  return {
    type: "file",
    path,
    size: text.length,
    encoding: "base64",
    content: Buffer.from(text, "utf8").toString("base64"),
  };
}
function ok(body: unknown): GitHubHttpReadResult {
  return { kind: "response", status: 200, body, headers: new Headers() };
}
function missing(): GitHubHttpReadResult {
  return { kind: "response", status: 404, body: {}, headers: new Headers() };
}

/** A repository keyed by the content path each request names: "" is the root listing. */
function repositoryWith(
  contents: Readonly<Record<string, unknown>>,
  seen: string[] = [],
): (request: {
  readonly path: string;
  readonly query?: URLSearchParams;
}) => Promise<GitHubHttpReadResult> {
  return (request) => {
    const path = request.path.replace(/^\/repositories\/1\/contents\/?/u, "");
    seen.push(`${path}@${request.query?.get("ref") ?? ""}`);
    return Promise.resolve(path in contents ? ok(contents[path]) : missing());
  };
}

const read = (
  contents: Readonly<Record<string, unknown>>,
  seen?: string[],
): ReturnType<typeof readGitHubPullRequestTemplate> =>
  readGitHubPullRequestTemplate(repositoryWith(contents, seen) as never, repository, "main");

describe("pull request template read through the connector", () => {
  it("reads the template from each location GitHub supports, at the base branch", async () => {
    for (const path of [
      "pull_request_template.md",
      ".github/pull_request_template.md",
      "docs/PULL_REQUEST_TEMPLATE.md",
    ]) {
      const [directory] = path.includes("/") ? [path.split("/")[0] ?? ""] : [""];
      const seen: string[] = [];
      const result = await read(
        {
          "": directory === "" ? [entry(path)] : [],
          [directory]: [entry(path)],
          [path]: file(path, TEMPLATE),
        },
        seen,
      );
      expect(result).toEqual({ kind: "template", path, text: TEMPLATE });
      expect(seen.every((request) => request.endsWith("@main"))).toBe(true);
    }
  });

  it("reports no template when no location has one, but not when the branch is missing", async () => {
    expect(await read({ "": [entry("README.md")] })).toEqual({ kind: "none" });
    expect(await read({ "": [] })).toEqual({ kind: "none" });
    // A 404 on the root listing is a branch that does not exist, never a repository without one.
    expect(await read({})).toEqual({ kind: "unusable", reason: "base-not-found" });
  });

  it("ignores a named template folder", async () => {
    expect(await read({ "": [entry(".github/PULL_REQUEST_TEMPLATE", "dir")] })).toEqual({
      kind: "none",
    });
    expect(await read({ "": [entry("PULL_REQUEST_TEMPLATE", "dir")] })).toEqual({ kind: "none" });
  });

  it.each([
    [
      "two defaults",
      {
        "": [entry("pull_request_template.md")],
        ".github": [entry(".github/pull_request_template.md")],
      },
      "ambiguous",
    ],
    ["an unsupported type", { "": [entry("pull_request_template.yml")] }, "unsupported"],
    [
      "a link instead of a file",
      {
        "": [
          { name: "pull_request_template.md", path: "pull_request_template.md", type: "symlink" },
        ],
      },
      "unreadable",
    ],
    ["a listing that is not a list", { "": { type: "file" } }, "unreadable"],
  ] as const)("refuses %s as unusable, never guessing", async (_case, contents, reason) => {
    expect(await read(contents)).toEqual({ kind: "unusable", reason });
  });

  it("accepts a template up to the pull request template contract's size and no more", async () => {
    const path = "pull_request_template.md";
    const listing = { "": [entry(path)] };
    const fits = `${TEMPLATE}${"x".repeat(25_011 - TEMPLATE.length)}`;
    expect(await read({ ...listing, [path]: file(path, fits) })).toMatchObject({
      kind: "template",
    });
    const exact = `${TEMPLATE}${"x".repeat(32_768 - TEMPLATE.length)}`;
    expect(await read({ ...listing, [path]: file(path, exact) })).toMatchObject({
      kind: "template",
    });
    expect(await read({ ...listing, [path]: file(path, `${exact}x`) })).toEqual({
      kind: "unusable",
      reason: "too-large",
    });
  });

  it("refuses a template over the size bound, an undecodable one and a credential", async () => {
    const path = "pull_request_template.md";
    const listing = { "": [entry(path)] };
    expect(await read({ ...listing, [path]: file(path, "x".repeat(40_000)) })).toEqual({
      kind: "unusable",
      reason: "too-large",
    });
    expect(
      await read({ ...listing, [path]: { ...file(path, "x"), content: "!!!not base64" } }),
    ).toEqual({ kind: "unusable", reason: "unreadable" });
    expect(
      await read({ ...listing, [path]: file(path, `## A\n\nghp_${"x".repeat(36)}\n`) }),
    ).toEqual({
      kind: "unusable",
      reason: "unsafe",
    });
  });

  it("passes a failed read on with GitHub's own reason", async () => {
    const denied = (): Promise<GitHubHttpReadResult> =>
      Promise.resolve({ kind: "stale-connection" });
    expect(await readGitHubPullRequestTemplate(denied as never, repository, "main")).toEqual({
      kind: "refused",
      reason: "connection-changed",
    });
  });
});

function input(args: Record<string, unknown>): GitHubEverydayWriteInput {
  return {
    operation: "github.create-pull-request",
    binding,
    repository,
    arguments: { head: "feature", title: "T", ...args },
    argumentsDigest: "a".repeat(64),
  } as unknown as GitHubEverydayWriteInput;
}
const WITH_TEMPLATE = {
  "": [entry("pull_request_template.md")],
  "pull_request_template.md": file("pull_request_template.md", TEMPLATE),
};

describe("pull request creation advisory", () => {
  it.each([
    ["every heading kept", "## Summary\nx\n\n## tests:\ny", { state: "kept" }],
    ["a heading missing", "## Summary\nx", { state: "headings-missing", missingCount: 1 }],
    ["no body", undefined, { state: "headings-missing", missingCount: 2 }],
    [
      "only deeper headings",
      "### Summary\n### Tests",
      { state: "headings-missing", missingCount: 2 },
    ],
  ] as const)("says %s", async (_case, body, expected) => {
    const result = await previewGitHubPullTemplate(
      input({ base: "main", ...(body === undefined ? {} : { body }) }),
      repositoryWith(WITH_TEMPLATE) as never,
    );
    expect(result).toEqual({ pullTemplate: expected });
  });

  it("says there is none, or that it could not be read, and never refuses", async () => {
    expect(
      await previewGitHubPullTemplate(input({ base: "main" }), repositoryWith({ "": [] }) as never),
    ).toEqual({ pullTemplate: { state: "none" } });
    expect(
      await previewGitHubPullTemplate(input({ base: "mian" }), repositoryWith({}) as never),
    ).toEqual({ pullTemplate: { state: "unavailable" } });
    const down = (): Promise<GitHubHttpReadResult> => Promise.resolve({ kind: "stale-connection" });
    expect(await previewGitHubPullTemplate(input({ base: "main" }), down as never)).toEqual({
      pullTemplate: { state: "unavailable" },
    });
    expect(await previewGitHubPullTemplate(input({}), repositoryWith({}) as never)).toEqual({
      pullTemplate: { state: "unavailable" },
    });
  });

  it("says a template without section headings has none to compare, not that there is no template", async () => {
    const contents = {
      "": [entry("pull_request_template.md")],
      "pull_request_template.md": file("pull_request_template.md", "Describe your change."),
    };
    expect(
      await previewGitHubPullTemplate(input({ base: "main" }), repositoryWith(contents) as never),
    ).toEqual({ pullTemplate: { state: "no-sections" } });
  });
});

describe("pull request template result for the model", () => {
  const limits = { maxTextBytes: 48_000, maxResultBytes: 65_536 };

  it("hands the template over as untrusted text with a trusted instruction row", () => {
    const result = pullTemplateResult(
      repository,
      "main",
      { kind: "template", path: ".github/pull_request_template.md", text: TEMPLATE },
      limits,
    );
    const items = result.data.items as readonly Record<string, unknown>[];
    expect(items[0]).toMatchObject({ type: "summary", status: "found", base: "main" });
    expect(items[1]).toMatchObject({ type: "template", untrusted: true });
    expect(String(items[1]?.text)).toContain("## Summary");
  });

  it.each([{ kind: "none" }, { kind: "unusable", reason: "ambiguous" }] as const)(
    "carries no template text for %j",
    (template) => {
      const items = pullTemplateResult(repository, "main", template, limits).data
        .items as readonly Record<string, unknown>[];
      expect(items).toHaveLength(1);
      expect(items[0]).not.toHaveProperty("untrusted");
    },
  );

  it("tells the model and the card that a mistyped branch is not a repository without a template", () => {
    const result = pullTemplateResult(
      repository,
      "mian",
      { kind: "unusable", reason: "base-not-found" },
      limits,
    );
    const items = result.data.items as readonly Record<string, unknown>[];
    expect(items[0]).toMatchObject({ status: "unusable", base: "mian" });
    expect(String(items[0]?.text)).toContain("base branch was not found");
    expect(String(items[0]?.text)).not.toContain("has no pull request template");
  });

  it("reports what was hidden or cut from the template text in the result", () => {
    const hidden = `${TEMPLATE}<!-- keep this out -->\n`;
    const shown = pullTemplateResult(
      repository,
      "main",
      { kind: "template", path: "pull_request_template.md", text: hidden },
      limits,
    );
    expect(shown.data).toMatchObject({ hiddenContentCount: 1, truncated: false });
    const long = `${TEMPLATE}${"More words to fill in.\n".repeat(400)}`;
    const cut = pullTemplateResult(
      repository,
      "main",
      { kind: "template", path: "pull_request_template.md", text: long },
      { ...limits, maxTextBytes: 200 },
    );
    expect(cut.data).toMatchObject({ truncated: true });
    expect((cut.data.items as readonly Record<string, unknown>[])[1]).toMatchObject({
      trimmed: true,
    });
  });

  it("refuses with GitHub's reason when the read failed", () => {
    const result = pullTemplateResult(
      repository,
      "main",
      { kind: "refused", reason: "missing-permission" },
      limits,
    );
    expect(result.isError).toBe(true);
    expect(result.data).toMatchObject({ reason: "missing-permission" });
  });
});

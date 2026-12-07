import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { parseGitHubReviewTemplate } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import type { GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import { GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX } from "./reviewAuditHistory.js";
import { createGitHubReviewAuditTool } from "./reviewAuditTool.js";
import { reviewDraftBody } from "./reviewBody.js";
import type { GitHubReviewFacts } from "./reviewFacts.js";

const REPOSITORY = { id: 8, owner: "team", name: "product" };
const HEAD = "a".repeat(40);
const NOW = "b".repeat(40);
const OLD = "c".repeat(40);
const GONE = "d".repeat(40);
const FACTS: GitHubReviewFacts = {
  url: "https://github.com/team/product/pull/2",
  head: HEAD,
  fileCount: 1,
  additions: 2,
  deletions: 1,
  areas: [{ name: "src", files: 1 }],
  checkCounts: { passed: 1, failed: 0, pending: 0, skipped: 0, unknown: 0 },
  threads: { open: 0, resolved: 0 },
  decisions: { approved: 0, changesRequested: 0 },
  evidence: [],
  gaps: {},
};

function source(version: number, headings: readonly string[]): string {
  return [
    "---",
    "keiko: github-review-template",
    "name: Change Review",
    `version: ${String(version)}`,
    "language: en",
    "---",
    ...headings.flatMap((heading) => [`## ${heading}`, `Say something about ${heading}.`]),
  ].join("\n");
}

/** A review written by the producer against the template as it was at `commit`. */
function reviewAt(commit: string, text: string, sections: readonly string[]): string {
  const result = parseGitHubReviewTemplate(text);
  if (!result.ok) throw new Error("Invalid synthetic template");
  const body = reviewDraftBody({
    facts: FACTS,
    head: HEAD,
    language: "en",
    template: {
      template: result.template,
      source: { kind: "repository", repository: REPOSITORY, commit, path: "change.md" },
    },
    input: {
      summary: "Review the change.",
      sections: sections.map((heading) => ({ heading, text: `About ${heading}.` })),
      risks: [],
      comments: [],
    },
  });
  if ("reason" in body) throw new Error(body.reason);
  return body.body;
}

const V1 = source(1, ["Summary", "Risks", "Decision"]);
const context: ManagedMcpInvocationContext = {
  invocationId: "history-invocation",
  correlationId: "history-correlation",
  signal: new AbortController().signal,
  beforeEffect: () => true,
};

function reply(body: unknown, status = 200): GitHubHttpReadResult {
  return { kind: "response", status, headers: new Headers(), body, more: false };
}

function file(text: string): GitHubHttpReadResult {
  return reply({
    type: "file",
    path: ".github/review-templates/change.md",
    encoding: "base64",
    content: Buffer.from(text).toString("base64"),
  });
}

interface Fixture {
  /** The template text per commit; a commit that is absent answers 404. */
  readonly templates: Readonly<Record<string, string>>;
  readonly reviews: (pull: number) => readonly string[];
  readonly pulls?: number;
  readonly reads: string[];
}

function auditOf(fixture: Fixture): ReturnType<typeof runAudit> {
  return runAudit(fixture);
}

function runAudit(fixture: Fixture): Promise<Record<string, unknown>> {
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
  const tool = createGitHubReviewAuditTool<ManagedMcpInvocationContext>({
    binding: () => ({
      endpoints,
      scope: createGitHubRepositoryScope([REPOSITORY], REPOSITORY.id, 1),
      accountId: 1,
    }),
    reviewTemplates: () => ({}),
    request: (_binding, request) => {
      if (request.kind !== "rest") return Promise.resolve(reply([], 404));
      const { path } = request;
      if (path.endsWith("/commits")) return Promise.resolve(reply([{ sha: NOW }]));
      const ref = request.query.get("ref") ?? "";
      if (path.endsWith("/review-templates"))
        return Promise.resolve(
          reply([{ name: "change.md", path: ".github/review-templates/change.md", type: "file" }]),
        );
      if (path.endsWith("/change.md")) {
        fixture.reads.push(ref);
        const text = fixture.templates[ref];
        return Promise.resolve(text === undefined ? reply({}, 404) : file(text));
      }
      if (path.endsWith("/pulls"))
        return Promise.resolve(
          reply(Array.from({ length: fixture.pulls ?? 1 }, (_, i) => ({ number: i + 1 }))),
        );
      const pull = Number(/\/pulls\/(\d+)\/reviews$/u.exec(path)?.[1]);
      const bodies = fixture.reviews(pull);
      return Promise.resolve(
        reply(bodies.map((body, index) => ({ id: index + 1, state: "COMMENTED", body }))),
      );
    },
  });
  return tool.execute({}, context).then((result) => result.data);
}

function firstReview(data: Record<string, unknown>): Record<string, unknown> | undefined {
  const [pull] = data.pulls as readonly { reviews: readonly Record<string, unknown>[] }[];
  return pull?.reviews[0];
}

describe("review audit of a review recorded at an older commit", () => {
  it("judges it against the unchanged template as a later commit left it", async () => {
    const reads: string[] = [];
    const data = await auditOf({
      templates: { [NOW]: V1, [OLD]: V1 },
      reviews: () => [reviewAt(OLD, V1, ["Risks", "Decision"])],
      reads,
    });
    expect(firstReview(data)).toMatchObject({ status: "follows" });
    expect(reads).toContain(OLD);
  });

  it("judges it against the template as recorded when the template changed since", async () => {
    const now = source(1, ["Summary", "Risks", "Decision", "Rollout"]);
    const data = await auditOf({
      templates: { [NOW]: now, [OLD]: V1 },
      reviews: () => [reviewAt(OLD, V1, ["Risks"])],
      reads: [],
    });
    expect(firstReview(data)).toMatchObject({
      status: "lacks",
      template: { name: "Change Review", version: 1 },
      lacking: ["Decision"],
    });
  });

  it("names but does not judge a review whose recorded commit cannot be read", async () => {
    const data = await auditOf({
      templates: { [NOW]: V1 },
      reviews: () => [reviewAt(GONE, V1, ["Risks", "Decision"])],
      reads: [],
    });
    expect(firstReview(data)).toMatchObject({ status: "none", reason: "revision-unavailable" });
  });

  it("reads one commit and path once for any number of reviews recorded there", async () => {
    const reads: string[] = [];
    const body = reviewAt(OLD, V1, ["Risks", "Decision"]);
    const data = await auditOf({
      templates: { [NOW]: V1, [OLD]: V1 },
      reviews: () => [body, body, body],
      reads,
    });
    expect(firstReview(data)).toMatchObject({ status: "follows" });
    expect(reads.filter((ref) => ref === OLD)).toHaveLength(1);
  });

  it("stops at the read bound and marks the pull request truncated instead of guessing", async () => {
    const reads: string[] = [];
    const commits = Array.from({ length: GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX + 1 }, (_, i) =>
      i.toString(16).padStart(40, "e"),
    );
    const data = await auditOf({
      templates: { [NOW]: V1, ...Object.fromEntries(commits.map((commit) => [commit, V1])) },
      pulls: commits.length,
      reviews: (pull) => [reviewAt(commits[pull - 1] ?? OLD, V1, ["Risks", "Decision"])],
      reads,
    });
    const pulls = data.pulls as readonly Record<string, unknown>[];
    expect(reads.filter((ref) => ref !== NOW)).toHaveLength(GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX);
    expect(pulls.filter(({ truncated }) => truncated === true)).toHaveLength(1);
    expect(pulls.at(-1)).toMatchObject({ status: "none", reason: "revision-unavailable" });
    expect(data.truncated).toBe(true);
  });
});

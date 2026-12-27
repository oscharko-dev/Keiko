import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import { parseGitHubReviewTemplate } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import type { GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import { GITHUB_REVIEW_AUDIT_PULLS_MAX } from "./reviewAudit.js";
import { GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX } from "./reviewAuditHistory.js";
import {
  createGitHubReviewAuditTool,
  type GitHubReviewAuditObservation,
} from "./reviewAuditTool.js";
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
  decisions: {
    approved: 0,
    changesRequested: 0,
    approvedEarlier: 0,
    changesRequestedEarlier: 0,
    outsideApproved: 0,
    outsideChangesRequested: 0,
  },
  evidence: [],
  gaps: {},
};

function source(version: number, headings: readonly string[], name = "Change Review"): string {
  return [
    "---",
    "keiko: github-review-template",
    `name: ${name}`,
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

function reply(body: unknown, status = 200, truncated = false): GitHubHttpReadResult {
  return {
    kind: "response",
    status,
    headers: new Headers(),
    body,
    more: false,
    ...(truncated ? { truncated } : {}),
  };
}

function file(text: string, truncated = false): GitHubHttpReadResult {
  return reply(
    {
      type: "file",
      path: ".github/review-templates/change.md",
      encoding: "base64",
      content: Buffer.from(text).toString("base64"),
    },
    200,
    truncated,
  );
}

interface Fixture {
  /** The template text per commit; a commit that is absent answers 404. */
  readonly templates: Readonly<Record<string, string>>;
  readonly reviews: (pull: number) => readonly string[];
  readonly pulls?: number;
  readonly reads: string[];
  /** A reply that replaces the template file at this commit, such as a refused read. */
  readonly answer?: (ref: string) => GitHubHttpReadResult | undefined;
  readonly observed?: GitHubReviewAuditObservation[];
}

/** A missing file as the transport reports it: GitHub answered for something in the repository. */
const NO_FILE: GitHubHttpReadResult = {
  kind: "response",
  status: 404,
  headers: new Headers(),
  body: {},
  more: false,
  insideRepository: true,
};
/** The template file at one commit: a scripted answer, the fixture's text, or 404. */
function templateAt(fixture: Fixture, ref: string): GitHubHttpReadResult {
  fixture.reads.push(ref);
  const answer = fixture.answer?.(ref);
  if (answer !== undefined) return answer;
  const text = fixture.templates[ref];
  return text === undefined ? NO_FILE : file(text);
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
    observe: (_correlationId, observation) => fixture.observed?.push(observation),
    request: (_binding, request) => {
      if (request.kind !== "rest") return Promise.resolve(reply([], 404));
      const { path } = request;
      if (path.endsWith("/commits")) return Promise.resolve(reply([{ sha: NOW }]));
      const ref = request.query.get("ref") ?? "";
      if (path.endsWith("/review-templates"))
        return Promise.resolve(
          reply([{ name: "change.md", path: ".github/review-templates/change.md", type: "file" }]),
        );
      if (path.endsWith("/change.md")) return Promise.resolve(templateAt(fixture, ref));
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
    // A commit that does not exist is a fact about the review, not an incomplete audit.
    expect(data).toMatchObject({ outcome: "succeeded", truncated: false });
  });

  it("finds a template whose name changed since the review at the commit it recorded", async () => {
    const reads: string[] = [];
    const renamed = source(1, ["Summary", "Risks", "Decision"], "Updated Review");
    const data = await auditOf({
      templates: { [NOW]: renamed, [OLD]: V1 },
      reviews: () => [reviewAt(OLD, V1, ["Risks", "Decision"])],
      reads,
    });
    expect(firstReview(data)).toMatchObject({
      status: "follows",
      template: { name: "Change Review", version: 1 },
    });
    expect(reads).toContain(OLD);
  });

  it("leaves a review unknown when no catalog file carried its template at that commit", async () => {
    const ghost = source(1, ["Summary", "Risks", "Decision"], "Ghost Review");
    const data = await auditOf({
      templates: { [NOW]: V1, [OLD]: V1 },
      reviews: () => [reviewAt(OLD, ghost, ["Risks", "Decision"])],
      reads: [],
    });
    expect(firstReview(data)).toMatchObject({ status: "none", reason: "unknown-template" });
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

  it("judges the newest review of every pull request before an older one of any", async () => {
    // Three busy pull requests whose reviews were each written at another default-branch commit
    // need more reads than the bound; the other pull requests must still be judged.
    const reads: string[] = [];
    const commitOf = (pull: number, review: number): string =>
      `${pull.toString(16)}f${review.toString(16)}`.padStart(40, "e");
    const busy = 3;
    const reviewsOf = (pull: number): number => (pull <= busy ? 20 : 1);
    const commits = Array.from({ length: GITHUB_REVIEW_AUDIT_PULLS_MAX }, (_, p) =>
      Array.from({ length: reviewsOf(p + 1) }, (__, r) => commitOf(p + 1, r)),
    ).flat();
    const data = await auditOf({
      templates: { [NOW]: V1, ...Object.fromEntries(commits.map((commit) => [commit, V1])) },
      pulls: GITHUB_REVIEW_AUDIT_PULLS_MAX,
      reviews: (pull) =>
        Array.from({ length: reviewsOf(pull) }, (_, r) =>
          reviewAt(commitOf(pull, r), V1, ["Risks", "Decision"]),
        ),
      reads,
    });
    const pulls = data.pulls as readonly Record<string, unknown>[];
    expect(pulls).toHaveLength(GITHUB_REVIEW_AUDIT_PULLS_MAX);
    expect(pulls.filter(({ status }) => status === "follows")).toHaveLength(pulls.length);
    // Only the busy pull requests keep older reviews the bound did not reach.
    expect(pulls.filter(({ truncated }) => truncated === true)).toHaveLength(busy);
    expect(reads.filter((ref) => ref !== NOW)).toHaveLength(GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX);
  });

  it("stops at the read bound and leaves the reviews it did not read unjudged", async () => {
    const reads: string[] = [];
    const commitOf = (pull: number, review: number): string =>
      `${pull.toString(16)}f${review.toString(16)}`.padStart(40, "e");
    const perPull = 3;
    const commits = Array.from({ length: GITHUB_REVIEW_AUDIT_PULLS_MAX * perPull }, (_, i) =>
      commitOf(Math.floor(i / perPull) + 1, i % perPull),
    );
    const data = await auditOf({
      templates: { [NOW]: V1, ...Object.fromEntries(commits.map((commit) => [commit, V1])) },
      pulls: GITHUB_REVIEW_AUDIT_PULLS_MAX,
      reviews: (pull) =>
        Array.from({ length: perPull }, (_, r) =>
          reviewAt(commitOf(pull, r), V1, ["Risks", "Decision"]),
        ),
      reads,
    });
    const pulls = data.pulls as readonly {
      truncated: boolean;
      reviews: Record<string, unknown>[];
    }[];
    expect(reads.filter((ref) => ref !== NOW)).toHaveLength(GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX);
    expect(pulls.every(({ truncated }) => truncated)).toBe(true);
    // The oldest review of each pull request is the one the bound left: named, never guessed.
    const unjudged: unknown = expect.objectContaining({
      status: "none",
      reason: "revision-unavailable",
    });
    expect(pulls.map(({ reviews }) => reviews[0])).toEqual(pulls.map(() => unjudged));
    expect(data.truncated).toBe(true);
  });

  it("holds at least one history read for every pull request a page can hold", () => {
    expect(GITHUB_REVIEW_AUDIT_HISTORY_READS_MAX).toBeGreaterThanOrEqual(
      GITHUB_REVIEW_AUDIT_PULLS_MAX,
    );
  });

  it.each([
    ["a rate limit", reply({ message: "slow down" }, 429), "secondary-rate-limit"],
    ["an expired token", reply({ message: "Bad credentials" }, 401), "invalid-or-expired-token"],
    [
      "a lost connection",
      { kind: "transport-failure", reason: "unreachable" } satisfies GitHubHttpReadResult,
      "unreachable",
    ],
    ["a truncated response", file(V1, true), "github-response-unavailable"],
  ] as const)(
    "refuses the audit with its reason when a history read meets %s, and reads no further",
    async (_name, answer, reason) => {
      const reads: string[] = [];
      const observed: GitHubReviewAuditObservation[] = [];
      const data = await auditOf({
        templates: { [NOW]: V1 },
        pulls: 2,
        reviews: (pull) => [reviewAt(pull === 1 ? OLD : GONE, V1, ["Risks", "Decision"])],
        reads,
        answer: (ref) => (ref === NOW ? undefined : answer),
        observed,
      });
      expect(data).toMatchObject({ outcome: "refused", reason });
      expect(data).not.toHaveProperty("pulls");
      expect(reads.filter((ref) => ref !== NOW)).toEqual([OLD]);
      expect(observed).toEqual([expect.objectContaining({ outcome: "refused", reason })]);
    },
  );
});

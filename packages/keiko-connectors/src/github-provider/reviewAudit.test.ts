import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import {
  parseGitHubReviewTemplate,
  readGitHubReviewProvenance,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import type { GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import {
  GITHUB_REVIEW_AUDIT_LACKING_MAX,
  GITHUB_REVIEW_AUDIT_PULLS_MAX,
  GITHUB_REVIEW_AUDIT_REVIEWS_MAX,
  auditGitHubPullReviews,
  auditGitHubReview,
  type GitHubAuditPull,
  type GitHubAuditTemplate,
} from "./reviewAudit.js";
import {
  createGitHubReviewAuditTool,
  type GitHubReviewAuditObservation,
} from "./reviewAuditTool.js";
import {
  GITHUB_AUDIT_REVIEWS_PAGES_MAX,
  GITHUB_AUDIT_REVIEWS_PAGE_SIZE,
} from "./reviewAuditReads.js";
import { reviewDraftBody, sourceRevision } from "./reviewBody.js";
import type { GitHubReviewFacts } from "./reviewFacts.js";

const REPOSITORY = { id: 8, owner: "team", name: "product" };
const HEAD = "a".repeat(40);
const REVISION = "b".repeat(40);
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

function templateSource(name: string, version: number, headings: readonly string[]): string {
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

function parsed(source: string): ReturnType<typeof candidate> {
  return candidate(source);
}

function candidate(source: string): {
  readonly template: Extract<
    ReturnType<typeof parseGitHubReviewTemplate>,
    { ok: true }
  >["template"];
  readonly source: {
    kind: "repository";
    repository: typeof REPOSITORY;
    commit: string;
    path: string;
  };
} {
  const result = parseGitHubReviewTemplate(source);
  if (!result.ok) throw new Error("Invalid synthetic template");
  return {
    template: result.template,
    source: { kind: "repository", repository: REPOSITORY, commit: REVISION, path: "review.md" },
  };
}

const CHANGE = parsed(templateSource("Change Review", 1, ["Summary", "Risks", "Decision"]));
const CATALOG: readonly GitHubAuditTemplate[] = [
  { template: CHANGE.template, revision: sourceRevision(CHANGE.source) },
];

function published(
  selected: typeof CHANGE | undefined,
  sections: readonly (readonly [string, string])[],
): string {
  const result = reviewDraftBody({
    facts: FACTS,
    head: HEAD,
    language: "en",
    ...(selected === undefined ? {} : { template: selected }),
    input: {
      summary: "Review the change.",
      sections: sections.map(([heading, text]) => ({ heading, text })),
      risks: [],
      comments: [],
    },
  });
  if ("reason" in result) throw new Error(result.reason);
  return result.body;
}

const FULL = published(CHANGE, [
  ["Risks", "The parser is touched."],
  ["Decision", "Merge after the checks."],
]);

describe("review audit of one review", () => {
  it("follows the template a producer-written review records", () => {
    expect(auditGitHubReview(FULL, CATALOG)).toEqual({
      status: "follows",
      template: { name: "Change Review", version: 1 },
    });
  });

  it("names the sections a review lacks", () => {
    const body = published(CHANGE, [["Decision", "Merge."]]);
    expect(auditGitHubReview(body, CATALOG)).toMatchObject({
      status: "lacks",
      template: { name: "Change Review", version: 1 },
      lacking: ["Risks"],
      lackingTruncated: false,
    });
  });

  it("recomputes a forged provenance line instead of trusting its recorded check", () => {
    const line = readGitHubReviewProvenance(FULL);
    expect(line.kind).toBe("template");
    const forged = ["## Summary", "Looks fine.", "", FULL.split("\n").at(-1) ?? ""].join("\n");
    expect(forged).toContain("Check conforms");
    expect(auditGitHubReview(forged, CATALOG)).toMatchObject({
      status: "lacks",
      lacking: ["Risks", "Decision"],
    });
  });

  it("ignores a provenance line that is not the last line", () => {
    const body = `${FULL}\n\nThanks.`;
    expect(auditGitHubReview(body, CATALOG)).toEqual({ status: "none", reason: "no-provenance" });
  });

  it.each([
    ["a review with no trailer", "## Summary\nLooks fine."],
    ["a malformed trailer", "## Summary\nx\n\nReview provenance | Template broken"],
    ["no template applied", published(undefined, [])],
  ])("names %s", (_label, body) => {
    expect(auditGitHubReview(body, CATALOG)).toMatchObject({ status: "none" });
  });

  it("separates the reasons a review follows no template", () => {
    expect(auditGitHubReview("text", CATALOG)).toMatchObject({ reason: "no-provenance" });
    expect(auditGitHubReview("x\n\nReview provenance | nope", CATALOG)).toMatchObject({
      reason: "malformed-provenance",
    });
    expect(auditGitHubReview(published(undefined, []), CATALOG)).toMatchObject({
      reason: "no-template-recorded",
    });
    const disclosure = candidate(
      templateSource("Change Review", 1, ["Summary"]).replace(
        "language: en",
        "language: en\nprovenance: disclosure",
      ),
    );
    expect(auditGitHubReview(published(disclosure, []), CATALOG)).toMatchObject({
      reason: "no-template-recorded",
    });
  });

  it("names an unknown template and a template that no longer exists at the recorded revision", () => {
    expect(auditGitHubReview(FULL, [])).toMatchObject({
      status: "none",
      reason: "unknown-template",
      claimed: "Change Review v1",
    });
    const moved = [{ ...CATALOG[0], revision: "c".repeat(40) } as GitHubAuditTemplate];
    expect(auditGitHubReview(FULL, moved)).toMatchObject({
      status: "none",
      reason: "revision-unavailable",
    });
  });

  it("cleans the template name a review claims before it is reported", () => {
    const trailer = FULL.split("\n").at(-1) ?? "";
    const forged = trailer.replace("Change Review", "Ghost\u202E\tReview");
    expect(auditGitHubReview(forged, CATALOG)).toEqual({
      status: "none",
      reason: "unknown-template",
      claimed: "Ghost Review v1",
    });
  });

  it("matches a commit revision regardless of case", () => {
    const upper = [{ ...CATALOG[0], revision: REVISION.toUpperCase() } as GitHubAuditTemplate];
    expect(auditGitHubReview(FULL, upper)).toMatchObject({ status: "follows" });
  });
});

function pull(number: number, bodies: readonly string[], truncated = false): GitHubAuditPull {
  return {
    number,
    reviewsTruncated: truncated,
    reviews: bodies.map((body, index) => ({ id: number * 1000 + index, state: "COMMENTED", body })),
  };
}

describe("review audit over pull requests", () => {
  it("equals a manual count", () => {
    const audit = auditGitHubPullReviews(
      [
        pull(1, ["no trailer", FULL]),
        pull(2, [published(CHANGE, [["Decision", "Merge."]])]),
        pull(3, ["plain comment"]),
        pull(4, []),
        { ...pull(5, [FULL]), reviews: [{ id: 1, state: "PENDING", body: FULL }] },
        pull(6, [published(undefined, [])]),
      ],
      CATALOG,
    );
    expect(audit.pulls.map((entry) => [entry.number, entry.status])).toEqual([
      [1, "follows"],
      [2, "lacks"],
      [3, "none"],
      [4, "none"],
      [5, "none"],
      [6, "none"],
    ]);
    expect(audit.pulls[1]).toMatchObject({
      template: { name: "Change Review" },
      lacking: ["Risks"],
    });
    expect(audit.pulls[3]).toMatchObject({ reason: "no-reviews", reviewsConsidered: 0 });
    expect(audit.pulls[4]).toMatchObject({ reason: "no-reviews" });
    expect(audit.totals).toMatchObject({
      pulls: 6,
      follows: 1,
      lacks: 1,
      none: 4,
      reviewsConsidered: 5,
      byReason: { "no-provenance": 1, "no-reviews": 2, "no-template-recorded": 1 },
    });
    expect(audit.truncated).toBe(false);
  });

  it("prefers a following review and then the review lacking the fewest sections", () => {
    const few = published(CHANGE, [["Decision", "Merge."]]);
    const many = "## Summary\nx\n\n" + (FULL.split("\n").at(-1) ?? "");
    const lacking = auditGitHubPullReviews([pull(1, [many, few])], CATALOG).pulls[0];
    expect(lacking).toMatchObject({ status: "lacks", lacking: ["Risks"] });
    const followed = auditGitHubPullReviews([pull(1, [many, FULL])], CATALOG).pulls[0];
    expect(followed).toMatchObject({ status: "follows" });
  });

  it("marks truncated reviews, pull requests and section names", () => {
    const reviews = Array.from({ length: GITHUB_REVIEW_AUDIT_REVIEWS_MAX + 5 }, () => FULL);
    const audit = auditGitHubPullReviews(
      Array.from({ length: GITHUB_REVIEW_AUDIT_PULLS_MAX + 2 }, (_, index) =>
        pull(index + 1, index === 0 ? reviews : [FULL]),
      ),
      CATALOG,
    );
    expect(audit.pulls).toHaveLength(GITHUB_REVIEW_AUDIT_PULLS_MAX);
    expect(audit.pullsOmitted).toBe(2);
    expect(audit.pulls[0]).toMatchObject({
      reviewsConsidered: GITHUB_REVIEW_AUDIT_REVIEWS_MAX,
      reviewsOmitted: 5,
      truncated: true,
    });
    expect(audit.truncated).toBe(true);
    expect(auditGitHubPullReviews([pull(1, [FULL], true)], CATALOG).truncated).toBe(true);

    const headings = Array.from(
      { length: GITHUB_REVIEW_AUDIT_LACKING_MAX + 3 },
      (_, i) => `Part ${String(i)}`,
    );
    const wide = candidate(templateSource("Wide", 1, headings));
    const body = `## Part 0\nx\n\n${published(wide, []).split("\n").at(-1) ?? ""}`;
    const verdict = auditGitHubReview(body, [
      { template: wide.template, revision: sourceRevision(wide.source) },
    ]);
    expect(verdict).toMatchObject({ status: "lacks", lackingTruncated: true });
    if (verdict.status === "lacks")
      expect(verdict.lacking).toHaveLength(GITHUB_REVIEW_AUDIT_LACKING_MAX);
  });
});

describe("review audit read operation", () => {
  const endpoints = githubConnectionEndpoints("https://github.com");
  const context: ManagedMcpInvocationContext = {
    invocationId: "audit-invocation",
    correlationId: "audit-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };

  function reply(body: unknown, status = 200, more = false): GitHubHttpReadResult {
    return { kind: "response", status, headers: new Headers(), body, more };
  }

  interface FixtureOptions {
    readonly failReviews?: boolean;
    readonly source?: string;
    readonly pulls?: number;
    readonly reviews?: (pull: number, page: number) => GitHubHttpReadResult;
    readonly foreignTarget?: () =>
      { readonly podHost: string; readonly linkHost: string } | undefined;
    readonly requests?: string[];
  }

  function defaultReviews(pull: number): GitHubHttpReadResult {
    return reply([{ id: 11, state: "COMMENTED", body: pull === 1 ? FULL : "No trailer here." }]);
  }

  function fixture(options: FixtureOptions = {}): {
    readonly observe: ReturnType<
      typeof vi.fn<(id: string, o: GitHubReviewAuditObservation) => void>
    >;
    readonly tool: ReturnType<typeof createGitHubReviewAuditTool<ManagedMcpInvocationContext>>;
  } {
    if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
    const source =
      options.source ?? templateSource("Change Review", 1, ["Summary", "Risks", "Decision"]);
    const pulls = Array.from({ length: options.pulls ?? 2 }, (_, index) => ({ number: index + 1 }));
    const reviews = options.reviews ?? defaultReviews;
    const observe = vi.fn<(id: string, o: GitHubReviewAuditObservation) => void>();
    const tool = createGitHubReviewAuditTool<ManagedMcpInvocationContext>({
      binding: () => ({
        endpoints,
        scope: createGitHubRepositoryScope([REPOSITORY], REPOSITORY.id, 1),
        accountId: 1,
      }),
      reviewTemplates: () => ({}),
      observe,
      ...(options.foreignTarget === undefined ? {} : { foreignTarget: options.foreignTarget }),
      request: (_binding, request) => {
        if (request.kind !== "rest") return Promise.resolve(reply([], 404));
        const { path } = request;
        options.requests?.push(path);
        if (path.endsWith("/commits")) return Promise.resolve(reply([{ sha: REVISION }]));
        if (path.endsWith("/review-templates"))
          return Promise.resolve(
            reply([
              { name: "change.md", path: ".github/review-templates/change.md", type: "file" },
            ]),
          );
        if (path.endsWith("/change.md"))
          return Promise.resolve(
            reply({
              type: "file",
              path: ".github/review-templates/change.md",
              encoding: "base64",
              content: Buffer.from(source).toString("base64"),
            }),
          );
        if (path.endsWith("/pulls")) return Promise.resolve(reply(pulls));
        if (options.failReviews === true) return Promise.resolve(reply({}, 500));
        const pull = Number(/\/pulls\/(\d+)\/reviews$/u.exec(path)?.[1]);
        return Promise.resolve(reviews(pull, Number(request.query.get("page") ?? "1")));
      },
    });
    return { observe, tool };
  }

  it("audits a page of pull requests and logs only counts", async () => {
    const { tool, observe } = fixture();
    const result = await tool.execute({}, context);
    expect(result.data).toMatchObject({
      operation: "github.review-audit",
      outcome: "succeeded",
      repository: "team/product",
      untrusted: true,
      totals: { pulls: 2, follows: 1, none: 1 },
      truncated: false,
    });
    expect(observe).toHaveBeenCalledExactlyOnceWith("audit-correlation", {
      outcome: "completed",
      pulls: 2,
      reviews: 2,
      follows: 1,
      lacks: 0,
      none: 1,
      templates: 1,
      truncated: false,
    });
    expect(JSON.stringify(observe.mock.calls)).not.toContain("Looks");
  });

  it("refuses closed when a read fails and when the repository is outside the scope", async () => {
    const failing = fixture({ failReviews: true });
    await expect(failing.tool.execute({}, context)).resolves.toMatchObject({
      isError: true,
      data: { outcome: "refused" },
    });
    expect(failing.observe).toHaveBeenCalledWith(
      "audit-correlation",
      expect.objectContaining({ outcome: "refused" }),
    );
    const { tool } = fixture();
    await expect(tool.execute({ repository: "other/place" }, context)).resolves.toMatchObject({
      data: { reason: "repository-outside-scope" },
    });
    // A malformed slug is an argument error, never a question about the Pod's scope.
    await expect(tool.execute({ repository: "../../x" }, context)).resolves.toMatchObject({
      data: { reason: "invalid-arguments" },
    });
    await expect(tool.execute({ page: 0 }, context)).resolves.toMatchObject({
      data: { reason: "invalid-arguments" },
    });
  });

  it("refuses every read, and requests nothing, while the turn links another GitHub host", async () => {
    const requests: string[] = [];
    const { tool, observe } = fixture({
      requests,
      foreignTarget: () => ({ podHost: "github.com", linkHost: "github.example.com" }),
    });
    await expect(tool.execute({}, context)).resolves.toMatchObject({
      isError: true,
      data: { outcome: "refused", reason: "repository-outside-scope" },
    });
    await expect(tool.execute({ since: "2026-01-01" }, context)).resolves.toMatchObject({
      data: { reason: "repository-outside-scope" },
    });
    expect(requests).toEqual([]);
    expect(observe).toHaveBeenCalledWith(
      "audit-correlation",
      expect.objectContaining({ outcome: "refused", reason: "repository-outside-scope" }),
    );
  });

  function commented(count: number, first = 1): readonly Record<string, unknown>[] {
    return Array.from({ length: count }, (_, index) => ({
      id: first + index,
      state: "COMMENTED",
      body: "No trailer here.",
    }));
  }

  it("audits the newest reviews of a pull request whose reviews span pages", async () => {
    const { tool } = fixture({
      pulls: 1,
      reviews: (_pull, page) =>
        page === 1
          ? reply(commented(100), 200, true)
          : reply([{ id: 500, state: "APPROVED", body: FULL }]),
    });
    const result = await tool.execute({}, context);
    expect(result.data).toMatchObject({
      totals: { pulls: 1, follows: 1, reviewsConsidered: 20, reviewsOmitted: 81 },
      pulls: [{ status: "follows" }],
    });
    // The newest review, on the second page, is among those audited.
    const [audited] = result.data.pulls as readonly { reviews: readonly { id: number }[] }[];
    expect(audited?.reviews.at(-1)).toMatchObject({ id: 500, status: "follows" });
  });

  it("stops after 300 reviews and marks the pull request truncated", async () => {
    const pages: number[] = [];
    const { tool } = fixture({
      pulls: 1,
      reviews: (_pull, page) => {
        pages.push(page);
        return reply(commented(100, page * 100), 200, true);
      },
    });
    const result = await tool.execute({}, context);
    // Review pages are small enough for the transport; 300 reviews is still where the read stops.
    expect(pages).toEqual(
      Array.from({ length: GITHUB_AUDIT_REVIEWS_PAGES_MAX }, (_, index) => index + 1),
    );
    expect(GITHUB_AUDIT_REVIEWS_PAGES_MAX * GITHUB_AUDIT_REVIEWS_PAGE_SIZE).toBe(300);
    expect(result.data).toMatchObject({ truncated: true, pulls: [{ truncated: true }] });
  });

  it("skips a pending review and marks a review of an unknown state as unread", async () => {
    const { tool } = fixture({
      pulls: 1,
      reviews: () =>
        reply([
          { id: 1, state: "PENDING", body: FULL },
          { id: 2, state: "SURPRISE", body: FULL },
          { id: 3, state: "COMMENTED", body: "No trailer here." },
        ]),
    });
    const result = await tool.execute({}, context);
    expect(result.data).toMatchObject({
      truncated: true,
      pulls: [
        {
          status: "none",
          reviewsConsidered: 1,
          truncated: true,
          reviews: [{ id: 3, state: "COMMENTED" }],
        },
      ],
    });
  });

  it("keeps the readable reviews of a page that holds a row that is not a review", async () => {
    const { tool } = fixture({
      pulls: 1,
      reviews: () => reply([null, 7, { id: 3, state: "COMMENTED", body: FULL }]),
    });
    const result = await tool.execute({}, context);
    expect(result.data).toMatchObject({
      truncated: true,
      pulls: [{ status: "follows", reviewsConsidered: 1, truncated: true }],
    });
  });

  it("reads a review without text as unread and an empty text as a review", async () => {
    const { tool } = fixture({
      pulls: 1,
      reviews: () =>
        reply([
          { id: 1, state: "APPROVED", body: null },
          { id: 2, state: "APPROVED", body: "" },
        ]),
    });
    const result = await tool.execute({}, context);
    expect(result.data).toMatchObject({
      truncated: true,
      pulls: [{ reviewsConsidered: 1, truncated: true, reviews: [{ id: 2, state: "APPROVED" }] }],
    });
  });

  it("records an audit its caller cancelled as aborted and a failure as internal", async () => {
    const controller = new AbortController();
    const cancelled = fixture({
      pulls: 1,
      reviews: () => {
        controller.abort();
        throw new DOMException("The read was cancelled.", "AbortError");
      },
    });
    await expect(
      cancelled.tool.execute({}, { ...context, signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    expect(cancelled.observe).toHaveBeenCalledExactlyOnceWith(
      "audit-correlation",
      expect.objectContaining({ outcome: "refused", reason: "aborted" }),
    );
    const failing = fixture({
      pulls: 1,
      reviews: () => {
        throw new TypeError("Defect in the reader.");
      },
    });
    await expect(failing.tool.execute({}, context)).rejects.toThrow("Defect");
    expect(failing.observe).toHaveBeenCalledExactlyOnceWith(
      "audit-correlation",
      expect.objectContaining({ outcome: "refused", reason: "internal" }),
    );
  });

  it("keeps every verdict within the result bound when section names alone would pass it", async () => {
    const headings = Array.from(
      { length: GITHUB_REVIEW_AUDIT_LACKING_MAX + 1 },
      (_, index) => `Section ${String(index)} ${"w".repeat(100)}`,
    );
    const source = templateSource("Change Review", 1, headings);
    const wide = candidate(source);
    const trailer = published(wide, []).split("\n").at(-1) ?? "";
    const { tool } = fixture({
      source,
      pulls: GITHUB_REVIEW_AUDIT_PULLS_MAX,
      reviews: () => reply([{ id: 7, state: "COMMENTED", body: trailer }]),
    });
    const result = await tool.execute({}, context);
    expect(Buffer.byteLength(JSON.stringify(result.data))).toBeLessThanOrEqual(60_000);
    expect(result.data).toMatchObject({
      detailOmitted: true,
      truncated: true,
      totals: { lacks: GITHUB_REVIEW_AUDIT_PULLS_MAX },
    });
    const first = (result.data.pulls as readonly Record<string, unknown>[])[0];
    expect(first).toMatchObject({ status: "lacks", lacking: [], lackingTruncated: true });
  });
});

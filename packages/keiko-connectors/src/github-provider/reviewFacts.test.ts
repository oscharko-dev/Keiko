import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { Lexer, type Token, type Tokens } from "marked";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { githubChatDeclarations } from "./chatCatalog.js";
import { GITHUB_REVIEW_AUDIT_DECLARATION } from "./reviewAuditTool.js";
import { GITHUB_REVIEW_SUMMARY_DECLARATION } from "./reviewSummaryTool.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import { readGitHubReviewFacts, renderGitHubReviewFacts } from "./reviewFacts.js";
import type { GitHubReviewToolSession } from "./reviewTools.js";
import {
  createGitHubReadProvider,
  type GitHubReadBinding,
  type GitHubHttpReadResult,
} from "./provider.js";
import type { GitHubReviewRead } from "./reviewPull.js";

const repository = { id: 8, owner: "team", name: "product" };
const head = "a".repeat(40);
const base = "b".repeat(40);
const pull = {
  repository,
  number: 2,
  snapshot: { head, base },
  authorId: 7,
  state: "open",
  merged: false,
  files: 2,
  additions: 17,
  deletions: 8,
  branch: "main",
  labels: [],
} as const;
const binding: GitHubReadBinding = {
  scope: createGitHubRepositoryScope([repository], repository.id, 1),
  accountId: 15,
  endpoints: {
    webUrl: "https://github.com",
    restUrl: "https://api.github.com",
    graphqlUrl: "https://api.github.com/graphql",
    deployment: "github-com",
  },
};

const upstreamPull = {
  number: 2,
  head: { sha: head },
  base: { sha: base, ref: "main" },
  user: { id: 7 },
  state: "open",
  merged: false,
  changed_files: 2,
  additions: 17,
  deletions: 8,
};

function reply(body: unknown, more = false): Promise<GitHubHttpReadResult> {
  return Promise.resolve({ kind: "response", status: 200, headers: new Headers(), body, more });
}

function upstream(readback: Readonly<Record<string, unknown>> = upstreamPull): GitHubReviewRead {
  return (operation) => {
    if (operation.kind === "review-threads")
      return reply({
        data: {
          node: {
            databaseId: 8,
            pullRequest: {
              reviewThreads: {
                nodes: [{ isResolved: true }, { isResolved: false }],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        },
      });
    if (operation.kind !== "rest") throw new Error("Unexpected anchor readback in summary");
    if (operation.path.endsWith("/files"))
      return operation.query.get("page") === "1"
        ? reply([{ filename: "client/one.ts" }], true)
        : reply([{ filename: "README.md" }]);
    if (operation.path.endsWith("/check-runs"))
      return reply({
        check_runs: [
          { id: 8, name: "Widget tests", status: "completed", conclusion: "failure" },
          { id: 9, name: "Browser tests", status: "queued", conclusion: null },
        ],
      });
    if (operation.path.endsWith("/status"))
      return reply({ statuses: [{ id: 10, context: "build", state: "success" }] });
    if (operation.path.endsWith("/reviews"))
      return reply([
        { commit_id: head, user: { id: 15 }, state: "CHANGES_REQUESTED", ...WRITER },
        { commit_id: head, user: { id: 15 }, state: "APPROVED", ...WRITER },
        { commit_id: head, user: { id: 15 }, state: "COMMENTED" },
        { commit_id: head, user: { id: 17 }, state: "DISMISSED" },
        { commit_id: base, user: { id: 16 }, state: "CHANGES_REQUESTED", ...WRITER },
        // Accounts GitHub does not show as a writer decide nothing, as in the review audit.
        { commit_id: head, user: { id: 18 }, state: "APPROVED", author_association: "NONE" },
        { commit_id: head, user: { id: 19, login: "ci[bot]" }, state: "APPROVED" },
      ]);
    if (operation.path.endsWith("/pulls/2")) return reply(readback);
    return reply({ id: 8, full_name: "team/product", node_id: "NODE_team_product" });
  };
}

function templateFile(index: number): { name: string; path: string; type: string } {
  const name = `review-${String(index).padStart(2, "0")}.md`;
  return { name, path: `.github/review-templates/${name}`, type: "file" };
}

function templateBody(index: number): string {
  return [
    "---",
    "keiko: github-review-template",
    `name: Team Review ${String(index)}`,
    "version: 1",
    "language: en",
    "summarySection: Summary",
    "---",
    "## Summary",
    "Describe the change.",
    "## Risks",
    "List only linked risks.",
  ].join("\n");
}

function templateRequests(
  count = 40,
  text = templateBody,
): { readonly request: GitHubReviewRead; readonly reads: number[] } {
  const directory = Array.from({ length: count }, (_, index) => templateFile(index));
  const reads: number[] = [];
  const facts = upstream();
  const request: GitHubReviewRead = (operation) => {
    if (operation.kind !== "rest") return facts(operation);
    if (operation.path.endsWith("/commits")) return reply([{ sha: base }]);
    if (operation.path.endsWith("/review-templates")) return reply(directory);
    const index = directory.findIndex(({ path }) => operation.path.endsWith(path));
    const file = directory[index];
    if (file === undefined) return facts(operation);
    reads.push(index);
    return reply({
      ...file,
      encoding: "base64",
      content: Buffer.from(text(index)).toString("base64"),
    });
  };
  return { request, reads };
}

it("reports capped template diagnostics without a continuation", async () => {
  const unknownKeys = Array.from(
    { length: 13 },
    (_, index) => `unknown${String(index)}: invalid`,
  ).join("\n");
  const { request, reads } = templateRequests(2, (index: number): string =>
    templateBody(index).replace("language: en", `language: en\n${unknownKeys}`),
  );
  const tool = createGitHubReadProvider({
    binding: () => binding,
    request: (_binding, operation) => request(operation),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
    reviewSnapshotOwner: (context: ManagedMcpInvocationContext) => context,
    reviewTemplates: () => ({}),
  })
    .tools()
    .find(({ name }) => name === "github.review-templates");
  if (tool === undefined) throw new Error("Missing GitHub template tool");
  const { data } = await tool.execute(
    { number: 2 },
    {
      invocationId: "malformed-templates",
      correlationId: "malformed-templates",
      signal: new AbortController().signal,
      beforeEffect: () => true,
    },
  );
  expect(reads).toHaveLength(2);
  expect(data).not.toHaveProperty("pageReference");
  expect(data).not.toHaveProperty("nextPage");
  expect(data).toMatchObject({ diagnosticsTruncated: true, truncated: false });
});

function reviewToolFixture(request: GitHubReviewRead): {
  readonly stage: ManagedMcpTool<ManagedMcpInvocationContext>;
  readonly list: ManagedMcpTool<ManagedMcpInvocationContext>;
} {
  const tools = createGitHubReadProvider({
    binding: () => binding,
    request: (_binding, operation) => request(operation),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
    reviewSnapshotOwner: (context: ManagedMcpInvocationContext) => context,
    reviewTemplates: () => ({}),
    reviewSession: () => ({
      stage: (draft): ReturnType<GitHubReviewToolSession["stage"]> => ({
        ...draft,
        id: "synthetic-draft",
      }),
      submit: vi.fn(),
      reply: vi.fn(),
    }),
  }).tools();
  const stage = tools.find(({ name }) => name === "github.stage-review");
  const list = tools.find(({ name }) => name === "github.review-templates");
  if (stage === undefined || list === undefined) throw new TypeError("GitHub tool unavailable");
  return { stage, list };
}

function reviewInvocation(): ManagedMcpInvocationContext {
  return {
    invocationId: "template-test",
    correlationId: "template-test",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
}

function stagingWithPatch(): {
  readonly staged: { comments: readonly unknown[] }[];
  readonly stage: ManagedMcpTool<ManagedMcpInvocationContext>;
} {
  const staged: { comments: readonly unknown[] }[] = [];
  const facts = upstream();
  const tools = createGitHubReadProvider({
    binding: () => binding,
    request: (_binding, operation) =>
      operation.kind === "rest" && operation.path.endsWith("/files")
        ? reply([{ filename: "README.md", patch: "@@ -1,2 +1,2 @@\n existing\n-removed\n+added" }])
        : facts(operation),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
    reviewSnapshotOwner: (context: ManagedMcpInvocationContext) => context,
    reviewTemplates: () => ({}),
    reviewSession: () => ({
      stage: (draft): ReturnType<GitHubReviewToolSession["stage"]> => {
        staged.push(draft);
        return { ...draft, id: "synthetic-draft" };
      },
      submit: vi.fn(),
      reply: vi.fn(),
    }),
  }).tools();
  const stage = tools.find(({ name }) => name === "github.stage-review");
  if (stage === undefined) throw new TypeError("GitHub tool unavailable");
  return { staged, stage };
}

it.each([
  ["RIGHT", undefined, "RIGHT"],
  ["LEFT", undefined, "LEFT"],
  ["RIGHT", "LEFT", "LEFT"],
] as const)(
  "never turns a range on the %s side with start side %s into a single-line comment",
  async (side, startSide, expected) => {
    const { staged, stage } = stagingWithPatch();
    const comment = {
      path: "README.md",
      line: 2,
      side,
      body: "Please clarify.",
      startLine: 1,
      ...(startSide === undefined ? {} : { startSide }),
    };
    await expect(
      stage.execute(
        { number: 2, summary: "Change summary", comments: [comment] },
        reviewInvocation(),
      ),
    ).resolves.toMatchObject({ data: { outcome: "staged" } });
    expect(staged[0]?.comments).toEqual([
      {
        path: "README.md",
        line: 2,
        side,
        body: "Please clarify.",
        startLine: 1,
        startSide: expected,
      },
    ]);
  },
);

it.each([undefined, "RIGHT"] as const)(
  "stages a start line equal to the line (start side %s) as a single-line comment",
  async (startSide) => {
    const { staged, stage } = stagingWithPatch();
    const comment = {
      path: "README.md",
      line: 2,
      side: "RIGHT",
      body: "Please clarify.",
      startLine: 2,
      ...(startSide === undefined ? {} : { startSide }),
    };
    await expect(
      stage.execute(
        { number: 2, summary: "Change summary", comments: [comment] },
        reviewInvocation(),
      ),
    ).resolves.toMatchObject({ data: { outcome: "staged" } });
    expect(staged[0]?.comments).toEqual([
      { path: "README.md", line: 2, side: "RIGHT", body: "Please clarify." },
    ]);
  },
);

it("stages only a named template offered for that turn", async () => {
  const { request, reads } = templateRequests();
  const { stage, list } = reviewToolFixture(request);
  const invocation = reviewInvocation();
  const args = { number: 2, summary: "Change summary", template: "Team Review 25" };
  const result = await list.execute({ number: args.number, template: args.template }, invocation);
  expect(result.data).toMatchObject({
    templates: [
      {
        name: args.template,
        commit: base,
        sections: [{ heading: "Summary" }, { heading: "Risks" }],
      },
    ],
  });
  expect(result.data).not.toHaveProperty("nextPage");
  await expect(stage.execute(args, { ...invocation })).resolves.toMatchObject({
    data: { outcome: "refused", reason: "template-not-selected" },
  });
  await expect(stage.execute(args, invocation)).resolves.toMatchObject({
    data: { outcome: "staged", findings: [{ kind: "empty", heading: "Risks" }] },
  });
  expect(reads).toHaveLength(80);
});

it("lists template names without attaching guidance and expires legacy page requests", async () => {
  const { request, reads } = templateRequests();
  const { list } = reviewToolFixture(request);
  const invocation = reviewInvocation();
  const { data } = await list.execute({ number: 2 }, invocation);
  expect(data.templateCount).toBe(40);
  expect(data).toHaveProperty(
    "templates",
    expect.arrayContaining([
      expect.objectContaining({ name: "Team Review 25", sections: [], commit: base }),
    ]),
  );
  expect(data).not.toHaveProperty("nextPage");
  await expect(list.execute({ number: 2, page: 2 }, invocation)).resolves.toMatchObject({
    data: { reason: "review-page-expired" },
  });
  expect(reads).toHaveLength(40);
});

it("adds a closed template refusal to the draft even when the model never asks about templates", async () => {
  const { request } = templateRequests(1, () =>
    templateBody(0).replace("version: 1", "version: invalid"),
  );
  const { stage } = reviewToolFixture(request);
  const { data } = await stage.execute(
    { number: 2, summary: "Change summary." },
    reviewInvocation(),
  );
  expect(data).toMatchObject({ outcome: "staged", findings: [] });
  expect(data.body).toEqual(expect.stringContaining("\n\nNo template applied: invalid-value\n\n"));
  expect(data.body).toEqual(expect.stringContaining("Template none"));
  expect(data.body).not.toEqual(expect.stringContaining("version: invalid"));
});

it("keeps a summary card's facts across turns and expires its page when the head moves", async () => {
  type Context = ManagedMcpInvocationContext & { readonly pageReference?: string };
  const initial: Context = {
    invocationId: "summary-test",
    correlationId: "summary-test",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
  let sha = head;
  const filenames = Array.from({ length: 21 }, (_, index) => ({
    filename: `src/file-${String(index)}.ts`,
  }));
  const request = vi.fn<GitHubReviewRead>((operation) => {
    if (operation.kind === "rest" && operation.path.endsWith("/files")) return reply(filenames);
    return upstream({ ...upstreamPull, head: { sha }, changed_files: filenames.length })(operation);
  });
  const summary = createGitHubReadProvider<Context>({
    binding: () => binding,
    request: (_binding, operation) => request(operation),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
    reviewSnapshotOwner: (context) => context,
    reviewPageReference: (context) => context.pageReference,
    recordReviewFacts: vi.fn(),
  })
    .tools()
    .find(({ name }) => name === "github.review-summary");
  if (summary === undefined) throw new TypeError("GitHub summary unavailable");
  const first = await summary.execute({ number: 2 }, initial);
  const pageReference = first.data.pageReference;
  if (typeof pageReference !== "string") throw new TypeError("Missing summary continuation");
  const next = { ...initial, pageReference, invocationId: "summary-follow-up" };
  await expect(summary.execute({ number: 2, page: 2 }, next)).resolves.toMatchObject({
    data: { outcome: "succeeded", revision: head, summaryPage: 2 },
  });
  const fileReads = request.mock.calls.filter(
    ([operation]) => operation.kind === "rest" && operation.path.endsWith("/files"),
  );
  expect(fileReads).toHaveLength(1);
  sha = "c".repeat(40);
  await expect(summary.execute({ number: 2, page: 2 }, next)).resolves.toMatchObject({
    data: { reason: "review-page-expired" },
  });
});

type SummaryContext = ManagedMcpInvocationContext & { readonly pageReference?: string };

it("keeps every evidence link reachable across budget-limited summary pages", async () => {
  const endpoints = githubConnectionEndpoints(
    `https://enterprise.fixture.invalid/${"x".repeat(1970)}`,
  );
  if (endpoints === undefined) throw new Error("Expected a valid enterprise context path");
  const filenames = Array.from({ length: 21 }, (_, index) => ({
    filename: `${String(index)}${"\x60".repeat(248)}/file.ts`,
  }));
  const read: GitHubReviewRead = (operation) =>
    operation.kind === "rest" && operation.path.endsWith("/files")
      ? reply(filenames)
      : upstream({ ...upstreamPull, changed_files: filenames.length })(operation);
  const summary = createGitHubReadProvider<SummaryContext>({
    binding: () => ({ ...binding, endpoints }),
    request: (_binding, operation) => read(operation),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
    reviewSnapshotOwner: (context) => context,
    reviewPageReference: (context) => context.pageReference,
    recordReviewFacts: vi.fn(),
  })
    .tools()
    .find(({ name }) => name === "github.review-summary");
  if (summary === undefined) throw new Error("Expected a GitHub summary tool");
  const facts = await readGitHubReviewFacts(
    read,
    { ...binding, endpoints },
    {
      ...pull,
      files: filenames.length,
    },
  );
  if ("reason" in facts) throw new Error("Expected available GitHub facts");
  expect(facts.evidence).toHaveLength(24);
  expect(await followBudgetLimitedSummary(summary, facts.evidence.length)).toEqual(facts.evidence);
});

async function followBudgetLimitedSummary(
  summary: ManagedMcpTool<SummaryContext>,
  expectedLinks: number,
): Promise<readonly unknown[]> {
  let context: SummaryContext = {
    invocationId: "summary-budget",
    correlationId: "summary-budget",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
  const recovered: unknown[] = [];
  for (let page = 1; page <= expectedLinks; page += 1) {
    const { data } = await summary.execute(
      { number: 2, page, language: page === 1 ? "en" : "de" },
      context,
    );
    expect(data).toMatchObject({
      outcome: "succeeded",
      summaryPage: page,
      factCounts: { files: 21, additions: 17, deletions: 8, areas: 21 },
      evidenceCount: expectedLinks,
    });
    expect(data.factBlock).toContain("21");
    expect(Buffer.byteLength(JSON.stringify(data))).toBeLessThanOrEqual(
      summary.descriptor.bounds.maxResultBytes,
    );
    if (!Array.isArray(data.evidence)) throw new TypeError("Expected an evidence list");
    const evidence: readonly unknown[] = data.evidence;
    expect(evidence.length).toBeGreaterThan(0);
    recovered.push(...evidence);
    if (data.nextPage === undefined) return recovered;
    expect(data.nextPage).toBe(page + 1);
    if (typeof data.pageReference !== "string") throw new TypeError("Expected a continuation");
    context = {
      ...context,
      invocationId: `summary-budget-${String(page + 1)}`,
      pageReference: data.pageReference,
    };
  }
  throw new Error("Summary continuation failed to end");
}

it("lets the Chat read umbrella wait as long as the slowest read it runs", () => {
  const umbrella = githubChatDeclarations().find(({ name }) => name === "github.read");
  const slowest = Math.max(
    ...[GITHUB_REVIEW_AUDIT_DECLARATION, GITHUB_REVIEW_SUMMARY_DECLARATION].map(
      ({ descriptor }) => descriptor.bounds.maxDurationMs,
    ),
  );
  expect(slowest).toBeGreaterThan(30_000);
  expect(umbrella?.descriptor.bounds.maxDurationMs).toBeGreaterThanOrEqual(slowest);
});

describe("GitHub review summary title", () => {
  const context: SummaryContext = {
    invocationId: "summary-title",
    correlationId: "summary-title",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };

  function summaryTool(
    readback: Readonly<Record<string, unknown>>,
    exposesCredential?: (text: string) => boolean,
  ): ManagedMcpTool<SummaryContext> {
    const facts = upstream({ ...upstreamPull, ...readback });
    const tool = createGitHubReadProvider<SummaryContext>({
      binding: () => binding,
      request: async (_binding, operation) => {
        const result = await facts(operation);
        return exposesCredential === undefined || result.kind !== "response"
          ? result
          : { ...result, exposesCredential };
      },
      maxTextBytes: () => 8192,
      activity: { recordRead: vi.fn() },
      recordReviewFacts: vi.fn(),
    })
      .tools()
      .find(({ name }) => name === "github.review-summary");
    if (tool === undefined) throw new TypeError("GitHub summary unavailable");
    return tool;
  }

  it("names the pull request's title as untrusted author text beside the facts", async () => {
    const tool = summaryTool({
      title: "Widget <!-- keep this away -->retry",
      author_association: "CONTRIBUTOR",
    });
    const result = await tool.execute({ number: 2 }, context);
    expect(result.data).toMatchObject({
      outcome: "succeeded",
      title: "Widget retry",
      authorAssociation: "CONTRIBUTOR",
      untrusted: true,
    });
    expect(JSON.stringify(result.data)).not.toContain("keep this away");
  });

  it("leaves the title out when GitHub sent none or it repeats the connection's credential", async () => {
    const connectionValue = "lab-connection-value-4617";
    const untitled = await summaryTool({}).execute({ number: 2 }, context);
    const reflected = await summaryTool({ title: `Rotate ${connectionValue}` }, (text) =>
      text.includes(connectionValue),
    ).execute({ number: 2 }, context);
    for (const result of [untitled, reflected]) {
      expect(result.data).toMatchObject({ outcome: "succeeded", revision: head });
      expect(result.data).not.toHaveProperty("title");
      expect(result.data).not.toHaveProperty("untrusted");
    }
    expect(JSON.stringify(reflected.data)).not.toContain(connectionValue);
  });
});

const WRITER = { author_association: "MEMBER" } as const;

describe("GitHub review facts", () => {
  it("joins every GitHub fact source and renders the same result from the same head", async () => {
    const request = vi.fn(upstream());
    const facts = await readGitHubReviewFacts(request, binding, pull);
    expect(facts).toMatchObject({
      fileCount: 2,
      additions: 17,
      deletions: 8,
      areas: [
        { name: "client", files: 1 },
        { name: "", files: 1 },
      ],
      checkCounts: { passed: 1, failed: 1, pending: 1, skipped: 0, unknown: 0 },
      threads: { open: 1, resolved: 1 },
      decisions: { approved: 1, changesRequested: 0 },
    });
    expect(facts).toEqual(await readGitHubReviewFacts(upstream(), binding, pull));
    if ("reason" in facts) throw new Error("Fact block unavailable");
    expect(renderGitHubReviewFacts(facts, "en")).toContain("Checks are failing");
    expect(renderGitHubReviewFacts(facts, "de")).toContain("Prüfungen sind fehlgeschlagen");
  });

  it("names decisions on earlier revisions instead of dropping them", async () => {
    const facts = await readGitHubReviewFacts(upstream(), binding, pull);
    expect(facts).toMatchObject({
      decisions: {
        approved: 1,
        changesRequested: 0,
        approvedEarlier: 0,
        changesRequestedEarlier: 1,
      },
    });
    if ("reason" in facts) throw new Error("Fact block unavailable");
    expect(renderGitHubReviewFacts(facts, "en")).toContain(
      "On an earlier revision, not counted above: approvals 0, requests for changes 1.",
    );
    expect(renderGitHubReviewFacts(facts, "de")).toContain("Für einen früheren Stand");
    expect(renderGitHubReviewFacts(facts, "en")).toContain(
      "At a glance: failing checks 1, approvals on this revision 1, open review conversations 1.",
    );
    expect(renderGitHubReviewFacts(facts, "en")).not.toContain("Changed since the same reviewer");
  });

  describe("decisions by accounts GitHub does not show as a writer", () => {
    function withReviews(reviews: readonly unknown[]): GitHubReviewRead {
      return (operation) =>
        operation.kind === "rest" && operation.path.endsWith("/reviews")
          ? reply(reviews)
          : upstream()(operation);
    }

    it("counts a non-writer change request on this revision apart and says so", async () => {
      const facts = await readGitHubReviewFacts(
        withReviews([
          { commit_id: head, user: { id: 15 }, state: "APPROVED", ...WRITER },
          {
            commit_id: head,
            user: { id: 20 },
            state: "CHANGES_REQUESTED",
            author_association: "CONTRIBUTOR",
          },
          { commit_id: head, user: { id: 21 }, state: "APPROVED", author_association: "NONE" },
        ]),
        binding,
        pull,
      );
      if ("reason" in facts) throw new Error("Fact block unavailable");
      expect(facts.decisions).toMatchObject({
        approved: 1,
        changesRequested: 0,
        outsideApproved: 1,
        outsideChangesRequested: 1,
      });
      expect(renderGitHubReviewFacts(facts, "en")).toContain(
        "Not counted above, by accounts GitHub does not show as a writer: approvals 1, requests for changes 1.",
      );
      expect(renderGitHubReviewFacts(facts, "de")).toContain("Oben nicht mitgezählt");
    });

    it("leaves the writers' counts and text unchanged and adds no line without such accounts", async () => {
      const facts = await readGitHubReviewFacts(
        withReviews([
          { commit_id: head, user: { id: 15 }, state: "CHANGES_REQUESTED", ...WRITER },
          {
            commit_id: base,
            user: { id: 20 },
            state: "CHANGES_REQUESTED",
            author_association: "CONTRIBUTOR",
          },
        ]),
        binding,
        pull,
      );
      if ("reason" in facts) throw new Error("Fact block unavailable");
      expect(facts.decisions).toMatchObject({
        approved: 0,
        changesRequested: 1,
        outsideApproved: 0,
        outsideChangesRequested: 0,
      });
      expect(renderGitHubReviewFacts(facts, "en")).not.toContain("does not show as a writer");
      expect(renderGitHubReviewFacts(facts, "de")).not.toContain("Oben nicht mitgezählt");
    });
  });

  describe("changes since the viewing person's last review", () => {
    const earlier = "c".repeat(40);
    function withReview(
      reviews: readonly unknown[],
      compare: (page: number) => Promise<GitHubHttpReadResult>,
    ): GitHubReviewRead {
      return (operation) => {
        if (operation.kind === "rest" && operation.path.endsWith("/reviews")) return reply(reviews);
        if (operation.kind === "rest" && operation.path.includes("/compare/"))
          return compare(Number(operation.query.get("page")));
        return upstream()(operation);
      };
    }
    const mine = { commit_id: earlier, user: { id: 15 }, state: "APPROVED" };
    const names = (from: number, count: number): { filename: string }[] =>
      Array.from({ length: count }, (_, index) => ({ filename: `f${String(from + index)}.ts` }));

    it("counts commits and files since that review in both languages", async () => {
      const read = vi.fn(
        withReview([mine], () => reply({ total_commits: 3, behind_by: 0, files: names(0, 4) })),
      );
      const facts = await readGitHubReviewFacts(read, binding, pull);
      if ("reason" in facts) throw new Error("Fact block unavailable");
      expect(facts.sinceReview).toEqual({
        commit: earlier,
        delta: { commits: 3, files: 4, filesAtLeast: false, rewritten: false },
      });
      expect(renderGitHubReviewFacts(facts, "en")).toContain(
        "Changed since the same reviewer's previous review at commit ccccccc: commits 3, files 4.",
      );
      expect(renderGitHubReviewFacts(facts, "de")).toContain("Commits 3, Dateien 4.");
      const compare = read.mock.calls
        .map(([operation]) => operation)
        .filter((operation) => operation.kind === "rest" && operation.path.includes("/compare/"));
      expect(compare).toHaveLength(1);
    });

    it("does not move the baseline for a comment-only row with no line comment of its own", async () => {
      const middle = "e".repeat(40);
      const lineComment = { commit_id: middle, user: { id: 15 }, state: "COMMENTED", body: "" };
      const read = vi.fn(
        withReview([mine, lineComment], () =>
          reply({ total_commits: 3, behind_by: 0, files: names(0, 4) }),
        ),
      );
      const facts = await readGitHubReviewFacts(read, binding, pull);
      if ("reason" in facts) throw new Error("Fact block unavailable");
      expect(facts.sinceReview?.commit).toBe(earlier);
      // A review with a text of its own is a review of the whole and does move it.
      const written = { ...lineComment, body: "Overall this looks fine." };
      const moved = await readGitHubReviewFacts(
        withReview([mine, written], () =>
          reply({ total_commits: 1, behind_by: 0, files: names(0, 1) }),
        ),
        binding,
        pull,
      );
      if ("reason" in moved) throw new Error("Fact block unavailable");
      expect(moved.sinceReview?.commit).toBe(middle);
    });

    it("moves the baseline for line comments of a Comment review or a single comment, not for replies", async () => {
      const middle = "e".repeat(40);
      const bare = { id: 77, commit_id: middle, user: { id: 15 }, state: "COMMENTED", body: "" };
      const since = async (comments: readonly unknown[]): Promise<string | undefined> => {
        const read: GitHubReviewRead = (operation) =>
          operation.kind === "rest" && operation.path.endsWith("/comments")
            ? reply(comments)
            : withReview([mine, bare], () =>
                reply({ total_commits: 3, behind_by: 0, files: names(0, 4) }),
              )(operation);
        const facts = await readGitHubReviewFacts(read, binding, pull);
        if ("reason" in facts) throw new Error("Fact block unavailable");
        return facts.sinceReview?.commit;
      };
      // A "Comment" review of several line comments, and a one-off "Add single comment": GitHub
      // records both as a comment-only review holding top-level line comments.
      await expect(
        since([
          { id: 1, pull_request_review_id: 77 },
          { id: 3, pull_request_review_id: 77 },
        ]),
      ).resolves.toBe(middle);
      await expect(since([{ id: 1, pull_request_review_id: 77 }])).resolves.toBe(middle);
      await expect(since([{ id: 2, pull_request_review_id: 77, in_reply_to_id: 1 }])).resolves.toBe(
        earlier,
      );
      // A line comment under another review does not classify this one.
      await expect(since([{ id: 4, pull_request_review_id: 78 }])).resolves.toBe(earlier);
      await expect(since([])).resolves.toBe(earlier);
    });

    it("shows nothing without an earlier review, for a pending one, or one on the head", async () => {
      for (const reviews of [
        [],
        [{ ...mine, state: "PENDING" }],
        [mine, { commit_id: head, user: { id: 15 }, state: "COMMENTED", body: "Looks fine." }],
        [{ ...mine, user: { id: 99 } }],
      ]) {
        const read = vi.fn(withReview(reviews, () => reply({ total_commits: 1, files: [] })));
        const facts = await readGitHubReviewFacts(read, binding, pull);
        if ("reason" in facts) throw new Error("Fact block unavailable");
        expect(facts).not.toHaveProperty("sinceReview");
        expect(
          read.mock.calls.some(
            ([operation]) => operation.kind === "rest" && operation.path.includes("/compare/"),
          ),
        ).toBe(false);
      }
    });

    it("reports a lower bound at GitHub's file cap from one read of one commit", async () => {
      const read = vi.fn(
        withReview([mine], () => reply({ total_commits: 9, behind_by: 0, files: names(0, 300) })),
      );
      const facts = await readGitHubReviewFacts(read, binding, pull);
      if ("reason" in facts) throw new Error("Fact block unavailable");
      expect(facts.sinceReview?.delta).toMatchObject({ files: 300, filesAtLeast: true });
      expect(renderGitHubReviewFacts(facts, "en")).toContain("files at least 300.");
      const compare = read.mock.calls
        .map(([operation]) => operation)
        .filter((operation) => operation.kind === "rest" && operation.path.includes("/compare/"));
      expect(compare).toHaveLength(1);
      expect(compare[0]).toMatchObject({ kind: "rest" });
      expect(compare[0]?.kind === "rest" && compare[0].query.get("per_page")).toBe("1");
    });

    it("says a change over the response cap is too large to count, never a smaller change", async () => {
      const cut = (): Promise<GitHubHttpReadResult> =>
        Promise.resolve({
          kind: "response",
          status: 200,
          headers: new Headers(),
          body: undefined,
          truncated: true,
        });
      const facts = await readGitHubReviewFacts(withReview([mine], cut), binding, pull);
      if ("reason" in facts) throw new Error("Fact block unavailable");
      expect(facts.sinceReview).toEqual({
        commit: earlier,
        delta: { rewritten: false, tooLarge: true },
      });
      expect(renderGitHubReviewFacts(facts, "en")).toContain("the change is too large to count");
      expect(renderGitHubReviewFacts(facts, "de")).toContain("zu groß");
      expect(renderGitHubReviewFacts(facts, "en")).not.toContain("could not be read");
    });

    it("names a rewritten history and an unreadable comparison", async () => {
      const rewritten = await readGitHubReviewFacts(
        withReview([mine], () => reply({ total_commits: 2, behind_by: 1, files: names(0, 1) })),
        binding,
        pull,
      );
      if ("reason" in rewritten) throw new Error("Fact block unavailable");
      // GitHub lists nothing of what was removed: no count is given, the gone commits are named.
      expect(rewritten.sinceReview?.delta).toEqual({ rewritten: true, behindBy: 1 });
      expect(renderGitHubReviewFacts(rewritten, "en")).toContain(
        "History was rewritten since the same reviewer's previous review at commit ccccccc: no count of changes is given, reviewed commits no longer on the branch 1.",
      );
      expect(renderGitHubReviewFacts(rewritten, "en")).not.toContain("commits 2");
      expect(renderGitHubReviewFacts(rewritten, "de")).toContain("Der Verlauf wurde");
      const dropped = await readGitHubReviewFacts(
        withReview([mine], () => reply({ total_commits: 0, behind_by: 5, files: [] })),
        binding,
        pull,
      );
      if ("reason" in dropped) throw new Error("Fact block unavailable");
      expect(renderGitHubReviewFacts(dropped, "en")).not.toContain("commits 0");
      const hostile = await readGitHubReviewFacts(
        withReview([mine], () => reply({ total_commits: "many", files: "none" })),
        binding,
        pull,
      );
      if ("reason" in hostile) throw new Error("Fact block unavailable");
      expect(hostile.sinceReview).toEqual({ commit: earlier });
      expect(renderGitHubReviewFacts(hostile, "en")).toContain("could not be read");
    });
  });

  it("refuses facts if the pull request head moved while reading", async () => {
    const reader = upstream({ ...upstreamPull, head: { sha: "e".repeat(40) } });
    await expect(readGitHubReviewFacts(reader, binding, pull)).resolves.toEqual({
      reason: "pull-request-changed",
    });
  });

  it("keeps hostile folder names literal and excludes non-addressable checks from evidence", async () => {
    const names = ["@acme", "[x](y)", "*a*", "x`y"];
    const read: GitHubReviewRead = (operation) => {
      if (operation.kind === "rest" && operation.path.endsWith("/files"))
        return reply(names.map((name) => ({ filename: `${name}/README.md` })));
      if (operation.kind === "rest" && operation.path.endsWith("/check-runs"))
        return reply({ check_runs: [{ name: "CI", status: "queued" }] });
      return upstream({ ...upstreamPull, changed_files: names.length })(operation);
    };
    const facts = await readGitHubReviewFacts(read, binding, { ...pull, files: names.length });
    if ("reason" in facts) throw new Error("Fact block unavailable");
    const tokens = Lexer.lexInline(renderGitHubReviewFacts(facts, "en"), { gfm: true });
    expect(
      tokens
        .filter((token: Token): token is Tokens.Codespan => token.type === "codespan")
        .map(({ text }) => text)
        .sort(),
    ).toEqual([...names].sort());
    expect(tokens.map(({ type }) => type)).not.toContain("link");
    expect(facts.checkCounts?.pending).toBe(1);
    expect(facts.evidence.some(({ id }) => id.startsWith("run-"))).toBe(false);
  });

  it.each([
    ["skipped", "Checks were skipped or neutral", { skipped: 1, unknown: 0 }],
    ["neutral", "Checks were skipped or neutral", { skipped: 1, unknown: 0 }],
    ["unrecognized", "Check result unavailable", { skipped: 0, unknown: 1 }],
  ] as const)(
    "distinguishes a reported %s check from a successful one",
    async (conclusion, text, counts) => {
      const read: GitHubReviewRead = (operation) => {
        if (operation.kind === "rest" && operation.path.endsWith("/check-runs"))
          return reply({
            check_runs: [{ id: 32, name: "Check", status: "completed", conclusion }],
          });
        if (operation.kind === "rest" && operation.path.endsWith("/status"))
          return reply({ statuses: [] });
        return upstream()(operation);
      };
      const facts = await readGitHubReviewFacts(read, binding, pull);
      if ("reason" in facts) throw new Error("Fact block unavailable");
      expect(facts.checkCounts).toMatchObject({ ...counts, passed: 0, failed: 0, pending: 0 });
      expect(renderGitHubReviewFacts(facts, "en")).toContain(text);
    },
  );

  it("counts a check run and its mirrored commit status once, keeping equal names on different targets", async () => {
    const target = "https://ci.example.test/pipeline/42";
    const fallback = upstream();
    const read: GitHubReviewRead = (operation) => {
      if (operation.kind === "rest" && operation.path.endsWith("/check-runs"))
        return reply({
          check_runs: [
            {
              id: 21,
              name: "Build",
              status: "completed",
              conclusion: "failure",
              details_url: target,
            },
          ],
        });
      if (operation.kind === "rest" && operation.path.endsWith("/status"))
        return reply({
          statuses: [
            { id: 34, context: "Build", state: "pending", target_url: target },
            { id: 35, context: "Build", state: "success", target_url: target + "/second" },
          ],
        });
      return fallback(operation);
    };
    const facts = await readGitHubReviewFacts(read, binding, pull);
    expect(facts).toMatchObject({ checkCounts: { passed: 1, failed: 1, pending: 0 } });
    if ("reason" in facts) throw new Error("Expected review facts");
    expect(facts.evidence.map(({ id }) => id)).toEqual(
      expect.arrayContaining(["run-21", "status-35"]),
    );
    expect(facts.evidence.map(({ id }) => id)).not.toContain("status-34");
  });

  it("renders a lower bound for unfinished review threads in both languages", () => {
    const facts = {
      url: "https://github.com/team/product/pull/2",
      head,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      areas: [],
      checkCounts: null,
      threads: null,
      decisions: null,
      evidence: [],
      gaps: { threads: "page-limit" },
      partial: [{ source: "threads", readCount: 50 }],
    } as const;
    expect(renderGitHubReviewFacts(facts, "en")).toContain(
      "Review conversations: unavailable. At least 50 threads.",
    );
    expect(renderGitHubReviewFacts(facts, "de")).toContain(
      "Review-Diskussionen: nicht verfügbar. Mindestens 50 Diskussionen gelesen.",
    );
  });

  it("caps an indefinitely paginated source and preserves distinct closed failures", async () => {
    let active = 0;
    let largest = 0;
    let checks = 0;
    const read: GitHubReviewRead = async (operation) => {
      active += 1;
      largest = Math.max(largest, active);
      await Promise.resolve();
      active -= 1;
      if (operation.kind === "rest" && operation.path.endsWith("/check-runs")) {
        checks += 1;
        return reply({ check_runs: [{ id: checks }] }, true);
      }
      if (operation.kind === "rest" && operation.path.endsWith("/status"))
        return { kind: "response", status: 403, headers: new Headers(), body: {} };
      return upstream()(operation);
    };
    const facts = await readGitHubReviewFacts(read, binding, pull);
    expect(facts).toMatchObject({
      checkCounts: null,
      gaps: { runs: "page-limit", statuses: "access-forbidden" },
      partial: [{ source: "runs", readCount: 10 }],
    });
    if ("reason" in facts) throw new Error("Expected partial review facts");
    expect(renderGitHubReviewFacts(facts, "en")).toContain(
      "Check result unavailable. At least 10 check runs. GitHub has additional results.",
    );
    expect(checks).toBe(10);
    expect(largest).toBe(1);
  });
});

import { Buffer } from "node:buffer";
import { describe, expect, it, vi } from "vitest";
import { Lexer, type Token, type Tokens } from "marked";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpTool,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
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

function upstream(readback = upstreamPull): GitHubReviewRead {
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
        { commit_id: head, user: { id: 15 }, state: "CHANGES_REQUESTED" },
        { commit_id: head, user: { id: 15 }, state: "APPROVED" },
        { commit_id: head, user: { id: 15 }, state: "COMMENTED" },
        { commit_id: head, user: { id: 17 }, state: "DISMISSED" },
        { commit_id: base, user: { id: 16 }, state: "CHANGES_REQUESTED" },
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
  count = 60,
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

it("keeps capped diagnostics separate from a real template continuation", async () => {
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

it("stages only an offered template and makes the 60-file search explicitly pageable", async () => {
  const { request, reads } = templateRequests();
  const invocation: ManagedMcpInvocationContext = {
    invocationId: "template-test",
    correlationId: "template-test",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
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
  const args = { number: 2, summary: "Change summary", template: "Team Review 25" };
  await expect(stage.execute({ ...args, template: "Unknown" }, invocation)).resolves.toMatchObject({
    data: { outcome: "refused", reason: "template-not-selected", nextPage: 1 },
  });
  expect(reads).toHaveLength(0);
  const query = { number: args.number, template: args.template };
  await expect(list.execute(query, invocation)).resolves.toMatchObject({
    data: { templates: [], nextPage: 2 },
  });
  expect(reads).toHaveLength(20);
  await expect(list.execute({ ...query, page: 2 }, invocation)).resolves.toMatchObject({
    data: { templates: [{ name: args.template, commit: base }] },
  });
  expect(reads).toHaveLength(40);
  await expect(stage.execute(args, { ...invocation })).resolves.toMatchObject({
    data: { outcome: "refused", reason: "template-not-selected" },
  });
  await expect(stage.execute(args, invocation)).resolves.toMatchObject({
    data: { outcome: "staged", findings: [{ kind: "empty", heading: "Risks" }] },
  });
  expect(reads).toHaveLength(40);
});

it("continues a template card in a new turn at the pinned repository and revision", async () => {
  const { request, reads } = templateRequests();
  type Context = ManagedMcpInvocationContext & { readonly pageReference?: string };
  const initial: Context = {
    invocationId: "template-test",
    correlationId: "template-test",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
  let generation = binding.scope.generation;
  let reviewScope = "fixture-pod:1";
  const templates = createGitHubReadProvider<Context>({
    binding: () => ({ ...binding, reviewScope, scope: { ...binding.scope, generation } }),
    request: (_binding, operation) => request(operation),
    maxTextBytes: () => 2048,
    activity: { recordRead: vi.fn() },
    reviewSnapshotOwner: (context) => context,
    reviewPageReference: (context) => context.pageReference,
    reviewTemplates: () => ({}),
  })
    .tools()
    .find(({ name }) => name === "github.review-templates");
  if (templates === undefined) throw new TypeError("GitHub template read unavailable");
  const args = { number: 2, template: "Team Review 25" };
  const first = await templates.execute(args, initial);
  const pageReference = first.data.pageReference;
  if (typeof pageReference !== "string") throw new TypeError("Missing card continuation");
  const next = { ...args, page: 2 };
  const followed = { ...initial, pageReference, invocationId: "template-follow-up" };
  await expect(templates.execute(next, followed)).resolves.toMatchObject({
    data: { templates: [{ name: args.template, commit: base }] },
  });
  expect(reads).toHaveLength(40);
  reviewScope = "other-fixture-pod:1";
  await expect(templates.execute(next, followed)).resolves.toMatchObject({
    data: { reason: "review-page-expired" },
  });
  reviewScope = "fixture-pod:1";
  generation += 1;
  await expect(templates.execute(next, followed)).resolves.toMatchObject({
    data: { reason: "review-page-expired" },
  });
  expect(reads).toHaveLength(40);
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
      "Keiko read 10 check runs. GitHub has additional results.",
    );
    expect(checks).toBe(10);
    expect(largest).toBe(1);
  });
});

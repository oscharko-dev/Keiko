import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { describe, expect, it, vi } from "vitest";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import type { GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import type { GitHubAuditPull, GitHubAuditReview } from "./reviewAudit.js";
import {
  listedPull,
  listedPullMatches,
  mergedDecision,
  parseAuditDate,
  parseAuditWindow,
} from "./reviewAuditWindow.js";
import {
  GITHUB_AUDIT_WINDOW_PULLS_PER_CALL,
  GITHUB_AUDIT_WINDOW_READS_PER_CALL,
} from "./reviewAuditWindowRun.js";
import {
  createGitHubReviewAuditTool,
  type GitHubReviewAuditObservation,
} from "./reviewAuditTool.js";

const HEAD = "a".repeat(40);
const OLD = "c".repeat(40);

function review(
  login: string | undefined,
  state: GitHubAuditReview["state"],
  commit = HEAD,
): GitHubAuditReview {
  return { id: 1, state, body: "", commit, ...(login === undefined ? {} : { login }) };
}

function pull(reviews: readonly GitHubAuditReview[], truncated = false): GitHubAuditPull {
  return { number: 1, reviews, reviewsTruncated: truncated };
}

describe("windowed audit dates and filters", () => {
  it("reads a day as its first and last instant and an instant as itself", () => {
    expect(parseAuditDate("2026-11-01", false)).toBe(Date.UTC(2026, 10, 1));
    expect(parseAuditDate("2026-11-30", true)).toBe(Date.UTC(2026, 10, 30, 23, 59, 59, 999));
    expect(parseAuditDate("2026-11-30T10:00:00Z", true)).toBe(Date.UTC(2026, 10, 30, 10));
    expect(parseAuditDate("2026-11-30T10:00:00+02:00", false)).toBe(Date.UTC(2026, 10, 30, 8));
  });

  it.each(["2026-02-31", "2026-13-01", "yesterday", "2026-11-30 10:00", "", "2026-11-30T10", 7])(
    "rejects the date %s",
    (value) => {
      expect(parseAuditDate(value, false)).toBeUndefined();
    },
  );

  it("rejects an empty range, a malformed login and a non-boolean flag", () => {
    expect(parseAuditWindow({ since: "2026-11-30", until: "2026-11-01" })).toBeUndefined();
    expect(parseAuditWindow({ author: "a b" })).toBeUndefined();
    expect(parseAuditWindow({ reviewer: "-x" })).toBeUndefined();
    expect(parseAuditWindow({ author: "x".repeat(40) })).toBeUndefined();
    expect(parseAuditWindow({ mergedOnly: "yes" })).toBeUndefined();
    expect(parseAuditWindow({ since: "2026-11-30", until: "2026-11-30" })).toBeDefined();
    expect(parseAuditWindow({ reviewer: "dependabot[bot]" })).toBeDefined();
  });

  it("places a pull request by its merge day or its last activity, and never guesses a date", () => {
    const row = {
      number: 4,
      user: { login: "Ada" },
      merged_at: "2026-11-10T12:00:00Z",
      updated_at: "2026-11-20T12:00:00Z",
      head: { sha: HEAD.toUpperCase() },
    };
    const listed = listedPull(row);
    if (listed === undefined) throw new Error("unreadable row");
    expect(listed.head).toBe(HEAD);
    const merged = parseAuditWindow({ since: "2026-11-01", until: "2026-11-15", mergedOnly: true });
    const active = parseAuditWindow({ since: "2026-11-01", until: "2026-11-15" });
    if (merged === undefined || active === undefined) throw new Error("bad window");
    expect(listedPullMatches(merged, listed)).toBe(true);
    expect(listedPullMatches(active, listed)).toBe(false);
    expect(listedPullMatches({ mergedOnly: false, author: "ada" }, listed)).toBe(true);
    expect(listedPullMatches({ mergedOnly: false, author: "bob" }, listed)).toBe(false);
    const open = listedPull({ number: 5, updated_at: "2026-11-10T00:00:00Z" });
    if (open === undefined) throw new Error("unreadable row");
    expect(listedPullMatches(merged, open)).toBe(false);
    const undated = listedPull({ number: 6 });
    if (undated === undefined) throw new Error("unreadable row");
    expect(listedPullMatches(active, undated)).toBe(false);
    expect(listedPullMatches({ mergedOnly: false }, undated)).toBe(true);
    expect(listedPull({ number: 0 })).toBeUndefined();
    expect(listedPull({ number: "3" })).toBeUndefined();
  });
});

describe("the decision on the merged commit", () => {
  it("is an approval only from a review on the merged commit", () => {
    expect(mergedDecision(pull([review("ada", "APPROVED")]), HEAD)).toBe("approved");
    expect(mergedDecision(pull([review("ada", "APPROVED", OLD)]), HEAD)).toBe("no-approval");
    expect(mergedDecision(pull([]), HEAD)).toBe("no-approval");
  });

  it("lets the latest decision of each reviewer stand, a comment changes nothing", () => {
    const changesThenApproval = [review("ada", "CHANGES_REQUESTED"), review("ada", "APPROVED")];
    expect(mergedDecision(pull(changesThenApproval), HEAD)).toBe("approved");
    const approvalThenChanges = [review("ada", "APPROVED"), review("ada", "CHANGES_REQUESTED")];
    expect(mergedDecision(pull(approvalThenChanges), HEAD)).toBe("changes-requested");
    expect(
      mergedDecision(pull([review("ada", "APPROVED"), review("ada", "COMMENTED")]), HEAD),
    ).toBe("approved");
    expect(
      mergedDecision(pull([review("ada", "APPROVED"), review("ada", "DISMISSED")]), HEAD),
    ).toBe("no-approval");
    expect(
      mergedDecision(pull([review("ada", "APPROVED"), review("bob", "CHANGES_REQUESTED")]), HEAD),
    ).toBe("changes-requested");
  });

  it("is unverified rather than guessed when the evidence is incomplete", () => {
    expect(mergedDecision(pull([review("ada", "APPROVED")], true), HEAD)).toBe("unverified");
    expect(mergedDecision(pull([review("ada", "APPROVED")]), undefined)).toBe("unverified");
    expect(mergedDecision(pull([review(undefined, "APPROVED")]), HEAD)).toBe("unverified");
    expect(mergedDecision(pull([review("ada", "PENDING")]), HEAD)).toBe("no-approval");
  });
});

/** The continuation a result names; a test that expects one fails here when there is none. */
function nextCursorOf(result: { readonly data: CatalogJsonObject }): string {
  const cursor = result.data.nextCursor;
  if (typeof cursor !== "string") throw new Error("Expected a continuation cursor");
  return cursor;
}

describe("windowed review audit", () => {
  const endpoints = githubConnectionEndpoints("https://github.com");
  const repository = { id: 8, owner: "team", name: "product" };
  const context: ManagedMcpInvocationContext = {
    invocationId: "window-invocation",
    correlationId: "window-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };

  function reply(body: unknown, status = 200, more = false): GitHubHttpReadResult {
    return { kind: "response", status, headers: new Headers(), body, more };
  }

  interface Row {
    readonly number: number;
    readonly author?: string;
    readonly merged?: string | undefined;
    readonly updated: string;
    /** An open pull request is not in a list of closed ones. */
    readonly open?: boolean;
    readonly head?: string;
  }

  function listRow(row: Row): Record<string, unknown> {
    return {
      number: row.number,
      user: { login: row.author ?? "ada" },
      merged_at: row.merged ?? null,
      updated_at: row.updated,
      head: { sha: row.head ?? HEAD },
    };
  }

  interface Fixture {
    /** The list as GitHub holds it now; a function lets a test change it between reads. */
    readonly rows: readonly Row[] | (() => readonly Row[]);
    /** Called before every list page is answered, with the page asked for. */
    readonly onList?: (page: number) => void;
    readonly reviews?: (number: number, page: number) => GitHubHttpReadResult;
    readonly failList?: boolean;
  }

  const DEFAULT_REVIEW = [
    { id: 1, state: "APPROVED", body: "", user: { login: "bob" }, commit_id: HEAD },
  ];

  /** One page of the list as GitHub holds it now: newest activity first, open ones only in "all". */
  function list(options: Fixture, query: URLSearchParams): GitHubHttpReadResult {
    const page = Number(query.get("page") ?? "1");
    options.onList?.(page);
    const size = Number(query.get("per_page") ?? "30");
    const held = typeof options.rows === "function" ? options.rows() : options.rows;
    const listed = held
      .filter((row) => query.get("state") !== "closed" || row.open !== true)
      .sort((left, right) => Date.parse(right.updated) - Date.parse(left.updated));
    const slice = listed.slice((page - 1) * size, page * size);
    return reply(slice.map(listRow), 200, page * size < listed.length);
  }

  /** GitHub as the audit sees it: the list, the reviews of one pull request, the templates. */
  function answer(options: Fixture, path: string, query: URLSearchParams): GitHubHttpReadResult {
    if (path.endsWith("/commits")) return reply([{ sha: "b".repeat(40) }]);
    if (path.endsWith("/review-templates")) return reply([]);
    const page = Number(query.get("page") ?? "1");
    if (path.endsWith("/pulls"))
      return options.failList === true ? reply({}, 500) : list(options, query);
    const number = Number(/\/pulls\/(\d+)\/reviews$/u.exec(path)?.[1]);
    return options.reviews?.(number, page) ?? reply(DEFAULT_REVIEW);
  }

  function setup(options: Fixture & { readonly now?: () => number }): {
    readonly tool: ReturnType<typeof createGitHubReviewAuditTool<ManagedMcpInvocationContext>>;
    readonly observe: ReturnType<
      typeof vi.fn<(id: string, o: GitHubReviewAuditObservation) => void>
    >;
    readonly requested: string[];
  } {
    if (endpoints === undefined) throw new TypeError("Invalid fixture URL");
    const requested: string[] = [];
    const observe = vi.fn<(id: string, o: GitHubReviewAuditObservation) => void>();
    const tool = createGitHubReviewAuditTool<ManagedMcpInvocationContext>({
      binding: () => ({
        endpoints,
        scope: createGitHubRepositoryScope([repository], repository.id, 1),
        accountId: 1,
      }),
      reviewTemplates: () => ({}),
      observe,
      ...(options.now === undefined ? {} : { now: options.now }),
      request: (_binding, request) => {
        if (request.kind !== "rest") return Promise.resolve(reply([], 404));
        requested.push(`${request.path}?${request.query.toString()}`);
        return Promise.resolve(answer(options, request.path, request.query));
      },
    });
    return { tool, observe, requested };
  }

  const NOVEMBER = { since: "2026-11-01", until: "2026-11-30", mergedOnly: true } as const;
  const MERGED_AT = "2026-11-10T10:00:00Z";
  const ANSWERS: Record<number, GitHubHttpReadResult> = {
    1: reply([{ id: 1, state: "APPROVED", body: "", user: { login: "bob" }, commit_id: HEAD }]),
    2: reply([]),
    3: reply([{ id: 3, state: "APPROVED", body: "", user: { login: "bob" }, commit_id: OLD }]),
    4: reply([
      { id: 4, state: "CHANGES_REQUESTED", body: "", user: { login: "eve" }, commit_id: HEAD },
      { id: 5, state: "COMMENTED", body: "", user: { login: "bob" }, commit_id: HEAD },
    ]),
  };

  it("counts decisions on the merged commit and reviewers over the whole window", async () => {
    const { tool, requested, observe } = setup({
      rows: [
        { number: 9, updated: "2026-12-02T00:00:00Z" },
        { number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" },
        { number: 2, merged: MERGED_AT, updated: "2026-11-19T00:00:00Z" },
        { number: 3, merged: MERGED_AT, updated: "2026-11-18T00:00:00Z" },
        { number: 4, merged: MERGED_AT, updated: "2026-11-17T00:00:00Z" },
        { number: 5, merged: "2026-10-30T00:00:00Z", updated: "2026-10-30T00:00:00Z" },
        { number: 6, merged: "2026-10-01T00:00:00Z", updated: "2026-10-01T00:00:00Z" },
      ],
      reviews: (number) => ANSWERS[number] ?? reply([]),
    });
    const result = await tool.execute(NOVEMBER, context);
    expect(result.data).toMatchObject({
      outcome: "succeeded",
      repository: "team/product",
      window: {
        since: "2026-11-01",
        until: "2026-11-30",
        mergedOnly: true,
        scanned: 4,
        pulls: 4,
        merged: 4,
        notMerged: 0,
        decisions: { approved: 1, changesRequested: 1, noApproval: 2, unverified: 0 },
        complete: true,
        reviewers: [
          { login: "bob", pulls: 3, approved: 2, changesRequested: 0, commentedOnly: 1 },
          { login: "eve", pulls: 1, approved: 0, changesRequested: 1, commentedOnly: 0 },
        ],
      },
      totals: { pulls: 4 },
      truncated: false,
    });
    expect(result.data.nextCursor).toBeUndefined();
    // The first pull request is open and unmerged, and the list is newest activity first: the
    // two October ones are outside the window and the list ends before them without reading them.
    expect(requested.filter((path) => path.includes("/reviews"))).toHaveLength(4);
    const listing = requested.find((path) => path.includes("/pulls?"));
    expect(listing).toEqual(expect.stringContaining("sort=updated"));
    expect(listing).toEqual(expect.stringContaining("direction=desc"));
    expect(listing).toEqual(expect.stringContaining("state=all"));
    expect(listing).toEqual(expect.stringContaining("per_page=100"));
    expect(observe).toHaveBeenCalledExactlyOnceWith(
      "window-correlation",
      expect.objectContaining({
        windowed: true,
        merged: 4,
        approved: 1,
        changesRequested: 1,
        noApproval: 2,
        unverified: 0,
        reviewers: 2,
        complete: true,
      }),
    );
    expect(JSON.stringify(observe.mock.calls)).not.toContain("bob");
  });

  it("filters by author and by reviewer, and counts only the asked reviewer", async () => {
    const rows: Row[] = [
      { number: 1, author: "ada", merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" },
      { number: 2, author: "zed", merged: MERGED_AT, updated: "2026-11-19T00:00:00Z" },
      { number: 4, author: "ada", merged: MERGED_AT, updated: "2026-11-17T00:00:00Z" },
    ];
    const byAuthor = setup({ rows, reviews: (n) => ANSWERS[n] ?? reply([]) });
    const authored = await byAuthor.tool.execute({ ...NOVEMBER, author: "ADA" }, context);
    expect(authored.data).toMatchObject({ window: { author: "ADA", pulls: 2, scanned: 2 } });
    expect(byAuthor.requested.filter((path) => path.includes("/reviews"))).toHaveLength(2);
    const byReviewer = setup({ rows, reviews: (n) => ANSWERS[n] ?? reply([]) });
    const reviewed = await byReviewer.tool.execute({ ...NOVEMBER, reviewer: "eve" }, context);
    expect(reviewed.data).toMatchObject({
      window: {
        pulls: 1,
        scanned: 3,
        reviewers: [{ login: "eve", pulls: 1, changesRequested: 1 }],
      },
      pulls: [{ number: 4 }],
    });
  });

  it("marks a merged pull request with unread reviews unverified, never approved", async () => {
    const { tool } = setup({
      rows: [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
      reviews: (_n, page) =>
        reply(
          [{ id: page, state: "APPROVED", body: "", user: { login: "bob" }, commit_id: HEAD }],
          200,
          true,
        ),
    });
    const result = await tool.execute(NOVEMBER, context);
    expect(result.data).toMatchObject({
      window: { decisions: { approved: 0, unverified: 1 } },
      truncated: true,
    });
  });

  it("counts an open pull request apart and gives it no decision", async () => {
    const { tool } = setup({ rows: [{ number: 7, updated: "2026-11-20T00:00:00Z" }] });
    const result = await tool.execute({ since: "2026-11-01", until: "2026-11-30" }, context);
    expect(result.data).toMatchObject({
      window: { pulls: 1, merged: 0, notMerged: 1, decisions: { approved: 0, noApproval: 0 } },
      pulls: [{ number: 7, merged: false }],
    });
    const [only] = result.data.pulls as readonly Record<string, unknown>[];
    expect(only).not.toHaveProperty("decision");
  });

  it("continues a large window across calls with Keiko's own running counts", async () => {
    const total = GITHUB_AUDIT_WINDOW_PULLS_PER_CALL + 12;
    const rows = Array.from({ length: total }, (_, index) => ({
      number: index + 1,
      merged: MERGED_AT,
      updated: "2026-11-20T00:00:00Z",
    }));
    const { tool } = setup({ rows });
    const first = await tool.execute(NOVEMBER, context);
    expect(first.data).toMatchObject({
      window: { pulls: GITHUB_AUDIT_WINDOW_PULLS_PER_CALL, complete: false },
      truncated: true,
    });
    const cursor = nextCursorOf(first);
    expect(cursor).toEqual(expect.stringMatching(/^aw-[0-9a-f]{32}-\d+-\d+$/u));
    const second = await tool.execute({ ...NOVEMBER, cursor }, context);
    expect(second.data).toMatchObject({
      window: { pulls: total, complete: true, decisions: { approved: total } },
      totals: { pulls: total },
      truncated: false,
    });
    expect(second.data.nextCursor).toBeUndefined();
    expect((second.data.pulls as unknown[]).length).toBe(12);
  });

  it("ends a call on the read budget, reports the rest as left out and skips no pull request", async () => {
    const rows = Array.from({ length: 150 }, (_, index) => ({
      number: index + 1,
      merged: MERGED_AT,
      updated: "2026-11-20T00:00:00Z",
    }));
    // Nobody named "nobody" reviewed anything: each pull request costs a read and shows nothing.
    const { tool, requested } = setup({ rows });
    const first = await tool.execute({ ...NOVEMBER, reviewer: "nobody" }, context);
    expect(first.data).toMatchObject({ window: { pulls: 0, complete: false }, truncated: true });
    const scanned = (first.data.window as { scanned: number }).scanned;
    expect(scanned).toBeGreaterThan(GITHUB_AUDIT_WINDOW_READS_PER_CALL - 3);
    expect(scanned).toBeLessThanOrEqual(GITHUB_AUDIT_WINDOW_READS_PER_CALL);
    const second = await tool.execute(
      { ...NOVEMBER, reviewer: "nobody", cursor: nextCursorOf(first) },
      context,
    );
    expect(second.data).toMatchObject({ window: { scanned: 150, complete: true } });
    const reviewReads = requested.filter((path) => path.includes("/reviews"));
    expect(new Set(reviewReads).size).toBe(150);
  });

  it("scans a window nobody matches for free", async () => {
    const rows = Array.from({ length: 250 }, (_, index) => ({
      number: index + 1,
      author: "other",
      updated: "2026-11-20T00:00:00Z",
    }));
    const { tool, requested } = setup({ rows });
    const result = await tool.execute({ ...NOVEMBER, author: "ada" }, context);
    expect(result.data).toMatchObject({ window: { pulls: 0, scanned: 0, complete: true } });
    expect(requested.filter((path) => path.includes("/reviews"))).toHaveLength(0);
  });

  it("refuses a continuation it does not hold, for another question, and malformed filters", async () => {
    const rows = Array.from({ length: 40 }, (_, index) => ({
      number: index + 1,
      merged: MERGED_AT,
      updated: "2026-11-20T00:00:00Z",
    }));
    const { tool } = setup({ rows });
    const first = await tool.execute(NOVEMBER, context);
    const cursor = nextCursorOf(first);
    const refused = { isError: true, data: { reason: "invalid-arguments" } };
    await expect(
      tool.execute({ ...NOVEMBER, author: "ada", cursor }, context),
    ).resolves.toMatchObject(refused);
    const stranger = setup({ rows });
    await expect(stranger.tool.execute({ ...NOVEMBER, cursor }, context)).resolves.toMatchObject(
      refused,
    );
    for (const args of [
      { since: "2026-11-30", until: "2026-11-01" },
      { since: "2026-02-31" },
      { author: "not a login" },
      { mergedOnly: "yes" },
      { since: "2026-11-01", page: 2 },
      { cursor: "aw-nothing" },
      { cursor: `aw-${"0".repeat(32)}-1-0` },
    ])
      await expect(tool.execute(args, context)).resolves.toMatchObject(refused);
  });

  describe("a list that changes while it is walked", () => {
    const STARTED = Date.UTC(2026, 11, 1, 12);
    const clock = (): number => STARTED;
    const later = (minutes: number): string => new Date(STARTED + minutes * 60_000).toISOString();

    /** Merged in November, older the higher the number: a stable, long list. */
    function oldRow(number: number, extra: Partial<Row> = {}): Row {
      const updated = new Date(Date.UTC(2026, 10, 20) - number * 60_000).toISOString();
      return { number, merged: MERGED_AT, updated, ...extra };
    }

    function oldRows(count: number): readonly Row[] {
      return Array.from({ length: count }, (_, index) => oldRow(index + 1));
    }

    function touched(held: readonly Row[], number: number, change: Partial<Row>): readonly Row[] {
      return held.map((row) => (row.number === number ? { ...row, ...change } : row));
    }

    interface Pass {
      readonly data: Record<string, unknown>;
    }

    /** Calls until the window is read out; each call continues the one before. */
    async function drain(
      tool: ReturnType<typeof setup>["tool"],
      args: CatalogJsonObject,
      cursor?: string,
      done: readonly Pass[] = [],
    ): Promise<readonly Pass[]> {
      const result = await tool.execute(
        cursor === undefined ? { ...args } : { ...args, cursor },
        context,
      );
      const passes = [...done, { data: result.data }];
      const next = result.data.nextCursor;
      return typeof next === "string" ? drain(tool, args, next, passes) : passes;
    }

    function windowOf(passes: readonly Pass[]): Record<string, number | boolean> {
      const last = passes.at(-1)?.data.window;
      return last as Record<string, number | boolean>;
    }

    /** The page and index a cursor carries, without its token. */
    function positionOf(cursor: unknown): string | undefined {
      return typeof cursor === "string" ? /-(\d+-\d+)$/u.exec(cursor)?.[1] : undefined;
    }

    function reviewReads(requested: readonly string[]): readonly string[] {
      return requested.filter((path) => path.includes("/reviews"));
    }

    it("skips no merged pull request when a closed one is reopened between two page reads", async () => {
      let held: readonly Row[] = [
        ...oldRows(4),
        oldRow(5, { merged: undefined }),
        ...oldRows(150).slice(5),
      ];
      let fired = false;
      const { tool, requested } = setup({
        rows: () => held,
        now: clock,
        onList: (page) => {
          if (page !== 2 || fired) return;
          fired = true;
          held = touched(held, 5, { open: true, updated: later(1) });
        },
      });
      const passes = await drain(tool, NOVEMBER);
      expect(fired).toBe(true);
      expect(windowOf(passes)).toMatchObject({ pulls: 149, scanned: 149, complete: true });
      expect(new Set(reviewReads(requested)).size).toBe(149);
      expect(reviewReads(requested)).toHaveLength(149);
    });

    it("counts no pull request twice when an unread merged row is updated between two page reads", async () => {
      let held: readonly Row[] = oldRows(150);
      let fired = false;
      const { tool, requested } = setup({
        rows: () => held,
        now: clock,
        onList: (page) => {
          if (page !== 2 || fired) return;
          fired = true;
          held = touched(held, 140, { updated: later(1) });
        },
      });
      const counted = await drain(tool, NOVEMBER);
      expect(fired).toBe(true);
      expect(windowOf(counted)).toMatchObject({ pulls: 150, scanned: 150, complete: true });
      const shown = counted.flatMap(({ data }) =>
        (data.pulls as readonly { number: number }[]).map(({ number }) => number),
      );
      expect(shown.filter((number) => number === 140)).toHaveLength(1);
      expect(new Set(shown).size).toBe(150);
      expect(reviewReads(requested)).toHaveLength(150);
    });

    it("keeps scanned exact under a reviewer filter when an unread row jumps to the front", async () => {
      let held: readonly Row[] = [
        ...oldRows(139),
        oldRow(140, { merged: undefined }),
        ...oldRows(150).slice(140),
      ];
      let fired = false;
      const { tool, requested } = setup({
        rows: () => held,
        now: clock,
        onList: (page) => {
          if (page !== 2 || fired) return;
          fired = true;
          held = touched(held, 140, { updated: later(1) });
        },
      });
      const scanned = await drain(tool, { ...NOVEMBER, reviewer: "nobody" });
      expect(fired).toBe(true);
      expect(windowOf(scanned)).toMatchObject({ pulls: 0, scanned: 149, complete: true });
      expect(new Set(reviewReads(requested)).size).toBe(reviewReads(requested).length);
    });

    it("counts a merged pull request updated during one call exactly once", async () => {
      let held: readonly Row[] = oldRows(150);
      let fired = false;
      const { tool, requested } = setup({
        rows: () => held,
        now: clock,
        onList: (page) => {
          if (page !== 2 || fired) return;
          fired = true;
          held = touched(held, 140, { updated: later(1) });
        },
      });
      // No pull request has a reviewer, so no call is capped by what it shows: the budget decides.
      const passes = await drain(tool, { ...NOVEMBER, reviewer: "nobody" });
      expect(fired).toBe(true);
      expect(windowOf(passes)).toMatchObject({ scanned: 150, complete: true });
      expect(reviewReads(requested)).toHaveLength(150);
      expect(new Set(reviewReads(requested)).size).toBe(150);
    });

    it("counts a merged pull request updated between two calls exactly once", async () => {
      let held: readonly Row[] = oldRows(40);
      const { tool, requested } = setup({ rows: () => held, now: clock });
      const first = await tool.execute(NOVEMBER, context);
      expect(first.data).toMatchObject({ window: { pulls: 30, complete: false } });
      held = touched(held, 35, { updated: later(1) });
      const second = await tool.execute({ ...NOVEMBER, cursor: nextCursorOf(first) }, context);
      expect(second.data).toMatchObject({
        window: { pulls: 40, scanned: 40, merged: 40, complete: true },
      });
      const shown = (second.data.pulls as readonly { number: number }[]).map(
        ({ number }) => number,
      );
      expect(shown).toHaveLength(10);
      expect(new Set(shown).size).toBe(10);
      expect(reviewReads(requested)).toHaveLength(40);
    });

    it("parks the cursor at the unchanged position when the budget ends inside the front check", async () => {
      let held: readonly Row[] = oldRows(150);
      const { tool, requested } = setup({ rows: () => held, now: clock });
      const args = { ...NOVEMBER, reviewer: "nobody" };
      const first = await tool.execute(args, context);
      expect(first.data).toMatchObject({ window: { complete: false } });
      const parked = nextCursorOf(first);
      // 130 pull requests merged in the window while the question was away: all at the front.
      held = [
        ...held,
        ...Array.from({ length: 130 }, (_, index) => ({
          number: 1000 + index,
          merged: MERGED_AT,
          updated: later(index + 1),
        })),
      ];
      const second = await tool.execute({ ...args, cursor: parked }, context);
      expect(second.data).toMatchObject({ window: { complete: false } });
      const resumed = nextCursorOf(second);
      // The same position under a new token: each continuation has its own cursor.
      expect(positionOf(resumed)).toBe(positionOf(parked));
      expect(resumed).not.toBe(parked);
      const rest = await drain(tool, args, resumed);
      expect(windowOf(rest)).toMatchObject({ scanned: 280, complete: true });
      expect(reviewReads(requested)).toHaveLength(280);
      expect(new Set(reviewReads(requested)).size).toBe(280);
    });

    it("changes nothing when the front check finds nothing", async () => {
      const { tool, requested } = setup({ rows: oldRows(40), now: clock });
      const passes = await drain(tool, NOVEMBER);
      expect(windowOf(passes)).toMatchObject({ pulls: 40, scanned: 40, complete: true });
      expect(reviewReads(requested)).toHaveLength(40);
      const listings = requested.filter((path) => path.includes("/pulls?"));
      // First call: one page, ended by the cap. Second call: front check, walk, closing front check
      // and the closing look at the first page.
      expect(listings).toHaveLength(5);
    });

    it("continues past the last row of a full page with a cursor it accepts", async () => {
      const rows = [
        ...Array.from({ length: 70 }, (_, index) => oldRow(index + 1, { author: "zed" })),
        ...Array.from({ length: 60 }, (_, index) => oldRow(index + 71)),
      ];
      const { tool } = setup({ rows, now: clock });
      const args = { ...NOVEMBER, author: "ada" };
      const first = await tool.execute(args, context);
      // The 30th pull request of ada is the last row of the first page.
      expect(first.data).toMatchObject({ window: { pulls: 30, complete: false } });
      expect(positionOf(first.data.nextCursor)).toBe("2-0");
      const passes = await drain(tool, args, nextCursorOf(first));
      expect(windowOf(passes)).toMatchObject({ pulls: 60, scanned: 60, complete: true });
    });

    it("reads a pull request that reached the front while the closing front check ran", async () => {
      let held: readonly Row[] = oldRows(130);
      let listings = 0;
      let armed = false;
      const late: Row = { number: 9000, merged: MERGED_AT, updated: later(500) };
      const { tool } = setup({
        rows: () => held,
        now: clock,
        onList: () => {
          if (!armed) return;
          listings += 1;
          // The closing front check reads its second page: a pull request merged meanwhile is
          // now first in the list, ahead of the page that check already read.
          if (listings === 5) held = [...held, late];
        },
      });
      const args = { ...NOVEMBER, reviewer: "nobody" };
      const first = await tool.execute(args, context);
      expect(first.data).toMatchObject({ window: { complete: false } });
      // 105 pull requests already read are updated while the question is away: two pages of front.
      for (let number = 1; number <= 105; number += 1)
        held = touched(held, number, { updated: later(number) });
      armed = true;
      const passes = await drain(tool, args, nextCursorOf(first));
      expect(listings).toBeGreaterThanOrEqual(5);
      expect(windowOf(passes)).toMatchObject({ scanned: 131, complete: true });
    });
  });

  it("refuses closed when the list cannot be read", async () => {
    const { tool, observe } = setup({ rows: [], failList: true });
    await expect(tool.execute(NOVEMBER, context)).resolves.toMatchObject({
      isError: true,
      data: { outcome: "refused" },
    });
    expect(observe).toHaveBeenCalledWith(
      "window-correlation",
      expect.objectContaining({ outcome: "refused" }),
    );
  });

  it("keeps the page audit as it was when no window is asked for", async () => {
    const { tool } = setup({ rows: [{ number: 1, updated: "2026-11-20T00:00:00Z" }] });
    const result = await tool.execute({}, context);
    expect(result.data).toMatchObject({ page: 1, totals: { pulls: 1 } });
    expect(result.data).not.toHaveProperty("window");
  });
});

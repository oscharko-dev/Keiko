import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { describe, expect, it, vi } from "vitest";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import type { GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import type { GitHubAuditPull, GitHubAuditReview, GitHubReviewDismissal } from "./reviewAudit.js";
import {
  listedPull,
  listedPullMatches,
  hasOutsideDecision,
  mergedDecision,
  needsDismissals,
  parseAuditDate,
  parseAuditWindow,
  GITHUB_AUDIT_LOGIN_PATTERN,
  type GitHubAuditDecision,
} from "./reviewAuditWindow.js";
import {
  GITHUB_AUDIT_LIST_PAGE_SIZE,
  GITHUB_AUDIT_WINDOW_PULLS_PER_CALL,
  GITHUB_AUDIT_WINDOW_READS_PER_CALL,
} from "./reviewAuditWindowRun.js";
import {
  createGitHubReviewAuditTool,
  type GitHubReviewAuditObservation,
} from "./reviewAuditTool.js";

const HEAD = "a".repeat(40);
const OLD = "c".repeat(40);
const MERGED_AT = "2026-11-10T10:00:00Z";
const MERGED_MS = Date.parse(MERGED_AT);
/** An hour before the merge: a review that counts for "approved at merge". */
const BEFORE_MERGE = "2026-11-10T09:00:00Z";

let nextReviewId = 1;

function review(
  login: string | undefined,
  state: GitHubAuditReview["state"],
  commit = HEAD,
  submittedAt: number | null = MERGED_MS - 3_600_000,
): GitHubAuditReview {
  return {
    id: nextReviewId++,
    state,
    body: "",
    writer: true,
    commit,
    ...(login === undefined ? {} : { login }),
    ...(submittedAt === null ? {} : { submittedAt }),
  };
}

function decide(subject: GitHubAuditPull, head: string | undefined): GitHubAuditDecision {
  return mergedDecision(subject, head, MERGED_MS);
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

  it("refuses an impossible calendar day inside an instant the way it refuses a bare day", () => {
    for (const value of [
      "2026-02-31T00:00:00Z",
      "2026-04-31T10:00:00+02:00",
      "2026-11-30T24:00:00Z",
      "2026-13-01T00:00:00Z",
    ])
      expect(parseAuditDate(value, false)).toBeUndefined();
    expect(parseAuditDate("2028-02-29T00:00:00Z", false)).toBe(Date.UTC(2028, 1, 29));
  });

  it("accepts the logins of Enterprise Managed Users, with an underscore", () => {
    expect(parseAuditWindow({ author: "jdoe_acme", reviewer: "a_b-c_acme" })).toMatchObject({
      author: "jdoe_acme",
      reviewer: "a_b-c_acme",
    });
    expect(listedPull({ number: 3, user: { login: "jdoe_acme" } })?.author).toBe("jdoe_acme");
    expect(parseAuditWindow({ author: "_lead" })).toBeUndefined();
    const pattern = new RegExp(GITHUB_AUDIT_LOGIN_PATTERN, "u");
    expect(pattern.test("jdoe_acme")).toBe(true);
    expect(pattern.test("jdoe acme")).toBe(false);
  });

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
    expect(decide(pull([review("ada", "APPROVED")]), HEAD)).toBe("approved");
    expect(decide(pull([review("ada", "APPROVED", OLD)]), HEAD)).toBe("no-approval");
    expect(decide(pull([]), HEAD)).toBe("no-approval");
  });

  it("lets the latest decision of each reviewer stand, a comment changes nothing", () => {
    const changesThenApproval = [review("ada", "CHANGES_REQUESTED"), review("ada", "APPROVED")];
    expect(decide(pull(changesThenApproval), HEAD)).toBe("approved");
    const approvalThenChanges = [review("ada", "APPROVED"), review("ada", "CHANGES_REQUESTED")];
    expect(decide(pull(approvalThenChanges), HEAD)).toBe("changes-requested");
    expect(decide(pull([review("ada", "APPROVED"), review("ada", "COMMENTED")]), HEAD)).toBe(
      "approved",
    );
    // The dismissal could have come after the merge: not guessed (see the dismissal tests below).
    expect(decide(pull([review("ada", "APPROVED"), review("ada", "DISMISSED")]), HEAD)).toBe(
      "unverified",
    );
    expect(
      decide(pull([review("ada", "APPROVED"), review("bob", "CHANGES_REQUESTED")]), HEAD),
    ).toBe("changes-requested");
  });

  it("lets only owners, members and collaborators decide the verdict", () => {
    const outsider = (login: string, state: GitHubAuditReview["state"]): GitHubAuditReview => ({
      ...review(login, state),
      writer: false,
    });
    // An account GitHub does not show as a writer may be a member whose membership is private: its
    // decision never decides, and one that would change the verdict leaves it unverified.
    expect(decide(pull([outsider("eve", "APPROVED")]), HEAD)).toBe("unverified");
    expect(decide(pull([outsider("eve", "CHANGES_REQUESTED")]), HEAD)).toBe("unverified");
    const blocked = [review("ada", "APPROVED"), outsider("eve", "CHANGES_REQUESTED")];
    expect(decide(pull(blocked), HEAD)).toBe("unverified");
    // One that agrees with the writers changes nothing, and neither does a comment.
    expect(decide(pull([review("ada", "APPROVED"), outsider("eve", "APPROVED")]), HEAD)).toBe(
      "approved",
    );
    expect(decide(pull([outsider("eve", "COMMENTED")]), HEAD)).toBe("no-approval");
    expect(
      decide(pull([review("ada", "CHANGES_REQUESTED"), outsider("eve", "APPROVED")]), HEAD),
    ).toBe("changes-requested");
    expect(hasOutsideDecision(pull(blocked), MERGED_MS)).toBe(true);
    expect(hasOutsideDecision(pull([review("ada", "APPROVED")]), MERGED_MS)).toBe(false);
    // A review without a recorded association is not known to come from a writer.
    const unknown: GitHubAuditReview = {
      id: 1,
      state: "APPROVED",
      body: "",
      login: "eve",
      commit: HEAD,
    };
    expect(decide(pull([{ ...unknown, submittedAt: MERGED_MS - 1 }]), HEAD)).toBe("unverified");
  });

  it("keeps a reviewer's request for changes on an earlier commit standing", () => {
    // Alice asks for changes on A, the author pushes B, Bob approves B: on GitHub Alice's request
    // keeps blocking until she decides again or it is dismissed, so this is not an approval.
    const standing = [review("alice", "CHANGES_REQUESTED", OLD), review("bob", "APPROVED")];
    expect(decide(pull(standing), HEAD)).toBe("changes-requested");
    // Her later approval of the merged commit, or a dismissal of her request, lifts it.
    const resolved = [review("alice", "CHANGES_REQUESTED", OLD), review("alice", "APPROVED")];
    expect(decide(pull([...resolved, review("bob", "APPROVED")]), HEAD)).toBe("approved");
    const dismissed = [
      review("alice", "CHANGES_REQUESTED", OLD),
      review("alice", "DISMISSED", OLD),
    ];
    // Her dismissed request may have been dismissed after the merge, so it is not guessed.
    expect(decide(pull([...dismissed, review("bob", "APPROVED")]), HEAD)).toBe("unverified");
    // A comment does not lift it, and an approval of an earlier commit is still no approval.
    const commented = [review("alice", "CHANGES_REQUESTED", OLD), review("alice", "COMMENTED")];
    expect(decide(pull(commented), HEAD)).toBe("changes-requested");
    expect(decide(pull([review("alice", "APPROVED", OLD)]), HEAD)).toBe("no-approval");
  });

  it("does not guess when an earlier decision of a reviewer who asked for changes has no time", () => {
    const lost = [
      review("alice", "CHANGES_REQUESTED", OLD),
      review("alice", "APPROVED", OLD, null),
    ];
    expect(decide(pull([...lost, review("bob", "APPROVED")]), HEAD)).toBe("unverified");
    const anonymous = [
      review("alice", "CHANGES_REQUESTED", OLD),
      review(undefined, "APPROVED", OLD),
    ];
    expect(decide(pull(anonymous), HEAD)).toBe("unverified");
  });

  it("counts a dismissal as its own decision in the reviewer rows and in the merge decision", () => {
    // A dismissal whose time is not known cannot be placed before or after the merge.
    expect(decide(pull([review("ada", "DISMISSED")]), HEAD)).toBe("unverified");
    expect(decide(pull([review("ada", "DISMISSED"), review("bob", "APPROVED")]), HEAD)).toBe(
      "unverified",
    );
  });

  describe("a dismissed review (GitHub rewrites the row in place; its time is in the issue events)", () => {
    const dismissedAt = (
      offset: number,
      originalState: "APPROVED" | "CHANGES_REQUESTED",
    ): GitHubReviewDismissal => ({
      dismissedAt: MERGED_MS + offset,
      originalState,
    });
    const withDismissals = (
      reviews: readonly GitHubAuditReview[],
      entries: readonly (readonly [GitHubAuditReview, GitHubReviewDismissal])[],
    ): GitHubAuditPull => ({
      ...pull(reviews),
      dismissals: new Map(entries.map(([row, dismissal]) => [row.id, dismissal])),
    });

    it("keeps a change request standing when it was dismissed after the merge", () => {
      const request = review("alice", "DISMISSED", OLD);
      const reviews = [request, review("bob", "APPROVED")];
      const subject = withDismissals(reviews, [
        [request, dismissedAt(60_000, "CHANGES_REQUESTED")],
      ]);
      expect(decide(subject, HEAD)).toBe("changes-requested");
    });

    it("lets a dismissal before the merge clear the review, as it always did", () => {
      const request = review("alice", "DISMISSED", OLD);
      const reviews = [request, review("bob", "APPROVED")];
      const subject = withDismissals(reviews, [
        [request, dismissedAt(-60_000, "CHANGES_REQUESTED")],
      ]);
      expect(decide(subject, HEAD)).toBe("approved");
      const merged = withDismissals([request], [[request, dismissedAt(0, "CHANGES_REQUESTED")]]);
      expect(decide(merged, HEAD)).toBe("no-approval");
    });

    it("counts an approval dismissed after the merge, on the merged commit, as an approval", () => {
      const approval = review("ada", "DISMISSED");
      const subject = withDismissals([approval], [[approval, dismissedAt(1, "APPROVED")]]);
      expect(decide(subject, HEAD)).toBe("approved");
      const earlier = review("ada", "DISMISSED", OLD);
      const old = withDismissals([earlier], [[earlier, dismissedAt(1, "APPROVED")]]);
      expect(decide(old, HEAD)).toBe("no-approval");
    });

    it("is unverified when the dismissal of a deciding review is missing or was unreadable", () => {
      const request = review("alice", "DISMISSED", OLD);
      const reviews = [request, review("bob", "APPROVED")];
      expect(decide(pull(reviews), HEAD)).toBe("unverified");
      expect(decide({ ...pull(reviews), dismissals: new Map() }, HEAD)).toBe("unverified");
      expect(decide({ ...pull(reviews), dismissalsUnavailable: true }, HEAD)).toBe("unverified");
    });

    it("does not need a dismissal that another decision of the reviewer superseded", () => {
      const reviews = [review("ada", "DISMISSED"), review("ada", "APPROVED")];
      expect(needsDismissals(pull(reviews), MERGED_MS)).toBe(false);
      expect(decide(pull(reviews), HEAD)).toBe("approved");
      expect(needsDismissals(pull([review("ada", "DISMISSED")]), MERGED_MS)).toBe(true);
      expect(
        needsDismissals(pull([review("ada", "DISMISSED", HEAD, MERGED_MS + 1)]), MERGED_MS),
      ).toBe(false);
    });
  });

  it("counts only reviews submitted at or before the merge", () => {
    const after = MERGED_MS + 1;
    expect(decide(pull([review("ada", "APPROVED", HEAD, after)]), HEAD)).toBe("no-approval");
    expect(decide(pull([review("ada", "APPROVED", HEAD, MERGED_MS)]), HEAD)).toBe("approved");
    // A request for changes written after the merge did not stand at the merge either.
    const late = [review("ada", "APPROVED"), review("bob", "CHANGES_REQUESTED", HEAD, after)];
    expect(decide(pull(late), HEAD)).toBe("approved");
    // A dismissal after the merge does not undo the approval that stood at the merge.
    const dismissed = [review("ada", "APPROVED"), review("ada", "DISMISSED", HEAD, after)];
    expect(decide(pull(dismissed), HEAD)).toBe("approved");
  });

  it("is unverified when a review on the merged commit carries no time", () => {
    expect(decide(pull([review("ada", "APPROVED", HEAD, null)]), HEAD)).toBe("unverified");
    expect(decide(pull([review("ada", "COMMENTED", HEAD, null)]), HEAD)).toBe("unverified");
    // A review of an earlier commit never counts, so its missing time decides nothing.
    expect(decide(pull([review("ada", "APPROVED", OLD, null)]), HEAD)).toBe("no-approval");
    expect(mergedDecision(pull([review("ada", "APPROVED")]), HEAD, undefined)).toBe("unverified");
  });

  it("is unverified rather than guessed when the evidence is incomplete", () => {
    expect(decide(pull([review("ada", "APPROVED")], true), HEAD)).toBe("unverified");
    expect(decide(pull([review("ada", "APPROVED")]), undefined)).toBe("unverified");
    expect(decide(pull([review(undefined, "APPROVED")]), HEAD)).toBe("unverified");
    expect(decide(pull([review("ada", "PENDING")]), HEAD)).toBe("no-approval");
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

  /** A user as GitHub sends it: the login is one of about twenty fields. */
  function userBlock(login: string): Record<string, unknown> {
    return {
      login,
      id: 1000 + login.length,
      node_id: `U_kgDO${login}`,
      avatar_url: `https://avatars.githubusercontent.com/u/${login}?v=4`,
      gravatar_id: "",
      url: `https://api.github.com/users/${login}`,
      html_url: `https://github.com/${login}`,
      followers_url: `https://api.github.com/users/${login}/followers`,
      following_url: `https://api.github.com/users/${login}/following{/other_user}`,
      gists_url: `https://api.github.com/users/${login}/gists{/gist_id}`,
      starred_url: `https://api.github.com/users/${login}/starred{/owner}{/repo}`,
      subscriptions_url: `https://api.github.com/users/${login}/subscriptions`,
      organizations_url: `https://api.github.com/users/${login}/orgs`,
      repos_url: `https://api.github.com/users/${login}/repos`,
      events_url: `https://api.github.com/users/${login}/events{/privacy}`,
      received_events_url: `https://api.github.com/users/${login}/received_events`,
      type: "User",
      user_view_type: "public",
      site_admin: false,
    };
  }

  /** A repository as GitHub sends it inside a pull request row: about 90 fields, 12 KB. */
  function repositoryBlock(name: string): Record<string, unknown> {
    const endpoints = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [
        `endpoint_${String(index)}_url`,
        `https://api.github.com/repos/team/${name}/endpoint-${String(index)}{/sha}`,
      ]),
    );
    return {
      id: 8,
      node_id: "R_kgDOExample",
      name,
      full_name: `team/${name}`,
      private: true,
      owner: userBlock("team"),
      html_url: `https://github.com/team/${name}`,
      description: "The product repository of the team, with a description as real ones have.",
      fork: false,
      ...endpoints,
      created_at: "2024-01-02T03:04:05Z",
      updated_at: "2026-11-20T10:11:12Z",
      pushed_at: "2026-11-20T10:11:12Z",
      homepage: null,
      size: 123456,
      stargazers_count: 12,
      language: "TypeScript",
      has_issues: true,
      default_branch: "dev",
      topics: ["agents", "governance"],
      visibility: "private",
      forks: 3,
      open_issues: 41,
      license: null,
      allow_forking: true,
    };
  }

  /** A row of GitHub's pull request list: about 25 KB before the body, where a real one is 20 to 40. */
  function listRow(row: Row, bodyChars = 0, filler = "x"): Record<string, unknown> {
    const author = row.author ?? "ada";
    return {
      url: `https://api.github.com/repos/team/product/pulls/${String(row.number)}`,
      id: 9_000_000 + row.number,
      node_id: `PR_kwDO${String(row.number)}`,
      html_url: `https://github.com/team/product/pull/${String(row.number)}`,
      number: row.number,
      state: row.merged === undefined ? "open" : "closed",
      locked: false,
      title: `A change of the product, number ${String(row.number)}`,
      user: userBlock(author),
      body: filler.repeat(bodyChars),
      labels: [
        { id: 1, name: "bug", color: "d73a4a", default: true, description: "Something is broken" },
        { id: 2, name: "area/ui", color: "0e8a16", default: false, description: "The UI" },
      ],
      milestone: null,
      created_at: "2026-11-01T08:00:00Z",
      updated_at: row.updated,
      closed_at: row.merged ?? null,
      merged_at: row.merged ?? null,
      merge_commit_sha: "f".repeat(40),
      assignees: [userBlock("carol")],
      requested_reviewers: [userBlock("bob")],
      requested_teams: [],
      head: {
        label: `team:feature-${String(row.number)}`,
        ref: `feature-${String(row.number)}`,
        sha: row.head ?? HEAD,
        user: userBlock("team"),
        repo: repositoryBlock("product"),
      },
      base: {
        label: "team:dev",
        ref: "dev",
        sha: "9".repeat(40),
        user: userBlock("team"),
        repo: repositoryBlock("product"),
      },
      _links: { self: { href: "x" }, html: { href: "y" }, issue: { href: "z" } },
      author_association: "MEMBER",
      auto_merge: null,
      draft: false,
    };
  }

  interface Fixture {
    /** The list as GitHub holds it now; a function lets a test change it between reads. */
    readonly rows: readonly Row[] | (() => readonly Row[]);
    /** Called before every list page is answered, with the page asked for. */
    readonly onList?: (page: number) => void;
    readonly reviews?: (number: number, page: number, size: number) => GitHubHttpReadResult;
    /** The issue events of a pull request: where GitHub says when a review was dismissed. */
    readonly events?: (number: number) => GitHubHttpReadResult;
    readonly failList?: boolean;
    /** Characters of body each listed pull request carries, as real rows do. */
    readonly listBodyChars?: number;
    /** The character the list bodies are filled with: a three-byte one makes the worst case. */
    readonly listBodyFiller?: string;
    /** The transport's response cap: a larger body arrives truncated, as on the real wire. */
    readonly transportCap?: number;
  }

  const DEFAULT_REVIEW = [
    {
      id: 1,
      state: "APPROVED",
      body: "",
      user: { login: "bob" },
      commit_id: HEAD,
      submitted_at: BEFORE_MERGE,
    },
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
    return reply(
      slice.map((row) => listRow(row, options.listBodyChars, options.listBodyFiller)),
      200,
      page * size < listed.length,
    );
  }

  /** GitHub as the audit sees it: the list, the reviews of one pull request, the templates. */
  function answer(options: Fixture, path: string, query: URLSearchParams): GitHubHttpReadResult {
    if (path.endsWith("/commits")) return reply([{ sha: "b".repeat(40) }]);
    if (path.endsWith("/review-templates")) return reply([]);
    if (path.endsWith("/pulls"))
      return options.failList === true ? reply({}, 500) : list(options, query);
    return answerForPull(options, path, query);
  }

  function answerForPull(
    options: Fixture,
    path: string,
    query: URLSearchParams,
  ): GitHubHttpReadResult {
    const page = Number(query.get("page") ?? "1");
    const events = /\/issues\/(\d+)\/events$/u.exec(path)?.[1];
    if (events !== undefined) return options.events?.(Number(events)) ?? reply([]);
    const number = Number(/\/pulls\/(\d+)\/reviews$/u.exec(path)?.[1]);
    const size = Number(query.get("per_page") ?? "30");
    return withAssociation(options.reviews?.(number, page, size) ?? reply(DEFAULT_REVIEW));
  }

  /** GitHub names every reviewer's relationship to the repository; a fixture row defaults to MEMBER. */
  function withAssociation(result: GitHubHttpReadResult): GitHubHttpReadResult {
    if (result.kind !== "response" || !Array.isArray(result.body)) return result;
    const body = result.body.map((row: unknown) =>
      typeof row === "object" && row !== null && !("author_association" in row)
        ? { ...row, author_association: "MEMBER" }
        : row,
    );
    return { ...result, body };
  }

  function setup(
    options: Fixture & {
      readonly now?: () => number;
      readonly selectArguments?: (
        requested: CatalogJsonObject,
        context: ManagedMcpInvocationContext,
        operation: string,
      ) => CatalogJsonObject | null;
      readonly foreign?: { readonly podHost: string; readonly linkHost: string };
    },
  ): {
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
      ...(options.selectArguments === undefined
        ? {}
        : { selectArguments: options.selectArguments }),
      observe,
      foreignTarget: () => options.foreign,
      ...(options.now === undefined ? {} : { now: options.now }),
      request: (_binding, request) => {
        if (request.kind !== "rest") return Promise.resolve(reply([], 404));
        requested.push(`${request.path}?${request.query.toString()}`);
        const answered = answer(options, request.path, request.query);
        const over =
          options.transportCap !== undefined &&
          answered.kind === "response" &&
          Buffer.byteLength(JSON.stringify(answered.body), "utf8") > options.transportCap;
        return Promise.resolve(over ? { ...answered, truncated: true } : answered);
      },
    });
    return { tool, observe, requested };
  }

  const NOVEMBER = { since: "2026-11-01", until: "2026-11-30", mergedOnly: true } as const;
  const ANSWERS: Record<number, GitHubHttpReadResult> = {
    1: reply([
      {
        id: 1,
        state: "APPROVED",
        body: "",
        user: { login: "bob" },
        commit_id: HEAD,
        submitted_at: BEFORE_MERGE,
      },
    ]),
    2: reply([]),
    3: reply([
      {
        id: 3,
        state: "APPROVED",
        body: "",
        user: { login: "bob" },
        commit_id: OLD,
        submitted_at: BEFORE_MERGE,
      },
    ]),
    4: reply([
      {
        id: 4,
        state: "CHANGES_REQUESTED",
        body: "",
        user: { login: "eve" },
        commit_id: HEAD,
        submitted_at: BEFORE_MERGE,
      },
      {
        id: 5,
        state: "COMMENTED",
        body: "",
        user: { login: "bob" },
        commit_id: HEAD,
        submitted_at: BEFORE_MERGE,
      },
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
    expect(listing).toEqual(
      expect.stringContaining(`per_page=${String(GITHUB_AUDIT_LIST_PAGE_SIZE)}`),
    );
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
          [
            {
              id: page,
              state: "APPROVED",
              body: "",
              user: { login: "bob" },
              commit_id: HEAD,
              submitted_at: BEFORE_MERGE,
            },
          ],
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

  it("applies the stored review audit filters when Chat sends the card cursor", async () => {
    const rows = Array.from({ length: 31 }, (_, index) => ({
      number: index + 1,
      author: "ada",
      updated: "2026-11-20T00:00:00Z",
      open: true,
    }));
    const filter = { repository: "team/product", since: "2026-11-01", author: "ada" };
    const selectArguments = vi.fn((args: CatalogJsonObject) => ({ ...args, ...filter }));
    const { tool } = setup({ rows, selectArguments });
    const first = await tool.execute(filter, context);
    const card = { repository: filter.repository, cursor: nextCursorOf(first) };
    const result = await tool.execute(card, context);
    expect(result.data).toMatchObject({ window: { scanned: 31, complete: true } });
    expect(selectArguments).toHaveBeenLastCalledWith(card, context, "github.review-audit");
  });

  it("refuses an unresolved stored audit before reading GitHub", async () => {
    const { tool, requested, observe } = setup({ rows: [], selectArguments: () => null });
    const result = await tool.execute({ repository: "team/product" }, context);
    expect(result.data).toMatchObject({ reason: "invalid-arguments" });
    expect(requested).toEqual([]);
    expect(observe).toHaveBeenCalledWith(
      context.correlationId,
      expect.objectContaining({ outcome: "refused", reason: "invalid-arguments" }),
    );
  });

  it.each([401, 1190, 1301])(
    "finishes filtered walks through %i recent rows within each call's budget",
    async (count) => {
      const rows: Row[] = Array.from({ length: count }, (_, index) => ({
        number: index + 1,
        author: "bob",
        updated: "2026-10-10T11:59:00Z",
      }));
      rows.push({ number: count + 1, author: "bob", updated: "2026-10-09T00:00:00Z" });
      const { tool, requested } = setup({ rows, now: () => Date.UTC(2026, 9, 10, 12) });
      const args = { since: "2026-10-10", author: "alice" };
      let result = await tool.execute(args, context);
      for (let call = 1; call < 8 && result.data.nextCursor !== undefined; call += 1) {
        expect(requested.filter((path) => path.includes("/pulls?")).length).toBeLessThanOrEqual(
          GITHUB_AUDIT_WINDOW_READS_PER_CALL,
        );
        requested.length = 0;
        result = await tool.execute({ ...args, cursor: nextCursorOf(result) }, context);
      }
      expect(result.data).toMatchObject({ window: { scanned: 0, pulls: 0, complete: true } });
      expect(result.data.nextCursor).toBeUndefined();
    },
  );

  // A tie longer than a whole read budget: the boundary of the tie survives the jump to the
  // furthest page, or the walk repeats the same two stops and never ends.
  it.each([1801, 2001])(
    "finishes a same-second tie of %i rows that spans several read budgets",
    async (count) => {
      const rows: Row[] = Array.from({ length: count }, (_, index) => ({
        number: index + 1,
        author: "bob",
        updated: "2026-10-10T11:59:00Z",
      }));
      rows.push({ number: count + 1, author: "bob", updated: "2026-10-09T00:00:00Z" });
      const { tool } = setup({ rows, now: () => Date.UTC(2026, 9, 10, 12) });
      const args = { since: "2026-10-10", author: "alice" };
      let result = await tool.execute(args, context);
      for (let call = 1; call < 20 && result.data.nextCursor !== undefined; call += 1) {
        result = await tool.execute({ ...args, cursor: nextCursorOf(result) }, context);
      }
      expect(result.data).toMatchObject({ window: { scanned: 0, pulls: 0, complete: true } });
    },
  );

  it.each([
    [1, false],
    [10, false],
    [10, true],
    [20, true],
  ] as const)(
    "finishes despite %i repeated front updates and checks behind them (arrival %s)",
    async (changes, arrival) => {
      const rows = Array.from({ length: 1301 }, (_, index) => ({
        number: index + 1,
        author: "bob",
        updated: "2026-10-10T11:59:00Z",
      }));
      const { tool, requested } = setup({ rows: () => rows, now: () => Date.UTC(2026, 9, 10, 12) });
      const args = { since: "2026-10-10", author: "alice" };
      let result = await tool.execute(args, context);
      for (let call = 1; call < 9 && result.data.nextCursor !== undefined; call += 1) {
        expect(requested.filter((path) => path.includes("/pulls?")).length).toBeLessThanOrEqual(
          GITHUB_AUDIT_WINDOW_READS_PER_CALL,
        );
        requested.length = 0;
        const updated = `2026-10-10T12:0${String(call)}:00Z`;
        if (arrival && call === 4) {
          rows.splice(changes, 0, {
            number: 2000,
            author: "alice",
            updated: "2026-10-10T12:03:30Z",
          });
        }
        for (const row of rows.slice(0, changes)) row.updated = updated;
        result = await tool.execute({ ...args, cursor: nextCursorOf(result) }, context);
      }
      expect(result.data.window).toMatchObject({
        scanned: Number(arrival),
        pulls: Number(arrival),
        complete: true,
      });
    },
  );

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
    expect(second.data.pulls as unknown[]).toHaveLength(12);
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
    // Every list page is a read too: the budget buys the pull requests that are left after them.
    const listReads = Math.ceil(GITHUB_AUDIT_WINDOW_READS_PER_CALL / GITHUB_AUDIT_LIST_PAGE_SIZE);
    expect(scanned).toBeGreaterThan(GITHUB_AUDIT_WINDOW_READS_PER_CALL - listReads - 3);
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
      // A window is read in a handful of calls; a walk that never ends fails here, not by hanging.
      if (done.length > 60) throw new Error("The window was not read out after 60 calls");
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

    it.each([
      ["2026-10-10T11:59:00Z", 401, 1],
      ["unknown", 401, 1],
      ["2026-10-10T11:59:00Z", 1301, 5],
      ["2026-10-10T11:59:00Z", 2001, 6],
    ] as const)(
      "checks a new pull after an unchanged page boundary at %s among %i rows after %i calls",
      async (updated, count, calls) => {
        const rows: Row[] = Array.from({ length: count }, (_, index) => ({
          number: index + 1,
          author: "bob",
          updated,
        }));
        const { tool, requested, observe } = setup({
          rows: () => rows,
          now: () => Date.UTC(2026, 9, 10, 12),
        });
        const args = { since: "2026-10-10", author: "alice", mergedOnly: true };
        let result = await tool.execute(args, context);
        for (let call = 1; call < calls; call += 1) {
          requested.length = 0;
          result = await tool.execute({ ...args, cursor: nextCursorOf(result) }, context);
        }
        expect(requested.filter((path) => path.includes("/pulls?"))).toHaveLength(
          GITHUB_AUDIT_WINDOW_READS_PER_CALL,
        );
        rows.splice(GITHUB_AUDIT_LIST_PAGE_SIZE, 0, {
          number: 9000,
          author: "alice",
          updated,
          merged: "2026-10-10T11:58:00Z",
        });
        const rest = await drain(tool, args, nextCursorOf(result));
        expect(windowOf(rest)).toMatchObject({ scanned: 1, pulls: 1, complete: true });
        expect(observe).toHaveBeenLastCalledWith(
          "window-correlation",
          expect.objectContaining({ windowed: true, merged: 1, complete: true }),
        );
      },
    );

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
      // First call: the pages of its 30 pull requests. Second call: front check, the last page,
      // the closing front check and the closing look at the first page.
      expect(listings).toHaveLength(Math.ceil(30 / GITHUB_AUDIT_LIST_PAGE_SIZE) + 4);
    });

    it("continues past the last row of a full page with a cursor it accepts", async () => {
      // The 30 of ada end on the last row of a list page, whatever the page size is.
      const before =
        Math.ceil(100 / GITHUB_AUDIT_LIST_PAGE_SIZE) * GITHUB_AUDIT_LIST_PAGE_SIZE - 30;
      const rows = [
        ...Array.from({ length: before }, (_, index) => oldRow(index + 1, { author: "zed" })),
        ...Array.from({ length: 60 }, (_, index) => oldRow(index + before + 1)),
      ];
      const { tool } = setup({ rows, now: clock });
      const args = { ...NOVEMBER, author: "ada" };
      const first = await tool.execute(args, context);
      // The 30th pull request of ada is the last row of the first page.
      expect(first.data).toMatchObject({ window: { pulls: 30, complete: false } });
      // Pull requests of zed, then 30 of ada: the last row of a full page, so the next page starts.
      expect(positionOf(first.data.nextCursor)).toBe(
        `${String((before + 30) / GITHUB_AUDIT_LIST_PAGE_SIZE + 1)}-0`,
      );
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

  describe("what the reviews of a merged pull request say", () => {
    const PULL_ROWS = [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }];
    const row = (
      id: number,
      login: string,
      state: string,
      commit: string = HEAD,
    ): Record<string, unknown> => ({
      id,
      state,
      body: "",
      user: userBlock(login),
      commit_id: commit,
      submitted_at: BEFORE_MERGE,
    });

    function dismissalEvent(reviewId: number, state: string, createdAt: string): unknown {
      return {
        event: "review_dismissed",
        created_at: createdAt,
        dismissed_review: { review_id: reviewId, state },
      };
    }
    const AFTER_MERGE = "2026-11-10T11:00:00Z";
    const dismissedRequest = [row(1, "alice", "DISMISSED", OLD), row(2, "bob", "APPROVED")];

    it("keeps a change request standing when it is dismissed after the merge", async () => {
      const { tool, requested } = setup({
        rows: PULL_ROWS,
        reviews: () => reply(dismissedRequest),
        events: () => reply([dismissalEvent(1, "changes_requested", AFTER_MERGE)]),
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        window: { decisions: { approved: 0, changesRequested: 1, noApproval: 0, unverified: 0 } },
        pulls: [{ merged: true, decision: "changes-requested" }],
      });
      expect(requested.filter((path) => path.includes("/events"))).toHaveLength(1);
    });

    it("clears a change request dismissed before the merge", async () => {
      const { tool } = setup({
        rows: PULL_ROWS,
        reviews: () => reply(dismissedRequest),
        events: () => reply([dismissalEvent(1, "changes_requested", BEFORE_MERGE)]),
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({ pulls: [{ decision: "approved" }] });
    });

    it.each([
      ["refused", (): GitHubHttpReadResult => reply({}, 500)],
      ["without the dismissal", (): GitHubHttpReadResult => reply([])],
      [
        "malformed",
        (): GitHubHttpReadResult => reply([dismissalEvent(1, "commented", AFTER_MERGE)]),
      ],
      [
        "cut by the transport",
        (): GitHubHttpReadResult => ({ ...reply([]), truncated: true }) as GitHubHttpReadResult,
      ],
    ])("is unverified when the events read is %s", async (_label, events) => {
      const { tool } = setup({
        rows: PULL_ROWS,
        reviews: () => reply(dismissedRequest),
        events,
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        window: { decisions: { approved: 0, changesRequested: 0, unverified: 1 } },
      });
    });

    // #4659 review round 8: a failed events read left no reason, so a missing token permission
    // could not be diagnosed. The audit's observation counts each closed reason, body-free.
    const NO_GAPS = { dismissalsRefused: 0, dismissalsPageBound: 0, dismissalsUnreadable: 0 };
    it.each([
      ["refused", (): GitHubHttpReadResult => reply({}, 403), { ...NO_GAPS, dismissalsRefused: 1 }],
      [
        "refused with a server error",
        (): GitHubHttpReadResult => reply({}, 502),
        { ...NO_GAPS, dismissalsRefused: 1 },
      ],
      [
        "held past the page bound",
        (): GitHubHttpReadResult => reply([], 200, true),
        { ...NO_GAPS, dismissalsPageBound: 1 },
      ],
      [
        "unreadable in a row",
        (): GitHubHttpReadResult => reply(["not an object"]),
        { ...NO_GAPS, dismissalsUnreadable: 1 },
      ],
    ])("counts the closed reason when the events read is %s", async (_label, events, counts) => {
      const { tool, observe } = setup({
        rows: PULL_ROWS,
        reviews: () => reply(dismissedRequest),
        events,
      });
      await tool.execute(NOVEMBER, context);
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        "window-correlation",
        expect.objectContaining({ unverified: 1, ...counts }),
      );
      expect(JSON.stringify(observe.mock.calls)).not.toContain("alice");
    });

    it("counts no dismissal gap when the events were read", async () => {
      const { tool, observe } = setup({
        rows: PULL_ROWS,
        reviews: () => reply(dismissedRequest),
        events: () => reply([dismissalEvent(1, "changes_requested", BEFORE_MERGE)]),
      });
      await tool.execute(NOVEMBER, context);
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        "window-correlation",
        expect.objectContaining(NO_GAPS),
      );
    });

    it("reads no issue events for a pull request without a dismissed review", async () => {
      const { tool, requested } = setup({ rows: PULL_ROWS });
      await tool.execute(NOVEMBER, context);
      expect(requested.filter((path) => path.includes("/events"))).toHaveLength(0);
    });

    it("ends the call with GitHub's reset time when the events read is rate limited", async () => {
      const { tool } = setup({
        rows: PULL_ROWS,
        reviews: () => reply(dismissedRequest),
        events: () => ({
          kind: "response",
          status: 403,
          headers: new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1765200000" }),
          body: {},
        }),
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({ reason: "primary-rate-limit", resetAt: 1765200000 });
    });

    it("keeps GitHub's reset time when a review read is rate limited", async () => {
      const { tool } = setup({
        rows: PULL_ROWS,
        reviews: () => ({
          kind: "response",
          status: 403,
          headers: new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1765200000" }),
          body: {},
        }),
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        outcome: "refused",
        reason: "primary-rate-limit",
        resetAt: 1765200000,
      });
    });

    it("tells the model what a merge decision counts", async () => {
      const { tool } = setup({ rows: PULL_ROWS });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        window: {
          decisionBasis: {
            approval: "on-merged-commit",
            changesRequested: "latest-decision-any-commit",
          },
        },
      });
    });

    it("does not call a merge over a standing request for changes approved", async () => {
      const { tool } = setup({
        rows: PULL_ROWS,
        reviews: () =>
          reply([row(1, "alice", "CHANGES_REQUESTED", OLD), row(2, "bob", "APPROVED")]),
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        window: { decisions: { approved: 0, changesRequested: 1, noApproval: 0 } },
        pulls: [{ merged: true, decision: "changes-requested" }],
      });
    });

    it("counts a dismissed review as dismissed, in the rows and in the decision", async () => {
      const { tool } = setup({
        rows: [...PULL_ROWS, { number: 2, merged: MERGED_AT, updated: "2026-11-19T00:00:00Z" }],
        reviews: (number) =>
          number === 1
            ? reply([row(1, "bob", "DISMISSED")])
            : reply([row(2, "bob", "APPROVED"), row(3, "bob", "DISMISSED")]),
        events: () =>
          reply([
            dismissalEvent(1, "approved", BEFORE_MERGE),
            dismissalEvent(3, "approved", BEFORE_MERGE),
          ]),
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        window: {
          decisions: { approved: 0, noApproval: 2, unverified: 0 },
          reviewers: [
            {
              login: "bob",
              pulls: 2,
              approved: 0,
              changesRequested: 0,
              dismissed: 2,
              commentedOnly: 0,
            },
          ],
        },
      });
    });

    it("never counts the author as a reviewer when they reply in their own thread", async () => {
      const { tool } = setup({
        rows: PULL_ROWS,
        reviews: () =>
          reply([
            row(1, "bob", "APPROVED"),
            // GitHub records the author's reply in a review thread as a review of their own.
            row(2, "ada", "COMMENTED"),
          ]),
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        window: {
          decisions: { approved: 1 },
          reviewers: [{ login: "bob", pulls: 1, approved: 1, commentedOnly: 0 }],
        },
      });
      const window = result.data.window as { readonly reviewers: readonly unknown[] };
      expect(window.reviewers).toHaveLength(1);
    });
  });

  describe("refusals that tell the model what to do", () => {
    it("tells the model to start again when a continuation is no longer held", async () => {
      const { tool, observe } = setup({
        rows: [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
      });
      const expired = `aw-${"0".repeat(32)}-2-0`;
      const result = await tool.execute({ ...NOVEMBER, cursor: expired }, context);
      expect(result).toMatchObject({
        isError: true,
        data: { outcome: "refused", reason: "invalid-arguments" },
      });
      expect(result.data.message).toEqual(
        expect.stringMatching(/start the audit again.*without a cursor/iu),
      );
      expect(observe).toHaveBeenCalledExactlyOnceWith(
        "window-correlation",
        expect.objectContaining({ outcome: "refused", reason: "invalid-arguments" }),
      );
    });

    it("names both hosts when the link belongs to another GitHub, like the other reads", async () => {
      const { tool, requested } = setup({
        rows: [],
        foreign: { podHost: "github.example.com", linkHost: "github.com" },
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result).toMatchObject({
        isError: true,
        data: {
          reason: "repository-outside-scope",
          podHost: "github.example.com",
          linkHost: "github.com",
        },
      });
      expect(requested).toHaveLength(0);
    });
  });

  describe("the pull request list and the review pages fit the transport", () => {
    const TRANSPORT_CAP = 1_000_000;
    /** The measured size of one real row: long bodies, two repositories, the labels. */
    const ROW_CHARS = 45_000;

    it("reads a window of pull requests with real row sizes under the transport cap", async () => {
      const rows = Array.from({ length: 45 }, (_, index) => ({
        number: index + 1,
        merged: MERGED_AT,
        updated: new Date(Date.UTC(2026, 10, 20) - index * 60_000).toISOString(),
      }));
      const { tool, requested } = setup({
        rows,
        listBodyChars: ROW_CHARS,
        transportCap: TRANSPORT_CAP,
      });
      const first = await tool.execute(NOVEMBER, context);
      expect(first.data).toMatchObject({ outcome: "succeeded", window: { pulls: 30 } });
      const second = await tool.execute({ ...NOVEMBER, cursor: nextCursorOf(first) }, context);
      expect(second.data).toMatchObject({
        outcome: "succeeded",
        window: { pulls: 45, complete: true },
      });
      for (const path of requested.filter((entry) => entry.includes("/pulls?"))) {
        const size = Number(new URLSearchParams(path.split("?")[1]).get("per_page"));
        expect(size * ROW_CHARS).toBeLessThanOrEqual(TRANSPORT_CAP);
      }
      expect(GITHUB_AUDIT_LIST_PAGE_SIZE * ROW_CHARS).toBeLessThanOrEqual(TRANSPORT_CAP);
    });

    it("reads a window whose rows carry the largest body GitHub allows, in three-byte text", async () => {
      // 65,536 characters of three-byte text is 196,608 bytes, and a real row adds its repositories.
      const rows = Array.from({ length: 7 }, (_, index) => ({
        number: index + 1,
        merged: MERGED_AT,
        updated: new Date(Date.UTC(2026, 10, 20) - index * 60_000).toISOString(),
      }));
      const { tool, requested } = setup({
        rows,
        listBodyChars: 65_536,
        listBodyFiller: "\u20ac",
        transportCap: TRANSPORT_CAP,
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        outcome: "succeeded",
        window: { pulls: 7, complete: true },
      });
      // The page of ten is cut by the transport, so it is read again in parts of five and then
      // single rows, and the result is the same pull requests in the same order.
      const sizes = new Set(
        requested
          .filter((entry) => entry.includes("/pulls?"))
          .map((entry) => Number(new URLSearchParams(entry.split("?")[1]).get("per_page"))),
      );
      expect([...sizes].sort((left, right) => right - left)).toEqual([10, 5, 1]);
      const numbers = (result.data.pulls as readonly { readonly number: number }[]).map(
        ({ number }) => number,
      );
      expect(numbers).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it("reads review pages of the largest bodies GitHub allows, in three-byte text", async () => {
      const total = 12;
      const reviewRow = (id: number): Record<string, unknown> => ({
        id,
        state: "COMMENTED",
        body: "\u20ac".repeat(65_536),
        user: userBlock(`bot${String(id % 3)}`),
        commit_id: HEAD,
        submitted_at: BEFORE_MERGE,
      });
      const { tool, requested } = setup({
        rows: [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
        transportCap: TRANSPORT_CAP,
        reviews: (_number, page, size) => {
          const ids = Array.from({ length: total }, (_, index) => index + 1);
          return reply(
            ids.slice((page - 1) * size, page * size).map(reviewRow),
            200,
            page * size < total,
          );
        },
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        outcome: "succeeded",
        window: { pulls: 1, decisions: { unverified: 0 }, reviewsIncomplete: 0 },
      });
      // Twelve reviews of the largest body cannot pass in a page of twenty; four of them can.
      const sizes = new Set(
        requested
          .filter((entry) => entry.includes("/reviews?"))
          .map((entry) => Number(new URLSearchParams(entry.split("?")[1]).get("per_page"))),
      );
      expect([...sizes].sort((left, right) => right - left)).toEqual([20, 4]);
      const audited = (result.data.pulls as readonly { readonly reviewsConsidered: number }[])[0];
      expect(audited?.reviewsConsidered).toBe(total);
    });

    it("reads a pull request with long review bodies under the transport cap", async () => {
      const total = 150;
      const reviewRow = (id: number): Record<string, unknown> => ({
        id,
        state: "COMMENTED",
        body: "b".repeat(12_000),
        user: { login: `bot${String(id % 3)}` },
        commit_id: HEAD,
        submitted_at: BEFORE_MERGE,
      });
      const { tool } = setup({
        rows: [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
        transportCap: TRANSPORT_CAP,
        reviews: (_number, page, size) => {
          const ids = Array.from({ length: total }, (_, index) => index + 1);
          const slice = ids.slice((page - 1) * size, page * size);
          return reply(slice.map(reviewRow), 200, page * size < total);
        },
      });
      const result = await tool.execute(NOVEMBER, context);
      expect(result.data).toMatchObject({
        outcome: "succeeded",
        window: { pulls: 1, decisions: { unverified: 0 }, reviewsIncomplete: 0 },
      });
    });
  });

  describe("pull requests whose reviews were not all read", () => {
    const CAP_REVIEWS = 300;

    /** `total` reviews by one bot, oldest first, with `last` as the newest. */
    function longReviews(total: number, last: Record<string, unknown>) {
      return (_number: number, page: number, size: number): GitHubHttpReadResult => {
        const rows = Array.from({ length: total }, (_, index) =>
          index === total - 1
            ? last
            : {
                id: index + 1,
                state: "COMMENTED",
                body: "",
                user: { login: "bot" },
                commit_id: HEAD,
                submitted_at: BEFORE_MERGE,
              },
        );
        return reply(rows.slice((page - 1) * size, page * size), 200, page * size < total);
      };
    }

    const EVE = {
      id: 999,
      state: "APPROVED",
      body: "",
      user: { login: "eve" },
      commit_id: HEAD,
      submitted_at: BEFORE_MERGE,
    };

    it("does not call a reviewer filter complete when the reviewer's review was never read", async () => {
      const { tool } = setup({
        rows: [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
        reviews: longReviews(CAP_REVIEWS + 1, EVE),
      });
      const result = await tool.execute({ ...NOVEMBER, reviewer: "eve" }, context);
      expect(result.data).toMatchObject({
        truncated: true,
        window: { pulls: 0, reviewsIncomplete: 1, reviewerUnknown: 1, complete: true },
      });
    });

    it("keeps truncated and the incomplete count across calls", async () => {
      const total = GITHUB_AUDIT_WINDOW_PULLS_PER_CALL + 10;
      const rows = Array.from({ length: total }, (_, index) => ({
        number: index + 1,
        merged: MERGED_AT,
        updated: new Date(Date.UTC(2026, 10, 20) - index * 60_000).toISOString(),
      }));
      const { tool } = setup({
        rows,
        reviews: (number, page, size) =>
          number === 1 ? longReviews(CAP_REVIEWS + 1, EVE)(number, page, size) : reply([]),
      });
      const first = await tool.execute(NOVEMBER, context);
      expect(first.data).toMatchObject({ truncated: true, window: { reviewsIncomplete: 1 } });
      const second = await tool.execute({ ...NOVEMBER, cursor: nextCursorOf(first) }, context);
      expect(second.data).toMatchObject({
        truncated: true,
        window: { pulls: total, reviewsIncomplete: 1, complete: true },
      });
    });

    it("carries a pull request that shows no reviewer filter match as unknown, never as excluded", async () => {
      const { tool } = setup({
        rows: [
          { number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" },
          { number: 2, merged: MERGED_AT, updated: "2026-11-19T00:00:00Z" },
        ],
        reviews: (number, page, size) =>
          number === 1 ? longReviews(CAP_REVIEWS + 1, EVE)(number, page, size) : reply([]),
      });
      const result = await tool.execute({ ...NOVEMBER, reviewer: "bot" }, context);
      // Pull request 1 shows "bot"; pull request 2 shows nobody and was read in full.
      expect(result.data).toMatchObject({
        window: { pulls: 1, reviewerUnknown: 0, reviewsIncomplete: 1 },
      });
    });
  });

  describe("the author is not a reviewer of their own pull request", () => {
    const OWN = [
      { id: 1, state: "COMMENTED", body: "", user: { login: "Ada" }, commit_id: HEAD },
      { id: 2, state: "APPROVED", body: "", user: { login: "bob" }, commit_id: HEAD },
    ].map((row) => ({ ...row, submitted_at: BEFORE_MERGE }));

    it("leaves the author out of the reviewer counts", async () => {
      const { tool } = setup({
        rows: [{ number: 1, author: "ada", merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
        reviews: () => reply(OWN),
      });
      const result = await tool.execute(NOVEMBER, context);
      const window = result.data.window as { reviewers: readonly { login: string }[] };
      expect(window.reviewers.map(({ login }) => login)).toEqual(["bob"]);
    });

    it("does not match a reviewer filter on the author", async () => {
      const { tool } = setup({
        rows: [{ number: 1, author: "ada", merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
        reviews: () => reply(OWN),
      });
      const result = await tool.execute({ ...NOVEMBER, reviewer: "ada" }, context);
      expect(result.data).toMatchObject({
        window: { pulls: 0, reviewers: [], reviewerUnknown: 0 },
      });
    });
  });

  it("keeps truncated on the last call when only an earlier chunk cut its reviews", async () => {
    const total = GITHUB_AUDIT_WINDOW_PULLS_PER_CALL + 10;
    const rows = Array.from({ length: total }, (_, index) => ({
      number: index + 1,
      merged: MERGED_AT,
      updated: new Date(Date.UTC(2026, 10, 20) - index * 60_000).toISOString(),
    }));
    const commented = (id: number): Record<string, unknown> => ({
      id,
      state: "COMMENTED",
      body: "",
      user: { login: "bob" },
      commit_id: HEAD,
      submitted_at: BEFORE_MERGE,
    });
    const { tool } = setup({
      rows,
      reviews: (number) =>
        reply(number === 1 ? Array.from({ length: 25 }, (_, index) => commented(index + 1)) : []),
    });
    const first = await tool.execute(NOVEMBER, context);
    expect(first.data).toMatchObject({ truncated: true });
    const last = await tool.execute({ ...NOVEMBER, cursor: nextCursorOf(first) }, context);
    expect(last.data).toMatchObject({ truncated: true, window: { pulls: total, complete: true } });
  });

  it("sets aside a decision by an account without write access and says so", async () => {
    const { tool, observe } = setup({
      rows: [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }],
      reviews: () =>
        reply(
          [
            { id: 1, state: "APPROVED", body: "", user: { login: "eve" }, commit_id: HEAD },
            { id: 2, state: "CHANGES_REQUESTED", body: "", user: { login: "mallory" } },
          ].map((row) => ({ ...row, submitted_at: BEFORE_MERGE, author_association: "NONE" })),
        ),
    });
    const result = await tool.execute(NOVEMBER, context);
    expect(result.data).toMatchObject({
      window: {
        decisions: { approved: 0, changesRequested: 0, noApproval: 0, unverified: 1 },
        outsideDecisions: 1,
      },
    });
    expect(observe.mock.calls[0]?.[1]).toMatchObject({ windowed: true, outsideDecisions: 1 });
  });

  it("counts an approval submitted after the merge as no approval at merge", async () => {
    const late = { id: 1, state: "APPROVED", body: "", user: { login: "bob" }, commit_id: HEAD };
    const { tool } = setup({
      rows: [
        { number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" },
        { number: 2, merged: MERGED_AT, updated: "2026-11-19T00:00:00Z" },
        { number: 3, merged: MERGED_AT, updated: "2026-11-18T00:00:00Z" },
      ],
      reviews: (number) =>
        reply([
          number === 1
            ? { ...late, submitted_at: "2026-11-10T10:00:01Z" }
            : number === 2
              ? late
              : { ...late, submitted_at: BEFORE_MERGE },
        ]),
    });
    const result = await tool.execute(NOVEMBER, context);
    expect(result.data).toMatchObject({
      window: { decisions: { approved: 1, noApproval: 1, unverified: 1 } },
    });
    const pulls = result.data.pulls as readonly { number: number; decision: string }[];
    expect(pulls.map(({ number, decision }) => [number, decision])).toEqual([
      [1, "no-approval"],
      [2, "unverified"],
      [3, "approved"],
    ]);
  });

  it("states which date places a pull request and what the reviewer counts cover", async () => {
    const rows = [{ number: 1, merged: MERGED_AT, updated: "2026-11-20T00:00:00Z" }];
    const merged = await setup({ rows }).tool.execute(NOVEMBER, context);
    expect(merged.data).toMatchObject({
      window: { dateBasis: { placedBy: "merged_at", bareDays: "utc", reviews: "all-dates" } },
    });
    const active = await setup({ rows }).tool.execute(
      { since: "2026-11-01", until: "2026-11-30" },
      context,
    );
    expect(active.data).toMatchObject({
      window: { dateBasis: { placedBy: "updated_at", bareDays: "utc", reviews: "all-dates" } },
    });
  });

  it("checks every page of the closing read for a pull request that moved to the front", async () => {
    const started = Date.UTC(2026, 11, 1, 12);
    const later = (minutes: number): string => new Date(started + minutes * 60_000).toISOString();
    const count = GITHUB_AUDIT_LIST_PAGE_SIZE + 2;
    let held: readonly Row[] = Array.from({ length: count }, (_, index) => ({
      number: index + 1,
      merged: MERGED_AT,
      updated: new Date(Date.UTC(2026, 10, 20) - index * 60_000).toISOString(),
    }));
    let listings = 0;
    const { tool } = setup({
      rows: () => held,
      now: () => started,
      onList: () => {
        listings += 1;
        // The walk read both pages and the front once; the closing read is the next listing. By
        // then every row already read was updated, after the merge of one more pull request:
        // that one is now in the list behind a whole page of rows that were read.
        if (listings !== 4) return;
        held = [
          ...held.map((row) => ({ ...row, updated: later(10 + row.number) })),
          { number: 9000, merged: MERGED_AT, updated: later(1) },
        ];
      },
    });
    const result = await tool.execute(NOVEMBER, context);
    expect(listings).toBeGreaterThanOrEqual(4);
    expect(result.data).toMatchObject({ window: { scanned: count + 1, complete: true } });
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

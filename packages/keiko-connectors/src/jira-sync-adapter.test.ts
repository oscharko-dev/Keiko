// Jira Cloud v3 sync adapter tests (Issue #2243, ADR-0128 D3/D5). Hermetic: the injected fixture
// transport mirrors createInMemoryConfluenceFixture — no network, no atlassian.net. Covers JQL
// composition/opacity, full-set enumeration with token pagination, the incremental fetch/carry
// partition with call-count assertions, the per-issue failure matrix (identical vocabulary to
// #2242), hostile-ADF bounding with a wall-clock bound, and the composed-document mapping.

import { describe, expect, it } from "vitest";
import { AtlassianCredentialCustodyError } from "./atlassian-credential-custody.js";
import type {
  AtlassianHttpBodyPort,
  AtlassianHttpBodyRequest,
  AtlassianHttpBodyResult,
} from "./atlassian-http-port.js";
import type { AtlassianSyncFetchContext, AtlassianSyncItem } from "./atlassian-sync-lane.js";
import {
  composeJiraScopeJql,
  createJiraSyncSource,
  JIRA_INCREMENTAL_SYNC_OVERLAP_MS,
  laterJiraProviderTimestamp,
  parseJiraProviderTimestampMs,
  type JiraSyncEnumerationSnapshot,
  type JiraSyncSourceOptions,
} from "./jira-sync-adapter.js";
import {
  buildHostileJiraAdfDocument,
  createInMemoryJiraFixture,
  type JiraFixtureIssue,
  type JiraFixtureProject,
} from "./jira-sync-fixtures.js";

const BASE_URL = "https://tenant.example";

function adf(text: string): unknown {
  return {
    type: "doc",
    version: 1,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  };
}

function fixtureIssue(id: number, overrides: Partial<JiraFixtureIssue> = {}): JiraFixtureIssue {
  return {
    issueId: String(10_000 + id),
    key: `PLAT-${String(id)}`,
    summary: `Issue ${String(id)}`,
    updated: "2026-05-01T10:00:00.000+0000",
    descriptionAdf: adf(`Description of issue ${String(id)}.`),
    ...overrides,
  };
}

function project(key: string, issues: readonly JiraFixtureIssue[]): JiraFixtureProject {
  return { key, issues };
}

function contextFor(http: AtlassianHttpBodyPort, maxItems = 2_000): AtlassianSyncFetchContext {
  return { http, deadlineExceeded: () => false, maxItems };
}

function sourceFor(
  projects: readonly JiraFixtureProject[],
  options: Partial<JiraSyncSourceOptions> = {},
  fixture: Partial<Parameters<typeof createInMemoryJiraFixture>[0]> = {},
): {
  readonly source: ReturnType<typeof createJiraSyncSource>;
  readonly context: AtlassianSyncFetchContext;
  readonly requests: AtlassianHttpBodyRequest[];
} {
  const requests: AtlassianHttpBodyRequest[] = [];
  const http = createInMemoryJiraFixture({
    baseUrl: BASE_URL,
    projects,
    onRequest: (request) => {
      requests.push(request);
    },
    ...fixture,
  });
  const source = createJiraSyncSource({
    baseUrl: BASE_URL,
    connectorId: "cred-test",
    projectKeys: projects.map((entry) => entry.key),
    ...options,
  });
  return { source, context: contextFor(http), requests };
}

async function fetchedItem(
  harness: ReturnType<typeof sourceFor>,
  issueId: string,
): Promise<AtlassianSyncItem> {
  const outcome = await harness.source.fetchItem(
    { itemKey: `jira:cred-test:${issueId}`, issueId },
    harness.context,
  );
  if (outcome.kind !== "item") throw new Error(`expected item, got ${outcome.kind}`);
  return outcome.item;
}

describe("createJiraSyncSource — construction guards", () => {
  it("refuses invalid connector ids, empty scopes, invalid project keys, bad URLs, and oversized JQL", () => {
    const base = { baseUrl: BASE_URL, connectorId: "cred-x", projectKeys: ["PLAT"] };
    expect(() => createJiraSyncSource({ ...base, connectorId: "a:b" })).toThrow(
      AtlassianCredentialCustodyError,
    );
    expect(() => createJiraSyncSource({ ...base, projectKeys: [] })).toThrow(
      AtlassianCredentialCustodyError,
    );
    expect(() => createJiraSyncSource({ ...base, projectKeys: ["lower"] })).toThrow(
      AtlassianCredentialCustodyError,
    );
    expect(() => createJiraSyncSource({ ...base, baseUrl: "http://tenant.example" })).toThrow(
      AtlassianCredentialCustodyError,
    );
    expect(() => createJiraSyncSource({ ...base, jql: "" })).toThrow(
      AtlassianCredentialCustodyError,
    );
    expect(() => createJiraSyncSource({ ...base, jql: "x".repeat(3000) })).toThrow(
      AtlassianCredentialCustodyError,
    );
  });
});

describe("JQL composition", () => {
  it("scopes to the approved projects with stable ordering when no user JQL is present", () => {
    expect(composeJiraScopeJql(["PLAT", "CORE"], undefined)).toBe(
      "project IN (PLAT, CORE) ORDER BY id ASC",
    );
  });

  it("narrows with AND-parenthesized opaque user JQL", () => {
    expect(composeJiraScopeJql(["PLAT"], 'labels = auth AND text ~ "login"')).toBe(
      'project IN (PLAT) AND (labels = auth AND text ~ "login")',
    );
  });

  it("rejects user JQL that can close the injected project group", () => {
    // The narrowing guarantee rests on `AND (<jql>)` staying one group. A clause that closes it
    // early re-associates the query into `(scope AND ...) OR (...)` and reads unapproved
    // projects (KEIKO-0026). A whitespace-only clause instead composes a malformed query that
    // Jira rejects, permanently failing every sync using that scope.
    for (const jql of [
      "1=1) OR (project = SECRET",
      "status = Done)",
      "(status = Done",
      'text ~ "x',
      "   ",
    ]) {
      expect(() => composeJiraScopeJql(["APPROVED"], jql)).toThrow(AtlassianCredentialCustodyError);
    }
    expect(composeJiraScopeJql(["APPROVED"], "status = Done")).toBe(
      "project IN (APPROVED) AND (status = Done)",
    );
  });

  it("transports the composed JQL in the search request URL", async () => {
    const harness = sourceFor([project("PLAT", [fixtureIssue(1)])], { jql: "labels = auth" });
    await harness.source.enumerate(harness.context);
    const search = harness.requests.find((request) => request.url.includes("/search/jql"));
    expect(search).toBeDefined();
    const jql = new URL(search?.url ?? "").searchParams.get("jql");
    expect(jql).toBe("project IN (PLAT) AND (labels = auth)");
  });
});

describe("enumerate — full id-set walk with token pagination", () => {
  it("enumerates a ≥50-issue project across nextPageToken pages", async () => {
    const issues = Array.from({ length: 55 }, (_, index) => fixtureIssue(index + 1));
    const harness = sourceFor([project("PLAT", issues)]);
    const outcome = await harness.source.enumerate(harness.context);
    expect(outcome).toMatchObject({ ok: true, complete: true });
    if (!outcome.ok) throw new Error("unreachable");
    expect(outcome.refs).toHaveLength(55);
    expect(outcome.refs[0]).toStrictEqual({ itemKey: "jira:cred-test:10001", issueId: "10001" });
    const searchRequests = harness.requests.filter((request) =>
      request.url.includes("/search/jql"),
    );
    expect(searchRequests).toHaveLength(6);
  });

  it("stops early with complete=false once the enumeration crosses the lane's item ceiling", async () => {
    const issues = Array.from({ length: 30 }, (_, index) => fixtureIssue(index + 1));
    const requests: AtlassianHttpBodyRequest[] = [];
    const http = createInMemoryJiraFixture({
      baseUrl: BASE_URL,
      projects: [project("PLAT", issues)],
      onRequest: (request) => {
        requests.push(request);
      },
    });
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const outcome = await source.enumerate(contextFor(http, 20));
    expect(outcome).toMatchObject({ ok: true, complete: false });
  });

  it("never snapshots a truncated enumeration", async () => {
    const issues = Array.from({ length: 30 }, (_, index) => fixtureIssue(index + 1));
    const snapshots: JiraSyncEnumerationSnapshot[] = [];
    const http = createInMemoryJiraFixture({
      baseUrl: BASE_URL,
      projects: [project("PLAT", issues)],
    });
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
      onEnumerated: (snapshot) => {
        snapshots.push(snapshot);
      },
    });
    await source.enumerate(contextFor(http, 20));
    expect(snapshots).toHaveLength(0);
  });

  it("maps enumeration transport failures onto the closed reason vocabulary", async () => {
    const cases: readonly (readonly [AtlassianHttpBodyResult, string])[] = [
      [
        { kind: "response", status: 401, bodyText: "", bodyBytes: 0, truncated: false },
        "auth-failed",
      ],
      [
        { kind: "response", status: 403, bodyText: "", bodyBytes: 0, truncated: false },
        "permission-denied",
      ],
      [
        { kind: "response", status: 429, bodyText: "", bodyBytes: 0, truncated: false },
        "rate-limited",
      ],
      [
        { kind: "response", status: 503, bodyText: "", bodyBytes: 0, truncated: false },
        "unavailable",
      ],
      [{ kind: "timeout" }, "timeout"],
      [{ kind: "network-error" }, "unavailable"],
      [
        { kind: "response", status: 200, bodyText: "<not json", bodyBytes: 9, truncated: false },
        "malformed-payload",
      ],
      [
        { kind: "response", status: 200, bodyText: "{}", bodyBytes: 2, truncated: false },
        "malformed-payload",
      ],
    ];
    for (const [result, reason] of cases) {
      const source = createJiraSyncSource({
        baseUrl: BASE_URL,
        connectorId: "cred-test",
        projectKeys: ["PLAT"],
      });
      const outcome = await source.enumerate(contextFor(() => Promise.resolve(result)));
      expect(outcome).toStrictEqual({ ok: false, reason });
    }
  });

  it("skips hostile search entries (missing/unsafe ids or keys) instead of failing the walk", async () => {
    const payload = {
      issues: [
        {
          id: "10001",
          key: "PLAT-1",
          fields: { summary: "ok", updated: "2026-05-01T10:00:00.000+0000" },
        },
        { id: "not-numeric", key: "PLAT-2", fields: {} },
        { id: "10003", key: "not a key!", fields: {} },
        { id: "10004" },
        "not-a-record",
      ],
      isLast: true,
    };
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const outcome = await source.enumerate(
      contextFor(() =>
        Promise.resolve({
          kind: "response",
          status: 200,
          bodyText: JSON.stringify(payload),
          bodyBytes: JSON.stringify(payload).length,
          truncated: false,
        }),
      ),
    );
    expect(outcome).toMatchObject({ ok: true, complete: true });
    if (!outcome.ok) throw new Error("unreachable");
    expect(outcome.refs.map((ref) => ref.issueId)).toStrictEqual(["10001"]);
  });

  it("treats an explicit null nextPageToken as the last page", async () => {
    const payload = { issues: [], nextPageToken: null };
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const outcome = await source.enumerate(
      contextFor(() =>
        Promise.resolve({
          kind: "response",
          status: 200,
          bodyText: JSON.stringify(payload),
          bodyBytes: 40,
          truncated: false,
        }),
      ),
    );
    expect(outcome).toStrictEqual({ ok: true, refs: [], complete: true });
  });

  it("fails closed on a never-ending token chain as malformed-payload", async () => {
    const body = JSON.stringify({ issues: [], nextPageToken: "again" });
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const outcome = await source.enumerate(
      contextFor(() =>
        Promise.resolve({
          kind: "response",
          status: 200,
          bodyText: body,
          bodyBytes: body.length,
          truncated: false,
        }),
      ),
    );
    expect(outcome).toStrictEqual({ ok: false, reason: "malformed-payload" });
  });

  it("fails closed on a self-referential nextPageToken chain after two requests, not the request ceiling", async () => {
    // Regression for KEIKO-0598: a `nextPageToken` that repeats a previously-seen exact value
    // (here, every page hands back the same token) indicates a self-referential loop rather than
    // legitimate large pagination, mirroring the Confluence walk's seen-URL guard
    // (confluence-sync-adapter.ts's walkPaginatedList). The repeated-token guard must fire on the
    // second repeat rather than spinning to the 500-request MAX_SEARCH_REQUESTS ceiling.
    const requests: AtlassianHttpBodyRequest[] = [];
    const body = JSON.stringify({ issues: [], nextPageToken: "loop-token" });
    const http: AtlassianHttpBodyPort = (request) => {
      requests.push(request);
      return Promise.resolve({
        kind: "response",
        status: 200,
        bodyText: body,
        bodyBytes: body.length,
        truncated: false,
      });
    };
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const outcome = await source.enumerate(contextFor(http));
    expect(outcome).toStrictEqual({ ok: false, reason: "malformed-payload" });
    // A generous cap (< 10) captures the regression without pinning the exact request count to an
    // internal implementation detail — the point is "long before the 500-request ceiling".
    expect(requests.length).toBeLessThan(10);
  });

  it("fails enumeration with timeout once the run deadline is exceeded", async () => {
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const context: AtlassianSyncFetchContext = {
      http: () => Promise.resolve({ kind: "network-error" }),
      deadlineExceeded: () => true,
      maxItems: 100,
    };
    expect(await source.enumerate(context)).toStrictEqual({ ok: false, reason: "timeout" });
  });

  it("rejects a hostile oversized nextPageToken as malformed-payload", async () => {
    const http: AtlassianHttpBodyPort = () =>
      Promise.resolve({
        kind: "response",
        status: 200,
        bodyText: JSON.stringify({ issues: [], nextPageToken: "t".repeat(5_000) }),
        bodyBytes: 5_100,
        truncated: false,
      });
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    expect(await source.enumerate(contextFor(http))).toStrictEqual({
      ok: false,
      reason: "malformed-payload",
    });
  });
});

describe("incremental partition — updated-watermark narrowing", () => {
  const WATERMARK = "2026-05-01T10:00:00.000+0000";
  const BEFORE_OVERLAP = "2026-05-01T09:54:59.000+0000"; // watermark - overlap - 1s → carried
  const INSIDE_OVERLAP = "2026-05-01T09:55:01.000+0000"; // inside overlap → re-fetched
  const AFTER_WATERMARK = "2026-05-01T11:00:00.000+0000";

  it("carries known unchanged issues, re-fetches updated/overlap/new/unparseable ones, and snapshots the watermark", async () => {
    const issues = [
      fixtureIssue(1, { updated: BEFORE_OVERLAP }),
      fixtureIssue(2, { updated: INSIDE_OVERLAP }),
      fixtureIssue(3, { updated: AFTER_WATERMARK }),
      fixtureIssue(4, { updated: BEFORE_OVERLAP }), // not in baseline → force-fetched
      fixtureIssue(5, { updated: "garbage-timestamp" }),
    ];
    const snapshots: JiraSyncEnumerationSnapshot[] = [];
    const harness = sourceFor([project("PLAT", issues)], {
      incremental: {
        providerWatermark: WATERMARK,
        knownItemKeys: [
          "jira:cred-test:10001",
          "jira:cred-test:10002",
          "jira:cred-test:10003",
          "jira:cred-test:10005",
        ],
      },
      onEnumerated: (snapshot) => {
        snapshots.push(snapshot);
      },
    });
    const outcome = await harness.source.enumerate(harness.context);
    if (!outcome.ok) throw new Error("expected ok enumeration");
    expect(outcome.refs.map((ref) => ref.issueId)).toStrictEqual([
      "10002",
      "10003",
      "10004",
      "10005",
    ]);
    expect(snapshots).toStrictEqual([
      {
        carriedItemKeys: ["jira:cred-test:10001"],
        providerWatermark: AFTER_WATERMARK,
      },
    ]);
    expect(parseJiraProviderTimestampMs(WATERMARK)).toBe(
      Date.parse("2026-05-01T10:00:00.000+00:00"),
    );
    const insideOverlapMs = parseJiraProviderTimestampMs(INSIDE_OVERLAP) ?? NaN;
    const watermarkMs = parseJiraProviderTimestampMs(WATERMARK) ?? NaN;
    expect(insideOverlapMs >= watermarkMs - JIRA_INCREMENTAL_SYNC_OVERLAP_MS).toBe(true);
  });

  it("re-fetches everything fail-closed when the persisted watermark is unparseable", async () => {
    const issues = [fixtureIssue(1, { updated: BEFORE_OVERLAP })];
    const harness = sourceFor([project("PLAT", issues)], {
      incremental: {
        providerWatermark: "not-a-timestamp",
        knownItemKeys: ["jira:cred-test:10001"],
      },
    });
    const outcome = await harness.source.enumerate(harness.context);
    if (!outcome.ok) throw new Error("expected ok enumeration");
    expect(outcome.refs).toHaveLength(1);
  });

  it.each([false, true])(
    "keeps fetched and carried Jira keys disjoint across duplicate search pages (recent first: %s)",
    async (recentFirst) => {
      const old = fixtureIssue(1, { updated: BEFORE_OVERLAP });
      const recent = fixtureIssue(1, { updated: AFTER_WATERMARK });
      const carried = fixtureIssue(2, { updated: BEFORE_OVERLAP });
      const duplicates = recentFirst ? [recent, old] : [old, recent];
      const snapshots: JiraSyncEnumerationSnapshot[] = [];
      const harness = sourceFor(
        [project("PLAT", [...duplicates, carried, carried])],
        {
          incremental: {
            providerWatermark: WATERMARK,
            knownItemKeys: ["jira:cred-test:10001", "jira:cred-test:10002"],
          },
          onEnumerated: (snapshot) => void snapshots.push(snapshot),
        },
        { searchPageSize: 1 },
      );
      const outcome = await harness.source.enumerate(harness.context);
      if (!outcome.ok) throw new Error("expected ok enumeration");
      expect(outcome).toMatchObject({ complete: true, refs: [{ issueId: "10001" }] });
      expect(snapshots).toStrictEqual([
        { carriedItemKeys: ["jira:cred-test:10002"], providerWatermark: AFTER_WATERMARK },
      ]);
    },
  );

  it("orders provider timestamps by UTC instant with unparseable candidates ignored", () => {
    expect(laterJiraProviderTimestamp(undefined, WATERMARK)).toBe(WATERMARK);
    expect(laterJiraProviderTimestamp(WATERMARK, AFTER_WATERMARK)).toBe(AFTER_WATERMARK);
    expect(laterJiraProviderTimestamp(AFTER_WATERMARK, WATERMARK)).toBe(AFTER_WATERMARK);
    expect(laterJiraProviderTimestamp(WATERMARK, "garbage")).toBe(WATERMARK);
    expect(laterJiraProviderTimestamp("garbage", WATERMARK)).toBe(WATERMARK);
    expect(laterJiraProviderTimestamp(undefined, undefined)).toBeUndefined();
  });

  // KEIKO-0435: an `updated` value far in the future (hostile or bulk-imported) must not fold
  // into the enumeration watermark. Otherwise it poisons the persisted providerWatermark and the
  // next incremental run silently stops observing content changes while still reporting
  // completed.
  it("clamps a far-future updated timestamp out of the enumeration watermark", async () => {
    const NOW_MS = parseJiraProviderTimestampMs(WATERMARK) ?? 0;
    const POISONED = "9999-01-01T00:00:00.000+0000";
    const REALISTIC = WATERMARK;
    const issues = [
      fixtureIssue(1, { updated: POISONED }),
      fixtureIssue(2, { updated: REALISTIC }),
    ];
    const snapshots: JiraSyncEnumerationSnapshot[] = [];
    const harness = sourceFor([project("PLAT", issues)], {
      onEnumerated: (snapshot) => {
        snapshots.push(snapshot);
      },
      now: () => NOW_MS,
    });
    const outcome = await harness.source.enumerate(harness.context);
    if (!outcome.ok) throw new Error("expected ok enumeration");
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.providerWatermark).toBe(REALISTIC);
  });

  // KEIKO-0435: a persisted providerWatermark that itself lies in the far future (poisoned from a
  // previous run) must be treated as unusable — force a full re-fetch rather than carry every
  // subsequent entry forward and freeze content updates in perpetuity.
  it("forces a full re-fetch when the persisted watermark itself is in the far future", async () => {
    const NOW_MS = parseJiraProviderTimestampMs(WATERMARK) ?? 0;
    const POISONED_WATERMARK = "9999-01-01T00:00:00.000+0000";
    const issues = [
      fixtureIssue(1, { updated: BEFORE_OVERLAP }),
      fixtureIssue(2, { updated: BEFORE_OVERLAP }),
    ];
    const harness = sourceFor([project("PLAT", issues)], {
      incremental: {
        providerWatermark: POISONED_WATERMARK,
        knownItemKeys: ["jira:cred-test:10001", "jira:cred-test:10002"],
      },
      now: () => NOW_MS,
    });
    const outcome = await harness.source.enumerate(harness.context);
    if (!outcome.ok) throw new Error("expected ok enumeration");
    expect(outcome.refs.map((ref) => ref.issueId)).toStrictEqual(["10001", "10002"]);
  });
});

describe("fetchItem — issue documents, metadata, and the failure matrix", () => {
  const RICH_FIELDS: Record<string, unknown> = {
    status: { name: "In Progress" },
    issuetype: { name: "Bug" },
    assignee: { displayName: "Alice Example" },
    labels: ["auth"],
    priority: { name: "High" },
    timetracking: { originalEstimate: "1w", remainingEstimate: "2d" },
    parent: { key: "PLAT-1" },
    subtasks: [{ key: "PLAT-3" }],
    issuelinks: [{ type: { outward: "blocks" }, outwardIssue: { key: "PLAT-9" } }],
  };

  it("composes one document per issue: KEY: summary title, metadata line, description, ordered comments, browse link", async () => {
    const issue = fixtureIssue(2, {
      summary: "Fix login flow",
      extraFields: RICH_FIELDS,
      descriptionAdf: {
        type: "doc",
        version: 1,
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Steps below." }] },
          {
            type: "bulletList",
            content: [
              {
                type: "listItem",
                content: [{ type: "paragraph", content: [{ type: "text", text: "First" }] }],
              },
            ],
          },
        ],
      },
      comments: [
        {
          author: "Alice Example",
          created: "2026-05-01T10:22:33.000+0000",
          bodyAdf: adf("First comment."),
        },
        {
          author: "Bob Reporter",
          created: "2026-05-02T08:00:00.000+0000",
          bodyAdf: adf("Second comment."),
        },
      ],
    });
    const harness = sourceFor([project("PLAT", [issue])]);
    const item = await fetchedItem(harness, issue.issueId);
    expect(item.title).toBe("PLAT-2: Fix login flow");
    expect(item.relativePath).toBe(`issues/${issue.issueId}.html`);
    expect(item.webuiPath).toBe("/browse/PLAT-2");
    expect(item.contentHtml).toContain("Status: In Progress | Type: Bug | Priority: High");
    expect(item.contentHtml).toContain("Remaining estimate: 2d");
    expect(item.contentHtml).toContain("Steps below.");
    expect(item.contentHtml).toContain("- First");
    const firstComment = item.contentHtml.indexOf("Alice Example — 2026-05-01T10:22:33.000+0000");
    const secondComment = item.contentHtml.indexOf("Bob Reporter — 2026-05-02T08:00:00.000+0000");
    expect(firstComment).toBeGreaterThan(-1);
    expect(secondComment).toBeGreaterThan(firstComment);
    const metadata = JSON.parse(item.citationMetadataJson ?? "{}") as Record<string, unknown>;
    expect(metadata).toMatchObject({
      issueKey: "PLAT-2",
      status: "In Progress",
      issueType: "Bug",
      labels: ["auth"],
      remainingEstimate: "2d",
      parentKey: "PLAT-1",
      subtaskKeys: ["PLAT-3"],
      linkedIssues: [{ linkType: "blocks", issueKey: "PLAT-9" }],
    });
  });

  it("captures absence: an issue without optional fields yields minimal metadata and no empty sections", async () => {
    const issue = fixtureIssue(7, { descriptionAdf: undefined });
    const harness = sourceFor([project("PLAT", [issue])]);
    const item = await fetchedItem(harness, issue.issueId);
    const metadata = JSON.parse(item.citationMetadataJson ?? "{}") as Record<string, unknown>;
    expect(metadata.issueKey).toBe("PLAT-7");
    expect(metadata.parentKey).toBeUndefined();
    expect(metadata.subtaskKeys).toBeUndefined();
    expect(metadata.linkedIssues).toBeUndefined();
    expect(metadata.remainingEstimate).toBeUndefined();
    expect(item.contentHtml).not.toContain("data-connector-description");
    expect(item.contentHtml).not.toContain("data-connector-comments");
  });

  it("classifies the per-issue failure matrix: 401 fatal, 403 denied, 404 missing, 429 rate-limited, 5xx unavailable, timeout, malformed", async () => {
    const issues = [
      fixtureIssue(1, { bodyStatus: 401 }),
      fixtureIssue(2, { bodyStatus: 403 }),
      fixtureIssue(3, { bodyStatus: 500 }),
      fixtureIssue(4, { malformedBody: true }),
      fixtureIssue(5, { bodyStatus: 429 }),
    ];
    const harness = sourceFor([project("PLAT", issues)]);
    await expect(fetchedItemOutcome(harness, "10001")).resolves.toStrictEqual({
      kind: "fatal",
      reason: "auth-failed",
    });
    await expect(fetchedItemOutcome(harness, "10002")).resolves.toStrictEqual({
      kind: "skipped",
      reason: "permission-denied",
    });
    await expect(fetchedItemOutcome(harness, "99999")).resolves.toStrictEqual({ kind: "missing" });
    await expect(fetchedItemOutcome(harness, "10003")).resolves.toStrictEqual({
      kind: "skipped",
      reason: "unavailable",
    });
    await expect(fetchedItemOutcome(harness, "10004")).resolves.toStrictEqual({
      kind: "skipped",
      reason: "malformed-payload",
    });
    await expect(fetchedItemOutcome(harness, "10005")).resolves.toStrictEqual({
      kind: "skipped",
      reason: "rate-limited",
    });
    const timeoutSource = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    await expect(
      timeoutSource.fetchItem(
        { itemKey: "jira:cred-test:1", issueId: "1" },
        contextFor(() => Promise.resolve({ kind: "timeout" })),
      ),
    ).resolves.toStrictEqual({ kind: "skipped", reason: "timeout" });
  });

  // #4353: the server's identity read decides a Data Center 401. An unsettled one stops the run
  // without blaming the token; a confirmed one is this item's missing permission.
  it.each([
    ["unconfirmed", { kind: "fatal", reason: "auth-unverified" }],
    ["confirmed", { kind: "skipped", reason: "permission-denied" }],
    [undefined, { kind: "fatal", reason: "auth-failed" }],
  ] as const)("maps a 401 with identity decision %s", async (authentication, expected) => {
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const outcome = await source.fetchItem(
      { itemKey: "jira:cred-test:1", issueId: "1" },
      contextFor(() =>
        Promise.resolve({
          kind: "response",
          status: 401,
          bodyText: "",
          bodyBytes: 0,
          truncated: false,
          ...(authentication === undefined ? {} : { authentication }),
        }),
      ),
    );
    expect(outcome).toStrictEqual(expected);
  });

  it("skips a transport-truncated issue payload with bounds-exceeded", async () => {
    const source = createJiraSyncSource({
      baseUrl: BASE_URL,
      connectorId: "cred-test",
      projectKeys: ["PLAT"],
    });
    const outcome = await source.fetchItem(
      { itemKey: "jira:cred-test:1", issueId: "1" },
      contextFor(() =>
        Promise.resolve({
          kind: "response",
          status: 200,
          bodyText: '{"id":"1"',
          bodyBytes: 9,
          truncated: true,
        }),
      ),
    );
    expect(outcome).toStrictEqual({ kind: "skipped", reason: "bounds-exceeded" });
  });

  it("degrades comment failures to an issue without comments (the body remains citable)", async () => {
    const issue = fixtureIssue(3, { comments: [{ author: "A", created: "t", bodyAdf: adf("c") }] });
    const harness = sourceFor(
      [project("PLAT", [issue])],
      {},
      {
        override: (request) =>
          request.url.includes("/comment")
            ? { kind: "response", status: 500, bodyText: "", bodyBytes: 0, truncated: false }
            : undefined,
      },
    );
    const item = await fetchedItem(harness, issue.issueId);
    expect(item.contentHtml).toContain("Description of issue 3.");
    expect(item.contentHtml).not.toContain("data-connector-comments");
  });

  // KEIKO-0295: a hostile comment listing whose length exceeds Node's argument-count limit
  // must never crash the lane through a `push(...comments)` RangeError. The lane's fail-closed
  // contract requires every provider condition to classify to an outcome.
  it("does not throw when a comment page carries more entries than the argument-count limit (KEIKO-0295)", async () => {
    const issue = fixtureIssue(11, {
      comments: [{ author: "A", created: "t", bodyAdf: adf("c") }],
    });
    // A page-count of `n` triggers `push(...comments)` with `n` positional arguments once the
    // buffer flushes. 200 000 exceeds every observed V8 argument-count cap by a safe margin
    // (empirically the ceiling sits between 65 535 and 131 071 depending on stack size); the
    // pre-fix code raises `RangeError: too many arguments` here and the exception escapes the
    // lane.
    const hostileCommentPageBody = JSON.stringify({
      startAt: 0,
      maxResults: 100,
      total: 200_000,
      comments: Array.from({ length: 200_000 }, (_, index) => ({
        id: `hostile-${String(index)}`,
        author: { displayName: "X" },
        created: "2026-05-01T10:00:00.000+0000",
        body: adf(`c${String(index)}`),
      })),
    });
    const harness = sourceFor(
      [project("PLAT", [issue])],
      {},
      {
        override: (request) =>
          request.url.includes("/comment")
            ? {
                kind: "response",
                status: 200,
                bodyText: hostileCommentPageBody,
                bodyBytes: hostileCommentPageBody.length,
                truncated: false,
              }
            : undefined,
      },
    );
    // The fetch must resolve (never reject) — regardless of whether the composed item includes
    // comments or not, the classification contract is preserved.
    await expect(fetchedItemOutcome(harness, issue.issueId)).resolves.toBeDefined();
  });

  it("skips an issue whose payload carries an unsafe key as malformed-payload", async () => {
    const issue = fixtureIssue(9, { key: "not a key!" });
    const harness = sourceFor([project("PLAT", [issue])]);
    await expect(fetchedItemOutcome(harness, issue.issueId)).resolves.toStrictEqual({
      kind: "skipped",
      reason: "malformed-payload",
    });
  });

  it("bounds and indexes the 10k-node hostile ADF document within a wall-clock budget, with an explicit degradation marker", async () => {
    const issue = fixtureIssue(6, { descriptionAdf: buildHostileJiraAdfDocument(10_000) });
    const harness = sourceFor([project("PLAT", [issue])]);
    const startedAt = performance.now();
    const item = await fetchedItem(harness, issue.issueId);
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    expect(item.byteLength).toBeLessThanOrEqual(2_000_000);
    expect(item.contentHtml).toContain("hostile breadth node 0");
    // The fixture's 100-deep chain exceeds the converter depth cap: bounded, marked, indexed.
    expect(item.contentHtml).toContain("[Content truncated: conversion limits reached]");
  });

  it("truncates a node-budget-exceeding hostile document with an explicit conversion marker", async () => {
    const issue = fixtureIssue(8, { descriptionAdf: buildHostileJiraAdfDocument(45_000) });
    const harness = sourceFor([project("PLAT", [issue])]);
    const item = await fetchedItem(harness, issue.issueId);
    expect(item.contentHtml).toContain("[Content truncated: conversion limits reached]");
  });
});

// Recursively counts every object carrying a `type` property, mirroring how the fixture's own
// header describes its contents ("a deterministic >= totalNodes-node ADF document").
function countAdfTypedNodes(value: unknown): number {
  if (Array.isArray(value)) {
    return value.reduce((sum: number, entry) => sum + countAdfTypedNodes(entry), 0);
  }
  if (typeof value !== "object" || value === null) return 0;
  const record = value as Record<string, unknown>;
  let count = "type" in record ? 1 : 0;
  for (const key of Object.keys(record)) {
    count += countAdfTypedNodes(record[key]);
  }
  return count;
}

describe("buildHostileJiraAdfDocument — node-count floor", () => {
  it("returns at least the requested node count for the hostile ADF document (KEIKO-0723)", () => {
    // Regression for KEIKO-0723: the header claims ">= totalNodes nodes"; the former 120-node
    // reservation for the 102-node depth chain, combined with floor-rounding the breadth-pair
    // remainder, produced 17 fewer nodes than requested for every input (e.g. exactly 9,983 for
    // totalNodes=10,000, verified against the pre-fix formula) — silently failing the very
    // "10k-node hostile document" acceptance criterion this fixture exists to satisfy.
    for (const totalNodes of [1_000, 10_000, 20_000]) {
      const count = countAdfTypedNodes(buildHostileJiraAdfDocument(totalNodes));
      expect(count).toBeGreaterThanOrEqual(totalNodes);
    }
  });
});

async function fetchedItemOutcome(
  harness: ReturnType<typeof sourceFor>,
  issueId: string,
): Promise<unknown> {
  return harness.source.fetchItem(
    { itemKey: `jira:cred-test:${issueId}`, issueId },
    harness.context,
  );
}

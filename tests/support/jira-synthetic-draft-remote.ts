import { vi, type Mock } from "vitest";
import {
  field,
  fixtureLinkOperationCount,
  jiraTooManyLinkOperationsBody,
  LINKS_FIELD,
} from "./jira-managed-remote.js";

/** A hermetic Jira site for backlog drafts: create metadata, identity search and issue create. */
export const SYNTHETIC_JIRA_BASE_URL = "https://jira.example.invalid";
const CREATE_FIELDS = [
  field("project", "project", true),
  field("issuetype", "issuetype", true),
  field("summary", "string", true),
  field("description", "string"),
  { ...field("parent", "issuelink"), schema: { type: "issuelink", system: "parent" } },
  {
    ...field("labels", "array"),
    operations: ["set", "add", "remove"],
    schema: { type: "array", items: "string", system: "labels" },
  },
  LINKS_FIELD,
];

export interface StoredIssue {
  readonly key: string;
  readonly id: string;
  readonly fields: Record<string, unknown>;
}
export interface SyntheticJira {
  readonly fetch: Mock<typeof fetch>;
  readonly issues: StoredIssue[];
  readonly posts: () => readonly Record<string, unknown>[];
  /** Summaries Jira refuses on create, with its own field error. */
  readonly refuse: Set<string>;
  /** Summaries answered with a raw status and body that is no Jira error document (a proxy, a 5xx). */
  readonly refuseRaw: Map<string, { readonly status: number; readonly body: string }>;
  /** Issue keys Jira cannot link (answered as missing). */
  readonly refuseLinks: Set<string>;
  /**
   * The issue types the project read lists, when a test wants a Jira that names them. Unset, the
   * project read lists none, as Jira may answer: a partial list would make every type a template
   * names but the list omits unresolved (#4354), which is no part of the chains using this remote.
   */
  issueTypes: { id: string; name: string }[] | undefined;
}
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}
/** `POST /issueLink`: the inward issue is the source, as a real Data Center reads it back. */
function linkIssues(
  issues: StoredIssue[],
  body: Record<string, unknown>,
  refused: ReadonlySet<string>,
): Response {
  const source = issues.find((issue) => issue.key === (body.inwardIssue as { key: string }).key);
  const target = issues.find((issue) => issue.key === (body.outwardIssue as { key: string }).key);
  if (
    source === undefined ||
    target === undefined ||
    refused.has(source.key) ||
    refused.has(target.key)
  )
    return json({ errorMessages: ["Issue Does Not Exist"], errors: {} }, 404);
  const store = (issue: StoredIssue, link: Record<string, unknown>): void => {
    const links = (issue.fields.issuelinks as unknown[] | undefined) ?? [];
    issue.fields.issuelinks = [
      ...links,
      { id: String(30000 + links.length), type: body.type, ...link },
    ];
  };
  store(source, { outwardIssue: { key: target.key } });
  store(target, { inwardIssue: { key: source.key } });
  return new Response(null, { status: 201 });
}
/** Jira reads an added link back with the other issue on its own side. */
export function storedDraftFields(body: {
  fields: Record<string, unknown>;
  update?: { issuelinks?: { add: Record<string, unknown> }[] };
}): Record<string, unknown> {
  const links = body.update?.issuelinks;
  // Jira's search projection returns an explicit null for an unpopulated description.
  const fields = { description: null, ...body.fields };
  if (links === undefined) return fields;
  return {
    ...fields,
    issuelinks: links.map(({ add }, index) => ({ id: String(20000 + index), ...add })),
  };
}

function createIssue(
  issues: StoredIssue[],
  refuse: ReadonlySet<string>,
  refuseRaw: ReadonlyMap<string, { readonly status: number; readonly body: string }>,
  body: { fields: Record<string, unknown> },
): Response {
  const raw = refuseRaw.get(String(body.fields.summary));
  if (raw !== undefined) return new Response(raw.body, { status: raw.status });
  if (refuse.has(String(body.fields.summary)))
    return json({ errors: { summary: "Synthetic refusal" } }, 400);
  // Data Center and Cloud take ONE issuelinks operation per request (JRASERVER-66329).
  const operations = fixtureLinkOperationCount(body);
  if (operations > 1) return json(jiraTooManyLinkOperationsBody(operations), 400);
  const created = {
    key: `SYN-${String(issues.length + 1)}`,
    id: String(10001 + issues.length),
    fields: storedDraftFields(body),
  };
  issues.push(created);
  return json({ key: created.key, id: created.id }, 201);
}
/** The synthetic project's answer; its issue types only when a test asked for a Jira that lists them. */
function projectBody(issueTypes: SyntheticJira["issueTypes"]): Record<string, unknown> {
  return {
    id: "10000",
    key: "SYN",
    name: "Synthetic Project",
    ...(issueTypes === undefined ? {} : { issueTypes }),
  };
}
/**
 * Reads a draft's identity query once and returns the test for one stored issue. A backlog of a
 * thousand issues is searched once per item, so parsing the query per issue made the fixture, not
 * the code under test, the largest cost of the large-draft cases.
 */
function draftQueryMatcher(jql: string): (issue: StoredIssue) => boolean {
  const settled = / AND key = "([^"]+)"$/u.exec(jql)?.[1];
  if (settled !== undefined) return (issue) => issue.key === settled;
  const labels = new Set<unknown>(
    Array.from(jql.matchAll(/labels = "([^"]+)"/gu), (match) => match[1]),
  );
  if (labels.size > 0)
    return (issue) =>
      Array.isArray(issue.fields.labels) && issue.fields.labels.some((label) => labels.has(label));
  const phrase = /summary ~ "\\"(.*)\\""/u.exec(jql)?.[1]?.replace(/\\(["\\])/gu, "$1");
  if (phrase !== undefined) {
    // Jira matches a phrase on whole words, in order, and indexes no punctuation between them:
    // "Item 1" is not found inside "Item 12", and a quote in a title does not break a phrase.
    const words = phrase.split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
    const whole = new RegExp(
      `(?<![\\p{L}\\p{N}])${words.join("[^\\p{L}\\p{N}\\p{M}]+")}(?![\\p{L}\\p{N}])`,
      "u",
    );
    return (issue) => whole.test(String(issue.fields.summary));
  }
  // Without quotes Jira's text match finds every word, wherever it stands.
  const words = /summary ~ "([^\\"]+)"$/u.exec(jql)?.[1]?.split(" ") ?? [];
  return (issue) => {
    // Whole indexed words, as Jira matches them; a part of a word is no match.
    const summary = new Set(
      String(issue.fields.summary)
        .toLowerCase()
        .split(/[^\p{L}\p{N}\p{M}]+/u),
    );
    return words.length > 0 && words.every((word) => summary.has(word));
  };
}

export function matchesDraftQuery(issue: StoredIssue, jql: string): boolean {
  return draftQueryMatcher(jql)(issue);
}

function searchPage(url: URL, issues: readonly StoredIssue[]): Response {
  const found = issues.filter(draftQueryMatcher(url.searchParams.get("jql") ?? ""));
  const startAt = Number(url.searchParams.get("startAt") ?? 0);
  return json({
    startAt,
    maxResults: 50,
    total: found.length,
    issues: found.slice(startAt, startAt + 50),
  });
}

export function syntheticJira(existing: StoredIssue[] = []): SyntheticJira {
  const issues = [...existing];
  const refuse = new Set<string>();
  const refuseRaw = new Map<string, { readonly status: number; readonly body: string }>();
  const refuseLinks = new Set<string>();
  const posted: Record<string, unknown>[] = [];
  const read = (url: URL): Response => {
    if (url.pathname.endsWith("/project/10000")) return json(projectBody(remote.issueTypes));
    if (url.pathname.endsWith("/issuetype/10001")) return json({ id: "10001", name: "Story" });
    if (url.pathname.includes("createmeta"))
      return json({
        values: CREATE_FIELDS,
        start: 0,
        size: 100,
        last: true,
        total: CREATE_FIELDS.length,
      });
    if (url.pathname.endsWith("/search")) return searchPage(url, issues);
    const issue = issues.find((entry) => url.pathname.endsWith(`/issue/${entry.key}`));
    return issue === undefined ? json({}, 404) : json(issue);
  };
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if ((init?.method ?? "GET") === "GET") return Promise.resolve(read(url));
    const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as {
      fields: Record<string, unknown>;
    };
    posted.push(body);
    if (url.pathname.endsWith("/issueLink"))
      return Promise.resolve(linkIssues(issues, body, refuseLinks));
    return Promise.resolve(createIssue(issues, refuse, refuseRaw, body));
  });
  const remote: SyntheticJira = {
    fetch: fetchImpl,
    issues,
    posts: () => posted,
    refuse,
    refuseRaw,
    refuseLinks,
    issueTypes: undefined,
  };
  return remote;
}

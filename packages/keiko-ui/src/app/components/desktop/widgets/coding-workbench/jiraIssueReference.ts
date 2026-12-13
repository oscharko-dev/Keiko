import type { PodChoice } from "../../useJiraPodChoices";

/** A Jira issue the task names, and the ready Jira Pod that can read it. */
export interface JiraIssueSuggestion {
  readonly key: string;
  readonly pod: PodChoice;
  /** A link named the Pod's site; otherwise a bare key matched the only ready Pod. */
  readonly fromLink: boolean;
}

// A Jira issue key: the project key (a capital letter, then capitals, digits or "_") and a number.
const ISSUE_KEY = /\b([A-Z][A-Z0-9_]{1,19})-[1-9]\d{0,8}\b/gu;
// Standards and encodings read like keys ("UTF-8", "SHA-256"); a bare one never names an issue.
const NOT_A_PROJECT = new Set([
  "AES",
  "CVE",
  "ECMA",
  "HTTP",
  "IEC",
  "ISO",
  "RFC",
  "RSA",
  "SHA",
  "TLS",
  "UTF",
]);
// A link to one issue on a Jira site: `/browse/KEY-1` or a board's `selectedIssue=KEY-1`. Links are
// found by a single linear scan and read by the URL parser, so no pattern can backtrack.
const ISSUE_SCAN_MAX_CHARS = 4096;
const LINK_CANDIDATE = /\bhttps?:\/\/[^\s<>"')\]]+/gu;
const EXACT_ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-[1-9]\d{0,8}$/u;
const BROWSE_PREFIX = "/browse/";

interface IssueLink {
  readonly url: string;
  readonly key: string;
}

function issueKeyOf(url: URL): string | undefined {
  const browse = url.pathname.lastIndexOf(BROWSE_PREFIX);
  const segment =
    browse < 0
      ? undefined
      : withoutTrailingSlashes(url.pathname.slice(browse + BROWSE_PREFIX.length));
  const key = segment ?? url.searchParams.get("selectedIssue") ?? undefined;
  return key !== undefined && EXACT_ISSUE_KEY.test(key) ? key : undefined;
}

// The static parse method is newer than the declared browser floor; `canParse` is not, and keeps
// `new URL` from throwing on a malformed candidate.
function parsedUrl(text: string): URL | undefined {
  return URL.canParse(text) ? new URL(text) : undefined;
}

function firstIssueLink(text: string): IssueLink | undefined {
  for (const match of text.matchAll(LINK_CANDIDATE)) {
    const parsed = parsedUrl(match[0]);
    const key = parsed === undefined ? undefined : issueKeyOf(parsed);
    if (key !== undefined) return { url: match[0], key };
  }
  return undefined;
}

function siteOf(url: string): string | undefined {
  const parsed = parsedUrl(url);
  if (parsed === undefined) return undefined;
  return `${parsed.origin}${withoutTrailingSlashes(parsed.pathname)}`.toLowerCase();
}

function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

function podForLink(link: string, pods: readonly PodChoice[]): PodChoice | undefined {
  const target = link.toLowerCase();
  return pods.find((pod) => {
    const site = pod.baseUrl === undefined ? undefined : siteOf(pod.baseUrl);
    return site !== undefined && (target === site || target.startsWith(`${site}/`));
  });
}

/**
 * The Jira Pod to offer for the issue the draft names. A link names its Pod by the Pod's site; a
 * bare key is only matched while exactly one Pod is ready, so Keiko never guesses between sites.
 * Nothing is offered once a Pod is chosen: the person's own choice stands.
 */
export function jiraIssueSuggestion(
  draft: string,
  pods: readonly PodChoice[],
  boundPodId: string | undefined,
): JiraIssueSuggestion | undefined {
  if (boundPodId !== undefined) return undefined;
  const ready = pods.filter((pod) => pod.ready);
  if (ready.length === 0) return undefined;
  // Only the start of a long draft is scanned: an issue a task names comes early, and the scan
  // stays linear for any paste.
  const head = draft.slice(0, ISSUE_SCAN_MAX_CHARS);
  const link = firstIssueLink(head);
  if (link !== undefined) {
    const pod = podForLink(link.url, ready);
    return pod === undefined ? undefined : { key: link.key, pod, fromLink: true };
  }
  const only = ready.length === 1 ? ready[0] : undefined;
  const key = bareIssueKey(head);
  return key === undefined || only === undefined ? undefined : { key, pod: only, fromLink: false };
}

function bareIssueKey(draft: string): string | undefined {
  for (const match of draft.matchAll(ISSUE_KEY)) {
    if (match[1] !== undefined && !NOT_A_PROJECT.has(match[1])) return match[0];
  }
  return undefined;
}

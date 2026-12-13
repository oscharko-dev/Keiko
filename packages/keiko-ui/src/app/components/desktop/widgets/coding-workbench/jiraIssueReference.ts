import type { PodChoice } from "../../useJiraPodChoices";

/** A Jira issue the task names, and the ready Jira Pod that can read it. */
export interface JiraIssueSuggestion {
  readonly key: string;
  readonly pod: PodChoice;
}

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

function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

interface Site {
  readonly origin: string;
  readonly segments: readonly string[];
}

// The origin is canonical (scheme and host lower-cased, default port dropped); path segments stay
// case-sensitive, as a server's context path is.
function siteOf(url: URL): Site {
  return { origin: url.origin, segments: url.pathname.split("/").filter((part) => part !== "") };
}

function siteContains(site: Site, link: Site): boolean {
  return (
    site.origin === link.origin &&
    site.segments.length <= link.segments.length &&
    site.segments.every((segment, index) => link.segments[index] === segment)
  );
}

/**
 * The Pod whose site holds the link: the unique longest matching site, so a Pod under `/team`
 * wins over one at the root of the same host whatever the catalog order. Two Pods on the same
 * site are ambiguous, and the choice stays with the person.
 */
function podForLink(link: string, pods: readonly PodChoice[]): PodChoice | undefined {
  const parsedLink = parsedUrl(link);
  if (parsedLink === undefined) return undefined;
  const target = siteOf(parsedLink);
  let best: PodChoice | undefined;
  let bestDepth = -1;
  let ambiguous = false;
  for (const pod of pods) {
    const parsedSite = pod.baseUrl === undefined ? undefined : parsedUrl(pod.baseUrl);
    const site = parsedSite === undefined ? undefined : siteOf(parsedSite);
    if (site === undefined || !siteContains(site, target)) continue;
    if (site.segments.length === bestDepth) ambiguous = true;
    if (site.segments.length > bestDepth) {
      best = pod;
      bestDepth = site.segments.length;
      ambiguous = false;
    }
  }
  return ambiguous ? undefined : best;
}

/**
 * The Jira Pod to offer for the issue a link in the draft names: the ready Pod whose site the link
 * belongs to. Only a link is unambiguous; a bare key ("PAY-42") reads like many other words
 * ("GPT-4", "UTF-8") and names no site, so it offers nothing. Nothing is offered once a Pod is
 * chosen: the person's own choice stands.
 */
export function jiraIssueSuggestion(
  draft: string,
  pods: readonly PodChoice[],
  boundPodId: string | undefined,
): JiraIssueSuggestion | undefined {
  if (boundPodId !== undefined) return undefined;
  // Only the start of a long draft is scanned: an issue a task names comes early, and the scan
  // stays linear for any paste.
  const link = firstIssueLink(draft.slice(0, ISSUE_SCAN_MAX_CHARS));
  if (link === undefined) return undefined;
  const pod = podForLink(
    link.url,
    pods.filter((choice) => choice.ready),
  );
  return pod === undefined ? undefined : { key: link.key, pod };
}

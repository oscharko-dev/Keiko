import { admitsJiraPick, type JiraPodSnapshot } from "../../podPickAdmission";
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
const LINK_END_PUNCTUATION = new Set(".,;:!?}…‘’“”«»‹›");
const EXACT_ISSUE_KEY = /^[A-Z][A-Z0-9_]{1,19}-[1-9]\d{0,8}$/u;
const BROWSE_PREFIX = "/browse/";
// A bare key counts only where the draft itself says it is a Jira issue: "Jira APP-12" or
// "Jira issue APP-12". Alone, "PAY-42" reads like many other words ("GPT-4", "UTF-8").
const EXPLICIT_JIRA_KEY =
  /\b[Jj][Ii][Rr][Aa][ \t]+(?:[Ii]ssue[ \t]+)?([A-Z][A-Z0-9_]{1,19}-[1-9]\d{0,8})\b/u;

interface IssueLink {
  readonly url: URL;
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

function withoutTrailingPunctuation(candidate: string): string {
  let end = candidate.length;
  while (end > 0 && LINK_END_PUNCTUATION.has(candidate.charAt(end - 1))) end -= 1;
  return candidate.slice(0, end);
}

function withinIssueScan(match: RegExpExecArray): boolean {
  return match.index + match[0].length <= ISSUE_SCAN_MAX_CHARS;
}

function firstIssueLink(text: string): IssueLink | undefined {
  for (const match of text.matchAll(LINK_CANDIDATE)) {
    if (!withinIssueScan(match)) break;
    const url = parsedUrl(withoutTrailingPunctuation(match[0]));
    if (url === undefined) continue;
    const key = issueKeyOf(url);
    if (key !== undefined) return { url, key };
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
function podForLink(link: URL, pods: readonly PodChoice[]): PodChoice | undefined {
  const target = siteOf(link);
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

function linkSuggestion(
  link: IssueLink,
  pods: readonly PodChoice[],
): JiraIssueSuggestion | undefined {
  const pod = podForLink(link.url, pods);
  return pod === undefined ? undefined : { key: link.key, pod };
}

/**
 * The one Jira site an explicitly named key ("Jira APP-12") can mean: only when the catalog holds
 * exactly one Jira Pod. With several sites the key names none of them, and the person chooses.
 */
function soleSiteKey(text: string, pods: readonly PodChoice[]): JiraIssueSuggestion | undefined {
  const match = EXPLICIT_JIRA_KEY.exec(text);
  const key = match !== null && withinIssueScan(match) ? match[1] : undefined;
  const [only, ...others] = pods;
  return key === undefined || only === undefined || others.length > 0
    ? undefined
    : { key, pod: only };
}

/**
 * The Jira Pod to offer for the issue the draft names: for a link, the Pod whose site holds it; for
 * a key the draft calls a Jira issue, the catalog's only Jira Pod. The site is identified across
 * the whole catalog first, so a Pod that is unavailable for a moment is never replaced by another
 * site's; only then is the identified Pod offered, and only while it is ready. Nothing is offered
 * once a Pod is chosen: the person's own choice stands.
 */
export function jiraIssueSuggestion(
  draft: string,
  catalog: JiraPodSnapshot & { readonly pods: readonly PodChoice[] },
  boundPodId: string | undefined,
): JiraIssueSuggestion | undefined {
  if (boundPodId !== undefined) return undefined;
  // Read one character past the scan limit so a cut URL or key cannot masquerade as a whole token.
  const text = draft.slice(0, ISSUE_SCAN_MAX_CHARS + 1);
  const link = firstIssueLink(text);
  // A link names its site; one on a site no Pod reads names none, and no bare key overrides it.
  const { pods } = catalog;
  const identified = link === undefined ? soleSiteKey(text, pods) : linkSuggestion(link, pods);
  return identified !== undefined && admitsJiraPick(catalog, identified.pod.id)
    ? identified
    : undefined;
}

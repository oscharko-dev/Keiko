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
// A link to one issue on a Jira site: `/browse/KEY-1` or a board's `selectedIssue=KEY-1`.
const ISSUE_SCAN_MAX_CHARS = 4096;
const ISSUE_LINK =
  /\bhttps?:\/\/[^\s<>"')\]]+?(?:\/browse\/|[?&]selectedIssue=)([A-Z][A-Z0-9_]{1,19}-[1-9]\d{0,8})\b/u;

function siteOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, "")}`.toLowerCase();
  } catch {
    return undefined;
  }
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
  const link = ISSUE_LINK.exec(head);
  if (link?.[1] !== undefined) {
    const pod = podForLink(link[0], ready);
    return pod === undefined ? undefined : { key: link[1], pod, fromLink: true };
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

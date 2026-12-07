import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { spellsGitHubCredential, type GitHubCheckFailures } from "./checkFailures.js";
import { fitGitHubResult } from "./resultFit.js";
import { githubReadRefusal } from "./refusals.js";

const JOB_TEXT = "Workflow job failed.";
const JOB_DETAIL_NOTE =
  "Workflow job steps could not be read with this connection's permissions. Name the missing detail.";

interface TextBudget {
  remaining: number;
  hidden: number;
  trimmed: boolean;
}

function shown(value: string, budget: TextBudget, cap: number): string {
  const fact = projectGitHubAuthoredText(value, undefined, Math.min(budget.remaining, cap));
  budget.remaining -= Buffer.byteLength(fact.text);
  budget.hidden += fact.hiddenContentCount;
  budget.trimmed ||= fact.trimmed;
  return fact.text;
}

function entryItem(
  entry: GitHubCheckFailures["context"]["entries"][number],
  budget: TextBudget,
): CatalogJsonObject {
  return {
    type: entry.kind,
    id: String(entry.sourceId),
    title: shown(entry.title, budget, 256),
    // The shared text of a job states that a required job failed; this read does not assess requirements.
    text: entry.kind === "job" ? JOB_TEXT : shown(entry.text, budget, 2048),
    ...(entry.path === undefined ? {} : { path: shown(entry.path, budget, 256) }),
    ...(entry.startLine === undefined ? {} : { line: entry.startLine }),
    untrusted: true,
  };
}

/**
 * The failure context as a Chat read: counts and a trusted summary row first, then each bounded
 * provider entry as untrusted data. A credential the transport recognises refuses the whole read.
 */
export function checkFailuresResult(
  failures: GitHubCheckFailures,
  limits: { readonly maxTextBytes: number; readonly maxResultBytes: number },
): ManagedMcpToolResult {
  const { context } = failures;
  const spelled = context.entries.some((entry) =>
    [entry.title, entry.text, entry.path ?? ""].some((text) =>
      spellsGitHubCredential(failures.confidential, text),
    ),
  );
  if (spelled) return githubReadRefusal("credential-reflected");
  const budget: TextBudget = { remaining: limits.maxTextBytes, hidden: 0, trimmed: false };
  const entries = context.entries.map((entry) => entryItem(entry, budget));
  const summary: CatalogJsonObject = {
    type: "summary",
    commit: context.headSha,
    base: context.baseSha,
    checkCount: failures.failedCheckCount,
    status: context.completeness.complete ? "complete" : "incomplete",
    ...(failures.jobDetailUnavailable ? { text: JOB_DETAIL_NOTE } : {}),
  };
  const data = {
    outcome: "succeeded",
    operation: "github.check-failures",
    repository: context.repository,
    hiddenContentCount: budget.hidden,
    nativeRefused: false,
    truncated: budget.trimmed || !context.completeness.complete || failures.jobDetailUnavailable,
    revision: context.headSha,
    baseRevision: context.baseSha,
  };
  const fitted = fitGitHubResult(data, [summary, ...entries], limits.maxResultBytes);
  return fitted === undefined
    ? githubReadRefusal("github-response-unavailable", { truncated: true })
    : { data: fitted };
}

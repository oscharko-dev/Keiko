import { jiraBrowseUrl } from "@oscharko-dev/keiko-connectors";
import {
  resolveGitHubRepository,
  type GitHubRepositoryScope,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { GitHubCatalogContext } from "./chatCatalogRuntime.js";

interface LinkPlan {
  readonly kind: "links";
  readonly issueKey: string;
  readonly issueUrl: string;
  readonly value: CatalogJsonObject;
  readonly repository: string;
  readonly repositoryId: number;
  readonly scope: GitHubRepositoryScope;
  readonly number: number;
  readonly retained: boolean;
}
type Plan =
  LinkPlan | { readonly kind: "outside-scope" } | { readonly kind: "ambiguous" } | undefined;
interface Intent {
  readonly text: string;
  readonly jiraBase: string;
  readonly githubBase: string;
  readonly scope: GitHubRepositoryScope;
  readonly target: GitHubCatalogContext["explicitPull"];
  readonly retained: boolean;
}

const LINK_INTENT =
  /\b(?:link(?:ing)?|connect|cross-link|verknüpf\p{L}*|verlink\p{L}*|verbinde\p{L}*)\b/iu;
const ISSUE_KEY = /\b[A-Z][A-Z0-9_]{0,63}-[1-9]\d{0,14}\b/gu;

function remoteValue(
  githubBase: string,
  repository: string,
  id: number,
  number: number,
): CatalogJsonObject {
  return {
    globalId: `keiko:github:pull:${sha256Hex(canonicalise({ githubBase, id, number }))}`,
    title: `${repository}#${String(number)}`,
    url: `${githubBase}/${repository}/pull/${String(number)}`,
    applicationType: null,
    applicationName: "GitHub",
    relationship: null,
    summary: null,
    iconUrl: null,
    iconTitle: null,
    resolved: null,
    statusIconUrl: null,
    statusIconTitle: null,
    statusIconLink: null,
  };
}

function multipleLinkTargets(target: NonNullable<Intent["target"]>): boolean {
  return (
    target.links !== undefined ||
    (target.numbers?.length ?? 0) > 0 ||
    (target.others?.length ?? 0) > 0
  );
}

/** Destinations are composed solely from the current Pod endpoints, allowed repository and
 * the selector in the person's message. Neither native content nor the model supplies a URL. */
export function planJiraPullLink(input: Intent): Plan {
  if (!LINK_INTENT.test(input.text)) return undefined;
  const keys = new Set(input.text.match(ISSUE_KEY));
  const [issueKey] = keys;
  if (issueKey === undefined) return undefined;
  const target = input.target;
  if (!target && !/\b(?:pull request|PR|GitHub)\b/iu.test(input.text)) return undefined;
  if (keys.size !== 1 || !target || multipleLinkTargets(target)) return { kind: "ambiguous" };
  const repo = resolveGitHubRepository(input.scope, target.repository);
  if (!repo) return { kind: "outside-scope" };
  const issueUrl = jiraBrowseUrl(input.jiraBase, issueKey);
  if (!issueUrl) return { kind: "ambiguous" };
  const repository = `${repo.owner}/${repo.name}`;
  return {
    kind: "links",
    issueKey,
    issueUrl,
    repository,
    repositoryId: repo.id,
    scope: input.scope,
    number: target.number,
    retained: input.retained,
    value: remoteValue(input.githubBase, repository, repo.id, target.number),
  };
}

export function jiraPullLinkGuidance(plan: Plan): string {
  if (!plan) return "";
  if (plan.kind === "outside-scope")
    return "The person's pull request is outside the GitHub Pod's repository set. Explain this refusal before taking either link action.";
  if (plan.kind === "ambiguous")
    return "For a two-way link, ask for one Jira issue key and one pull request URL belonging to the attached GitHub Pod.";
  const current = plan.retained
    ? "This Chat retains GitHub content. If the Jira link is absent, explain that a new Chat with both Pods is required to create it. If the exact Jira link already exists, finish the GitHub direction."
    : "Read the actor and run jira_remote_links on the exact issue before any GitHub content reads. The turn verifies the native PR identity privately before a write. When the exact link is absent, use jira_upsert_remote_link with expectAbsent true, the current actor, and the complete value below. After confirmation, call jira_remote_links again on the same issue and global ID to verify the exact native value.";
  return [
    `For the requested two-way link of ${plan.issueKey} to ${plan.repository}#${String(plan.number)}, inspect the Jira remote link with the specified global ID. ${current}`,
    `Use this exact Jira remote link value: ${JSON.stringify(plan.value)}.`,
    `Once the Jira side is verified, read the scoped GitHub PR and its issue comments. If the issue link is missing, call github_write with github_comment_issue for that repository and number, with this exact comment body: ${plan.issueUrl}.`,
    "Report the independent readback for each direction. If one side fails or is declined, keep the first link and identify the remaining side. Never repeat an uncertain write.",
  ].join(" ");
}

function exactJiraWrite(plan: LinkPlan, args: Readonly<Record<string, unknown>>): boolean {
  return (
    !plan.retained &&
    args.issueIdOrKey === plan.issueKey &&
    args.expectAbsent === true &&
    args.expected === undefined &&
    args.value !== undefined &&
    canonicalise(args.value) === canonicalise(plan.value)
  );
}

function commentOperation(value: unknown): boolean {
  return value === "github.comment-issue" || value === "github_comment_issue";
}

export function jiraPullLinkCallAllowed(
  plan: Plan,
  call: { readonly name: string; readonly arguments: Readonly<Record<string, unknown>> },
): boolean {
  if (plan === undefined) return true;
  if (call.name === "jira_upsert_remote_link")
    return plan.kind === "links" && exactJiraWrite(plan, call.arguments);
  const args = call.arguments;
  if (call.name !== "github_write" || !commentOperation(args.operation)) return true;
  return (
    plan.kind === "links" &&
    resolveGitHubRepository(plan.scope, args.repository)?.id === plan.repositoryId &&
    args.number === plan.number &&
    args.body === plan.issueUrl
  );
}

import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import { foldToolOperationName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { isGitHubPodId } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { WidgetMessageKey } from "@/lib/optional-widget-i18n";

export type GitHubResultRecord = Readonly<Record<string, unknown>>;

const OPERATIONS = new Map<string, WidgetMessageKey>([
  ["github.pull-request", "githubResults.pullRequest"],
  ["github.pull-requests", "githubResults.pullRequests"],
  ["github.review-queue", "githubResults.reviewQueue"],
  ["github.pull-request-diff", "githubResults.diff"],
  ["github.pull-request-commits", "githubResults.commits"],
  ["github.pull-request-files", "githubResults.files"],
  ["github.content", "githubResults.content"],
  ["github.compare", "githubResults.compare"],
  ["github.check-runs", "githubResults.checks"],
  ["github.commit-status", "githubResults.statuses"],
  ["github.reviews", "githubResults.reviews"],
  ["github.pending-review", "githubResults.pendingReview"],
  ["github.review-comments", "githubResults.reviewComments"],
  ["github.issue-comments", "githubResults.comments"],
  ["github.review-threads", "githubResults.reviewThreads"],
]);

const OPERATION_BY_ALIAS = new Map(
  [...OPERATIONS.keys()].map((operation) => [foldToolOperationName(operation), operation]),
);

export function isGitHubToolExchange(exchange: Pick<ChatToolExchange, "call">): boolean {
  const name = foldToolOperationName(exchange.call.name);
  return (
    name === "github_read" ||
    name === "github_discover" ||
    name === "github_describe" ||
    OPERATION_BY_ALIAS.has(name)
  );
}

function record(value: unknown): GitHubResultRecord | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as GitHubResultRecord)
    : undefined;
}

export function gitHubResultText(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function gitHubResultCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function gitHubRepositoryName(value: unknown): string | undefined {
  const slug = gitHubResultText(value);
  return slug !== undefined &&
    /^[A-Za-z0-9][A-Za-z0-9_-]{0,62}\/[A-Za-z0-9._-]{1,100}$/u.test(slug) &&
    !slug.endsWith("/.") &&
    !slug.endsWith("/..")
    ? slug
    : undefined;
}

export interface GitHubScopeAdd {
  readonly podId: string;
  readonly expectedRevision: number;
  readonly repository: string;
}

export interface GitHubResultView {
  readonly title: WidgetMessageKey;
  readonly items: readonly GitHubResultRecord[];
  readonly repository: string | undefined;
  readonly reason: string | undefined;
  readonly trimmed: boolean;
  readonly nativeRefused: boolean;
  readonly hiddenContentCount: number;
  readonly more: boolean;
  readonly scopeAdd: GitHubScopeAdd | undefined;
}

function scopeAddOf(data: GitHubResultRecord): GitHubScopeAdd | undefined {
  if (data.reason !== "repository-outside-scope") return undefined;
  const offered = record(data.scopeAdd);
  const expectedRevision = gitHubResultCount(offered?.expectedRevision);
  const repository = gitHubRepositoryName(offered?.repository);
  if (
    !isGitHubPodId(offered?.podId) ||
    expectedRevision === undefined ||
    expectedRevision === 0 ||
    repository === undefined
  )
    return undefined;
  return { podId: offered.podId, expectedRevision, repository };
}

function operationTitle(
  exchange: ChatToolExchange,
  data: GitHubResultRecord,
): WidgetMessageKey | undefined {
  const operation = data.operation;
  if (typeof operation !== "string") return undefined;
  const canonicalId = exchange.result?.toolRef?.canonicalId;
  const alias = foldToolOperationName(exchange.call.name);
  const fromDispatcher = alias === "github_read" && canonicalId === "keiko.github.read";
  const direct =
    OPERATION_BY_ALIAS.get(alias) === operation &&
    canonicalId === `keiko.${operation.replaceAll("-", ".")}`;
  if (!fromDispatcher && !direct) return undefined;
  return OPERATIONS.get(operation);
}

export function gitHubResultTitle(exchange: ChatToolExchange): WidgetMessageKey | undefined {
  const data = record(exchange.result?.data);
  return data === undefined ? undefined : operationTitle(exchange, data);
}

export function gitHubResultView(exchange: ChatToolExchange): GitHubResultView | undefined {
  const result = exchange.result;
  const data = record(result?.data);
  if (data === undefined) return undefined;
  const title = operationTitle(exchange, data);
  if (title === undefined) return undefined;
  const items = Array.isArray(data.items)
    ? data.items.map(record).filter((item) => item !== undefined)
    : [];
  return {
    title,
    items,
    repository: gitHubRepositoryName(data.repository),
    reason: gitHubResultText(data.reason),
    trimmed: data.truncated === true,
    nativeRefused: data.nativeRefused === true,
    hiddenContentCount: gitHubResultCount(data.hiddenContentCount) ?? 0,
    more:
      gitHubResultCount(data.nextPage) !== undefined ||
      gitHubResultText(data.nextCursor) !== undefined,
    scopeAdd: result?.status === "failed" ? scopeAddOf(data) : undefined,
  };
}

function safeGitHubUrl(link: string): URL | undefined {
  if (!URL.canParse(link)) return undefined;
  const url = new URL(link);
  return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
    ? url
    : undefined;
}

export function gitHubPullRequestHref(
  item: GitHubResultRecord,
  repository: string | undefined,
): string | undefined {
  const link = gitHubResultText(item.url);
  const number = gitHubResultCount(item.number);
  if (repository === undefined || link === undefined || number === undefined) return undefined;
  const url = safeGitHubUrl(link);
  const suffix = `/${repository}/pull/${String(number)}`.toLowerCase();
  return url?.pathname.toLowerCase().endsWith(suffix) === true ? url.toString() : undefined;
}

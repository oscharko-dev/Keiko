import { githubResponseFailure } from "../github-connection-verification.js";
import { githubPullSnapshot, type GitHubListSnapshot } from "./fileListSnapshot.js";
import type { GitHubHttpReadResult } from "./provider.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { githubPullVerificationRequest, type GitHubOperationRequest } from "./requests.js";
import type { GitHubRepository } from "./repositoryScope.js";
import type { GitHubTemplateSubject } from "./reviewTemplates.js";

export type GitHubReviewRead = (request: GitHubOperationRequest) => Promise<GitHubHttpReadResult>;

export interface GitHubReviewPull extends GitHubTemplateSubject {
  readonly number: number;
  readonly snapshot: GitHubListSnapshot;
  readonly authorId: number;
  readonly state: "open" | "closed";
  readonly merged: boolean;
  readonly files: number;
  readonly additions: number;
  readonly deletions: number;
}

export function gitHubJsonObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

type GitHubReviewReadReply =
  Extract<GitHubHttpReadResult, { kind: "response" }> | { readonly reason: GitHubReadRefusal };

export function gitHubReviewReadReply(response: GitHubHttpReadResult): GitHubReviewReadReply {
  if (response.kind === "stale-connection") return { reason: "connection-changed" };
  const failure = githubResponseFailure(response);
  if (failure !== undefined) return { reason: failure.reason };
  return response.kind !== "response" || response.truncated === true
    ? { reason: "github-response-unavailable" }
    : response;
}

function gitHubCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function parsePull(
  body: unknown,
  repository: GitHubRepository,
  number: number,
): GitHubReviewPull | undefined {
  const row = gitHubJsonObject(body);
  const snapshot = githubPullSnapshot(body);
  const base = gitHubJsonObject(row?.base);
  const branch = base?.ref;
  const authorId = gitHubCount(gitHubJsonObject(row?.user)?.id);
  const counts = pullCounts(row);
  if (
    row?.number !== number ||
    snapshot === undefined ||
    typeof branch !== "string" ||
    authorId === undefined ||
    counts === undefined
  )
    return undefined;
  if (row.state !== "open" && row.state !== "closed") return undefined;
  return {
    repository,
    number,
    snapshot,
    branch,
    authorId,
    state: row.state,
    merged: row.merged === true,
    labels: pullLabels(row.labels),
    ...counts,
  };
}

function pullCounts(
  row: Readonly<Record<string, unknown>> | undefined,
): Pick<GitHubReviewPull, "files" | "additions" | "deletions"> | undefined {
  const files = gitHubCount(row?.changed_files);
  const additions = gitHubCount(row?.additions);
  const deletions = gitHubCount(row?.deletions);
  return files === undefined || additions === undefined || deletions === undefined
    ? undefined
    : { files, additions, deletions };
}

function pullLabels(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((label: unknown) => {
    const name = gitHubJsonObject(label)?.name;
    return typeof name === "string" ? [name] : [];
  });
}

export async function readGitHubReviewPull(
  read: GitHubReviewRead,
  repository: GitHubRepository,
  number: number,
): Promise<GitHubReviewPull | { readonly reason: GitHubReadRefusal }> {
  const response = gitHubReviewReadReply(
    await read(githubPullVerificationRequest(repository, number)),
  );
  if ("reason" in response) return response;
  return parsePull(response.body, repository, number) ?? { reason: "github-response-unavailable" };
}

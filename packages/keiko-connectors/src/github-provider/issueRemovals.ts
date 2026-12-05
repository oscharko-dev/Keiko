import {
  isGitHubIssueRemovals,
  type GitHubIssueRemovals,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { compareGitHubText } from "./authoredText.js";
import { repositoryRead } from "./everydayReadback.js";
import { nativeNumber } from "./everydayWire.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

function removedNames(current: unknown, proposed: unknown, property: string): string[] | undefined {
  if (!Array.isArray(current) || !Array.isArray(proposed)) return undefined;
  const kept = new Set(
    proposed.map((value: unknown) => (typeof value === "string" ? value.toLowerCase() : undefined)),
  );
  if (kept.has(undefined)) return undefined;
  const removed: string[] = [];
  for (const item of current) {
    const name = gitHubJsonObject(item)?.[property];
    if (typeof name !== "string" || redactCredentialShapes(name) !== name) return undefined;
    if (!kept.has(name.toLowerCase())) removed.push(name);
  }
  return removed.sort(compareGitHubText);
}

function milestoneToRemove(current: unknown, proposed: unknown): number | null | undefined {
  if (proposed === undefined || current === null) return null;
  const number = gitHubJsonObject(current)?.number;
  if (!nativeNumber(number)) return undefined;
  return number === proposed ? null : number;
}

function removals(
  row: Readonly<Record<string, unknown>>,
  args: GitHubEverydayWriteInput["arguments"],
): GitHubIssueRemovals | undefined {
  const result: {
    removedLabels?: string[];
    removedAssignees?: string[];
    removedMilestone?: number;
  } = {};
  if (args.labels !== undefined) {
    const names = removedNames(row.labels, args.labels, "name");
    if (!names) return undefined;
    result.removedLabels = names;
  }
  if (args.assignees !== undefined) {
    const names = removedNames(row.assignees, args.assignees, "login");
    if (!names) return undefined;
    result.removedAssignees = names;
  }
  const milestone = milestoneToRemove(row.milestone, args.milestone);
  if (milestone === undefined) return undefined;
  if (milestone !== null) result.removedMilestone = milestone;
  return isGitHubIssueRemovals(result) ? result : undefined;
}

export async function previewGitHubIssueRemovals(
  input: GitHubEverydayWriteInput,
  read: GitHubReviewRead,
): Promise<{ issueRemovals?: GitHubIssueRemovals } | { reason: GitHubReadRefusal }> {
  const args = input.arguments;
  if (args.labels === undefined && args.assignees === undefined && args.milestone === undefined)
    return {};
  if (!nativeNumber(args.number)) return { reason: "invalid-arguments" };
  const reply = gitHubReviewReadReply(
    await read(repositoryRead(input.repository.id, "issues/" + String(args.number))),
  );
  if ("reason" in reply) return reply;
  const row = gitHubJsonObject(reply.body);
  if (row?.number !== args.number || !nativeNumber(row.id))
    return { reason: "github-response-unavailable" };
  const issueRemovals = removals(row, args);
  return issueRemovals === undefined
    ? { reason: "github-response-unavailable" }
    : { issueRemovals };
}

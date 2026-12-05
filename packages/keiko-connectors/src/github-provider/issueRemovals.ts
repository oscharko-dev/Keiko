import {
  isGitHubIssueRemovals,
  type GitHubIssueRemovals,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { compareGitHubText, projectGitHubAuthoredText } from "./authoredText.js";
import { repositoryRead } from "./everydayReadback.js";
import { nativeNumber } from "./everydayWire.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

interface Refusal {
  readonly reason: GitHubReadRefusal | "removal-preview-sensitive";
}
type Preview = { readonly issueRemovals?: GitHubIssueRemovals } | Refusal;
const unavailable: Refusal = { reason: "github-response-unavailable" };

function removedNames(current: unknown, proposed: unknown, property: string): string[] | Refusal {
  if (proposed === undefined) return [];
  if (!Array.isArray(current) || !Array.isArray(proposed)) return unavailable;
  const kept = new Set(
    proposed.map((value: unknown) => (typeof value === "string" ? value.toLowerCase() : undefined)),
  );
  if (kept.has(undefined)) return unavailable;
  const removed: string[] = [];
  for (const item of current) {
    const name = gitHubJsonObject(item)?.[property];
    if (typeof name !== "string") return unavailable;
    if (kept.has(name.toLowerCase())) continue;
    if (redactCredentialShapes(name, [], true) !== name)
      return { reason: "removal-preview-sensitive" };
    removed.push(name);
  }
  return removed.sort(compareGitHubText);
}

function milestoneToRemove(current: unknown, proposed: unknown): GitHubIssueRemovals | Refusal {
  if (proposed === undefined || current === null) return {};
  const milestone = gitHubJsonObject(current);
  if (!nativeNumber(milestone?.number)) return unavailable;
  if (milestone.number === proposed) return {};
  const { text } = projectGitHubAuthoredText(milestone.title, undefined, 100);
  return { removedMilestone: milestone.number, ...(text ? { removedMilestoneTitle: text } : {}) };
}

function removals(
  row: Readonly<Record<string, unknown>>,
  args: GitHubEverydayWriteInput["arguments"],
): Preview {
  const labels = removedNames(row.labels, args.labels, "name");
  if ("reason" in labels) return labels;
  const assignees = removedNames(row.assignees, args.assignees, "login");
  if ("reason" in assignees) return assignees;
  const milestone = milestoneToRemove(row.milestone, args.milestone);
  if ("reason" in milestone) return milestone;
  const issueRemovals = {
    ...(labels.length ? { removedLabels: labels } : {}),
    ...(assignees.length ? { removedAssignees: assignees } : {}),
    ...milestone,
  };
  if (!isGitHubIssueRemovals(issueRemovals)) return unavailable;
  return Object.keys(issueRemovals).length ? { issueRemovals } : {};
}

export async function previewGitHubIssueRemovals(
  input: GitHubEverydayWriteInput,
  read: GitHubReviewRead,
): Promise<Preview> {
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
  return removals(row, args);
}

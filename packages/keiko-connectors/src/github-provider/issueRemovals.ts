import {
  isGitHubIssueRemovals,
  type GitHubIssueRemovals,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import type { GitHubEverydayWriteInput } from "./writeDispatcher.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { compareGitHubText, projectGitHubAuthoredText } from "./authoredText.js";
import { repositoryRead } from "./requests.js";
import { nativeNumber } from "./everydayWire.js";
import { gitHubJsonObject, gitHubReviewReadReply, type GitHubReviewRead } from "./reviewPull.js";

interface Refusal {
  readonly reason: GitHubReadRefusal | "removal-preview-sensitive";
}
type Preview = { readonly issueRemovals?: GitHubIssueRemovals } | Refusal;
const unavailable: Refusal = { reason: "github-response-unavailable" };

type Confidential = (text: string) => boolean;
const sensitive: Refusal = { reason: "removal-preview-sensitive" };

function removedName(
  candidate: unknown,
  kept: ReadonlySet<string | undefined>,
  exposesCredential: Confidential,
): string | Refusal | undefined {
  if (typeof candidate !== "string") return unavailable;
  if (exposesCredential(candidate)) return sensitive;
  if (kept.has(candidate.toLowerCase())) return undefined;
  return redactCredentialShapes(candidate, [], true) === candidate ? candidate : sensitive;
}

function removedNames(
  current: unknown,
  proposed: unknown,
  property: string,
  exposesCredential: Confidential,
): string[] | Refusal {
  if (proposed === undefined) return [];
  if (!Array.isArray(current) || !Array.isArray(proposed)) return unavailable;
  const kept = new Set(
    proposed.map((value: unknown) => (typeof value === "string" ? value.toLowerCase() : undefined)),
  );
  if (kept.has(undefined)) return unavailable;
  const removed: string[] = [];
  for (const item of current) {
    const name = removedName(gitHubJsonObject(item)?.[property], kept, exposesCredential);
    if (name === undefined) continue;
    if (typeof name !== "string") return name;
    removed.push(name);
  }
  return removed.sort(compareGitHubText);
}

function milestoneToRemove(
  current: unknown,
  proposed: unknown,
  exposesCredential: Confidential,
): GitHubIssueRemovals | Refusal {
  if (proposed === undefined || current === null) return {};
  const milestone = gitHubJsonObject(current);
  if (!nativeNumber(milestone?.number)) return unavailable;
  if (milestone.number === proposed) return {};
  if (typeof milestone.title === "string" && exposesCredential(milestone.title)) return sensitive;
  const { text } = projectGitHubAuthoredText(milestone.title, undefined, 100);
  if (exposesCredential(text)) return sensitive;
  return { removedMilestone: milestone.number, ...(text ? { removedMilestoneTitle: text } : {}) };
}

function removals(
  row: Readonly<Record<string, unknown>>,
  args: GitHubEverydayWriteInput["arguments"],
  exposesCredential: Confidential,
): Preview {
  const labels = removedNames(row.labels, args.labels, "name", exposesCredential);
  if ("reason" in labels) return labels;
  const assignees = removedNames(row.assignees, args.assignees, "login", exposesCredential);
  if ("reason" in assignees) return assignees;
  const milestone = milestoneToRemove(row.milestone, args.milestone, exposesCredential);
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
  return removals(row, args, reply.exposesCredential ?? ((): boolean => false));
}

/** A failed request may have arrived. Only a state assignment can be reconciled by
 * observing the exact issue again. Never infer absence of a comment or creation. */
export async function inspectGitHubIssueState(
  input: GitHubEverydayWriteInput,
  read: GitHubReviewRead,
): Promise<{ readonly id: number; readonly matches: boolean } | Refusal> {
  const { number, state } = input.arguments;
  if (!nativeNumber(number) || (state !== "closed" && state !== "open")) return unavailable;
  const reply = gitHubReviewReadReply(
    await read(repositoryRead(input.repository.id, "issues/" + String(number))),
  );
  if ("reason" in reply) return reply;
  const row = gitHubJsonObject(reply.body);
  if (row?.number !== number || !nativeNumber(row.id)) return unavailable;
  if (row.pull_request !== undefined) return unavailable;
  if (!issueStatus(row.state)) return unavailable;
  return { id: row.id, matches: row.state === state };
}

function issueStatus(value: unknown): value is "open" | "closed" {
  return value === "open" || value === "closed";
}

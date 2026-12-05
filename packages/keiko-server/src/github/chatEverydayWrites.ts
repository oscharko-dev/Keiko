import {
  parseGitHubPullLink,
  type GitHubEverydayWriteInput,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  executeConfirmedGitHubWrite,
  type ConfirmedGitHubWriteSession,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import { hasGitHubProhibition } from "./reviewIntent.js";

const POLITE = /^(?:(?:please|bitte|can you|could you|would you|kannst du|würdest du)\s+){1,2}/iu;
const PULL_NOUN = /^(?:(?:the|den|diesen)\s+)?(?:pull[ -]?request|pr)\s*/iu;

const MERGE_LOCATION = /^(?:in|im|on|of|von|aus)\s+([\w.-]+\/[\w.-]+)(?:\s+|$)/u;
const MERGE_METHOD =
  /^(?:using|with|via|mit|as|als) (?:a |einem )?(squash|rebase|merge(?:[ -]commit)?)(?:[ -]merge)?(?:\s+|$)/u;

function normalizedMergeMethod(method: string | undefined): string | undefined {
  return method?.startsWith("merge") === true ? "merge-commit" : method;
}

function mergeQualifiers(text: string): string {
  const words = text.trim().toLowerCase().split(/\s+/u);
  const last = words.at(-1);
  if (last === "zusammen" || last === "bitte" || last === "please") words.pop();
  return words.join(" ");
}

/** A command can name its repository and strategy in either order. Consume each qualifier once. */
function mergeSuffix(text: string, input: GitHubEverydayWriteInput): boolean {
  let suffix = mergeQualifiers(text);
  const slug = `${input.repository.owner}/${input.repository.name}`.toLowerCase();
  const location = MERGE_LOCATION.exec(suffix);
  if (location !== null) {
    if (location[1] !== slug) return false;
    suffix = suffix.slice(location[0].length);
  }
  const method = MERGE_METHOD.exec(suffix);
  if (method !== null) {
    if (normalizedMergeMethod(method[1]) !== input.arguments.strategy) return false;
    suffix = suffix.slice(method[0].length);
  }
  if (suffix === "") return true;
  if (location !== null || method === null) return false;
  const last = MERGE_LOCATION.exec(suffix);
  return last?.[1] === slug && last[0] === suffix;
}

/** A merge starts with an affirmative human command and its exact numbered PR, in this turn. */
export function requestedMerge(text: string, input: GitHubEverydayWriteInput): boolean {
  const command = text
    .trim()
    .replace(POLITE, "")
    .replace(/[.!?]$/u, "");
  if (hasGitHubProhibition(command.toLowerCase())) return false;
  const verb = /^(?:(squash|rebase)[ -])?(?:merge(?: bitte)?|führe|merg bitte)\s+/iu.exec(command);
  if (
    verb === null ||
    (verb[1] !== undefined && verb[1].toLowerCase() !== input.arguments.strategy)
  )
    return false;
  const target = command.slice(verb[0].length).replace(PULL_NOUN, "");
  const [reference, ...rest] = target.split(/\s+/u);
  return (
    reference !== undefined &&
    matchesMergeTarget(reference, input) &&
    mergeSuffix(rest.join(" "), input)
  );
}

function matchesMergeTarget(reference: string, input: GitHubEverydayWriteInput): boolean {
  const slug = `${input.repository.owner}/${input.repository.name}`.toLowerCase();
  const link = parseGitHubPullLink(reference, input.binding.endpoints);
  if (link !== undefined) return link.repository === slug && link.number === input.arguments.number;
  const target = /^(?:([\w.-]+\/[\w.-]+)#|#?)([1-9]\d{0,14})$/u.exec(reference);
  return (
    target !== null &&
    Number(target[2]) === input.arguments.number &&
    (target[1] === undefined || target[1].toLowerCase() === slug)
  );
}

export function executeChatGitHubWrite(
  input: GitHubEverydayWriteInput,
  session: Omit<ConfirmedGitHubWriteSession, "requestedMerge"> & { readonly text: string },
): Promise<ManagedMcpToolResult> {
  const { text, ...ports } = session;
  const requested = input.operation === "github.merge-pull-request" && requestedMerge(text, input);
  return executeConfirmedGitHubWrite(input, { ...ports, requestedMerge: requested });
}

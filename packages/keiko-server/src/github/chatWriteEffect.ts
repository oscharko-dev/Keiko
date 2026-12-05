import { isDeepStrictEqual } from "node:util";
import type { GitHubEverydayWriteInput } from "@oscharko-dev/keiko-connectors/github-provider";

const POLITE = /^(?:(?:please|bitte|can you|could you|kannst du) )?/iu;
const EXACT_FIELDS = /^apply github operation (github\.[a-z-]+) with (\{.*\})$/isu;
const CREATE_ISSUE = /^(?:create (?:an? )?issue titled |erstelle (?:ein )?issue mit titel )/iu;

function exactFields(command: string, input: GitHubEverydayWriteInput): boolean {
  const parsed = EXACT_FIELDS.exec(command);
  if (parsed?.[1] !== input.operation || parsed[2] === undefined) return false;
  try {
    const fields: unknown = JSON.parse(parsed[2]);
    return isDeepStrictEqual(fields, input.arguments);
  } catch {
    return false;
  }
}

function exactIssueCreation(command: string, input: GitHubEverydayWriteInput): boolean {
  if (input.operation !== "github.create-issue") return false;
  const { title, body } = input.arguments;
  if (typeof title !== "string") return false;
  if (!isDeepStrictEqual(input.arguments, body === undefined ? { title } : { title, body }))
    return false;
  const prefix = CREATE_ISSUE.exec(command)?.[0];
  if (prefix === undefined) return false;
  const description = command.slice(prefix.length);
  const quotedTitle = JSON.stringify(title);
  if (body === undefined) return description === quotedTitle;
  return (
    typeof body === "string" &&
    [" with body ", " und text "].some(
      (joiner) => description === quotedTitle + joiner + JSON.stringify(body),
    )
  );
}

function exactIssueState(command: string, input: GitHubEverydayWriteInput): boolean {
  if (input.operation !== "github.update-issue") return false;
  const { number, state } = input.arguments;
  if (typeof number !== "number" || !isDeepStrictEqual(input.arguments, { number, state }))
    return false;
  const target = `issue #${String(number)}`;
  const text = command.toLowerCase();
  if (state === "closed") return text === `close ${target}` || text === `schließe ${target}`;
  return state === "open" && (text === `reopen ${target}` || text === `öffne ${target} wieder`);
}

/** An unconfirmed write must match the person's full request, including every proposed field. */
export function exactGitHubWriteEffect(text: string, input: GitHubEverydayWriteInput): boolean {
  const command = text
    .trim()
    .replace(POLITE, "")
    .replace(/[.!?]$/u, "");
  if (input.arguments.repository !== undefined) return exactFields(command, input);
  if (input.repository.id !== input.binding.scope.defaultRepositoryId) return false;
  return (
    exactIssueState(command, input) ||
    exactIssueCreation(command, input) ||
    exactFields(command, input)
  );
}

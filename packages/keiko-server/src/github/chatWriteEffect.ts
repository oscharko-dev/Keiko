import { isDeepStrictEqual } from "node:util";
import { parseJsonRecord } from "@oscharko-dev/keiko-connectors";
import type { GitHubEverydayWriteInput } from "@oscharko-dev/keiko-connectors/github-provider";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";

const POLITE = /^(?:(?:please|bitte|can you|could you|kannst du) ){0,3}/iu;
const EXACT_FIELDS = /^apply github operation (github\.[a-z-]+) with (\{.*\})$/isu;
const CREATE_ISSUE = /^(?:create (?:an? )?issue titled |erstelle (?:ein )?issue mit titel )/iu;
const GERMAN_COMMENT_TARGET =
  /^(kommentiere (?:issue|pr|pull request) #[1-9]\d{0,14}(?: in [\w.-]{1,39}\/[\w.-]{1,100})?): /iu;
const COMMENT_COMMAND =
  /^(comment on (?:issue|pr|pull request) #([1-9]\d{0,14})(?: in ([\w.-]{1,39}\/[\w.-]{1,100}))?): /iu;
const QUOTES = [
  ["'", "'"],
  ["‘", "’"],
  ["“", "”"],
  ["„", "“"],
  ["`", "`"],
] as const;

type Operation = GitHubEverydayWriteInput["operation"];

function quoted(value: string): readonly string[] {
  return [
    JSON.stringify(value),
    ...QUOTES.flatMap(([open, close]) =>
      value.includes(open) || value.includes(close) ? [] : [open + value + close],
    ),
  ];
}

function follows(command: string, prefix: string, values: readonly string[]): boolean {
  return (
    command.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase() &&
    values.includes(command.slice(prefix.length))
  );
}

function strings(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((part) => typeof part === "string");
}

function exactFields(command: string, input: GitHubEverydayWriteInput): boolean {
  const parsed = EXACT_FIELDS.exec(command);
  if (parsed?.[1] !== input.operation || parsed[2] === undefined) return false;
  const fields = parseJsonRecord(parsed[2]);
  return fields !== undefined && isDeepStrictEqual(fields, { ...input.arguments });
}

function titledText(title: string, body: unknown): readonly string[] {
  if (body === undefined) return quoted(title);
  if (typeof body !== "string") return [];
  return quoted(title).flatMap((t) =>
    quoted(body).flatMap((b) => [t + " with body " + b, t + " und text " + b]),
  );
}

function exactIssueCreation(command: string, fields: CatalogJsonObject): boolean {
  const { title, body } = fields;
  if (typeof title !== "string") return false;
  if (!isDeepStrictEqual(fields, body === undefined ? { title } : { title, body })) return false;
  const prefix = CREATE_ISSUE.exec(command)?.[0];
  return prefix !== undefined && follows(command, prefix, titledText(title, body));
}

function issueState(command: string, target: string, state: unknown): boolean {
  const text = command.toLowerCase();
  if (state === "closed")
    return [`close ${target}`, `schließe ${target}`, `mach ${target} zu`].includes(text);
  return state === "open" && (text === `reopen ${target}` || text === `öffne ${target} wieder`);
}

function replaceList(command: string, target: string, field: string, value: unknown): boolean {
  if (!strings(value)) return false;
  if (value.length === 0) return command.toLowerCase() === `clear the ${field} on ${target}`;
  const values = [value.map((name) => JSON.stringify(name)).join(", ")];
  if (value.every((name) => /^[\w./-]+$/u.test(name))) values.push(value.join(", "));
  return (
    follows(command, `replace the ${field} on ${target} with `, values) ||
    follows(command, `set the ${field} on ${target} to `, values)
  );
}

function exactIssueField(command: string, target: string, field: string, value: unknown): boolean {
  if (field === "state") return issueState(command, target, value);
  if (field === "milestone") {
    if (value === null) return command.toLowerCase() === `clear the milestone on ${target}`;
    return (
      typeof value === "number" &&
      follows(command, `set the milestone on ${target} to #`, [String(value)])
    );
  }
  return (
    (field === "labels" || field === "assignees") && replaceList(command, target, field, value)
  );
}

function exactEdit(
  command: string,
  target: string,
  fields: CatalogJsonObject,
  issue: boolean,
): boolean {
  const { number: _number, ...changes } = fields;
  const entries = Object.entries(changes);
  if (entries.length !== 1) return false;
  const entry = entries[0];
  if (entry === undefined) return false;
  const [field, value] = entry;
  if (field === "title" && typeof value === "string")
    return [`rename ${target} to `, `benenne ${target} um in `].some((prefix) =>
      follows(command, prefix, quoted(value)),
    );
  if (field === "body" && typeof value === "string")
    return follows(command, `set the description of ${target} to `, quoted(value));
  return issue
    ? exactIssueField(command, target.toLowerCase(), field, value)
    : exactPullBase(command, target, field, value);
}

function exactPullBase(command: string, target: string, field: string, value: unknown): boolean {
  return (
    field === "base" &&
    typeof value === "string" &&
    follows(command, `change the base of ${target} to `, [value, ...quoted(value)])
  );
}

function numberTargets(number: number): readonly [string, string, string] {
  return [`issue #${String(number)}`, `PR #${String(number)}`, `pull request #${String(number)}`];
}

export function githubWriteTargetText(text: string): string {
  const command = text.trim().replace(POLITE, "");
  return (COMMENT_COMMAND.exec(command) ?? GERMAN_COMMENT_TARGET.exec(command))?.[1] ?? text;
}

function commentEffect(text: string, input: GitHubEverydayWriteInput): boolean {
  const { repository, binding, arguments: args } = input;
  const { repository: _selector, ...fields } = args;
  const { number, body } = fields;
  if (typeof body !== "string") return false;
  if (!isDeepStrictEqual(fields, { number, body })) return false;
  const command = COMMENT_COMMAND.exec(text);
  if (command === null || Number(command[2]) !== number) return false;
  const selected = command[3];
  const targetMatches =
    selected === undefined
      ? repository.id === binding.scope.defaultRepositoryId
      : selected.toLowerCase() === `${repository.owner}/${repository.name}`.toLowerCase();
  if (!targetMatches) return false;
  const payload = text.slice(command[0].length);
  const first = payload.charAt(0);
  const delimited = first === '"' || QUOTES.some(([open]) => first === open);
  return delimited ? quoted(body).includes(payload) : payload === body;
}

function reviewerEffect(
  command: string,
  target: string,
  fields: CatalogJsonObject,
  remove: boolean,
): boolean {
  const { number: _number, reviewers, teamReviewers } = fields;
  const effect = remove ? "remove reviewer " : "request review from ";
  const teamEffect = remove ? "remove team reviewers " : "request review from team ";
  if (strings(reviewers) && reviewers.length > 0 && teamReviewers === undefined)
    return follows(command, effect, [
      reviewers.join(", ") + ` on ${target}`,
      reviewers.map((login) => "@" + login).join(", ") + ` on ${target}`,
    ]);
  return (
    strings(teamReviewers) &&
    teamReviewers.length > 0 &&
    reviewers === undefined &&
    follows(command, teamEffect, [teamReviewers.join(", ") + ` on ${target}`])
  );
}

function pullEffect(
  command: string,
  operation: Operation,
  target: string,
  fields: CatalogJsonObject,
): boolean {
  const { number } = fields;
  if (operation === "github.update-pull-request") return exactEdit(command, target, fields, false);
  if (operation === "github.mark-ready")
    return (
      isDeepStrictEqual(fields, { number }) &&
      [`mark ${target} ready`, `mark ${target} ready for review`].some(
        (phrase) => command.toLowerCase() === phrase.toLowerCase(),
      )
    );
  if (operation === "github.request-reviewers" || operation === "github.remove-reviewers")
    return reviewerEffect(command, target, fields, operation === "github.remove-reviewers");
  return threadEffect(command, operation, target, fields);
}

function threadEffect(
  command: string,
  operation: Operation,
  target: string,
  fields: CatalogJsonObject,
): boolean {
  const { number, threadId } = fields;
  if (typeof threadId !== "string" || !isDeepStrictEqual(fields, { number, threadId }))
    return false;
  if (operation !== "github.resolve-thread" && operation !== "github.reopen-thread") return false;
  const verb = operation === "github.resolve-thread" ? "resolve" : "reopen";
  return follows(command, `${verb} review thread `, [threadId + ` on ${target}`]);
}

function exactPullCreation(command: string, fields: CatalogJsonObject): boolean {
  const { title, body, head, base, draft } = fields;
  if (typeof title !== "string" || typeof head !== "string" || typeof base !== "string")
    return false;
  const expected = {
    title,
    head,
    base,
    ...(body === undefined ? {} : { body }),
    ...(draft === undefined ? {} : { draft }),
  };
  if (!isDeepStrictEqual(fields, expected)) return false;
  const kind = draft === true ? "draft " : "";
  return ["PR", "pull request"].some((noun) =>
    ["open", "create"].some((verb) =>
      follows(
        command,
        `${verb} a ${kind}${noun} from `,
        titledText(title, body).map((text) => `${head} into ${base} titled ${text}`),
      ),
    ),
  );
}

function refEffect(command: string, operation: Operation, fields: CatalogJsonObject): boolean {
  const { branch, commit } = fields;
  if (typeof branch !== "string") return false;
  if (operation === "github.delete-branch")
    return (
      isDeepStrictEqual(fields, { branch }) &&
      follows(command, "delete branch ", [branch, ...quoted(branch)])
    );
  return (
    operation === "github.create-branch" &&
    typeof commit === "string" &&
    isDeepStrictEqual(fields, { branch, commit }) &&
    follows(command, "create branch ", [`${branch} at ${commit}`])
  );
}

const RELEASE_WORDS = [
  { prefix: "create a draft release for tag ", titles: [" titled "], bodies: [" with body "] },
  {
    prefix: "erstelle einen release-entwurf für tag ",
    titles: [" mit Titel ", " mit titel "],
    bodies: [" und Text ", " und text "],
  },
] as const;

/** A release request in one language: its prefix and the title and body words that go with it. */
function releaseForms(
  words: (typeof RELEASE_WORDS)[number],
  tag: string,
  title: string,
  body: unknown,
): readonly string[] {
  if (body !== undefined && typeof body !== "string") return [];
  return words.titles.flatMap((join) =>
    quoted(title).flatMap((t) => {
      const head = `${tag}${join}${t}`;
      if (body === undefined) return [head];
      return quoted(body).flatMap((b) => words.bodies.map((and) => `${head}${and}${b}`));
    }),
  );
}

/**
 * A draft release is named by its tag alone, or with a quoted title and, after it, a quoted body.
 * Each language pairs its own words ("titled"/"with body", "mit Titel"/"und Text").
 */
function exactReleaseDraft(command: string, fields: CatalogJsonObject): boolean {
  const { tag, title, body } = fields;
  if (typeof tag !== "string") return false;
  const named = title === undefined ? { tag } : { tag, title };
  if (!isDeepStrictEqual(fields, body === undefined ? named : { ...named, body })) return false;
  if (title === undefined)
    return body === undefined && RELEASE_WORDS.some((w) => follows(command, w.prefix, [tag]));
  if (typeof title !== "string") return false;
  return RELEASE_WORDS.some((w) => follows(command, w.prefix, releaseForms(w, tag, title, body)));
}

/** A re-run names the workflow run and the pull request in the person's own sentence. */
function exactRerun(command: string, fields: CatalogJsonObject): boolean {
  const { number, runId } = fields;
  if (typeof number !== "number" || typeof runId !== "number") return false;
  if (!isDeepStrictEqual(fields, { number, runId })) return false;
  const run = String(runId);
  const text = command.toLowerCase();
  return numberTargets(number)
    .slice(1)
    .some((target) => {
      const pull = target.toLowerCase();
      return [
        `run the failed jobs of workflow run ${run} of ${pull} again`,
        `rerun the failed jobs of workflow run ${run} of ${pull}`,
        `re-run the failed jobs of workflow run ${run} of ${pull}`,
        `starte die fehlgeschlagenen jobs von workflow-lauf ${run} von ${pull} neu`,
      ].includes(text);
    });
}

function proseEffect(command: string, operation: Operation, fields: CatalogJsonObject): boolean {
  if (operation === "github.rerun-failed-jobs") return exactRerun(command, fields);
  if (operation === "github.create-release") return exactReleaseDraft(command, fields);
  if (operation === "github.create-issue") return exactIssueCreation(command, fields);
  if (operation === "github.create-pull-request") return exactPullCreation(command, fields);
  if (operation === "github.create-branch" || operation === "github.delete-branch")
    return refEffect(command, operation, fields);
  const { number } = fields;
  if (typeof number !== "number") return false;
  const [issue, pr, pull] = numberTargets(number);
  if (operation === "github.update-issue")
    return exactIssueEdit(command, fields, [issue, pr, pull]);
  return [pr, pull].some((target) => pullEffect(command, operation, target, fields));
}

function exactIssueEdit(
  command: string,
  fields: CatalogJsonObject,
  [issue, ...pulls]: ReturnType<typeof numberTargets>,
): boolean {
  if (exactEdit(command, issue, fields, true)) return true;
  const { number: _number, ...changes } = fields;
  const keys = Object.keys(changes);
  const field = keys[0];
  if (keys.length !== 1 || (field !== "labels" && field !== "assignees")) return false;
  return pulls.some((target) => replaceList(command, target.toLowerCase(), field, fields[field]));
}

/**
 * One sentence lifts the card for one re-run of one workflow run in one turn: a run that fails again
 * and is re-run again in the same turn asks. Returns whether `input` may still go without a card.
 */
export function createCardlessRerunLimit(): (input: GitHubEverydayWriteInput) => boolean {
  const used = new Set<string>();
  return (input) => {
    if (input.operation !== "github.rerun-failed-jobs") return true;
    const key = JSON.stringify([input.repository.id, input.arguments.runId]);
    if (used.has(key)) return false;
    used.add(key);
    return true;
  };
}

/** An unconfirmed write must match the person's full request, including every proposed field. */
export function exactGitHubWriteEffect(text: string, input: GitHubEverydayWriteInput): boolean {
  const trimmed = text.trim();
  const raw = trimmed.replace(POLITE, "");
  // A question nobody addressed to Keiko ("Close issue #7?") asks; it never lifts a card. A comment's
  // own text may end in a question mark, so only the other operations are judged here.
  if (input.operation !== "github.comment-issue" && trimmed.endsWith("?") && raw === trimmed)
    return false;
  const command = raw.replace(/[.!?]$/u, "");
  if (exactFields(command, input)) return true;
  const { operation, repository } = input;
  if (operation === "github.comment-issue") return commentEffect(raw, input);
  const { repository: _selector, ...fields } = input.arguments;
  const isDefault = repository.id === input.binding.scope.defaultRepositoryId;
  const location = ` in ${repository.owner}/${repository.name}`;
  const namesRepository = command.toLowerCase().endsWith(location.toLowerCase());
  if (!namesRepository && !isDefault) return false;
  const prose = namesRepository ? command.slice(0, -location.length) : command;
  return proseEffect(prose, operation, fields);
}

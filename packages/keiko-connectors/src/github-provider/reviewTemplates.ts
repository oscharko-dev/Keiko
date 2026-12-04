import { Buffer, isUtf8 } from "node:buffer";
import {
  GITHUB_REVIEW_TEMPLATE_DIRECTORY,
  normalizeGitHubReviewHeading,
  parseGitHubReviewTemplate,
  type GitHubReviewTemplate,
  type GitHubTemplateParseError,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";
import type { GitHubHttpReadResult } from "./provider.js";
import type { GitHubReadRefusal } from "./refusals.js";
import { gitHubJsonObject, gitHubReviewReadReply } from "./reviewPull.js";
import {
  githubContentRequest,
  githubDefaultCommitRequest,
  type GitHubRestReadRequest,
} from "./requests.js";
import type { GitHubRepository } from "./repositoryScope.js";

export type GitHubReviewTemplateRequest = (
  request: GitHubRestReadRequest,
) => Promise<GitHubHttpReadResult>;

export interface GitHubTemplateSubject {
  readonly repository: GitHubRepository;
  readonly branch: string;
  readonly labels: readonly string[];
}

export interface GitHubPersonalTemplate {
  readonly body: string;
  readonly digest: string;
  readonly revision: number;
}

type RemoteSource = {
  readonly kind: "repository" | "organization-repository";
  readonly repository: GitHubRepository;
  readonly commit: string;
  readonly path: string;
};

type GitHubReviewTemplateRevision =
  | RemoteSource
  | {
      readonly kind: "personal";
      readonly digest: string;
      readonly revision: number;
    };

export interface GitHubReviewTemplateCandidate {
  readonly template: GitHubReviewTemplate;
  readonly source: GitHubReviewTemplateRevision;
}

type TemplateSource = GitHubReviewTemplateRevision["kind"];

export interface GitHubTemplateObservation {
  readonly phase: "read" | "parse" | "select";
  readonly source: TemplateSource | "none";
  readonly outcome: "completed" | "unavailable" | "refused" | "advisory";
  readonly count: number;
  readonly reason?: GitHubReadRefusal | GitHubTemplateParseError["code"];
}

interface TemplateOptions {
  readonly request: GitHubReviewTemplateRequest;
  readonly directory?: string;
  readonly page?: number;
  readonly organization?: GitHubRepository;
  readonly personal?: () => readonly GitHubPersonalTemplate[];
  readonly observe?: (observation: GitHubTemplateObservation) => void;
}

export interface GitHubReviewTemplateSelection {
  readonly templates: readonly GitHubReviewTemplateCandidate[];
  readonly errors: readonly GitHubTemplateParseError[];
  readonly unavailable: readonly GitHubReadRefusal[];
  readonly truncated: boolean;
}

interface SelectionWork {
  readonly templates: GitHubReviewTemplateCandidate[];
  readonly errors: GitHubTemplateParseError[];
  readonly unavailable: GitHubReadRefusal[];
  truncated: boolean;
}

const SHA = /^[a-f0-9]{40}$/iu;
const FILE = /^[\p{L}\p{M}\p{N} _.-]{1,180}\.md$/iu;
const NATIVE_DIRECTORY_LIMIT = 1000;
const TEMPLATE_FILES_PER_PAGE = 20;
const MAX_ERRORS = 20;

function unavailable(work: SelectionWork, reason: GitHubReadRefusal): void {
  if (!work.unavailable.includes(reason)) work.unavailable.push(reason);
}

async function defaultCommit(
  request: GitHubReviewTemplateRequest,
  repository: GitHubRepository,
  work: SelectionWork,
): Promise<string | undefined> {
  const response = gitHubReviewReadReply(await request(githubDefaultCommitRequest(repository)));
  if ("reason" in response) {
    unavailable(work, response.reason);
    return undefined;
  }
  const sha = Array.isArray(response.body) ? gitHubJsonObject(response.body[0])?.sha : undefined;
  if (typeof sha === "string" && SHA.test(sha)) return sha.toLowerCase();
  unavailable(work, "github-response-unavailable");
  return undefined;
}

function files(body: readonly unknown[], directory: string): readonly string[] {
  return body
    .flatMap((entry) => {
      const item = gitHubJsonObject(entry);
      const name = item?.name;
      const path = item?.path;
      return item?.type === "file" &&
        typeof name === "string" &&
        FILE.test(name) &&
        path === `${directory}/${name}`
        ? [path]
        : [];
    })
    .sort();
}

async function templatePaths(
  request: GitHubReviewTemplateRequest,
  repository: GitHubRepository,
  directory: string,
  commit: string,
  work: SelectionWork,
): Promise<readonly string[]> {
  const operation = githubContentRequest(repository, directory, commit);
  if (operation === undefined) {
    unavailable(work, "invalid-arguments");
    return [];
  }
  const response = await request(operation);
  if (response.kind === "response" && response.status === 404) return [];
  const result = gitHubReviewReadReply(response);
  if ("reason" in result) {
    unavailable(work, result.reason);
    return [];
  }
  if (!Array.isArray(result.body) || result.body.length >= NATIVE_DIRECTORY_LIMIT) {
    unavailable(work, "github-response-unavailable");
    return [];
  }
  return files(result.body, directory);
}

function decodedBody(value: unknown, path: string): string | undefined {
  const file = gitHubJsonObject(value);
  if (
    file?.type !== "file" ||
    file.path !== path ||
    file.encoding !== "base64" ||
    typeof file.content !== "string"
  )
    return undefined;
  const value64 = file.content.replaceAll(/\s/gu, "");
  const bytes = Buffer.from(value64, "base64");
  if (bytes.toString("base64") !== value64 || !isUtf8(bytes)) return undefined;
  return bytes.toString("utf8");
}

function safeTemplateText(text: string, exposed?: (value: string) => boolean): boolean {
  return exposed?.(text) !== true && redactCredentialShapes(text, [], true) === text;
}

function parseTemplate(
  body: string,
  source: GitHubReviewTemplateRevision,
  options: TemplateOptions,
  work: SelectionWork,
  exposed?: (text: string) => boolean,
): void {
  const parsed = safeTemplateText(body, exposed)
    ? parseGitHubReviewTemplate(body)
    : {
        ok: false as const,
        errors: [{ code: "unsafe-pattern" as const, key: "template", line: 1 }],
      };
  if (parsed.ok) work.templates.push({ template: parsed.template, source });
  else {
    const remaining = MAX_ERRORS - work.errors.length;
    work.errors.push(...parsed.errors.slice(0, remaining));
    work.truncated ||= parsed.errors.length > remaining;
  }
  options.observe?.({
    phase: "parse",
    source: source.kind,
    outcome: parsed.ok ? "completed" : "refused",
    count: parsed.ok ? 1 : parsed.errors.length,
    ...(parsed.ok ? {} : { reason: parsed.errors[0]?.code ?? "invalid-value" }),
  });
}

async function remoteTemplate(
  source: RemoteSource,
  options: TemplateOptions,
  work: SelectionWork,
): Promise<void> {
  const operation = githubContentRequest(source.repository, source.path, source.commit);
  if (operation === undefined) return;
  const response = gitHubReviewReadReply(await options.request(operation));
  if ("reason" in response) {
    unavailable(work, response.reason);
    return;
  }
  const body = decodedBody(response.body, source.path);
  if (body === undefined) unavailable(work, "github-response-unavailable");
  else parseTemplate(body, source, options, work, response.exposesCredential);
}

async function remoteTemplates(
  options: TemplateOptions,
  repository: GitHubRepository,
  kind: RemoteSource["kind"],
  work: SelectionWork,
): Promise<void> {
  const failures = work.unavailable.length;
  const commit = await defaultCommit(options.request, repository, work);
  const directory = options.directory ?? GITHUB_REVIEW_TEMPLATE_DIRECTORY;
  const paths =
    commit === undefined
      ? []
      : await templatePaths(options.request, repository, directory, commit, work);
  const end = (options.page ?? 1) * TEMPLATE_FILES_PER_PAGE;
  const page = paths.slice(end - TEMPLATE_FILES_PER_PAGE, end);
  work.truncated ||= end < paths.length;
  if (commit !== undefined) {
    for (const path of page) {
      await remoteTemplate({ kind, repository, path, commit }, options, work);
      if (work.unavailable.length > failures) break;
    }
  }
  const reason = work.unavailable.length > failures ? work.unavailable.at(-1) : undefined;
  options.observe?.({
    phase: "read",
    source: kind,
    outcome: reason === undefined ? "completed" : "unavailable",
    count: page.length,
    ...(reason === undefined ? {} : { reason }),
  });
}

function matches(
  template: GitHubReviewTemplate,
  subject: GitHubTemplateSubject,
  name: string | undefined,
): boolean {
  const repository = `${subject.repository.owner}/${subject.repository.name}`.toLowerCase();
  const labels = new Set(subject.labels.map((label) => label.toLowerCase()));
  return (
    (name === undefined ||
      normalizeGitHubReviewHeading(template.name) === normalizeGitHubReviewHeading(name)) &&
    (template.repositories.length === 0 ||
      template.repositories.some((candidate) => candidate.toLowerCase() === repository)) &&
    (template.baseBranches.length === 0 || template.baseBranches.includes(subject.branch)) &&
    template.labels.every((label) => labels.has(label.toLowerCase()))
  );
}

function selected(
  work: SelectionWork,
  subject: GitHubTemplateSubject,
  name: string | undefined,
): GitHubReviewTemplateSelection {
  const seen = new Set<string>();
  const templates = work.templates.filter(({ template }) => {
    const key = normalizeGitHubReviewHeading(template.name);
    if (seen.has(key) || !matches(template, subject, name)) return false;
    seen.add(key);
    return true;
  });
  return {
    templates: work.unavailable.length === 0 ? templates : [],
    errors: work.errors,
    unavailable: work.unavailable,
    truncated: work.truncated,
  };
}

function usableOrganization(
  options: TemplateOptions,
  primary: GitHubRepository,
): GitHubRepository | undefined {
  const candidate = options.organization;
  return candidate?.id !== primary.id &&
    candidate?.owner.toLowerCase() === primary.owner.toLowerCase()
    ? candidate
    : undefined;
}

/** Load the first source with applicable templates. Every remote file is tied to a default-branch commit. */
export async function loadGitHubReviewTemplates(
  options: TemplateOptions,
  subject: GitHubTemplateSubject,
  name?: string,
): Promise<GitHubReviewTemplateSelection> {
  const work: SelectionWork = { templates: [], errors: [], unavailable: [], truncated: false };
  await remoteTemplates(options, subject.repository, "repository", work);
  let choice = selected(work, subject, name);
  const organization = usableOrganization(options, subject.repository);
  if (canFallBack(options, choice) && organization !== undefined) {
    await remoteTemplates(options, organization, "organization-repository", work);
    choice = selected(work, subject, name);
  }
  if (canFallBack(options, choice)) {
    personalTemplates(options, work);
    choice = selected(work, subject, name);
  }
  options.observe?.({
    phase: "select",
    source: choice.templates[0]?.source.kind ?? "none",
    outcome: choice.templates.length === 0 ? "advisory" : "completed",
    count: choice.templates.length,
  });
  return choice;
}

function canFallBack(options: TemplateOptions, choice: GitHubReviewTemplateSelection): boolean {
  return (
    (options.page ?? 1) === 1 &&
    choice.templates.length === 0 &&
    choice.unavailable.length === 0 &&
    !choice.truncated
  );
}

function personalTemplates(options: TemplateOptions, work: SelectionWork): void {
  try {
    for (const { body, digest, revision } of options.personal?.() ?? []) {
      parseTemplate(body, { kind: "personal", digest, revision }, options, work);
    }
  } catch {
    const reason = "github-response-unavailable";
    unavailable(work, reason);
    options.observe?.({
      phase: "read",
      source: "personal",
      outcome: "unavailable",
      reason,
      count: 0,
    });
  }
}

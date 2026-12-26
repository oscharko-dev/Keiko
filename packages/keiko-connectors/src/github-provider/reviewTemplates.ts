import { compareGitHubText } from "./authoredText.js";
import { Buffer, isUtf8 } from "node:buffer";
import {
  GITHUB_REVIEW_TEMPLATE_DIRECTORY,
  GITHUB_REVIEW_TEMPLATE_BYTES_MAX,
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

interface RemoteSource {
  readonly kind: "repository" | "organization-repository";
  readonly repository: GitHubRepository;
  readonly commit: string;
  readonly path: string;
}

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
  readonly reason?: GitHubReadRefusal | GitHubTemplateParseError["code"] | "template-not-selected";
}

interface TemplateOptions {
  readonly request: GitHubReviewTemplateRequest;
  readonly directory?: string;
  readonly organization?: GitHubRepository;
  readonly personal?: () => readonly GitHubPersonalTemplate[];
  readonly observe?: (observation: GitHubTemplateObservation) => void;
}

export interface GitHubReviewTemplateSelection {
  readonly templates: readonly GitHubReviewTemplateCandidate[];
  readonly errors: readonly GitHubTemplateParseError[];
  readonly unavailable: readonly GitHubReadRefusal[];
  readonly diagnosticsTruncated: boolean;
}

interface SelectionWork {
  readonly templates: GitHubReviewTemplateCandidate[];
  readonly errors: GitHubTemplateParseError[];
  readonly unavailable: GitHubReadRefusal[];
  diagnosticsTruncated: boolean;
}

const SHA = /^[a-f0-9]{40}$/iu;
const FILE = /^[\p{L}\p{M}\p{N} _.-]{1,180}\.md$/iu;
const NATIVE_DIRECTORY_LIMIT = 1000;
const GITHUB_REVIEW_TEMPLATE_FILES_MAX = 50;
const MAX_ERRORS = 20;

function unavailable(work: SelectionWork, reason: GitHubReadRefusal): void {
  if (!work.unavailable.includes(reason)) work.unavailable.push(reason);
}

function recordTemplateObservation(
  options: TemplateOptions,
  observation: GitHubTemplateObservation,
): void {
  options.observe?.(observation);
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
    .sort(compareGitHubText);
}

async function templatePaths(
  request: GitHubReviewTemplateRequest,
  repository: GitHubRepository,
  directory: string,
  commit: string,
  work: SelectionWork,
): Promise<readonly string[] | "limit-exceeded"> {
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
  if (!Array.isArray(result.body)) {
    unavailable(work, "github-response-unavailable");
    return [];
  }
  return result.body.length >= NATIVE_DIRECTORY_LIMIT
    ? "limit-exceeded"
    : files(result.body, directory);
}

/** `maxBytes` is the owning template contract's limit; a review template's is the default. */
export function decodedBody(
  value: unknown,
  path: string,
  maxBytes: number = GITHUB_REVIEW_TEMPLATE_BYTES_MAX,
): string | { readonly oversized: true } | undefined {
  const file = gitHubJsonObject(value);
  if (file?.type !== "file" || file.path !== path) return undefined;
  if (typeof file.size === "number" && file.size > maxBytes) return { oversized: true };
  if (file.encoding !== "base64" || typeof file.content !== "string") return undefined;
  return decodeTemplateContent(file.content, maxBytes);
}

function decodeTemplateContent(content: string, maxBytes: number): ReturnType<typeof decodedBody> {
  const value64 = content.replaceAll(/\s/gu, "");
  if (value64.length > Math.ceil(maxBytes / 3) * 4) return { oversized: true };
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
    work.diagnosticsTruncated ||= parsed.errors.length > remaining;
  }
  recordTemplateObservation(options, {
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
  else if (typeof body === "string")
    parseTemplate(body, source, options, work, response.exposesCredential);
  else rejectTemplateLimit(options, work, source.kind, "template");
}

/** A remote template file as a review recorded it: one repository, one path, one commit. */
export type GitHubRemoteTemplateOrigin = Extract<
  GitHubReviewTemplateCandidate["source"],
  { readonly commit: string }
>;

/**
 * One template file at the commit a review recorded: the template; absent when the commit or file
 * does not exist there (404/410) or no longer parses; refused with GitHub's reason when the read
 * itself failed (a rate limit, an expired token, a lost connection, an unusable response).
 */
export type GitHubTemplateAtCommit =
  | { readonly kind: "template"; readonly template: GitHubReviewTemplate }
  | { readonly kind: "absent" }
  | { readonly kind: "refused"; readonly reason: GitHubReadRefusal };

const ABSENT: GitHubTemplateAtCommit = { kind: "absent" };

/** Read and parse one template file at the commit a review recorded. */
export async function readGitHubReviewTemplateAtCommit(
  request: GitHubReviewTemplateRequest,
  origin: GitHubRemoteTemplateOrigin,
): Promise<GitHubTemplateAtCommit> {
  const work: SelectionWork = {
    templates: [],
    errors: [],
    unavailable: [],
    diagnosticsTruncated: false,
  };
  await remoteTemplate(origin, { request }, work);
  const failure = work.unavailable[0];
  if (failure !== undefined && failure !== "github-target-not-found")
    return { kind: "refused", reason: failure };
  const template = work.errors.length === 0 ? work.templates[0]?.template : undefined;
  return failure === undefined && template !== undefined ? { kind: "template", template } : ABSENT;
}

function rejectTemplateLimit(
  options: TemplateOptions,
  work: SelectionWork,
  source: TemplateSource,
  key: "directory" | "template",
): void {
  if (work.errors.length === MAX_ERRORS) work.diagnosticsTruncated = true;
  else
    work.errors.push({ code: "limit-exceeded", key, ...(key === "template" ? { line: 1 } : {}) });
  recordTemplateObservation(options, {
    phase: "parse",
    source,
    outcome: "refused",
    count: 1,
    reason: "limit-exceeded",
  });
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
  if (paths === "limit-exceeded" || paths.length > GITHUB_REVIEW_TEMPLATE_FILES_MAX) {
    rejectTemplateLimit(options, work, kind, "directory");
    return;
  }
  if (commit !== undefined)
    await readRemoteTemplates(options, { repository, kind, commit }, work, paths, failures);
  const reason = work.unavailable.slice(failures).at(-1);
  recordTemplateObservation(options, {
    phase: "read",
    source: kind,
    outcome: reason === undefined ? "completed" : "unavailable",
    count: paths.length,
    ...(reason === undefined ? {} : { reason }),
  });
}

function readRemoteTemplates(
  options: TemplateOptions,
  source: Omit<RemoteSource, "path">,
  work: SelectionWork,
  paths: readonly string[],
  failures: number,
): Promise<void> {
  let pending = Promise.resolve();
  for (const path of paths) {
    pending = pending.then(() => {
      if (work.unavailable.length > failures) return;
      return remoteTemplate({ ...source, path }, options, work);
    });
  }
  return pending;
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
    templates: work.unavailable.length === 0 && work.errors.length === 0 ? templates : [],
    errors: work.errors,
    unavailable: work.unavailable,
    diagnosticsTruncated: work.diagnosticsTruncated,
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
  const work: SelectionWork = {
    templates: [],
    errors: [],
    unavailable: [],
    diagnosticsTruncated: false,
  };
  if (await selectRemoteSources(options, subject, work, name)) personalTemplates(options, work);
  const choice = selected(work, subject, name);
  recordTemplateObservation(options, {
    phase: "select",
    source: choice.templates[0]?.source.kind ?? "none",
    outcome: choice.templates.length === 0 ? "advisory" : "completed",
    count: choice.templates.length,
  });
  return choice;
}

/** Show templates before a pull request is selected. Staging still checks its actual branch and labels. */
export async function listGitHubReviewTemplateCatalog(
  options: TemplateOptions,
  repository: GitHubRepository,
): Promise<GitHubReviewTemplateSelection> {
  const work: SelectionWork = {
    templates: [],
    errors: [],
    unavailable: [],
    diagnosticsTruncated: false,
  };
  await remoteTemplates(options, repository, "repository", work);
  if (work.errors.length > 0 || work.unavailable.length > 0) return { ...work, templates: [] };
  let usable = work.templates.length;
  const organization = usableOrganization(options, repository);
  if (organization !== undefined) {
    await remoteTemplates(options, organization, "organization-repository", work);
    if (work.errors.length > 0 || work.unavailable.length > 0)
      return { ...work, templates: work.templates.slice(0, usable) };
    usable = work.templates.length;
  }
  personalTemplates(options, work);
  return work.errors.length === 0 ? work : { ...work, templates: work.templates.slice(0, usable) };
}

async function selectRemoteSources(
  options: TemplateOptions,
  subject: GitHubTemplateSubject,
  work: SelectionWork,
  name: string | undefined,
): Promise<boolean> {
  await remoteTemplates(options, subject.repository, "repository", work);
  if (!canFallBack(selected(work, subject, name))) return false;
  const organization = usableOrganization(options, subject.repository);
  if (organization === undefined) return true;
  await remoteTemplates(options, organization, "organization-repository", work);
  return canFallBack(selected(work, subject, name));
}

function canFallBack(choice: GitHubReviewTemplateSelection): boolean {
  return (
    choice.templates.length === 0 && choice.errors.length === 0 && choice.unavailable.length === 0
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
    recordTemplateObservation(options, {
      phase: "read",
      source: "personal",
      outcome: "unavailable",
      reason,
      count: 0,
    });
  }
}

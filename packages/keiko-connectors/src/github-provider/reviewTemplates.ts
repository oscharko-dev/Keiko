import { compareGitHubText } from "./authoredText.js";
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
  readonly page?: number;
  readonly snapshot?: GitHubReviewTemplateSnapshot;
  readonly organization?: GitHubRepository;
  readonly personal?: () => readonly GitHubPersonalTemplate[];
  readonly observe?: (observation: GitHubTemplateObservation) => void;
}

/** Host-owned state. A later page uses the resolved default-branch commit and exact file list. */
export interface GitHubReviewTemplateSnapshot {
  listing?: TemplateListing;
}

interface TemplateListing extends Omit<RemoteSource, "path"> {
  readonly paths: readonly string[];
  readonly firstPage: number;
  nextPage: number;
  matched: boolean;
}

export interface GitHubReviewTemplateSelection {
  readonly templates: readonly GitHubReviewTemplateCandidate[];
  readonly errors: readonly GitHubTemplateParseError[];
  readonly unavailable: readonly GitHubReadRefusal[];
  /** Files remain in the pinned source listing. */
  readonly truncated: boolean;
  readonly diagnosticsTruncated: boolean;
}

interface SelectionWork {
  readonly templates: GitHubReviewTemplateCandidate[];
  readonly errors: GitHubTemplateParseError[];
  readonly unavailable: GitHubReadRefusal[];
  truncated: boolean;
  diagnosticsTruncated: boolean;
}

const SHA = /^[a-f0-9]{40}$/iu;
const FILE = /^[\p{L}\p{M}\p{N} _.-]{1,180}\.md$/iu;
const NATIVE_DIRECTORY_LIMIT = 1000;
const TEMPLATE_FILES_PER_PAGE = 20;
export const MAX_GITHUB_TEMPLATE_PAGES =
  2 * Math.ceil(NATIVE_DIRECTORY_LIMIT / TEMPLATE_FILES_PER_PAGE);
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
  if (commit === undefined) {
    observeRemotePage(options, kind, work.unavailable.slice(failures), 0);
    return;
  }
  const paths = await templatePaths(options.request, repository, directory, commit, work);
  if (work.unavailable.length !== failures) {
    observeRemotePage(options, kind, work.unavailable.slice(failures), 0);
    return;
  }
  const firstPage = options.page ?? 1;
  const listing: TemplateListing = {
    kind,
    repository,
    commit,
    paths,
    firstPage,
    nextPage: firstPage,
    matched: false,
  };
  if (options.snapshot !== undefined) options.snapshot.listing = listing;
  await listedPage(options, work, listing);
}

async function listedPage(
  options: TemplateOptions,
  work: SelectionWork,
  listing: TemplateListing,
): Promise<void> {
  const failures = work.unavailable.length;
  const end = ((options.page ?? 1) - listing.firstPage + 1) * TEMPLATE_FILES_PER_PAGE;
  const { paths, kind, repository, commit } = listing;
  const page = paths.slice(end - TEMPLATE_FILES_PER_PAGE, end);
  work.truncated ||= end < paths.length;
  await remotePage({ kind, repository, commit }, page, options, work);
  if (work.unavailable.length === failures) listing.nextPage += 1;
  observeRemotePage(options, kind, work.unavailable.slice(failures), page.length);
}

async function remotePage(
  source: Omit<RemoteSource, "path">,
  paths: readonly string[],
  options: TemplateOptions,
  work: SelectionWork,
): Promise<void> {
  const failures = work.unavailable.length;
  for (const path of paths) {
    await remoteTemplate({ ...source, path }, options, work);
    if (work.unavailable.length > failures) return;
  }
}

function observeRemotePage(
  options: TemplateOptions,
  kind: RemoteSource["kind"],
  failures: readonly GitHubReadRefusal[],
  count: number,
): void {
  const reason = failures.at(-1);
  recordTemplateObservation(options, {
    phase: "read",
    source: kind,
    outcome: reason === undefined ? "completed" : "unavailable",
    count,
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
    templates: work.unavailable.length === 0 && work.errors.length === 0 ? templates : [],
    errors: work.errors,
    unavailable: work.unavailable,
    truncated: work.truncated,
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
    truncated: false,
    diagnosticsTruncated: false,
  };
  await loadTemplatePage(options, subject, name, work);
  const choice = selected(work, subject, name);
  const listing = options.snapshot?.listing;
  if (listing !== undefined && choice.templates.length > 0) listing.matched = true;
  recordTemplateObservation(options, {
    phase: "select",
    source: choice.templates[0]?.source.kind ?? "none",
    outcome: choice.templates.length === 0 ? "advisory" : "completed",
    count: choice.templates.length,
  });
  return choice;
}

async function loadTemplatePage(
  options: TemplateOptions,
  subject: GitHubTemplateSubject,
  name: string | undefined,
  work: SelectionWork,
): Promise<void> {
  if ((options.page ?? 1) > 1) {
    const listing = options.snapshot?.listing;
    if (listing === undefined || listing.nextPage !== options.page)
      unavailable(work, "github-response-unavailable");
    else await continueTemplateSource(options, subject, name, work, listing);
  } else {
    if (options.snapshot !== undefined) delete options.snapshot.listing;
    const canTryPersonal = await selectRemoteSources(options, subject, work, name);
    if (canTryPersonal) personalTemplates(options, work);
  }
}

async function continueTemplateSource(
  options: TemplateOptions,
  subject: GitHubTemplateSubject,
  name: string | undefined,
  work: SelectionWork,
  listing: TemplateListing,
): Promise<void> {
  await listedPage(options, work, listing);
  if (listing.matched || !canFallBack(selected(work, subject, name))) return;
  const organization =
    listing.kind === "repository" ? usableOrganization(options, subject.repository) : undefined;
  if (organization !== undefined) {
    await remoteTemplates(options, organization, "organization-repository", work);
    if (!canFallBack(selected(work, subject, name))) return;
  }
  personalTemplates(options, work);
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
    choice.templates.length === 0 &&
    choice.errors.length === 0 &&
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
    recordTemplateObservation(options, {
      phase: "read",
      source: "personal",
      outcome: "unavailable",
      reason,
      count: 0,
    });
  }
}

import {
  GITHUB_REVIEW_BODY_MAX,
  GITHUB_REVIEW_INLINE_MAX,
  type GitHubReviewInlineComment,
  type GitHubReviewLanguage,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { sha256Hex, canonicalise } from "@oscharko-dev/keiko-security/hashing";
import {
  assembleGitHubReviewSections,
  checkGitHubReviewTemplate,
  type GitHubReviewSectionText,
  type GitHubReviewTemplateFinding,
} from "./reviewTemplateCheck.js";
import {
  renderGitHubReviewFacts,
  type GitHubReviewEvidenceLink,
  type GitHubReviewFacts,
} from "./reviewFacts.js";
import { gitHubReviewProse } from "./reviewProse.js";
import { compareGitHubText } from "./authoredText.js";
import type { GitHubReviewTemplateCandidate } from "./reviewTemplates.js";
import type { GitHubTemplateNotice } from "./reviewTurnState.js";

export interface GitHubReviewEvidenceStatement {
  readonly text: string;
  readonly evidence: readonly string[];
}

export interface GitHubReviewContent {
  readonly summary: string;
  readonly details?: string;
  readonly sections: readonly GitHubReviewSectionText[];
  readonly risks: readonly GitHubReviewEvidenceStatement[];
  readonly comments: readonly GitHubReviewInlineComment[];
}

export interface GitHubReviewDraftBody {
  readonly body: string;
  readonly comments: readonly GitHubReviewInlineComment[];
  readonly factBlock: string;
  readonly findings: readonly GitHubReviewTemplateFinding[];
  readonly omittedRisks: number;
  readonly omitted: ReviewOmissions;
  readonly provenance: string;
}

interface ReviewOmissions {
  readonly untemplatedSections: number;
  readonly templatedDetails: number;
  readonly unknownSections: number;
  readonly duplicateSections: number;
}

interface BodyOptions {
  readonly head: string;
  readonly language: GitHubReviewLanguage;
  readonly facts: GitHubReviewFacts;
  readonly input: GitHubReviewContent;
  readonly template?: GitHubReviewTemplateCandidate;
  readonly templateNotice?: GitHubTemplateNotice;
}

interface BodyRefusal {
  readonly reason:
    "empty-summary" | "escaped-line-breaks" | "too-long" | "invalid-arguments" | "keiko-limit";
}

export function normalizeGitHubReviewText(value: string): string {
  return value.replaceAll(/\r\n?/gu, "\n").trim();
}

function escapedBreaksOnly(value: string): boolean {
  if (/[\r\n]/u.test(value)) return false;
  const prose = withoutInlineCode(value).replace(/(?:\b[a-z]:\\|\\\\[\w.-]+\\)[^\s<>"|?*]+/giu, "");
  return (prose.match(/\\n/gu)?.length ?? 0) >= 2;
}

/** GitHub code spans pair delimiter runs of the same length. Their examples are literal text. */
function withoutInlineCode(value: string): string {
  const runs = [...value.matchAll(/\x60+/gu)];
  const next = new Map<number, number>();
  const closing = new Array<number | undefined>(runs.length);
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    const length = runs[index]?.[0].length;
    if (length === undefined) continue;
    closing[index] = next.get(length);
    next.set(length, index);
  }
  const prose: string[] = [];
  let start = 0;
  for (const [index, run] of runs.entries()) {
    if (run.index < start) continue;
    const end = closing[index];
    if (end === undefined) continue;
    const close = runs[end];
    if (close === undefined) continue;
    prose.push(value.slice(start, run.index));
    start = close.index + close[0].length;
  }
  return [...prose, value.slice(start)].join(" ");
}

export function gitHubReviewReplyBody(value: string): string {
  const body = gitHubReviewProse(value);
  return body.length === 0 ? "" : `${body}\n\nPrepared with Keiko`;
}

function containsEscapedDocument(input: GitHubReviewContent): boolean {
  return [
    input.summary,
    input.details ?? "",
    ...input.sections.map(({ text }) => text),
    ...input.risks.map(({ text }) => text),
    ...input.comments.map(({ body }) => body),
  ].some(escapedBreaksOnly);
}

function unlinkedFilePath(text: string): boolean {
  return (text.match(/[\p{L}\p{N}_./-]+/gu) ?? []).some((token) => {
    const slash = token.lastIndexOf("/");
    return slash > 0 && /\.[\p{L}\p{N}]/u.test(token.slice(slash + 1));
  });
}

function sourceName(value: string): string {
  return value.normalize("NFC").toLowerCase().replaceAll(/\s+/gu, " ").trim();
}

function namedEvidence(
  links: ReadonlyMap<string, GitHubReviewEvidenceLink>,
): readonly { readonly name: string; readonly pattern: RegExp }[] {
  const names = new Set([...links.values()].map(({ label }) => sourceName(label)));
  return [...names]
    .filter((name) => name !== "")
    .sort((left, right) => right.length - left.length)
    .map((name) => {
      const literal = name.replaceAll(/[.*+?^$(){}|[\]\\]/gu, String.raw`\$&`);
      return {
        name,
        pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_/-])${literal}(?![\p{L}\p{N}_/-])`, "gu"),
      };
    });
}

function namesLinkedSources(
  text: string,
  cited: ReadonlySet<string>,
  sources: ReturnType<typeof namedEvidence>,
): boolean {
  if (/https?:\/\//iu.test(text)) return false;
  let remaining = sourceName(text);
  // Match longer names first so a cited "Build UI" does not separately name a check called "Build".
  for (const { name, pattern } of sources) {
    pattern.lastIndex = 0;
    if (!pattern.test(remaining)) continue;
    if (!cited.has(name)) return false;
    remaining = remaining.replaceAll(pattern, " ");
  }
  return !unlinkedFilePath(remaining);
}

export function renderGitHubReviewEvidence(
  links: ReadonlyMap<string, GitHubReviewEvidenceLink>,
  statements: readonly GitHubReviewEvidenceStatement[],
): readonly string[] {
  const sources = namedEvidence(links);
  return statements.flatMap((statement) => {
    const text = gitHubReviewProse(statement.text);
    const ids = [...new Set(statement.evidence)];
    const evidence = ids.flatMap((id) => {
      const link = links.get(id);
      return link === undefined ? [] : [link];
    });
    if (text.length === 0 || evidence.length === 0 || evidence.length !== ids.length) return [];
    const cited = new Set(evidence.map(({ label }) => sourceName(label)));
    if (!namesLinkedSources(text, cited, sources)) return [];
    const anchors = evidence.map(({ label, href }) => {
      const escaped = gitHubReviewProse(label).replaceAll("]", String.raw`\]`);
      return "[" + escaped + "](" + href + ")";
    });
    return ["- " + text.replaceAll("\n", " ") + " (" + anchors.join(", ") + ")"];
  });
}

function provenanceLine(options: BodyOptions, findingCount: number): string {
  const candidate = options.template;
  const disclosure = "Prepared with Keiko";
  if (candidate?.template.provenance === "disclosure")
    return `Review provenance | Head ${options.head} | ${disclosure}`;
  const source = candidate?.source;
  const commit = sourceRevision(source);
  const template =
    candidate === undefined
      ? "none"
      : `${gitHubReviewProse(candidate.template.name)} v${String(candidate.template.version)}`;
  const recordedCheck = findingCount === 0 ? "conforms" : `advisory ${String(findingCount)}`;
  const check = candidate === undefined ? "not-applied" : recordedCheck;
  return `Review provenance | Template ${template} | Template revision ${commit} | Head ${options.head} | Check ${check} | ${disclosure}`;
}

function sourceRevision(source: GitHubReviewTemplateCandidate["source"] | undefined): string {
  if (source === undefined) return "none";
  return source.kind === "personal"
    ? `local revision ${String(source.revision)} ${source.digest}`
    : source.commit;
}

function reviewDocument(
  options: BodyOptions,
  summary: string,
):
  | {
      markdown: string;
      findings: readonly GitHubReviewTemplateFinding[];
      omitted: ReviewOmissions;
    }
  | BodyRefusal {
  const candidate = options.template;
  if (candidate === undefined) {
    const detail = gitHubReviewProse(options.input.details ?? "");
    return {
      markdown: detail === "" ? summary : `${summary}\n\n${detail}`,
      findings: [],
      omitted: {
        untemplatedSections: options.input.sections.length,
        templatedDetails: 0,
        unknownSections: 0,
        duplicateSections: 0,
      },
    };
  }
  const heading = candidate.template.summarySection;
  const document = assembleGitHubReviewSections(candidate.template, options.input.sections, {
    heading,
    markdown: summary,
  });
  if (!document.ok)
    return { reason: document.reason === "too-long" ? "too-long" : "invalid-arguments" };
  return {
    markdown: document.markdown,
    findings: document.findings,
    omitted: {
      untemplatedSections: 0,
      templatedDetails: Number((options.input.details ?? "").trim().length > 0),
      unknownSections: document.ignored.notInTemplate,
      duplicateSections: document.ignored.duplicate,
    },
  };
}

function templateRefusalNotice(
  options: BodyOptions,
  language: GitHubReviewLanguage,
): string | undefined {
  if (options.template !== undefined || options.templateNotice === undefined) return undefined;
  const label = language === "de" ? "Keine Vorlage angewendet" : "No template applied";
  return `${label}: ${options.templateNotice}`;
}

export function reviewDraftBody(options: BodyOptions): GitHubReviewDraftBody | BodyRefusal {
  const input = options.input;
  if (input.comments.length > GITHUB_REVIEW_INLINE_MAX) return { reason: "keiko-limit" };
  if (containsEscapedDocument(input)) return { reason: "escaped-line-breaks" };
  const summary = gitHubReviewProse(input.summary);
  if (summary === "") return { reason: "empty-summary" };
  const language = options.template?.template.language ?? options.language;
  const factBlock = renderGitHubReviewFacts(options.facts, language);
  const links = new Map(options.facts.evidence.map((link) => [link.id, link]));
  const risks = renderGitHubReviewEvidence(links, input.risks);
  const factList = factBlock
    .split("\n")
    .map((line) => "- " + line)
    .join("\n");
  const summaryBlock = [summary, factList, risks.join("\n")]
    .filter((part) => part.length > 0)
    .join("\n\n");
  const document = reviewDocument(options, summaryBlock);
  if ("reason" in document) return document;
  const provenance = provenanceLine(options, document.findings.length);
  const notice = templateRefusalNotice(options, language);
  const body = normalizeGitHubReviewText(
    [document.markdown, notice, provenance].filter(Boolean).join("\n\n"),
  );
  const comments = input.comments.map((comment) => ({
    ...comment,
    body: gitHubReviewProse(comment.body),
  }));
  if (
    [body, ...comments.map((comment) => comment.body)].some(
      (text) => Array.from(text).length > GITHUB_REVIEW_BODY_MAX,
    )
  )
    return { reason: "too-long" };
  if (comments.some((comment) => comment.body.length === 0)) return { reason: "invalid-arguments" };
  const findings =
    options.template === undefined
      ? []
      : checkGitHubReviewTemplate(options.template.template, body, provenance);
  return {
    body,
    comments,
    factBlock,
    findings,
    omittedRisks: input.risks.length - risks.length,
    omitted: document.omitted,
    provenance,
  };
}

/** GitHub returns inline comments by native identity rather than draft list order. */
export function gitHubReviewContentDigest(
  body: string,
  comments: readonly GitHubReviewInlineComment[],
): string {
  const normalized = comments
    .map(({ path, side, line, body }) =>
      canonicalise({ path, side, line, body: normalizeGitHubReviewText(body) }),
    )
    .sort(compareGitHubText);
  return sha256Hex(canonicalise({ body: normalizeGitHubReviewText(body), comments: normalized }));
}

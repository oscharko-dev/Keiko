import {
  GITHUB_REVIEW_BODY_MAX,
  GITHUB_REVIEW_INLINE_MAX,
  normalizeGitHubReviewHeading,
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
import { compareGitHubText, projectGitHubAuthoredText } from "./authoredText.js";
import type { GitHubReviewTemplateCandidate } from "./reviewTemplates.js";
import type { GitHubTemplateNotice } from "./reviewTurnState.js";

interface GitHubReviewEvidenceStatement {
  readonly text: string;
  readonly evidence: readonly string[];
}

export const GITHUB_REVIEW_RISKS_INPUT = {
  type: "array",
  items: {
    type: "object",
    properties: {
      text: { type: "string", maxLength: GITHUB_REVIEW_BODY_MAX },
      evidence: { type: "array", items: { type: "string", maxLength: 120 } },
    },
    required: ["text", "evidence"],
    additionalProperties: false,
  },
} as const;

export function readGitHubReviewRisks(value: unknown): readonly GitHubReviewEvidenceStatement[] {
  if (!Array.isArray(value)) return [];
  const risks: readonly unknown[] = value;
  return risks.flatMap((risk) => {
    if (risk === null || typeof risk !== "object" || !("text" in risk) || !("evidence" in risk))
      return [];
    const { text, evidence } = risk;
    if (typeof text !== "string" || !Array.isArray(evidence)) return [];
    const ids: readonly unknown[] = evidence;
    return ids.every((id): id is string => typeof id === "string") ? [{ text, evidence: ids }] : [];
  });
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
  return (text.match(/[\p{L}\p{N}_./[\]-]+/gu) ?? []).some((token) => {
    const slash = token.lastIndexOf("/");
    return slash > 0 && /\.[\p{L}\p{N}]/u.test(token.slice(slash + 1));
  });
}

function sourceName(value: string): string {
  return value.normalize("NFC").toLowerCase().replaceAll(/\s+/gu, " ").trim();
}

interface NamedSource {
  /** The full evidence names this name stands for; a file's basename stands for every such file. */
  readonly owners: readonly string[];
  readonly pattern: RegExp;
}

function namedEvidence(
  links: ReadonlyMap<string, GitHubReviewEvidenceLink>,
): readonly NamedSource[] {
  const owners = new Map<string, Set<string>>();
  const own = (name: string, owner: string): void => {
    if (name !== "") owners.set(name, (owners.get(name) ?? new Set()).add(owner));
  };
  for (const { id, label } of links.values()) {
    const name = sourceName(label);
    own(name, name);
    // A risk that names a changed file by its basename names that file too.
    if (id.startsWith("file-")) own(name.slice(name.lastIndexOf("/") + 1), name);
  }
  return [...owners]
    .sort(([left], [right]) => right.length - left.length)
    .map(([name, names]) => {
      const literal = name.replaceAll(/[.*+?^$(){}|[\]\\]/gu, String.raw`\$&`);
      return {
        owners: [...names],
        pattern: new RegExp(String.raw`(?<![\p{L}\p{N}_/-])${literal}(?![\p{L}\p{N}_/-])`, "gu"),
      };
    });
}

function namesLinkedSources(
  text: string,
  cited: ReadonlySet<string>,
  sources: readonly NamedSource[],
): boolean {
  if (/https?:\/\//iu.test(text)) return false;
  let remaining = sourceName(text);
  // Match longer names first so a cited "Build UI" does not separately name a check called "Build".
  for (const { owners, pattern } of sources) {
    pattern.lastIndex = 0;
    if (!pattern.test(remaining)) continue;
    if (!owners.some((owner) => cited.has(owner))) return false;
    remaining = remaining.replaceAll(pattern, " ");
  }
  return !unlinkedFilePath(remaining);
}

export function verifiedGitHubReviewRisks(
  links: ReadonlyMap<string, GitHubReviewEvidenceLink>,
  statements: readonly GitHubReviewEvidenceStatement[],
): readonly {
  readonly text: string;
  readonly links: readonly GitHubReviewEvidenceLink[];
}[] {
  const sources = namedEvidence(links);
  return statements.flatMap((statement) => {
    const text = projectGitHubAuthoredText(
      statement.text,
      undefined,
      Number.POSITIVE_INFINITY,
    ).text.trim();
    const ids = [...new Set(statement.evidence)];
    const evidence = ids.flatMap((id) => {
      const link = links.get(id);
      return link === undefined ? [] : [link];
    });
    if (text.length === 0 || evidence.length === 0 || evidence.length !== ids.length) return [];
    const cited = new Set(evidence.map(({ label }) => sourceName(label)));
    if (!namesLinkedSources(text, cited, sources)) return [];
    return [{ text, links: evidence }];
  });
}

function renderGitHubReviewEvidence(
  links: ReadonlyMap<string, GitHubReviewEvidenceLink>,
  statements: readonly GitHubReviewEvidenceStatement[],
): readonly string[] {
  return verifiedGitHubReviewRisks(links, statements).map((risk) => {
    const anchors = risk.links.map(({ label, href }) => {
      const escaped = gitHubReviewProse(label).replaceAll("]", String.raw`\]`);
      return "[" + escaped + "](" + href + ")";
    });
    const text = gitHubReviewProse(risk.text).replaceAll("\n", " ");
    return "- " + text + " (" + anchors.join(", ") + ")";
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

export function sourceRevision(
  source: GitHubReviewTemplateCandidate["source"] | undefined,
): string {
  if (source === undefined) return "none";
  return source.kind === "personal"
    ? `local revision ${String(source.revision)} ${source.digest}`
    : source.commit;
}

interface GeneratedRiskSection {
  readonly heading: string;
  readonly markdown: string;
  readonly replaceAuthored: true;
}

function reviewDocument(
  options: BodyOptions,
  summary: string,
  risks?: GeneratedRiskSection,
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
  const document = assembleGitHubReviewSections(
    candidate.template,
    options.input.sections,
    { heading, markdown: summary },
    risks,
  );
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

const RISK_HEADINGS: ReadonlySet<string> = new Set([
  "risk",
  "risks",
  "risk assessment",
  "risiko",
  "risiken",
  "risikobewertung",
]);

function riskHeading(options: BodyOptions): string | undefined {
  const template = options.template?.template;
  return template?.sections.find(
    ({ heading }) =>
      heading !== template.summarySection &&
      RISK_HEADINGS.has(normalizeGitHubReviewHeading(heading)),
  )?.heading;
}

function placeReviewEvidence(
  options: BodyOptions,
  authored: string,
  factBlock: string,
  risks: readonly string[],
): { readonly summaryBlock: string; readonly riskSection: GeneratedRiskSection | undefined } {
  const factList = factBlock
    .split("\n")
    .map((line) => "- " + line)
    .join("\n");
  const heading = risks.length === 0 ? undefined : riskHeading(options);
  const riskLines = risks.join("\n");
  const summaryBlock = [authored, factList, heading === undefined ? riskLines : ""]
    .filter((part) => part.length > 0)
    .join("\n\n");
  const riskSection: GeneratedRiskSection | undefined =
    heading === undefined ? undefined : { heading, markdown: riskLines, replaceAuthored: true };
  return { summaryBlock, riskSection };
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
  const { summaryBlock, riskSection } = placeReviewEvidence(options, summary, factBlock, risks);
  const document = reviewDocument(options, summaryBlock, riskSection);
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
    .map(({ path, side, line, body, startLine, startSide }) =>
      canonicalise({
        path,
        side,
        line,
        body: normalizeGitHubReviewText(body),
        ...(startLine === undefined ? {} : { startLine, startSide }),
      }),
    )
    .sort(compareGitHubText);
  return sha256Hex(canonicalise({ body: normalizeGitHubReviewText(body), comments: normalized }));
}

import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { GitHubReviewLanguage } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  GITHUB_REVIEW_SUMMARY,
  renderGitHubReviewEvidence,
  type GitHubReviewEvidenceLink,
  type GitHubReviewEvidenceStatement,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { GatewayCallRequest, NormalizedResponse } from "@oscharko-dev/keiko-model-gateway";
import { parseGeneratedJson } from "@oscharko-dev/keiko-model-gateway/internal/generated-json";
import { plainRecord } from "../operatorRegistryJson.js";
import type { GitHubReviewAnswerObservation } from "./reviewActivity.js";

const COPY = {
  en: {
    changes: "What changed",
    risks: "Risks to check",
    other: "Other results",
    failedCheck: "A GitHub check failed. Review the linked check results before deciding.",
    factsOnly: "See the GitHub summary for the verified facts and sources.",
    unavailable: "The GitHub facts for this summary are unavailable.",
  },
  de: {
    changes: "Was sich ändert",
    risks: "Risiken zur Prüfung",
    other: "Weitere Ergebnisse",
    failedCheck:
      "Eine GitHub-Prüfung ist fehlgeschlagen. Prüfe vor der Entscheidung die verlinkten Ergebnisse.",
    factsOnly: "Die GitHub-Zusammenfassung zeigt die geprüften Fakten und Belege.",
    unavailable: "Die GitHub-Fakten für diese Zusammenfassung sind nicht verfügbar.",
  },
} as const;

const STATEMENT_SCHEMA = {
  type: "object",
  properties: { text: { type: "string" }, evidence: { type: "array", items: { type: "string" } } },
  required: ["text", "evidence"],
  additionalProperties: false,
} as const;

export const GITHUB_REVIEW_ANSWER_FORMAT = {
  type: "json_schema",
  name: "keiko_github_review_answer",
  strict: true,
  schema: {
    type: "object",
    properties: {
      changes: { type: "array", items: STATEMENT_SCHEMA },
      risks: { type: "array", items: STATEMENT_SCHEMA },
      other: { type: "array", items: { type: "string" } },
    },
    required: ["changes", "risks", "other"],
    additionalProperties: false,
  },
} as const satisfies NonNullable<GatewayCallRequest["responseFormat"]>;

function isSummaryRead({ call, result }: ChatToolExchange): boolean {
  const tool = result?.toolRef?.canonicalId;
  if (tool === "keiko.github.review.summary") return true;
  if (tool !== "keiko.github.read") return false;
  const operation = plainRecord(call.arguments)?.operation;
  return (
    plainRecord(result?.data)?.operation === GITHUB_REVIEW_SUMMARY ||
    (typeof operation === "string" &&
      operation.toLowerCase().replaceAll(/[.-]/gu, "_") === "github_review_summary")
  );
}

function readLink(value: unknown): GitHubReviewEvidenceLink | undefined {
  const entry = plainRecord(value);
  if (entry === undefined) return undefined;
  const { id, label, href } = entry;
  return typeof id === "string" && typeof label === "string" && typeof href === "string"
    ? { id, label, href }
    : undefined;
}

function collectLinks(raw: unknown, byId: Map<string, GitHubReviewEvidenceLink | null>): void {
  if (!Array.isArray(raw)) return;
  const rows: readonly unknown[] = raw;
  for (const row of rows) {
    const link = readLink(row);
    if (link === undefined) continue;
    const previous = byId.get(link.id);
    // File IDs are content-independent. The same path on two pull requests must not pick a link.
    byId.set(link.id, previous === undefined || previous?.href === link.href ? link : null);
  }
}

const CHECK_COUNTS = ["passed", "failed", "pending", "skipped", "unknown"] as const;

function failedCheckEvidence(data: Readonly<Record<string, unknown>>): readonly string[] {
  const counts = plainRecord(data.factCounts);
  if (typeof counts?.failed !== "number" || counts.failed <= 0 || !Array.isArray(data.evidence))
    return [];
  const rows: readonly unknown[] = data.evidence;
  const ids = rows.flatMap((row) => {
    const link = readLink(row);
    return link !== undefined && /^(?:run|status)-[1-9]\d*$/u.test(link.id) ? [link.id] : [];
  });
  const expected = CHECK_COUNTS.map((state) => counts[state]);
  if (!expected.every((count): count is number => typeof count === "number")) return [];
  const distinct = new Set(ids);
  // A grouped warning can cite the checks only when every counted check has a link in this result.
  return distinct.size === expected.reduce((sum, count) => sum + count, 0) ? [...distinct] : [];
}

interface SummarySources {
  readonly completed: boolean;
  readonly failedChecks: readonly string[];
  readonly links: ReadonlyMap<string, GitHubReviewEvidenceLink>;
}

function summarySources(exchanges: readonly ChatToolExchange[]): SummarySources | undefined {
  const summaries = exchanges.filter(isSummaryRead);
  if (summaries.length === 0) return undefined;
  const byId = new Map<string, GitHubReviewEvidenceLink | null>();
  let completed = false;
  let failedChecks: readonly string[] = [];
  for (const { result } of summaries) {
    const data = plainRecord(result?.data);
    if (result?.status !== "completed" || data?.outcome !== "succeeded") continue;
    completed = true;
    collectLinks(data.evidence, byId);
    if (failedChecks.length === 0) failedChecks = failedCheckEvidence(data);
  }
  const links = new Map(
    [...byId].filter((entry): entry is [string, GitHubReviewEvidenceLink] => entry[1] !== null),
  );
  return { completed, failedChecks, links };
}

function readStatement(raw: unknown): readonly GitHubReviewEvidenceStatement[] {
  const entry = plainRecord(raw);
  if (typeof entry?.text !== "string" || !Array.isArray(entry.evidence)) return [];
  const evidence: readonly unknown[] = entry.evidence;
  return evidence.every((id): id is string => typeof id === "string")
    ? [{ text: entry.text, evidence }]
    : [];
}

function textLeaves(data: unknown): readonly string[] {
  if (typeof data === "string") return [data];
  if (Array.isArray(data)) return (data as readonly unknown[]).flatMap(textLeaves);
  return Object.values(plainRecord(data) ?? {}).flatMap(textLeaves);
}

/** Use the same readable text blocks that a configured MCP connector made available to Chat. */
function readableConnectorText(data: unknown): readonly string[] {
  const blocks = plainRecord(data)?.content;
  if (!Array.isArray(blocks)) return [];
  return (blocks as readonly unknown[]).flatMap((raw) => {
    const block = plainRecord(raw);
    return block?.type === "text" && typeof block.text === "string" ? [block.text] : [];
  });
}

/** Independently settled results can contribute literal excerpts to the same assistant answer. */
function independentExcerpts(
  exchanges: readonly ChatToolExchange[],
  raw: unknown,
): readonly string[] {
  const other: readonly unknown[] = Array.isArray(raw) ? raw : [];
  const requested = other.filter(
    (line): line is string => typeof line === "string" && line.trim() !== "",
  );
  const excerpts = exchanges.flatMap(({ result }) => {
    const source = result?.toolRef?.canonicalId;
    if (
      result?.status !== "completed" ||
      source === undefined ||
      source.startsWith("keiko.github.")
    )
      return [];
    const leaves = requested.length === 0 ? [] : textLeaves(result.data);
    const selected = requested.filter((quote) => leaves.some((leaf) => leaf.includes(quote)));
    return selected.length > 0 ? selected : readableConnectorText(result.data);
  });
  return [...new Set(excerpts.map((line) => line.trim()).filter(Boolean))];
}

function quoteExcerpt(text: string): string {
  return (
    "> " +
    text
      .replaceAll(/[\\_*~\x60[\]<>|&]/gu, String.raw`\$&`)
      .replaceAll(/\r\n?/gu, "\n")
      .replaceAll("\n", "\n> ")
  );
}

function renderGroup(
  raw: unknown,
  links: ReadonlyMap<string, GitHubReviewEvidenceLink>,
): { readonly lines: readonly string[]; readonly omitted: number } {
  if (!Array.isArray(raw)) return { lines: [], omitted: 0 };
  const rows: readonly unknown[] = raw;
  const lines = renderGitHubReviewEvidence(links, rows.flatMap(readStatement));
  return { lines, omitted: rows.length - lines.length };
}

function summarySection(title: string, lines: readonly string[]): readonly string[] {
  return lines.length === 0 ? [] : ["### " + title, lines.join("\n")];
}

type ProposedAnswer = Pick<NormalizedResponse, "content" | "structuredOutput">;

function reviewProposal(answer: ProposedAnswer): Readonly<Record<string, unknown>> | undefined {
  const shape = plainRecord(answer.structuredOutput ?? parseGeneratedJson(answer.content));
  return Array.isArray(shape?.changes) && Array.isArray(shape.risks) ? shape : undefined;
}

export function gitHubReviewAnswerRepair(
  exchanges: readonly ChatToolExchange[],
  answer: ProposedAnswer,
): string | undefined {
  const sources = summarySources(exchanges);
  const exampleId = sources?.links.keys().next().value;
  if (sources === undefined || exampleId === undefined) return undefined;
  const proposal = reviewProposal(answer);
  if (proposal !== undefined) {
    const changes = renderGroup(proposal.changes, sources.links);
    const risks = renderGroup(proposal.risks, sources.links);
    if (changes.omitted + risks.omitted === 0) return undefined;
  }
  return [
    "Rewrite the GitHub summary as one JSON object with the array keys changes, risks, and other. Return only the object.",
    'For each item in changes or risks supply text and evidence, such as {"text":"One concrete plain-language statement","evidence":["the exact ID from the GitHub summary"]}.',
    "Use the facts and evidence already returned. Provide a concrete risk only when that source supports it, and include all of its evidence IDs. Use an empty array when nothing is supported.",
    "Each named file or check needs its own matching evidence ID. Write independent requested results as exact short text excerpts in other. Use an empty array if this turn has no independent result.",
    "One valid source ID in this turn is " + exampleId + ".",
  ].join(" ");
}

export function renderGitHubChatReviewAnswer(
  exchanges: readonly ChatToolExchange[],
  answer: ProposedAnswer,
  language: GitHubReviewLanguage,
): { readonly content: string; readonly observation: GitHubReviewAnswerObservation } | undefined {
  const sources = summarySources(exchanges);
  if (sources === undefined) return undefined;
  const copy = COPY[language];
  const response = reviewProposal(answer);
  const independent = independentExcerpts(exchanges, response?.other);
  const other = summarySection(copy.other, independent.map(quoteExcerpt));
  if (!sources.completed)
    return {
      content: [copy.unavailable, ...other].join("\n\n"),
      observation: {
        outcome: "facts-unavailable",
        language,
        accepted: 0,
        omitted: 1,
        independent: independent.length,
      },
    };
  const changes = renderGroup(response?.changes, sources.links);
  const risks = renderGroup(response?.risks, sources.links);
  const accepted = changes.lines.length + risks.lines.length;
  const omitted = changes.omitted + risks.omitted + Number(response === undefined);
  const riskLines =
    risks.lines.length > 0
      ? risks.lines
      : renderGroup([{ text: copy.failedCheck, evidence: sources.failedChecks }], sources.links)
          .lines;
  const sections = [
    ...(accepted === 0 ? [copy.factsOnly] : []),
    ...summarySection(copy.changes, changes.lines),
    ...summarySection(copy.risks, riskLines),
    ...other,
  ];
  return {
    content: sections.join("\n\n"),
    observation: {
      outcome: accepted === 0 ? "facts-only" : "linked",
      language,
      accepted,
      omitted,
      independent: independent.length,
    },
  };
}

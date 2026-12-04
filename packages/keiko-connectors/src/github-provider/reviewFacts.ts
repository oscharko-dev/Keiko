import type { GitHubReviewLanguage } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { projectGitHubAuthoredText } from "./authoredText.js";
import { sameGitHubSnapshot } from "./fileListSnapshot.js";
import type { GitHubReadRefusal } from "./refusals.js";
import type { GitHubReadBinding } from "./provider.js";
import { fetchFactPages, fetchThreadFacts, type FactRow } from "./reviewFactsReads.js";
import {
  gitHubJsonObject,
  readGitHubReviewPull,
  type GitHubReviewPull,
  type GitHubReviewRead,
} from "./reviewPull.js";

type CheckState = "passed" | "failed" | "pending" | "skipped" | "unknown";
type CheckCounts = Readonly<Record<CheckState, number>>;

export interface GitHubReviewEvidenceLink {
  readonly id: string;
  readonly label: string;
  readonly href: string;
}

export interface GitHubReviewFacts {
  readonly url: string;
  readonly head: string;
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
  readonly areas: readonly { readonly name: string; readonly files: number }[] | null;
  readonly checkCounts: CheckCounts | null;
  readonly threads: { readonly open: number; readonly resolved: number } | null;
  readonly decisions: { readonly approved: number; readonly changesRequested: number } | null;
  readonly evidence: readonly GitHubReviewEvidenceLink[];
}

type NativeRows = NonNullable<Awaited<ReturnType<typeof fetchFactPages>>>;

function cleanLabel(value: string): string {
  return projectGitHubAuthoredText(value, undefined, 256).text.replaceAll(/\s/gu, " ");
}

function fileEvidence(
  files: NativeRows | undefined,
  count: number,
  url: string,
): Pick<GitHubReviewFacts, "areas" | "evidence"> {
  if (files === undefined || files.all.length !== count) return { areas: null, evidence: [] };
  const counts = new Map<string, number>();
  const evidence: GitHubReviewEvidenceLink[] = [];
  for (const { filename } of files.all) {
    if (typeof filename !== "string" || files.confidential(filename))
      return { areas: null, evidence: [] };
    const slash = filename.indexOf("/");
    const name = slash < 0 ? "" : cleanLabel(filename.slice(0, slash));
    counts.set(name, (counts.get(name) ?? 0) + 1);
    const hash = sha256Hex(filename);
    evidence.push({
      id: `file-${hash}`,
      label: cleanLabel(filename),
      href: `${url}/files#diff-${hash}`,
    });
  }
  const areas = [...counts].map(([name, count]) => ({ name, files: count }));
  areas.sort((left, right) =>
    left.name === "" ? 1 : right.name === "" ? -1 : compare(left.name, right.name),
  );
  return { areas, evidence };
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left === right ? 0 : 1;
}

const CONCLUSIONS = new Map<unknown, CheckState>([
  ["success", "passed"],
  ["failure", "failed"],
  ["timed_out", "failed"],
  ["cancelled", "failed"],
  ["action_required", "failed"],
  ["startup_failure", "failed"],
  ["error", "failed"],
  ["neutral", "skipped"],
  ["skipped", "skipped"],
  ["stale", "failed"],
  ["pending", "pending"],
  ["queued", "pending"],
  ["in_progress", "pending"],
  ["requested", "pending"],
  ["waiting", "pending"],
]);

function checkState(row: FactRow, kind: "run" | "status"): CheckState {
  const state =
    kind === "status" ? row.state : row.status === "completed" ? row.conclusion : row.status;
  return CONCLUSIONS.get(state) ?? "unknown";
}

function checkEntries(
  rows: NativeRows,
  url: string,
  kind: "run" | "status",
): readonly (GitHubReviewEvidenceLink & { readonly state: CheckState })[] {
  return rows.all.flatMap((row) => {
    const name = kind === "run" ? row.name : row.context;
    const label = typeof name === "string" && !rows.confidential(name) ? cleanLabel(name) : "";
    const id = typeof row.id === "number" && Number.isSafeInteger(row.id) ? String(row.id) : "";
    return [
      {
        id: `${kind}-${id}`,
        label,
        href: kind === "run" ? `${url}/checks?check_run_id=${id}` : `${url}/checks`,
        state: checkState(row, kind),
      },
    ];
  });
}

function checkEvidence(
  runs: NativeRows | undefined,
  statuses: NativeRows | undefined,
  url: string,
): Pick<GitHubReviewFacts, "checkCounts" | "evidence"> {
  if (runs === undefined || statuses === undefined) return { checkCounts: null, evidence: [] };
  const checks = [...checkEntries(runs, url, "run"), ...checkEntries(statuses, url, "status")];
  const checkCounts = { passed: 0, failed: 0, pending: 0, skipped: 0, unknown: 0 };
  for (const check of checks) checkCounts[check.state] += 1;
  return {
    checkCounts,
    evidence: checks
      .filter(({ label }) => label !== "")
      .map(({ id, label, href }) => ({ id, label, href })),
  };
}

function decisions(reviews: NativeRows | undefined, head: string): GitHubReviewFacts["decisions"] {
  if (reviews === undefined) return null;
  const byPerson = new Map<number, "APPROVED" | "CHANGES_REQUESTED">();
  for (const row of reviews.all) {
    const user = gitHubJsonObject(row.user)?.id;
    if (row.commit_id !== head || typeof user !== "number") continue;
    if (row.state === "APPROVED" || row.state === "CHANGES_REQUESTED")
      byPerson.set(user, row.state);
  }
  const approved = [...byPerson.values()].filter((state) => state === "APPROVED").length;
  return { approved, changesRequested: byPerson.size - approved };
}

function threadCounts(states: readonly boolean[] | undefined): GitHubReviewFacts["threads"] {
  if (states === undefined) return null;
  const resolved = states.filter(Boolean).length;
  return { open: states.length - resolved, resolved };
}

export async function readGitHubReviewFacts(
  read: GitHubReviewRead,
  binding: GitHubReadBinding,
  pull: GitHubReviewPull,
): Promise<GitHubReviewFacts | { readonly reason: GitHubReadRefusal }> {
  const [files, runs, statuses, reviews, threads] = await Promise.all([
    fetchFactPages(read, pull, "github.pull-request-files"),
    fetchFactPages(read, pull, "github.check-runs", "check_runs"),
    fetchFactPages(read, pull, "github.commit-status", "statuses"),
    fetchFactPages(read, pull, "github.reviews"),
    fetchThreadFacts(read, pull),
  ]);
  const after = await readGitHubReviewPull(read, pull.repository, pull.number);
  if ("reason" in after) return after;
  if (!sameGitHubSnapshot(pull.snapshot, after.snapshot)) return { reason: "pull-request-changed" };
  const url = `${binding.endpoints.webUrl}/${pull.repository.owner}/${pull.repository.name}/pull/${String(pull.number)}`;
  const changes = fileEvidence(files, pull.files, url);
  const checks = checkEvidence(runs, statuses, url);
  return {
    url,
    head: pull.snapshot.head,
    fileCount: pull.files,
    additions: pull.additions,
    deletions: pull.deletions,
    areas: changes.areas,
    checkCounts: checks.checkCounts,
    threads: threadCounts(threads),
    decisions: decisions(reviews, pull.snapshot.head),
    evidence: [...changes.evidence, ...checks.evidence].sort((a, b) => compare(a.id, b.id)),
  };
}

const COPY = {
  en: {
    files: "Changed files",
    additions: "Lines added",
    deletions: "Lines removed",
    areas: "Files by folder",
    root: "repository root",
    failed: "Checks are failing",
    pending: "Checks are still running",
    passed: "Checks are green",
    none: "GitHub reports no checks",
    unknown: "Check result unavailable",
    passedCount: "passed",
    failedCount: "failed",
    pendingCount: "pending",
    skippedCount: "skipped or neutral",
    unknownCount: "unknown",
    threads: "Review conversations",
    open: "open",
    resolved: "resolved",
    approvals: "Approvals on this revision",
    changeRequests: "Requests for changes on this revision",
    decisions: "Review decisions",
    unavailable: "unavailable",
  },
  de: {
    files: "Geänderte Dateien",
    additions: "Hinzugefügte Zeilen",
    deletions: "Entfernte Zeilen",
    areas: "Dateien pro Ordner",
    root: "Repository-Stamm",
    failed: "Prüfungen sind fehlgeschlagen",
    pending: "Prüfungen laufen noch",
    passed: "Prüfungen sind grün",
    none: "GitHub meldet keine Prüfungen",
    unknown: "Prüfergebnis fehlt",
    passedCount: "bestanden",
    failedCount: "fehlgeschlagen",
    pendingCount: "ausstehend",
    skippedCount: "übersprungen oder neutral",
    unknownCount: "unbekannt",
    threads: "Review-Diskussionen",
    open: "offen",
    resolved: "gelöst",
    approvals: "Freigaben für diesen Stand",
    changeRequests: "Änderungswünsche für diesen Stand",
    decisions: "Review-Entscheidungen",
    unavailable: "nicht verfügbar",
  },
} as const;

type Copy = (typeof COPY)[GitHubReviewLanguage];

function checksText(counts: CheckCounts | null, copy: Copy): string {
  if (counts === null) return copy.unknown;
  if (Object.values(counts).every((count) => count === 0)) return copy.none;
  const state =
    counts.failed > 0
      ? copy.failed
      : counts.pending > 0
        ? copy.pending
        : counts.unknown > 0 || counts.passed === 0
          ? copy.unknown
          : copy.passed;
  return `${state} (${String(counts.passed)} ${copy.passedCount}, ${String(counts.failed)} ${copy.failedCount}, ${String(counts.pending)} ${copy.pendingCount}, ${String(counts.skipped)} ${copy.skippedCount}, ${String(counts.unknown)} ${copy.unknownCount})`;
}

export function renderGitHubReviewFacts(
  facts: GitHubReviewFacts,
  language: GitHubReviewLanguage,
): string {
  const copy = COPY[language];
  const areas = facts.areas
    ?.map(({ name, files }) => `${name || copy.root} ${String(files)}`)
    .join(", ");
  const threads = facts.threads;
  const choices = facts.decisions;
  return [
    `${copy.files}: ${String(facts.fileCount)}. ${copy.additions}: ${String(facts.additions)}. ${copy.deletions}: ${String(facts.deletions)}.`,
    `${copy.areas}: ${areas ?? copy.unavailable}.`,
    `${checksText(facts.checkCounts, copy)}.`,
    `${copy.threads}: ${threads === null ? copy.unavailable : `${String(threads.open)} ${copy.open}, ${String(threads.resolved)} ${copy.resolved}`}.`,
    choices === null
      ? `${copy.decisions}: ${copy.unavailable}.`
      : `${copy.approvals}: ${String(choices.approved)}. ${copy.changeRequests}: ${String(choices.changesRequested)}.`,
  ].join("\n");
}

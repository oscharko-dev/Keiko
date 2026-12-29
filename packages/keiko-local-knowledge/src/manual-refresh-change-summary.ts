// Redacted change-summary computation for an HTML Manual Knowledge Pod refresh (Epic #1856,
// Issue #1892).
//
// Pure projection: it diffs the previous crawl run's per-page fingerprints against the new run and
// combines that with the crawl deny tally and the indexing counters to produce the body-free
// `ManualRefreshChangeSummary` contract (counts + reason codes + an opaque crawl-run fingerprint).
// No raw page path, URL, body, or diagnostic string ever appears — only the redaction-safe contract
// fields. Added/changed/removed counts and removal detection are reported as not-evaluated/zero
// whenever the refresh did not apply (a limit-reached, empty, or cancelled crawl): the crawl's page
// set in that case is truncated, partial, or absent, not the pod's new state, so a diff against it
// cannot distinguish "removed/changed upstream" from "not part of this run".

import type {
  HtmlManualSourceKind,
  ManualRefreshChangeCounts,
  ManualRefreshChangeSummary,
  ManualRefreshOutcome,
  ManualRefreshReasonCode,
  ManualRefreshRemovalDetection,
} from "@oscharko-dev/keiko-contracts";
import { HTML_MANUAL_REFRESH_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/html-manual-refresh";

import type { ManualCrawlDenyReason, ManualCrawlResult } from "./crawl/index.js";
import { diffFingerprintSets, type FingerprintSetDelta } from "./fingerprint-diff.js";
import type { IndexingResult } from "./indexing/index.js";
import {
  computeManualCrawlRunFingerprint,
  type ManualPageFingerprint,
} from "./manual-page-fingerprints.js";

export interface ManualRefreshChangeInput {
  readonly priorFingerprints: ReadonlyMap<string, ManualPageFingerprint>;
  readonly newPages: readonly ManualPageFingerprint[];
  readonly crawl: ManualCrawlResult;
  // Absent when indexing did not run (an empty crawl, a cancelled crawl, or a limit-reached crawl
  // that was not applied).
  readonly indexing: IndexingResult | undefined;
  readonly sourceKind: HtmlManualSourceKind;
  // Whether the refresh ran its index apply path (update scope + re-index). False when it failed
  // closed before applying (a limit-reached, empty, or cancelled crawl).
  readonly applied: boolean;
  readonly confirmedWithdrawals?: readonly string[];
  readonly failedRelativePaths?: ReadonlySet<string>;
  readonly refreshedAt: number;
}

type PageDelta = FingerprintSetDelta;

// Delegates to the SHARED fingerprint-diff engine (`fingerprint-diff.ts`) — the same
// implementation the connector sync lane uses with `detectMoves: false` (Issue #2242). Manual
// pages are keyed by resolved paths, so move detection stays on here.
function diffPages(
  prior: ReadonlyMap<string, ManualPageFingerprint>,
  newPages: readonly ManualPageFingerprint[],
  failed?: ReadonlySet<string>,
): PageDelta {
  const priorByPath = new Map<string, string>();
  for (const [path, fingerprint] of prior) {
    // A failed page has neither a published revision nor evidence of removal.
    if (!failed?.has(path)) priorByPath.set(path, fingerprint.contentFingerprint);
  }
  const nextByPath = new Map<string, string>();
  for (const page of newPages) {
    if (!failed?.has(page.relativePath)) nextByPath.set(page.relativePath, page.contentFingerprint);
  }
  return diffFingerprintSets(priorByPath, nextByPath, { detectMoves: true });
}

// Crawl-runtime bookkeeping entries tallied when the crawl loop stops because it hit a governed
// page/byte/time budget (crawl-runner.ts's `exhaustedBudgetReason`). Each one fires at most once
// per crawl and marks *where the loop stopped*, not a link-level scope or safety refusal — folding
// it into the same tally as real denials (cross-origin, credentialed-url, non-html, …) would make a
// budget-limited crawl with zero actual scope violations report "links were denied".
const BUDGET_EXHAUSTION_DENY_REASONS: ReadonlySet<ManualCrawlDenyReason> = new Set([
  "page-limit",
  "byte-budget",
  "time-limit",
]);

function removalDetectionFor(input: ManualRefreshChangeInput): ManualRefreshRemovalDetection {
  // Only an applied and fully read page set proves every inferred removal. Explicit source
  // withdrawals can be settled even when there was no replacement crawl to apply.
  if (!input.applied)
    return (input.confirmedWithdrawals?.length ?? 0) > 0 ? "partial" : "not-evaluated-page-limit";
  if (input.indexing?.status !== "succeeded" || input.indexing.failedDocuments > 0)
    return "partial";
  return input.crawl.removalCoverageIncomplete ? "partial" : "evaluated";
}

function deniedLinkCount(crawl: ManualCrawlResult): number {
  return crawl.denied
    .filter((tally) => !BUDGET_EXHAUSTION_DENY_REASONS.has(tally.reason))
    .reduce((total, tally) => total + tally.count, 0);
}

function countsFor(delta: PageDelta, input: ManualRefreshChangeInput): ManualRefreshChangeCounts {
  const { applied, crawl, indexing, priorFingerprints } = input;
  const withdrawn = input.confirmedWithdrawals ?? [];
  const outsideBaseline = withdrawn.filter((path) => !priorFingerprints.has(path)).length;
  // A refresh that could not apply its crawl reports only removals confirmed and stored
  // independently of the crawl. The incomplete diff cannot prove any other change.
  const appliedDelta =
    applied && indexing?.status === "succeeded"
      ? { ...delta, removed: delta.removed + outsideBaseline }
      : {
          added: 0,
          changed: 0,
          removed: withdrawn.length,
          moved: 0,
          unchanged: delta.unchanged,
        };
  return {
    addedPages: appliedDelta.added,
    changedPages: appliedDelta.changed,
    removedPages: appliedDelta.removed,
    movedPages: appliedDelta.moved,
    unchangedPages: appliedDelta.unchanged,
    failedPages: indexing?.failedDocuments ?? 0,
    deniedLinks: deniedLinkCount(crawl),
  };
}

function resolveOutcome(
  input: ManualRefreshChangeInput,
  counts: ManualRefreshChangeCounts,
): ManualRefreshOutcome {
  const { crawl, indexing, applied } = input;
  const indexingStatus = indexing?.status;
  if (crawl.status === "cancelled" || indexingStatus === "cancelled") return "cancelled";
  if (!applied) return crawl.status === "limit-reached" ? "partial" : "failed";
  if (indexingStatus !== "succeeded") return "failed";
  if (counts.failedPages > 0 || crawl.removalCoverageIncomplete) return "partial";
  if (counts.addedPages + counts.changedPages + counts.removedPages + counts.movedPages === 0) {
    return "unchanged";
  }
  return "updated";
}

function scopeReasonCodes(
  input: ManualRefreshChangeInput,
  codes: Set<ManualRefreshReasonCode>,
): void {
  // Scope preservation is the headline governance guarantee of every refresh: the scope + limits are
  // always reconstructed from persisted approved state, never widened.
  codes.add("scope-preserved");
  if (input.crawl.status === "limit-reached") {
    // "removal-detection-skipped" guidance text specifically says the crawl reached its page limit
    // (see MANUAL_REFRESH_REASON_GUIDANCE), so it is only fired for that exact status — an empty or
    // cancelled crawl is also not-applied (see `removalDetectionFor`), but for a different reason,
    // and already gets its own accurate "crawl-empty"/"crawl-cancelled" code from
    // `statusReasonCodes`.
    codes.add("scope-limit-reached");
    codes.add("removal-detection-skipped");
  }
}

function countReasonCodes(
  counts: ManualRefreshChangeCounts,
  codes: Set<ManualRefreshReasonCode>,
): void {
  if (counts.addedPages > 0) codes.add("pages-added");
  if (counts.changedPages > 0) codes.add("pages-changed");
  if (counts.removedPages > 0) codes.add("pages-removed");
  if (counts.movedPages > 0) codes.add("pages-moved");
  if (counts.failedPages > 0) codes.add("pages-failed");
  if (counts.deniedLinks > 0) codes.add("links-denied");
}

function statusReasonCodes(
  input: ManualRefreshChangeInput,
  codes: Set<ManualRefreshReasonCode>,
): void {
  const indexingStatus = input.indexing?.status;
  if (input.indexing?.lastError?.code === "INCOMPATIBLE_EMBEDDING_IDENTITY") {
    codes.add("embedding-incompatible");
  }
  if (input.crawl.status === "empty") codes.add("crawl-empty");
  if (input.crawl.status === "cancelled" || indexingStatus === "cancelled") {
    codes.add("crawl-cancelled");
  }
  if (input.applied && indexingStatus === "failed") codes.add("index-failed");
}

function collectReasonCodes(
  input: ManualRefreshChangeInput,
  counts: ManualRefreshChangeCounts,
): readonly ManualRefreshReasonCode[] {
  const codes = new Set<ManualRefreshReasonCode>();
  scopeReasonCodes(input, codes);
  countReasonCodes(counts, codes);
  statusReasonCodes(input, codes);
  return [...codes];
}

// Project a completed (or failed-closed) refresh run into the redacted change summary contract.
export function computeManualRefreshChangeSummary(
  input: ManualRefreshChangeInput,
): ManualRefreshChangeSummary {
  const removalDetection = removalDetectionFor(input);
  const delta = diffPages(input.priorFingerprints, input.newPages, input.failedRelativePaths);
  const counts = countsFor(delta, input);
  return {
    schemaVersion: HTML_MANUAL_REFRESH_SCHEMA_VERSION,
    outcome: resolveOutcome(input, counts),
    sourceKind: input.sourceKind,
    counts,
    removalDetection,
    crawlRunFingerprint: computeManualCrawlRunFingerprint(input.newPages),
    reasonCodes: collectReasonCodes(input, counts),
    refreshedAt: input.refreshedAt,
  };
}

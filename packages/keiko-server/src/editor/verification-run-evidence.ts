// Issue #2211 fix-up (Epic #2092) — editor verification-run evidence. Each finished editor
// verification run writes a standard EvidenceManifest via the existing EvidenceStore.put port,
// mirroring command-runner-evidence.ts exactly. The per-step detail reuses the SAME
// `VerificationAuditSummary` projection (keiko-verification's summarizeForAudit) the CLI/SDK
// verification path already writes to its own evidence — never a parallel, ad-hoc evidence shape.
// Content-free per ADR-0048: enums, counts, and redacted command strings only — never raw
// stdout/stderr (summarizeForAudit already excludes outputSummary/detail/locations).

import {
  DEFAULT_RETENTION,
  EVIDENCE_SCHEMA_VERSION,
  persistEvidenceManifest,
} from "@oscharko-dev/keiko-evidence";
import type {
  EvidenceManifest,
  EvidenceStore,
  RetentionPolicy,
} from "@oscharko-dev/keiko-evidence";
import { HARNESS_VERSION } from "@oscharko-dev/keiko-harness";
import type { RunOutcome } from "@oscharko-dev/keiko-harness";
import { summarizeForAudit } from "@oscharko-dev/keiko-verification";
import type { VerificationReport } from "@oscharko-dev/keiko-contracts";
import { HARNESS_CODES } from "@oscharko-dev/keiko-contracts/runtime/harness";

export const EDITOR_VERIFICATION_RUN_EVIDENCE_KIND = "editor-verification-run" as const;

export type EditorVerificationRunEvidenceEntry = EvidenceManifest;

export interface EditorVerificationRunEvidenceInput {
  readonly runId: string;
  readonly projectId: string;
  readonly report: VerificationReport;
  readonly startedAt: number;
}

export interface EditorVerificationInterruptedEvidenceInput {
  readonly runId: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly cancelled: boolean;
}

function verificationRunOutcome(report: VerificationReport): RunOutcome {
  switch (report.overallStatus) {
    // In these three no check failed. One that did not run is no failure, and the report says why
    // (owner decision, ADR-0137).
    case "passed":
    case "skipped":
    case "denied":
      return "completed";
    case "timed-out":
      return "limit-exceeded";
    case "cancelled":
      return "cancelled";
    case "failed":
    case "resource-exceeded":
      return "failed";
  }
}

// PURE. Builds the on-disk manifest from a finished run. The projectId is the workspace root
// (already server-resolved, never client-supplied free text); the report is already redacted at
// the orchestrator, and summarizeForAudit strips output/detail/locations as a second layer.
export function buildEditorVerificationRunEvidenceEntry(
  input: EditorVerificationRunEvidenceInput,
): EditorVerificationRunEvidenceEntry {
  const runId = input.runId;
  return {
    evidenceSchemaVersion: EVIDENCE_SCHEMA_VERSION,
    run: {
      runId,
      fingerprint: runId,
      harnessVersion: HARNESS_VERSION,
      taskType: EDITOR_VERIFICATION_RUN_EVIDENCE_KIND,
      outcome: verificationRunOutcome(input.report),
      startedAt: input.startedAt,
      finishedAt: input.startedAt + input.report.durationMs,
      durationMs: input.report.durationMs,
    },
    model: { modelId: "editor-verification-runner", costClass: "unknown" },
    usageTotals: { promptTokens: 0, completionTokens: 0, requestCount: 0, totalLatencyMs: 0 },
    context: {
      workspaceRoot: input.projectId,
      totalCandidates: 0,
      usedBytes: 0,
      budgetBytes: 0,
      droppedForBudget: 0,
      entries: [],
    },
    stateTransitions: [],
    toolCalls: [],
    commandExecutions: [],
    verification: summarizeForAudit(input.report),
  };
}

// A thrown execution has no VerificationReport to summarize. Persist only static classification and
// timing so the failed/cancelled attempt remains auditable without copying an error message or path.
export function buildEditorVerificationInterruptedEvidenceEntry(
  input: EditorVerificationInterruptedEvidenceInput,
): EditorVerificationRunEvidenceEntry {
  const durationMs = Math.max(0, input.finishedAt - input.startedAt);
  return {
    evidenceSchemaVersion: EVIDENCE_SCHEMA_VERSION,
    run: {
      runId: input.runId,
      fingerprint: input.runId,
      harnessVersion: HARNESS_VERSION,
      taskType: EDITOR_VERIFICATION_RUN_EVIDENCE_KIND,
      outcome: input.cancelled ? "cancelled" : "failed",
      startedAt: input.startedAt,
      finishedAt: input.finishedAt,
      durationMs,
    },
    model: { modelId: "editor-verification-runner", costClass: "unknown" },
    usageTotals: { promptTokens: 0, completionTokens: 0, requestCount: 0, totalLatencyMs: 0 },
    stateTransitions: [],
    toolCalls: [],
    commandExecutions: [],
    ...(input.cancelled
      ? {}
      : {
          failure: {
            category: HARNESS_CODES.INTERNAL,
            message: "Verification execution failed unexpectedly.",
          },
        }),
  };
}

// Defense in depth: applies the live redactor to every string leaf before serializing. Mirrors
// appendCommandRunEvidence/appendTerminalEvidence.
export function appendEditorVerificationRunEvidence(
  store: EvidenceStore,
  entry: EditorVerificationRunEvidenceEntry,
  redact: (input: string) => string,
  retention: RetentionPolicy = DEFAULT_RETENTION,
  onRetentionDeleted?: (deletedCount: number) => void,
): string {
  return persistEvidenceManifest(entry, store, redact, retention, onRetentionDeleted).location;
}

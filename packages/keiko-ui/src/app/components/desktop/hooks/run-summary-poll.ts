// The run-summary poll of a Chat message (GEN-PERF-CHAT-011), loaded with the first run that needs
// one so its code and the summary formatters stay out of the first-load shell (Issue #1207).
import { ApiError, fetchEvidenceManifest, fetchRunReport, patchChatMessage } from "@/lib/api";
import * as formatters from "@/lib/run-summary";
import type { RunSummaryFallbackKind, TerminalRunSummary } from "@/lib/run-summary";
import type { Chat, ChatMessage } from "@/lib/types";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { runSummarySyncDelayMs, sleepUnlessAborted } from "./abortable-sleep";
import type { RunSummarySyncResult } from "./useChatSession";

const RUN_SUMMARY_SYNC_MAX_ATTEMPTS = 120;

// GEN-PERF-CHAT-011 — outcome of a single poll attempt: a terminal summary was found, the run is
// still in flight (keep polling), or the fetch failed in a way that should stop the poll
// outright. Splitting this out of pollRunSummaryPatch keeps each fetch/fallback path
// independently readable (Sonar S3776).
type RunSummaryAttemptResult =
  | { readonly kind: "summary"; readonly summary: TerminalRunSummary }
  | { readonly kind: "retry" }
  | { readonly kind: "abort" };

type RunSummaryFormatters = typeof formatters;

function reportRunSummaryFailure(error: unknown): void {
  reportClientDiagnostic("Chat run summary could not be read.", {
    correlationId: correlationIdOf(error),
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
}

async function runSummaryFromManifestFallback(
  runId: string,
  fallbackKind: RunSummaryFallbackKind,
  formatters: RunSummaryFormatters,
): Promise<RunSummaryAttemptResult> {
  try {
    const response = await fetchEvidenceManifest(runId);
    const manifestSummary = formatters.formatRunSummaryFromManifest(
      response.manifest,
      fallbackKind,
    );
    const workflowStatus =
      manifestSummary.workflowStatus === "failed" || manifestSummary.workflowStatus === "cancelled"
        ? manifestSummary.workflowStatus
        : "completed";
    return {
      kind: "summary",
      summary: { workflowStatus, shortResult: manifestSummary.shortResult },
    };
  } catch (error) {
    // Evidence may not exist yet while the worker is still settling (404); keep polling. Any other
    // failure is recorded, and the poll still keeps going until its attempts run out.
    if (!(error instanceof ApiError) || error.status !== 404) reportRunSummaryFailure(error);
    return { kind: "retry" };
  }
}

async function attemptRunSummaryFetch(
  runId: string,
  fallbackKind: RunSummaryFallbackKind,
  formatters: RunSummaryFormatters,
): Promise<RunSummaryAttemptResult> {
  try {
    const response = await fetchRunReport(runId);
    const outcome = formatters.classifyRunReport(response.report, fallbackKind);
    return outcome.kind === "terminal"
      ? { kind: "summary", summary: outcome.summary }
      : { kind: "retry" };
  } catch (error_) {
    if (!(error_ instanceof ApiError) || error_.status !== 404) {
      reportRunSummaryFailure(error_);
      return { kind: "abort" };
    }
    return runSummaryFromManifestFallback(runId, fallbackKind, formatters);
  }
}

/** Polls the message's run until its summary settles, then patches the summary onto the message. */
export async function pollRunSummaryPatch(
  chat: Chat,
  projectPath: string,
  message: ChatMessage,
  fallbackKind: RunSummaryFallbackKind,
  signal?: AbortSignal,
): Promise<RunSummarySyncResult | undefined> {
  const runId = message.runId;
  if (runId === undefined) return undefined;

  for (let attempt = 0; attempt < RUN_SUMMARY_SYNC_MAX_ATTEMPTS; attempt += 1) {
    // GEN-PERF-CHAT-011 — abort at the fetch edge: once the owning hook unmounts, stop issuing
    // network requests instead of running out the remaining attempts.
    if (signal?.aborted === true) return undefined;

    const attemptResult = await attemptRunSummaryFetch(runId, fallbackKind, formatters);
    if (attemptResult.kind === "abort") return undefined;

    if (attemptResult.kind === "summary") {
      const patched = await patchChatMessage(
        message.id,
        chat.id,
        projectPath,
        attemptResult.summary,
      );
      return { chatId: chat.id, messageId: message.id, message: patched.message };
    }

    // GEN-PERF-CHAT-011 — aborted mid-wait: park the loop instead of spinning to max attempts.
    if (
      attempt < RUN_SUMMARY_SYNC_MAX_ATTEMPTS - 1 &&
      !(await sleepUnlessAborted(runSummarySyncDelayMs(attempt), signal))
    ) {
      return undefined;
    }
  }

  return undefined;
}

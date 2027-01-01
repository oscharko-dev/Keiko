import type {
  CodingWorkbenchRevertRefusalReason,
  CodingWorkbenchRuntimeFailureCode,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES,
  isCodingWorkbenchTurnFilePath,
  type CodingWorkbenchRuntimeGitOutcome,
  type CodingWorkbenchRuntimeInterruptedRevert,
  type CodingWorkbenchRuntimeRevertIndexOutcome,
  type CodingWorkbenchRuntimeRevertState,
  type CodingWorkbenchRuntimeRevertUnavailable,
  type CodingWorkbenchRuntimeTurnFile,
  type CodingWorkbenchRuntimeUnattributedFiles,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { OpenCodeToolProfile } from "./opencodeToolSchemas.js";

/**
 * The turn-revert vocabulary every layer of the Workbench shares (B3, S04): the runtime port that
 * does the work, the dispatcher that admits it, the coordinator that serializes it and the route
 * that answers it. Pure data, so no layer imports another to name a refusal.
 *
 * Why an undo only STAGES the runtime's revert while the run is live: committing deletes the
 * rewound messages from the session, and Keiko's history reconciliation is append-only per session
 * (a message that reappears at an already-seen position with another digest fails the run). A
 * staged revert keeps the history intact, restores the files, and stays recoverable. Only when the
 * post-completion undo window closes (#3904 AC3), after the run settled and its history was
 * captured, is a staged undo committed, so the retained session matches the workspace.
 */
export const CODING_RUNTIME_REVERT_REFUSALS = [
  "already-staged",
  "checkout-busy",
  "index-changed",
  "interrupt-failed",
  "not-admitted",
  "nothing-staged",
  "nothing-to-undo",
  "outcome-uncertain",
  "revert-failed",
  "run-unavailable",
  "turn-blocked",
  "turn-boundary-missing",
  "turn-not-recorded",
  "unsupported",
  "workspace-changed",
  "write-gate-busy",
  "write-gate-timeout",
] as const;

export type CodingRuntimeRevertRefusal = (typeof CODING_RUNTIME_REVERT_REFUSALS)[number];

/**
 * Who started a turn the operator did not. Keiko's automatic verification and delivery continuations
 * continue the human's accepted request, so an undo of the newest turn reaches back across it to that request
 * (#3904 AC3). A scheduled wake (#4271) posts nothing: the runtime fires the session's due schedule
 * itself, and its message, which carries the schedule, is the turn's own boundary.
 */
export type CodingRuntimeTurnOrigin =
  "verification-continuation" | "delivery-continuation" | "schedule-wake";

/**
 * What closing the undo window did with an undo left staged. `unsettled`: the record could not be
 * settled from the files (neither the proven nor the expected state), so it was not committed; the
 * window closes anyway and the run ends, which is a warning on the log, never a silent drop.
 */
export type CodingRuntimeStagedRevertOutcome = "committed" | "none" | "failed" | "unsettled";

export interface CodingRuntimeRevertCounts {
  readonly fileCount: number;
  readonly additions: number;
  readonly deletions: number;
}

/**
 * `no-record-possible`: the run's folder is too deep for any record of the runtime, and no edit of
 * the turn proves a change. Whether a command or a subagent changed files is Git's word, so the
 * window is told only once Git said so (`publicRevertState`).
 * `keiko-restarted`: the run ended under an earlier Keiko process, which alone could undo it.
 */
export type CodingRuntimeUndoUnavailable =
  | CodingWorkbenchRuntimeRevertUnavailable
  | "no-record-possible"
  | "keiko-restarted"
  | "run-stopped";

export interface CodingRuntimeRevertState extends CodingRuntimeRevertCounts {
  readonly staged: boolean;
  /** A staged Undo whose file witness cannot support Restore. */
  readonly restoreUnavailable?: true | undefined;
  /** The first files of the newest turn a list can name; absent for a staged undo. */
  readonly files?: readonly CodingWorkbenchRuntimeTurnFile[] | undefined;
  /** Files of the turn its own edits do not explain; absent when none, and for a staged undo. */
  readonly unattributed?: CodingWorkbenchRuntimeUnattributedFiles | undefined;
  /** What the undo did to the Git index of the paths the turn staged; absent when none (U-34b). */
  readonly index?: CodingWorkbenchRuntimeRevertIndexOutcome | undefined;
  /** Index paths of the newest turn an undo can still take back; absent when none. */
  readonly indexPathCount?: number | undefined;
  /** The turn's Git index record is incomplete: Undo is offered but restores no index path. */
  readonly indexIncomplete?: boolean | undefined;
  /** An Undo or Restore the files could not settle holds the next turn back; absent otherwise. */
  readonly unsettled?: boolean | undefined;
  /** What a crash left of this run's last Undo or Restore; absent when none was cut off. */
  readonly interrupted?: CodingWorkbenchRuntimeInterruptedRevert | undefined;
  /** The newest turn changed files and the run offers no Undo for them; absent otherwise. */
  readonly unavailable?: CodingRuntimeUndoUnavailable | undefined;
}

/** The state as the window gets it. */
export function publicRevertState(
  state: CodingRuntimeRevertState | undefined,
  git: CodingWorkbenchRuntimeGitOutcome | undefined,
): CodingWorkbenchRuntimeRevertState | undefined {
  // No count is known for it either, so the payload says it beside the run, not as a revert state.
  if (
    state === undefined ||
    state.unavailable === "keiko-restarted" ||
    state.unavailable === "run-stopped"
  )
    return undefined;
  const { unavailable, ...counts } = state;
  if (unavailable === undefined) return counts;
  if (unavailable !== "no-record-possible") return { ...counts, unavailable };
  return turnChangedFiles(git) ? { ...counts, unavailable: "state-path-too-long" } : counts;
}

function turnChangedFiles(git: CodingWorkbenchRuntimeGitOutcome | undefined): boolean {
  if (git?.state === "uncounted") return git.commit !== undefined;
  return git?.state === "read" && git.changed;
}

/** The files of a turn as the browser lists them: bounded, and none whose path hides something. */
export function listedTurnFiles(
  files: readonly {
    readonly file: string;
    readonly additions: number;
    readonly deletions: number;
  }[],
): readonly CodingWorkbenchRuntimeTurnFile[] {
  return files
    .filter(({ file }) => isCodingWorkbenchTurnFilePath(file))
    .slice(0, CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES)
    .map(({ file, additions, deletions }) => ({ path: file, additions, deletions }));
}

/** The same bounds for files that are only named. */
export function listedPaths(files: readonly string[]): readonly string[] {
  return files
    .filter(isCodingWorkbenchTurnFilePath)
    .slice(0, CODING_WORKBENCH_RUNTIME_REVERT_MAX_FILES);
}

export type CodingRuntimeRevertResult =
  | ({ readonly ok: true } & CodingRuntimeRevertCounts)
  | { readonly ok: false; readonly reason: CodingRuntimeRevertRefusal };

type RevertFailureCode = Extract<
  CodingWorkbenchRuntimeFailureCode,
  "authority-resolution-failed" | "invalid-intent" | "runtime-failed"
>;

/**
 * The failure code each refusal answers with. A refusal that states a fact about the request or the
 * run's current state is the request's own (`invalid-intent`); one the authority guard made is an
 * authority failure; everything else is the runtime failing. A record keyed by the closed refusal
 * list, so a new refusal cannot be added without choosing its answer.
 */
const REVERT_REFUSAL_FAILURE_CODES = {
  "already-staged": "invalid-intent",
  "checkout-busy": "invalid-intent",
  "interrupt-failed": "runtime-failed",
  "not-admitted": "authority-resolution-failed",
  "nothing-staged": "invalid-intent",
  "nothing-to-undo": "invalid-intent",
  "outcome-uncertain": "runtime-failed",
  "revert-failed": "runtime-failed",
  "run-unavailable": "runtime-failed",
  "turn-blocked": "runtime-failed",
  "turn-boundary-missing": "invalid-intent",
  unsupported: "invalid-intent",
  "workspace-changed": "invalid-intent",
  "index-changed": "invalid-intent",
  "turn-not-recorded": "runtime-failed",
  "write-gate-busy": "runtime-failed",
  "write-gate-timeout": "runtime-failed",
} as const satisfies Record<CodingRuntimeRevertRefusal, RevertFailureCode>;

export function revertRefusalFailureCode(reason: CodingRuntimeRevertRefusal): RevertFailureCode {
  return REVERT_REFUSAL_FAILURE_CODES[reason];
}

/** What the person is told for each refusal answered with `invalid-intent`; `null` for the rest. */
const REVERT_REFUSAL_REASONS = {
  "already-staged": "nothing-left",
  "checkout-busy": "checkout-busy",
  "interrupt-failed": null,
  "not-admitted": null,
  "nothing-staged": "nothing-left",
  "nothing-to-undo": "nothing-left",
  "outcome-uncertain": null,
  "revert-failed": null,
  "run-unavailable": null,
  "turn-blocked": null,
  "turn-boundary-missing": "not-possible",
  unsupported: "not-possible",
  "workspace-changed": "files-changed",
  "index-changed": "index-changed",
  "turn-not-recorded": null,
  "write-gate-busy": null,
  "write-gate-timeout": null,
} as const satisfies Record<CodingRuntimeRevertRefusal, CodingWorkbenchRevertRefusalReason | null>;

export function revertRefusalReason(
  reason: CodingRuntimeRevertRefusal,
): CodingWorkbenchRevertRefusalReason | undefined {
  return REVERT_REFUSAL_REASONS[reason] ?? undefined;
}

// LEGACY-WINDOWS-TOOLS: the Windows direct profile records no snapshots (#74). Native runs report
// the reason in the run's revert state. Linux has no platform-wide notice (ADR-0183).
export function codingUndoUnavailable(
  platform: NodeJS.Platform,
  profile: OpenCodeToolProfile,
): "windows" | undefined {
  return platform === "win32" && profile === "direct" ? "windows" : undefined;
}

// Body-free Activity Log evidence for the Editor's workspace replace. The line carries counts and
// closed values only: never the search text, the replacement, a path or the root.

import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type {
  WorkspaceReplaceApplyResponse,
  WorkspaceReplacePreviewResponse,
} from "@oscharko-dev/keiko-contracts";
import { correlationIdOrUnknown } from "../correlation.js";
import type { ServerLogSink } from "../observability/index.js";

// A preview the server accepted could be refused on apply, and the log showed two request lines
// without saying what was reviewed, left out or refused.
const WORKSPACE_REPLACE_COMPLETED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "editor.workspace-replace.completed",
  category: "search",
  owner: "keiko-server",
  emitter: "editor.workspaceReplaceEvidence.record",
  fields: {
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["preview", "apply"],
    },
    // Files the preview proposes, or files apply wrote.
    fileCount: { type: "integer", dataClass: "count", required: true },
    // Preview only: the proposed replacements, the matching files left out, and how many of those
    // were left out because the replaced file would exceed the size bound.
    editCount: { type: "integer", dataClass: "count", required: false },
    omittedFileCount: { type: "integer", dataClass: "count", required: false },
    oversizedFileCount: { type: "integer", dataClass: "count", required: false },
    // Apply only: reviewed files that were not written.
    conflictCount: { type: "integer", dataClass: "count", required: false },
    completeness: { type: "string", dataClass: "completeness-state", required: true },
    loss: { type: "string", dataClass: "loss-state", required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["editor-workspace-replace-refusal"],
  proofIds: ["editor.workspace-replace.completed.line"],
  releaseImpact: "patch",
});

interface EvidencePort {
  readonly activityLog?: ServerLogSink | undefined;
}

type ReplaceCounts =
  | {
      readonly phase: "preview";
      readonly fileCount: number;
      readonly editCount: number;
      readonly omittedFileCount: number;
      readonly oversizedFileCount: number;
    }
  | { readonly phase: "apply"; readonly fileCount: number; readonly conflictCount: number };

function record(
  deps: EvidencePort,
  correlationId: string | undefined,
  counts: ReplaceCounts,
): void {
  deps.activityLog?.write(
    activityLogEvent(
      WORKSPACE_REPLACE_COMPLETED,
      { correlationId: correlationIdOrUnknown(correlationId), status: 200 },
      { ...counts, completeness: "complete", loss: "none" },
    ),
  );
}

export function recordWorkspaceReplacePreviewed(
  deps: EvidencePort,
  correlationId: string | undefined,
  preview: {
    readonly response: WorkspaceReplacePreviewResponse;
    readonly oversizedFileCount: number;
  },
): void {
  const { fileCount, editCount, omittedFileCount } = preview.response;
  const { oversizedFileCount } = preview;
  record(deps, correlationId, {
    phase: "preview",
    fileCount,
    editCount,
    omittedFileCount,
    oversizedFileCount,
  });
}

export function recordWorkspaceReplaceApplied(
  deps: EvidencePort,
  correlationId: string | undefined,
  { appliedCount, conflictCount }: WorkspaceReplaceApplyResponse,
): void {
  record(deps, correlationId, { phase: "apply", fileCount: appliedCount, conflictCount });
}

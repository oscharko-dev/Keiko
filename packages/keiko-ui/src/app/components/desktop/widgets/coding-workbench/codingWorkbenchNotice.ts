import { Icons } from "../../Icons";
import type { IssueIntakeState } from "./useCodingWorkbenchIssueIntake";

export const workbenchNoticeMarks = {
  error: Icons.error,
  warning: Icons.warning,
  info: Icons.info,
  hint: Icons.info,
} as const;

export type WorkbenchNoticeTone = keyof typeof workbenchNoticeMarks;

export const issueIntakeNoticeTones: Readonly<
  Record<Extract<IssueIntakeState, { readonly kind: "failed" }>["failure"], WorkbenchNoticeTone>
> = {
  "invalid-reference": "warning",
  "repository-mismatch": "warning",
  "auth-required": "warning",
  "issue-unavailable": "error",
  "clone-failed": "error",
  "authority-denied": "info",
  cancelled: "hint",
  unknown: "error",
  "read-transient-failure": "error",
  "unknown-repository": "hint",
  "repository-not-connected": "hint",
  "multiple-issues": "warning",
};

// The person can resolve these preflight refusals and try again.
const CORRECTABLE_RUN_REFUSALS: ReadonlySet<string> = new Set([
  "CODING_RUNTIME_INVALID_INTENT",
  "CODING_RUNTIME_ACTIVE_RUN_CONFLICT",
  "CODING_RUNTIME_WORKSPACE_SELECTION_MISMATCH",
  "CODING_RUNTIME_MODEL_CHANGED_DURING_CHECK",
  "CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED",
  "CODING_RUNTIME_AUTHORITY_EXPIRED",
  "CODING_RUNTIME_AUTHORITY_BUDGET_EXCEEDED",
  "CODING_RUNTIME_REPLAY_CAP_EXHAUSTED",
  "CODING_RUNTIME_RETRY_BINDING_CHANGED",
  "CODING_RUNTIME_KNOWLEDGE_POD_UNAVAILABLE",
  "CODING_RUNTIME_JIRA_POD_UNAVAILABLE",
  "CODING_RUNTIME_GITHUB_POD_UNAVAILABLE",
  "CODING_RUNTIME_MCP_SERVER_UNAVAILABLE",
]);

const POLICY_RUN_REFUSALS: ReadonlySet<string> = new Set([
  "CODING_RUNTIME_EDITS_BLOCKED",
  "CODING_RUNTIME_AUTHORITY_REPLAYED",
  "CODING_RUNTIME_POD_RUNTIME_UNSUPPORTED",
  "CODING_RUNTIME_MCP_RUNTIME_UNSUPPORTED",
]);

const SETUP_RUN_REFUSALS: ReadonlySet<string> = new Set([
  "CODING_RUNTIME_MODEL_UNAVAILABLE",
  "CODING_RUNTIME_EXPECTED_WORKSPACE_MISSING",
  "CODING_RUNTIME_WORKSPACE_UNQUALIFIED",
  "CODING_RUNTIME_WORKSPACE_LOCATION_UNSUPPORTED",
  "CODING_RUNTIME_WORKSPACE_VOLUME_UNSUPPORTED",
]);

export function workbenchRunRefusalTone(
  code: string,
): Exclude<WorkbenchNoticeTone, "error"> | null {
  if (CORRECTABLE_RUN_REFUSALS.has(code)) return "warning";
  if (POLICY_RUN_REFUSALS.has(code)) return "info";
  return SETUP_RUN_REFUSALS.has(code) ? "hint" : null;
}

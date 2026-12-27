// Post-apply verification orchestration for editor-driven patch apply (Issue #1204, ADR-0042 D7,
// ADR-0043). After a generated test patch is applied to the workspace, this re-confirms the candidate
// IN PLACE — it runs the applied test file(s) as a targeted-test step through the keiko-verification
// orchestrator, isolated by an ENFORCED, deny-by-default network-egress boundary (keiko-sandbox). It is
// a confirmation that an already-assured candidate still holds (integration + write-conflict), NOT the
// generation-time mutation/coverage gate (that stays in #1202/#1203).
//
// Egress is enforced fail-closed: the host is probed for a network-isolating sandbox backend, and the
// orchestrator runs with "enforce-or-fail-closed". On a host with a backend the applied test executes
// with network:"none" (attested); on a host without one the untrusted test code is NOT executed and the
// outcome is `denied`. The applied test runs against the real workspace (filesystem inherited) because
// the user explicitly applied the patch there; only egress — the data-exfiltration threat — is blocked.
//
// The node effects (sandbox probe, orchestrator run) sit behind an injectable port so the route's tests
// drive deterministic outcomes without a sandbox backend.

import { DEFAULT_SANDBOX_POLICY } from "@oscharko-dev/keiko-tools";
import {
  DEFAULT_VERIFICATION_LIMITS,
  planDirectTargetedTests,
  type VerificationReport,
  type VerificationResult,
} from "@oscharko-dev/keiko-verification";
import {
  detectWorkspaceAt,
  type WorkspaceFs,
  type WorkspaceInfo,
} from "@oscharko-dev/keiko-workspace";
import type { EditorPatchVerificationSummary } from "@oscharko-dev/keiko-contracts";
import {
  executeVerificationEnforced,
  probeNetworkIsolationServed,
  type NetworkIsolationProbe,
} from "./verificationExecution.js";

// Re-exported for the existing postApplyVerification tests (Issue #2211): the implementation moved to
// verificationExecution.ts, but the import path `./postApplyVerification.js` stays stable for callers.
export { probeNetworkIsolation } from "./verificationExecution.js";
export type { NetworkIsolationProbe };

export interface PostApplyVerificationArgs {
  readonly realRoot: string;
  readonly fs: WorkspaceFs;
  // Workspace-relative paths of the applied test files to re-confirm (deleted paths excluded).
  readonly appliedTestFiles: readonly string[];
  readonly signal: AbortSignal;
  // The patch-apply request correlation id. This keeps termination evidence emitted by the
  // verification subprocess on the same reconstructable activity-log timeline as the apply.
  readonly correlationId?: string | undefined;
}

export interface PostApplyVerificationResult {
  readonly summary: EditorPatchVerificationSummary;
  // Content-free command label for the audit record (Issue #1204 AC13). No file paths.
  readonly command: string;
}

/** Injectable post-apply verification port (tests supply a deterministic outcome). */
export type PostApplyVerificationPort = (
  args: PostApplyVerificationArgs,
) => Promise<PostApplyVerificationResult>;

export interface PostApplyVerificationPreflightArgs {
  readonly realRoot: string;
  readonly fs: WorkspaceFs;
  // Workspace-relative paths that would be verified if the patch is written.
  readonly appliedTestFiles: readonly string[];
  readonly correlationId?: string | undefined;
}

export type PostApplyVerificationPreflightResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly summary: EditorPatchVerificationSummary;
      readonly command: string;
    };

/** Injectable pre-write verification preflight port. */
export type PostApplyVerificationPreflightPort = (
  args: PostApplyVerificationPreflightArgs,
) => Promise<PostApplyVerificationPreflightResult>;

const ENV_ALLOWLIST_COUNT = DEFAULT_SANDBOX_POLICY.envAllowlist.length;

function bounds(): EditorPatchVerificationSummary["bounds"] {
  return {
    wallTimeMs: DEFAULT_VERIFICATION_LIMITS.wallTimeMs,
    maxOutputBytes: DEFAULT_VERIFICATION_LIMITS.maxOutputBytes,
    envAllowlistCount: ENV_ALLOWLIST_COUNT,
  };
}

/** The summary for a post-apply verification that did not run (no resolvable targeted test). */
export function notRunVerificationSummary(): EditorPatchVerificationSummary {
  return {
    outcome: "not-run",
    networkEnforced: false,
    sandboxBackend: "none",
    stepCount: 0,
    passed: 0,
    failed: 0,
    durationMs: 0,
    bounds: bounds(),
    preApply: false,
    secretsRedacted: true,
    detail: "No runnable test was resolved for the applied files; verification did not run.",
  };
}

/** The summary for a verification explicitly skipped by configured deployment policy. */
export function skippedVerificationSummary(): EditorPatchVerificationSummary {
  return {
    outcome: "skipped",
    networkEnforced: false,
    sandboxBackend: "none",
    stepCount: 0,
    passed: 0,
    failed: 0,
    durationMs: 0,
    bounds: bounds(),
    preApply: false,
    secretsRedacted: true,
    detail: "Post-apply verification was disabled by configured policy.",
  };
}

/** The summary for a verification denied before patch application because egress cannot be enforced. */
export function deniedVerificationSummary(): EditorPatchVerificationSummary {
  return {
    outcome: "denied",
    networkEnforced: false,
    sandboxBackend: "none",
    stepCount: 0,
    passed: 0,
    failed: 0,
    durationMs: 0,
    bounds: bounds(),
    preApply: true,
    secretsRedacted: true,
    detail: "No enforcing sandbox backend is available on this host; the patch was not applied.",
  };
}

function isRunnableTestFramework(workspace: WorkspaceInfo): boolean {
  return (
    workspace.testFramework === "vitest" ||
    workspace.testFramework === "jest" ||
    workspace.testFramework === "node-test"
  );
}

// Statuses that count as an actual test failure. `denied` is deliberately excluded: a denied step was
// never executed (egress could not be enforced), so it is surfaced via the distinct `denied` outcome,
// not as a failed test.
const FAILED_STATUSES: ReadonlySet<VerificationResult["status"]> = new Set([
  "failed",
  "timed-out",
  "resource-exceeded",
]);

function networkEnforcedFromReport(results: readonly VerificationResult[]): boolean {
  return results.some((result) =>
    result.appliedLimits.some((decision) => decision.dimension === "network" && decision.enforced),
  );
}

function outcomeFor(
  denied: boolean,
  report: VerificationReport,
): EditorPatchVerificationSummary["outcome"] {
  if (denied) return "denied";
  if (report.overallStatus === "passed") return "passed";
  // Every step was skipped: nothing ran, so nothing failed and nothing is to be reverted.
  return report.overallStatus === "skipped" ? "not-run" : "failed";
}

// Maps the orchestrator report onto the content-free verification summary. A `denied` step (egress could
// not be enforced) is surfaced distinctly from a `failed` step (the applied test did not pass).
// Exported for direct regression coverage (Issue #2723): pure, no closures, otherwise only reachable
// through a real sandboxed verification run.
export function toSummary(
  report: VerificationReport,
  probe: NetworkIsolationProbe,
): EditorPatchVerificationSummary {
  const results = report.results;
  const denied = results.some((result) => result.status === "denied");
  const passed = results.filter((result) => result.status === "passed").length;
  const failed = results.filter((result) => FAILED_STATUSES.has(result.status)).length;
  const outcome = outcomeFor(denied, report);
  return {
    outcome,
    networkEnforced: !denied && networkEnforcedFromReport(results),
    sandboxBackend: denied ? "none" : probe.backend,
    stepCount: results.length,
    passed,
    failed,
    durationMs: report.durationMs,
    bounds: bounds(),
    preApply: false,
    secretsRedacted: true,
    detail: detailFor(outcome),
  };
}

function detailFor(outcome: EditorPatchVerificationSummary["outcome"]): string {
  if (outcome === "denied") {
    return "No enforcing sandbox backend is available on this host; the applied test was not executed.";
  }
  if (outcome === "failed") {
    return "The applied test did not pass under enforced isolation. Review the change and the revert proposal.";
  }
  if (outcome === "not-run") {
    return "The applied test was not executed; verification did not run.";
  }
  return "The applied test passed under enforced isolation.";
}

function verificationCommand(workspace: WorkspaceInfo): string {
  if (workspace.testFramework === "vitest") {
    return "npx vitest run";
  }
  if (workspace.testFramework === "jest") {
    return "npx jest";
  }
  if (workspace.testFramework === "node-test") {
    return "node --test";
  }
  return "none";
}

export function requiresPostApplyVerificationPreflight(
  workspace: WorkspaceInfo,
  appliedTestFiles: readonly string[],
): boolean {
  if (!isRunnableTestFramework(workspace)) {
    return false;
  }
  return appliedTestFiles.length > 0;
}

// The route's default post-apply verification: plan a targeted-test step for the applied files, then run
// it through the orchestrator with enforced, fail-closed egress isolation.
export const defaultPostApplyVerification: PostApplyVerificationPort = async (args) => {
  const workspace = detectWorkspaceAt(args.realRoot, args.fs);
  const steps = planDirectTargetedTests(workspace, args.appliedTestFiles, args.fs);
  if (steps.length === 0) {
    return { summary: notRunVerificationSummary(), command: "none" };
  }
  const { report, probe } = await executeVerificationEnforced({
    plan: { workspaceRoot: workspace.root, steps },
    workspace,
    // The admitted capability must reach the EFFECT, not just detection and planning (#3347 owner
    // P1). Omitting it here made runVerification fall back to `nodeWorkspaceFs` at the command
    // spawn boundary, so a managed root replaced or revoked after planning could still execute the
    // verification command through unbound filesystem authority.
    fs: args.fs,
    signal: args.signal,
    probeCwd: args.realRoot,
    correlationId: args.correlationId,
  });
  return { summary: toSummary(report, probe), command: verificationCommand(workspace) };
};

// Preflight the same isolation control before any workspace write. If no targeted test would run, the
// route may apply and report `not-run` post-apply; otherwise an unenforced host fails closed before write.
// It asks the same probe the execution runs under, so a Docker that is installed and not running is
// refused here too, before the write, instead of after it (#4519).
export const defaultPostApplyVerificationPreflight: PostApplyVerificationPreflightPort = async (
  args,
) => {
  const workspace = detectWorkspaceAt(args.realRoot, args.fs);
  if (!requiresPostApplyVerificationPreflight(workspace, args.appliedTestFiles)) {
    return { ok: true };
  }
  const probe = await probeNetworkIsolationServed(args.realRoot, undefined, args.correlationId);
  if (probe.available) {
    return { ok: true };
  }
  return { ok: false, summary: deniedVerificationSummary(), command: "none" };
};

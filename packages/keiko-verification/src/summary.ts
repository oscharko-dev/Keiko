// The render surfaces over a VerificationReport (ADR-0007). buildVerificationSummary is the
// structured CLI/SDK view (keeps the redacted output digest); summarizeForAudit is the audit-ledger
// projection that EXCLUDES raw output text (mirroring ADR-0005 audit excerpt-exclusion), keeping
// only status/exit/duration/appliedLimits/counts; renderMarkdownSummary is a PR/issue table. Every
// composed string is run through redact() so nothing a summary emits can leak a secret. Pure — no IO.

// The pure summary type interfaces live in @oscharko-dev/keiko-contracts (issue #158). The
// import+export split lets this file reference VerificationSummary/VerificationAuditSummary in
// its own function return types while still re-exporting the types from the package barrel.
import type { VerificationSummary, VerificationAuditSummary } from "@oscharko-dev/keiko-contracts";
export type { VerificationSummary, VerificationAuditSummary };
export type { VerificationResultSummary, AuditResultEntry } from "@oscharko-dev/keiko-contracts";

import { verificationVerdictText } from "@oscharko-dev/keiko-contracts/runtime/verification";
import { redact } from "@oscharko-dev/keiko-security";
import type { VerificationReport, VerificationResult, VerificationStatus } from "./types.js";

export function buildVerificationSummary(report: VerificationReport): VerificationSummary {
  return {
    workspaceRoot: report.workspaceRoot,
    overallStatus: report.overallStatus,
    durationMs: report.durationMs,
    counts: report.counts,
    results: report.results.map((r) => ({
      kind: r.kind,
      scriptName: r.scriptName,
      command: redact(`${r.command} ${r.args.join(" ")}`.trim()),
      status: r.status,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      truncated: r.truncated,
      // r.outputSummary is already redacted at the orchestrator; re-redact as defence in depth.
      outputSummary: redact(r.outputSummary),
      appliedLimits: r.appliedLimits,
      detail: r.detail === undefined ? undefined : redact(r.detail),
      // Additive (Issue #2210, ADR-0126 D3): carried through unredacted — locations are structured
      // file/line/column coordinates, never raw command output (see VerificationFailureLocation).
      locations: r.locations,
    })),
  };
}

export function summarizeForAudit(report: VerificationReport): VerificationAuditSummary {
  return {
    workspaceRoot: report.workspaceRoot,
    overallStatus: report.overallStatus,
    durationMs: report.durationMs,
    counts: report.counts,
    results: report.results.map((r) => ({
      kind: r.kind,
      scriptName: r.scriptName,
      command: redact(`${r.command} ${r.args.join(" ")}`.trim()),
      status: r.status,
      exitCode: r.exitCode,
      durationMs: r.durationMs,
      truncated: r.truncated,
      appliedLimits: r.appliedLimits,
    })),
  };
}

function statusMark(status: VerificationStatus): string {
  if (status === "passed") {
    return "pass";
  }
  if (status === "skipped") {
    return "skip";
  }
  if (status === "denied") {
    return "not run";
  }
  if (status === "cancelled") {
    return "cancelled";
  }
  return "FAIL";
}

function markdownRow(result: VerificationResult): string {
  const cmd = redact(`${result.command} ${result.args.join(" ")}`.trim());
  const detail = result.detail === undefined ? "" : redact(result.detail);
  const exit = result.exitCode === null ? "—" : String(result.exitCode);
  return `| ${result.kind} | ${result.status} | ${exit} | ${String(result.durationMs)} | \`${cmd}\` | ${detail} |`;
}

// A PR/issue Markdown table. Every cell that can carry command-derived text is redacted.
export function renderMarkdownSummary(report: VerificationReport): string {
  const verdict = verificationVerdictText(report);
  const header = `### Verification: ${
    report.overallStatus === "skipped"
      ? verdict
      : `${statusMark(report.overallStatus)} (${verdict})`
  }`;
  const tableHead =
    "| Kind | Status | Exit | ms | Command | Detail |\n| --- | --- | --- | --- | --- | --- |";
  const rows = report.results.map(markdownRow).join("\n");
  return `${header}\n\n${tableHead}\n${rows}\n`;
}

// `keiko verify` — the real verification gate (NOT a dry-run). It detects the workspace, builds a
// plan from the detected npm scripts, runs the allowlisted commands through the #6 safe tool layer
// under per-command resource limits, and prints a redacted human table (or --json of the report).
// Exit 0 when overall status is `passed` or `skipped`; 1 when a step did not pass, a step was denied
// (the report then reads "not verified") or a workspace/runtime error occurred; 2 on a usage error.
// Mirrors runContextCli's structure (flag parsing, --json, typed error catch at the boundary).

import type { VerificationKind, VerificationReport } from "@oscharko-dev/keiko-verification";
// GEN-PERF-CLI-001 — workspace/verification graphs load on dispatch, not CLI parse.
import { loadVerification, loadWorkspaceModule } from "./lazy-modules.js";
import type { CliIo } from "./runner.js";

const VALID_KINDS: ReadonlySet<string> = new Set<VerificationKind>([
  "test",
  "targeted-test",
  "typecheck",
  "lint",
  "build",
]);

const USAGE = `Usage:
  keiko verify [--dir PATH] [--only KIND[,KIND]] [--changed FILE[,FILE]] [--json]

Runs the project's own gates (typecheck, lint, test, build) through the safe tool
layer under per-command resource limits and prints a redacted evidence summary.
KIND is one of: test, targeted-test, typecheck, lint, build.
`;

interface VerifyArgs {
  readonly dir: string;
  readonly only: readonly VerificationKind[] | undefined;
  readonly changed: readonly string[] | undefined;
  readonly json: boolean;
}

function parseKinds(raw: string): readonly VerificationKind[] | null {
  const parts = raw.split(",").map((p) => p.trim());
  if (parts.some((p) => !VALID_KINDS.has(p))) {
    return null;
  }
  return parts as readonly VerificationKind[];
}

interface RawVerifyOptions {
  dir?: string | undefined;
  only?: string | undefined;
  changed?: string | undefined;
  json: boolean;
}

// KEIKO-0492: left-to-right scan, mirroring parseUiArgs/parseUninstallArgs. Any token that is not
// `--json`, `--dir <v>`, `--only <v>`, or `--changed <v>` is a usage error — this is what stops a
// mistyped `--onlyy` from being silently ignored and escalating a targeted run into the full plan.
// Empty and `--`-prefixed values are also rejected (an empty `--dir` used to fall through to
// `detectWorkspace("")` because `??` does not replace `""`).
function readValueFlag(
  args: readonly string[],
  index: number,
  raw: RawVerifyOptions,
  flag: "--dir" | "--only" | "--changed",
): number | null {
  const value = args[index + 1];
  if (value === undefined || value.length === 0 || value.startsWith("--")) {
    return null;
  }
  if (flag === "--dir") raw.dir = value;
  else if (flag === "--only") raw.only = value;
  else raw.changed = value;
  return index + 2;
}

function collectVerifyOptions(args: readonly string[]): RawVerifyOptions | null {
  const raw: RawVerifyOptions = { json: false };
  let i = 0;
  while (i < args.length) {
    const arg = args[i];
    if (arg === "--json") {
      raw.json = true;
      i += 1;
      continue;
    }
    if (arg === "--dir" || arg === "--only" || arg === "--changed") {
      const next = readValueFlag(args, i, raw, arg);
      if (next === null) return null;
      i = next;
      continue;
    }
    return null;
  }
  return raw;
}

function parseArgs(args: readonly string[]): VerifyArgs | null {
  const raw = collectVerifyOptions(args);
  if (raw === null) return null;
  const only = raw.only === undefined ? undefined : parseKinds(raw.only);
  if (only === null) return null;
  const changed =
    raw.changed === undefined ? undefined : raw.changed.split(",").map((p) => p.trim());
  return { dir: raw.dir ?? ".", only, changed, json: raw.json };
}

async function runPlan(parsed: VerifyArgs, io: CliIo): Promise<VerificationReport> {
  const [{ detectWorkspace }, verification] = await Promise.all([
    loadWorkspaceModule(),
    loadVerification(),
  ]);
  const workspace = detectWorkspace(parsed.dir);
  const catalog = verification.detectScripts(workspace);
  const plan = verification.buildVerificationPlan(workspace, catalog, {
    only: parsed.only,
    changedFiles: parsed.changed,
  });
  if (plan.steps.length === 0) {
    throw new verification.EmptyPlanError(
      "verification plan contains no runnable or skipped steps",
    );
  }
  return verification.runVerification(plan, {
    workspace,
    networkEnforcement: "enforce-or-degrade",
    onContainerEnginePassedOver: (engine) => {
      const name = engine === "docker" ? "Docker" : "Podman";
      io.err(
        `Note: ${name} is installed but does not answer on this computer, so the checks do not use it.\n`,
      );
    },
  });
}

async function renderText(report: VerificationReport, io: CliIo): Promise<void> {
  const { buildVerificationSummary, verificationVerdictText } = await loadVerification();
  const summary = buildVerificationSummary(report);
  io.out(`Verification: ${verificationVerdictText(report)} (${String(summary.durationMs)}ms)\n`);
  io.out("KIND\tSTATUS\tEXIT\tMS\tCOMMAND\tDETAIL\n");
  for (const r of summary.results) {
    const exit = r.exitCode === null ? "-" : String(r.exitCode);
    io.out(
      `${r.kind}\t${r.status}\t${exit}\t${String(r.durationMs)}\t${r.command}\t${r.detail ?? ""}\n`,
    );
  }
}

export async function runVerifyCli(args: readonly string[], io: CliIo): Promise<number> {
  // Issue #640: handle --help / -h before workflow-arg validation so help discovery exits 0
  // with usage on stdout, not 2 with a validation error on stderr.
  if (args.includes("--help") || args.includes("-h")) {
    io.out(USAGE);
    return 0;
  }
  const parsed = parseArgs(args);
  if (parsed === null) {
    io.err(USAGE);
    return 2;
  }
  const [{ WorkspaceError }, { buildVerificationSummary, VerificationError }] = await Promise.all([
    loadWorkspaceModule(),
    loadVerification(),
  ]);
  try {
    const report = await runPlan(parsed, io);
    if (parsed.json) {
      io.out(`${JSON.stringify(buildVerificationSummary(report), null, 2)}\n`);
    } else {
      await renderText(report, io);
    }
    // "skipped" (at least one planned step did not run) is printed as "not fully checked", never as
    // "passed" (#3390); for the operator's CLI it is still not a failure -- exit 0, with the summary
    // naming what did not run.
    return report.overallStatus === "passed" || report.overallStatus === "skipped" ? 0 : 1;
  } catch (error) {
    if (error instanceof WorkspaceError) {
      io.err(`Error [${error.code}]: ${error.message}\n`);
      return 1;
    }
    if (error instanceof VerificationError) {
      io.err(`Error [${error.code}]: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

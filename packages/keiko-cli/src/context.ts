// `keiko context` — a DRY-RUN-BY-CONSTRUCTION repository-context summary. It detects a
// workspace, builds a redacted structured summary (and a context pack when --task/--budget is
// given), and prints a human table or JSON. It NEVER constructs an agent session and NEVER
// calls a model: there is no import of the harness/gateway run path in this file.

import type { WorkspaceSummary } from "@oscharko-dev/keiko-workspace";
// KEIKO-0655: shared argv-parsing helper replaces the byte-identical flagValue copy this file held.
import { flagValue } from "./cli-arg-parsing.js";
// GEN-PERF-CLI-001 — the workspace graph loads at dispatch; module scope stays type-only.
import { loadWorkspaceModule } from "./lazy-modules.js";
import type { CliIo } from "./runner.js";

type WorkspacePackage = typeof import("@oscharko-dev/keiko-workspace");

const USAGE = `Usage:
  keiko context [--dir PATH] [--task TEXT] [--budget BYTES] [--json]

Detects the workspace, prints a redacted context summary, and (with --task or
--budget) a deterministic context pack. Dry-run by construction: no model is called.
`;

interface ContextArgs {
  readonly dir: string;
  readonly task: string | undefined;
  readonly budget: number | undefined;
  readonly json: boolean;
}

function validContextOptions(args: readonly string[]): boolean {
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === undefined || seen.has(flag)) return false;
    seen.add(flag);
    if (flag === "--json") continue;
    if (flag !== "--dir" && flag !== "--task" && flag !== "--budget") return false;
    index += 1;
  }
  return true;
}

function parseArgs(args: readonly string[]): ContextArgs | null {
  if (!validContextOptions(args)) return null;
  const dirRaw = flagValue(args, "--dir");
  const taskRaw = flagValue(args, "--task");
  const budgetRaw = flagValue(args, "--budget");
  if (dirRaw === null || taskRaw === null || budgetRaw === null) {
    return null;
  }
  if (budgetRaw !== undefined && !/^[1-9]\d*$/.test(budgetRaw)) {
    return null;
  }
  const budget = budgetRaw === undefined ? undefined : Number.parseInt(budgetRaw, 10);
  if (budget !== undefined && !Number.isSafeInteger(budget)) {
    return null;
  }
  return { dir: dirRaw ?? ".", task: taskRaw, budget, json: args.includes("--json") };
}

function buildSummary(parsed: ContextArgs, ws: WorkspacePackage): WorkspaceSummary {
  const workspace = ws.detectWorkspace(parsed.dir);
  const { files, stats } = ws.discoverWithStats(workspace, ws.DEFAULT_CONTEXT_REQUEST.discovery);
  const wantsPack = parsed.task !== undefined || parsed.budget !== undefined;
  if (!wantsPack) {
    return ws.buildWorkspaceSummary(workspace, undefined, stats);
  }
  const pack = ws.buildContextPackFromFiles(
    workspace,
    {
      ...ws.DEFAULT_CONTEXT_REQUEST,
      task: parsed.task,
      budgetBytes: parsed.budget ?? ws.DEFAULT_CONTEXT_REQUEST.budgetBytes,
    },
    files,
  );
  return ws.buildWorkspaceSummary(workspace, pack, stats);
}

function renderContext(summary: WorkspaceSummary, io: CliIo): void {
  const context = summary.context;
  if (context === undefined) {
    return;
  }
  io.out(
    `Context:   used=${String(context.usedBytes)}/${String(context.budgetBytes)} bytes, dropped=${String(context.droppedForBudget)}\n`,
  );
  io.out("PATH\tREASON\tSIZE\tEXCERPT-BYTES\tTRUNCATED\n");
  for (const entry of context.entries) {
    io.out(
      `${entry.path}\t${entry.selectionReason}\t${String(entry.sizeBytes)}\t${String(entry.excerptBytes)}\t${entry.truncated ? "yes" : "no"}\n`,
    );
  }
}

function renderText(summary: WorkspaceSummary, io: CliIo): void {
  io.out(`Workspace: ${summary.root}\n`);
  io.out(`Name:      ${summary.name ?? "(none)"}\n`);
  io.out(`Version:   ${summary.version ?? "(none)"}\n`);
  io.out(`Framework: ${summary.testFramework}\n`);
  io.out(`Sources:   ${summary.sourceDirs.join(", ") || "(none)"}\n`);
  io.out(`Tests:     ${summary.testDirs.join(", ") || "(none)"}\n`);
  io.out(`Languages: ${summary.languages.join(", ")}\n`);
  io.out(
    `Counts:    discovered=${String(summary.counts.discovered)} denied=${String(summary.counts.denied)} ignored=${String(summary.counts.ignored)}\n`,
  );
  renderContext(summary, io);
}

export async function runContextCli(args: readonly string[], io: CliIo): Promise<number> {
  // Issue #640: handle --help / -h before workflow-arg validation so help discovery exits 0
  // with usage on stdout, not 2 with a validation error on stderr.
  if (args[0] === "--help" || args[0] === "-h") {
    io.out(USAGE);
    return 0;
  }
  const parsed = parseArgs(args);
  if (parsed === null) {
    io.err(USAGE);
    return 2;
  }
  const ws = await loadWorkspaceModule();
  try {
    const summary = buildSummary(parsed, ws);
    if (parsed.json) {
      io.out(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      renderText(summary, io);
    }
    return 0;
  } catch (error) {
    if (error instanceof ws.WorkspaceError) {
      io.err(`Error [${error.code}]: ${error.message}\n`);
      return 1;
    }
    throw error;
  }
}

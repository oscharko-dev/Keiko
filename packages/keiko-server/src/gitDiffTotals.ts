import type { GitDiffLineTotals } from "@oscharko-dev/keiko-contracts";
import type {
  GitProcessOptions,
  GitProcessResult,
  GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import {
  parseUnifiedDiffFileHeader,
  splitUnifiedDiffSections,
  completeSectionTotals,
} from "./gitDiffParser.js";

import { parseNumstat, snapshotFileKey } from "./gitChangeSnapshotMetadata.js";
import { GitSnapshotReadError } from "./gitChangeSnapshotReader.js";

export interface DiffRun extends GitProcessResult {
  readonly lineTotals?: GitDiffLineTotals;
}

function readTotals(output: string, key: string): GitDiffLineTotals | undefined {
  try {
    const entry = parseNumstat(output).get(key);
    if (!entry || entry.binary) return undefined;
    return { addedLines: entry.additions, removedLines: entry.deletions };
  } catch (error) {
    // An unplaceable statistic must never turn a readable prefix into a failed diff.
    if (error instanceof GitSnapshotReadError) return undefined;
    throw error;
  }
}

function clippedHeader(patch: string): ReturnType<typeof parseUnifiedDiffFileHeader> {
  const end = patch.lastIndexOf("\n") + 1;
  if (patch.startsWith("diff --git ", end)) return undefined;
  const section = splitUnifiedDiffSections(patch.slice(0, end)).at(-1);
  const header = section && parseUnifiedDiffFileHeader(section);
  if (!header || header.binary || header.path.includes("\uFFFD")) return undefined;
  return header;
}

// Only the tail section of a bounded Git read can lose hunks. Reuse its scope, pathspec,
// process observer, cancellation and remaining read budget. Never return the metadata paths.
export async function withDiffTotals(
  result: GitProcessResult,
  args: readonly string[],
  runner: GitProcessRunner,
  options: GitProcessOptions,
): Promise<DiffRun> {
  if (!result.truncated || result.exitCode !== 0 || !result.stdout.startsWith("diff --git "))
    return result;
  const header = clippedHeader(result.stdout);
  if (!header) return result;
  const stats = await diffStatistics(args, runner, options);
  if (stats === undefined) return result;
  // --no-index encodes a new file as an explicit NUL-separated /dev/null pair.
  // Normalize only this exact pair from our private snapshot, before the relative-path guard.
  const source = args.includes("--no-index")
    ? stats.stdout.replace(/^(\d+\t\d+\t)\0\/dev\/null\0/u, "$1")
    : stats.stdout;
  const lineTotals = readTotals(source, snapshotFileKey(header.path, header.oldPath));
  return lineTotals === undefined ? result : { ...result, lineTotals };
}

// Each layer can fit on its own and still overflow when joined. The entire affected section
// is already in the bounded read. Parse that section alone, without another repository read.
export function mergedTailTotals(
  runs: readonly DiffRun[],
  prefix: string,
): GitDiffLineTotals | undefined {
  const first = runs[0];
  const last = runs.at(-1);
  if (!first || !last) return undefined;
  if (prefix.length <= first.stdout.length) return first.lineTotals;
  const offset = first.stdout.length === 0 ? 0 : first.stdout.length + 1;
  const shown = prefix.slice(offset);
  if (shown === last.stdout) return last.lineTotals;
  return countsAtJoin(last, shown);
}

function countsAtJoin(last: DiffRun, shown: string): GitDiffLineTotals | undefined {
  const index = shown.lastIndexOf("\ndiff --git ") + 1;
  if (!shown.startsWith("diff --git ", index)) return undefined;
  const section = last.stdout.slice(index).split("\ndiff --git ", 1)[0];
  if (!section || !shown.slice(index).includes("\n")) return undefined;
  if (last.truncated && !last.stdout.includes("\ndiff --git ", index)) return last.lineTotals;
  return completeSectionTotals(section.split("\n"));
}

async function diffStatistics(
  args: readonly string[],
  runner: GitProcessRunner,
  options: GitProcessOptions,
): Promise<GitProcessResult | undefined> {
  const separator = args.indexOf("--");
  const at = separator < 0 ? args.length : separator;
  const stats = await runner([...args.slice(0, at), "--numstat", "-z", ...args.slice(at)], options);
  const success = args.slice(0, at).includes("--no-index") ? 1 : 0;
  if (
    stats.exitCode !== success ||
    stats.truncated ||
    stats.aborted === true ||
    stats.timedOut === true ||
    stats.refusal !== undefined
  )
    return undefined;
  return stats;
}

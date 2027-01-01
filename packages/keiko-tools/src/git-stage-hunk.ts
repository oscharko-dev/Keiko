import { createHash } from "node:crypto";
import {
  GIT_STAGE_INLINE_MAX_BYTES,
  type GitStageFile,
} from "@oscharko-dev/keiko-workspace/internal/git-index";
import {
  readGitIndexEntries,
  readGitBlobBytesWithin,
  readGitWorktreePatch,
  type NodeGitWorktreeReaderDeps,
} from "./git-worktree-snapshot-node.js";

const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
const NO_NEWLINE = String.raw`\ No newline at end of file`;
const encode = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function linesOf(bytes: Uint8Array): string[] {
  return decoder.decode(bytes).split(/(?<=\n)/u);
}

function selectedBody(patch: string, start: string): readonly string[] | undefined {
  const lines = patch.split("\n");
  const at = lines.findIndex((line) => header.exec(line)?.[1] === start);
  if (at < 0) return undefined;
  const next = lines.findIndex((line, i) => i > at && line.startsWith("@@ "));
  return lines.slice(at, next < 0 ? undefined : next);
}

function sideMatches(lines: readonly string[], expected: readonly string[]): boolean {
  return lines.length === expected.length && lines.every((line, i) => line === expected[i]);
}

function matchesBody(
  body: readonly string[],
  before: readonly string[],
  after: readonly string[],
): boolean {
  const prior: string[] = [];
  const next: string[] = [];
  for (const [index, line] of body.entries()) {
    if (line === "" && index === body.length - 1) continue;
    if (line === NO_NEWLINE) continue;
    if (![" ", "-", "+"].includes(line.charAt(0))) return false;
    const separator = body[index + 1] === NO_NEWLINE ? "" : "\n";
    const content = line.slice(1) + separator;
    if (!line.startsWith("+")) prior.push(content);
    if (!line.startsWith("-")) next.push(content);
  }
  return sideMatches(prior, before) && sideMatches(next, after);
}

function startAt(line: string, count: number): number {
  return Number(line) - (count === 0 ? 0 : 1);
}

function reviewedSection(patch: string, selector: string): readonly string[] | undefined {
  if (!/^[a-f0-9]{64}:\d{1,10}$/u.test(selector) || patch.includes("\ndiff --git "))
    return undefined;
  const [digest, start] = selector.split(":");
  if (start === undefined || createHash("sha256").update(patch).digest("hex") !== digest)
    return undefined;
  return selectedBody(patch, start);
}

function coordinates(match: RegExpExecArray): {
  from: number;
  to: number;
  oldCount: number;
  newCount: number;
} {
  const oldCount = Number(match[2] ?? 1);
  const newCount = Number(match[4] ?? 1);
  return {
    oldCount,
    newCount,
    from: startAt(match[1] ?? "", oldCount),
    to: startAt(match[3] ?? "", newCount),
  };
}

// Only Git supplies the patch. Match both sides byte for byte before replacing
// one slice of the existing index. In particular, never stage redacted output.
export function selectHunkBytes(
  patch: string,
  selector: string,
  index: Uint8Array,
  disk: Uint8Array,
): Uint8Array | undefined {
  if (index.includes(0) || disk.includes(0)) return undefined;
  const section = reviewedSection(patch, selector);
  if (!section) return undefined;
  return replaceSection(section, index, disk);
}

function replaceSection(
  section: readonly string[],
  index: Uint8Array,
  disk: Uint8Array,
): Uint8Array | undefined {
  const match = header.exec(section[0] ?? "");
  if (!match) return undefined;
  const { from, to, oldCount, newCount } = coordinates(match);
  if (from < 0 || to < 0) return undefined;
  const base = linesOf(index);
  const worktree = linesOf(disk);
  const changed = worktree.slice(to, to + newCount);
  if (from + oldCount > base.length || to + newCount > worktree.length) return undefined;
  if (!matchesBody(section.slice(1), base.slice(from, from + oldCount), changed)) return undefined;
  return encode.encode(
    base
      .slice(0, from)
      .concat(changed, base.slice(from + oldCount))
      .join(""),
  );
}

export async function selectedStageFile(
  deps: NodeGitWorktreeReaderDeps,
  file: GitStageFile,
  selector: string,
): Promise<GitStageFile | undefined> {
  const entry = (await readGitIndexEntries(deps)).find((row) => row.path === file.path);
  if (entry?.mode !== file.mode || !["100644", "100755"].includes(entry.mode)) return undefined;
  const patch = await readGitWorktreePatch(deps, file.path);
  const blobs = await readGitBlobBytesWithin(deps, [entry.objectId], GIT_STAGE_INLINE_MAX_BYTES);
  const blob = blobs.get(entry.objectId);
  if (blob === undefined) return undefined;

  const bytes = selectHunkBytes(patch, selector, blob, file.bytes);
  if (bytes === undefined || bytes.length > GIT_STAGE_INLINE_MAX_BYTES) return undefined;
  return { ...file, bytes };
}

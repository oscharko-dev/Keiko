import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * What OpenCode 2.5.1 and 2.6.7 attach to an edit they ask about, for tests: the unified diff of
 * its `fileDiff` (four lines of context, an `Index:` head, names without `a/` and `b/`), computed
 * from the file on the disk as the producer computes it, and the digests the policy plugin adds.
 */
export interface ProducedEdit {
  readonly file: string;
  /** The whole new content; `undefined` deletes the file. */
  readonly after: string | undefined;
  /** The file the old side is read from, when the edit also moves it. */
  readonly from?: string;
}

export interface ProducedEditAsk {
  readonly resources: readonly string[];
  readonly changes: readonly {
    readonly file: string;
    readonly status: "added" | "deleted" | "modified";
    readonly patch: string;
  }[];
  readonly patchBytes: number;
  readonly base: readonly { readonly file: string; readonly digest: string }[];
}

const CONTEXT = 4;

export function producedEditAsk(root: string, edits: readonly ProducedEdit[]): ProducedEditAsk {
  const changes = edits.map(({ file, after, from }) => {
    const before = content(root, from ?? file);
    return {
      file,
      status: status(before, after),
      patch: producedPatch(from ?? file, (before ?? "").replace(/^\uFEFF/u, ""), after ?? ""),
    };
  });
  const resources = [
    ...new Set(edits.flatMap(({ file, from }) => (from === undefined ? [file] : [from, file]))),
  ];
  return {
    resources,
    changes,
    patchBytes: changes.reduce((total, { patch }) => total + Buffer.byteLength(patch, "utf8"), 0),
    base: resources.map((file) => ({ file, digest: digest(root, file) })),
  };
}

function status(
  before: string | undefined,
  after: string | undefined,
): "added" | "deleted" | "modified" {
  if (before === undefined) return "added";
  return after === undefined ? "deleted" : "modified";
}

function content(root: string, file: string): string | undefined {
  const path = resolve(root, file);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

function digest(root: string, file: string): string {
  const path = resolve(root, file);
  return existsSync(path)
    ? createHash("sha256").update(readFileSync(path)).digest("hex")
    : "absent";
}

export function producedPatch(name: string, before: string, after: string): string {
  const head = `Index: ${name}\n${"=".repeat(67)}\n--- ${name}\n+++ ${name}\n`;
  return before === after ? head : head + hunk(lines(before), lines(after));
}

interface Side {
  readonly rows: readonly string[];
  readonly open: boolean;
}

function lines(text: string): Side {
  if (text === "") return { rows: [], open: false };
  const open = !text.endsWith("\n");
  return { rows: (open ? text : text.slice(0, -1)).split("\n"), open };
}

/** One hunk around everything between the first and the last changed line. */
function hunk(before: Side, after: Side): string {
  const same = (at: number, from: number): boolean =>
    before.rows[from + at] ===
      after.rows[(from === 0 ? 0 : after.rows.length - before.rows.length) + from + at] &&
    lastOf(before, from + at) ===
      lastOf(after, (from === 0 ? 0 : after.rows.length - before.rows.length) + from + at);
  const shortest = Math.min(before.rows.length, after.rows.length);
  let head = 0;
  while (head < shortest && same(head, 0)) head += 1;
  let tail = 0;
  while (tail < shortest - head && same(-tail - 1, before.rows.length)) tail += 1;
  const start = Math.max(0, head - CONTEXT);
  const rest = Math.min(tail, CONTEXT);
  const row = (side: Side, sign: string, at: number): string =>
    `${sign}${side.rows[at] ?? ""}\n${lastOf(side, at) ? "\\ No newline at end of file\n" : ""}`;
  const range = (side: Side, sign: string, from: number, to: number): string =>
    Array.from({ length: Math.max(0, to - from) }, (_, index) =>
      row(side, sign, from + index),
    ).join("");
  const oldEnd = before.rows.length - tail;
  const newEnd = after.rows.length - tail;
  const oldCount = oldEnd + rest - start;
  const newCount = newEnd + rest - start;
  const at = (count: number): number => (count === 0 ? start : start + 1);
  return (
    `@@ -${String(at(oldCount))},${String(oldCount)} +${String(at(newCount))},${String(newCount)} @@\n` +
    range(before, " ", start, head) +
    range(before, "-", head, oldEnd) +
    range(after, "+", head, newEnd) +
    range(after, " ", newEnd, newEnd + rest)
  );
}

/** True for a last line without a line break: the producer notes that right behind it. */
function lastOf(side: Side, at: number): boolean {
  return side.open && at === side.rows.length - 1;
}

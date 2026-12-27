// The one copy of a workspace into a disposable root that every sandboxed copy uses: the assured
// pre-filter's mutation-testing root (#4429) and the private execution root of a Windows step
// (#4496). It skips every link (a symbolic link or, on Windows, a directory junction) instead of
// copying it: Node's own recursive copy turns a junction into a real directory holding the target's
// files, or re-creates it as a link out of the root. `lstat` classifies a junction like a symbolic
// link, and no entry is opened before `lstat` named it an ordinary file or folder.
//
// The copy runs on Node's thread pool, a bounded number of entries at a time, so a workspace with a
// large `node_modules` never blocks the server while it is copied, and a cancelled run ends it
// (#4842). Keiko may write a file meanwhile (an atomic save renames a temporary one), so an entry
// that vanished between the listing and its copy is left out and counted, never an error.

import type { Stats } from "node:fs";
import { copyFile, lstat, mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import { CommandCancelledError } from "@oscharko-dev/keiko-security";

export interface LinkFreeCopyCounts {
  readonly copiedEntryCount: number;
  readonly skippedLinkCount: number;
  /** Entries the caller's exclusion left out, a directory counted once for all it holds. */
  readonly excludedEntryCount: number;
  /** Entries that were gone when their turn came. */
  readonly vanishedEntryCount: number;
}

interface CopyEntry {
  readonly source: string;
  readonly target: string;
}

type EntryOutcome =
  | { readonly kind: "copied"; readonly children: readonly CopyEntry[] }
  | { readonly kind: "link" | "excluded" | "vanished" };

/** How many entries are copied at a time; the thread pool runs fewer, the rest wait there. */
const CONCURRENT_ENTRIES = 32;

// Gone, or below a folder that a file took the place of meanwhile.
function isMissing(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ENOTDIR";
}

async function copyFolder({ source, target }: CopyEntry, stats: Stats): Promise<EntryOutcome> {
  const names = await readdir(source);
  // The owner keeps access to a copied folder, or a read-only one could be neither filled nor removed.
  await mkdir(target, { recursive: true, mode: stats.mode | 0o700 });
  return {
    kind: "copied",
    children: names.map((name) => ({ source: join(source, name), target: join(target, name) })),
  };
}

async function copyOrdinaryFile({ source, target }: CopyEntry): Promise<EntryOutcome> {
  await copyFile(source, target);
  return { kind: "copied", children: [] };
}

async function copyEntry(entry: CopyEntry): Promise<EntryOutcome> {
  try {
    const stats = await lstat(entry.source);
    if (stats.isSymbolicLink()) return { kind: "link" };
    if (stats.isDirectory()) return await copyFolder(entry, stats);
    if (stats.isFile()) return await copyOrdinaryFile(entry);
  } catch (error) {
    if (isMissing(error)) return { kind: "vanished" };
    throw error;
  }
  // A pipe, a socket or a device: opening one could block for ever.
  throw new Error("A workspace entry is neither a file, a folder nor a link.");
}

// Waits for the whole batch before it fails: an entry still under way would otherwise make its folder
// again after the caller removed the root.
async function copyBatch(
  batch: readonly CopyEntry[],
  copy: (entry: CopyEntry) => Promise<EntryOutcome>,
): Promise<readonly EntryOutcome[]> {
  const settled = await Promise.allSettled(batch.map(copy));
  return settled.map((entry) => {
    if (entry.status === "rejected") throw entry.reason;
    return entry.value;
  });
}

/**
 * Copies `realRoot` into the existing folder `root` without links and without what `excluded`
 * names. An aborted `signal` rejects with a `CommandCancelledError`; the caller removes `root`.
 */
export async function copyWithoutLinks(
  realRoot: string,
  root: string,
  excluded: (source: string) => boolean,
  signal?: AbortSignal,
): Promise<LinkFreeCopyCounts> {
  const counts = { copied: 0, link: 0, excluded: 0, vanished: 0 };
  // The workspace itself is never excluded, whatever its folder is called; if it is gone, the copy
  // has nothing to stand for.
  await lstat(realRoot);
  const copyOne = async (entry: CopyEntry): Promise<EntryOutcome> =>
    entry.source !== realRoot && excluded(entry.source) ? { kind: "excluded" } : copyEntry(entry);
  const pending: CopyEntry[] = [{ source: realRoot, target: root }];
  while (pending.length > 0) {
    if (signal?.aborted === true) throw new CommandCancelledError("Workspace copy cancelled.");
    const batch = pending.splice(-CONCURRENT_ENTRIES);
    const outcomes = await copyBatch(batch, copyOne); // NOSONAR typescript:S9382 -- bounded batches by design: the next one starts when this one ended.
    for (const outcome of outcomes) {
      counts[outcome.kind] += 1;
      if (outcome.kind === "copied") for (const child of outcome.children) pending.push(child);
    }
  }
  return {
    copiedEntryCount: counts.copied,
    skippedLinkCount: counts.link,
    excludedEntryCount: counts.excluded,
    vanishedEntryCount: counts.vanished,
  };
}

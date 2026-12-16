// The directory listings one request already read (#4757). Looking for connected documents walks the
// folder after the text search walked it; replaying the listings costs no second directory read and
// shows both walks the same folder. Request-local and bounded; nothing here outlives the request.

import type { WorkspaceDirEntry, WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { preserveOwnedRootAuthority } from "@oscharko-dev/keiko-workspace/internal/owned-root-preserve";

const REMEMBERED_ENTRIES_MAX = 50_000;

async function* replayedEntries(
  entries: readonly WorkspaceDirEntry[],
): AsyncGenerator<WorkspaceDirEntry> {
  yield* await Promise.resolve(entries);
}

export interface DirectoryListingRecorder {
  readonly entry: (entry: WorkspaceDirEntry) => void;
  readonly complete: () => void;
}

export class RequestDirectoryListings {
  private readonly listings = new Map<string, readonly WorkspaceDirEntry[]>();
  private remaining: number;

  constructor(entriesMax = REMEMBERED_ENTRIES_MAX) {
    this.remaining = entriesMax;
  }

  /** Records one physical listing. Only a listing read to its end is ever replayed. */
  recorder(path: string): DirectoryListingRecorder {
    const entries: WorkspaceDirEntry[] = [];
    let fits = !this.listings.has(path);
    return {
      entry: (entry): void => {
        fits = fits && entries.length < this.remaining;
        if (fits) entries.push(entry);
        else entries.length = 0;
      },
      complete: (): void => {
        if (!fits || this.listings.has(path) || entries.length > this.remaining) return;
        this.listings.set(path, entries);
        this.remaining -= entries.length;
      },
    };
  }

  /** `fs` with the recorded listings; a directory without one is read physically. */
  replaying(fs: WorkspaceFs): WorkspaceFs {
    const iterate = fs.iterateDirectory;
    if (iterate === undefined) return fs;
    return preserveOwnedRootAuthority(fs, {
      ...fs,
      iterateDirectory: (path): AsyncIterable<WorkspaceDirEntry> => {
        const known = this.listings.get(path);
        return known === undefined ? iterate.call(fs, path) : replayedEntries(known);
      },
    });
  }
}

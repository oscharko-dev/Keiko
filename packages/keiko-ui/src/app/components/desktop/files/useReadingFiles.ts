import { useCallback, useMemo, useRef, useState } from "react";
import type { ShownFile } from "./file-model";

/** The cards of files that are still being read or uploaded. */
export interface ReadingCards {
  /** Shows the files as being read, in order, and answers with their ids. */
  readonly begin: (files: readonly File[]) => readonly string[];
  /** Whether any file is still being read. */
  readonly busy: () => boolean;
  /** How many files are still being read. */
  readonly count: () => number;
  /** Whether the person still wants the file: they did not take its card away. */
  readonly wanted: (id: string) => boolean;
  /** Aborted when the file is given up before it is ready, or at once for a card that is gone. */
  readonly signal: (id: string) => AbortSignal;
  /** Ends a card: its file is ready or refused. */
  readonly end: (id: string) => void;
  /** Takes a card away for the person: its file is wanted no longer. */
  readonly takeAway: (id: string) => void;
  /** Ends every card: the draft the files were added to is gone. */
  readonly clear: () => void;
}

export interface ReadingFiles {
  readonly files: readonly ShownFile[];
  readonly cards: ReadingCards;
}

function cardOf(file: File): ShownFile {
  return {
    id: crypto.randomUUID(),
    name: file.name,
    kind: file.type.startsWith("image/") ? "image" : "document",
    reading: true,
  };
}

/** The files a composer is still reading, each shown as a card until it is ready or refused. */
export function useReadingFiles(): ReadingFiles {
  const [files, setFiles] = useState<readonly ShownFile[]>([]);
  // Asked between two reads, before the next render: which cards still stand.
  const live = useRef(new Map<string, AbortController>());
  const end = useCallback((ended: string): void => {
    live.current.delete(ended);
    setFiles((before) => before.filter(({ id }) => id !== ended));
  }, []);
  const cards = useMemo<ReadingCards>(
    () => ({
      begin: (added): readonly string[] => {
        const shown = added.map(cardOf);
        const ids = shown.map(({ id }) => id);
        for (const id of ids) live.current.set(id, new AbortController());
        setFiles((before) => [...before, ...shown]);
        return ids;
      },
      busy: (): boolean => live.current.size > 0,
      count: (): number => live.current.size,
      wanted: (id): boolean => live.current.has(id),
      signal: (id): AbortSignal => live.current.get(id)?.signal ?? AbortSignal.abort(),
      end,
      takeAway: (id): void => {
        live.current.get(id)?.abort();
        end(id);
      },
      clear: (): void => {
        for (const reading of live.current.values()) reading.abort();
        live.current.clear();
        setFiles([]);
      },
    }),
    [end],
  );
  return { files, cards };
}

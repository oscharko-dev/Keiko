import { useCallback, useEffect, useRef, useState } from "react";
import type { PictureSource, ShownFile } from "./file-model";

export interface Picture {
  /** The address to show now; absent while it is being found and when there is none to show. */
  readonly url: string | undefined;
  /** No place holds the picture any more. */
  readonly gone: boolean;
  /** The picture may still be there, but reading it failed. */
  readonly unread: boolean;
  /** The address did not show: the next place is tried. */
  readonly failed: () => void;
  /** Reads a picture again that could not be read. */
  readonly retry: () => void;
}

interface Search {
  readonly id: string;
  /** The places that hold the picture no longer, by their key. */
  readonly without: ReadonlySet<string>;
  readonly url?: string | undefined;
  readonly unread?: boolean | undefined;
  readonly attempt: number;
}

type Place = PictureSource[number];

// An address is known by itself, so a list that loses its first place does not lose the second.
function placeKey(place: Place): string {
  if (typeof place === "string") return place;
  return "read" in place ? "read" : place.address;
}

function addressOf(place: Place | undefined, found: string | undefined): string | undefined {
  if (place === undefined) return found;
  return typeof place === "object" && "read" in place ? found : placeKey(place);
}

function fresh(id: string): Search {
  return { id, without: new Set(), attempt: 0 };
}

interface PictureSearch {
  readonly search: Search;
  readonly change: (next: (now: Search) => Search) => void;
  /** This place holds the picture no longer. */
  readonly passOver: (missing: string) => void;
}

function useSearch(id: string): PictureSearch {
  const [state, setState] = useState<Search>(() => fresh(id));
  const shown = useRef(id);
  shown.current = id;
  const change = useCallback(
    (next: (now: Search) => Search) => {
      // The large view goes from picture to picture: a late answer about the last one is old.
      if (shown.current !== id) return;
      setState((now) => next(now.id === id ? now : fresh(id)));
    },
    [id],
  );
  const passOver = useCallback(
    (missing: string) => {
      change((now) => ({ ...now, url: undefined, without: new Set(now.without).add(missing) }));
    },
    [change],
  );
  return { search: state.id === id ? state : fresh(id), change, passOver };
}

// The picture may still be there, but it could not be read.
function unread(now: Search): Search {
  return { ...now, unread: true };
}

/** An address that did not show: its place holds the picture no longer, or it was not drawn. */
function didNotShow(place: Place, gone: () => void, notRead: () => void): void {
  if (typeof place === "string") gone();
  else if ("read" in place) {
    place.notDrawn();
    notRead();
  } else
    place.held(place.address).then((held) => {
      if (held) notRead();
      else gone();
    }, notRead);
}

/**
 * Finds a picture's address, one place after the other. A place that holds it no longer is passed
 * over; a read that fails says so and can be tried again, because the picture may still be there.
 */
export function usePicture(file: ShownFile): Picture {
  const { search, change, passOver } = useSearch(file.id);
  const place = file.picture?.find((each) => !search.without.has(placeKey(each)));
  const latest = useRef(place);
  latest.current = place;
  const key = place === undefined ? undefined : placeKey(place);
  const { attempt } = search;
  useEffect(() => {
    const from = latest.current;
    if (key === undefined || typeof from !== "object" || !("read" in from)) return undefined;
    let current = true;
    from.read().then(
      (url) => {
        if (!current) return;
        if (url === undefined) passOver(key);
        else change((now) => ({ ...now, url }));
      },
      // The read reports its own failure; here it only becomes something to try again.
      () => {
        if (current) change(unread);
      },
    );
    return (): void => {
      current = false;
    };
  }, [attempt, change, key, passOver]);
  const failed = useCallback(() => {
    const missing = latest.current;
    if (key === undefined || missing === undefined) return;
    didNotShow(
      missing,
      () => {
        passOver(key);
      },
      () => {
        change(unread);
      },
    );
  }, [change, key, passOver]);
  return {
    url: search.unread === true ? undefined : addressOf(place, search.url),
    gone: place === undefined,
    unread: search.unread === true,
    failed,
    retry: useCallback(() => {
      change((now) => ({ ...now, unread: false, url: undefined, attempt: now.attempt + 1 }));
    }, [change]),
  };
}

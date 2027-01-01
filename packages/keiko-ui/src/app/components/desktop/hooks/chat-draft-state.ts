import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  type ChatDraft,
} from "@oscharko-dev/keiko-contracts/bff-wire";

export type DraftPhase =
  | "loading"
  | "saved"
  | "unsaved"
  | "saving"
  | "unavailable"
  | "load-failed"
  | "failed"
  | "too-large"
  | "conflict";
export interface DraftEntry {
  text: string;
  disposed: boolean;
  conflict: boolean;
  base: ChatDraft | undefined;
  /**
   * The saved draft that was read after typing had begun and is not shown yet. Every save already
   * writes it before `text`; it joins `text` itself at the next save without a hold.
   */
  behind: string | undefined;
  /** Who may still take back exactly `text` (a send under way): `behind` stays apart meanwhile. */
  readonly holds: Set<string | number>;
  /** Whether a saved draft's arrival, not the person here, last changed `text`. */
  arrived: boolean;
  edited: boolean;
  editVersion: number;
  /** Typing already counts here, but the window has not been told to draw it yet. */
  unannounced: boolean;
  composerWriteId?: string | undefined;
  composerWritePending?: boolean | undefined;
  phase: DraftPhase;
  /** When (`performance.now()`) the last read or save met a browser that is no longer connected. */
  refusedAt?: number | undefined;
  /** The last read or save failed because this computer's disk is full. */
  diskFull?: boolean | undefined;
  readOnly?: boolean | undefined;
  pending: boolean;
  refreshQueued: boolean;
  readonly idleWaiters: Array<() => void>;
  timer: ReturnType<typeof setTimeout> | undefined;
}

export function newEntry(): DraftEntry {
  return {
    text: "",
    disposed: false,
    conflict: false,
    base: undefined,
    behind: undefined,
    holds: new Set(),
    arrived: false,
    edited: false,
    editVersion: 0,
    unannounced: false,
    phase: "loading",
    pending: false,
    refreshQueued: false,
    idleWaiters: [],
    timer: undefined,
  };
}
/** Format a line reference after the current instruction when the person chooses Add to task. */
export function seededDraft(current: string, seed: string): string {
  return current.trim().length === 0 ? seed : current.trimEnd() + "\n\n" + seed;
}
/** What a save writes: the shown text with the saved draft that still stands behind it. */
export function durableText({ behind, text }: DraftEntry): string {
  if (behind === undefined || text === behind) return text;
  if (text === "") return behind;
  return behind === "" ? text : `${behind}\n\n${text}`;
}
export function dirty(entry: DraftEntry): boolean {
  return (
    !entry.disposed &&
    entry.edited &&
    (entry.composerWritePending === true || durableText(entry) !== entry.base?.text)
  );
}

/** Validate composer text or a spoken turn and return its UTF-8 size for queue accounting. */
export function desktopChatInputSizeCheck(content: string): {
  readonly withinLimits: boolean;
  readonly byteLength: number;
} {
  const byteLength = new TextEncoder().encode(content).byteLength;
  const withinLimits =
    content.length <= MAX_DESKTOP_CHAT_INPUT_CHARS && byteLength <= MAX_DESKTOP_CHAT_INPUT_BYTES;
  return { withinLimits, byteLength };
}

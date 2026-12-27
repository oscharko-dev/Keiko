"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES,
  CODING_WORKBENCH_PROMPT_ATTACHMENT_NAME_MAX_CHARS,
  CODING_WORKBENCH_PROMPT_REFERENCES_MAX,
  CODING_WORKBENCH_PROMPT_RUN_FILES_MAX_BYTES,
  CODING_WORKBENCH_PROMPT_TEXT_MAX_BYTES,
  isCodingWorkbenchPromptAttachmentName,
  type CodingWorkbenchPromptAttachedFile,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { boundedFileName } from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import type { ModelCapability } from "@/lib/types";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorSummary } from "@/lib/client-error-summary";
import {
  blobBase64,
  fitImageWithin,
  imagePixelVerdict,
  type ImageReencoder,
} from "../../composer/composerFiles";
import type { PendingAttachment } from "../../hooks/useChatSession";
import type { ShownFile } from "../../files/file-model";
import { useReadingFiles, type ReadingCards, type ReadingFiles } from "../../files/useReadingFiles";
import { workbenchTextOf } from "./workbenchAttachmentText";
import { textNameOf } from "./workbenchTextName";

/**
 * The files a person adds to a Workbench prompt from outside the workspace: by the attach button, a
 * drop or a paste. Every format is accepted (owner decision 2026-11-29): an image goes as itself
 * when the selected model takes images, and is drawn smaller when it is too large for one
 * attachment; a PDF goes as itself when the model reads PDFs; every other file, and a PDF the model
 * does not read, goes as its text (`workbenchAttachmentText.ts`). The prompt sends each one's bytes
 * inline; the server still decides from the bytes themselves (`opencodePromptInputs.ts`).
 */

/**
 * Why a file was not added, or why the added files cannot go with the prompt (`model-changed`: the
 * model chosen since takes one of them no longer); closed, so the notice names it without the file.
 */
type WorkbenchAttachmentRejection =
  | "empty"
  | "unsupported"
  | "model"
  | "model-changed"
  | "too-large"
  | "dimensions"
  | "run-budget"
  | "too-many"
  | "text-budget"
  | "no-text"
  | "protected"
  | "damaged"
  | "unreadable"
  | "off";

interface WorkbenchAttachment extends PendingAttachment {
  readonly medium: Medium;
  readonly reference: CodingWorkbenchPromptAttachedFile;
  /** The PDF a model reads itself, kept so it goes as its text once the chosen model does not. */
  readonly source?: File;
}

export interface WorkbenchAttachments {
  /** Whether the composer takes files now: the run's runtime takes files. */
  readonly enabled: boolean;
  readonly attachments: readonly WorkbenchAttachment[];
  readonly rejection: WorkbenchAttachmentRejection | undefined;
  /** The files the last intake did not add, by name; the first is the one `rejection` speaks of. */
  readonly refused: readonly string[];
  /** The added files still being read or drawn smaller. */
  readonly reading: readonly ShownFile[];
  /** Whether added files are still being read or drawn smaller; a prompt waits for them. */
  readonly preparing: boolean;
  readonly add: (files: readonly File[]) => void;
  readonly remove: (id: string) => void;
  /** What the next prompt sends; the list stays until the prompt is accepted. */
  readonly sendable: () => SendableFiles;
  /** Records the files a sent prompt carried; they leave when that prompt is accepted. */
  readonly sent: (ids: readonly string[]) => void;
  /**
   * The answer to the last sent prompt: accepted removes the files it carried (files added since
   * then stay), refused or failed keeps them for another try. The text of the draft plays no part.
   */
  readonly settled: (accepted: boolean) => void;
  /** Names why the files cannot go with the prompt as it stands, keeping them. */
  readonly refuse: (rejection: WorkbenchAttachmentRejection) => void;
}

interface SendableFiles {
  readonly ids: readonly string[];
  readonly references: readonly CodingWorkbenchPromptAttachedFile[];
  /** Whether the selected model takes every added file; one it does not take holds the prompt. */
  readonly acceptedByModel: boolean;
}

const IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

/** How a file goes: as an image or PDF the model reads itself, or as its text. */
type Medium = "image" | "pdf" | "text";

function mediumOf(file: File, model: ModelCapability | undefined): Medium {
  if (IMAGE_TYPES.has(file.type)) return "image";
  return file.type === "application/pdf" && modelTakes(model, "pdf") ? "pdf" : "text";
}

function modelTakes(model: ModelCapability | undefined, medium: Medium): boolean {
  if (medium === "text") return true;
  return medium === "image"
    ? model?.supportsImageInput === true
    : model?.supportsDocumentInput === true;
}

// A pasted screenshot arrives as `image.png`; a JPEG drawn from it is named for what it now is, and
// the text of a PDF or a Word file is named for what it now is too (`report.pdf.txt`). The name is
// sent as one file name the contract admits: no separator, no control character, bounded before its
// ending.
function sentName(file: File, sent: Blob, medium: Medium): string {
  const fallback = medium === "image" ? "image" : "document";
  const drawn = sent !== file && sent.type === "image/jpeg";
  const base = drawn ? `${file.name.replace(/\.[^.]+$/u, "") || fallback}.jpg` : file.name;
  return safeName(base, fallback);
}

function safeName(base: string, fallback: string): string {
  const line = Array.from(base.replace(/[\\/]/gu, "_"))
    .filter((character) => !controlCharacter(character))
    .join("")
    .trim();
  const name = boundedFileName(line, CODING_WORKBENCH_PROMPT_ATTACHMENT_NAME_MAX_CHARS);
  return isCodingWorkbenchPromptAttachmentName(name) ? name : fallback;
}

function controlCharacter(character: string): boolean {
  const point = character.codePointAt(0) ?? 0;
  return point <= 0x1f || (point >= 0x7f && point <= 0x9f);
}

let sequence = 0;

async function prepared(
  file: File,
  model: ModelCapability | undefined,
  reencode: ImageReencoder | undefined,
  signal: AbortSignal,
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  if (file.size === 0) return "empty";
  const medium = mediumOf(file, model);
  if (medium === "text") return await preparedText(file, signal);
  if (!modelTakes(model, medium)) return "model";
  const sent = await sentBytes(file, medium, reencode);
  if (typeof sent === "string") return sent;
  const name = sentName(file, sent, medium);
  // The bytes are read before a preview exists, so a failed read leaves no object URL behind.
  const data = await blobBase64(sent);
  sequence += 1;
  return {
    id: `workbench-attachment-${String(sequence)}`,
    kind: medium === "image" ? "image" : "document",
    medium,
    name,
    mimeType: sent.type,
    sizeBytes: sent.size,
    ...(medium === "image" ? { previewUrl: URL.createObjectURL(sent) } : { source: file }),
    reference: { attached: { name, data } },
  };
}

/** A file sent as its text; a file that is not plain text itself is named for its text. */
async function preparedText(
  file: File,
  signal: AbortSignal,
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  const read = await workbenchTextOf(file, signal);
  if (typeof read === "string") return read;
  const sent = new Blob([read.text], { type: "text/plain" });
  const name = safeName(textNameOf(file.name, read.plain), "document.txt");
  const data = await blobBase64(sent);
  sequence += 1;
  return {
    id: `workbench-attachment-${String(sequence)}`,
    kind: "document",
    medium: "text",
    name,
    mimeType: "text/plain",
    sizeBytes: sent.size,
    ...(read.truncated ? { shortened: true } : {}),
    ...(name === file.name
      ? {}
      : { original: { name: safeName(file.name, "document"), sizeBytes: file.size } }),
    reference: { attached: { name, data } },
  };
}

/** The bytes sent for the file, or why there are none. */
async function sentBytes(
  file: File,
  medium: Medium,
  reencode: ImageReencoder | undefined,
): Promise<Blob | WorkbenchAttachmentRejection> {
  const max = CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES;
  const sent = medium === "image" ? await fittedImage(file, max, reencode) : withinMax(file, max);
  if (sent === undefined) return "too-large";
  return typeof sent !== "string" && sent.size === 0 ? "unreadable" : sent;
}

// The header's own size is checked before anything decodes the picture, the preview included.
async function fittedImage(
  file: File,
  max: number,
  reencode: ImageReencoder | undefined,
): Promise<Blob | WorkbenchAttachmentRejection | undefined> {
  const pixels = await imagePixelVerdict(file);
  if (pixels !== "within") return pixels === "too-many" ? "dimensions" : "unreadable";
  return fitImageWithin(file, max, reencode);
}

/** A document is sent as it is, or not at all when it exceeds the per-file bound. */
function withinMax(file: File, max: number): Blob | undefined {
  return file.size <= max ? file : undefined;
}

function textBytesOf(attachment: WorkbenchAttachment): number {
  return attachment.medium === "text" ? attachment.sizeBytes : 0;
}

function revoke(attachment: WorkbenchAttachment): void {
  if (attachment.previewUrl !== undefined) URL.revokeObjectURL(attachment.previewUrl);
}

/** The list with one more read file beside the ones there, or why it does not fit. */
function admitted(
  current: readonly WorkbenchAttachment[],
  added: WorkbenchAttachment,
): readonly WorkbenchAttachment[] | WorkbenchAttachmentRejection {
  const next = [...current, added];
  const refusal =
    next.length > CODING_WORKBENCH_PROMPT_REFERENCES_MAX ? "too-many" : budgetRefusal(next);
  return refusal ?? next;
}

function preparedOrUnreadable(
  file: File,
  model: ModelCapability | undefined,
  reencode: ImageReencoder | undefined,
  signal: AbortSignal,
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  return prepared(file, model, reencode, signal).catch((error: unknown) => {
    // Body-free: the summary names the failure class, never the file or its bytes.
    reportClientDiagnostic(
      `[keiko] coding workbench attachment could not be read: ${clientErrorSummary(error)}`,
    );
    return "unreadable" as const;
  });
}

function revokeAll(list: readonly WorkbenchAttachment[]): void {
  for (const one of list) revoke(one);
}

interface AttachmentList {
  readonly attachments: readonly WorkbenchAttachment[];
  readonly rejection: WorkbenchAttachmentRejection | undefined;
  readonly refused: readonly string[];
  readonly latest: RefObject<readonly WorkbenchAttachment[]>;
  readonly mounted: RefObject<boolean>;
  readonly show: (
    next: readonly WorkbenchAttachment[],
    rejection: WorkbenchAttachmentRejection | undefined,
  ) => void;
  /** Shows the files and leaves the last refusal standing. */
  readonly place: (next: readonly WorkbenchAttachment[]) => void;
  /** Shows a changed list: why it could not go is old, the files not added stay named. */
  readonly change: (next: readonly WorkbenchAttachment[]) => void;
  /** Names files that were not added, beside the ones this round of adding already named. */
  readonly refuseFiles: (rejection: WorkbenchAttachmentRejection, names: readonly string[]) => void;
}

interface Refusal {
  readonly rejection: WorkbenchAttachmentRejection;
  readonly refused: readonly string[];
}

// The shown files and the last refusal; their previews end with the composer.
function useAttachmentList(): AttachmentList {
  const [attachments, setAttachments] = useState<readonly WorkbenchAttachment[]>([]);
  const [refusal, setRefusal] = useState<Refusal>();
  const latest = useRef(attachments);
  latest.current = attachments;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
      revokeAll(latest.current);
    };
  }, []);
  const place = useCallback((next: readonly WorkbenchAttachment[]): void => {
    latest.current = next;
    setAttachments(next);
  }, []);
  const show = useCallback(
    (
      next: readonly WorkbenchAttachment[],
      reason: WorkbenchAttachmentRejection | undefined,
    ): void => {
      place(next);
      setRefusal(reason === undefined ? undefined : { rejection: reason, refused: [] });
    },
    [place],
  );
  const change = useCallback(
    (next: readonly WorkbenchAttachment[]): void => {
      place(next);
      setRefusal((before) =>
        before === undefined || before.refused.length === 0 ? undefined : before,
      );
    },
    [place],
  );
  const refuseFiles = useCallback(
    (reason: WorkbenchAttachmentRejection, names: readonly string[]): void => {
      // The reason shown is the one of the first file named.
      setRefusal((before) =>
        before === undefined || before.refused.length === 0
          ? { rejection: reason, refused: names }
          : { ...before, refused: [...before.refused, ...names] },
      );
    },
    [],
  );
  const { rejection, refused = NO_NAMES } = refusal ?? {};
  return { attachments, rejection, refused, latest, mounted, show, place, change, refuseFiles };
}

const NO_NAMES: readonly string[] = [];

/** The intakes still being prepared, and which draft owner they were started for. */
interface Intake {
  /** Bumped when the draft's owner changes: an intake of an earlier owner is never shown. */
  readonly generation: RefObject<number>;
  /**
   * The one queue every intake of this composer joins: intakes are prepared and admitted in the
   * order they were added, and only one picture is ever decoded at a time.
   */
  readonly queue: RefObject<Promise<void>>;
  /** The added files being read, shown as cards until they join the list or are refused. */
  readonly reading: ReadingFiles;
  /** The PDFs being turned into text because the chosen model stopped reading them. */
  readonly converting: number;
  readonly setConverting: (update: (count: number) => number) => void;
  /** Aborted when the draft's owner changes or the composer closes: uploads and parses stop. */
  readonly abort: RefObject<AbortController>;
}

/** One intake's hold on its draft: whether the draft still owns it, and the draft's signal. */
interface DraftTurn {
  readonly owned: () => boolean;
  readonly signal: AbortSignal;
}

function draftTurn(
  intake: Pick<Intake, "generation" | "abort">,
  mounted: RefObject<boolean>,
): DraftTurn {
  const { generation, abort } = intake;
  const owner = generation.current;
  return {
    owned: (): boolean => mounted.current && owner === generation.current,
    signal: abort.current.signal,
  };
}

function useIntake(): Intake {
  const generation = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const abort = useRef(new AbortController());
  const reading = useReadingFiles();
  const [converting, setConverting] = useState(0);
  useEffect(() => {
    // A remount (React's StrictMode mounts, unmounts and mounts again) starts with a live signal:
    // the unmount aborted the previous controller for good.
    if (abort.current.signal.aborted) abort.current = new AbortController();
    return (): void => {
      abort.current.abort();
    };
  }, []);
  return { generation, queue, reading, converting, setConverting, abort };
}

/** One added file, read and admitted beside the files shown then. */
async function preparedAndShown(added: {
  readonly file: File;
  readonly id: string;
  readonly cards: ReadingCards;
  readonly model: ModelCapability | undefined;
  readonly reencode: ImageReencoder | undefined;
  readonly draft: DraftTurn;
  readonly list: Pick<AttachmentList, "latest" | "place" | "refuseFiles">;
}): Promise<void> {
  const { file, id, cards, model, reencode, draft, list } = added;
  // A file is started only while its draft still owns the intake (New task, another task or a closed
  // composer ends it) and its card still stands.
  if (!draft.owned() || !cards.wanted(id)) return;
  // Taking the card away stops the upload and the reader, so the files behind it wait for nothing.
  const signal = AbortSignal.any([draft.signal, cards.signal(id)]);
  const result = await preparedOrUnreadable(file, model, reencode, signal);
  if (!draft.owned() || !cards.wanted(id)) {
    if (typeof result !== "string") revoke(result);
    return;
  }
  cards.end(id);
  // The ready file keeps the id of its card, so the card stays in place and keeps its focus.
  const next =
    typeof result === "string" ? result : admitted(list.latest.current, { ...result, id });
  if (typeof next !== "string") {
    list.place(next);
    return;
  }
  if (typeof result !== "string") revoke(result);
  list.refuseFiles(next, [file.name]);
}

interface Untaken {
  readonly untaken: readonly string[];
  readonly refuseUntaken: (added: readonly File[]) => void;
  readonly forgetUntaken: () => void;
}

// Where no file is taken, a pasted one is refused by name rather than dropped without a word. It is
// kept apart from the draft's own refusal, which waits for the files to be taken again, and it is
// over once they are or another draft is shown. The names carry the draft they were pasted on, so no
// render of another one shows them before the effect below has cleared them.
function useUntaken(enabled: boolean, owner: unknown, shown: unknown): Untaken {
  const [held, setHeld] = useState<{
    readonly names: readonly string[];
    readonly owner: unknown;
    readonly shown: unknown;
  }>();
  useEffect(() => {
    setHeld(undefined);
  }, [enabled, owner, shown]);
  const refuseUntaken = useCallback(
    (added: readonly File[]): void => {
      if (added.length === 0) return;
      reportClientDiagnostic(
        `[keiko] coding workbench composer takes no files, refused: ${String(added.length)}`,
      );
      setHeld({ names: added.map(({ name }) => name), owner, shown });
    },
    [owner, shown],
  );
  const forgetUntaken = useCallback((): void => setHeld(undefined), []);
  const ofThisDraft = held !== undefined && held.owner === owner && held.shown === shown;
  return { untaken: ofThisDraft ? held.names : NO_NAMES, refuseUntaken, forgetUntaken };
}

// The pasted files that were not taken are named while that holds, the draft's own refusal after it.
function shownRefusal(
  list: AttachmentList,
  enabled: boolean,
  untaken: readonly string[],
): Pick<WorkbenchAttachments, "rejection" | "refused"> {
  return !enabled && untaken.length > 0
    ? { rejection: "off", refused: untaken }
    : { rejection: list.rejection, refused: list.refused };
}

// Files a person adds: only as many as the list still has room for are read at all, one at a time, so
// a large batch never decodes many pictures at once; the rest are refused before any of their bytes
// is decoded. Each file waits for the ones added before it, so a later one never takes their room.
function useAdd(
  model: ModelCapability | undefined,
  reencode: ImageReencoder | undefined,
  list: AttachmentList,
  intake: Intake,
): (files: readonly File[]) => void {
  const { latest, mounted, show, place, refuseFiles } = list;
  const { generation, queue, abort } = intake;
  const { cards } = intake.reading;
  return useCallback(
    (added: readonly File[]): void => {
      if (added.length === 0) return;
      // What one round of adding refused is named together; the next round starts without it.
      if (!cards.busy()) show(latest.current, undefined);
      const room = CODING_WORKBENCH_PROMPT_REFERENCES_MAX - latest.current.length - cards.count();
      const taken = added.slice(0, Math.max(0, room));
      const overflow = added.slice(taken.length).map(({ name }) => name);
      if (overflow.length > 0) refuseFiles("too-many", overflow);
      const draft = draftTurn({ generation, abort }, mounted);
      const ids = cards.begin(taken);
      const shared = { cards, model, reencode, draft, list: { latest, place, refuseFiles } };
      taken.forEach((file, at) => {
        const id = ids[at];
        if (id === undefined) return;
        // It never rejects: every file's failure is its own `unreadable` result.
        const read = (): Promise<void> => preparedAndShown({ file, id, ...shared });
        queue.current = queue.current.then(read, read);
      });
    },
    [model, reencode, latest, mounted, show, place, refuseFiles, generation, queue, cards, abort],
  );
}

// The files belong to the draft they were added to: leaving the task (New task, another task)
// discards them and every intake still on its way, as it discards the draft's text.
function useOwnerReset(
  owner: unknown,
  list: AttachmentList,
  intake: Intake,
  armed: RefObject<readonly string[] | null>,
): void {
  const { latest, show } = list;
  const { generation, setConverting, abort } = intake;
  const { cards } = intake.reading;
  const shownOwner = useRef(owner);
  useEffect(() => {
    if (Object.is(shownOwner.current, owner)) return;
    shownOwner.current = owner;
    generation.current += 1;
    // The left draft's uploads and parses stop, so the new draft's files wait behind nothing.
    abort.current.abort();
    abort.current = new AbortController();
    armed.current = null;
    setConverting(() => 0);
    cards.clear();
    revokeAll(latest.current);
    show([], undefined);
  }, [owner, latest, show, generation, setConverting, cards, abort, armed]);
}

// What a prompt takes along, and the list's answer once that prompt is accepted or refused.
function useSentFiles(
  list: AttachmentList,
  armed: RefObject<readonly string[] | null>,
  model: ModelCapability | undefined,
): Pick<WorkbenchAttachments, "sendable" | "sent" | "settled" | "refuse"> {
  const { latest, show } = list;
  // The model may have changed since a file was added: what it takes is read again at the send.
  const sendable = useCallback(
    (): SendableFiles => ({
      ids: latest.current.map((one) => one.id),
      references: latest.current.map((one) => one.reference),
      acceptedByModel: latest.current.every((one) => modelTakes(model, one.medium)),
    }),
    [latest, model],
  );
  const sent = useCallback(
    (ids: readonly string[]): void => {
      armed.current = ids;
    },
    [armed],
  );
  const settled = useCallback(
    (accepted: boolean): void => {
      const ids = armed.current;
      armed.current = null;
      if (!accepted || ids === null) return;
      const taken = new Set(ids);
      if (!latest.current.some((one) => taken.has(one.id))) return;
      revokeAll(latest.current.filter((one) => taken.has(one.id)));
      show(
        latest.current.filter((one) => !taken.has(one.id)),
        undefined,
      );
    },
    [armed, latest, show],
  );
  const refuse = useCallback(
    (refused: WorkbenchAttachmentRejection): void => {
      show(latest.current, refused);
    },
    [latest, show],
  );
  return { sendable, sent, settled, refuse };
}

/** A PDF the chosen model no longer reads itself, which can still go as its text. */
function needsText(attachment: WorkbenchAttachment, model: ModelCapability | undefined): boolean {
  return (
    attachment.medium === "pdf" && attachment.source !== undefined && !modelTakes(model, "pdf")
  );
}

interface Conversion {
  readonly list: Pick<AttachmentList, "latest" | "show" | "change">;
  readonly draft: DraftTurn;
  /** The model the prompt goes to now, which may have changed while a file was being read. */
  readonly model: () => ModelCapability | undefined;
  /**
   * What each staged PDF's read gave: its text, kept until it fits the prompt's budget, or `"none"`
   * when no text came from it, so a PDF is read at most once and one without text is not read again.
   */
  readonly texts: WeakMap<WorkbenchAttachment, WorkbenchAttachment | "none">;
}

/** A staged PDF that still needs its text and may yet get it: unread, or read with text kept. */
function awaitsText(
  attachment: WorkbenchAttachment,
  model: ModelCapability | undefined,
  texts: Conversion["texts"],
): boolean {
  return needsText(attachment, model) && texts.get(attachment) !== "none";
}

/**
 * The staged PDFs the model no longer reads, each replaced by its text one after the other, in place
 * and under its id. Each conversion is committed against the list as it is then: a PDF removed or
 * replaced meanwhile stays out, and every other change the person made stays. A PDF no text comes
 * from stays as it is: the send then names the model change, the one thing the person can act on. A
 * text over the budget is kept and committed by a later turn, once the person freed room.
 */
async function convertEach(
  conversion: Conversion,
  visited: Set<WorkbenchAttachment> = new Set(),
): Promise<void> {
  const { list, draft, model, texts } = conversion;
  if (!draft.owned()) return;
  const one = list.latest.current.find(
    (each) => awaitsText(each, model(), texts) && !visited.has(each),
  );
  if (one?.source === undefined) return;
  visited.add(one);
  const text = texts.get(one) ?? (await readTextOnce(conversion, one, one.source));
  if (!draft.owned()) return;
  if (text !== "none") commitConversion(conversion, one, text);
  await convertEach(conversion, visited);
}

/** Pauses before another read after a transient reader failure; the draft's end cuts it short. */
const READ_RETRY_PAUSES_MS = [300, 900] as const;

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    // Timer and listener settle together, so pauses that ran out leave no listener on the signal.
    const settle = (): void => {
      clearTimeout(timer);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const timer = setTimeout(settle, ms);
    signal.addEventListener("abort", settle, { once: true });
  });
}

async function readText(
  source: File,
  signal: AbortSignal,
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  return preparedText(source, signal).catch((error: unknown) => {
    reportClientDiagnostic(
      `[keiko] coding workbench attachment could not be read: ${clientErrorSummary(error)}`,
    );
    return "unreadable" as const;
  });
}

/** Whether the very PDF is still staged, still needs its text and its draft still holds the read. */
function stillAwaited(conversion: Conversion, pdf: WorkbenchAttachment): boolean {
  return (
    conversion.draft.owned() &&
    conversion.list.latest.current.includes(pdf) &&
    needsText(pdf, conversion.model())
  );
}

/**
 * Reads `source`, and after an `unreadable` answer pauses and tries again while pauses remain and the
 * PDF is still awaited: a PDF removed meanwhile, or one the chosen model reads itself again, is not
 * read once more.
 */
async function readTextWithRetry(
  conversion: Conversion,
  pdf: WorkbenchAttachment,
  source: File,
  attempt: number,
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  const { signal } = conversion.draft;
  const read = await readText(source, signal);
  const ms = READ_RETRY_PAUSES_MS[attempt];
  if (read !== "unreadable" || ms === undefined || !stillAwaited(conversion, pdf)) return read;
  await pause(ms, signal);
  return stillAwaited(conversion, pdf)
    ? readTextWithRetry(conversion, pdf, source, attempt + 1)
    : read;
}

/**
 * A staged PDF's text, read with a bounded retry: a document outcome (no text, protected, damaged,
 * too large, unsupported) is kept for the draft, while a reader that could not answer (`unreadable`:
 * a timeout or a dropped connection) is tried again a few times and never kept, so a later change of
 * the list or the model reads the file once more.
 */
async function readTextOnce(
  conversion: Conversion,
  pdf: WorkbenchAttachment,
  source: File,
): Promise<WorkbenchAttachment | "none"> {
  const { draft, texts } = conversion;
  const read = await readTextWithRetry(conversion, pdf, source, 0);
  // A read the draft's end cancelled is no outcome of the file: it stays unread.
  if (!draft.owned() || read === "unreadable") return "none";
  const text = typeof read === "string" ? "none" : read;
  texts.set(pdf, text);
  return text;
}

function commitConversion(
  conversion: Conversion,
  pdf: WorkbenchAttachment,
  text: WorkbenchAttachment,
): void {
  const current = conversion.list.latest.current;
  // The very PDF read, still staged under its id and source, and still not read by the model.
  const at = current.indexOf(pdf);
  if (at < 0 || !needsText(pdf, conversion.model())) return;
  const replaced = current.map((each, index) => (index === at ? { ...text, id: pdf.id } : each));
  // The list changes whole or not at all: a text over the prompt's budget keeps every file as it is
  // and names the budget, never drops one the person added.
  const refusal = budgetRefusal(replaced);
  if (refusal === undefined) conversion.list.change(replaced);
  else conversion.list.show(current, refusal);
}

/** Why a list as a whole exceeds the run's bytes or the prompt's text, or `undefined`. */
function budgetRefusal(
  list: readonly WorkbenchAttachment[],
): "run-budget" | "text-budget" | undefined {
  const bytes = list.reduce((sum, one) => sum + one.sizeBytes, 0);
  const textBytes = list.reduce((sum, one) => sum + textBytesOf(one), 0);
  if (bytes > CODING_WORKBENCH_PROMPT_RUN_FILES_MAX_BYTES) return "run-budget";
  return textBytes > CODING_WORKBENCH_PROMPT_TEXT_MAX_BYTES ? "text-budget" : undefined;
}

// Review of #4581: a PDF added while the chosen model read PDFs goes as its text once the chosen
// model does not, as it would when added now; the prompt waits for that like for any intake. It runs
// on every change of the model or of the staged files, so a PDF admitted after a switch is caught.
function useTextFallback(
  model: ModelCapability | undefined,
  list: AttachmentList,
  intake: Intake,
): void {
  const { attachments, latest, mounted, show, change } = list;
  const { generation, abort, queue, setConverting } = intake;
  const current = useRef(model);
  current.current = model;
  const texts = useRef(new WeakMap<WorkbenchAttachment, WorkbenchAttachment | "none">());
  // One conversion turn waiting in the queue reads every PDF the list holds when it starts.
  const waiting = useRef(false);
  useEffect(() => {
    if (waiting.current) return;
    if (!attachments.some((one) => awaitsText(one, model, texts.current))) return;
    const draft = draftTurn({ generation, abort }, mounted);
    const conversion: Conversion = {
      list: { latest, show, change },
      draft,
      model: () => current.current,
      texts: texts.current,
    };
    waiting.current = true;
    setConverting((count) => count + 1);
    const convert = (): Promise<void> => {
      waiting.current = false;
      return convertEach(conversion);
    };
    const settle = (): void => {
      if (draft.owned()) setConverting((count) => count - 1);
    };
    queue.current = queue.current.then(convert, convert).finally(settle);
  }, [attachments, model, latest, show, change, mounted, generation, abort, queue, setConverting]);
}

/** A file still being read is taken off its card; one already attached frees its preview. */
function useRemove(
  list: Pick<AttachmentList, "latest" | "change">,
  cards: ReadingCards,
): (id: string) => void {
  const { latest, change } = list;
  return useCallback(
    (id: string): void => {
      if (cards.wanted(id)) {
        cards.takeAway(id);
        return;
      }
      revokeAll(latest.current.filter((one) => one.id === id));
      change(latest.current.filter((one) => one.id !== id));
    },
    [latest, change, cards],
  );
}

export function useCodingWorkbenchAttachments(input: {
  readonly enabled: boolean;
  readonly model: ModelCapability | undefined;
  /**
   * Who the draft belongs to; a change (New task, another task) discards the files and every intake
   * still being prepared. Absent keeps one owner for the composer's life.
   */
  readonly owner?: unknown;
  /** Which of the owner's drafts is on show: a refused paste is not carried to another one. */
  readonly shown?: unknown;
  /** Test seam: how an oversized image is drawn smaller; the browser canvas by default. */
  readonly reencode?: ImageReencoder | undefined;
}): WorkbenchAttachments {
  const { model, reencode } = input;
  const { enabled } = input;
  const list = useAttachmentList();
  const intake = useIntake();
  const armed = useRef<readonly string[] | null>(null);
  const { untaken, refuseUntaken, forgetUntaken } = useUntaken(enabled, input.owner, input.shown);
  const addTaken = useAdd(model, reencode, list, intake);
  const add = enabled ? addTaken : refuseUntaken;
  useOwnerReset(input.owner, list, intake, armed);
  useTextFallback(model, list, intake);
  const { files: reading, cards } = intake.reading;
  const remove = useRemove(list, cards);
  const { sendable, sent, settled, refuse } = useSentFiles(list, armed, model);
  // A refused send is newer than a refused paste, and it is why the prompt is held.
  const refuseSend = useCallback(
    (rejection: WorkbenchAttachmentRejection): void => {
      forgetUntaken();
      refuse(rejection);
    },
    [forgetUntaken, refuse],
  );
  return {
    enabled,
    attachments: list.attachments,
    ...shownRefusal(list, enabled, untaken),
    reading,
    preparing: reading.length > 0 || intake.converting > 0,
    add,
    remove,
    sendable,
    sent,
    settled,
    refuse: refuseSend,
  };
}

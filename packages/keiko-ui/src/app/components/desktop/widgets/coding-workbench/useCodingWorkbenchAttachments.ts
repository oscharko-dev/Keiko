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
import { workbenchTextOf } from "./workbenchAttachmentText";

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
  | "unreadable";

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
// sent as one file name the contract admits: no separator, no control character, bounded.
function sentName(file: File, sent: Blob, medium: Medium): string {
  const fallback = medium === "image" ? "image" : "document";
  const drawn = sent !== file && sent.type === "image/jpeg";
  const base = drawn ? `${file.name.replace(/\.[^.]+$/u, "") || fallback}.jpg` : file.name;
  return safeName(base, fallback);
}

function safeName(base: string, fallback: string): string {
  const name = Array.from(base.replace(/[\\/]/gu, "_"))
    .filter((character) => !controlCharacter(character))
    .slice(0, CODING_WORKBENCH_PROMPT_ATTACHMENT_NAME_MAX_CHARS)
    .join("")
    .trim();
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
  const name = safeName(read.plain ? file.name : `${file.name}.txt`, "document.txt");
  const data = await blobBase64(sent);
  sequence += 1;
  return {
    id: `workbench-attachment-${String(sequence)}`,
    kind: "document",
    medium: "text",
    name,
    mimeType: "text/plain",
    sizeBytes: sent.size,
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

interface ListTotals {
  readonly count: number;
  readonly bytes: number;
  readonly textBytes: number;
}

/** Why one more file cannot join the list: the count bound, the run's bytes, the prompt's text. */
function listRefusal(totals: ListTotals): "too-many" | "run-budget" | "text-budget" | undefined {
  if (totals.count >= CODING_WORKBENCH_PROMPT_REFERENCES_MAX) return "too-many";
  if (totals.bytes > CODING_WORKBENCH_PROMPT_RUN_FILES_MAX_BYTES) return "run-budget";
  if (totals.textBytes > CODING_WORKBENCH_PROMPT_TEXT_MAX_BYTES) return "text-budget";
  return undefined;
}

function textBytesOf(attachment: WorkbenchAttachment): number {
  return attachment.medium === "text" ? attachment.sizeBytes : 0;
}

function revoke(attachment: WorkbenchAttachment): void {
  if (attachment.previewUrl !== undefined) URL.revokeObjectURL(attachment.previewUrl);
}

// The files that fit beside the ones already there, in order; the first that does not names why.
function admitted(
  current: readonly WorkbenchAttachment[],
  results: readonly (WorkbenchAttachment | WorkbenchAttachmentRejection)[],
): {
  readonly next: readonly WorkbenchAttachment[];
  readonly rejection?: WorkbenchAttachmentRejection;
} {
  const next = [...current];
  let bytes = current.reduce((sum, one) => sum + one.sizeBytes, 0);
  let textBytes = current.reduce((sum, one) => sum + textBytesOf(one), 0);
  let rejection: WorkbenchAttachmentRejection | undefined;
  for (const result of results) {
    if (typeof result === "string") {
      rejection ??= result;
      continue;
    }
    const refusal = listRefusal({
      count: next.length,
      bytes: bytes + result.sizeBytes,
      textBytes: textBytes + textBytesOf(result),
    });
    if (refusal !== undefined) {
      revoke(result);
      rejection ??= refusal;
      continue;
    }
    bytes += result.sizeBytes;
    textBytes += textBytesOf(result);
    next.push(result);
  }
  return rejection === undefined ? { next } : { next, rejection };
}

// The files of one intake, read and drawn one after another, so a large batch never decodes many
// pictures at once. A file is started only while its draft still owns the intake: a draft left
// meanwhile (New task, another task, a closed composer) stops the rest of the batch.
async function preparedInTurn(
  files: readonly File[],
  model: ModelCapability | undefined,
  reencode: ImageReencoder | undefined,
  draft: DraftTurn,
): Promise<readonly (WorkbenchAttachment | WorkbenchAttachmentRejection)[]> {
  const results: (WorkbenchAttachment | WorkbenchAttachmentRejection)[] = [];
  for (const file of files) {
    if (!draft.owned()) break;
    results.push(
      await /* NOSONAR typescript:S9382 -- one file at a time bounds the decode work. */ preparedOrUnreadable(
        file,
        model,
        reencode,
        draft.signal,
      ),
    );
  }
  return results;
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

function revokeAll(list: readonly (WorkbenchAttachment | WorkbenchAttachmentRejection)[]): void {
  for (const one of list) if (typeof one !== "string") revoke(one);
}

interface AttachmentList {
  readonly attachments: readonly WorkbenchAttachment[];
  readonly rejection: WorkbenchAttachmentRejection | undefined;
  readonly latest: RefObject<readonly WorkbenchAttachment[]>;
  readonly mounted: RefObject<boolean>;
  readonly show: (
    next: readonly WorkbenchAttachment[],
    rejection: WorkbenchAttachmentRejection | undefined,
  ) => void;
}

// The shown files and the last refusal; their previews end with the composer.
function useAttachmentList(): AttachmentList {
  const [attachments, setAttachments] = useState<readonly WorkbenchAttachment[]>([]);
  const [rejection, setRejection] = useState<WorkbenchAttachmentRejection | undefined>(undefined);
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
  const show = useCallback(
    (
      next: readonly WorkbenchAttachment[],
      refused: WorkbenchAttachmentRejection | undefined,
    ): void => {
      latest.current = next;
      setAttachments(next);
      setRejection(refused);
    },
    [],
  );
  return { attachments, rejection, latest, mounted, show };
}

/** The intakes still being prepared, and which draft owner they were started for. */
interface Intake {
  /** Bumped when the draft's owner changes: an intake of an earlier owner is never shown. */
  readonly generation: RefObject<number>;
  /** The files being prepared, counted against the list's bound before any is read. */
  readonly reserved: RefObject<number>;
  /**
   * The one queue every intake of this composer joins: intakes are prepared and admitted in the
   * order they were added, and only one picture is ever decoded at a time.
   */
  readonly queue: RefObject<Promise<void>>;
  readonly inFlight: number;
  readonly setInFlight: (update: (count: number) => number) => void;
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
  const reserved = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const abort = useRef(new AbortController());
  const [inFlight, setInFlight] = useState(0);
  useEffect(() => {
    // A remount (React's StrictMode mounts, unmounts and mounts again) starts with a live signal:
    // the unmount aborted the previous controller for good.
    if (abort.current.signal.aborted) abort.current = new AbortController();
    return (): void => {
      abort.current.abort();
    };
  }, []);
  return { generation, reserved, queue, inFlight, setInFlight, abort };
}

/** One intake's files, read in turn and admitted beside the files shown then. */
async function preparedAndShown(batch: {
  readonly taken: readonly File[];
  readonly overflow: WorkbenchAttachmentRejection | undefined;
  readonly model: ModelCapability | undefined;
  readonly reencode: ImageReencoder | undefined;
  readonly draft: DraftTurn;
  readonly list: Pick<AttachmentList, "latest" | "show">;
}): Promise<void> {
  const { taken, overflow, model, reencode, draft, list } = batch;
  const results = await preparedInTurn(taken, model, reencode, draft);
  // Files read after the composer closed or the task was left are never shown.
  if (!draft.owned()) {
    revokeAll(results);
    return;
  }
  const { next, rejection: refused } = admitted(list.latest.current, results);
  list.show(next, refused ?? overflow);
}

// Files a person adds: only as many as the list still has room for are read at all, one at a time;
// the rest are refused before any of their bytes is decoded. Each intake waits for the ones added
// before it, so a later batch never takes the room of an earlier one.
function useAdd(
  input: { readonly enabled: boolean; readonly model: ModelCapability | undefined },
  reencode: ImageReencoder | undefined,
  list: AttachmentList,
  intake: Intake,
): (files: readonly File[]) => void {
  const { enabled, model } = input;
  const { latest, mounted, show } = list;
  const { generation, reserved, queue, setInFlight, abort } = intake;
  return useCallback(
    (files: readonly File[]): void => {
      if (!enabled || files.length === 0) return;
      const room =
        CODING_WORKBENCH_PROMPT_REFERENCES_MAX - latest.current.length - reserved.current;
      const taken = files.slice(0, Math.max(0, room));
      const overflow: WorkbenchAttachmentRejection | undefined =
        taken.length < files.length ? "too-many" : undefined;
      if (taken.length === 0) {
        show(latest.current, overflow);
        return;
      }
      const owner = generation.current;
      const draft = draftTurn({ generation, abort }, mounted);
      reserved.current += taken.length;
      setInFlight((count) => count + 1);
      const batch = { taken, overflow, model, reencode, draft, list: { latest, show } };
      const prepareAndShow = (): Promise<void> => preparedAndShown(batch);
      const settle = (): void => {
        if (owner !== generation.current) return;
        reserved.current -= taken.length;
        if (mounted.current) setInFlight((count) => count - 1);
      };
      // `prepareAndShow` never rejects: every file's failure is its own `unreadable` result.
      const turn = queue.current.then(prepareAndShow, prepareAndShow).finally(settle);
      queue.current = turn;
    },
    [
      enabled,
      model,
      reencode,
      latest,
      mounted,
      show,
      generation,
      reserved,
      queue,
      setInFlight,
      abort,
    ],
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
  const { generation, reserved, setInFlight, abort } = intake;
  const shownOwner = useRef(owner);
  useEffect(() => {
    if (Object.is(shownOwner.current, owner)) return;
    shownOwner.current = owner;
    generation.current += 1;
    // The left draft's uploads and parses stop, so the new draft's files wait behind nothing.
    abort.current.abort();
    abort.current = new AbortController();
    reserved.current = 0;
    armed.current = null;
    setInFlight(() => 0);
    revokeAll(latest.current);
    show([], undefined);
  }, [owner, latest, show, generation, reserved, setInFlight, abort, armed]);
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
  readonly list: Pick<AttachmentList, "latest" | "show">;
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
  if (refusal === undefined) conversion.list.show(replaced, undefined);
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
  const { attachments, latest, mounted, show } = list;
  const { generation, abort, queue, setInFlight } = intake;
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
      list: { latest, show },
      draft,
      model: () => current.current,
      texts: texts.current,
    };
    waiting.current = true;
    setInFlight((count) => count + 1);
    const convert = (): Promise<void> => {
      waiting.current = false;
      return convertEach(conversion);
    };
    const settle = (): void => {
      if (draft.owned()) setInFlight((count) => count - 1);
    };
    queue.current = queue.current.then(convert, convert).finally(settle);
  }, [attachments, model, latest, show, mounted, generation, abort, queue, setInFlight]);
}

export function useCodingWorkbenchAttachments(input: {
  readonly enabled: boolean;
  readonly model: ModelCapability | undefined;
  /**
   * Who the draft belongs to; a change (New task, another task) discards the files and every intake
   * still being prepared. Absent keeps one owner for the composer's life.
   */
  readonly owner?: unknown;
  /** Test seam: how an oversized image is drawn smaller; the browser canvas by default. */
  readonly reencode?: ImageReencoder | undefined;
}): WorkbenchAttachments {
  const { model, reencode } = input;
  const { enabled } = input;
  const list = useAttachmentList();
  const intake = useIntake();
  const armed = useRef<readonly string[] | null>(null);
  const add = useAdd({ enabled, model }, reencode, list, intake);
  useOwnerReset(input.owner, list, intake, armed);
  useTextFallback(model, list, intake);
  const { latest, show } = list;
  const remove = useCallback(
    (id: string): void => {
      revokeAll(latest.current.filter((one) => one.id === id));
      show(
        latest.current.filter((one) => one.id !== id),
        undefined,
      );
    },
    [latest, show],
  );
  const { sendable, sent, settled, refuse } = useSentFiles(list, armed, model);
  return {
    enabled,
    attachments: list.attachments,
    rejection: list.rejection,
    preparing: intake.inFlight > 0,
    add,
    remove,
    sendable,
    sent,
    settled,
    refuse,
  };
}

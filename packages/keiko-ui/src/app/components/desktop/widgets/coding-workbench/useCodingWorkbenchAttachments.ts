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
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  const medium = mediumOf(file, model);
  if (medium === "text") return await preparedText(file);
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
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  const read = await workbenchTextOf(file);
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
  owned: () => boolean,
): Promise<readonly (WorkbenchAttachment | WorkbenchAttachmentRejection)[]> {
  const results: (WorkbenchAttachment | WorkbenchAttachmentRejection)[] = [];
  for (const file of files) {
    if (!owned()) break;
    results.push(
      await /* NOSONAR typescript:S9382 -- one file at a time bounds the decode work. */ preparedOrUnreadable(
        file,
        model,
        reencode,
      ),
    );
  }
  return results;
}

function preparedOrUnreadable(
  file: File,
  model: ModelCapability | undefined,
  reencode: ImageReencoder | undefined,
): Promise<WorkbenchAttachment | WorkbenchAttachmentRejection> {
  return prepared(file, model, reencode).catch((error: unknown) => {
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
}

function useIntake(): Intake {
  const generation = useRef(0);
  const reserved = useRef(0);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [inFlight, setInFlight] = useState(0);
  return { generation, reserved, queue, inFlight, setInFlight };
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
  const { generation, reserved, queue, setInFlight } = intake;
  return useCallback(
    (files: readonly File[]): void => {
      if (!enabled || files.length === 0) return;
      const room =
        CODING_WORKBENCH_PROMPT_REFERENCES_MAX - latest.current.length - reserved.current;
      const taken = files.slice(0, Math.max(0, room));
      const overflow = taken.length < files.length ? "too-many" : undefined;
      if (taken.length === 0) {
        show(latest.current, overflow);
        return;
      }
      const owner = generation.current;
      const owned = (): boolean => mounted.current && owner === generation.current;
      reserved.current += taken.length;
      setInFlight((count) => count + 1);
      const prepareAndShow = async (): Promise<void> => {
        const results = await preparedInTurn(taken, model, reencode, owned);
        // Files read after the composer closed or the task was left are never shown.
        if (!owned()) {
          revokeAll(results);
          return;
        }
        const { next, rejection: refused } = admitted(latest.current, results);
        show(next, refused ?? overflow);
      };
      const settle = (): void => {
        if (owner !== generation.current) return;
        reserved.current -= taken.length;
        if (mounted.current) setInFlight((count) => count - 1);
      };
      // `prepareAndShow` never rejects: every file's failure is its own `unreadable` result.
      const turn = queue.current.then(prepareAndShow, prepareAndShow).finally(settle);
      queue.current = turn;
    },
    [enabled, model, reencode, latest, mounted, show, generation, reserved, queue, setInFlight],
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
  const { generation, reserved, setInFlight } = intake;
  const shownOwner = useRef(owner);
  useEffect(() => {
    if (Object.is(shownOwner.current, owner)) return;
    shownOwner.current = owner;
    generation.current += 1;
    reserved.current = 0;
    armed.current = null;
    setInFlight(() => 0);
    revokeAll(latest.current);
    show([], undefined);
  }, [owner, latest, show, generation, reserved, setInFlight, armed]);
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

function unchanged(
  before: readonly WorkbenchAttachment[],
  after: readonly WorkbenchAttachment[],
): boolean {
  return before.length === after.length && after.every((one, index) => one === before[index]);
}

interface Reresolved {
  readonly next: readonly WorkbenchAttachment[];
  readonly rejection?: WorkbenchAttachmentRejection;
}

/**
 * The list with each PDF the model no longer reads replaced by its text, one file after the other,
 * in place and under its id. A PDF no text comes from stays as it is: the send then names the model
 * change, which is the one thing the person can act on.
 */
async function reresolved(
  current: readonly WorkbenchAttachment[],
  model: ModelCapability | undefined,
  index = 0,
  done: readonly WorkbenchAttachment[] = [],
): Promise<Reresolved> {
  const one = current[index];
  if (one === undefined) return admitted([], done);
  const text =
    needsText(one, model) && one.source !== undefined ? await preparedText(one.source) : one;
  const kept = typeof text === "string" ? one : { ...text, id: one.id };
  return await reresolved(current, model, index + 1, [...done, kept]);
}

// Review of #4581: a PDF added while the chosen model read PDFs goes as its text once the chosen
// model does not, as it would when added now; the prompt waits for that like for any intake.
function useTextFallback(
  model: ModelCapability | undefined,
  list: AttachmentList,
  intake: Intake,
): void {
  const { latest, mounted, show } = list;
  const { generation, queue, setInFlight } = intake;
  useEffect(() => {
    if (!latest.current.some((one) => needsText(one, model))) return;
    const owner = generation.current;
    const owned = (): boolean => mounted.current && owner === generation.current;
    setInFlight((count) => count + 1);
    const convert = async (): Promise<void> => {
      if (!owned()) return;
      const result = await reresolved(latest.current, model).catch((error: unknown) => {
        reportClientDiagnostic(
          `[keiko] coding workbench attachment could not be read: ${clientErrorSummary(error)}`,
        );
        return undefined;
      });
      // Nothing converted leaves the list and its notice alone (a send may have named the change).
      if (result === undefined || !owned() || unchanged(latest.current, result.next)) return;
      show(result.next, result.rejection);
    };
    const settle = (): void => {
      if (owned()) setInFlight((count) => count - 1);
    };
    queue.current = queue.current.then(convert, convert).finally(settle);
  }, [model, latest, mounted, show, generation, queue, setInFlight]);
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

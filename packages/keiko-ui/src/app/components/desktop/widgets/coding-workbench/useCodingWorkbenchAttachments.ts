"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES,
  CODING_WORKBENCH_PROMPT_ATTACHMENT_NAME_MAX_CHARS,
  CODING_WORKBENCH_PROMPT_REFERENCES_MAX,
  CODING_WORKBENCH_PROMPT_RUN_FILES_MAX_BYTES,
  isCodingWorkbenchPromptAttachmentName,
  type CodingWorkbenchPromptAttachedFile,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { ModelCapability } from "@/lib/types";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorSummary } from "@/lib/client-error-summary";
import { blobBase64, fitImageWithin, type ImageReencoder } from "../../composer/composerFiles";
import type { PendingAttachment } from "../../hooks/useChatSession";

/**
 * The images and PDFs a person adds to a Workbench prompt from outside the workspace: by the attach
 * button, a drop or a paste. Each is checked against what the selected model accepts, an image too
 * large for one attachment is drawn smaller, and the prompt sends each one's bytes inline; the
 * server still decides from the bytes themselves (`opencodePromptInputs.ts`).
 */

/** Why a file was not added; closed, so the notice names the reason without the file. */
type WorkbenchAttachmentRejection =
  "unsupported" | "model" | "too-large" | "run-budget" | "too-many" | "unreadable";

interface WorkbenchAttachment extends PendingAttachment {
  readonly reference: CodingWorkbenchPromptAttachedFile;
}

export interface WorkbenchAttachments {
  /** Whether the composer takes files now: the run's runtime takes files and the model media. */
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
}

const IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

type Medium = "image" | "pdf";

function mediumOf(file: File): Medium | undefined {
  if (IMAGE_TYPES.has(file.type)) return "image";
  return file.type === "application/pdf" ? "pdf" : undefined;
}

function modelTakes(model: ModelCapability | undefined, medium: Medium): boolean {
  return medium === "image"
    ? model?.supportsImageInput === true
    : model?.supportsDocumentInput === true;
}

/** Whether the selected model takes any file the Workbench can attach. */
function workbenchModelTakesFiles(model: ModelCapability | undefined): boolean {
  return modelTakes(model, "image") || modelTakes(model, "pdf");
}

// A pasted screenshot arrives as `image.png`; a JPEG drawn from it is named for what it now is. The
// name is sent as one file name the contract admits: no separator, no control character, bounded.
function sentName(file: File, sent: Blob, medium: Medium): string {
  const fallback = medium === "image" ? "image" : "document";
  const drawn = sent !== file && sent.type === "image/jpeg";
  const base = drawn ? `${file.name.replace(/\.[^.]+$/u, "") || fallback}.jpg` : file.name;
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
  const medium = mediumOf(file);
  if (medium === undefined) return "unsupported";
  if (!modelTakes(model, medium)) return "model";
  const max = CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES;
  const sent =
    medium === "image" ? await fitImageWithin(file, max, reencode) : withinMax(file, max);
  if (sent === undefined || sent.size === 0) return sent === undefined ? "too-large" : "unreadable";
  const name = sentName(file, sent, medium);
  // The bytes are read before a preview exists, so a failed read leaves no object URL behind.
  const data = await blobBase64(sent);
  sequence += 1;
  return {
    id: `workbench-attachment-${String(sequence)}`,
    kind: medium === "image" ? "image" : "document",
    name,
    mimeType: sent.type,
    sizeBytes: sent.size,
    ...(medium === "image" ? { previewUrl: URL.createObjectURL(sent) } : {}),
    reference: { attached: { name, data } },
  };
}

/** A document is sent as it is, or not at all when it exceeds the per-file bound. */
function withinMax(file: File, max: number): Blob | undefined {
  return file.size <= max ? file : undefined;
}

/** Why one more file cannot join the list: the count bound first, then the run's byte budget. */
function listRefusal(count: number, bytes: number): "too-many" | "run-budget" | undefined {
  if (count >= CODING_WORKBENCH_PROMPT_REFERENCES_MAX) return "too-many";
  if (bytes > CODING_WORKBENCH_PROMPT_RUN_FILES_MAX_BYTES) return "run-budget";
  return undefined;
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
  let rejection: WorkbenchAttachmentRejection | undefined;
  for (const result of results) {
    if (typeof result === "string") {
      rejection ??= result;
      continue;
    }
    const refusal = listRefusal(next.length, bytes + result.sizeBytes);
    if (refusal !== undefined) {
      revoke(result);
      rejection ??= refusal;
      continue;
    }
    bytes += result.sizeBytes;
    next.push(result);
  }
  return rejection === undefined ? { next } : { next, rejection };
}

// The files of one intake, read and drawn one after another, so a large batch never decodes many
// pictures at once.
async function preparedInTurn(
  files: readonly File[],
  model: ModelCapability | undefined,
  reencode: ImageReencoder | undefined,
): Promise<readonly (WorkbenchAttachment | WorkbenchAttachmentRejection)[]> {
  const results: (WorkbenchAttachment | WorkbenchAttachmentRejection)[] = [];
  for (const file of files) {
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
  readonly inFlight: number;
  readonly setInFlight: (update: (count: number) => number) => void;
}

function useIntake(): Intake {
  const generation = useRef(0);
  const reserved = useRef(0);
  const [inFlight, setInFlight] = useState(0);
  return { generation, reserved, inFlight, setInFlight };
}

// Files a person adds: only as many as the list still has room for are read at all, one at a time;
// the rest are refused before any of their bytes is decoded.
function useAdd(
  input: { readonly enabled: boolean; readonly model: ModelCapability | undefined },
  reencode: ImageReencoder | undefined,
  list: AttachmentList,
  intake: Intake,
): (files: readonly File[]) => void {
  const { enabled, model } = input;
  const { latest, mounted, show } = list;
  const { generation, reserved, setInFlight } = intake;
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
      reserved.current += taken.length;
      setInFlight((count) => count + 1);
      void preparedInTurn(taken, model, reencode)
        .then((results) => {
          // Files read after the composer closed or the task was left are never shown.
          if (!mounted.current || owner !== generation.current) {
            revokeAll(results);
            return;
          }
          const { next, rejection: refused } = admitted(latest.current, results);
          show(next, refused ?? overflow);
        })
        .finally(() => {
          if (owner !== generation.current) return;
          reserved.current -= taken.length;
          if (mounted.current) setInFlight((count) => count - 1);
        });
    },
    [enabled, model, reencode, latest, mounted, show, generation, reserved, setInFlight],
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
): Pick<WorkbenchAttachments, "sendable" | "sent" | "settled" | "refuse"> {
  const { latest, show } = list;
  const sendable = useCallback(
    (): SendableFiles => ({
      ids: latest.current.map((one) => one.id),
      references: latest.current.map((one) => one.reference),
    }),
    [latest],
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
  const enabled = input.enabled && workbenchModelTakesFiles(model);
  const list = useAttachmentList();
  const intake = useIntake();
  const armed = useRef<readonly string[] | null>(null);
  const add = useAdd({ enabled, model }, reencode, list, intake);
  useOwnerReset(input.owner, list, intake, armed);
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
  const { sendable, sent, settled, refuse } = useSentFiles(list, armed);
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

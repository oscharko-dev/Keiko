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
  /** Removes the files an accepted prompt took along; files added since then stay. */
  readonly drop: (ids: readonly string[]) => void;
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

function preparedAll(
  files: readonly File[],
  model: ModelCapability | undefined,
  reencode: ImageReencoder | undefined,
): Promise<readonly (WorkbenchAttachment | WorkbenchAttachmentRejection)[]> {
  return Promise.all(
    files.map((file) =>
      prepared(file, model, reencode).catch((error: unknown) => {
        // Body-free: the summary names the failure class, never the file or its bytes.
        reportClientDiagnostic(
          `[keiko] coding workbench attachment could not be read: ${clientErrorSummary(error)}`,
        );
        return "unreadable" as const;
      }),
    ),
  );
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

// What a prompt takes along, and the list's answer once it is accepted or cannot go as it stands.
function useSentFiles(
  latest: RefObject<readonly WorkbenchAttachment[]>,
  show: AttachmentList["show"],
): Pick<WorkbenchAttachments, "sendable" | "drop" | "refuse"> {
  const sendable = useCallback(
    (): SendableFiles => ({
      ids: latest.current.map((one) => one.id),
      references: latest.current.map((one) => one.reference),
    }),
    [latest],
  );
  const drop = useCallback(
    (ids: readonly string[]): void => {
      const taken = new Set(ids);
      if (!latest.current.some((one) => taken.has(one.id))) return;
      revokeAll(latest.current.filter((one) => taken.has(one.id)));
      show(
        latest.current.filter((one) => !taken.has(one.id)),
        undefined,
      );
    },
    [latest, show],
  );
  const refuse = useCallback(
    (refused: WorkbenchAttachmentRejection): void => {
      show(latest.current, refused);
    },
    [latest, show],
  );
  return { sendable, drop, refuse };
}

export function useCodingWorkbenchAttachments(input: {
  readonly enabled: boolean;
  readonly model: ModelCapability | undefined;
  /** Test seam: how an oversized image is drawn smaller; the browser canvas by default. */
  readonly reencode?: ImageReencoder | undefined;
}): WorkbenchAttachments {
  const { model, reencode } = input;
  const enabled = input.enabled && workbenchModelTakesFiles(model);
  const { attachments, rejection, latest, mounted, show } = useAttachmentList();
  const [inFlight, setInFlight] = useState(0);
  const add = useCallback(
    (files: readonly File[]): void => {
      if (!enabled || files.length === 0) return;
      setInFlight((count) => count + 1);
      void preparedAll(files, model, reencode)
        .then((results) => {
          // Files read after the composer closed are never shown; their previews end with it.
          if (!mounted.current) {
            revokeAll(results);
            return;
          }
          const { next, rejection: refused } = admitted(latest.current, results);
          show(next, refused);
        })
        .finally(() => {
          if (mounted.current) setInFlight((count) => count - 1);
        });
    },
    [enabled, model, reencode, latest, mounted, show],
  );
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
  const { sendable, drop, refuse } = useSentFiles(latest, show);
  const preparing = inFlight > 0;
  return { enabled, attachments, rejection, preparing, add, remove, sendable, drop, refuse };
}

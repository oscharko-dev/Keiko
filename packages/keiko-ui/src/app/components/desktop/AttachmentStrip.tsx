"use client";

// Issue #147 — Modality-aware attachment intake and UI validation.
//
// This module owns all client-side attachment UI:
//   - AttachButton    : the add-attachment button in the composer bar
//   - AttachDropZone  : drag-and-drop surface above the textarea
//   - AttachmentStrip : the accepted files above the draft, as shared file cards
//
// Server-side enforcement is deferred to issue #149.
// NEVER store or display File.path / webkitRelativePath (AC #4).

import { FileTypeIcon } from "./files/FileTypeIcon";
import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { Icons } from "./Icons";
import { ComposerNotice } from "./composer/ComposerShell";
import composerParts from "./composer/composerParts.module.css";
import { useComposerControl } from "./composer/ComposerBar";
import { AttachedFiles } from "./files/FileCard";
import type { ShownFile } from "./files/file-model";
import { useFileText } from "./files/file-text";

import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
import type {
  AttachmentWarning,
  AttachmentRejectionReason,
  PendingAttachment,
  SentDocumentDisclosure,
} from "./hooks/useChatSession";
import type { ModelCapability } from "@/lib/types";
import { COMPOSER_ICON_CLASS } from "./composer/composerClasses";

// PascalCase alias so the JSX tag itself signals "component", not member access (S6770).
const PlusIcon = Icons.plus;
const FileIcon = Icons.file;

// ─── Human-readable rejection messages (AC #2) ────────────────────────────────

export function rejectionMessage(reason: AttachmentRejectionReason, mimeType?: string): string {
  return rejectionMessageFor(reason, undefined, undefined, mimeType);
}

function rejectionMessageFor(
  reason: AttachmentRejectionReason,
  t: I18nTranslate | undefined,
  optionalT: OptionalWidgetTranslate | undefined,
  mimeType?: string,
): string {
  const tr: I18nTranslate =
    t ??
    ((key, values) => {
      switch (key) {
        case "attachment.rejection.textOnly":
          return "The selected model cannot see images. Choose a model that takes images, or describe the picture in your message.";
        case "attachment.rejection.unsupported":
          return `This picture cannot be attached${String(values?.mime ?? "")}. Attach it as a PNG or JPEG image.`;
        case "attachment.rejection.oversized":
          return "File is larger than the 8 MiB limit. Choose a smaller file or summarize the content as text.";
        case "attachment.rejection.empty":
          return "Empty file. Add a file with content to attach.";
        default:
          return key;
      }
    });
  const mime = mimeType !== undefined && mimeType.length > 0 ? `: ${mimeType}` : "";
  switch (reason) {
    case "text-only-model":
      // ATT-F3: a single accurate message covers both image and document
      // rejections (the prior copy always said "image input" even for documents).
      return tr("attachment.rejection.textOnly");
    case "unsupported-type":
      return tr("attachment.rejection.unsupported", { mime });
    case "oversized":
      return tr("attachment.rejection.oversized");
    case "empty":
      return tr("attachment.rejection.empty");
    case "delivery-refused":
      return (
        optionalT?.("attachment.rejection.deliveryRefused") ??
        "The image could not be stored or authorized for delivery. Add it again and retry."
      );
  }
}

// ─── AttachmentStrip ────────────────────────────────────────────────────────────

interface AttachmentStripProps {
  readonly attachments: readonly PendingAttachment[];
  /** Files added but not ready yet, shown after the ready ones. */
  readonly reading?: readonly ShownFile[] | undefined;
  /** Absent while the draft the files belong to may not be changed. */
  readonly onRemove: ((id: string) => void) | undefined;
}

/** The accepted files above the draft, each as the shared file card. */
export function AttachmentStrip({
  attachments,
  reading = [],
  onRemove,
}: AttachmentStripProps): ReactNode {
  const files = attachments.map(
    ({ id, kind, name, sizeBytes, original, shortened, previewUrl }) => ({
      id,
      kind,
      name,
      sizeBytes,
      shortened,
      ...original,
      asText: original !== undefined,
      picture: previewUrl === undefined ? undefined : [previewUrl],
    }),
  );
  return (
    <AttachedFiles
      files={[...files, ...reading]}
      onRemove={onRemove}
      className={composerParts.cmpComposerAttachments}
    />
  );
}

// ─── AttachDropZone ────────────────────────────────────────────────────────────

interface AttachDropZoneProps {
  readonly enabled: boolean;
  readonly onFiles: (files: readonly File[]) => void;
}

export function AttachDropZone({ enabled, onFiles }: AttachDropZoneProps): ReactNode {
  const t = useTranslate();
  const [dragOver, setDragOver] = useState(false);

  // uiux-fix F040 C207 — the zone is revealed only while a file drag is in
  // progress somewhere in the window; previously it rendered as a permanently
  // visible empty dashed band. Window-level dragenter/dragleave with a depth
  // counter (entering a child fires dragleave on its parent) detects the drag;
  // drop or dragend anywhere resets it.
  const [dragActive, setDragActive] = useState(false);
  useEffect(() => {
    if (!enabled) return undefined;
    let depth = 0;
    const hasFiles = (event: globalThis.DragEvent): boolean =>
      Array.from(event.dataTransfer?.types ?? []).includes("Files");
    const handleWindowDragEnter = (event: globalThis.DragEvent): void => {
      if (!hasFiles(event)) return;
      depth += 1;
      setDragActive(true);
    };
    const handleWindowDragLeave = (): void => {
      depth = Math.max(0, depth - 1);
      if (depth === 0) setDragActive(false);
    };
    const reset = (): void => {
      depth = 0;
      setDragActive(false);
    };
    window.addEventListener("dragenter", handleWindowDragEnter);
    window.addEventListener("dragleave", handleWindowDragLeave);
    window.addEventListener("drop", reset);
    window.addEventListener("dragend", reset);
    return () => {
      window.removeEventListener("dragenter", handleWindowDragEnter);
      window.removeEventListener("dragleave", handleWindowDragLeave);
      window.removeEventListener("drop", reset);
      window.removeEventListener("dragend", reset);
    };
  }, [enabled]);

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      if (!enabled) return;
      event.preventDefault();
      setDragOver(true);
    },
    [enabled],
  );

  const handleDragLeave = useCallback(() => {
    setDragOver(false);
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>) => {
      event.preventDefault();
      setDragOver(false);
      if (!enabled) return;
      const files = Array.from(event.dataTransfer.files);
      if (files.length > 0) onFiles(files);
    },
    [enabled, onFiles],
  );

  // uiux-fix F040 C207 — no permanent "Attachments not supported" band: the
  // disabled state is already communicated by the attach button's tooltip and
  // its sr-only hint, so the zone simply does not render.
  if (!enabled) return null;

  return (
    <div
      className="attach-drop-zone"
      data-dragover={dragOver ? "true" : undefined}
      data-active={dragActive ? "true" : "false"}
      // uiux-fix F040 C320 — decorative drag target: the previous
      // role="presentation" + aria-label combination was prohibited ARIA, and
      // drag-and-drop has no screen-reader affordance anyway — the accessible
      // attach path is the AttachButton file picker.
      aria-hidden="true"
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <span className="attach-drop-hint">{t("attachment.drop")}</span>
    </div>
  );
}

// ─── AttachButton ────────────────────────────────────────────────────────────

interface AttachButtonProps {
  readonly model: ModelCapability | undefined;
  readonly onFiles: (files: readonly File[]) => void;
}

interface FilePicker {
  readonly ref: RefObject<HTMLInputElement | null>;
  readonly open: () => void;
  readonly take: () => void;
}

function useFilePicker(supportsAny: boolean, onFiles: AttachButtonProps["onFiles"]): FilePicker {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const handleClick = useCallback(() => {
    if (!supportsAny) return;
    fileInputRef.current?.click();
  }, [supportsAny]);
  const handleChange = useCallback(() => {
    const files = Array.from(fileInputRef.current?.files ?? []);
    if (files.length > 0) {
      onFiles(files);
      // Reset the input so the same file can be re-attached after removal.
      if (fileInputRef.current !== null) fileInputRef.current.value = "";
    }
  }, [onFiles]);
  return { ref: fileInputRef, open: handleClick, take: handleChange };
}

// The picker offers every file (owner decision 2026-11-29): a document reaches every model as its
// text, and an image a model cannot see is refused with the reason when it is added.
export function AttachButton({ model, onFiles }: AttachButtonProps): ReactNode {
  const t = useTranslate();
  const supportsAny = model !== undefined;
  const picker = useFilePicker(supportsAny, onFiles);
  const { plus } = useComposerControl(
    supportsAny
      ? {
          id: "attach",
          width: 0,
          always: true,
          menu: {
            label: t("attachment.attachFile"),
            icon: <FileIcon size={16} />,
            onSelect: picker.open,
          },
        }
      : null,
  );

  if (!supportsAny) return null;

  return (
    <>
      {/* Hidden file input — opened by the plus menu's entry, or by the button outside a row */}
      <input
        ref={picker.ref}
        type="file"
        multiple
        className="sr-only"
        tabIndex={-1}
        aria-hidden="true"
        onChange={picker.take}
      />
      {plus === undefined ? (
        <button
          type="button"
          className={`${COMPOSER_ICON_CLASS} cmp-tip-start`}
          aria-label={t("attachment.attachFile")}
          data-tip={t("attachment.attachFile")}
          onClick={picker.open}
        >
          <PlusIcon size={16} />
        </button>
      ) : null}
    </>
  );
}

// ─── AttachRejectionAlert ────────────────────────────────────────────────────

interface AttachRejectionAlertProps {
  readonly reason: AttachmentRejectionReason | undefined;
  readonly mimeType?: string | undefined;
  readonly refused?: readonly string[] | undefined;
}

export function AttachRejectionAlert({
  reason,
  mimeType,
  refused,
}: AttachRejectionAlertProps): ReactNode {
  const t = useTranslate();
  const optionalT = useOptionalWidgetTranslate();
  if (reason === undefined) return null;
  return (
    <AttachRejectionNotice
      refused={refused}
      tone={reason === "delivery-refused" ? "error" : "warning"}
    >
      {rejectionMessageFor(reason, t, optionalT, mimeType)}
    </AttachRejectionNotice>
  );
}

// The names a refusal lists beside the first; the rest is counted.
const LISTED_REFUSED = 3;

/**
 * Why a file was not attached, and the way out. It names the file the reason belongs to and, after
 * it, every other file the same intake left out, so none goes missing without a word.
 */
export function AttachRejectionNotice({
  refused = [],
  tone = "warning",
  children,
}: {
  readonly tone?: "warning" | "error";
  /** The files not attached, by name; empty when the notice is about no single file. */
  readonly refused?: readonly string[] | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const t = useFileText();
  const [name, ...others] = refused;
  if (name === undefined) return <ComposerNotice tone={tone}>{children}</ComposerNotice>;
  const listed = others.slice(0, LISTED_REFUSED).join(", ");
  const more = others.length - LISTED_REFUSED;
  const also =
    more > 0
      ? t("refused.alsoMore", { names: listed, count: more })
      : t("refused.also", { names: listed });
  return (
    <ComposerNotice tone={tone}>
      <strong>{t("refused.one", { name })}</strong> {children}
      {others.length === 0 ? null : ` ${also}`}
    </ComposerNotice>
  );
}

/**
 * Files the last send left out: a warning at the composer, never a failure (design-system
 * messages.html, "from state to level"). The next send or another chat takes it away.
 */
export function SendAttachmentWarning({
  warning,
}: {
  readonly warning: AttachmentWarning | undefined;
}): ReactNode {
  const t = useFileText();
  if (warning === undefined) return null;
  if (warning.kind === "text")
    return <ComposerNotice tone="warning">{warning.text}</ComposerNotice>;
  const key = warning.kind === "grounded-refused" ? "grounded.refused" : "grounded.dropped";
  return <ComposerNotice tone="warning">{t(key)}</ComposerNotice>;
}

// ─── OmittedDocumentsNote (Issue #148) ────────────────────────────────────────
//
// The question's own cards say what was sent. This note says the one thing they cannot: which of
// those documents did not fit the model's context, from the server's receipt. Rendered inside the
// role="log" conversation container, which already announces additions politely, so this is a plain
// labelled note and not a second live region (uiux-fix F040 C167).

function OmittedDocumentsNoteImpl({
  documents,
}: {
  readonly documents: readonly SentDocumentDisclosure[];
}): ReactNode {
  const t = useTranslate();
  const omitted = documents.filter((doc) => doc.omitted === true);
  if (omitted.length === 0) return null;
  const label =
    omitted.length === 1 ? t("attachment.docOmittedLabel") : t("attachment.docsOmittedLabel");
  return (
    <div role="note" className="sent-docs-note" aria-label={label}>
      <span className="sent-docs-note-label">{label}</span>
      <ul className="sent-docs-note-list">
        {omitted.map((doc) => (
          <li key={doc.id} className="sent-docs-note-item">
            <FileTypeIcon name={doc.displayName} size={14} inline />
            {doc.displayName}
          </li>
        ))}
      </ul>
      <span className="sent-docs-note-hint">{t("attachment.docsOmittedHint")}</span>
    </div>
  );
}

// GEN-PERF-CHAT-014 — the documents list keeps identity across chat stream flushes, so
// the memo skips the per-frame re-render inside ChatWindow's log.
export const OmittedDocumentsNote = memo(OmittedDocumentsNoteImpl);

"use client";

import { useAskAgainOnSessionReturn } from "../../hooks/useAskAgainOnSessionReturn";
import { formatMediumDateTime } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, ReactNode, RefObject } from "react";
import { BrowserSessionWait } from "../../BrowserSessionWait";
import { SupportReportButton } from "../../SupportReportButton";
import { startFilesNavigationEvidence } from "@/lib/files-navigation-evidence";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { isBrowserSessionWait } from "@/lib/browser-session-wait";
import { correlationIdOf } from "@/lib/client-error-summary";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { ApiError, fetchFilesPreview } from "../../../../../lib/api";
import { copyTextToClipboard } from "../../../../../lib/clipboard";
import { formatBytesPrecise as formatBytes } from "../../../../../lib/format";
import type { FilesPreviewResponse } from "../../../../../lib/types";
import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
import type { OpenEditorFileResult } from "../../hooks/useWorkspace.types";
import { Icons } from "../../Icons";
import { FileTypeIcon } from "../../files/FileTypeIcon";
import { highlightLines, langOf, type Token } from "./shared/syntaxHighlight";
import { NATIVE_BLOCK_STYLE } from "../../native-element-styles";
import { ViewerDialog, viewerActionClassName } from "../../modals/ViewerDialog";
import selectableTextStyles from "./shared/selectableText.module.css";
import styles from "./FilePreview.module.css";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const BackIcon = Icons.back;
const CopyIcon = Icons.copy;
const ResetIcon = Icons.reset;
const EditorIcon = Icons.editor;
const CloseIcon = Icons.close;

interface FilePreviewProps {
  readonly root: string;
  readonly path: string;
  readonly onClose: () => void;
  readonly returnFocusFallback?: (() => HTMLElement | null) | undefined;
  readonly revealLineStart?: number | undefined;
  readonly revealLineEnd?: number | undefined;
  readonly revealRequestId?: string | undefined;
  readonly parentCorrelationId?: string | undefined;
  readonly onOpenInEditor?: ((root: string, path: string) => OpenEditorFileResult) | undefined;
  /**
   * `panel` fills the surface it is placed in (the Editor's source preview); `viewer` opens the
   * standard centred viewer above the whole workspace (the Files window).
   */
  readonly variant?: "panel" | "viewer" | undefined;
}

interface ViewerPreviewActionsProps {
  readonly canCopy: boolean;
  readonly onCopyPath: () => void;
  readonly loading: boolean;
  readonly refreshStatus: PreviewRefreshStatus;
  readonly onRefresh: () => void;
  readonly onOpenInEditor: (() => void) | undefined;
  readonly t: I18nTranslate;
}

// The viewer's quiet meta line: where the file lives and how large it is, as the preview proves it;
// before a preview arrives it says what is happening instead.
function viewerMeta(preview: FilesPreviewResponse | null, fallback: string): string {
  if (preview === null) return fallback;
  const cut = preview.path.lastIndexOf("/");
  const folder = cut === -1 ? null : preview.path.slice(0, cut);
  const size = formatBytes(preview.sizeBytes);
  return folder === null ? size : `${folder} · ${size}`;
}

// The viewer's header actions, in the order a reader reaches for them; Close ends the row.
function ViewerPreviewActions(props: ViewerPreviewActionsProps): ReactNode {
  const { t } = props;
  const refreshLabel = props.loading ? t("filePreview.refreshing") : t("filePreview.refresh");
  return (
    <>
      {/* The path holds the name, so one copy action serves both. */}
      {props.canCopy ? (
        <button
          className={viewerActionClassName}
          type="button"
          onClick={props.onCopyPath}
          title={t("filePreview.copyFilePath")}
          aria-label={t("filePreview.copyFilePath")}
        >
          <CopyIcon size={15} />
        </button>
      ) : null}
      <button
        className={`${viewerActionClassName} fpv-refresh`}
        type="button"
        onClick={props.onRefresh}
        disabled={props.loading}
        data-state={props.refreshStatus}
        title={refreshLabel}
        aria-label={refreshLabel}
      >
        <ResetIcon size={15} />
      </button>
      {props.onOpenInEditor === undefined ? null : (
        <button
          className={viewerActionClassName}
          type="button"
          onClick={props.onOpenInEditor}
          title={t("filePreview.openInEditor")}
          aria-label={t("filePreview.openInEditor")}
        >
          <EditorIcon size={16} />
        </button>
      )}
    </>
  );
}

// Server-defined deny is a safety invariant the user must not be able to probe.
// The UI renders a generic message that names common deny patterns by class but
// never reveals the requested path or the specific matched pattern.
function deniedPreviewMessage(t: I18nTranslate): string {
  return t("filePreview.deniedMessage");
}
const MAX_HIGHLIGHT_BYTES = 200_000;
// GEN-PERF-WIDGET-005 — a 2 MiB preview can contain over a million short lines. Keep plain
// lines un-tokenized until visible and bound the initial DOM to one batch; all content stays
// reachable through explicit expansion.
const PREVIEW_LINE_BATCH = 500;
type PreviewLine = string | readonly Token[];
// Issues #1285, #4757 — Repository Search and the folder tool extract text from DOCX/XLSX/text-layer
// PDF documents in a folder that is connected to a chat. The preview pane still shows no inline preview
// for these binary formats, but the copy reflects that they are searchable (within limits) rather
// than categorically unsupported.
const SEARCHABLE_DOCUMENT_LABELS: Readonly<Record<string, string>> = {
  docx: "DOCX",
  xlsx: "XLSX",
  pdf: "PDF",
};

function searchableDocumentMessage(label: string, t: I18nTranslate): string {
  return t("filePreview.searchableDocument", { format: label });
}

interface PreviewError {
  readonly denied: boolean;
  /** Refused only because the browser has to connect again; read again once it has. */
  readonly sessionWait?: boolean;
  readonly correlationId: string;
}

type PreviewRefreshStatus = "idle" | "refreshing" | "refreshed" | "failed";
type MetadataCopyTarget = "name" | "path";
type CopyStatusKind = "nameCopied" | "pathCopied" | "clipboardFailed";

function classifyError(error: unknown, requestCorrelationId: string): PreviewError {
  const correlationId = correlationIdOf(error) ?? requestCorrelationId;
  if (error instanceof ApiError && error.code === "DENIED") {
    return { denied: true, correlationId };
  }
  reportClientDiagnostic("File preview read failed", {
    correlationId,
    errorKind: bffRequestErrorKind(error),
    errorEvidence: clientErrorEvidence(error),
  });
  return { denied: false, sessionWait: isBrowserSessionWait(error), correlationId };
}

// Strips trailing "/" and "\" characters from a root path. Plain string scan from the end
// instead of the `/[/\\]+$/` regex it replaces: that pattern was unanchored at the start, so
// matching it against a long run of separators that never reaches the end (e.g. a root string
// built entirely from repeated separators) forced the engine to retry the trailing-run
// backtrack from every position, which is quadratic in the input length (S8786).
function stripTrailingPathSeparators(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) {
    end -= 1;
  }
  return value.slice(0, end);
}

export function fullPreviewPath(root: string, relativePath: string): string {
  const separator = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const normalizedRelativePath = relativePath.replaceAll("/", separator);
  return `${stripTrailingPathSeparators(root)}${separator}${normalizedRelativePath}`;
}

function previewKindLabel(preview: FilesPreviewResponse, t: I18nTranslate): string {
  // The chip shows the real file type (server-derived extension), not the internal
  // tokenizer bucket from langOf() — that bucket folds .rb into "py", build.gradle
  // into "js" and unknowns into "code", which reads as a wrong type label in the UI
  // (audit F044 C200). langOf stays highlight-only.
  if (preview.kind === "text") return preview.extension ?? t("filePreview.lang.text");
  if (preview.kind === "image") return preview.mime;
  return preview.extension ?? t("filePreview.lang.binary");
}

function extensionForPreview(preview: FilesPreviewResponse): string {
  const extension = preview.extension?.trim().toLowerCase();
  if (extension !== undefined && extension.length > 0) return extension;
  const lastDot = preview.name.lastIndexOf(".");
  return lastDot >= 0
    ? preview.name
        .slice(lastDot + 1)
        .trim()
        .toLowerCase()
    : "";
}

function binaryPreviewMessage(
  preview: Extract<FilesPreviewResponse, { readonly kind: "binary" }>,
  t: I18nTranslate,
): string {
  if (preview.reason === "too_large") {
    return t("filePreview.binary.tooLarge", { maxBytes: formatBytes(preview.maxBytes ?? 0) });
  }
  const documentLabel = SEARCHABLE_DOCUMENT_LABELS[extensionForPreview(preview)];
  if (documentLabel !== undefined) {
    return searchableDocumentMessage(documentLabel, t);
  }
  return t("filePreview.binary.unsupported");
}

function MetadataRow({
  label,
  value,
}: {
  readonly label: string;
  readonly value: string;
}): ReactNode {
  return (
    <div className="fpv-meta-row">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

// The copy feedback owns its own live-region decision so FilePreview does not carry it.
// <output> already carries role="status"; only the clipboard failure needs the more assertive
// region, so that is the one case that names a role — and role="alert" is implicitly assertive,
// so aria-live is dropped there. Declaring both is a conflict screen readers resolve
// inconsistently (#2721).
function CopyStatusOutput({
  status,
  t,
}: {
  readonly status: CopyStatusKind | null;
  readonly t: I18nTranslate;
}): ReactNode {
  if (status === null) return null;
  const failed = status === "clipboardFailed";
  return (
    <output
      className="fpv-status fpv-copy-status"
      role={failed ? "alert" : undefined}
      aria-live={failed ? undefined : "polite"}
    >
      {copyStatusLabel(status, t)}
    </output>
  );
}

function copyStatusLabel(status: CopyStatusKind | null, t: I18nTranslate): string | null {
  switch (status) {
    case "nameCopied":
      return t("filePreview.copyStatus.nameCopied");
    case "pathCopied":
      return t("filePreview.copyStatus.pathCopied");
    case "clipboardFailed":
      return t("filePreview.copyStatus.clipboardFailed");
    case null:
      return null;
  }
}

function previewHeaderName(
  preview: FilesPreviewResponse | null,
  error: PreviewError | null,
  t: I18nTranslate,
): string {
  if (error?.denied === true) return t("filePreview.hiddenFile");
  if (preview !== null) return preview.name;
  if (error === null) return t("filePreview.headerLoading");
  return error.sessionWait === true
    ? t("filePreview.headerWaiting")
    : t("filePreview.previewUnavailable");
}

function previewLanguageLabel(
  preview: FilesPreviewResponse | null,
  error: PreviewError | null,
  t: I18nTranslate,
): string {
  if (preview !== null) return previewKindLabel(preview, t);
  if (error?.denied === true) return t("filePreview.lang.denied");
  if (error === null) return t("filePreview.lang.loading");
  return error.sessionWait === true ? t("filePreview.lang.waiting") : t("filePreview.lang.error");
}

function refreshStatusLabel(status: PreviewRefreshStatus, t: I18nTranslate): string {
  switch (status) {
    case "refreshing":
      return t("filePreview.refreshStatus.refreshing");
    case "refreshed":
      return t("filePreview.refreshStatus.reloaded");
    case "failed":
      return t("filePreview.refreshStatus.failed");
    case "idle":
      return "";
  }
}

export function previewTokenLines(
  content: string | null,
  name: string,
  shouldHighlight: boolean,
): readonly PreviewLine[] {
  if (content === null) return [];
  if (shouldHighlight) return highlightLines(content, langOf(name));
  return content.split("\n");
}

function canOpenPreviewInEditor(
  preview: FilesPreviewResponse | null,
  onOpenInEditor: FilePreviewProps["onOpenInEditor"],
): boolean {
  return (
    onOpenInEditor !== undefined &&
    preview?.kind === "text" &&
    !preview.truncated &&
    preview.canEdit !== false
  );
}

function highlightedTokenSpans(tokens: readonly Token[]): ReactNode {
  let offset = 0;
  return tokens.map((tok) => {
    const key = `${tok[0]}:${String(offset)}:${tok[1]}`;
    offset += tok[1].length;
    return (
      <span key={key} className={`hl-${tok[0]}`}>
        {tok[1]}
      </span>
    );
  });
}

interface TextFilePreviewProps {
  readonly revealRequestId?: string | undefined;
  readonly parentCorrelationId?: string | undefined;
  readonly revealLineStart?: number | undefined;
  readonly revealLineEnd?: number | undefined;
  readonly preview: Extract<FilesPreviewResponse, { readonly kind: "text" }>;
  readonly shouldHighlight: boolean;
  readonly lines: readonly PreviewLine[];
  readonly visibleLineRows: readonly {
    readonly lineNumber: number;
    readonly tokens: readonly Token[];
  }[];
  readonly hiddenLineCount: number;
  readonly precedingLineCount: number;
  readonly onShowPrevious: () => void;
  readonly onShowMore: () => void;
  readonly t: I18nTranslate;
}

function TextPreviewBanners(
  props: Pick<TextFilePreviewProps, "preview" | "shouldHighlight" | "t">,
): ReactNode {
  return (
    <>
      {props.preview.canEdit === false ? (
        <div className="fpv-banner">{props.t("filePreview.readOnlyBanner")}</div>
      ) : null}
      {props.preview.truncated ? (
        <div className="fpv-banner">
          {props.t("filePreview.truncatedBanner", {
            maxBytes: formatBytes(props.preview.maxBytes),
          })}
        </div>
      ) : null}
      {!props.shouldHighlight ? (
        <div className="fpv-banner">{props.t("filePreview.syntaxHighlightDisabled")}</div>
      ) : null}
    </>
  );
}

function previewRangeLabel(start: number, end: number, partial: boolean, t: I18nTranslate): string {
  if (partial) return t("filePreview.revealedPartialRange", { start, end });
  if (start === end) return t("filePreview.revealedLine", { line: start });
  return t("filePreview.revealedRange", { start, end });
}

function PreviewRevealNotice(
  props: Pick<
    TextFilePreviewProps,
    "revealLineStart" | "revealLineEnd" | "precedingLineCount" | "lines" | "hiddenLineCount" | "t"
  >,
): ReactNode {
  const start = props.revealLineStart;
  if (start === undefined) return null;
  const end = props.revealLineEnd ?? start;
  const shownStart = Math.max(start, props.precedingLineCount + 1);
  const shownEnd = Math.min(end, props.lines.length - props.hiddenLineCount);
  const messages: string[] = [];
  if (shownStart <= shownEnd) {
    const partial = end <= props.lines.length && (shownStart > start || shownEnd < end);
    messages.push(previewRangeLabel(shownStart, shownEnd, partial, props.t));
  }
  if (end > props.lines.length)
    messages.push(
      props.t("filePreview.revealOutsideContent", { line: end, count: props.lines.length }),
    );
  return <output className="fpv-banner">{messages.join(" ")}</output>;
}

function revealSourceRow(section: HTMLElement | null, parentCorrelationId?: string): void {
  const correlationId = newClientCorrelationId();
  const settle = startFilesNavigationEvidence(
    "files source reveal",
    correlationId,
    parentCorrelationId,
  );
  const target = section?.querySelector<HTMLElement>('[aria-current="location"]');
  if (target === undefined || target === null) {
    settle(undefined, "unavailable");
    return;
  }
  try {
    target.scrollIntoView({ block: "center" });
    settle(undefined, "applied");
  } catch (error: unknown) {
    reportClientDiagnostic("[keiko] source reveal failed", {
      correlationId,
      parentCorrelationId,
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    settle(undefined, "failed");
  }
}

function usePreviewSourceReveal(
  props: TextFilePreviewProps,
  sectionRef: RefObject<HTMLElement | null>,
): void {
  const key = JSON.stringify([
    props.preview.root,
    props.preview.path,
    props.revealRequestId,
    props.revealLineStart,
    props.revealLineEnd,
    props.lines.length,
  ]);
  const attempted = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (props.revealLineStart === undefined || attempted.current === key) return;
    if (sectionRef.current === null) return;
    attempted.current = key;
    revealSourceRow(sectionRef.current, props.parentCorrelationId);
  }, [key, props.revealLineStart, props.parentCorrelationId, sectionRef]);
}

function usePreviewLineNavigation(props: TextFilePreviewProps): {
  readonly sectionRef: RefObject<HTMLElement | null>;
  readonly announcement: ReactNode;
  readonly previous: (event: MouseEvent<HTMLButtonElement>) => void;
  readonly more: (event: MouseEvent<HTMLButtonElement>) => void;
} {
  const sectionRef = useRef<HTMLElement>(null);
  const [added, setAdded] = useState({ count: 0, sequence: 0 });
  const show = (previous: boolean, event: MouseEvent<HTMLButtonElement>): void => {
    const remaining = previous ? props.precedingLineCount : props.hiddenLineCount;
    const count = Math.min(PREVIEW_LINE_BATCH, remaining);
    if (count === remaining && document.activeElement === event.currentTarget)
      sectionRef.current?.focus({ preventScroll: true });
    (previous ? props.onShowPrevious : props.onShowMore)();
    setAdded((current) => ({ count, sequence: current.sequence + 1 }));
  };
  return {
    sectionRef,
    announcement: (
      <output className="sr-only" aria-atomic="true">
        {added.count === 0 ? null : (
          <span key={added.sequence}>
            {props.t("filePreview.linesAdded", { count: added.count })}
          </span>
        )}
      </output>
    ),
    previous: (event): void => show(true, event),
    more: (event): void => show(false, event),
  };
}

function PreviewSourceRow({
  row,
  start,
  end,
}: {
  readonly row: TextFilePreviewProps["visibleLineRows"][number];
  readonly start: number | undefined;
  readonly end: number | undefined;
}): ReactNode {
  const selected =
    start !== undefined && row.lineNumber >= start && row.lineNumber <= (end ?? start);
  return (
    <div
      className={selected ? `fpv-line ${styles.cmpReferencedLine}` : "fpv-line"}
      data-source-reference={selected ? "true" : undefined}
      aria-current={row.lineNumber === start ? "location" : undefined}
    >
      <span className={`fpv-num ${selectableTextStyles["cmp-selectable-text-chrome"]}`}>
        {row.lineNumber}
      </span>
      <span className="fpv-src">{highlightedTokenSpans(row.tokens)}</span>
    </div>
  );
}

function PreviewReadingRegion({
  className,
  label,
  children,
  sectionRef,
  selectable = false,
  style,
}: {
  readonly className: string;
  readonly label: string;
  readonly children: ReactNode;
  readonly sectionRef?: RefObject<HTMLElement | null>;
  readonly selectable?: boolean;
  readonly style?: CSSProperties;
}): ReactNode {
  return (
    <section
      ref={sectionRef}
      className={className}
      // Issue #2710: selectable source preserves the native text copy interaction.
      data-text-selectable={selectable ? "true" : undefined}
      // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- WCAG 2.1.1 focusable scroll region
      tabIndex={0}
      aria-label={label}
      data-viewer-scroll=""
      style={style}
    >
      {children}
    </section>
  );
}

function TextFilePreview(props: TextFilePreviewProps): ReactNode {
  const navigation = usePreviewLineNavigation(props);
  usePreviewSourceReveal(props, navigation.sectionRef);
  return (
    <>
      <TextPreviewBanners {...props} />
      <PreviewRevealNotice {...props} />
      {navigation.announcement}
      <PreviewReadingRegion
        sectionRef={navigation.sectionRef}
        className={`fpv-code mono ${selectableTextStyles["cmp-selectable-text"]}`}
        selectable
        label={props.t("filePreview.previewRegionLabel", { name: props.preview.name })}
        style={
          {
            "--fpv-gutter-w": `max(44px, calc(${String(String(props.lines.length).length)}ch + 16px))`,
          } as CSSProperties
        }
      >
        {props.precedingLineCount > 0 ? (
          <button type="button" className="fpv-retry fpv-show-more" onClick={navigation.previous}>
            {props.t("filePreview.showPreviousLines", {
              count: Math.min(PREVIEW_LINE_BATCH, props.precedingLineCount),
            })}
          </button>
        ) : null}
        {props.visibleLineRows.map((row) => (
          <PreviewSourceRow
            key={row.lineNumber}
            row={row}
            start={props.revealLineStart}
            end={props.revealLineEnd}
          />
        ))}
        {props.hiddenLineCount > 0 ? (
          <button type="button" className="fpv-retry fpv-show-more" onClick={navigation.more}>
            {props.t("filePreview.showMoreLines", {
              count: Math.min(PREVIEW_LINE_BATCH, props.hiddenLineCount),
            })}
          </button>
        ) : null}
      </PreviewReadingRegion>
    </>
  );
}

function ImageFilePreview({
  preview,
  t,
}: {
  readonly preview: Extract<FilesPreviewResponse, { readonly kind: "image" }>;
  readonly t: I18nTranslate;
}): ReactNode {
  const locale = useLocale();
  return (
    <PreviewReadingRegion
      className="fpv-image-pane"
      label={t("filePreview.previewRegionLabel", { name: preview.name })}
    >
      <div className="fpv-image-card">
        {/* eslint-disable-next-line @next/next/no-img-element -- local BFF streams a size-capped image preview */}
        <img className="fpv-image" src={preview.url} alt={preview.name} />
      </div>
      <div className="fpv-meta">
        <MetadataRow label={t("filePreview.metadata.type")} value={preview.mime} />
        <MetadataRow
          label={t("filePreview.metadata.size")}
          value={formatBytes(preview.sizeBytes)}
        />
        <MetadataRow
          label={t("filePreview.metadata.modified")}
          value={formatMediumDateTime(preview.modifiedAt, locale)}
        />
      </div>
    </PreviewReadingRegion>
  );
}

function BinaryFilePreview({
  preview,
  t,
}: {
  readonly preview: Extract<FilesPreviewResponse, { readonly kind: "binary" }>;
  readonly t: I18nTranslate;
}): ReactNode {
  const locale = useLocale();
  return (
    <PreviewReadingRegion
      className="fpv-meta-pane"
      label={t("filePreview.previewRegionLabel", { name: preview.name })}
    >
      <div className="fpv-meta-card">
        <FileTypeIcon name={preview.name} />
        <h3>{preview.name}</h3>
        <p>{binaryPreviewMessage(preview, t)}</p>
        <div className="fpv-meta">
          <MetadataRow label={t("filePreview.metadata.type")} value={preview.mime} />
          <MetadataRow
            label={t("filePreview.metadata.extension")}
            value={preview.extension ?? t("filePreview.metadata.extensionNone")}
          />
          <MetadataRow
            label={t("filePreview.metadata.size")}
            value={formatBytes(preview.sizeBytes)}
          />
          <MetadataRow
            label={t("filePreview.metadata.modified")}
            value={formatMediumDateTime(preview.modifiedAt, locale)}
          />
        </div>
      </div>
    </PreviewReadingRegion>
  );
}

interface PreviewKindContentProps {
  readonly revealRequestId?: string | undefined;
  readonly parentCorrelationId?: string | undefined;
  readonly revealLineStart?: number | undefined;
  readonly revealLineEnd?: number | undefined;
  readonly preview: FilesPreviewResponse | null;
  readonly shouldHighlight: boolean;
  readonly lines: readonly PreviewLine[];
  readonly visibleLineRows: readonly {
    readonly lineNumber: number;
    readonly tokens: readonly Token[];
  }[];
  readonly hiddenLineCount: number;
  readonly precedingLineCount: number;
  readonly onShowPrevious: () => void;
  readonly onShowMore: () => void;
  readonly t: I18nTranslate;
}

function PreviewKindContent(props: PreviewKindContentProps): ReactNode {
  if (props.preview === null) return null;
  switch (props.preview.kind) {
    case "text":
      return <TextFilePreview {...props} preview={props.preview} />;
    case "image":
      return <ImageFilePreview preview={props.preview} t={props.t} />;
    case "binary":
      return <BinaryFilePreview preview={props.preview} t={props.t} />;
  }
}

interface PreviewLineWindow {
  readonly start: number;
  readonly end: number;
}

function normalizedPreviewReveal(
  start?: number,
  end?: number,
): { start: number; end: number } | undefined {
  if (start === undefined || !Number.isSafeInteger(start) || start < 1) return undefined;
  const validEnd = end !== undefined && Number.isSafeInteger(end) && end >= start;
  return { start, end: validEnd ? end : start };
}

function initialPreviewLineWindow(lineCount: number, revealLineStart?: number): PreviewLineWindow {
  const start =
    revealLineStart === undefined
      ? 0
      : Math.max(0, Math.min(lineCount - 1, revealLineStart - 1) - 5);
  return { start, end: Math.min(lineCount, start + PREVIEW_LINE_BATCH) };
}

function clampPreviewLineWindow(window: PreviewLineWindow, lineCount: number): PreviewLineWindow {
  const start = Math.min(window.start, Math.max(0, lineCount - 1));
  return { start, end: Math.max(start, Math.min(lineCount, window.end)) };
}

function validatedPreview(
  response: FilesPreviewResponse,
  root: string,
  path: string,
): FilesPreviewResponse {
  if (response.root !== root || response.path !== path)
    throw new ApiError("BAD_RESPONSE", "File preview target mismatch.", 502);
  if (response.kind !== "text") return response;
  if (
    typeof response.content !== "string" ||
    typeof response.truncated !== "boolean" ||
    (response.canEdit !== undefined && typeof response.canEdit !== "boolean")
  )
    throw new ApiError("BAD_RESPONSE", "Invalid file preview content.", 502);
  return response;
}

function previewFailureInvalidatesResponse(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.code === "DENIED" || error.code === "STALE_SESSION" || error.code === "BAD_RESPONSE")
  );
}

function updateManualRefreshStatus(
  manual: boolean,
  status: PreviewRefreshStatus,
  setStatus: (status: PreviewRefreshStatus) => void,
): void {
  if (manual) setStatus(status);
}

function PreviewFailure({
  error,
  onRetry,
  t,
}: {
  readonly error: PreviewError | null;
  readonly onRetry: () => void;
  readonly t: I18nTranslate;
}): ReactNode {
  if (error === null) return null;
  if (error.sessionWait === true) return <BrowserSessionWait holds />;
  return (
    <div className="fpv-state fpv-error" role="alert">
      <span>{error.denied ? deniedPreviewMessage(t) : t("filePreview.error.unreadable")}</span>
      {/* Denied is a deliberate safety invariant, not a transient failure — no Retry. */}
      {!error.denied ? (
        <>
          <button type="button" className="fpv-retry" onClick={onRetry}>
            {t("filePreview.retry")}
          </button>
          <SupportReportButton correlationId={error.correlationId} />
        </>
      ) : null}
    </div>
  );
}

/** What both frames of a preview show around its content. */
interface PreviewChrome {
  readonly t: I18nTranslate;
  /** The name the file icon is chosen by; empty while nothing may be shown. */
  readonly fileName: string;
  readonly headerName: string;
  readonly meta: string;
  readonly canCopy: boolean;
  readonly copyStatus: CopyStatusKind | null;
  readonly loading: boolean;
  readonly refreshStatus: PreviewRefreshStatus;
  readonly refreshStatusText: string;
  readonly onCopy: (target: MetadataCopyTarget) => void;
  readonly onRefresh: () => void;
  readonly onOpenInEditor: (() => void) | undefined;
  readonly onClose: () => void;
}

function RefreshStatusOutput({ chrome }: { readonly chrome: PreviewChrome }): ReactNode {
  if (chrome.refreshStatusText.length === 0) return null;
  return (
    <output className="fpv-status mono" data-state={chrome.refreshStatus} aria-live="polite">
      {chrome.refreshStatusText}
    </output>
  );
}

// The Files window's frame: the standard viewer above the whole workspace.
function ViewerPreviewFrame({
  chrome,
  children,
  returnFocusFallback,
}: {
  readonly chrome: PreviewChrome;
  readonly children: ReactNode;
  readonly returnFocusFallback: FilePreviewProps["returnFocusFallback"];
}): ReactNode {
  const { t } = chrome;
  return (
    <ViewerDialog
      title={chrome.headerName}
      icon={<FileTypeIcon name={chrome.fileName} />}
      meta={
        <>
          <span>{chrome.meta}</span>
          <RefreshStatusOutput chrome={chrome} />
          <CopyStatusOutput status={chrome.copyStatus} t={t} />
        </>
      }
      actions={
        <ViewerPreviewActions
          canCopy={chrome.canCopy}
          onCopyPath={(): void => {
            chrome.onCopy("path");
          }}
          loading={chrome.loading}
          refreshStatus={chrome.refreshStatus}
          onRefresh={chrome.onRefresh}
          onOpenInEditor={chrome.onOpenInEditor}
          t={t}
        />
      }
      closeLabel={t("filePreview.closePreview")}
      onClose={chrome.onClose}
      returnFocusFallback={returnFocusFallback}
      testId="file-preview-viewer"
    >
      {children}
    </ViewerDialog>
  );
}

function PanelCopyActions({ chrome }: { readonly chrome: PreviewChrome }): ReactNode {
  const { t } = chrome;
  if (!chrome.canCopy) return null;
  return (
    <>
      <button
        className="fpv-back fpv-copy"
        type="button"
        onClick={() => chrome.onCopy("name")}
        title={t("filePreview.copyFileName")}
        aria-label={t("filePreview.copyFileName")}
      >
        <CopyIcon size={13} />
      </button>
      <button
        className="fpv-back fpv-copy"
        type="button"
        onClick={() => chrome.onCopy("path")}
        title={t("filePreview.copyFilePath")}
        aria-label={t("filePreview.copyFilePath")}
      >
        <CopyIcon size={13} />
      </button>
    </>
  );
}

function PanelTrailingActions({ chrome }: { readonly chrome: PreviewChrome }): ReactNode {
  const { t } = chrome;
  const refreshLabel = chrome.loading ? t("filePreview.refreshing") : t("filePreview.refresh");
  return (
    <>
      <CopyStatusOutput status={chrome.copyStatus} t={t} />
      <button
        className="fpv-back fpv-refresh"
        type="button"
        onClick={chrome.onRefresh}
        disabled={chrome.loading}
        data-state={chrome.refreshStatus}
        title={refreshLabel}
        aria-label={refreshLabel}
      >
        <ResetIcon size={14} />
      </button>
      <RefreshStatusOutput chrome={chrome} />
      {chrome.onOpenInEditor === undefined ? null : (
        <button
          className="fpv-back"
          type="button"
          onClick={chrome.onOpenInEditor}
          title={t("filePreview.openInEditor")}
          aria-label={t("filePreview.openInEditor")}
        >
          <EditorIcon size={15} />
        </button>
      )}
      <button
        className="fpv-back"
        type="button"
        onClick={chrome.onClose}
        title={t("filePreview.closePreview")}
        aria-label={t("filePreview.closePreview")}
      >
        <CloseIcon size={15} />
      </button>
    </>
  );
}

// The Editor's frame: the preview fills the surface it is placed in, under a compact bar.
function PanelPreviewFrame({
  chrome,
  backRef,
  onKeyDown,
  children,
}: {
  readonly chrome: PreviewChrome;
  readonly backRef: RefObject<HTMLButtonElement | null>;
  readonly onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  readonly children: ReactNode;
}): ReactNode {
  const { t } = chrome;
  return (
    // The keydown listener is a keyboard shortcut for the Back/Close buttons inside this
    // container, not a standalone interaction — static-element-interactions does not apply.
    // eslint-disable-next-line jsx-a11y/no-static-element-interactions
    <div className="fpv" onKeyDown={onKeyDown}>
      <div className="fpv-bar">
        <button
          className="fpv-back"
          type="button"
          ref={backRef}
          onClick={chrome.onClose}
          title={t("filePreview.backToFiles")}
          aria-label={t("filePreview.backToFiles")}
        >
          <BackIcon size={15} />
        </button>
        <FileTypeIcon name={chrome.fileName} />
        <span className="fpv-name" title={chrome.headerName}>
          {chrome.headerName}
        </span>
        <PanelCopyActions chrome={chrome} />
        <span className="fpv-lang mono">{chrome.meta}</span>
        <span className="spacer" />
        <PanelTrailingActions chrome={chrome} />
      </div>
      {children}
    </div>
  );
}

export function FilePreview({
  root,
  path,
  onClose,
  returnFocusFallback,
  onOpenInEditor,
  revealLineStart,
  revealLineEnd,
  revealRequestId,
  parentCorrelationId,
  variant = "panel",
}: FilePreviewProps): ReactNode {
  const t = useTranslate();
  const [preview, setPreview] = useState<FilesPreviewResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<PreviewError | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [refreshStatus, setRefreshStatus] = useState<PreviewRefreshStatus>("idle");
  const [copyStatus, setCopyStatus] = useState<CopyStatusKind | null>(null);
  const [editorOpenRefused, setEditorOpenRefused] = useState(false);
  const backRef = useRef<HTMLButtonElement | null>(null);
  const loadTargetRef = useRef<{ readonly root: string; readonly path: string } | null>(null);

  // Focus management (WCAG 2.4.3): opening the preview unmounts the focused tree row, which
  // would drop focus onto document.body. Move it onto the Back button so keyboard and
  // screen-reader users land at the top of the new surface. preventScroll keeps the window
  // from jumping while the preview lays out.
  useEffect(() => {
    backRef.current?.focus({ preventScroll: true });
  }, []);

  // Escape closes the preview (shortcut for Back/Close). Scoped to the preview container and
  // stopped from propagating so global window shortcuts never double-handle it.
  const onPreviewKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== "Escape") return;
    event.stopPropagation();
    onClose();
  };

  const [sessionAttempt, setSessionAttempt] = useState(0);
  const noteSessionRefusal = useAskAgainOnSessionReturn(() => {
    setSessionAttempt((attempt) => attempt + 1);
  });

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    const previousTarget = loadTargetRef.current;
    const targetChanged = previousTarget?.root !== root || previousTarget.path !== path;
    const isManualRefresh = previousTarget !== null && !targetChanged && refreshKey > 0;
    loadTargetRef.current = { root, path };

    setLoading(true);
    setError(null);
    setRefreshStatus(isManualRefresh ? "refreshing" : "idle");
    if (!isManualRefresh) setPreview(null);
    if (targetChanged) setEditorOpenRefused(false);

    const correlationId = newClientCorrelationId();
    const settle = startFilesNavigationEvidence(
      "files source preview",
      correlationId,
      parentCorrelationId,
    );
    void fetchFilesPreview(root, path, correlationId, controller.signal)
      .then((response) => {
        if (cancelled) return;
        const selected = validatedPreview(response, root, path);
        settle(selected, "applied");
        setPreview(selected);
        updateManualRefreshStatus(isManualRefresh, "refreshed", setRefreshStatus);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        settle(undefined, "failed");
        noteSessionRefusal(err);
        if (previewFailureInvalidatesResponse(err)) setPreview(null);
        const failure = classifyError(err, correlationId);
        setError(failure);
        // A refresh that waits for a connected browser did not fail: the card in the body says so.
        const status = failure.sessionWait === true ? "idle" : "failed";
        updateManualRefreshStatus(isManualRefresh, status, setRefreshStatus);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
      settle(undefined, "cancelled");
    };
  }, [path, root, refreshKey, parentCorrelationId, sessionAttempt, noteSessionRefusal]);

  useEffect(() => {
    if (refreshStatus !== "refreshed") return undefined;
    const timer = window.setTimeout(() => setRefreshStatus("idle"), 2400);
    return () => window.clearTimeout(timer);
  }, [refreshStatus]);

  const refreshPreview = (): void => setRefreshKey((key) => key + 1);
  const copyMetadata = (target: MetadataCopyTarget): void => {
    if (preview === null) return;
    const value = target === "name" ? preview.name : fullPreviewPath(preview.root, preview.path);
    setCopyStatus(null);
    void copyTextToClipboard(value, { restoreFocus: false }).then(
      () => setCopyStatus(target === "name" ? "nameCopied" : "pathCopied"),
      () => setCopyStatus("clipboardFailed"),
    );
  };

  const activePreview = preview?.root === root && preview.path === path ? preview : null;
  const denied = error?.denied === true;
  const lang = previewLanguageLabel(activePreview, error, t);
  const headerName = previewHeaderName(activePreview, error, t);
  const shouldHighlight =
    activePreview?.kind === "text" && activePreview.content.length <= MAX_HIGHLIGHT_BYTES;
  const canOpenInEditor = canOpenPreviewInEditor(activePreview, onOpenInEditor);
  const refreshStatusText = refreshStatusLabel(refreshStatus, t);
  const previewText = activePreview?.kind === "text" ? activePreview.content : null;
  const lines: readonly PreviewLine[] = useMemo(
    () => previewTokenLines(previewText, headerName, shouldHighlight),
    [previewText, headerName, shouldHighlight],
  );

  const reveal = normalizedPreviewReveal(revealLineStart, revealLineEnd);
  // A response object is not a navigation: refreshing the current file preserves expansion.
  const lineWindowKey = JSON.stringify([root, path, reveal?.start, revealRequestId]);
  const [expandedWindow, setExpandedWindow] = useState<{
    readonly key: string;
    readonly window: PreviewLineWindow;
  } | null>(null);
  const requestedWindow =
    expandedWindow?.key === lineWindowKey
      ? expandedWindow.window
      : initialPreviewLineWindow(lines.length, reveal?.start);
  const lineWindow = clampPreviewLineWindow(requestedWindow, lines.length);
  const visibleLines = useMemo(
    () => lines.slice(lineWindow.start, lineWindow.end),
    [lines, lineWindow.start, lineWindow.end],
  );
  const visibleLineRows = useMemo(
    () =>
      visibleLines.map((line, index): { lineNumber: number; tokens: readonly Token[] } => ({
        lineNumber: lineWindow.start + index + 1,
        tokens: typeof line === "string" ? [["id", line]] : line,
      })),
    [visibleLines, lineWindow.start],
  );
  const hiddenLineCount = Math.max(0, lines.length - lineWindow.end);
  const showMoreLines = (): void =>
    setExpandedWindow({
      key: lineWindowKey,
      window: { ...lineWindow, end: Math.min(lines.length, lineWindow.end + PREVIEW_LINE_BATCH) },
    });
  const showPreviousLines = (): void =>
    setExpandedWindow({
      key: lineWindowKey,
      window: { ...lineWindow, start: Math.max(0, lineWindow.start - PREVIEW_LINE_BATCH) },
    });

  const body = (
    <>
      {loading && activePreview === null ? (
        <output className="fpv-state" style={NATIVE_BLOCK_STYLE}>
          {t("filePreview.loadingState")}
        </output>
      ) : null}
      <PreviewFailure error={error} onRetry={refreshPreview} t={t} />
      {editorOpenRefused && activePreview !== null ? (
        <p className="fpv-state fpv-error" role="alert">
          {t("filePreview.editorOpenRefused")}
        </p>
      ) : null}

      <PreviewKindContent
        preview={activePreview}
        shouldHighlight={shouldHighlight}
        revealLineStart={reveal?.start}
        revealLineEnd={reveal?.end}
        revealRequestId={revealRequestId}
        parentCorrelationId={parentCorrelationId}
        lines={lines}
        visibleLineRows={visibleLineRows}
        hiddenLineCount={hiddenLineCount}
        precedingLineCount={lineWindow.start}
        onShowPrevious={showPreviousLines}
        onShowMore={showMoreLines}
        t={t}
      />
    </>
  );

  const chrome: PreviewChrome = {
    t,
    fileName: denied || activePreview === null ? "" : activePreview.name,
    headerName,
    meta: variant === "viewer" ? viewerMeta(activePreview, lang) : lang,
    canCopy: activePreview !== null,
    copyStatus,
    loading,
    refreshStatus,
    refreshStatusText,
    onCopy: copyMetadata,
    onRefresh: refreshPreview,
    onOpenInEditor: canOpenInEditor
      ? (): void => {
          const result = onOpenInEditor?.(root, path);
          const refused = result?.ok === false;
          setEditorOpenRefused(refused);
          if (refused) {
            reportClientDiagnostic("Files preview Editor handoff refused.", {
              correlationId: newClientCorrelationId(),
              errorKind: "unavailable",
            });
          }
        }
      : undefined,
    onClose,
  };
  return variant === "viewer" ? (
    <ViewerPreviewFrame chrome={chrome} returnFocusFallback={returnFocusFallback}>
      {body}
    </ViewerPreviewFrame>
  ) : (
    <PanelPreviewFrame chrome={chrome} backRef={backRef} onKeyDown={onPreviewKeyDown}>
      {body}
    </PanelPreviewFrame>
  );
}

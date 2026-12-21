"use client";

// Figma Snapshot Workspace window (Epic #750, Issue #756).
//
// Surface: paste a board link → trigger a server-side snapshot-build → view the captured
// screens (IR summary + metadata) → surface the reduction ("N screens from M detected") →
// re-snapshot on demand. The window stores the resulting snapshotRunId in its cfg so a
// connected QI hub can read it via the relationship edge.
//
// Security invariant: the PAT is resolved server-side only. The board link travels to the BFF;
// the BFF resolves the token from vault/config/env, builds the snapshot, and returns a
// token-free summary. This component NEVER holds or transmits the PAT.
//
// No page route — this is a Workspace window only (consistent with the QI hub architecture).
//
// Accessibility:
//   - <form> with a <label> for the board-link input (id association).
//   - Progress and error states live in an aria-live="polite" region.
//   - The trigger button carries aria-busy during the build.
//   - Screen gallery items are <article> elements with a visible heading.
//   - Re-snapshot button has an explicit aria-label.
//   - Focus-visible is delegated to the design system (outline tokens).
//   - All interactive targets are ≥ 24 × 24 px (WCAG 2.5.8).

import { useLocale } from "@/lib/i18n";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type CSSProperties,
  type DragEvent,
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import Image from "next/image";
import { parseFigmaSnapshotLink } from "@oscharko-dev/keiko-contracts/runtime/figma-url";
import { Icons } from "../../Icons";
import { helpTarget } from "../../help/helpTarget";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { correlationIdOf } from "@/lib/client-error-summary";
import { formatBytes, formatDate } from "@/lib/format";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
} from "@/lib/optional-widget-i18n";
import {
  triggerFigmaSnapshot,
  loadFigmaSnapshotSummary,
  loadFigmaSnapshotScreenJson,
  listFigmaSnapshots,
  updateFigmaSnapshotMetadata,
  deleteFigmaSnapshot,
  figmaSnapshotScreenImageUrl,
  generateFigmaCode,
  revokeFigmaToken,
} from "@/lib/figma-snapshot-api";
import type {
  FigmaSnapshotSummary,
  FigmaSnapshotListEntry,
  FigmaSnapshotScreenJsonResponse,
  FigmaCodegenResponse,
  FigmaRevokeTokenResult,
  DeleteFigmaSnapshotResult,
  FigmaSnapshotManagementSummary,
} from "@/lib/figma-snapshot-api";
import {
  FIGMA_VIEW_DRAG_TYPE,
  FIGMA_VIEW_DROP_EVENT,
  serializeFigmaViewDrag,
  type FigmaViewDragPayload,
  type FigmaViewDropDetail,
} from "../../figma-view-drag";
import {
  FIGMA_JSON_DRAG_TYPE,
  FIGMA_JSON_DROP_EVENT,
  serializeFigmaJsonDrag,
  type FigmaJsonDragPayload,
  type FigmaJsonDropDetail,
} from "../../figma-json-drag";
import {
  FIGMA_IMAGE_DRAG_TYPE,
  FIGMA_IMAGE_DROP_EVENT,
  serializeFigmaImageDrag,
  type FigmaImageDragPayload,
  type FigmaImageDropDetail,
} from "../../figma-image-drag";
import { JsonSyntaxBlock, jsonTextByteLength } from "./JsonSyntaxBlock";
import { NATIVE_BLOCK_STYLE, NATIVE_LIST_STYLE } from "../../native-element-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const LayersIcon = Icons.layers;
const EditIcon = Icons.edit;
const InfoIcon = Icons.info;
const TrashIcon = Icons.trash;

type CurrentRef<T> = { current: T };
type FormSubmitEvent = { preventDefault: () => void };

// ─── Helpers ──────────────────────────────────────────────────────────────────

const INITIAL_GALLERY_LIMIT = 24;
const EMPTY_SELECTED_SCREEN_IDS: readonly string[] = [];
const JSON_DRAG_THRESHOLD_PX = 6;
const JSON_DRAG_BUTTON_STYLE = {
  appearance: "none",
  border: 0,
  background: "transparent",
  padding: 0,
  color: "inherit",
  font: "inherit",
  textAlign: "left",
} satisfies CSSProperties;

function boardLinkFromSnapshot(snapshot: {
  readonly fileKey: string;
  readonly nodeId: string;
  readonly version?: string | undefined;
}): string {
  const url = new URL(`https://www.figma.com/design/${encodeURIComponent(snapshot.fileKey)}/board`);
  url.searchParams.set("node-id", snapshot.nodeId);
  if (snapshot.version !== undefined && snapshot.version.length > 0) {
    url.searchParams.set("version", snapshot.version);
  }
  return url.toString();
}

function snapshotDisplayName(
  snapshot: {
    readonly displayName?: string | undefined;
    readonly fetchedAt: string;
  },
  t: OptionalWidgetTranslate,
  locale: string,
): string {
  return (
    snapshot.displayName ??
    t("figmaSnapshotWindow.snapshot.defaultName", { date: formatDate(snapshot.fetchedAt, locale) })
  );
}

function snapshotVersionLabel(version: string | undefined, t: OptionalWidgetTranslate): string {
  return version === undefined || version.length === 0
    ? t("figmaSnapshotWindow.version.latest")
    : version;
}

function shortIntegrityHash(hash: string): string {
  return hash.length <= 16 ? hash : `${hash.slice(0, 12)}…`;
}

function snapshotManagement(snapshot: {
  readonly management?: FigmaSnapshotManagementSummary | undefined;
}): FigmaSnapshotManagementSummary {
  return snapshot.management ?? {};
}

function listEntryWithSummaryManagement(
  entry: FigmaSnapshotListEntry,
  summary: FigmaSnapshotSummary,
): FigmaSnapshotListEntry {
  return {
    runId: entry.runId,
    ...(summary.displayName !== undefined ? { displayName: summary.displayName } : {}),
    management: snapshotManagement(summary),
    fileKey: entry.fileKey,
    nodeId: entry.nodeId,
    version: entry.version,
    fetchedAt: entry.fetchedAt,
    screenCount: entry.screenCount,
    skippedCount: entry.skippedCount,
    ...(entry.structuralOnlyCount !== undefined
      ? { structuralOnlyCount: entry.structuralOnlyCount }
      : {}),
    reductionHint: entry.reductionHint,
    integrityHash: entry.integrityHash,
  };
}

interface SnapshotErrorNotice {
  readonly title: string;
  readonly detail: string;
  readonly status?: string | undefined;
  readonly remediation?: string | undefined;
  readonly assertive?: boolean | undefined;
  // Issue #1399: PAT/credential failures the operator can resolve by opening the Figma access-token
  // settings. When true, the error card offers a click-through to that configuration.
  readonly tokenConfig?: boolean | undefined;
}

interface DetachedBuild {
  readonly link: string;
  readonly isResnapshot: boolean;
}

type SnapshotDashboardTab = "board" | "recent";

function reportSnapshotFailure(
  stage:
    | "rename"
    | "deletion"
    | "history load"
    | "stored snapshot load"
    | "code generation"
    | "screen JSON load"
    | "stored token removal",
  error: unknown,
): void {
  reportClientDiagnostic(`[keiko] Figma snapshot ${stage} failed.`, {
    correlationId: correlationIdOf(error),
  });
}

// ── Fix #8: full external-dependency error taxonomy (including new codes from the
// parallel agent landing FIGMA_NETWORK_UNREACHABLE / FIGMA_EGRESS_TIMEOUT /
// FIGMA_EGRESS_FAILED / FIGMA_PROXY_AUTH_REQUIRED / FIGMA_PROXY_BLOCKED_BY_POLICY).
// FIGMA_UPSTREAM_UNAVAILABLE is intentionally NOT in this set (fix #4 below).
const FIGMA_PROXY_ERRORS: ReadonlySet<string> = new Set([
  "FIGMA_PROXY_EGRESS_FAILED",
  "FIGMA_PROXY_UNREACHABLE",
  "FIGMA_PROXY_AUTH_REQUIRED",
  "FIGMA_PROXY_BLOCKED_BY_POLICY",
]);

const FIGMA_CA_ERRORS: ReadonlySet<string> = new Set(["FIGMA_TLS_CA_FAILURE"]);

// Direct network/timeout errors — no proxy involvement.
const FIGMA_NETWORK_ERRORS: ReadonlySet<string> = new Set([
  "FIGMA_NETWORK_UNREACHABLE",
  "FIGMA_EGRESS_TIMEOUT",
  "FIGMA_EGRESS_FAILED",
]);

// Issue #1399: PAT/credential failures the operator resolves by setting or rotating the Figma
// access token in Settings. FIGMA_CONSENT_REQUIRED is excluded — it is answered by the in-form
// read-only acknowledgement checkbox, not the token configuration.
const FIGMA_PAT_ERRORS: ReadonlySet<string> = new Set([
  "FIGMA_TOKEN_MISSING",
  "FIGMA_TOKEN_INVALID",
  "FIGMA_TOKEN_EXPIRED",
  "FIGMA_TOKEN_REVOKED",
  "FIGMA_INSUFFICIENT_SCOPE",
]);

function formatSnapshotError(err: unknown, t: OptionalWidgetTranslate): SnapshotErrorNotice {
  if (err instanceof ApiError) {
    if (err.code === "FIGMA_SOURCE_CHANGED") {
      return {
        title: t("figmaSnapshotWindow.error.generic.title"),
        detail: t("figmaSnapshotWindow.error.sourceChanged"),
      };
    }
    // Issue #1399: surface PAT/credential problems as an actionable alert that links straight to
    // the Figma access-token settings, so the operator does not have to hunt for the setting.
    if (FIGMA_PAT_ERRORS.has(err.code)) {
      return {
        title: t("figmaSnapshotWindow.error.tokenAttention.title"),
        detail: `${err.code}: ${err.message}`,
        status: `HTTP ${err.status.toString()}`,
        remediation: t("figmaSnapshotWindow.error.tokenAttention.remediation"),
        assertive: true,
        tokenConfig: true,
      };
    }
    // Fix #4: FIGMA_UPSTREAM_UNAVAILABLE is a plain Figma outage — not a proxy/CA issue.
    if (err.code === "FIGMA_UPSTREAM_UNAVAILABLE") {
      return {
        title: t("figmaSnapshotWindow.error.upstreamUnavailable.title"),
        detail: `${err.code}: ${err.message}`,
        status: `HTTP ${err.status.toString()}`,
        remediation: t("figmaSnapshotWindow.error.upstreamUnavailable.remediation"),
        assertive: true,
      };
    }
    if (FIGMA_PROXY_ERRORS.has(err.code)) {
      return {
        title: t("figmaSnapshotWindow.error.egressBlocked.title"),
        detail: `${err.code}: ${err.message}`,
        status: `HTTP ${err.status.toString()}`,
        remediation: t("figmaSnapshotWindow.error.egressBlocked.proxyRemediation"),
        assertive: true,
      };
    }
    if (FIGMA_CA_ERRORS.has(err.code)) {
      return {
        title: t("figmaSnapshotWindow.error.egressBlocked.title"),
        detail: `${err.code}: ${err.message}`,
        status: `HTTP ${err.status.toString()}`,
        remediation: t("figmaSnapshotWindow.error.egressBlocked.caRemediation"),
        assertive: true,
      };
    }
    if (FIGMA_NETWORK_ERRORS.has(err.code)) {
      return {
        title: t("figmaSnapshotWindow.error.egressBlocked.title"),
        detail: `${err.code}: ${err.message}`,
        status: `HTTP ${err.status.toString()}`,
        remediation: t("figmaSnapshotWindow.error.egressBlocked.networkRemediation"),
        assertive: true,
      };
    }
    return {
      title: t("figmaSnapshotWindow.error.generic.title"),
      detail: err.message,
    };
  }
  if (err instanceof Error) {
    return { title: t("figmaSnapshotWindow.error.generic.title"), detail: err.message };
  }
  return {
    title: t("figmaSnapshotWindow.error.generic.title"),
    detail: t("figmaSnapshotWindow.error.generic.unknownDetail"),
  };
}

function formatError(err: unknown, t: OptionalWidgetTranslate): string {
  const notice = formatSnapshotError(err, t);
  return notice.status === undefined ? notice.detail : `${notice.detail} (${notice.status})`;
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${String(hours)}h ${String(minutes)}m ${String(seconds)}s`;
  if (minutes > 0) return `${String(minutes)}m ${String(seconds)}s`;
  return `${String(seconds)}s`;
}

function screenCardSizeLabel(
  imageByteLength: number | undefined,
  structuralReason: string | undefined,
  t: OptionalWidgetTranslate,
): string {
  if (imageByteLength !== undefined) return formatBytes(imageByteLength);
  if (structuralReason !== undefined) {
    return t("figmaSnapshotWindow.screenCard.structuralIrOnlyWithReason", {
      reason: structuralReason,
    });
  }
  return t("figmaSnapshotWindow.screenCard.structuralIrOnly");
}

function viewSourcePreviewLabel(
  imageByteLength: number | undefined,
  structuralReason: string | undefined,
  t: OptionalWidgetTranslate,
): string {
  if (imageByteLength !== undefined) return formatBytes(imageByteLength);
  if (structuralReason !== undefined) {
    return t("figmaSnapshotWindow.viewSource.structuralIrWithReason", {
      reason: structuralReason,
    });
  }
  return t("figmaSnapshotWindow.viewSource.structuralIrLabel");
}

function galleryAriaLabel({
  displayedCount,
  isScreenScopedSource,
  totalCount,
  t,
}: {
  readonly displayedCount: number;
  readonly isScreenScopedSource: boolean;
  readonly totalCount: number;
  readonly t: OptionalWidgetTranslate;
}): string {
  if (isScreenScopedSource) {
    return displayedCount === 1
      ? t("figmaSnapshotWindow.gallery.selectedScreenSingular", { count: displayedCount })
      : t("figmaSnapshotWindow.gallery.selectedScreenPlural", { count: displayedCount });
  }
  return totalCount === 1
    ? t("figmaSnapshotWindow.gallery.capturedScreenSingular", { count: totalCount })
    : t("figmaSnapshotWindow.gallery.capturedScreenPlural", { count: totalCount });
}

// ─── Sub-components ────────────────────────────────────────────────────────────

interface ScreenCardProps {
  readonly index: number;
  readonly screenId: string;
  readonly name: string;
  readonly irSummary: string;
  readonly imageSrc?: string | undefined;
  readonly imageByteLength?: number | undefined;
  readonly structuralReason?: string | undefined;
  readonly onAddSource?: (() => void) | undefined;
  readonly isSourceSelected?: boolean | undefined;
  readonly dragPayload?: FigmaViewDragPayload | undefined;
}

function isWorkspaceDropTarget(clientX: number, clientY: number): boolean {
  const target = document.elementFromPoint(clientX, clientY);
  if (!(target instanceof Element)) return false;
  return target.closest("main.workspace") !== null && target.closest(".window") === null;
}

function dispatchFigmaViewDrop(
  payload: FigmaViewDragPayload,
  event: { readonly clientX: number; readonly clientY: number },
): void {
  const detail: FigmaViewDropDetail = {
    payload,
    clientX: event.clientX,
    clientY: event.clientY,
  };
  window.dispatchEvent(new CustomEvent(FIGMA_VIEW_DROP_EVENT, { detail }));
}

function dispatchFigmaJsonDrop(
  payload: FigmaJsonDragPayload,
  event: { readonly clientX: number; readonly clientY: number },
): void {
  const detail: FigmaJsonDropDetail = {
    payload,
    clientX: event.clientX,
    clientY: event.clientY,
  };
  window.dispatchEvent(new CustomEvent(FIGMA_JSON_DROP_EVENT, { detail }));
}

function dispatchFigmaImageDrop(
  payload: FigmaImageDragPayload,
  event: { readonly clientX: number; readonly clientY: number },
): void {
  const detail: FigmaImageDropDetail = {
    payload,
    clientX: event.clientX,
    clientY: event.clientY,
  };
  window.dispatchEvent(new CustomEvent(FIGMA_IMAGE_DROP_EVENT, { detail }));
}

function ScreenCard({
  index,
  screenId,
  name,
  irSummary,
  imageSrc,
  imageByteLength,
  structuralReason,
  onAddSource,
  isSourceSelected = false,
  dragPayload,
}: ScreenCardProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const pointerDragRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
  } | null>(null);
  const suppressNextMouseDropRef = useRef(false);
  const suppressNextClickRef = useRef(false);
  const mouseDragCleanupRef = useRef<(() => void) | null>(null);
  const canDrag = dragPayload !== undefined && onAddSource !== undefined && !isSourceSelected;
  useEffect(
    () => () => {
      mouseDragCleanupRef.current?.();
      mouseDragCleanupRef.current = null;
    },
    [],
  );
  const previewLabel = isSourceSelected
    ? t("figmaSnapshotWindow.screenCard.previewAlreadyActive", { name })
    : t("figmaSnapshotWindow.screenCard.previewAddHint", { name });
  const handleAddClick = (event: MouseEvent<HTMLElement>): void => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onAddSource?.();
  };
  const onDragStart = (event: DragEvent<HTMLElement>): void => {
    if (!canDrag) return;
    event.dataTransfer.effectAllowed = "copy";
    event.dataTransfer.setData(FIGMA_VIEW_DRAG_TYPE, serializeFigmaViewDrag(dragPayload));
    event.dataTransfer.setData("text/plain", name);
  };
  const onDragEnd = (event: DragEvent<HTMLElement>): void => {
    if (!canDrag) return;
    if (isWorkspaceDropTarget(event.clientX, event.clientY)) {
      dispatchFigmaViewDrop(dragPayload, event);
    }
  };
  const handlePointerDown = (event: PointerEvent<HTMLElement>): void => {
    if (!canDrag || event.button !== 0) return;
    suppressNextMouseDropRef.current = false;
    pointerDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const handlePointerMove = (event: PointerEvent<HTMLElement>): void => {
    const session = pointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    const moved = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (moved >= JSON_DRAG_THRESHOLD_PX) event.preventDefault();
  };
  const handlePointerUp = (event: PointerEvent<HTMLElement>): void => {
    const session = pointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    pointerDragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    const moved = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (moved >= JSON_DRAG_THRESHOLD_PX) suppressNextMouseDropRef.current = true;
    if (
      moved >= JSON_DRAG_THRESHOLD_PX &&
      dragPayload !== undefined &&
      isWorkspaceDropTarget(event.clientX, event.clientY)
    ) {
      event.preventDefault();
      suppressNextClickRef.current = true;
      dispatchFigmaViewDrop(dragPayload, event);
    }
  };
  const handlePointerCancel = (event: PointerEvent<HTMLElement>): void => {
    const session = pointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    pointerDragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const handleMouseDown = (event: MouseEvent<HTMLElement>): void => {
    if (!canDrag || event.button !== 0 || dragPayload === undefined) return;
    const payload = dragPayload;
    mouseDragCleanupRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    function handleMove(moveEvent: globalThis.MouseEvent): void {
      const moved = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
      if (moved >= JSON_DRAG_THRESHOLD_PX) moveEvent.preventDefault();
    }
    function cleanup(): void {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      if (mouseDragCleanupRef.current === cleanup) mouseDragCleanupRef.current = null;
    }
    function handleUp(upEvent: globalThis.MouseEvent): void {
      cleanup();
      if (suppressNextMouseDropRef.current) {
        suppressNextMouseDropRef.current = false;
        return;
      }
      const moved = Math.hypot(upEvent.clientX - startX, upEvent.clientY - startY);
      if (
        moved >= JSON_DRAG_THRESHOLD_PX &&
        isWorkspaceDropTarget(upEvent.clientX, upEvent.clientY)
      ) {
        upEvent.preventDefault();
        suppressNextClickRef.current = true;
        dispatchFigmaViewDrop(payload, upEvent);
      }
    }
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    mouseDragCleanupRef.current = cleanup;
  };
  const preview =
    imageSrc !== undefined ? (
      <Image
        className="figma-snapshot-screen-image"
        src={imageSrc}
        alt={t("figmaSnapshotWindow.screenCard.capturedPreviewAlt", { name })}
        loading="lazy"
        width={72}
        height={54}
      />
    ) : (
      <div
        className="figma-snapshot-screen-image figma-snapshot-screen-placeholder"
        aria-label={t("figmaSnapshotWindow.screenCard.structuralDataOnlyAlt", { name })}
        role="img"
      >
        <LayersIcon className="figma-snapshot-screen-frame-icon" aria-hidden="true" />
        <span className="figma-snapshot-screen-placeholder-label">
          {t("figmaSnapshotWindow.screenCard.irBadge")}
        </span>
      </div>
    );
  return (
    <article
      className="figma-snapshot-screen-card"
      aria-label={t("figmaSnapshotWindow.screenCard.ariaLabel", { index: index + 1, name })}
    >
      {onAddSource !== undefined ? (
        <button
          type="button"
          className="figma-snapshot-screen-preview-btn"
          onClick={handleAddClick}
          disabled={isSourceSelected}
          aria-disabled={isSourceSelected ? "true" : undefined}
          aria-label={previewLabel}
          draggable={canDrag}
          onDragStart={onDragStart}
          onDragEnd={onDragEnd}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onMouseDown={handleMouseDown}
        >
          {preview}
        </button>
      ) : (
        preview
      )}
      <div className="figma-snapshot-screen-meta">
        {/* uiux-fix F045 C252: the name is ellipsised user content — title makes the
            full name reachable on hover for mouse users. */}
        <h3 className="figma-snapshot-screen-name" title={name}>
          {name}
        </h3>
        <p className="figma-snapshot-screen-summary">{irSummary}</p>
        {/* uiux-fix F045 C313: app-wide byte convention via lib/format (B/KB/MB) instead
            of an ad-hoc "KiB" — the only surface that used that spelling. */}
        <p className="figma-snapshot-screen-size">
          {screenCardSizeLabel(imageByteLength, structuralReason, t)}
        </p>
        <p className="figma-snapshot-screen-id">{screenId}</p>
        {onAddSource !== undefined ? (
          <div className="figma-snapshot-screen-actions">
            <button
              type="button"
              className="figma-snapshot-screen-source-btn"
              {...helpTarget("figmaSnapshotWindow.screenCard.addToWorkspace")}
              onClick={onAddSource}
              disabled={isSourceSelected}
              aria-disabled={isSourceSelected ? "true" : undefined}
              aria-label={
                isSourceSelected
                  ? t("figmaSnapshotWindow.screenCard.alreadyActiveSource", { name })
                  : t("figmaSnapshotWindow.screenCard.addToWorkspaceAria", { name })
              }
            >
              {isSourceSelected
                ? t("figmaSnapshotWindow.screenCard.sourceActive")
                : t("figmaSnapshotWindow.screenCard.addToWorkspace")}
            </button>
          </div>
        ) : null}
      </div>
    </article>
  );
}

interface FigmaViewSourceCardProps {
  readonly name: string;
  readonly screenId: string;
  readonly irSummary: string;
  readonly imageSrc?: string | undefined;
  readonly imageByteLength?: number | undefined;
  readonly structuralReason?: string | undefined;
  readonly snapshotRunId: string;
  readonly capturedAt: string;
  readonly imageDragPayload?: FigmaImageDragPayload | undefined;
}

function FigmaViewSourceCard({
  name,
  screenId,
  irSummary,
  imageSrc,
  imageByteLength,
  structuralReason,
  snapshotRunId,
  capturedAt,
  imageDragPayload,
}: FigmaViewSourceCardProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const imagePointerDragRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
  } | null>(null);
  const suppressNextMouseDropRef = useRef(false);
  const imageMouseDragCleanupRef = useRef<(() => void) | null>(null);
  const canDragImage = imageSrc !== undefined && imageDragPayload !== undefined;
  useEffect(
    () => () => {
      imageMouseDragCleanupRef.current?.();
      imageMouseDragCleanupRef.current = null;
    },
    [],
  );

  const handleImageDragStart = (event: DragEvent<HTMLElement>): void => {
    if (!canDragImage) return;
    event.dataTransfer.effectAllowed = "copyMove";
    event.dataTransfer.setData(FIGMA_IMAGE_DRAG_TYPE, serializeFigmaImageDrag(imageDragPayload));
    event.dataTransfer.setData("text/plain", `${imageDragPayload.name}.png`);
  };
  const handleImageDragEnd = (event: DragEvent<HTMLElement>): void => {
    if (!canDragImage) return;
    if (isWorkspaceDropTarget(event.clientX, event.clientY)) {
      dispatchFigmaImageDrop(imageDragPayload, event);
    }
  };
  const handleImageKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (!canDragImage) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    const rect = event.currentTarget.getBoundingClientRect();
    dispatchFigmaImageDrop(imageDragPayload, {
      clientX: rect.right + 24,
      clientY: rect.top + rect.height / 2,
    });
  };
  const handleImagePointerDown = (event: PointerEvent<HTMLElement>): void => {
    if (!canDragImage || event.button !== 0) return;
    suppressNextMouseDropRef.current = false;
    imagePointerDragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };
  const handleImagePointerMove = (event: PointerEvent<HTMLElement>): void => {
    const session = imagePointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    const moved = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (moved >= JSON_DRAG_THRESHOLD_PX) event.preventDefault();
  };
  const handleImagePointerUp = (event: PointerEvent<HTMLElement>): void => {
    const session = imagePointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    imagePointerDragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
    const moved = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (moved >= JSON_DRAG_THRESHOLD_PX) suppressNextMouseDropRef.current = true;
    if (
      moved >= JSON_DRAG_THRESHOLD_PX &&
      canDragImage &&
      isWorkspaceDropTarget(event.clientX, event.clientY)
    ) {
      event.preventDefault();
      dispatchFigmaImageDrop(imageDragPayload, event);
    }
  };
  const handleImagePointerCancel = (event: PointerEvent<HTMLElement>): void => {
    const session = imagePointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    imagePointerDragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  };
  const handleImageMouseDown = (event: MouseEvent<HTMLElement>): void => {
    if (!canDragImage || event.button !== 0 || imageDragPayload === undefined) return;
    const payload = imageDragPayload;
    imageMouseDragCleanupRef.current?.();
    const startX = event.clientX;
    const startY = event.clientY;
    function handleMove(moveEvent: globalThis.MouseEvent): void {
      const moved = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
      if (moved >= JSON_DRAG_THRESHOLD_PX) moveEvent.preventDefault();
    }
    function cleanup(): void {
      window.removeEventListener("mousemove", handleMove);
      window.removeEventListener("mouseup", handleUp);
      if (imageMouseDragCleanupRef.current === cleanup) imageMouseDragCleanupRef.current = null;
    }
    function handleUp(upEvent: globalThis.MouseEvent): void {
      cleanup();
      if (suppressNextMouseDropRef.current) {
        suppressNextMouseDropRef.current = false;
        return;
      }
      const moved = Math.hypot(upEvent.clientX - startX, upEvent.clientY - startY);
      if (
        moved >= JSON_DRAG_THRESHOLD_PX &&
        isWorkspaceDropTarget(upEvent.clientX, upEvent.clientY)
      ) {
        upEvent.preventDefault();
        dispatchFigmaImageDrop(payload, upEvent);
      }
    }
    window.addEventListener("mousemove", handleMove);
    window.addEventListener("mouseup", handleUp);
    imageMouseDragCleanupRef.current = cleanup;
  };
  const previewContent =
    imageSrc !== undefined ? (
      <Image
        className="figma-view-preview-image"
        src={imageSrc}
        alt={t("figmaSnapshotWindow.screenCard.capturedPreviewAlt", { name })}
        loading="lazy"
        width={360}
        height={240}
        draggable={false}
      />
    ) : (
      <div
        className="figma-view-preview-image figma-view-preview-placeholder"
        aria-label={t("figmaSnapshotWindow.screenCard.structuralDataOnlyAlt", { name })}
        role="img"
      >
        <LayersIcon className="figma-view-preview-icon" aria-hidden="true" />
        <span>{t("figmaSnapshotWindow.viewSource.structuralIrLabel")}</span>
      </div>
    );

  return (
    <article
      className="figma-view-source-card"
      aria-label={t("figmaSnapshotWindow.viewSource.ariaLabel", { name })}
    >
      {canDragImage ? (
        <button
          type="button"
          className="figma-view-preview figma-view-preview-drag-surface"
          draggable
          onDragStart={handleImageDragStart}
          onDragEnd={handleImageDragEnd}
          onKeyDown={handleImageKeyDown}
          onPointerDown={handleImagePointerDown}
          onPointerMove={handleImagePointerMove}
          onPointerUp={handleImagePointerUp}
          onPointerCancel={handleImagePointerCancel}
          onMouseDown={handleImageMouseDown}
          aria-label={t("figmaSnapshotWindow.viewSource.createImageSourceAria", { name })}
          title={t("figmaSnapshotWindow.viewSource.dragImageTitle", { name })}
        >
          {previewContent}
        </button>
      ) : (
        <div className="figma-view-preview">{previewContent}</div>
      )}
      <div className="figma-view-source-meta">
        <p className="figma-view-source-kicker">{t("figmaSnapshotWindow.viewSource.kicker")}</p>
        <h2 className="figma-view-source-title" title={name}>
          {name}
        </h2>
        <p className="figma-view-source-summary">{irSummary}</p>
        <dl className="figma-view-source-facts">
          <div>
            <dt>{t("figmaSnapshotWindow.viewSource.factScreen")}</dt>
            <dd>{screenId}</dd>
          </div>
          <div>
            <dt>{t("figmaSnapshotWindow.viewSource.factSnapshot")}</dt>
            <dd>{snapshotRunId}</dd>
          </div>
          <div>
            <dt>{t("figmaSnapshotWindow.viewSource.factCaptured")}</dt>
            <dd>{capturedAt}</dd>
          </div>
          <div>
            <dt>{t("figmaSnapshotWindow.viewSource.factPreview")}</dt>
            <dd>{viewSourcePreviewLabel(imageByteLength, structuralReason, t)}</dd>
          </div>
        </dl>
      </div>
    </article>
  );
}

// ─── Props ─────────────────────────────────────────────────────────────────────

export interface FigmaSnapshotWindowProps {
  /** Workspace window id used to migrate an existing QI edge when JSON is dragged out. */
  readonly sourceWindowId?: string | undefined;
  /**
   * Current snapshotRunId from the window's cfg. Populated by the window itself after a
   * successful build via updateCfg; read by the QI hub via linkedFigmaSnapshotRunIds.
   */
  readonly snapshotRunId?: string | undefined;
  /** Optional screen ids scoped into this window when it represents a single-mask QI source. */
  readonly selectedScreenIds?: readonly string[] | undefined;
  /** Human-readable selected screen name persisted in the workspace cfg for source labels. */
  readonly selectedScreenName?: string | undefined;
  /** Keeps a restored Figma View scoped even when its persisted reference is unavailable. */
  readonly viewSource?: boolean;
  /** Opens a new Figma View card scoped to one screen from the loaded snapshot. */
  readonly openScreenSource?:
    | ((input: {
        readonly snapshotRunId: string;
        readonly screenId: string;
        readonly name: string;
      }) => void)
    | undefined;
  /**
   * Issue #1399: opens the Figma access-token settings (Settings → gateway setup, Figma section)
   * so the operator can resolve a PAT/credential error without searching for the setting. Wired by
   * the workspace window host; absent (e.g. in tests) the PAT error simply renders without the
   * click-through action.
   */
  readonly openTokenSettings?: (() => void) | undefined;
  /**
   * Persists a patch into the window's cfg. Used to store snapshotRunId after a
   * successful snapshot-build so the relationship edge can propagate it to QI.
   */
  readonly updateCfg: (patch: Record<string, string | number | boolean | undefined>) => void;
  /** Injectable for tests — defaults to the real BFF call. */
  readonly triggerImpl?: typeof triggerFigmaSnapshot;
  /** Injectable for tests — defaults to the real BFF call. */
  readonly loadImpl?: typeof loadFigmaSnapshotSummary;
  /** Injectable for tests — defaults to the real list BFF call. */
  readonly listImpl?: typeof listFigmaSnapshots;
  /** Injectable for tests — defaults to the real mutable metadata BFF call. */
  readonly updateMetadataImpl?: typeof updateFigmaSnapshotMetadata;
  /** Injectable for tests — defaults to the real snapshot deletion BFF call. */
  readonly deleteImpl?: typeof deleteFigmaSnapshot;
  /** Injectable for tests — defaults to the real scoped screen-JSON BFF call. */
  readonly loadScreenJsonImpl?: typeof loadFigmaSnapshotScreenJson;
  /** Injectable for tests — defaults to the real design-to-code BFF call (#755). */
  readonly codegenImpl?: typeof generateFigmaCode;
  /** Injectable for tests — defaults to the real PAT revoke call (#758). */
  readonly revokeImpl?: typeof revokeFigmaToken;
}

// ─── Component ────────────────────────────────────────────────────────────────

// "loading" is the stored-snapshot read path — it never contacts Figma and must not
// reuse the "building" copy ("fetching screens from Figma…").
type BuildState = "idle" | "loading" | "building" | "done" | "error";

// ── Snapshot management (rename / delete) ───────────────────────────────────

interface RenameFigmaSnapshotParams {
  readonly runId: string;
  readonly controller: AbortController;
  readonly renameValue: string;
  readonly summaryRunId: string | undefined;
  readonly t: OptionalWidgetTranslate;
  readonly updateMetadataImpl: typeof updateFigmaSnapshotMetadata;
  readonly snapshotManagementAbortRef: CurrentRef<AbortController | null>;
  readonly setSummary: Dispatch<SetStateAction<FigmaSnapshotSummary | null>>;
  readonly setDashboardSnapshots: Dispatch<SetStateAction<readonly FigmaSnapshotListEntry[]>>;
  readonly setRenamingSnapshotRunId: Dispatch<SetStateAction<string | null>>;
  readonly setRenameValue: Dispatch<SetStateAction<string>>;
  readonly setSnapshotManagementError: Dispatch<SetStateAction<string | null>>;
  readonly setSnapshotManagementBusyRunId: Dispatch<SetStateAction<string | null>>;
}

// The AbortController and the snapshotManagementAbortRef assignment are handled by the caller
// (kept in the component body) so the ref has a single, statically visible write site there —
// see handleRenameSnapshot / handleDeleteSnapshot.
function renameFigmaSnapshot(params: RenameFigmaSnapshotParams): void {
  const {
    runId,
    controller,
    renameValue,
    summaryRunId,
    t,
    updateMetadataImpl,
    snapshotManagementAbortRef,
    setSummary,
    setDashboardSnapshots,
    setRenamingSnapshotRunId,
    setRenameValue,
    setSnapshotManagementError,
    setSnapshotManagementBusyRunId,
  } = params;
  setSnapshotManagementBusyRunId(runId);
  setSnapshotManagementError(null);
  const nextDisplayName = renameValue.trim();
  updateMetadataImpl(
    runId,
    nextDisplayName.length === 0 ? null : nextDisplayName,
    controller.signal,
  )
    .then((result) => {
      if (controller.signal.aborted) return;
      if (summaryRunId === runId) setSummary(result);
      setDashboardSnapshots((snapshots) =>
        snapshots.map((snapshot) =>
          snapshot.runId === runId ? listEntryWithSummaryManagement(snapshot, result) : snapshot,
        ),
      );
      setRenamingSnapshotRunId(null);
      setRenameValue("");
    })
    .catch((err: unknown) => {
      if (controller.signal.aborted) return;
      reportSnapshotFailure("rename", err);
      setSnapshotManagementError(formatError(err, t));
    })
    .finally(() => {
      if (snapshotManagementAbortRef.current === controller) {
        snapshotManagementAbortRef.current = null;
        setSnapshotManagementBusyRunId(null);
      }
    });
}

interface DeleteFigmaSnapshotByRunIdParams {
  readonly runId: string;
  readonly controller: AbortController;
  readonly summaryRunId: string | undefined;
  readonly currentSnapshotRunId: string | undefined;
  readonly t: OptionalWidgetTranslate;
  readonly deleteImpl: typeof deleteFigmaSnapshot;
  readonly updateCfg: (patch: Record<string, string | number | boolean | undefined>) => void;
  readonly snapshotManagementAbortRef: CurrentRef<AbortController | null>;
  readonly setSummary: Dispatch<SetStateAction<FigmaSnapshotSummary | null>>;
  readonly setBuildState: Dispatch<SetStateAction<BuildState>>;
  readonly resetSnapshotArtifacts: () => void;
  readonly setDashboardSnapshots: Dispatch<SetStateAction<readonly FigmaSnapshotListEntry[]>>;
  readonly setDeleteConfirmRunId: Dispatch<SetStateAction<string | null>>;
  readonly setRenamingSnapshotRunId: Dispatch<SetStateAction<string | null>>;
  readonly setDetailsSnapshotRunId: Dispatch<SetStateAction<string | null>>;
  readonly setSnapshotManagementError: Dispatch<SetStateAction<string | null>>;
  readonly setSnapshotManagementBusyRunId: Dispatch<SetStateAction<string | null>>;
}

function applyFigmaSnapshotDeletion(runId: string, params: DeleteFigmaSnapshotByRunIdParams): void {
  const {
    summaryRunId,
    currentSnapshotRunId,
    updateCfg,
    setSummary,
    setBuildState,
    resetSnapshotArtifacts,
    setDashboardSnapshots,
    setDeleteConfirmRunId,
    setRenamingSnapshotRunId,
    setDetailsSnapshotRunId,
  } = params;
  setDashboardSnapshots((snapshots) => snapshots.filter((snapshot) => snapshot.runId !== runId));
  setDeleteConfirmRunId(null);
  setRenamingSnapshotRunId(null);
  setDetailsSnapshotRunId(null);
  if (summaryRunId === runId) {
    setSummary(null);
    setBuildState("idle");
    resetSnapshotArtifacts();
  }
  if (summaryRunId === runId || currentSnapshotRunId === runId) {
    updateCfg({ snapshotRunId: undefined });
  }
}

// The AbortController and the snapshotManagementAbortRef assignment are handled by the caller
// (kept in the component body) so the ref has a single, statically visible write site there —
// see handleRenameSnapshot / handleDeleteSnapshot.
function deleteFigmaSnapshotByRunId(params: DeleteFigmaSnapshotByRunIdParams): void {
  const {
    runId,
    controller,
    t,
    deleteImpl,
    snapshotManagementAbortRef,
    setSnapshotManagementError,
    setSnapshotManagementBusyRunId,
  } = params;
  setSnapshotManagementBusyRunId(runId);
  setSnapshotManagementError(null);
  deleteImpl(runId, controller.signal)
    .then((_result: DeleteFigmaSnapshotResult) => {
      if (controller.signal.aborted) return;
      applyFigmaSnapshotDeletion(runId, params);
    })
    .catch((err: unknown) => {
      if (controller.signal.aborted) return;
      reportSnapshotFailure("deletion", err);
      setSnapshotManagementError(formatError(err, t));
    })
    .finally(() => {
      if (snapshotManagementAbortRef.current === controller) {
        snapshotManagementAbortRef.current = null;
        setSnapshotManagementBusyRunId(null);
      }
    });
}

export function FigmaSnapshotWindow({
  sourceWindowId,
  snapshotRunId,
  selectedScreenIds = EMPTY_SELECTED_SCREEN_IDS,
  selectedScreenName,
  viewSource = false,
  openScreenSource,
  openTokenSettings,
  updateCfg,
  triggerImpl = triggerFigmaSnapshot,
  loadImpl = loadFigmaSnapshotSummary,
  listImpl = listFigmaSnapshots,
  updateMetadataImpl = updateFigmaSnapshotMetadata,
  deleteImpl = deleteFigmaSnapshot,
  loadScreenJsonImpl = loadFigmaSnapshotScreenJson,
  codegenImpl = generateFigmaCode,
  revokeImpl = revokeFigmaToken,
}: FigmaSnapshotWindowProps): ReactNode {
  const locale = useLocale();
  const t = useOptionalWidgetTranslate();
  const inputId = useId();
  const statusId = useId();
  const validationId = useId();
  const dashboardId = useId();
  const boardTabRef = useRef<HTMLButtonElement>(null);
  const recentTabRef = useRef<HTMLButtonElement>(null);

  const [boardLink, setBoardLink] = useState("");
  const [buildState, setBuildState] = useState<BuildState>("idle");
  const [summary, setSummary] = useState<FigmaSnapshotSummary | null>(null);
  const [errorNotice, setErrorNotice] = useState<SnapshotErrorNotice | null>(null);
  const [detachedBuild, setDetachedBuild] = useState<DetachedBuild | null>(null);
  const [buildStartedAt, setBuildStartedAt] = useState<number | null>(null);
  const [buildElapsedMs, setBuildElapsedMs] = useState(0);
  const [dashboardTab, setDashboardTab] = useState<SnapshotDashboardTab>("recent");
  const [dashboardSnapshots, setDashboardSnapshots] = useState<readonly FigmaSnapshotListEntry[]>(
    [],
  );
  const [dashboardLoading, setDashboardLoading] = useState(false);
  const [dashboardError, setDashboardError] = useState<string | null>(null);
  const [renamingSnapshotRunId, setRenamingSnapshotRunId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [detailsSnapshotRunId, setDetailsSnapshotRunId] = useState<string | null>(null);
  const [deleteConfirmRunId, setDeleteConfirmRunId] = useState<string | null>(null);
  const [snapshotManagementBusyRunId, setSnapshotManagementBusyRunId] = useState<string | null>(
    null,
  );
  const [snapshotManagementError, setSnapshotManagementError] = useState<string | null>(null);
  // Explicit read-only-scope acknowledgement (#760) — recorded server-side before the first build.
  const [consentChecked, setConsentChecked] = useState(false);
  // uiux-fix F038 C210: when consent blocks a snapshot (inline pre-check OR the server's 428
  // FIGMA_CONSENT_REQUIRED), the error must point AT the checkbox — mark it invalid and move
  // focus to it instead of leaving the user to connect message and control themselves.
  const [consentInvalid, setConsentInvalid] = useState(false);
  const consentRef = useRef<HTMLInputElement | null>(null);

  // Fix #7: AbortController for the active build/load fetch.
  const abortRef = useRef<AbortController | null>(null);
  const codeAbortRef = useRef<AbortController | null>(null);
  const screenJsonAbortRef = useRef<AbortController | null>(null);
  const dashboardAbortRef = useRef<AbortController | null>(null);
  const snapshotManagementAbortRef = useRef<AbortController | null>(null);
  const revokeAbortRef = useRef<AbortController | null>(null);
  const activeBuildRef = useRef<DetachedBuild | null>(null);
  const jsonPointerDragRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
  } | null>(null);
  const suppressNextMouseDropRef = useRef(false);
  const jsonMouseDragCleanupRef = useRef<(() => void) | null>(null);

  const flagConsentRequired = useCallback((): void => {
    setConsentInvalid(true);
  }, []);

  // Design-to-code (#755) state — a reviewable artifact generated from the stored snapshot.
  const [codeState, setCodeState] = useState<"idle" | "generating" | "done" | "error">("idle");
  const [code, setCode] = useState<FigmaCodegenResponse | null>(null);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [screenJsonState, setScreenJsonState] = useState<"idle" | "loading" | "done" | "error">(
    "idle",
  );
  const [screenJson, setScreenJson] = useState<FigmaSnapshotScreenJsonResponse | null>(null);
  const [screenJsonError, setScreenJsonError] = useState<string | null>(null);
  const [screenJsonCopyStatus, setScreenJsonCopyStatus] = useState<string | null>(null);

  // Fix #3: PAT revoke state — two-step inline confirm.
  const [revokeConfirming, setRevokeConfirming] = useState(false);
  const [revokePending, setRevokePending] = useState(false);
  const [revokeStatus, setRevokeStatus] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  const revokeConfirmRef = useRef<HTMLButtonElement | null>(null);
  const revokeTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [visibleScreenCount, setVisibleScreenCount] = useState(INITIAL_GALLERY_LIMIT);
  const selectedScreenIdKey = selectedScreenIds.join("\u0000");

  const parsedLink = useMemo(() => parseFigmaSnapshotLink(boardLink), [boardLink]);
  const linkValid = parsedLink.kind === "valid";
  const linkErrorKey =
    parsedLink.kind === "missing-node-id"
      ? "figmaSnapshotWindow.validation.missingNodeId"
      : "figmaSnapshotWindow.validation.invalidLink";
  const linkError = linkValid || boardLink.trim().length === 0 ? null : t(linkErrorKey);
  const currentScope = linkValid ? parsedLink.target : null;
  const dashboardScope = dashboardTab === "board" ? currentScope : null;
  const dashboardFileKey = dashboardScope?.fileKey;
  const dashboardNodeId = dashboardScope?.nodeId;
  const isBuilding = buildState === "building";
  const isLoading = buildState === "loading";
  const managementBusy = snapshotManagementBusyRunId !== null;
  const busy = isBuilding || isLoading || managementBusy;
  const buildElapsedLabel =
    isBuilding && buildStartedAt !== null ? formatElapsed(buildElapsedMs) : null;
  const selectedScreenIdSet = useMemo(() => new Set(selectedScreenIds), [selectedScreenIds]);
  const isScreenScopedSource = selectedScreenIds.length > 0;
  const isViewSourceMode =
    viewSource || (isScreenScopedSource && snapshotRunId !== undefined && snapshotRunId.length > 0);
  const displayedScreens = useMemo(() => {
    if (summary === null) return [];
    const renderedIds = new Set(summary.screens.map((screen) => screen.screenId));
    const rendered = summary.screens.map((screen, imageIndex) => ({
      kind: "rendered" as const,
      screen,
      imageIndex,
    }));
    const structural = (summary.structuralScreens ?? [])
      .filter((screen) => !renderedIds.has(screen.screenId))
      .map((screen) => ({ kind: "structural" as const, screen }));
    const all = [...rendered, ...structural];
    if (!isScreenScopedSource) return all;
    return all.filter((entry) => selectedScreenIdSet.has(entry.screen.screenId));
  }, [isScreenScopedSource, selectedScreenIdSet, summary]);
  const inspectableScreenId = selectedScreenIds.length === 1 ? selectedScreenIds[0] : undefined;
  const screenJsonText = useMemo(
    () => (screenJson === null ? "" : JSON.stringify(screenJson, null, 2)),
    [screenJson],
  );
  const screenJsonBytes = useMemo(() => jsonTextByteLength(screenJsonText), [screenJsonText]);
  const totalScreenSummaryCount =
    (summary?.screens.length ?? 0) + (summary?.structuralScreens?.length ?? 0);
  const summaryManagement: FigmaSnapshotManagementSummary =
    summary === null ? {} : snapshotManagement(summary);

  // uiux-fix F038 C210: move focus onto the consent checkbox once a consent-blocked error has
  // rendered. An effect (not an inline .focus() in the handler) because in the server-428 path
  // the checkbox is still disabled={isBuilding} when the error is caught — focusing must wait
  // for the re-render that re-enables it.
  useEffect(() => {
    if (consentInvalid && buildState === "error") consentRef.current?.focus();
  }, [consentInvalid, buildState]);

  // Fix #3: focus the confirm button when the revoke confirm step opens.
  useEffect(() => {
    if (revokeConfirming) revokeConfirmRef.current?.focus();
  }, [revokeConfirming]);

  useEffect(() => {
    if (!isBuilding || buildStartedAt === null) return;
    setBuildElapsedMs(Date.now() - buildStartedAt);
    const timer = window.setInterval(() => {
      setBuildElapsedMs(Date.now() - buildStartedAt);
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [isBuilding, buildStartedAt]);

  // Fix #7: abort in-flight fetch on unmount.
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      codeAbortRef.current?.abort();
      screenJsonAbortRef.current?.abort();
      snapshotManagementAbortRef.current?.abort();
      revokeAbortRef.current?.abort();
      abortRef.current = null;
      jsonMouseDragCleanupRef.current?.();
      jsonMouseDragCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (currentScope === null && dashboardTab === "board") setDashboardTab("recent");
  }, [currentScope, dashboardTab]);

  const refreshDashboard = useCallback((): void => {
    if (isViewSourceMode || snapshotManagementAbortRef.current !== null) return;
    dashboardAbortRef.current?.abort();
    const controller = new AbortController();
    dashboardAbortRef.current = controller;

    setDashboardLoading(true);
    setDashboardError(null);
    void listImpl({
      ...(dashboardFileKey !== undefined && dashboardNodeId !== undefined
        ? { fileKey: dashboardFileKey, nodeId: dashboardNodeId }
        : {}),
      limit: 12,
      signal: controller.signal,
    })
      .then((snapshots) => {
        if (!controller.signal.aborted) setDashboardSnapshots(snapshots);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        reportSnapshotFailure("history load", err);
        setDashboardSnapshots([]);
        setDashboardError(formatError(err, t));
      })
      .finally(() => {
        if (dashboardAbortRef.current === controller) {
          dashboardAbortRef.current = null;
          setDashboardLoading(false);
        }
      });
  }, [dashboardFileKey, dashboardNodeId, isViewSourceMode, listImpl, t]);

  useEffect(() => {
    // Coalesce partial node IDs while a board link is being entered.
    let timer: number | undefined;
    if (dashboardFileKey === undefined) {
      refreshDashboard();
    } else {
      setDashboardLoading(true);
      timer = window.setTimeout(refreshDashboard, 200);
    }
    return (): void => {
      window.clearTimeout(timer);
      dashboardAbortRef.current?.abort();
      dashboardAbortRef.current = null;
    };
  }, [dashboardFileKey, refreshDashboard, summary?.runId]);

  const resetSnapshotArtifacts = useCallback((): void => {
    codeAbortRef.current?.abort();
    screenJsonAbortRef.current?.abort();
    codeAbortRef.current = null;
    screenJsonAbortRef.current = null;
    setCodeState("idle");
    setCode(null);
    setCodeError(null);
    setScreenJsonState("idle");
    setScreenJson(null);
    setScreenJsonError(null);
    setScreenJsonCopyStatus(null);
  }, []);

  const loadSnapshotByRunId = useCallback(
    (runId: string): void => {
      if (
        runId.length === 0 ||
        abortRef.current !== null ||
        snapshotManagementAbortRef.current !== null
      ) {
        return;
      }
      const controller = new AbortController();
      abortRef.current = controller;

      setBuildState("loading");
      setErrorNotice(null);
      setDetachedBuild(null);
      resetSnapshotArtifacts();

      loadImpl(runId, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setSummary(result);
          if (result.runId !== snapshotRunId) updateCfg({ snapshotRunId: result.runId });
          if (!isViewSourceMode) setBoardLink(boardLinkFromSnapshot(result));
          setBuildState("done");
        })
        .catch((err: unknown) => {
          if (controller.signal.aborted) return;
          reportSnapshotFailure("stored snapshot load", err);
          if (
            !isViewSourceMode &&
            snapshotRunId === runId &&
            err instanceof ApiError &&
            err.code === "FIGMA_SNAPSHOT_NOT_FOUND"
          ) {
            updateCfg({ snapshotRunId: undefined });
            setErrorNotice({
              ...formatSnapshotError(err, t),
              detail: `${err.message} ${t("figmaSnapshotWindow.error.runIdClearedSuffix")}`,
            });
          } else {
            setErrorNotice(formatSnapshotError(err, t));
          }
          setBuildState("error");
        })
        .finally(() => {
          if (abortRef.current === controller) abortRef.current = null;
        });
    },
    [isViewSourceMode, loadImpl, resetSnapshotArtifacts, snapshotRunId, t, updateCfg],
  );

  useEffect(() => {
    if (!isViewSourceMode || !isScreenScopedSource) return;
    if (snapshotRunId === undefined || snapshotRunId.length === 0) return;
    if (summary !== null || buildState !== "idle") return;
    loadSnapshotByRunId(snapshotRunId);
  }, [
    buildState,
    isScreenScopedSource,
    isViewSourceMode,
    loadSnapshotByRunId,
    snapshotRunId,
    summary,
  ]);

  const runBuild = useCallback(
    async (link: string, isResnapshot: boolean): Promise<void> => {
      if (abortRef.current !== null || snapshotManagementAbortRef.current !== null) return;
      const controller = new AbortController();
      abortRef.current = controller;
      activeBuildRef.current = { link, isResnapshot };

      setBuildState("building");
      setErrorNotice(null);
      setDetachedBuild(null);
      setBuildStartedAt(Date.now());
      setBuildElapsedMs(0);
      resetSnapshotArtifacts();
      try {
        const result = await triggerImpl(link, {
          acknowledgeReadOnly: consentChecked,
          isResnapshot,
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setSummary(result);
        setBoardLink(boardLinkFromSnapshot(result));
        updateCfg({ snapshotRunId: result.runId });
        setBuildState("done");
        setBuildStartedAt(null);
        setBuildElapsedMs(0);
        activeBuildRef.current = null;
      } catch (err) {
        if (
          controller.signal.aborted ||
          (err instanceof DOMException && err.name === "AbortError")
        ) {
          return;
        }
        setBuildStartedAt(null);
        setBuildElapsedMs(0);
        // uiux-fix F038 C210: the server's 428 message names the policy but not the control —
        // extend it with an instruction that points at the checkbox, and highlight + focus it.
        if (err instanceof ApiError && err.code === "FIGMA_CONSENT_REQUIRED") {
          const notice = formatSnapshotError(err, t);
          setErrorNotice({
            ...notice,
            detail: `${notice.detail} ${t("figmaSnapshotWindow.error.consentRequiredSuffix")}`,
          });
          flagConsentRequired();
        } else if (err instanceof ApiError && err.code === "FIGMA_BUILD_TIMEOUT") {
          setDetachedBuild({ link, isResnapshot });
          setErrorNotice({
            title: t("figmaSnapshotWindow.error.buildTimeoutTitle"),
            detail: t("figmaSnapshotWindow.error.buildTimeoutDetail"),
            status: `HTTP ${err.status.toString()}`,
            remediation: t("figmaSnapshotWindow.error.buildTimeoutRemediation"),
          });
        } else {
          setErrorNotice(formatSnapshotError(err, t));
        }
        setBuildState("error");
        activeBuildRef.current = null;
      } finally {
        if (abortRef.current === controller) abortRef.current = null;
      }
    },
    [triggerImpl, updateCfg, consentChecked, flagConsentRequired, resetSnapshotArtifacts, t],
  );

  const handleSubmit = useCallback(
    (e: FormSubmitEvent): void => {
      e.preventDefault();
      if (!linkValid || busy) return;
      if (!consentChecked) {
        // The server enforces the acknowledgement with FIGMA_CONSENT_REQUIRED (HTTP 428)
        // on the first build for a board — fail inline instead of letting the first-run
        // happy path end in a guaranteed server-error roundtrip.
        setErrorNotice({
          title: t("figmaSnapshotWindow.error.generic.title"),
          detail: t("figmaSnapshotWindow.error.consentCheckboxRequired"),
        });
        setBuildState("error");
        // uiux-fix F038 C210: point at the control, don't just describe it — highlight the
        // checkbox and move focus onto it so the fix is one keypress away.
        flagConsentRequired();
        return;
      }
      void runBuild(boardLink, false);
    },
    [boardLink, busy, consentChecked, linkValid, runBuild, flagConsentRequired, t],
  );

  const handleResnapshot = useCallback((): void => {
    // Fix #2: aria-disabled guard — the button stays mounted so focus is never dropped.
    if (busy) return;
    if (summary === null) return;
    void runBuild(boardLinkFromSnapshot(summary), true);
  }, [busy, runBuild, summary]);

  // Fix #7: Cancel the in-flight build and return to idle with a status note.
  const handleCancel = useCallback((): void => {
    abortRef.current?.abort();
    abortRef.current = null;
    setBuildStartedAt(null);
    setBuildElapsedMs(0);
    if (activeBuildRef.current !== null) setDetachedBuild(activeBuildRef.current);
    activeBuildRef.current = null;
    setBuildState("idle");
    setErrorNotice(null);
  }, []);

  const handleReconnect = useCallback((): void => {
    if (busy || detachedBuild === null) return;
    void runBuild(detachedBuild.link, detachedBuild.isResnapshot);
  }, [busy, detachedBuild, runBuild]);

  const handleGenerateCode = useCallback((): void => {
    const runId = summary?.runId ?? snapshotRunId;
    if (runId === undefined || runId.length === 0 || codeAbortRef.current !== null || busy) {
      return;
    }
    const controller = new AbortController();
    codeAbortRef.current = controller;
    setCodeState("generating");
    setCodeError(null);
    codegenImpl(runId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setCode(result);
        setCodeState("done");
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        reportSnapshotFailure("code generation", err);
        setCodeError(formatError(err, t));
        setCodeState("error");
      })
      .finally(() => {
        if (codeAbortRef.current === controller) codeAbortRef.current = null;
      });
  }, [busy, codegenImpl, snapshotRunId, summary, t]);

  const handleInspectJson = useCallback((): void => {
    const runId = summary?.runId ?? snapshotRunId;
    if (runId === undefined || runId.length === 0 || inspectableScreenId === undefined) return;
    if (screenJsonAbortRef.current !== null) return;
    const controller = new AbortController();
    screenJsonAbortRef.current = controller;
    setScreenJsonState("loading");
    setScreenJsonError(null);
    setScreenJsonCopyStatus(null);
    loadScreenJsonImpl(runId, inspectableScreenId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setScreenJson(result);
        setScreenJsonState("done");
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        reportSnapshotFailure("screen JSON load", err);
        setScreenJson(null);
        setScreenJsonError(formatError(err, t));
        setScreenJsonState("error");
      })
      .finally(() => {
        if (screenJsonAbortRef.current === controller) screenJsonAbortRef.current = null;
      });
  }, [inspectableScreenId, loadScreenJsonImpl, snapshotRunId, summary?.runId, t]);

  const handleCopyJson = useCallback((): void => {
    if (screenJsonText.length === 0) return;
    if (navigator.clipboard === undefined) {
      setScreenJsonCopyStatus(t("figmaSnapshotWindow.jsonInspector.clipboardUnavailable"));
      return;
    }
    navigator.clipboard
      .writeText(screenJsonText)
      .then(() => {
        setScreenJsonCopyStatus(t("figmaSnapshotWindow.jsonInspector.copied"));
      })
      .catch(() => {
        setScreenJsonCopyStatus(t("figmaSnapshotWindow.jsonInspector.copyFailed"));
      });
  }, [screenJsonText, t]);

  const jsonDragPayload = useMemo<FigmaJsonDragPayload | null>(() => {
    const runId = screenJson?.runId ?? summary?.runId ?? snapshotRunId;
    const screen = screenJson?.screen.screenId ?? inspectableScreenId;
    const name = screenJson?.screen.name ?? selectedScreenName ?? screen;
    if (
      runId === undefined ||
      runId.length === 0 ||
      screen === undefined ||
      screen.length === 0 ||
      name === undefined ||
      name.length === 0
    ) {
      return null;
    }
    return {
      snapshotRunId: runId,
      screenId: screen,
      name,
      ...(sourceWindowId !== undefined ? { sourceWindowId } : {}),
    };
  }, [
    inspectableScreenId,
    screenJson?.runId,
    screenJson?.screen.name,
    screenJson?.screen.screenId,
    selectedScreenName,
    snapshotRunId,
    sourceWindowId,
    summary?.runId,
  ]);

  const handleJsonDragStart = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (jsonDragPayload === null) return;
      event.dataTransfer.effectAllowed = "copyMove";
      event.dataTransfer.setData(FIGMA_JSON_DRAG_TYPE, serializeFigmaJsonDrag(jsonDragPayload));
      event.dataTransfer.setData("text/plain", `${jsonDragPayload.name}.json`);
    },
    [jsonDragPayload],
  );

  const handleJsonDragEnd = useCallback(
    (event: DragEvent<HTMLElement>): void => {
      if (jsonDragPayload === null) return;
      if (isWorkspaceDropTarget(event.clientX, event.clientY)) {
        dispatchFigmaJsonDrop(jsonDragPayload, event);
      }
    },
    [jsonDragPayload],
  );

  const handleJsonDragSurfaceKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>): void => {
      if (jsonDragPayload === null) return;
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      const rect = event.currentTarget.getBoundingClientRect();
      dispatchFigmaJsonDrop(jsonDragPayload, {
        clientX: rect.right + 24,
        clientY: rect.top + rect.height / 2,
      });
    },
    [jsonDragPayload],
  );

  const handleJsonPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>): void => {
      if (jsonDragPayload === null || event.button !== 0) return;
      suppressNextMouseDropRef.current = false;
      jsonPointerDragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [jsonDragPayload],
  );

  const handleJsonPointerMove = useCallback((event: PointerEvent<HTMLElement>): void => {
    const session = jsonPointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    const moved = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
    if (moved >= JSON_DRAG_THRESHOLD_PX) event.preventDefault();
  }, []);

  const handleJsonPointerUp = useCallback(
    (event: PointerEvent<HTMLElement>): void => {
      const session = jsonPointerDragRef.current;
      if (session?.pointerId !== event.pointerId) return;
      jsonPointerDragRef.current = null;
      event.currentTarget.releasePointerCapture(event.pointerId);
      const moved = Math.hypot(event.clientX - session.startX, event.clientY - session.startY);
      if (moved >= JSON_DRAG_THRESHOLD_PX) suppressNextMouseDropRef.current = true;
      if (
        moved >= JSON_DRAG_THRESHOLD_PX &&
        jsonDragPayload !== null &&
        isWorkspaceDropTarget(event.clientX, event.clientY)
      ) {
        event.preventDefault();
        dispatchFigmaJsonDrop(jsonDragPayload, event);
      }
    },
    [jsonDragPayload],
  );

  const handleJsonPointerCancel = useCallback((event: PointerEvent<HTMLElement>): void => {
    const session = jsonPointerDragRef.current;
    if (session?.pointerId !== event.pointerId) return;
    jsonPointerDragRef.current = null;
    event.currentTarget.releasePointerCapture(event.pointerId);
  }, []);

  const handleJsonMouseDown = useCallback(
    (event: MouseEvent<HTMLElement>): void => {
      if (jsonDragPayload === null || event.button !== 0) return;
      const payload = jsonDragPayload;
      jsonMouseDragCleanupRef.current?.();
      const startX = event.clientX;
      const startY = event.clientY;
      function handleMove(moveEvent: globalThis.MouseEvent): void {
        const moved = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
        if (moved >= JSON_DRAG_THRESHOLD_PX) moveEvent.preventDefault();
      }
      function cleanup(): void {
        window.removeEventListener("mousemove", handleMove);
        window.removeEventListener("mouseup", handleUp);
        if (jsonMouseDragCleanupRef.current === cleanup) jsonMouseDragCleanupRef.current = null;
      }
      function handleUp(upEvent: globalThis.MouseEvent): void {
        cleanup();
        if (suppressNextMouseDropRef.current) {
          suppressNextMouseDropRef.current = false;
          return;
        }
        const moved = Math.hypot(upEvent.clientX - startX, upEvent.clientY - startY);
        if (
          moved >= JSON_DRAG_THRESHOLD_PX &&
          isWorkspaceDropTarget(upEvent.clientX, upEvent.clientY)
        ) {
          upEvent.preventDefault();
          dispatchFigmaJsonDrop(payload, upEvent);
        }
      }
      window.addEventListener("mousemove", handleMove);
      window.addEventListener("mouseup", handleUp);
      jsonMouseDragCleanupRef.current = cleanup;
    },
    [jsonDragPayload],
  );

  const handleCancelCodegen = useCallback((): void => {
    codeAbortRef.current?.abort();
    codeAbortRef.current = null;
    setCodeState("idle");
    setCodeError(null);
  }, []);

  // Load a previously stored snapshot (e.g. after window re-open) when runId is in cfg but no
  // in-memory summary is present.
  const handleLoadStored = useCallback((): void => {
    if (snapshotRunId === undefined || snapshotRunId.length === 0 || busy) return;
    loadSnapshotByRunId(snapshotRunId);
  }, [busy, loadSnapshotByRunId, snapshotRunId]);

  useEffect(() => {
    setVisibleScreenCount(INITIAL_GALLERY_LIMIT);
  }, [selectedScreenIdKey, summary?.runId]);

  useEffect(() => {
    screenJsonAbortRef.current?.abort();
    screenJsonAbortRef.current = null;
    setScreenJsonState("idle");
    setScreenJson(null);
    setScreenJsonError(null);
    setScreenJsonCopyStatus(null);
  }, [selectedScreenIdKey, snapshotRunId]);

  const handleRevokeConfirmed = useCallback((): void => {
    if (revokeAbortRef.current !== null) return;
    const controller = new AbortController();
    revokeAbortRef.current = controller;
    setRevokeConfirming(false);
    setRevokePending(true);
    setRevokeError(null);
    setRevokeStatus(null);
    revokeImpl(controller.signal)
      .then((result: FigmaRevokeTokenResult) => {
        if (controller.signal.aborted) return;
        setRevokeStatus(result.message);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        reportSnapshotFailure("stored token removal", err);
        setRevokeError(formatError(err, t));
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        revokeAbortRef.current = null;
        setRevokePending(false);
        requestAnimationFrame(() => revokeTriggerRef.current?.focus());
      });
  }, [revokeImpl, t]);

  const handleRevokeCancel = useCallback((): void => {
    setRevokeConfirming(false);
    requestAnimationFrame(() => revokeTriggerRef.current?.focus());
  }, []);

  const handleStartRename = useCallback((snapshot: FigmaSnapshotListEntry): void => {
    setRenamingSnapshotRunId(snapshot.runId);
    setRenameValue(snapshot.displayName ?? "");
    setDetailsSnapshotRunId(null);
    setDeleteConfirmRunId(null);
    setSnapshotManagementError(null);
  }, []);

  const handleCancelRename = useCallback((): void => {
    setRenamingSnapshotRunId(null);
    setRenameValue("");
  }, []);

  const handleRenameSnapshot = useCallback(
    (runId: string): void => {
      if (snapshotManagementAbortRef.current !== null || abortRef.current !== null) return;
      const controller = new AbortController();
      snapshotManagementAbortRef.current = controller;
      renameFigmaSnapshot({
        runId,
        controller,
        renameValue,
        summaryRunId: summary?.runId,
        t,
        updateMetadataImpl,
        snapshotManagementAbortRef,
        setSummary,
        setDashboardSnapshots,
        setRenamingSnapshotRunId,
        setRenameValue,
        setSnapshotManagementError,
        setSnapshotManagementBusyRunId,
      });
    },
    [renameValue, summary?.runId, t, updateMetadataImpl],
  );

  const handleToggleDetails = useCallback((runId: string): void => {
    setDetailsSnapshotRunId((current) => (current === runId ? null : runId));
    setRenamingSnapshotRunId(null);
    setDeleteConfirmRunId(null);
    setSnapshotManagementError(null);
  }, []);

  const handleRequestDelete = useCallback((runId: string): void => {
    setDeleteConfirmRunId(runId);
    setRenamingSnapshotRunId(null);
    setDetailsSnapshotRunId(null);
    setSnapshotManagementError(null);
  }, []);

  const handleDeleteSnapshot = useCallback(
    (runId: string): void => {
      if (snapshotManagementAbortRef.current !== null || abortRef.current !== null) return;
      const controller = new AbortController();
      snapshotManagementAbortRef.current = controller;
      deleteFigmaSnapshotByRunId({
        runId,
        controller,
        summaryRunId: summary?.runId,
        currentSnapshotRunId: snapshotRunId,
        t,
        deleteImpl,
        updateCfg,
        snapshotManagementAbortRef,
        setSummary,
        setBuildState,
        resetSnapshotArtifacts,
        setDashboardSnapshots,
        setDeleteConfirmRunId,
        setRenamingSnapshotRunId,
        setDetailsSnapshotRunId,
        setSnapshotManagementError,
        setSnapshotManagementBusyRunId,
      });
    },
    [deleteImpl, resetSnapshotArtifacts, snapshotRunId, summary?.runId, t, updateCfg],
  );

  // Fix #1: keep the Load button mounted when buildState==="error" && summary===null so
  // it acts as a retry affordance. The original condition excluded "error" state.
  const showLoadStored =
    snapshotRunId !== undefined &&
    snapshotRunId.length > 0 &&
    summary === null &&
    (buildState === "idle" || buildState === "loading" || buildState === "error");

  const renderDashboardList = (
    snapshots: readonly FigmaSnapshotListEntry[],
    loading: boolean,
    error: string | null,
    emptyTitle: string,
    emptyDetail: string,
    showScope: boolean,
  ): ReactNode => {
    if (loading) {
      return (
        <p className="figma-snapshot-dashboard-status">
          {t("figmaSnapshotWindow.dashboard.loadingSnapshots")}
        </p>
      );
    }
    if (error !== null) {
      return (
        <p className="figma-snapshot-dashboard-status figma-snapshot-dashboard-status-error">
          {error}
        </p>
      );
    }
    if (snapshots.length === 0) {
      return (
        <div className="figma-snapshot-dashboard-empty">
          <p className="figma-snapshot-dashboard-empty-title">{emptyTitle}</p>
          <p className="figma-snapshot-dashboard-empty-detail">{emptyDetail}</p>
        </div>
      );
    }
    return (
      // <ul> owns role=list; NATIVE_LIST_STYLE drops the marker, block margin and 40px start
      // padding the class does not declare (#2721).
      <ul className="figma-snapshot-dashboard-list" style={NATIVE_LIST_STYLE}>
        {snapshots.map((snapshot) => {
          const isCurrent = summary?.runId === snapshot.runId;
          const title = snapshotDisplayName(snapshot, t, locale);
          const management = snapshotManagement(snapshot);
          const itemBusy = snapshotManagementBusyRunId === snapshot.runId;
          const detailsOpen = detailsSnapshotRunId === snapshot.runId;
          const renameOpen = renamingSnapshotRunId === snapshot.runId;
          const deleteOpen = deleteConfirmRunId === snapshot.runId;
          return (
            // <li> owns role=listitem; the exposed role was already listitem, so nothing is
            // lost by dropping <article> (#2721).
            <li
              key={snapshot.runId}
              className="figma-snapshot-dashboard-item"
              aria-current={isCurrent ? "true" : undefined}
              aria-busy={isLoading && snapshotRunId === snapshot.runId ? "true" : undefined}
            >
              <div className="figma-snapshot-dashboard-item-head">
                <div className="figma-snapshot-dashboard-item-title-block">
                  <h3 className="figma-snapshot-dashboard-item-title" title={title}>
                    {title}
                  </h3>
                  <span className="figma-snapshot-dashboard-item-date">
                    {formatDate(snapshot.fetchedAt, locale)}
                  </span>
                </div>
                {isCurrent && (
                  <span className="figma-snapshot-dashboard-item-badge">
                    {t("figmaSnapshotWindow.dashboard.currentBadge")}
                  </span>
                )}
                <div className="figma-snapshot-dashboard-item-actions">
                  <button
                    type="button"
                    className="figma-snapshot-dashboard-load"
                    onClick={() => {
                      loadSnapshotByRunId(snapshot.runId);
                    }}
                    disabled={busy}
                    aria-disabled={busy ? "true" : undefined}
                    aria-label={t("figmaSnapshotWindow.dashboard.loadSnapshotAria", { title })}
                  >
                    {t("figmaSnapshotWindow.dashboard.load")}
                  </button>
                  <button
                    type="button"
                    className="figma-snapshot-dashboard-icon-btn"
                    onClick={() => handleStartRename(snapshot)}
                    disabled={busy}
                    aria-label={t("figmaSnapshotWindow.dashboard.renameSnapshotAria", { title })}
                    title={t("figmaSnapshotWindow.dashboard.renameTitle")}
                  >
                    <EditIcon aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="figma-snapshot-dashboard-icon-btn"
                    onClick={() => handleToggleDetails(snapshot.runId)}
                    aria-expanded={detailsOpen}
                    aria-label={
                      detailsOpen
                        ? t("figmaSnapshotWindow.dashboard.hideMetadataAria", { title })
                        : t("figmaSnapshotWindow.dashboard.showMetadataAria", { title })
                    }
                    title={t("figmaSnapshotWindow.dashboard.metadataTitle")}
                  >
                    <InfoIcon aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="figma-snapshot-dashboard-icon-btn figma-snapshot-dashboard-icon-btn-danger"
                    onClick={() => handleRequestDelete(snapshot.runId)}
                    disabled={busy}
                    aria-label={t("figmaSnapshotWindow.dashboard.deleteSnapshotAria", { title })}
                    title={t("figmaSnapshotWindow.common.delete")}
                  >
                    <TrashIcon aria-hidden="true" />
                  </button>
                </div>
              </div>
              <p className="figma-snapshot-dashboard-item-hint">{snapshot.reductionHint}</p>
              <p className="figma-snapshot-dashboard-item-meta">
                {snapshot.screenCount !== 1
                  ? t("figmaSnapshotWindow.count.screenPlural", { count: snapshot.screenCount })
                  : t("figmaSnapshotWindow.count.screenSingular", { count: snapshot.screenCount })}
                {snapshot.skippedCount > 0
                  ? t("figmaSnapshotWindow.dashboard.skippedCount", {
                      count: snapshot.skippedCount,
                    })
                  : t("figmaSnapshotWindow.dashboard.noSkipped")}
              </p>
              {showScope && (
                <p className="figma-snapshot-dashboard-item-scope">
                  {snapshot.fileKey} · {snapshot.nodeId}
                </p>
              )}
              {renameOpen ? (
                <form
                  className="figma-snapshot-dashboard-rename"
                  onSubmit={(event) => {
                    event.preventDefault();
                    handleRenameSnapshot(snapshot.runId);
                  }}
                >
                  <input
                    type="text"
                    className="figma-snapshot-dashboard-rename-input"
                    value={renameValue}
                    onChange={(event) => setRenameValue(event.target.value)}
                    maxLength={120}
                    disabled={busy}
                    aria-label={t("figmaSnapshotWindow.dashboard.renameInputAria", { title })}
                    placeholder={t("figmaSnapshotWindow.dashboard.renameInputPlaceholder")}
                  />
                  <button
                    type="submit"
                    className="figma-snapshot-dashboard-rename-save"
                    disabled={busy}
                    aria-busy={itemBusy}
                  >
                    {t("figmaSnapshotWindow.common.save")}
                  </button>
                  <button
                    type="button"
                    className="figma-snapshot-dashboard-rename-cancel"
                    onClick={handleCancelRename}
                    disabled={busy}
                  >
                    {t("figmaSnapshotWindow.common.cancel")}
                  </button>
                </form>
              ) : null}
              {deleteOpen ? (
                <div className="figma-snapshot-dashboard-delete-confirm">
                  <span>{t("figmaSnapshotWindow.dashboard.deleteConfirmQuestion")}</span>
                  <button
                    type="button"
                    className="figma-snapshot-dashboard-delete-confirm-btn"
                    onClick={() => handleDeleteSnapshot(snapshot.runId)}
                    disabled={busy}
                    aria-busy={itemBusy}
                  >
                    {t("figmaSnapshotWindow.common.delete")}
                  </button>
                  <button
                    type="button"
                    className="figma-snapshot-dashboard-delete-cancel-btn"
                    onClick={() => setDeleteConfirmRunId(null)}
                    disabled={busy}
                  >
                    {t("figmaSnapshotWindow.common.cancel")}
                  </button>
                </div>
              ) : null}
              {detailsOpen ? (
                <dl className="figma-snapshot-dashboard-details">
                  <div>
                    <dt>{t("figmaSnapshotWindow.fact.run")}</dt>
                    <dd>{snapshot.runId}</dd>
                  </div>
                  <div>
                    <dt>{t("figmaSnapshotWindow.fact.version")}</dt>
                    <dd>{snapshotVersionLabel(snapshot.version, t)}</dd>
                  </div>
                  <div>
                    <dt>{t("figmaSnapshotWindow.fact.integrity")}</dt>
                    <dd title={snapshot.integrityHash}>
                      {shortIntegrityHash(snapshot.integrityHash)}
                    </dd>
                  </div>
                  <div>
                    <dt>{t("figmaSnapshotWindow.fact.structural")}</dt>
                    <dd>{(snapshot.structuralOnlyCount ?? 0).toString()}</dd>
                  </div>
                  {management.updatedAt !== undefined ? (
                    <div>
                      <dt>{t("figmaSnapshotWindow.fact.nameUpdated")}</dt>
                      <dd>{formatDate(management.updatedAt, locale)}</dd>
                    </div>
                  ) : null}
                </dl>
              ) : null}
            </li>
          );
        })}
      </ul>
    );
  };

  const renderViewSourceScreens = (): ReactNode => {
    if (!isScreenScopedSource) {
      return (
        <p className="figma-view-source-empty-title">
          {t("figmaSnapshotWindow.viewSourceMode.screenNotPresent")}
        </p>
      );
    }
    if (summary === null) {
      return (
        <div className="figma-view-source-empty">
          <p className="figma-view-source-empty-title">
            {isLoading
              ? t("figmaSnapshotWindow.viewSourceMode.loadingSelectedView")
              : t("figmaSnapshotWindow.viewSourceMode.notLoaded")}
          </p>
          {!isLoading && snapshotRunId !== undefined && snapshotRunId.length > 0 && (
            <button type="button" className="figma-snapshot-load-btn" onClick={handleLoadStored}>
              {t("figmaSnapshotWindow.viewSourceMode.loadViewButton")}
            </button>
          )}
        </div>
      );
    }
    if (displayedScreens.length === 0) {
      return (
        <div className="lk-empty">
          <p className="lk-empty-body">
            {t("figmaSnapshotWindow.viewSourceMode.screenNotPresent")}
          </p>
        </div>
      );
    }
    return displayedScreens.map((entry) => {
      const imageSrc =
        entry.kind === "rendered"
          ? figmaSnapshotScreenImageUrl(summary.runId, entry.imageIndex)
          : undefined;
      const imageDragPayload: FigmaImageDragPayload | undefined =
        imageSrc === undefined
          ? undefined
          : {
              snapshotRunId: summary.runId,
              screenId: entry.screen.screenId,
              name: entry.screen.name,
              imageSrc,
              ...(sourceWindowId === undefined ? {} : { sourceWindowId }),
            };
      return (
        <FigmaViewSourceCard
          key={entry.screen.screenId}
          name={entry.screen.name}
          screenId={entry.screen.screenId}
          irSummary={entry.screen.irSummary}
          imageSrc={imageSrc}
          imageByteLength={entry.kind === "rendered" ? entry.screen.imageByteLength : undefined}
          structuralReason={entry.kind === "structural" ? entry.screen.reason : undefined}
          snapshotRunId={summary.runId}
          capturedAt={formatDate(summary.fetchedAt, locale)}
          imageDragPayload={imageDragPayload}
        />
      );
    });
  };

  const renderScreenJsonError = (): ReactNode => {
    if (screenJsonState !== "error" || screenJsonError === null) return null;
    return (
      <p className="figma-snapshot-error" role="alert">
        {screenJsonError}
      </p>
    );
  };

  const renderViewSourceMode = (): ReactNode => {
    const sourceName =
      selectedScreenName ??
      (isScreenScopedSource
        ? selectedScreenIds.join(", ")
        : t("figmaSnapshotWindow.viewSourceMode.eyebrow"));
    const canInspectJson =
      inspectableScreenId !== undefined &&
      snapshotRunId !== undefined &&
      snapshotRunId.length > 0 &&
      screenJsonState !== "loading";
    return (
      <section
        className="figma-snapshot-window figma-view-window"
        aria-label={t("figmaSnapshotWindow.viewSourceMode.ariaLabel", { name: sourceName })}
      >
        <div className="figma-view-source-header">
          <div>
            <p className="figma-view-source-eyebrow">
              {t("figmaSnapshotWindow.viewSourceMode.eyebrow")}
            </p>
            <h1 className="figma-view-source-heading" title={sourceName}>
              {sourceName}
            </h1>
          </div>
          <div className="figma-view-source-actions">
            <span className="figma-view-source-badge">
              {t("figmaSnapshotWindow.viewSourceMode.badge")}
            </span>
            <button
              type="button"
              className="figma-view-json-btn"
              onClick={handleInspectJson}
              disabled={!canInspectJson}
              aria-disabled={!canInspectJson ? "true" : undefined}
              aria-busy={screenJsonState === "loading" ? "true" : undefined}
            >
              {screenJsonState === "loading"
                ? t("figmaSnapshotWindow.viewSourceMode.loadingJson")
                : t("figmaSnapshotWindow.viewSourceMode.inspectJson")}
            </button>
          </div>
        </div>

        <div
          id={statusId}
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className="figma-snapshot-status"
        >
          {isLoading && (
            <p className="figma-snapshot-progress">
              {t("figmaSnapshotWindow.viewSourceMode.loadingPreview")}
            </p>
          )}
          {buildState === "error" && errorNotice !== null && (
            <p className="figma-snapshot-error">{errorNotice.detail}</p>
          )}
          {buildState === "done" && summary !== null && (
            <p className="sr-only">
              {t("figmaSnapshotWindow.viewSourceMode.loadedAnnouncement", { name: sourceName })}
            </p>
          )}
        </div>

        {renderViewSourceScreens()}

        {renderScreenJsonError()}

        {screenJsonState === "done" && screenJson !== null ? (
          <section
            className="figma-view-json-inspector"
            aria-label={t("figmaSnapshotWindow.jsonInspector.ariaLabel", {
              name: screenJson.screen.name,
            })}
          >
            <div className="figma-view-json-inspector-header">
              <button
                type="button"
                className="figma-view-json-drag-surface"
                style={JSON_DRAG_BUTTON_STYLE}
                disabled={jsonDragPayload === null}
                draggable={false}
                onDragStart={handleJsonDragStart}
                onDragEnd={handleJsonDragEnd}
                onKeyDown={handleJsonDragSurfaceKeyDown}
                onPointerDown={handleJsonPointerDown}
                onPointerMove={handleJsonPointerMove}
                onPointerUp={handleJsonPointerUp}
                onPointerCancel={handleJsonPointerCancel}
                onMouseDown={handleJsonMouseDown}
                aria-label={t("figmaSnapshotWindow.jsonInspector.createJsonSourceAria", {
                  name: screenJson.screen.name,
                })}
                title={t("figmaSnapshotWindow.jsonInspector.dragJsonTitle", {
                  name: screenJson.screen.name,
                })}
              >
                <p className="figma-view-json-kicker">
                  {t("figmaSnapshotWindow.jsonInspector.kicker")}
                </p>
                <h2 className="figma-view-json-title">{screenJson.screen.screenId}</h2>
                <p className="figma-view-json-meta">
                  {screenJson.screen.kind} · {formatBytes(screenJsonBytes)} ·{" "}
                  {screenJson.relatedLinks.length !== 1
                    ? t("figmaSnapshotWindow.jsonInspector.relatedLinkPlural", {
                        count: screenJson.relatedLinks.length,
                      })
                    : t("figmaSnapshotWindow.jsonInspector.relatedLinkSingular", {
                        count: screenJson.relatedLinks.length,
                      })}
                </p>
              </button>
              <button type="button" className="figma-view-json-copy-btn" onClick={handleCopyJson}>
                {t("figmaSnapshotWindow.jsonInspector.copyJson")}
              </button>
            </div>
            {/* <output> owns role=status; NATIVE_BLOCK_STYLE restores the block box the <p>
                had (#2721). */}
            {screenJsonCopyStatus !== null ? (
              <output className="figma-view-json-copy-status" style={NATIVE_BLOCK_STYLE}>
                {screenJsonCopyStatus}
              </output>
            ) : null}
            <JsonSyntaxBlock
              text={screenJsonText}
              className="figma-view-json-code"
              ariaLabel={t("figmaSnapshotWindow.jsonInspector.screenJsonAriaLabel", {
                screenId: screenJson.screen.screenId,
              })}
            />
          </section>
        ) : null}
      </section>
    );
  };

  if (isViewSourceMode) return renderViewSourceMode();

  const renderAssertiveBuildError = (): ReactNode => {
    if (buildState !== "error" || errorNotice?.assertive !== true) return null;
    return (
      <div
        className="figma-snapshot-error-card"
        role="alert"
        aria-labelledby={`${statusId}-error-title`}
      >
        <p id={`${statusId}-error-title`} className="figma-snapshot-error-title">
          {errorNotice.title}
        </p>
        <p className="figma-snapshot-error-detail">{errorNotice.detail}</p>
        {errorNotice.status === undefined ? null : (
          <p className="figma-snapshot-error-status">{errorNotice.status}</p>
        )}
        {errorNotice.remediation === undefined ? null : (
          <p className="figma-snapshot-error-remediation">{errorNotice.remediation}</p>
        )}
        {errorNotice.tokenConfig === true && openTokenSettings !== undefined ? (
          <button type="button" className="figma-snapshot-error-action" onClick={openTokenSettings}>
            {t("figmaSnapshotWindow.error.openTokenSettings")}
          </button>
        ) : null}
      </div>
    );
  };

  const renderBuildStatus = (): ReactNode => (
    <div
      id={statusId}
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="figma-snapshot-status"
    >
      {isBuilding ? (
        <p className="figma-snapshot-progress">
          {t("figmaSnapshotWindow.status.buildingProgress")}{" "}
          {buildElapsedLabel === null
            ? ""
            : t("figmaSnapshotWindow.status.elapsedSuffix", { elapsed: buildElapsedLabel })}{" "}
          {t("figmaSnapshotWindow.status.largeBoardsNote")}
        </p>
      ) : null}
      {isLoading ? (
        <p className="figma-snapshot-progress">
          {t("figmaSnapshotWindow.status.loadingStoredSnapshot")}
        </p>
      ) : null}
      {buildState === "done" && summary !== null ? (
        <p className="sr-only">
          {t("figmaSnapshotWindow.status.snapshotCompleteAnnouncement", {
            reductionHint: summary.reductionHint,
          })}
        </p>
      ) : null}
      {codeState === "done" && code !== null ? (
        <p className="sr-only">
          {code.fileCount !== 1
            ? t("figmaSnapshotWindow.status.codeGeneratedPlural", { count: code.fileCount })
            : t("figmaSnapshotWindow.status.codeGeneratedSingular", { count: code.fileCount })}
        </p>
      ) : null}
      {buildState === "idle" ? <p className="sr-only" aria-live="polite" /> : null}
      {buildState === "error" && errorNotice !== null && errorNotice.assertive !== true ? (
        <p className="figma-snapshot-error">{errorNotice.detail}</p>
      ) : null}
    </div>
  );

  const renderBuildNotices = (): ReactNode => (
    <>
      {isBuilding ? (
        <div className="figma-snapshot-cancel-row">
          <button type="button" className="figma-snapshot-cancel-btn" onClick={handleCancel}>
            {t("figmaSnapshotWindow.common.cancel")}
          </button>
          <p className="figma-snapshot-cancel-note" role="status" aria-live="polite">
            {t("figmaSnapshotWindow.build.cancelNote")}
          </p>
        </div>
      ) : null}
      {detachedBuild !== null && !busy ? (
        <div className="figma-snapshot-stored-notice">
          <p className="figma-snapshot-stored-text">
            {t("figmaSnapshotWindow.build.detachedNotice")}
          </p>
          <button type="button" className="figma-snapshot-load-btn" onClick={handleReconnect}>
            {t("figmaSnapshotWindow.build.reconnect")}
          </button>
        </div>
      ) : null}
      {buildState === "idle" && summary === null && detachedBuild === null && !showLoadStored ? (
        <div className="figma-snapshot-empty">
          <p className="figma-snapshot-empty-title">{t("figmaSnapshotWindow.empty.title")}</p>
          <ol className="figma-snapshot-empty-steps">
            <li>{t("figmaSnapshotWindow.empty.step1")}</li>
            <li>{t("figmaSnapshotWindow.empty.step2")}</li>
            <li>{t("figmaSnapshotWindow.empty.step3")}</li>
          </ol>
          <p className="figma-snapshot-empty-note">{t("figmaSnapshotWindow.empty.note")}</p>
        </div>
      ) : null}
      {showLoadStored ? (
        <div className="figma-snapshot-stored-notice">
          <p className="figma-snapshot-stored-text">
            {t("figmaSnapshotWindow.storedSnapshot.available")}
          </p>
          <button
            type="button"
            className="figma-snapshot-load-btn"
            onClick={handleLoadStored}
            aria-disabled={isLoading ? "true" : undefined}
            aria-busy={isLoading}
          >
            {isLoading
              ? t("figmaSnapshotWindow.storedSnapshot.loading")
              : t("figmaSnapshotWindow.storedSnapshot.loadButton")}
          </button>
        </div>
      ) : null}
    </>
  );

  const renderSnapshotForm = (): ReactNode => (
    <form className="figma-snapshot-form" onSubmit={handleSubmit} noValidate>
      <label className="figma-snapshot-label" htmlFor={inputId}>
        {t("figmaSnapshotWindow.form.boardLinkLabel")}
      </label>
      <div className="figma-snapshot-input-row">
        <input
          id={inputId}
          type="url"
          className="figma-snapshot-input"
          {...helpTarget("figmaSnapshotWindow.form.boardLinkLabel")}
          placeholder={t("figmaSnapshotWindow.form.boardLinkPlaceholder")}
          value={boardLink}
          onChange={(e) => {
            setBoardLink(e.target.value);
            // Editing the link invalidates any previous error — clear it so stale
            // and current feedback never contradict each other.
            if (errorNotice !== null) setErrorNotice(null);
            if (buildState === "error") setBuildState("idle");
            if (detachedBuild !== null) setDetachedBuild(null);
            if (consentInvalid) setConsentInvalid(false);
          }}
          aria-describedby={linkError !== null ? `${validationId} ${statusId}` : statusId}
          aria-invalid={linkError !== null ? "true" : undefined}
          readOnly={busy}
          autoComplete="off"
          spellCheck={false}
        />
        {/* While busy the button stays enabled (aria-disabled + handler guard) so the
          browser does not drop focus of the just-activated control to <body>. */}
        <button
          type="submit"
          className="figma-snapshot-trigger-btn"
          {...helpTarget("figmaSnapshotWindow.form.snapshotButton")}
          disabled={!linkValid && !busy}
          aria-disabled={!linkValid || busy ? "true" : undefined}
          aria-busy={isBuilding}
        >
          {isBuilding
            ? t("figmaSnapshotWindow.form.building")
            : t("figmaSnapshotWindow.form.snapshotButton")}
        </button>
      </div>
      {linkError !== null && (
        <p id={validationId} className="figma-snapshot-link-error" role="alert">
          {linkError}
        </p>
      )}
      {/* Explicit read-only-scope acknowledgement (#760): recorded server-side before the first
        fetch for a board. The connector reads files + renders images — it never writes. */}
      <label className="figma-snapshot-consent">
        <input
          type="checkbox"
          className="figma-snapshot-consent-checkbox"
          ref={consentRef}
          checked={consentChecked}
          // uiux-fix F038 C210: a consent-blocked snapshot marks THIS control invalid so the
          // error visibly points at the checkbox (focus moves here too, see flagConsentRequired).
          aria-invalid={consentInvalid ? "true" : undefined}
          onChange={(e) => {
            setConsentChecked(e.target.checked);
            // Checking the box answers a consent error — clear stale feedback.
            if (errorNotice !== null) setErrorNotice(null);
            if (buildState === "error") setBuildState("idle");
            setConsentInvalid(false);
          }}
          disabled={isBuilding}
        />
        <span>
          {t("figmaSnapshotWindow.form.consentPrefix")}
          <code>file_content:read</code>
          {t("figmaSnapshotWindow.form.consentSuffix")}{" "}
          <span className="figma-snapshot-consent-required">
            {t("figmaSnapshotWindow.form.consentRequired")}
          </span>
        </span>
      </label>
      <p className="figma-snapshot-hint">{t("figmaSnapshotWindow.form.hint")}</p>
    </form>
  );

  const handleDashboardNavigation = (event: KeyboardEvent<HTMLButtonElement>): void => {
    if (currentScope === null || managementBusy) return;
    let nextTab: SnapshotDashboardTab;
    switch (event.key) {
      case "Home":
        nextTab = "board";
        break;
      case "End":
        nextTab = "recent";
        break;
      case "ArrowLeft":
      case "ArrowRight":
        nextTab = dashboardTab === "board" ? "recent" : "board";
        break;
      default:
        return;
    }
    event.preventDefault();
    setDashboardTab(nextTab);
    (nextTab === "board" ? boardTabRef : recentTabRef).current?.focus();
  };

  const renderSnapshotDashboard = (): ReactNode => (
    <section
      className="figma-snapshot-dashboard"
      aria-label={t("figmaSnapshotWindow.dashboard.eyebrow")}
    >
      <div className="figma-snapshot-dashboard-header">
        <div>
          <p className="figma-snapshot-dashboard-eyebrow">
            {t("figmaSnapshotWindow.dashboard.eyebrow")}
          </p>
          <h2 className="figma-snapshot-dashboard-title">
            {t("figmaSnapshotWindow.dashboard.title")}
          </h2>
        </div>
        <button
          type="button"
          className="figma-snapshot-dashboard-refresh"
          onClick={refreshDashboard}
          disabled={managementBusy || dashboardLoading}
        >
          {t("figmaSnapshotWindow.dashboard.refresh")}
        </button>
      </div>
      <div
        className="figma-snapshot-dashboard-tabs"
        role="tablist"
        aria-label={t("figmaSnapshotWindow.dashboard.tabsAriaLabel")}
      >
        <button
          ref={boardTabRef}
          type="button"
          className="figma-snapshot-dashboard-tab"
          role="tab"
          aria-selected={dashboardTab === "board"}
          aria-controls={`${dashboardId}-panel`}
          id={`${dashboardId}-board-tab`}
          tabIndex={dashboardTab === "board" ? 0 : -1}
          onKeyDown={handleDashboardNavigation}
          onClick={() => {
            if (currentScope !== null) setDashboardTab("board");
          }}
          disabled={currentScope === null || managementBusy}
        >
          {t("figmaSnapshotWindow.dashboard.tabBoard")}
        </button>
        <button
          ref={recentTabRef}
          type="button"
          className="figma-snapshot-dashboard-tab"
          role="tab"
          aria-selected={dashboardTab === "recent"}
          aria-controls={`${dashboardId}-panel`}
          id={`${dashboardId}-recent-tab`}
          tabIndex={dashboardTab === "recent" ? 0 : -1}
          onKeyDown={handleDashboardNavigation}
          disabled={managementBusy}
          onClick={() => {
            setDashboardTab("recent");
          }}
        >
          {t("figmaSnapshotWindow.dashboard.tabRecent")}
        </button>
      </div>
      {snapshotManagementError !== null ? (
        <p
          className="figma-snapshot-dashboard-status figma-snapshot-dashboard-status-error"
          role="alert"
        >
          {snapshotManagementError}
        </p>
      ) : null}
      {dashboardTab === "board" ? (
        <div
          id={`${dashboardId}-panel`}
          className="figma-snapshot-dashboard-panel"
          role="tabpanel"
          aria-labelledby={`${dashboardId}-board-tab`}
        >
          {currentScope === null
            ? renderDashboardList(
                [],
                false,
                null,
                t("figmaSnapshotWindow.dashboard.noBoardSelectedTitle"),
                t("figmaSnapshotWindow.dashboard.noBoardSelectedDetail"),
                false,
              )
            : renderDashboardList(
                dashboardSnapshots,
                dashboardLoading,
                dashboardError,
                t("figmaSnapshotWindow.dashboard.noBoardSnapshotsTitle"),
                t("figmaSnapshotWindow.dashboard.noBoardSnapshotsDetail"),
                false,
              )}
        </div>
      ) : (
        <div
          id={`${dashboardId}-panel`}
          className="figma-snapshot-dashboard-panel"
          role="tabpanel"
          aria-labelledby={`${dashboardId}-recent-tab`}
        >
          {renderDashboardList(
            dashboardSnapshots,
            dashboardLoading,
            dashboardError,
            t("figmaSnapshotWindow.dashboard.noRecentSnapshotsTitle"),
            t("figmaSnapshotWindow.dashboard.noRecentSnapshotsDetail"),
            true,
          )}
        </div>
      )}
    </section>
  );

  const renderSnapshotWorkspace = (): ReactNode => (
    <section className="figma-snapshot-window" aria-label={t("figmaSnapshotWindow.railLabel")}>
      {/* ── Board link input ────────────────────────────────────────────── */}
      {renderSnapshotForm()}

      {renderAssertiveBuildError()}
      {renderBuildStatus()}
      {renderBuildNotices()}
      {renderSnapshotDashboard()}

      {/* ── Snapshot summary ──────────────────────────────────────────────── */}
      {/* Fix #2: render the result section whenever summary !== null (not only when
          buildState==="done") so a failed re-snapshot does not orphan the previous result.
          Building/error overlay status is shown inside the result section itself. */}
      {summary !== null && (
        <div className="figma-snapshot-result">
          {/* Reduction info */}
          <div className="figma-snapshot-reduction">
            <div className="figma-snapshot-result-head">
              <div>
                <h2
                  className="figma-snapshot-result-title"
                  title={snapshotDisplayName(summary, t, locale)}
                >
                  {snapshotDisplayName(summary, t, locale)}
                </h2>
                <p className="figma-snapshot-result-run">{summary.runId}</p>
              </div>
              <span className="figma-snapshot-result-hash" title={summary.integrityHash}>
                {shortIntegrityHash(summary.integrityHash)}
              </span>
            </div>
            <p className="figma-snapshot-reduction-hint">{summary.reductionHint}</p>
            {/* uiux-fix F045 C250: snapshot age — the information the re-snapshot
                decision hinges on. Same date presenter as the rest of the app. */}
            <p className="figma-snapshot-captured-at">
              {t("figmaSnapshotWindow.result.captured", {
                date: formatDate(summary.fetchedAt, locale),
              })}
            </p>
            <dl className="figma-snapshot-result-metadata">
              <div>
                <dt>{t("figmaSnapshotWindow.fact.file")}</dt>
                <dd>{summary.fileKey}</dd>
              </div>
              <div>
                <dt>{t("figmaSnapshotWindow.fact.node")}</dt>
                <dd>{summary.nodeId}</dd>
              </div>
              <div>
                <dt>{t("figmaSnapshotWindow.fact.version")}</dt>
                <dd>{snapshotVersionLabel(summary.version, t)}</dd>
              </div>
              {summaryManagement.updatedAt !== undefined ? (
                <div>
                  <dt>{t("figmaSnapshotWindow.fact.nameUpdated")}</dt>
                  <dd>{formatDate(summaryManagement.updatedAt, locale)}</dd>
                </div>
              ) : null}
            </dl>
            {isScreenScopedSource && (
              <p className="figma-snapshot-scope-note">
                {t("figmaSnapshotWindow.result.scopeNote", {
                  scope: selectedScreenName ?? selectedScreenIds.join(", "),
                })}
              </p>
            )}
            {summary.skippedCount > 0 && (
              <p className="figma-snapshot-skipped-notice">
                {summary.skippedCount !== 1
                  ? t("figmaSnapshotWindow.result.skippedPlural", {
                      count: summary.skippedCount,
                    })
                  : t("figmaSnapshotWindow.result.skippedSingular", {
                      count: summary.skippedCount,
                    })}
              </p>
            )}
          </div>

          {/* Fix #2: Re-snapshot uses aria-disabled + guard so it never unmounts mid-action. */}
          <button
            type="button"
            className="figma-snapshot-resnapshot-btn"
            {...helpTarget("figmaSnapshotWindow.result.resnapshotButton")}
            onClick={handleResnapshot}
            aria-disabled={busy ? "true" : undefined}
            aria-busy={isBuilding}
            aria-label={t("figmaSnapshotWindow.result.resnapshotAria")}
          >
            {isBuilding
              ? t("figmaSnapshotWindow.form.building")
              : t("figmaSnapshotWindow.result.resnapshotButton")}
          </button>

          {/* Design-to-code (#755): generate reviewable HTML/CSS + design tokens from the stored
              snapshot. Deterministic + model-free server-side; the result is a proposal for review. */}
          <div className="figma-snapshot-codegen">
            <div className="figma-snapshot-codegen-actions">
              <button
                type="button"
                className="figma-snapshot-codegen-btn"
                onClick={handleGenerateCode}
                aria-disabled={codeState === "generating" || busy ? "true" : undefined}
                aria-busy={codeState === "generating"}
              >
                {codeState === "generating"
                  ? t("figmaSnapshotWindow.codegen.generating")
                  : t("figmaSnapshotWindow.codegen.generateButton")}
              </button>
              {codeState === "generating" && (
                <button
                  type="button"
                  className="figma-snapshot-codegen-cancel-btn"
                  onClick={handleCancelCodegen}
                >
                  {t("figmaSnapshotWindow.common.cancel")}
                </button>
              )}
            </div>
            {codeState === "error" && codeError !== null && (
              <p className="figma-snapshot-error" role="alert">
                {codeError}
              </p>
            )}
            {codeState === "done" && code !== null && (
              <div className="figma-snapshot-code-result">
                <p className="figma-snapshot-code-summary">
                  {code.fileCount !== 1
                    ? t("figmaSnapshotWindow.codegen.reviewableFilePlural", {
                        count: code.fileCount,
                      })
                    : t("figmaSnapshotWindow.codegen.reviewableFileSingular", {
                        count: code.fileCount,
                      })}{" "}
                  (
                  {code.screenCount !== 1
                    ? t("figmaSnapshotWindow.count.screenPlural", { count: code.screenCount })
                    : t("figmaSnapshotWindow.count.screenSingular", { count: code.screenCount })}
                  ;{" "}
                  {t("figmaSnapshotWindow.codegen.screenBreakdown", {
                    rendered: code.renderedScreenCount,
                    structural: code.structuralScreenCount,
                    unparseable: code.unparseableScreenCount,
                  })}
                  , {code.adapterName}) {t("figmaSnapshotWindow.codegen.proposalNote")}
                </p>
                {code.files.map((file) => (
                  <details key={file.path} className="figma-snapshot-code-file">
                    <summary className="figma-snapshot-code-file-path">{file.path}</summary>
                    <pre className="figma-snapshot-code-file-contents">
                      <code>{file.contents}</code>
                    </pre>
                  </details>
                ))}
              </div>
            )}
          </div>

          {/* PAT scopes info + Fix #3: revoke action ─ operator-facing */}
          <details className="figma-snapshot-scopes">
            <summary className="figma-snapshot-scopes-summary">
              {t("figmaSnapshotWindow.scopes.summary")}
            </summary>
            <ul className="figma-snapshot-scopes-list">
              <li>
                <code>file_content:read</code>{" "}
                {t("figmaSnapshotWindow.scopes.readScopeDescription")}
              </li>
            </ul>
            <p className="figma-snapshot-scopes-note">
              {t("figmaSnapshotWindow.scopes.tokenSourcePrefix")} <code>FIGMA_ACCESS_TOKEN</code>{" "}
              {t("figmaSnapshotWindow.scopes.tokenSourceSuffix")}
            </p>
            {/* Fix #3: two-step inline confirm for PAT revoke.
                Revoke removes the stored encrypted PAT from the server vault (#758). */}
            <div className="figma-snapshot-revoke-row">
              {revokeConfirming ? (
                <span className="figma-snapshot-revoke-confirm">
                  <span className="figma-snapshot-revoke-confirm-label">
                    {t("figmaSnapshotWindow.revoke.confirmQuestion")}
                  </span>
                  <button
                    ref={revokeConfirmRef}
                    type="button"
                    className="figma-snapshot-revoke-confirm-btn"
                    onClick={handleRevokeConfirmed}
                  >
                    {t("figmaSnapshotWindow.revoke.confirmYes")}
                  </button>
                  <button
                    type="button"
                    className="figma-snapshot-revoke-cancel-btn"
                    onClick={handleRevokeCancel}
                  >
                    {t("figmaSnapshotWindow.common.cancel")}
                  </button>
                </span>
              ) : (
                <button
                  ref={revokeTriggerRef}
                  type="button"
                  className="figma-snapshot-revoke-btn"
                  disabled={revokePending}
                  aria-busy={revokePending}
                  onClick={() => {
                    setRevokeConfirming(true);
                    setRevokeStatus(null);
                    setRevokeError(null);
                  }}
                >
                  {t("figmaSnapshotWindow.revoke.trigger")}
                </button>
              )}
              {/* aria-live status region for revoke outcome */}
              <p
                className="figma-snapshot-revoke-status"
                role="status"
                aria-live="polite"
                aria-atomic="true"
              >
                {revokeStatus ?? revokeError ?? ""}
              </p>
            </div>
          </details>

          {/* Screen gallery */}
          {displayedScreens.length > 0 ? (
            <>
              <section
                className="figma-snapshot-gallery"
                aria-label={galleryAriaLabel({
                  displayedCount: displayedScreens.length,
                  isScreenScopedSource,
                  totalCount: totalScreenSummaryCount,
                  t,
                })}
              >
                {displayedScreens.slice(0, visibleScreenCount).map((entry, displayIndex) => {
                  const onAddSource =
                    openScreenSource === undefined
                      ? undefined
                      : () =>
                          openScreenSource({
                            snapshotRunId: summary.runId,
                            screenId: entry.screen.screenId,
                            name: entry.screen.name,
                          });
                  const dragPayload: FigmaViewDragPayload = {
                    snapshotRunId: summary.runId,
                    screenId: entry.screen.screenId,
                    name: entry.screen.name,
                  };
                  return entry.kind === "rendered" ? (
                    <ScreenCard
                      key={entry.screen.screenId}
                      index={displayIndex}
                      screenId={entry.screen.screenId}
                      name={entry.screen.name}
                      irSummary={entry.screen.irSummary}
                      imageSrc={figmaSnapshotScreenImageUrl(summary.runId, entry.imageIndex)}
                      imageByteLength={entry.screen.imageByteLength}
                      onAddSource={onAddSource}
                      isSourceSelected={selectedScreenIdSet.has(entry.screen.screenId)}
                      dragPayload={dragPayload}
                    />
                  ) : (
                    <ScreenCard
                      key={entry.screen.screenId}
                      index={displayIndex}
                      screenId={entry.screen.screenId}
                      name={entry.screen.name}
                      irSummary={entry.screen.irSummary}
                      structuralReason={entry.screen.reason}
                      onAddSource={onAddSource}
                      isSourceSelected={selectedScreenIdSet.has(entry.screen.screenId)}
                      dragPayload={dragPayload}
                    />
                  );
                })}
              </section>
              {visibleScreenCount < displayedScreens.length ? (
                <button
                  type="button"
                  className="figma-snapshot-gallery-more"
                  onClick={() =>
                    setVisibleScreenCount((count) =>
                      Math.min(count + INITIAL_GALLERY_LIMIT, displayedScreens.length),
                    )
                  }
                >
                  {t("figmaSnapshotWindow.gallery.showMore")}
                </button>
              ) : null}
            </>
          ) : (
            <div className="lk-empty">
              <p className="lk-empty-body">
                {isScreenScopedSource
                  ? t("figmaSnapshotWindow.viewSourceMode.screenNotPresent")
                  : t("figmaSnapshotWindow.gallery.noScreensCaptured")}
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );

  return renderSnapshotWorkspace();
}

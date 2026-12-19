"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CLIENT_STAGE_DURATION_MS_MAX,
  clientPaneResizeWidthBucket,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  paneResizerRatio,
  type PaneResizeInput,
  type PaneResizerDragPoint,
} from "../shared/PaneResizer";

/** The changed files list's share of the changes section, in percent (#4869). */
export const CHANGES_SPLIT_MIN = 20;
export const CHANGES_SPLIT_MAX = 75;
const CHANGES_SPLIT_DEFAULT = 32;
export const CHANGES_SPLIT_STEP = 2;
export const CHANGES_SPLIT_LARGE_STEP = 10;
/** The CSS custom property the changes layout reads the list's share from. */
export const CHANGES_SPLIT_PROPERTY = "--changes-files-share";
/** A keyboard resize is one resize until the keys rest this long. */
const CHANGES_SPLIT_KEYBOARD_SETTLE_MS = 800;

// The share each Coding Workbench window last chose, by its slot, for the life of the page. A
// Workbench whose run reloads its changes, or that closes and opens its changes again, keeps it.
const rememberedSplits = new Map<number, number>();

/** Test seam: forget every remembered share. */
export function resetRememberedChangesSplits(): void {
  rememberedSplits.clear();
}

function clampChangesSplit(value: number): number {
  if (!Number.isFinite(value)) return CHANGES_SPLIT_DEFAULT;
  return Math.min(CHANGES_SPLIT_MAX, Math.max(CHANGES_SPLIT_MIN, value));
}

interface ResizeEvidence {
  readonly correlationId: string;
  readonly input: PaneResizeInput;
  readonly startedAt: number;
}

const PANE = "workbench-changed-files";

// i18n-exempt: body-free Activity Log evidence, never rendered. No file name leaves the page.
function startResizeEvidence(input: PaneResizeInput): ResizeEvidence {
  const correlationId = newClientCorrelationId();
  reportClientDiagnostic("Coding Workbench pane resize started.", {
    correlationId,
    stageReport: {
      stage: "workbench pane resize",
      phase: "started",
      ordinal: 1,
      paneResize: { pane: PANE, input },
    },
  });
  return { correlationId, input, startedAt: performance.now() };
}

function settleResizeEvidence(evidence: ResizeEvidence, share: number): void {
  reportClientDiagnostic("Coding Workbench pane resize settled.", {
    correlationId: evidence.correlationId,
    stageReport: {
      stage: "workbench pane resize",
      phase: "settled",
      ordinal: 1,
      durationMs: Math.min(
        CLIENT_STAGE_DURATION_MS_MAX,
        Math.max(0, Math.round(performance.now() - evidence.startedAt)),
      ),
      paneResize: {
        pane: PANE,
        input: evidence.input,
        widthBucket: clientPaneResizeWidthBucket(share),
      },
    },
  });
}

export interface ChangesSplit {
  readonly share: number;
  readonly onDragMove: (point: PaneResizerDragPoint) => void;
  readonly onDragEnd: () => void;
  readonly onStep: (delta: number) => void;
}

// Arrow-key steps commit at once; the steps of one burst are one resize in the Activity Log.
function useKeyboardSteps(
  commit: (next: number) => void,
  shareRef: { readonly current: number },
): (delta: number) => void {
  const pendingRef = useRef<{ evidence: ResizeEvidence; timer: number } | null>(null);
  const settle = useCallback((): void => {
    const pending = pendingRef.current;
    if (pending === null) return;
    pendingRef.current = null;
    window.clearTimeout(pending.timer);
    settleResizeEvidence(pending.evidence, shareRef.current);
  }, [shareRef]);
  // A burst still resting when the section unmounts is finished there, not lost.
  useEffect(() => settle, [settle]);
  return useCallback(
    (delta: number): void => {
      commit(clampChangesSplit(shareRef.current + delta));
      const pending = pendingRef.current;
      if (pending !== null) window.clearTimeout(pending.timer);
      pendingRef.current = {
        evidence: pending?.evidence ?? startResizeEvidence("keyboard"),
        timer: window.setTimeout(settle, CHANGES_SPLIT_KEYBOARD_SETTLE_MS),
      };
    },
    [commit, settle, shareRef],
  );
}

/**
 * The divider between the changed files list and the diff of one Coding Workbench window. A drag
 * writes its preview straight to the layout's custom property and commits once it ends; a keyboard
 * step commits at once. Each finished resize reports one body-free `workbench pane resize` stage.
 */
export function useChangesSplit(slot: number): ChangesSplit {
  const [share, setShare] = useState(() => rememberedSplits.get(slot) ?? CHANGES_SPLIT_DEFAULT);
  const shareRef = useRef(share);
  const dragRef = useRef<{ evidence: ResizeEvidence; share: number } | null>(null);
  const commit = useCallback(
    (next: number): void => {
      shareRef.current = next;
      rememberedSplits.set(slot, next);
      setShare(next);
    },
    [slot],
  );
  const onStep = useKeyboardSteps(commit, shareRef);

  const onDragMove = useCallback((point: PaneResizerDragPoint): void => {
    const next = clampChangesSplit(paneResizerRatio("vertical", point));
    point.container.style.setProperty(CHANGES_SPLIT_PROPERTY, `${String(next)}%`);
    if (dragRef.current === null) {
      dragRef.current = { evidence: startResizeEvidence("pointer"), share: next };
    } else {
      dragRef.current.share = next;
    }
  }, []);

  const onDragEnd = useCallback((): void => {
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag === null) return;
    commit(drag.share);
    settleResizeEvidence(drag.evidence, drag.share);
  }, [commit]);

  return { share, onDragMove, onDragEnd, onStep };
}

"use client";

import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { ComposerEditorController } from "./composer-editor-controller";
import type { ComposerKeyEvent, MarkdownComposerProps } from "./composer-editor-types";
import styles from "./MarkdownComposer.module.css";

interface PendingChange {
  readonly owner: ComposerEditorController | null;
  readonly value: string;
  readonly cursor: number;
  readonly revision: number | undefined;
}

interface ComposerAcknowledgement {
  readonly value: string;
  revision: number | undefined;
}

interface ComposerValueSnapshot {
  readonly value: string;
  readonly revision: number | undefined;
}

function valueSnapshot(props: MarkdownComposerProps): ComposerValueSnapshot {
  return { value: props.value, revision: props.valueRevision };
}

function publishComposerDraft(
  current: RefObject<MarkdownComposerProps>,
  publishedValues: RefObject<ComposerAcknowledgement[]>,
  value: string,
  cursor: number,
): void {
  const acknowledgement: ComposerAcknowledgement = { value, revision: undefined };
  publishedValues.current.push(acknowledgement);
  const revision = current.current.onChange(value, cursor);
  if (typeof revision === "number") acknowledgement.revision = revision;
}

const DRAFT_PUBLICATION_DELAY_MS = 16;

function useComposerUnloadFlush(flush: () => boolean): void {
  useLayoutEffect(() => {
    const publish = (): void => {
      if (!flush()) return;
      reportClientDiagnostic("Keiko composer departure flushed the current draft.", {
        composerActivity: "literal-input-preserved",
      });
    };
    const visibilityChanged = (): void => {
      if (document.visibilityState === "hidden") publish();
    };
    // Publish the editor's final frame before the Chat draft persistence listener runs.
    window.addEventListener("beforeunload", publish, true);
    window.addEventListener("pagehide", publish, true);
    document.addEventListener("visibilitychange", visibilityChanged, true);
    return (): void => {
      window.removeEventListener("beforeunload", publish, true);
      window.removeEventListener("pagehide", publish, true);
      document.removeEventListener("visibilitychange", visibilityChanged, true);
    };
  }, [flush]);
}

function useDeferredComposerChange(
  controller: RefObject<ComposerEditorController | null>,
  current: RefObject<MarkdownComposerProps>,
  publishedValues: RefObject<ComposerAcknowledgement[]>,
): {
  publishChange: (value: string, cursor: number) => void;
  /** Drops the frame that waits; says whether there was one. */
  cancel: () => boolean;
  cancelReplaced: (props: MarkdownComposerProps) => void;
} {
  const pending = useRef<PendingChange | null>(null);
  const pendingTimer = useRef<number | null>(null);
  const cancel = useCallback((): boolean => {
    const waited = pending.current !== null;
    if (pendingTimer.current !== null) window.clearTimeout(pendingTimer.current);
    pendingTimer.current = null;
    pending.current = null;
    return waited;
  }, []);
  const flush = useCallback((): boolean => {
    const change = pending.current;
    cancel();
    if (!change?.owner || controller.current !== change.owner) return false;
    publishComposerDraft(current, publishedValues, change.value, change.cursor);
    return true;
  }, [cancel, controller, current, publishedValues]);
  useComposerUnloadFlush(flush);
  const publishChange = useCallback(
    (value: string, cursor: number): void => {
      const owner = controller.current;
      // The owner of the draft learns of the edit now. Only drawing it waits for the next frame, so
      // a saved draft that arrives in between meets the typed text instead of replacing it.
      const revision = current.current.onInput?.(value);
      pending.current = { owner, value, cursor, revision };
      if (pendingTimer.current !== null) return;
      pendingTimer.current = window.setTimeout(flush, DRAFT_PUBLICATION_DELAY_MS);
    },
    [controller, current, flush],
  );
  const cancelReplaced = useCallback(
    (props: MarkdownComposerProps): void => {
      if (!drawsPendingEdit(props, pending.current)) cancel();
    },
    [cancel],
  );
  return { publishChange, cancel, cancelReplaced };
}

// The owner drew this very edit for another reason before its frame ended. Its publication still
// has to run, because it also moves what depends on the cursor.
function drawsPendingEdit(props: MarkdownComposerProps, pending: PendingChange | null): boolean {
  return (
    pending?.revision !== undefined &&
    pending.revision === props.valueRevision &&
    pending.value === props.value
  );
}

function olderComposerRevision(
  revision: number | undefined,
  previous: number | undefined,
): boolean {
  return revision !== undefined && previous !== undefined && revision < previous;
}

function shouldApplyDraft(
  props: MarkdownComposerProps,
  previous: RefObject<ComposerValueSnapshot>,
  publishedValues: RefObject<ComposerAcknowledgement[]>,
): boolean {
  if (olderComposerRevision(props.valueRevision, previous.current.revision)) return false;
  const acknowledged = publishedValues.current.findIndex(
    (entry) =>
      entry.value === props.value &&
      (entry.revision === undefined || entry.revision === props.valueRevision),
  );
  const unchanged =
    previous.current.value === props.value && previous.current.revision === props.valueRevision;
  previous.current = valueSnapshot(props);
  if (acknowledged >= 0) publishedValues.current.splice(0, acknowledged + 1);
  else if (!unchanged) publishedValues.current = [];
  return !unchanged && acknowledged < 0;
}

function useComposerKeyDown(
  controller: RefObject<ComposerEditorController | null>,
  current: RefObject<MarkdownComposerProps>,
  publishedValues: RefObject<ComposerAcknowledgement[]>,
  cancel: () => boolean,
): (event: ComposerKeyEvent, value: string) => void {
  return useCallback(
    (event: ComposerKeyEvent, value: string): void => {
      const isEnter =
        event.key === "Enter" &&
        !event.shiftKey &&
        !event.isComposing &&
        !event.nativeEvent?.isComposing;
      if (isEnter && (cancel() || value !== current.current.value)) {
        flushSync(() =>
          publishComposerDraft(
            current,
            publishedValues,
            value,
            controller.current?.selectionStart ?? -1,
          ),
        );
        reportClientDiagnostic("Keiko composer Enter flushed the current draft.", {
          composerActivity: "literal-input-preserved",
        });
      }
      current.current.onKeyDown(event, value);
    },
    [cancel, controller, current, publishedValues],
  );
}

export function MarkdownComposer(props: MarkdownComposerProps): ReactNode {
  const host = useRef<HTMLDivElement>(null);
  const controller = useRef<ComposerEditorController | null>(null);
  const current = useRef(props);
  const publishedValues = useRef<ComposerAcknowledgement[]>([]);
  const previousValue = useRef(valueSnapshot(props));
  const [notice, setNotice] = useState("");
  const { publishChange, cancel, cancelReplaced } = useDeferredComposerChange(
    controller,
    current,
    publishedValues,
  );
  const onKeyDown = useComposerKeyDown(controller, current, publishedValues, cancel);
  useLayoutEffect(() => {
    current.current = props;
  });
  useLayoutEffect(() => {
    if (!host.current) return;
    const editor = new ComposerEditorController(
      host.current,
      { ...current.current, onChange: publishChange, onKeyDown },
      setNotice,
    );
    controller.current = editor;
    previousValue.current = valueSnapshot(current.current);
    publishedValues.current = [];
    const inputRef = current.current.inputRef;
    inputRef.current = editor;
    return (): void => {
      editor.destroy();
      cancel();
      publishedValues.current = [];
      controller.current = null;
      inputRef.current = null;
    };
  }, [props.documentKey, publishChange, onKeyDown, cancel]);
  useLayoutEffect(() => {
    const applyValue = shouldApplyDraft(props, previousValue, publishedValues);
    if (applyValue) cancelReplaced(props);
    controller.current?.update({ ...props, onChange: publishChange, onKeyDown }, applyValue);
  });
  return (
    <div className={styles.cmpRoot} data-markdown-composer-scope="">
      <div ref={host} />
      {notice && <output className={styles.cmpNotice}>{notice}</output>}
    </div>
  );
}

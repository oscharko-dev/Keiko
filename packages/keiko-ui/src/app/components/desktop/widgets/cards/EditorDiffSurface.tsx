"use client";

/**
 * Client-only generated-test diff review surface for the editor card (Issue #1202).
 *
 * The host builds the patch-preview model from the governed BFF response and renders it through the
 * existing `KeikoDiffEditor` (#1195). This wrapper only ensures the local Monaco runtime is available;
 * patch apply and verification stay disabled by the host-provided action availability.
 */
import { useEffect, useMemo, useState, type ReactElement } from "react";
import {
  buildPatchPreview,
  KeikoDiffEditor,
  type EditorPatchFileChange,
  type EditorRuntimeStatus,
  type KeikoDiffEditorProps,
  type KeikoEditorLoadState,
  type EditorPreviewedPatch,
  type EditorTextEdit,
  type PatchPreviewModel,
  type PatchPreviewSource,
} from "@oscharko-dev/keiko-editor";
import type {
  WorkspaceReplacePreviewEdit,
  WorkspaceReplacePreviewFileEdit,
  WorkspaceReplacePreviewResponse,
} from "@oscharko-dev/keiko-contracts";

import {
  areMonacoLanguagesReady,
  ensureMonacoLanguages,
  ensureMonacoRuntime,
} from "./editorMonacoRuntime";
import { useTranslate } from "@/lib/i18n";
import { clientErrorSummary } from "@/lib/client-error-summary";

// F29: a code-owned runtime notice. The activity log admits exactly this shape, so it names how many
// languages the diff needed and the error's class name, never the error's message.
export function diffLanguageLoadNotice(languageCount: number, error: unknown): string {
  const errorClass = clientErrorSummary(error);
  return `diff-language-load-failed (count=${String(languageCount)}, error=${errorClass})`; // i18n-exempt: console-only operator diagnostic, never rendered to the end user
}

export type EditorDiffSurfaceProps = Omit<KeikoDiffEditorProps, "loadState"> & {
  readonly loadState: KeikoEditorLoadState;
};

function replaceEditToEditorEdit(edit: WorkspaceReplacePreviewEdit): EditorTextEdit {
  return {
    range: {
      start: { line: edit.range.startLine - 1, column: edit.range.startColumn - 1 },
      end: { line: edit.range.endLine - 1, column: edit.range.endColumn - 1 },
    },
    newText: edit.newText,
  };
}

function replaceFileToPatchChange(file: WorkspaceReplacePreviewFileEdit): EditorPatchFileChange {
  return {
    uri: file.path,
    edits: file.edits.map(replaceEditToEditorEdit),
    isNewFile: false,
    isDeletion: false,
  };
}

export function buildWorkspaceReplacePatchModel(
  response: WorkspaceReplacePreviewResponse,
  sources: Readonly<Record<string, PatchPreviewSource>>,
): PatchPreviewModel {
  const patch: EditorPreviewedPatch = {
    patchId: "workspace-replace-preview",
    status: "previewed",
    provenance: { origin: "applied-patch" },
    changes: response.files.map(replaceFileToPatchChange),
  };
  const model = buildPatchPreview({ patch, sources });
  const omittedFileCount = model.omittedFileCount + response.omittedFileCount;
  return {
    ...model,
    omittedFileCount,
    totalFileCount: model.totalFileCount + response.omittedFileCount,
    // #2906 round-3 review: response.truncated is the union of every upstream search
    // incompleteness cause (see WorkspaceReplacePreviewResponse.searchTruncationReasons's doc
    // comment) -- not only omittedFileCount, which counts solely the files this preview's own
    // maxFiles cap dropped. A response can be truncated (e.g. "match-cap" mid-file) with
    // omittedFileCount === 0; without folding response.truncated in here too, that read as a
    // complete preview and could be applied without warning even though a match may be missing.
    truncated: model.truncated || omittedFileCount > 0 || response.truncated,
  };
}

// Resolves the effective load state: an unsupported runtime always reports its error, a
// supported runtime waits for diff languages to finish loading, and otherwise defers to the
// host-provided load state.
export function resolveLoadState(
  runtime: EditorRuntimeStatus,
  languagesReady: boolean,
  hostLoadState: KeikoEditorLoadState,
): KeikoEditorLoadState {
  if (!runtime.supported) {
    return { status: "error", message: runtime.message };
  }
  if (!languagesReady) {
    return { status: "loading" };
  }
  return hostLoadState;
}

export default function EditorDiffSurface(props: EditorDiffSurfaceProps): ReactElement {
  const t = useTranslate();
  const paneLabels = useMemo(
    (): { original: string; modified: string } => ({
      original: t("editor.diff.original"),
      modified: t("editor.diff.modified"),
    }),
    [t],
  );
  const runtime = ensureMonacoRuntime();
  const onRuntimeError = props.onRuntimeError;
  const languages = useMemo(
    () =>
      Array.from(new Set(props.model.files.map((file) => file.language))).sort((a, b) =>
        a.localeCompare(b),
      ),
    [props.model.files],
  );
  const languageKey = languages.join("\0");
  const [languagesReady, setLanguagesReady] = useState(() => areMonacoLanguagesReady(languages));

  useEffect(() => {
    if (!runtime.supported) {
      setLanguagesReady(true);
      return;
    }
    if (areMonacoLanguagesReady(languages)) {
      setLanguagesReady(true);
      return;
    }
    let cancelled = false;
    setLanguagesReady(false);
    void ensureMonacoLanguages(languages)
      .catch((error: unknown) => {
        onRuntimeError?.(diffLanguageLoadNotice(languages.length, error));
      })
      .finally(() => {
        if (!cancelled) {
          setLanguagesReady(true);
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, [languageKey, languages, onRuntimeError, runtime.supported]);

  const loadState = resolveLoadState(runtime, languagesReady, props.loadState);

  return <KeikoDiffEditor {...props} paneLabels={paneLabels} loadState={loadState} />;
}

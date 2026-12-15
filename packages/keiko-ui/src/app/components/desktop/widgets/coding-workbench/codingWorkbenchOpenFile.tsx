"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ClientCodingWorkbenchDiffSurface } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import type { OpenEditorFileRequest, OpenEditorFileResult } from "../../hooks/useWorkspace.types";
import type { DiffOpenFile } from "../cards/shared/diffView";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";

// A Workbench diff names files of the run's workspace. Its file header opens such a file in the
// ordinary Editor, at the first changed line, so a person reads or edits the whole file beside the
// run. The Editor stays the human-operated file editor (ADR-0061): nothing here gives the agent an
// Editor surface. The window provides the root the diff's paths are relative to; without one, or
// without an Editor to open, a header keeps showing its path as text.

interface OpenFileTarget {
  readonly root: string;
  readonly openEditorFile: (request: OpenEditorFileRequest) => OpenEditorFileResult;
}

const CodingWorkbenchOpenFileContext = createContext<OpenFileTarget | null>(null);

export function CodingWorkbenchOpenFileProvider({
  root,
  openEditorFile,
  children,
}: {
  /** The root the Workbench's diff paths are relative to: the run's own workspace. */
  readonly root: string | null;
  readonly openEditorFile: ((request: OpenEditorFileRequest) => OpenEditorFileResult) | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const target = useMemo(
    () => (root === null || openEditorFile === undefined ? null : { root, openEditorFile }),
    [root, openEditorFile],
  );
  return (
    <CodingWorkbenchOpenFileContext.Provider value={target}>
      {children}
    </CodingWorkbenchOpenFileContext.Provider>
  );
}

/** How a diff of this surface opens its files, or none where the window provides no target. */
export function useCodingWorkbenchOpenFile(
  surface: ClientCodingWorkbenchDiffSurface,
): DiffOpenFile | undefined {
  const target = useContext(CodingWorkbenchOpenFileContext);
  const t = useCodingWorkbenchTranslate();
  return useMemo(() => {
    // An answer's diff is model text: its paths need not name files of the run, so only the run's
    // own changes and tool results open files. A tool result's diff is one earlier call's change:
    // nothing proves the file still holds those lines, so it opens without a line jump (#4698).
    if (target === null || surface === "answer-diff") return undefined;
    return {
      label: (path: string): string => t("codingWorkbench.diff.openInEditor", { path }),
      open: (path: string, line: number | undefined): void => {
        const jumpTo = surface === "tool-diff" ? undefined : line;
        const result = target.openEditorFile({
          root: target.root,
          path,
          ...(jumpTo === undefined ? {} : { lineStart: jumpTo }),
        });
        reportCodingWorkbenchInteraction({
          interaction: "file-opened-in-editor",
          surface,
          opened: result.ok,
        });
      },
    };
  }, [target, surface, t]);
}

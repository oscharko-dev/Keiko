"use client";

import { createContext, useContext, useMemo } from "react";
import type { ClientCodingWorkbenchDiffSurface } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import type { DiffLineComment, DiffLineSide } from "../cards/shared/diffView";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";

// A changed line in a Workbench diff can be named in the person's next message: its line number
// adds a reference to the composer and moves the focus there. The person writes the comment and
// sends it as any follow-up or new task, in the mode they chose; nothing is sent from the diff.

/** Adds a line reference to the composer's draft. */
export type AddLineReference = (reference: string) => void;

const CodingWorkbenchLineCommentContext = createContext<AddLineReference | null>(null);

export const CodingWorkbenchLineCommentProvider = CodingWorkbenchLineCommentContext.Provider;

/** How a diff of this surface refers to its changed lines, or none outside a composer's window. */
export function useCodingWorkbenchLineComment(
  surface: ClientCodingWorkbenchDiffSurface,
): DiffLineComment | undefined {
  const add = useContext(CodingWorkbenchLineCommentContext);
  const t = useCodingWorkbenchTranslate();
  return useMemo(() => {
    if (add === null) return undefined;
    // A path is shown inside inline code; a backtick in it would end that span early.
    const reference = (rawPath: string, side: DiffLineSide, line: number): string => {
      const path = rawPath.replaceAll("`", "'");
      return side === "new"
        ? t("codingWorkbench.diff.lineReference.added", { path, line })
        : t("codingWorkbench.diff.lineReference.removed", { path, line });
    };
    return {
      label: (path, side, line): string =>
        side === "new"
          ? t("codingWorkbench.diff.commentOnLine.added", { path, line })
          : t("codingWorkbench.diff.commentOnLine.removed", { path, line }),
      comment: (path, side, line): void => {
        add(reference(path, side, line));
        reportCodingWorkbenchInteraction({ interaction: "diff-line-referenced", surface, side });
      },
    };
  }, [add, surface, t]);
}

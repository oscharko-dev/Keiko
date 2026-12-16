"use client";

import { createContext, useContext, useMemo } from "react";
import type { ClientCodingWorkbenchDiffSurface } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import type { DiffLineComment, DiffLineSide } from "../cards/shared/diffView";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";

// A changed line in a Workbench diff can be named in the person's next message: its line number
// adds a reference to the composer and moves the focus there. The person writes the comment and
// sends it as any follow-up or new task, in the mode they chose; nothing is sent from the diff.

/**
 * The exact text as one Markdown code span (CommonMark 6.1): its delimiter is a backtick run longer
 * than any run inside, and a space pads text that begins or ends with a backtick, so a Git path
 * with backticks reaches the task verbatim.
 */
export function markdownCodeSpan(text: string): string {
  let longest = 0;
  for (const run of text.match(/`+/gu) ?? []) longest = Math.max(longest, run.length);
  const fence = "`".repeat(longest + 1);
  const pad = text.startsWith("`") || text.endsWith("`") ? " " : "";
  return `${fence}${pad}${text}${pad}${fence}`;
}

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
    // A tool result's diff is one earlier call's change; its lines need not be where the file holds
    // them now, so its reference says which change it means (#4698 review).
    const historical = surface === "tool-diff";
    const reference = (path: string, side: DiffLineSide, line: number): string => {
      const code = markdownCodeSpan(`${path}:${String(line)}`);
      if (side === "new") {
        return historical
          ? t("codingWorkbench.diff.lineReference.toolAdded", { code })
          : t("codingWorkbench.diff.lineReference.added", { code });
      }
      const file = markdownCodeSpan(path);
      return historical
        ? t("codingWorkbench.diff.lineReference.toolRemoved", { code: file, line })
        : t("codingWorkbench.diff.lineReference.removed", { code: file, line });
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

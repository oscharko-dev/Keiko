import type { WorkspaceReplacePreviewFileEdit } from "@oscharko-dev/keiko-contracts";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";

/** An empty range carries no original text, so only the exact reviewed file proves its position. */
export function matchesReviewedInsertions(
  file: WorkspaceReplacePreviewFileEdit,
  text: string,
): boolean {
  const hasInsertion = file.edits.some(
    ({ range }) => range.startLine === range.endLine && range.startColumn === range.endColumn,
  );
  return !hasInsertion || sha256Hex(text) === file.baseContentHash;
}

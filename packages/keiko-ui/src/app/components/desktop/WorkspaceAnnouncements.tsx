"use client";

import { useEffect, useState, type ReactNode } from "react";
import { leaveOutPart } from "./optionalPart";
import type { ConnectAnnouncerProps } from "./ConnectAnnouncer";
import type { WorkspaceClipboardOutcome, WorkspaceWords } from "./WorkspaceWords";
import clipboardStatusStyles from "./WorkspaceClipboardStatus.module.css";

export interface WorkspaceClipboardStatusState {
  readonly outcome: WorkspaceClipboardOutcome;
  readonly nonce: number;
}

// The words are needed only after a gesture, so they load beside the shell. A load that failed is
// tried again with the next gesture.
function useWords(
  source: unknown,
  outcome: unknown,
  status: unknown,
): typeof WorkspaceWords | null {
  const [Words, setWords] = useState<typeof WorkspaceWords | null>(null);
  useEffect(() => {
    if (Words !== null) return;
    import("./WorkspaceWords").then((module) => {
      setWords(() => module.WorkspaceWords);
    }, leaveOutPart);
  }, [Words, source, outcome, status]);
  return Words;
}

/**
 * What the workspace says after a connect flow and after a copy, cut or paste. Both live regions
 * stand from the first render; an outcome whose words are still loading is kept and said then.
 */
export function WorkspaceAnnouncements({
  clipboardStatus: status,
  onClipboardStatusShown,
  ...connect
}: ConnectAnnouncerProps & {
  readonly clipboardStatus: WorkspaceClipboardStatusState | null;
  readonly onClipboardStatusShown: () => void;
}): ReactNode {
  const Words = useWords(connect.connecting?.from, connect.outcome, status);
  return (
    <>
      <div className="sr-only" aria-live="polite">
        {Words === null ? null : <Words {...connect} />}
      </div>
      {/* Issue #2150 follow-up — visible, assistive-technology-announced outcome for the selection
          clipboard commands: the pill answers the reported "pressed Ctrl+C and nothing happened". */}
      <p
        // The nonce is keyed here, not just carried in state: two consecutive
        // identical announcements (e.g. "1 window copied" twice in a row) would
        // otherwise leave the live region's text content unchanged, and a
        // screen reader only re-announces on an actual DOM mutation — an
        // unread `nonce` field does nothing on its own. Keying on it forces a
        // fresh node every time, so the announcement always fires.
        key={status?.nonce ?? 0}
        className={clipboardStatusStyles["cmp-clipboard-status"]}
        role="status"
        aria-live="polite"
        aria-atomic="true"
        data-testid="workspace-clipboard-status"
        data-visible={status !== null}
      >
        {Words === null || status === null ? null : (
          <Words clipboard={status.outcome} onShown={onClipboardStatusShown} />
        )}
      </p>
    </>
  );
}

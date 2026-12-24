"use client";

import type { ComponentProps, ReactNode } from "react";
import { ConnectAnnouncer } from "./ConnectAnnouncer";
import {
  WorkspaceClipboardStatusView,
  type WorkspaceClipboardStatusState,
} from "./WorkspaceClipboardStatus";

/** What the workspace says after a connect flow and after a copy, cut or paste. */
export function WorkspaceAnnouncements({
  clipboardStatus,
  ...connect
}: ComponentProps<typeof ConnectAnnouncer> & {
  readonly clipboardStatus: WorkspaceClipboardStatusState | null;
}): ReactNode {
  return (
    <>
      <ConnectAnnouncer {...connect} />
      <WorkspaceClipboardStatusView status={clipboardStatus} />
    </>
  );
}

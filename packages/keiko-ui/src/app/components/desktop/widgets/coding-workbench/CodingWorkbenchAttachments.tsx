"use client";

import type { ReactNode } from "react";
import type { ModelCapability } from "@/lib/types";
import { AttachButton, AttachDropZone, AttachmentStrip } from "../../AttachmentStrip";
import { ComposerNotice } from "../../composer/ComposerShell";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { WorkbenchAttachments } from "./useCodingWorkbenchAttachments";

// The Workbench reuses the chat's attachment parts (the button, the drop zone and the chip strip),
// so a file is added the same way in both composers, and both take every file (2026-11-29).

/** The drop target and accepted files above the draft. */
export function WorkbenchAttachmentIntake({
  attachments,
}: {
  readonly attachments: WorkbenchAttachments;
}): ReactNode {
  return (
    <>
      <AttachDropZone enabled={attachments.enabled} onFiles={attachments.add} />
      <AttachmentStrip attachments={attachments.attachments} onRemove={attachments.remove} />
    </>
  );
}

export function WorkbenchAttachmentNotice({
  attachments,
  t,
}: {
  readonly attachments: WorkbenchAttachments;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (attachments.rejection === undefined) return null;
  return (
    <ComposerNotice tone="warning">
      {t(`codingWorkbench.attach.rejected.${attachments.rejection}`)}
    </ComposerNotice>
  );
}

export function WorkbenchAttachButton({
  attachments,
  model,
}: {
  readonly attachments: WorkbenchAttachments;
  readonly model: ModelCapability | undefined;
}): ReactNode {
  if (!attachments.enabled) return null;
  return <AttachButton model={model} onFiles={attachments.add} />;
}

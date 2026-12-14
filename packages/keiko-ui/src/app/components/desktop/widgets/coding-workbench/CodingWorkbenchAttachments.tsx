"use client";

import type { ReactNode } from "react";
import type { ModelCapability } from "@/lib/types";
import { AttachButton, AttachDropZone, AttachmentStrip } from "../../AttachmentStrip";
import composerParts from "../../composer/composerParts.module.css";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { WorkbenchAttachments } from "./useCodingWorkbenchAttachments";

// The Workbench reuses the chat's attachment parts (the button, the drop zone and the chip strip),
// so a file is added the same way in both composers, and both take every file (2026-11-29).

/** The drop target, the chips of the added files and why the last file was not added. */
export function WorkbenchAttachmentIntake({
  attachments,
  t,
}: {
  readonly attachments: WorkbenchAttachments;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <>
      <AttachDropZone enabled={attachments.enabled} onFiles={attachments.add} />
      <AttachmentStrip attachments={attachments.attachments} onRemove={attachments.remove} />
      {attachments.rejection === undefined ? null : (
        <p role="alert" className={composerParts.cmpComposerNotice} data-state="failed">
          {t(`codingWorkbench.attach.rejected.${attachments.rejection}`)}
        </p>
      )}
    </>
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

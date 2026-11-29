"use client";

import type { ReactNode } from "react";
import type { ModelCapability } from "@/lib/types";
import { AttachButton, AttachDropZone, AttachmentStrip } from "../../AttachmentStrip";
import promptStyles from "./CodingWorkbenchPromptInputs.module.css";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { WorkbenchAttachments } from "./useCodingWorkbenchAttachments";

// The Workbench reuses the chat's attachment parts (the button, the drop zone and the chip strip),
// so a file is added the same way in both composers; only what it accepts is the Workbench's own.
const WORKBENCH_ACCEPT = "image/png,image/jpeg,image/gif,image/webp,application/pdf";

function acceptFor(model: ModelCapability | undefined): string {
  return WORKBENCH_ACCEPT.split(",")
    .filter((type) =>
      type === "application/pdf"
        ? model?.supportsDocumentInput === true
        : model?.supportsImageInput === true,
    )
    .join(",");
}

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
        <p role="alert" className={promptStyles.cmpNotice} data-state="failed">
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
  return <AttachButton model={model} accept={acceptFor(model)} onFiles={attachments.add} />;
}

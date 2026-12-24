"use client";

import type { ReactNode } from "react";
import type { ModelCapability } from "@/lib/types";
import { AttachButton, AttachRejectionNotice } from "../../AttachmentStrip";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { WorkbenchAttachments } from "./useCodingWorkbenchAttachments";

// The Workbench reuses the chat's attachment parts (the button, the drop zone and the chip strip),
// so a file is added the same way in both composers, and both take every file (2026-11-29).

export function WorkbenchAttachmentNotice({
  attachments,
  t,
}: {
  readonly attachments: WorkbenchAttachments;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  if (attachments.rejection === undefined) return null;
  return (
    <AttachRejectionNotice refused={attachments.refused}>
      {t(`codingWorkbench.attach.rejected.${attachments.rejection}`)}
    </AttachRejectionNotice>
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

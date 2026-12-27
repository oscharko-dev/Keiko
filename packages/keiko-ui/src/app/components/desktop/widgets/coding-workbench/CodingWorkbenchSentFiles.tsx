import type { ReactNode } from "react";
import type { CodingSafeActivityMessage } from "@oscharko-dev/keiko-contracts";
import {
  readCodingWorkbenchSentPicture,
  reportSentPictureNotDrawn,
} from "@/lib/codingWorkbenchSentPicture";
import { SentFiles } from "../../files/FileCard";
import type { ShownFile } from "../../files/file-model";
import { attachedName } from "./workbenchTextName";

/** The files a person sent with a prompt, under its text, as the Chat shows them. */
export function CodingWorkbenchSentFiles({
  message,
  runId,
}: {
  readonly message: CodingSafeActivityMessage;
  readonly runId: string;
}): ReactNode {
  const { attachments = [], messageId } = message;
  const files = attachments.map(({ name, kind }, index): ShownFile => {
    const ref = { runId, messageId, index };
    const picture = {
      read: (): Promise<string | undefined> => readCodingWorkbenchSentPicture(ref),
      notDrawn: (): void => {
        reportSentPictureNotDrawn(runId);
      },
    };
    return {
      id: `${runId}:${messageId}:${index.toString()}`,
      name: attachedName(name),
      kind,
      ...(kind === "image" ? { picture: [picture] } : {}),
    };
  });
  return <SentFiles files={files} />;
}

import type { ReactNode } from "react";
import type {
  ChatMessage,
  ChatMessageAttachmentWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { chatPictureAddress, chatPictureHeld } from "@/lib/chatSentPicture";
import { SentFiles } from "./FileCard";
import type { PictureSource, ShownFile } from "./file-model";
import { sentPreview } from "./sentPreviews";

// This page's own copy first, then the sealed picture on the server for as long as it is held.
function pictureOf(messageId: string, imageId: string): PictureSource {
  const stored = { address: chatPictureAddress(messageId, imageId), held: chatPictureHeld };
  const local = sentPreview(imageId);
  return local === undefined ? [stored] : [local, stored];
}

function shownFile(messageId: string, attachment: ChatMessageAttachmentWire): ShownFile {
  const { id, kind, name, sizeBytes, truncated } = attachment;
  return {
    id,
    kind,
    name,
    sizeBytes,
    shortened: truncated,
    ...(kind === "image" ? { picture: pictureOf(messageId, id) } : {}),
  };
}

/** What a question was sent with, under its text. */
export function ChatSentFiles({ message }: { readonly message: ChatMessage }): ReactNode {
  const attachments = message.attachments ?? [];
  return <SentFiles files={attachments.map((attachment) => shownFile(message.id, attachment))} />;
}

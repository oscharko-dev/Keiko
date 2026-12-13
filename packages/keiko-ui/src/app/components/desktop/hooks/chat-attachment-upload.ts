// The image upload and deletion of a Chat's staged attachments, loaded with the first attachment so
// their code stays out of the first-load shell (Issue #1207 initial-page budget).
import { deleteConversationAttachment, uploadConversationAttachment } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import type { Chat } from "@/lib/types";
import type { AttachmentRejectionReason, PendingAttachment } from "./useChatSession";

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 32_768;
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCodePoint(...bytes.subarray(offset, offset + chunkSize));
  }
  return btoa(binary);
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function imageUploadProjection(file: File): Promise<{
  readonly sha256: string;
  readonly contentBase64: string;
}> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return { sha256: bytesToHex(digest), contentBase64: bytesToBase64(bytes) };
}

interface PendingImageUpload {
  readonly attachmentRef: string;
  readonly expiresAt: number;
  readonly sha256: string;
  readonly projectPath: string;
  readonly chatId: string;
}

export type PendingAttachmentPreparation =
  | {
      readonly ok: true;
      readonly previewUrl?: string;
      readonly upload?: PendingImageUpload;
    }
  | { readonly ok: false; readonly reason: AttachmentRejectionReason };

/** Uploads an image for the active chat and returns its preview and staged reference. */
export async function preparePendingImage(
  file: File,
  activeChat: Chat | undefined,
): Promise<PendingAttachmentPreparation> {
  let previewUrl: string;
  try {
    previewUrl = URL.createObjectURL(file);
  } catch (error) {
    reportClientDiagnostic("Attached image could not be previewed.", {
      kind: "other",
      errorKind: "validation-failed",
      errorEvidence: clientErrorEvidence(error),
    });
    return { ok: false, reason: "unsupported-type" };
  }
  if (activeChat === undefined) {
    URL.revokeObjectURL(previewUrl);
    return { ok: false, reason: "delivery-refused" };
  }
  try {
    const projection = await imageUploadProjection(file);
    const uploaded = await uploadConversationAttachment({
      projectPath: activeChat.projectPath,
      chatId: activeChat.id,
      mimeType: file.type,
      sizeBytes: file.size,
      sha256: projection.sha256,
      contentBase64: projection.contentBase64,
    });
    return {
      ok: true,
      previewUrl,
      upload: {
        attachmentRef: uploaded.attachmentRef,
        expiresAt: uploaded.expiresAt,
        sha256: projection.sha256,
        projectPath: activeChat.projectPath,
        chatId: activeChat.id,
      },
    };
  } catch (error) {
    URL.revokeObjectURL(previewUrl);
    reportClientDiagnostic("Attached image upload failed.", {
      correlationId: correlationIdOf(error),
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
    return { ok: false, reason: "delivery-refused" };
  }
}

/** Deletes one staged image on the server; anything else has nothing staged there. */
export async function deletePendingImage(attachment: PendingAttachment): Promise<void> {
  if (
    attachment.kind !== "image" ||
    attachment.attachmentRef === undefined ||
    attachment.sha256 === undefined ||
    attachment.projectPath === undefined ||
    attachment.chatId === undefined
  ) {
    return;
  }
  await deleteConversationAttachment({
    attachmentRef: attachment.attachmentRef,
    projectPath: attachment.projectPath,
    chatId: attachment.chatId,
    mimeType: attachment.mimeType,
    sizeBytes: attachment.sizeBytes,
    sha256: attachment.sha256,
  });
}

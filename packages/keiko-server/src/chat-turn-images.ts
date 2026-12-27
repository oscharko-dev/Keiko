import type { IncomingMessage } from "node:http";
import {
  CONVERSATION_IMAGE_DELIVERY_INTENT,
  normalizeAttachmentMime,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import type { SendDesktopChatRequest } from "./chat-handlers.js";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import type { ChatTurnImage } from "./store/chatTurnImages.js";

export type ChatAttachmentAuthority = NonNullable<SendDesktopChatRequest["attachmentAuthority"]>;

/** The paired browser session a sealed image is bound to, re-checked right before its delivery. */
export function chatAttachmentAuthority(
  deps: UiHandlerDeps,
  req: IncomingMessage,
): ChatAttachmentAuthority | undefined {
  const session = resolveAppSessionReadAuthority(deps, req);
  if (session === undefined) return undefined;
  return {
    sessionId: session.sessionId,
    sessionRotationCount: session.rotationCount,
    revalidate: (): boolean => {
      const current = resolveAppSessionReadAuthority(deps, req);
      return (
        current?.sessionId === session.sessionId && current.rotationCount === session.rotationCount
      );
    },
  };
}

function askedTurnImages(request: SendDesktopChatRequest): readonly ChatTurnImage[] {
  return request.attachments.flatMap((attachment) => {
    const { kind, id, attachmentRef, sha256, sizeBytes, name } = attachment;
    const mimeType = normalizeAttachmentMime(attachment.mimeType);
    return kind === "image" &&
      id !== undefined &&
      attachmentRef !== undefined &&
      sha256 !== undefined &&
      mimeType !== undefined
      ? [
          {
            id,
            attachmentRef,
            mimeType,
            sizeBytes,
            sha256,
            ...(name === undefined ? {} : { name }),
          },
        ]
      : [];
  });
}

/** Keeps which images the question carries, before the model is asked. */
export function recordAskedTurnImages(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  userMessageId: string,
  correlationId: string | undefined,
): void {
  const images = askedTurnImages(request);
  if (images.length > 0) deps.store.recordTurnImages(userMessageId, images, correlationId);
}

/**
 * Hands the sealed images to the committed turn. The answer is already saved, so a failure here only
 * shortens how long the question can be answered again with its image; it is reported, not thrown.
 */
export function retainDeliveredTurnImages(
  deps: UiHandlerDeps,
  request: SendDesktopChatRequest,
  correlationId: string,
): void {
  const authority = request.attachmentAuthority;
  if (authority === undefined) return;
  for (const image of askedTurnImages(request)) {
    try {
      deps.conversationAttachmentStore?.markDelivered(image.attachmentRef, {
        sessionId: authority.sessionId,
        sessionRotationCount: authority.sessionRotationCount,
        projectPath: request.projectPath,
        chatId: request.chatId,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        sha256: image.sha256,
      });
    } catch (error) {
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId,
          operation: "chat.turn.images.retain",
          source: "chat.turn-images",
          error,
          redact: (message) => String(deps.redactor(message)),
        }),
      );
    }
  }
}

/** What the turn's question carried, so another answer to it starts from the same question. */
export function regeneratedTurnAttachments(
  deps: UiHandlerDeps,
  userMessageId: string,
  authority: ChatAttachmentAuthority | undefined,
): Pick<SendDesktopChatRequest, "attachments" | "attachmentIntent" | "attachmentAuthority"> {
  const images = deps.store.readTurnImages(userMessageId);
  if (images.length === 0) return { attachments: [] };
  return {
    attachments: images.map((image) => ({ kind: "image", ...image })),
    attachmentIntent: CONVERSATION_IMAGE_DELIVERY_INTENT,
    attachmentAuthority: authority,
  };
}

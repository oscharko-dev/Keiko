import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { resolveAppSessionReadAuthority } from "./coding-app-session/appSessionReadAuthority.js";
import { ConversationAttachmentStoreError } from "./conversation-attachment-store.js";
import { correlationIdOrUnknown } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { processServerLogSink } from "./process-log-sink.js";
import {
  errorBody,
  STREAMING,
  type HandlerOutcome,
  type RouteContext,
  type RouteResult,
} from "./routes.js";
import { watchByteStreamAuthority } from "./sse-write.js";
import type { ChatTurnImage } from "./store/chatTurnImages.js";

const CHAT_TURN_IMAGE_READ = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "chat.turn.image.read",
  category: "gateway",
  owner: "keiko-server",
  emitter: "chat-turn-image-route.recordImageRead",
  fields: {
    // `gone`: the sealed picture's short life is over, a newer picture displaced it, or it belongs
    // to another browser session.
    // `unknown`: no such question or no such picture with it.
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["served", "gone", "unknown"],
    },
    sizeBytes: { type: "integer", dataClass: "count", required: false },
  },
  causal: "correlation",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["chat-turn"],
  proofIds: ["chat.turn.image.read.emitted-line"],
  releaseImpact: "minor",
});

function recordImageRead(
  ctx: RouteContext,
  outcome: "served" | "gone" | "unknown",
  sizeBytes?: number,
): void {
  processServerLogSink().write(
    activityLogEvent(
      CHAT_TURN_IMAGE_READ,
      { correlationId: correlationIdOrUnknown(ctx.correlationId) },
      { outcome, ...(sizeBytes === undefined ? {} : { sizeBytes }) },
    ),
  );
}

function unavailable(ctx: RouteContext): RouteResult {
  return {
    status: 404,
    body: errorBody("NOT_FOUND", "The picture is no longer available.", ctx.correlationId),
  };
}

/** The picture sent with a question, and the chat it belongs to. */
function sentImage(
  ctx: RouteContext,
  deps: UiHandlerDeps,
):
  | { readonly image: ChatTurnImage; readonly chatId: string; readonly projectPath: string }
  | undefined {
  const message = deps.store.findMessageById(ctx.url.searchParams.get("message") ?? "");
  const chat = message === undefined ? undefined : deps.store.findChatById(message.chatId);
  const imageId = ctx.url.searchParams.get("image");
  if (message === undefined || chat === undefined) return undefined;
  const image = deps.store.readTurnImages(message.id).find(({ id }) => id === imageId);
  return image === undefined
    ? undefined
    : { image, chatId: chat.id, projectPath: chat.projectPath };
}

// A conversation loads its pictures by itself, so a read never renews the session (ADR-0141).
function pairedSession(
  ctx: RouteContext,
  deps: UiHandlerDeps,
): ReturnType<typeof resolveAppSessionReadAuthority> {
  return resolveAppSessionReadAuthority(deps, ctx.req, { refreshInactivity: false });
}

type SentImage = NonNullable<ReturnType<typeof sentImage>>;

/** The sealed bytes while they live, under the same binding every other read of them needs. */
function sealedBytes(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  { image, chatId, projectPath }: SentImage,
): Buffer | undefined {
  const session = pairedSession(ctx, deps);
  if (session === undefined) return undefined;
  try {
    return deps.conversationAttachmentStore?.resolve(
      image.attachmentRef,
      {
        sessionId: session.sessionId,
        sessionRotationCount: session.rotationCount,
        projectPath,
        chatId,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
        sha256: image.sha256,
      },
      ctx.correlationId,
    );
  } catch (error) {
    if (error instanceof ConversationAttachmentStoreError) return undefined;
    throw error;
  }
}

/**
 * The picture of one sent question, for its preview and the large view. The bytes stay sealed in the
 * attachment store and live as long as they do there; afterwards the conversation says that the
 * preview is no longer available. An unpaired request learns nothing: every refusal answers alike.
 */
export function handleChatTurnImage(ctx: RouteContext, deps: UiHandlerDeps): HandlerOutcome {
  if (pairedSession(ctx, deps) === undefined) return unavailable(ctx);
  const sent = sentImage(ctx, deps);
  const bytes = sent === undefined ? undefined : sealedBytes(ctx, deps, sent);
  if (sent === undefined || bytes === undefined) {
    recordImageRead(ctx, sent === undefined ? "unknown" : "gone");
    return unavailable(ctx);
  }
  const authority = watchByteStreamAuthority(ctx.req, ctx.res, "image-preview", ctx.correlationId);
  authority.stop();
  if (authority.check()) return STREAMING;
  ctx.res.writeHead(200, {
    "Content-Type": sent.image.mimeType,
    "Content-Length": String(bytes.byteLength),
    "Cache-Control": "no-store",
  });
  ctx.res.end(bytes);
  recordImageRead(ctx, "served", bytes.byteLength);
  return STREAMING;
}

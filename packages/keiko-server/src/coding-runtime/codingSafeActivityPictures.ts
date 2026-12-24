import {
  CODING_SAFE_ACTIVITY_MAX_PICTURE_BASE64_CHARS,
  CODING_SAFE_ACTIVITY_PICTURE_MIMES,
  isCodingSafeActivityAttachmentIndex,
  isCodingSafeActivityPictureBase64,
  type CodingSafeActivityPictureMime,
  type CodingSafeActivitySentPicture,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

/** One picture as the runtime stored it with the person's message. */
export type HeldSentPicture = Pick<CodingSafeActivitySentPicture, "index" | "mime" | "base64">;

/**
 * The pictures of the listed user messages, by message id. They leave with their message. The bound
 * is a memory bound alone, twice what a run's prompts may carry: past it the oldest message's
 * pictures go first and read as no longer held.
 */
export interface SentPictures {
  readonly byMessage: Map<string, readonly HeldSentPicture[]>;
}

export const MAX_HELD_PICTURE_CHARS = 2 * CODING_SAFE_ACTIVITY_MAX_PICTURE_BASE64_CHARS;

export function createSentPictures(): SentPictures {
  return { byMessage: new Map() };
}

export function sentPictureMime(value: unknown): CodingSafeActivityPictureMime | undefined {
  return CODING_SAFE_ACTIVITY_PICTURE_MIMES.find((mime) => mime === value);
}

export function isHeldSentPicture(picture: HeldSentPicture): boolean {
  return (
    isCodingSafeActivityAttachmentIndex(picture.index) &&
    sentPictureMime(picture.mime) !== undefined &&
    isCodingSafeActivityPictureBase64(picture.base64)
  );
}

function heldChars(store: SentPictures): number {
  return [...store.byMessage.values()].flat().reduce((sum, { base64 }) => sum + base64.length, 0);
}

export function holdSentPictures(
  store: SentPictures,
  messageId: string,
  pictures: readonly HeldSentPicture[],
): void {
  if (pictures.length === 0) return;
  store.byMessage.set(messageId, pictures);
  for (const oldest of store.byMessage.keys()) {
    if (heldChars(store) <= MAX_HELD_PICTURE_CHARS) return;
    store.byMessage.delete(oldest);
  }
}

export function releaseUnlistedPictures(
  store: SentPictures,
  listed: (messageId: string) => boolean,
): void {
  for (const messageId of store.byMessage.keys()) {
    if (!listed(messageId)) store.byMessage.delete(messageId);
  }
}

export function heldSentPicture(
  store: SentPictures,
  messageId: string,
  index: number,
): HeldSentPicture | undefined {
  return store.byMessage.get(messageId)?.find((picture) => picture.index === index);
}

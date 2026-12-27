import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ChatMessageAttachmentWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import { classifyAttachmentMime } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  boundedFileName,
  stripUnsafeFormatChars,
} from "@oscharko-dev/keiko-contracts/runtime/text-safety";
import { emitServerDiagnostic } from "../diagnostics-log.js";
import { invalidRequest, notFound, UiStoreError } from "./errors.js";

/**
 * One image a question carries to the model. The sealed bytes stay in the attachment store for
 * the rest of their short life; this descriptor, which holds no picture, stays with the turn, so a later answer to
 * the same question either gets the same image or says that it no longer can (FU-1219-14.1).
 */
export interface ChatTurnImage {
  readonly id: string;
  readonly attachmentRef: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  /** The file's name, shown with the question; absent on rows written before it was kept. */
  readonly name?: string | undefined;
}

const MAX_TURN_IMAGES = 16;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const REF_PATTERN = /^chat-attachment:[0-9a-f]{64}$/u;
const SHA_PATTERN = /^[0-9a-f]{64}$/u;
const MAX_NAME_CHARS = 255;

function matches(value: unknown, pattern: RegExp): value is string {
  return typeof value === "string" && pattern.test(value);
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function parseTurnImage(value: unknown): ChatTurnImage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { id, attachmentRef, mimeType, sizeBytes, sha256, name } = value as Record<string, unknown>;
  return isOptionalImageName(name) &&
    matches(id, ID_PATTERN) &&
    matches(attachmentRef, REF_PATTERN) &&
    matches(sha256, SHA_PATTERN) &&
    isImageMime(mimeType) &&
    isPositiveSafeInteger(sizeBytes)
    ? { id, attachmentRef, mimeType, sizeBytes, sha256, ...(name === undefined ? {} : { name }) }
    : undefined;
}

function isImageMime(value: unknown): value is string {
  return typeof value === "string" && classifyAttachmentMime(value) === "image";
}

function isOptionalImageName(value: unknown): value is string | undefined {
  if (value === undefined) return true;
  return typeof value === "string" && value.length > 0 && value.length <= MAX_NAME_CHARS;
}

function parseTurnImages(value: unknown): readonly ChatTurnImage[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TURN_IMAGES)
    return undefined;
  const images = value.flatMap((entry) => parseTurnImage(entry) ?? []);
  return images.length === value.length ? images : undefined;
}

export function recordTurnImages(
  db: DatabaseSync,
  messageId: string,
  images: readonly ChatTurnImage[],
  redactContent: (text: string) => string,
  correlationId: string = randomUUID(),
): void {
  const projected = parseTurnImages(
    images.map((image) => withShownName(image, redactContent, correlationId)),
  );
  if (projected === undefined) throw invalidRequest("Turn images need bounded image descriptors.");
  const { changes } = db
    .prepare("UPDATE chat_messages SET turn_images_json = ? WHERE id = ? AND role = 'user'")
    .run(JSON.stringify(projected), messageId);
  if (changes === 0) throw notFound("Message");
}

/** What a reader of a name cannot see. */
const HIDDEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]+/gu;
/**
 * No script writes a hidden character between two plain ASCII characters, and the credentials the
 * redactor knows by their shape are made of nothing else: there it can only split one.
 */
const HIDDEN_IN_PLAIN_TEXT =
  /[ -~][\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]+[ -~]/u;
/** Joiners belong to a name: Persian words and joined emoji fall apart without them. */
const JOINER = /([\u200c\u200d])/u;

function withoutSpoofing(name: string): string {
  const parts = name.split(JOINER).map((part) => (JOINER.test(part) ? part : visiblePart(part)));
  return parts.join("");
}

function visiblePart(part: string): string {
  return stripUnsafeFormatChars(part).replace(/\p{Cc}/gu, "");
}

/** The name as it may be kept; `undefined` when a hidden character may part a credential in it. */
function shownName(name: string, redactContent: (text: string) => string): string | undefined {
  if (HIDDEN_IN_PLAIN_TEXT.test(name)) return undefined;
  const shown = redactContent(name);
  const visible = shown.replace(HIDDEN, "");
  // A secret in another script has no such rule: what the redactor finds in a name may not depend on
  // what a reader cannot see.
  if (redactContent(name.replace(HIDDEN, "")) !== visible) return undefined;
  return visible.trim() === "" ? "" : withoutSpoofing(shown).trim();
}

// A name is content like the question beside it: the same projection, one line, bounded, and nothing
// is cut before it is redacted. A name with nothing to show is no name, never a refusal of the turn.
function withShownName(
  { name, ...image }: ChatTurnImage,
  redactContent: (text: string) => string,
  correlationId: string,
): ChatTurnImage {
  const shown = name === undefined ? "" : shownName(name, redactContent);
  if (shown === undefined) reportWithheldName(correlationId);
  return shown === undefined || shown === ""
    ? image
    : { ...image, name: boundedFileName(shown, MAX_NAME_CHARS) };
}

function reportWithheldName(correlationId: string): void {
  emitServerDiagnostic(undefined, {
    correlationId,
    timestamp: new Date().toISOString(),
    operation: "store.messages.turn-images.record",
    source: "store.messages.turn-images",
    errorClass: "TurnImageNameWithheld",
    message: "turn-image-name-withheld",
  });
}

/** The images of a listed question, by what its cards show; `undefined` for a damaged row. */
export function listedTurnImages(
  raw: string | null,
): readonly ChatMessageAttachmentWire[] | undefined {
  if (raw === null) return [];
  return parseTurnImages(parsedJson(raw))?.map(({ id, name, sizeBytes }) => ({
    id,
    kind: "image",
    sizeBytes,
    ...(name === undefined ? {} : { name }),
  }));
}

/** Fails closed on a damaged row: answering without the image would misstate the question. */
export function readTurnImages(db: DatabaseSync, messageId: string): readonly ChatTurnImage[] {
  const raw = db
    .prepare("SELECT turn_images_json FROM chat_messages WHERE id = ?")
    .get(messageId)?.turn_images_json;
  if (raw === undefined || raw === null) return [];
  const images = parseTurnImages(parsedJson(raw));
  if (images === undefined)
    throw new UiStoreError("INTERNAL", "Stored turn images are invalid.", 500);
  return images;
}

function parsedJson(raw: unknown): unknown {
  try {
    return JSON.parse(String(raw)) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

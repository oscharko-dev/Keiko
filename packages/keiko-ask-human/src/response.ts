// The person's response (ADR-0188 D4). A text answer and supplied material are untrusted content:
// they pass the credential floor of `keiko-security` before any model sees them and reach the
// model as data. Material is text only here; the attachment reader stays with Keiko.

import {
  type AskHumanAnswer,
  type AskHumanMaterial,
  type AskHumanMaterialInput,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import type { ContentRedactionPolicy } from "@oscharko-dev/keiko-contracts";
import { redactContent, sha256Hex } from "@oscharko-dev/keiko-security";
import type { AskHumanIds } from "./ports.js";
import { snapshotData, UNREADABLE } from "./snapshot.js";
import {
  exceedsCodePoints,
  hasControlCharacter,
  isPlainObject,
  isWellFormedText,
} from "./validation.js";

export interface AskHumanMaterialBounds {
  readonly materialMaxItems: number;
  readonly materialMaxBytes: number;
  readonly answerMaxBytes: number;
  readonly materialTitleMaxChars: number;
}

export type ParsedResponse =
  | {
      readonly action: "answer";
      readonly text?: string;
      readonly material: readonly AskHumanMaterialInput[];
      readonly saveMaterial: boolean;
    }
  | { readonly action: "decline" | "dismiss" | "stop_asking" };

export type ResponseParse =
  | { readonly ok: true; readonly response: ParsedResponse }
  | { readonly ok: false; readonly reason: "invalid_response" | "material_rejected" };

const SIMPLE_ACTIONS: ReadonlySet<string> = new Set(["decline", "dismiss", "stop_asking"]);
const ANSWER_KEYS: ReadonlySet<string> = new Set(["action", "text", "material", "saveMaterial"]);
const MATERIAL_KEYS: ReadonlySet<string> = new Set(["title", "text"]);
const encoder = new TextEncoder();

export function utf8Bytes(value: string): number {
  return encoder.encode(value).byteLength;
}

function isSimpleAction(value: unknown): value is "decline" | "dismiss" | "stop_asking" {
  return typeof value === "string" && SIMPLE_ACTIONS.has(value);
}

function onlyKeys(
  record: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
): boolean {
  return Object.keys(record).every((key) => allowed.has(key));
}

/**
 * Well-formed text within `maxBytes` of UTF-8. A string has at least as many UTF-8 bytes as UTF-16
 * units, so a longer one is refused before it is scanned or encoded.
 */
function boundedText(value: string, maxBytes: number): boolean {
  return value.length <= maxBytes && isWellFormedText(value) && utf8Bytes(value) <= maxBytes;
}

function optionalText(value: unknown, maxBytes: number): value is string | undefined {
  return value === undefined || (typeof value === "string" && boundedText(value, maxBytes));
}

function acceptableMaterialText(value: unknown, bounds: AskHumanMaterialBounds): value is string {
  return (
    typeof value === "string" &&
    boundedText(value, bounds.materialMaxBytes) &&
    value.trim().length > 0
  );
}

function acceptableTitle(value: unknown, bounds: AskHumanMaterialBounds): value is string {
  return (
    typeof value === "string" &&
    value.length <= bounds.materialTitleMaxChars * 2 &&
    value.trim().length > 0 &&
    !exceedsCodePoints(value, bounds.materialTitleMaxChars) &&
    isWellFormedText(value) &&
    !hasControlCharacter(value)
  );
}

function materialItem(
  value: unknown,
  bounds: AskHumanMaterialBounds,
): AskHumanMaterialInput | undefined {
  if (!isPlainObject(value) || !onlyKeys(value, MATERIAL_KEYS)) return undefined;
  const { title, text } = value;
  if (!acceptableMaterialText(text, bounds)) return undefined;
  if (title === undefined) return { text };
  return acceptableTitle(title, bounds) ? { title, text } : undefined;
}

/** Undefined when the material is not acceptable: rejected as a whole, never partly kept. */
function materialList(
  value: unknown,
  bounds: AskHumanMaterialBounds,
): readonly AskHumanMaterialInput[] | undefined {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > bounds.materialMaxItems) return undefined;
  const items: AskHumanMaterialInput[] = [];
  for (const entry of value) {
    const item = materialItem(entry, bounds);
    if (item === undefined) return undefined;
    items.push(item);
  }
  return items;
}

function totalBytes(text: string | undefined, material: readonly AskHumanMaterialInput[]): number {
  let total = text === undefined ? 0 : utf8Bytes(text);
  for (const item of material) total += utf8Bytes(item.text) + utf8Bytes(item.title ?? "");
  return total;
}

function answerShapeValid(
  raw: Readonly<Record<string, unknown>>,
  bounds: AskHumanMaterialBounds,
): boolean {
  const { saveMaterial } = raw;
  return (
    onlyKeys(raw, ANSWER_KEYS) &&
    optionalText(raw.text, bounds.materialMaxBytes) &&
    (saveMaterial === undefined || typeof saveMaterial === "boolean")
  );
}

function nonBlank(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function parseAnswer(
  raw: Readonly<Record<string, unknown>>,
  bounds: AskHumanMaterialBounds,
): ResponseParse {
  if (!answerShapeValid(raw, bounds)) return { ok: false, reason: "invalid_response" };
  const material = materialList(raw.material, bounds);
  if (material === undefined) return { ok: false, reason: "material_rejected" };
  const text = nonBlank(raw.text);
  if (text === undefined && material.length === 0) {
    return { ok: false, reason: "invalid_response" };
  }
  if (totalBytes(text, material) > bounds.answerMaxBytes) {
    return { ok: false, reason: "material_rejected" };
  }
  return {
    ok: true,
    response: {
      action: "answer",
      ...(text === undefined ? {} : { text }),
      material,
      saveMaterial: raw.saveMaterial === true,
    },
  };
}

/**
 * Parses an untrusted response. The response is read once into a
 * plain-data snapshot (response, material list, material item), and every rule reads that snapshot.
 */
export function parseAskHumanResponse(raw: unknown, bounds: AskHumanMaterialBounds): ResponseParse {
  const data = snapshotData(raw, 3, bounds.materialMaxItems);
  if (data === UNREADABLE || !isPlainObject(data)) return { ok: false, reason: "invalid_response" };
  const action = data.action;
  if (isSimpleAction(action)) {
    return Object.keys(data).length === 1
      ? { ok: true, response: { action } }
      : { ok: false, reason: "invalid_response" };
  }
  if (action !== "answer") return { ok: false, reason: "invalid_response" };
  return parseAnswer(data, bounds);
}

export interface FloorSettings {
  readonly contentPolicy: ContentRedactionPolicy;
  readonly secrets: readonly string[];
  readonly redactTransportProof?: ((text: string) => string) | undefined;
}

/** An owner-projected draft for an authorized human channel. It carries no authority. */
export interface AskHumanAnswerDraft {
  readonly text?: string;
  readonly material?: readonly AskHumanMaterialInput[];
}

export function flooredText(text: string, floor: FloorSettings): string {
  return redactContent(
    floor.redactTransportProof?.(text) ?? text,
    floor.contentPolicy,
    floor.secrets,
  );
}

function flooredMaterial(item: AskHumanMaterialInput, floor: FloorSettings): AskHumanMaterialInput {
  return {
    text: flooredText(item.text, floor),
    ...(item.title === undefined ? {} : { title: flooredText(item.title, floor) }),
  };
}

function retryMaterial(
  value: unknown,
  bounds: AskHumanMaterialBounds,
  floor: FloorSettings,
  text: { readonly submitted: string | undefined; readonly displayed: string | undefined },
): readonly AskHumanMaterialInput[] | undefined {
  const material = materialList(value, bounds);
  if (material === undefined || totalBytes(text.submitted, material) > bounds.answerMaxBytes)
    return undefined;
  const reduced = materialList(
    material.map((item) => flooredMaterial(item, floor)),
    bounds,
  );
  if (reduced === undefined || reduced.length === 0) return undefined;
  return totalBytes(text.displayed, reduced) <= bounds.answerMaxBytes ? reduced : undefined;
}

/** Keeps individually valid fields after the same validation and credential floor as an answer. */
export function draftAfterRefusal(
  raw: unknown,
  bounds: AskHumanMaterialBounds,
  floor: FloorSettings,
): AskHumanAnswerDraft {
  const data = snapshotData(raw, 3, bounds.materialMaxItems);
  if (!isPlainObject(data) || data.action !== "answer" || !onlyKeys(data, ANSWER_KEYS)) return {};
  const maxBytes = Math.min(bounds.materialMaxBytes, bounds.answerMaxBytes);
  const rawText = optionalText(data.text, maxBytes) ? nonBlank(data.text) : undefined;
  const text = rawText === undefined ? undefined : flooredText(rawText, floor);
  const keptText = optionalText(text, maxBytes) ? text : undefined;
  const material = retryMaterial(data.material, bounds, floor, {
    submitted: rawText,
    displayed: keptText,
  });
  return {
    ...(keptText === undefined ? {} : { text: keptText }),
    ...(material === undefined ? {} : { material }),
  };
}

function reducedMaterial(
  item: AskHumanMaterialInput,
  suppliedAt: string,
  floor: FloorSettings,
  ids: AskHumanIds,
): AskHumanMaterial {
  const { text, title } = flooredMaterial(item, floor);
  return {
    materialId: ids.materialId(),
    provenance: "human-supplied",
    ...(title === undefined ? {} : { title }),
    text,
    suppliedAt,
    digest: sha256Hex(text),
    bytes: utf8Bytes(text),
    // The floor changed something the person supplied: the text or the title.
    reduced: text !== item.text || title !== item.title,
  };
}

/** Builds the answer the model receives: everything after the credential floor. */
export function floorAnswer(
  response: Extract<ParsedResponse, { action: "answer" }>,
  suppliedAt: string,
  floor: FloorSettings,
  ids: AskHumanIds,
): AskHumanAnswer {
  return {
    ...(response.text === undefined ? {} : { text: flooredText(response.text, floor) }),
    material: response.material.map((item) => reducedMaterial(item, suppliedAt, floor, ids)),
  };
}

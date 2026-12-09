import { Buffer } from "node:buffer";
import { redactCredentialShapes } from "@oscharko-dev/keiko-security";

const ASSOCIATIONS = [
  "COLLABORATOR",
  "CONTRIBUTOR",
  "FIRST_TIMER",
  "FIRST_TIME_CONTRIBUTOR",
  "MANNEQUIN",
  "MEMBER",
  "NONE",
  "OWNER",
] as const;
type Association = (typeof ASSOCIATIONS)[number] | "UNKNOWN";

const HTML_COMMENTS = /<!--[\s\S]*?(?:-->|$)/gu;
// Characters that render as nothing or as a blank and can spell text a reader does not see:
// format controls, bidirectional overrides, tag characters, the combining grapheme joiner, the
// Hangul and Khmer fillers and the blank braille pattern.
const INVISIBLE_FORMATTING =
  /[\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u2800\u3164\uFEFF\uFFA0\u{E0000}-\u{E007F}]|\u034F|\u17B4|\u17B5|\p{Variation_Selector}/gu;
const PRESENTATION_BASE = /[\p{Extended_Pictographic}0-9#*]/u;

/** Uses the same deterministic UTF-16 order as canonical review text and digests. */
export function compareGitHubText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

interface GitHubAuthoredText {
  readonly text: string;
  readonly authorAssociation: Association;
  readonly hiddenContentCount: number;
  readonly trimmed: boolean;
}

function association(value: unknown): Association {
  return ASSOCIATIONS.find((known) => known === value) ?? "UNKNOWN";
}

function isEmojiPresentation(selector: string, offset: number, source: string): boolean {
  if (selector !== "\uFE0E" && selector !== "\uFE0F") return false;
  const previous = Array.from(source.slice(Math.max(0, offset - 2), offset)).at(-1);
  return previous !== undefined && PRESENTATION_BASE.test(previous);
}

/** Keep a UTF-8 prefix without introducing a replacement character for a split code point. */
export function boundedGitHubText(
  value: string,
  maxBytes: number,
): { text: string; trimmed: boolean } {
  const bytes = Buffer.from(value);
  if (bytes.length <= maxBytes) return { text: value, trimmed: false };
  let end = maxBytes;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: bytes.toString("utf8", 0, end), trimmed: true };
}

/**
 * `markdown: false` is for plain text such as a job log, where `<!--` is ordinary text and an
 * unterminated one must not cut off everything after it. Invisible formatting is hidden either way.
 */
export function projectGitHubAuthoredText(
  value: unknown,
  authorAssociation: unknown,
  maxBytes: number,
  { markdown = true }: { readonly markdown?: boolean } = {},
): GitHubAuthoredText {
  const raw = typeof value === "string" ? value : "";
  let hiddenContentCount = 0;
  const removeHidden = (): string => {
    hiddenContentCount += 1;
    return "";
  };
  const cleaned = (markdown ? raw.replace(HTML_COMMENTS, removeHidden) : raw).replace(
    INVISIBLE_FORMATTING,
    (character: string, offset: number, source: string) =>
      isEmojiPresentation(character, offset, source) ? character : removeHidden(),
  );
  const visible = redactCredentialShapes(cleaned, [], true);
  return {
    ...boundedGitHubText(visible, maxBytes),
    authorAssociation: association(authorAssociation),
    hiddenContentCount,
  };
}

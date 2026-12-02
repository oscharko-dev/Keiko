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
const INVISIBLE_FORMATTING =
  /[\u00AD\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF\u{E0000}-\u{E007F}]|\p{Variation_Selector}/gu;

interface GitHubAuthoredText {
  readonly text: string;
  readonly authorAssociation: Association;
  readonly hiddenContentCount: number;
  readonly trimmed: boolean;
}

function association(value: unknown): Association {
  return ASSOCIATIONS.find((known) => known === value) ?? "UNKNOWN";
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

export function projectGitHubAuthoredText(
  value: unknown,
  authorAssociation: unknown,
  maxBytes: number,
): GitHubAuthoredText {
  const raw = typeof value === "string" ? value : "";
  let hiddenContentCount = 0;
  const removeHidden = (): string => {
    hiddenContentCount += 1;
    return "";
  };
  const visible = redactCredentialShapes(
    raw.replace(HTML_COMMENTS, removeHidden).replace(INVISIBLE_FORMATTING, removeHidden),
    [],
    true,
  );
  return {
    ...boundedGitHubText(visible, maxBytes),
    authorAssociation: association(authorAssociation),
    hiddenContentCount,
  };
}

/**
 * The host-owned provenance trailer of a published GitHub review. Keiko writes it as the review's
 * last line, and the review audit and the GitHub lab read it back with this one reader, so the
 * format has a single owner.
 */
export const GITHUB_REVIEW_PROVENANCE_PREFIX = "Review provenance | ";
/** A longer last line is not a trailer Keiko wrote. */
export const GITHUB_REVIEW_PROVENANCE_LINE_MAX = 2000;

export type GitHubReviewProvenance =
  | { readonly kind: "absent" | "malformed" | "disclosure" | "none" }
  | {
      readonly kind: "template";
      readonly name: string;
      readonly version: number;
      readonly revision: string;
    };

const TEMPLATE_LINE =
  /^Review provenance \| Template (.+) v(\d{1,9}) \| Template revision (\S.*?) \| Head \S+ \| Check (?:conforms|not-applied|advisory \d{1,3}) \| [^|]+$/u;
const NO_TEMPLATE_LINE =
  /^Review provenance \| Template none \| Template revision none \| Head \S+ \| Check not-applied \| [^|]+$/u;
const DISCLOSURE_LINE = /^Review provenance \| Head \S+ \| [^|]+$/u;

/** The lines of a review body with every line ending read as a line feed. */
export function gitHubReviewLines(body: string): string[] {
  return body.replaceAll(/\r\n?/gu, "\n").trimEnd().split("\n");
}

/**
 * Reads the trailer of a published review. It only says what the review claims; a recorded check
 * result is ignored, so conformance is always recomputed from the text.
 */
export function readGitHubReviewProvenance(body: string): GitHubReviewProvenance {
  const last = gitHubReviewLines(body).at(-1) ?? "";
  if (!last.startsWith(GITHUB_REVIEW_PROVENANCE_PREFIX)) return { kind: "absent" };
  if (last.length > GITHUB_REVIEW_PROVENANCE_LINE_MAX) return { kind: "malformed" };
  if (NO_TEMPLATE_LINE.test(last)) return { kind: "none" };
  if (DISCLOSURE_LINE.test(last)) return { kind: "disclosure" };
  const [, name, version, revision] = TEMPLATE_LINE.exec(last) ?? [];
  if (name === undefined || version === undefined || revision === undefined)
    return { kind: "malformed" };
  return { kind: "template", name, version: Number(version), revision };
}

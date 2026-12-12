/**
 * The repository's pull request template, as GitHub defines it, and the advisory a confirmation
 * card gives about a pull request body. Git Delivery (local files) and Chat (the connector) read the
 * same locations and apply the same size bound, so neither can drift from the other. The text is
 * untrusted repository content: it is only ever compared and shown, never executed or followed.
 */
import { readMarkdownH2Sections } from "./markdown-section-reader.js";
import {
  markdownFenceCloses,
  markdownFenceOpening,
  normalizeTemplateSectionHeading,
  type MarkdownFence,
} from "./markdown-template-format.js";
import { isRecord } from "./contract-validation-primitives.js";

/** GitHub looks in the repository root and these two folders, in any case, never recursively. */
export const GITHUB_PULL_REQUEST_TEMPLATE_DIRECTORIES = [".github", "docs"] as const;
/** Any file named like a default template; a named collection folder is not a default. */
export const GITHUB_PULL_REQUEST_TEMPLATE_DEFAULT_NAME = /^pull_request_template(?:\..+)?$/iu;
/** The file types GitHub renders as a default template. */
export const GITHUB_PULL_REQUEST_TEMPLATE_SUPPORTED_NAME =
  /^pull_request_template(?:\.(?:md|txt))?$/iu;
export const GITHUB_PULL_REQUEST_TEMPLATE_MAX_BYTES = 32_768;

/**
 * What the card says about the pull request body, advisorily and never as a block:
 * `kept` all of the template's section headings are in the body, `headings-missing` some are not,
 * `none` the repository has no usable template, `no-sections` it has one without level-two
 * headings to compare (comments and front matter do not count), and `unavailable` Keiko could not
 * read it.
 */
export type GitHubPullTemplateAdvisory =
  | { readonly state: "kept" | "none" | "no-sections" | "unavailable" }
  | { readonly state: "headings-missing"; readonly missingCount: number };

/** The most headings a template can have to be compared; more is a document, not a template. */
export const GITHUB_PULL_TEMPLATE_HEADINGS_MAX = 100;

const FRONT_MATTER = /^\uFEFF?---[ \t]*\r?\n(?:[\s\S]*?\r?\n)?---[ \t]*(?:\r?\n|$)/u;

/** The end of a backtick run starting at `from`, and the run's length. */
function backtickRun(line: string, from: number): number {
  let end = from;
  while (line.charAt(end) === "`") end += 1;
  return end - from;
}

/** Where the code span opened by the run at `from` ends, or -1 when it is never closed. */
function codeSpanEnd(line: string, from: number, size: number, unclosed: Set<number>): number {
  if (unclosed.has(size)) return -1;
  let at = line.indexOf("`", from + size);
  while (at !== -1) {
    const run = backtickRun(line, at);
    if (run === size) return at + run;
    at = line.indexOf("`", at + run);
  }
  unclosed.add(size);
  return -1;
}

interface LineScan {
  readonly kept: string;
  /** The raw text of a comment that this line opened and did not close. */
  readonly open: string | undefined;
}

/** Drops terminated HTML comments of one line outside its code spans. */
function scanLine(line: string): LineScan {
  const unclosed = new Set<number>();
  let kept = "";
  let at = 0;
  while (at < line.length) {
    if (line.startsWith("<!--", at)) {
      const close = line.indexOf("-->", at + 4);
      if (close === -1) return { kept, open: line.slice(at) };
      at = close + 3;
    } else if (line.charAt(at) === "`") {
      const size = backtickRun(line, at);
      const end = codeSpanEnd(line, at, size, unclosed);
      const stop = end === -1 ? at + size : end;
      kept += line.slice(at, stop);
      at = stop;
    } else {
      kept += line.charAt(at);
      at += 1;
    }
  }
  return { kept, open: undefined };
}

interface CommentScan {
  readonly out: string[];
  fence: MarkdownFence | undefined;
  /** A comment opened and not yet closed: the text before it and every raw line from its start. */
  held: { readonly prefix: string; readonly raw: string[] } | undefined;
}

/** Feeds the text after a closed comment (or a whole line) through the scanner. */
function takeText(state: CommentScan, prefix: string, text: string): void {
  const scan = scanLine(text);
  if (scan.open === undefined) state.out.push(prefix + scan.kept);
  else state.held = { prefix: prefix + scan.kept, raw: [scan.open] };
}

function takeLine(state: CommentScan, line: string): void {
  if (state.held !== undefined) {
    const close = line.indexOf("-->");
    if (close === -1) {
      state.held.raw.push(line);
      return;
    }
    const { prefix } = state.held;
    state.held = undefined;
    takeText(state, prefix, line.slice(close + 3));
    return;
  }
  if (state.fence !== undefined) {
    if (markdownFenceCloses(state.fence, line)) state.fence = undefined;
    state.out.push(line);
    return;
  }
  state.fence = markdownFenceOpening(line);
  if (state.fence === undefined) takeText(state, "", line);
  else state.out.push(line);
}

/**
 * Removes only terminated HTML comments, and none inside a code span or a fenced block; a comment
 * that is never closed stays as written, because GitHub renders it as text.
 */
function withoutHtmlComments(markdown: string): string {
  const state: CommentScan = { out: [], fence: undefined, held: undefined };
  for (const line of markdown.split(/\r?\n/u)) takeLine(state, line);
  if (state.held !== undefined) {
    const { prefix, raw } = state.held;
    state.out.push(prefix + raw.join("\n"));
  }
  return state.out.join("\n");
}

/**
 * What GitHub renders. YAML front matter is a template-file convention, so only a template loses
 * it; a body that opens with a rule is content and keeps every heading.
 */
function visibleMarkdown(markdown: string, isTemplate: boolean): string {
  return withoutHtmlComments(isTemplate ? markdown.replace(FRONT_MATTER, "") : markdown);
}

function headingKeys(markdown: string, isTemplate: boolean): readonly string[] {
  return readMarkdownH2Sections(visibleMarkdown(markdown, isTemplate)).map(({ heading }) =>
    normalizeTemplateSectionHeading(heading),
  );
}

/**
 * Compares the section headings (level two, like Keiko's review templates) of a template with a
 * body, after removing HTML comments from both and YAML front matter from the template. A body that keeps every
 * heading of the template, in any order, is `kept`; a template without headings has nothing to keep.
 */
export function assessPullRequestBodyAgainstTemplate(
  template: string,
  body: string | undefined,
): GitHubPullTemplateAdvisory {
  const wanted = [...new Set(headingKeys(template, true))].slice(
    0,
    GITHUB_PULL_TEMPLATE_HEADINGS_MAX,
  );
  if (wanted.length === 0) return { state: template.trim() === "" ? "none" : "no-sections" };
  const present = new Set(headingKeys(body ?? "", false));
  const missingCount = wanted.filter((key) => !present.has(key)).length;
  return missingCount === 0 ? { state: "kept" } : { state: "headings-missing", missingCount };
}

const PLAIN_STATES: ReadonlySet<unknown> = new Set(["kept", "none", "no-sections", "unavailable"]);

export function isGitHubPullTemplateAdvisory(value: unknown): value is GitHubPullTemplateAdvisory {
  if (!isRecord(value)) return false;
  const count = Object.keys(value).length;
  if (value.state === "headings-missing")
    return (
      count === 2 &&
      typeof value.missingCount === "number" &&
      Number.isSafeInteger(value.missingCount) &&
      value.missingCount >= 1 &&
      value.missingCount <= GITHUB_PULL_TEMPLATE_HEADINGS_MAX
    );
  return count === 1 && PLAIN_STATES.has(value.state);
}

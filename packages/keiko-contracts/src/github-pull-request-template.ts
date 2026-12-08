/**
 * The repository's pull request template, as GitHub defines it, and the advisory a confirmation
 * card gives about a pull request body. Git Delivery (local files) and Chat (the connector) read the
 * same locations and apply the same size bound, so neither can drift from the other. The text is
 * untrusted repository content: it is only ever compared and shown, never executed or followed.
 */
import { readMarkdownH2Sections } from "./markdown-section-reader.js";
import { normalizeTemplateSectionHeading } from "./markdown-template-format.js";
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
const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/gu;

/** What GitHub renders: no YAML front matter and no HTML comment, which a person never sees. */
function visibleMarkdown(markdown: string): string {
  return markdown.replace(FRONT_MATTER, "").replaceAll(HTML_COMMENT, "");
}

function headingKeys(markdown: string): readonly string[] {
  return readMarkdownH2Sections(visibleMarkdown(markdown)).map(({ heading }) =>
    normalizeTemplateSectionHeading(heading),
  );
}

/**
 * Compares the section headings (level two, like Keiko's review templates) of a template with a
 * body, after removing YAML front matter and HTML comments from both. A body that keeps every
 * heading of the template, in any order, is `kept`; a template without headings has nothing to keep.
 */
export function assessPullRequestBodyAgainstTemplate(
  template: string,
  body: string | undefined,
): GitHubPullTemplateAdvisory {
  const wanted = [...new Set(headingKeys(template))].slice(0, GITHUB_PULL_TEMPLATE_HEADINGS_MAX);
  if (wanted.length === 0) return { state: template.trim() === "" ? "none" : "no-sections" };
  const present = new Set(headingKeys(body ?? ""));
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

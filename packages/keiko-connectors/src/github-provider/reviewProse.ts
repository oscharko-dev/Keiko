import { projectGitHubAuthoredText } from "./authoredText.js";

const BLOCK_MARKER =
  /^(?:#{1,6}(?=[ \t]|$)|[>:|]|[`~]{3}|[-+*](?=[ \t]|$)|[-=*_+](?=[-=*_+ \t]*$))/u;
const ORDERED_ITEM = /^(\d{1,9})([.)])(?=[ \t]|$)/u;
const INLINE =
  /(?<code>(?<!`)`[^`]+`(?!`)|(?<!`)``[^`]+``(?!`))|(?<url>https?:\/\/[^\s<>`]+)|(?<mention>(?<![\w.%+])@[a-z\d][a-z\d_-]{0,62}(?:\/[a-z\d][a-z\d_-]{0,99})?)|(?<markup>[\\<[`&|])/giu;
const PROVENANCE_START = /^Review provenance(?=[ \t]*\|)/iu;

function visibleLine(line: string): string {
  return line
    .trimStart()
    .replace(PROVENANCE_START, "`Review provenance`")
    .replaceAll(INLINE, (token: string, ...args: unknown[]) => {
      const groups = args.at(-1) as { readonly mention?: string; readonly markup?: string };
      if (groups.mention !== undefined) return `\`${token}\``;
      return groups.markup === undefined ? token : String.raw`\${token}`;
    })
    .replace(BLOCK_MARKER, String.raw`\$&`)
    .replace(ORDERED_ITEM, String.raw`$1\$2`);
}

/** Preserve visible URLs and code while neutralizing model-authored structure and notifications. */
export function gitHubReviewProse(prose: string): string {
  return projectGitHubAuthoredText(prose, undefined, Number.POSITIVE_INFINITY)
    .text.replaceAll(/\r\n?/gu, "\n")
    .split("\n")
    .map(visibleLine)
    .join("\n")
    .trim();
}

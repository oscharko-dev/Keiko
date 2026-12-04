import { projectGitHubAuthoredText } from "./authoredText.js";

const BLOCK_MARKER =
  /^(?:#{1,6}(?=[ \t]|$)|[>:|]|[`~]{3}|[-+*](?=[ \t]|$)|[-=*_+](?=[-=*_+ \t]*$))/u;
const ORDERED_ITEM = /^(\d{1,9})([.)])(?=[ \t]|$)/u;
const INLINE =
  /(?<code>(?<!`)`[^`]+`(?!`)|(?<!`)``[^`]+``(?!`))|(?<url>https?:\/\/[^\s<>`]+)|(?<mention>(?<!\w)@[a-z\d][a-z\d_-]{0,62}(?:\/[a-z\d][a-z\d_-]{0,99})?)|(?<markup>[\\<[`&|])/giu;

export function gitHubReviewCodeSpan(text: string): string {
  const longest = [...text.matchAll(/`+/gu)].reduce(
    (length, [run]) => Math.max(length, run.length),
    0,
  );
  const delimiter = "\x60".repeat(longest + 1);
  const padding = /^[` ]|[` ]$/u.test(text) ? " " : "";
  return delimiter + padding + text + padding + delimiter;
}

function isolatedMention(token: string, offset: unknown, line: string): string {
  const before = typeof offset === "number" && line.charAt(offset - 1) === "\x60" ? " " : "";
  const after =
    typeof offset === "number" && line.charAt(offset + token.length) === "\x60" ? " " : "";
  return before + gitHubReviewCodeSpan(token) + after;
}

function neutralizeProvenance(line: string): string {
  const pipe = line.indexOf("|");
  if (pipe < 0) return line;
  const label = line.slice(0, pipe).trimEnd();
  return /^review\s+provenance$/iu.test(label.normalize("NFKC"))
    ? gitHubReviewCodeSpan(label) + line.slice(label.length)
    : line;
}

function visibleLine(line: string): string {
  const visible = neutralizeProvenance(line.trimStart());
  return visible
    .replaceAll(INLINE, (token: string, ...args: unknown[]) => {
      const groups = args.at(-1) as { readonly mention?: string; readonly markup?: string };
      if (groups.mention !== undefined) return isolatedMention(token, args.at(-3), visible);
      return groups.markup === undefined ? token : "\\" + token;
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

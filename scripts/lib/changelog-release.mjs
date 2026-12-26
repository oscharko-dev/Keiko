// CHANGELOG.md is the one source of a release's text (docs/release/release-policy.md, "Changelog"):
// the GitHub Release carries the entry of its version, and from 1.10.0 on every entry uses the same
// headings in the same order. The installed updater reads that text line by line and takes each
// list line as one note, so from the same version on one change is one line.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { publicContentFailures } from "./public-content.mjs";
import { compareStableVersions, parseStableVersion } from "./stable-version.mjs";

export const CHANGELOG_HEADINGS = Object.freeze([
  "Before you update",
  "Security",
  "New",
  "Improved",
  "Fixed",
  "Known limits",
]);

const FIRST_JUDGED_VERSION = parseStableVersion("1.10.0");
// The npm prerelease versions of the release policy, "-beta.N" and "-rc.N".
const PRERELEASE_SUFFIX = /-(?:beta|rc)\.(?:0|[1-9]\d*)$/u;
// A list line with something to say: a thematic break ("- - -") is none.
const LIST_LINE = /^\s*[-*] (?![-* \t]*$)\S/u;

function changelogEntries(text) {
  return text
    .replaceAll("\r\n", "\n")
    .split(/^## /mu)
    .slice(1)
    .map((block) => {
      const [title = "", ...lines] = block.split("\n");
      return { title: title.trim(), lines };
    });
}

/** The entry of one version without its "## x.y.z" line; undefined when there is none or it is empty. */
export function changelogSection(text, version) {
  const entry = changelogEntries(text).find(({ title }) => title === version);
  const body = entry?.lines.join("\n").trim() ?? "";
  return body.length === 0 ? undefined : body;
}

function headingBlocks(lines) {
  const blocks = [{ heading: undefined, lines: [] }];
  for (const line of lines) {
    if (/^#{3}/u.test(line)) blocks.push({ heading: line.trim(), lines: [] });
    else blocks.at(-1).lines.push(line);
  }
  return blocks;
}

/** The stable version a title stands for, a prerelease counted as its version. */
function titleVersion(title) {
  return parseStableVersion(title.replace(PRERELEASE_SUFFIX, ""));
}

function lineFailures(heading, lines) {
  const written = lines.filter((line) => line.trim() !== "");
  if (written.length === 0) return [`has no line under "${heading}"`];
  return written.every((line) => LIST_LINE.test(line))
    ? []
    : [`has wrapped or free text under "${heading}"; write one line per change, "- ..."`];
}

function headingFailures(blocks) {
  const known = CHANGELOG_HEADINGS.map((name) => `### ${name}`);
  const failures = [];
  let last = -1;
  for (const { heading, lines } of blocks) {
    const position = known.indexOf(heading);
    if (position === -1) failures.push("has an unrecognized section heading");
    else if (position <= last) failures.push(`has "${heading}" out of order`);
    else failures.push(...lineFailures(heading, lines));
    last = Math.max(last, position);
  }
  return failures;
}

function entryFailures(lines) {
  const [lead, ...blocks] = headingBlocks(lines);
  if (blocks.length === 0) return ["has no heading"];
  const outside = lead.lines.some((line) => line.trim() !== "");
  return [...(outside ? ["has text before its first heading"] : []), ...headingFailures(blocks)];
}

// Every "## " line starts an entry, so each one has to name a version: a section heading typed with
// two marks would otherwise end its entry there and drop the rest from the release without a word.
function titleFailures(title, seen) {
  if (titleVersion(title) === undefined || title.startsWith("v")) {
    return ['is not headed "## x.y.z"; a section is headed "### ..."'];
  }
  return seen.has(title) ? ["appears twice"] : [];
}

function judged(title) {
  const version = titleVersion(title);
  return version !== undefined && compareStableVersions(version, FIRST_JUDGED_VERSION) >= 0;
}

function publishabilityFailures(text) {
  const failures = publicContentFailures(text);
  for (const character of text) {
    const code = character.codePointAt(0);
    if ((code < 32 && code !== 9 && code !== 10) || code === 127) {
      return [...failures, "release notes contain an unsupported control character"];
    }
  }
  return failures;
}

function judgedEntryFailures(lines) {
  const content = publishabilityFailures(lines.join("\n"));
  return [...entryFailures(lines), ...content.map((failure) => `is not publishable (${failure})`)];
}

/** Why an entry of CHANGELOG.md could not be released as written; empty when every one could. */
export function changelogRuleFailures(text) {
  const seen = new Set();
  const failures = [];
  for (const [index, { title, lines }] of changelogEntries(text).entries()) {
    const titleProblems = titleFailures(title, seen);
    const location =
      titleVersion(title) === undefined || title.startsWith("v")
        ? `entry ${String(index + 1)}`
        : `the entry of ${title}`;
    const found = [...titleProblems, ...(judged(title) ? judgedEntryFailures(lines) : [])];
    seen.add(title);
    failures.push(...found.map((what) => `CHANGELOG.md: ${location} ${what}.`));
  }
  return failures;
}

/** The public entry of a version in the supplied, pinned changelog. */
export function changelogEntryForRelease(text, version) {
  const section = changelogSection(text, version);
  if (section === undefined) {
    const missing = `CHANGELOG.md has no entry for ${version}; the GitHub Release text is that entry.`;
    return { ok: false, failure: missing };
  }
  const content = publishabilityFailures(section);
  if (content.length === 0) return { ok: true, section };
  return { ok: false, failure: `CHANGELOG.md cannot be published:\n  - ${content.join("\n  - ")}` };
}

export function changelogReleaseText(root, version) {
  const path = join(root, "CHANGELOG.md");
  return changelogEntryForRelease(existsSync(path) ? readFileSync(path, "utf8") : "", version);
}

/** A resumed publish may only accept a public release with the exact canonical body. */
export function publishedReleaseBodyFailure(tag, actual, expected) {
  // An edit on GitHub's page stores CRLF line ends; the text is the same.
  return typeof actual === "string" && actual.replaceAll("\r\n", "\n") === expected
    ? undefined
    : `GitHub release ${tag} body does not match the CHANGELOG.md entry. Set it to that entry ` +
        `(gh release edit ${tag} --notes-file <entry.md>) and run the publish again.`;
}

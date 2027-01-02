#!/usr/bin/env node
// One family of file icons and one file display (design-system/files.html), on every surface.
//
// A file used to look different in the file tree, the chat, the Coding Workbench and the design
// system, because each place kept its own icons or wrote the bare name. This gate fails when a
// second set or a second display comes back:
//
//   stale-generated   the product's sprite and tables are not what the design system says
//   second-icon-set   a drawing folder or a reference beside the generated sprite
//   raw-sprite        the sprite is used directly instead of through FileTypeIcon
//   generic-file-icon the plain line icon stands for a file, although FileTypeIcon knows its type
//   raw-file-name     an attached or sent file is written as text instead of through FileCard
//   unmarked-file-name a file is named on a surface without the icon of its type beside it
//                     (design-system/files.html#named; scripts/lib/unmarked-file-names.mjs)
//
// The same gate holds the colour rule of "Keiko Icon System.html#colour", because it is broken the
// same way, by one place that draws its own:
//
//   glyph-for-a-thing a design page stands a Lift glyph beside a Knowledge Pod, Jira, Confluence or
//                     a file, although marks.js or file-types.js draws the thing itself
//   brand-as-state    a rule for passed, ready or connected takes the brand colour, not
//                     --feedback-success

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { staleFileTypes } from "./generate-file-types.mjs";
import { isMainModule } from "./lib/is-main-module.mjs";
import { unmarkedFileNames } from "./lib/unmarked-file-names.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const UI = "packages/keiko-ui/src";
const FILES = `${UI}/app/components/desktop/files/`;
const SECOND_SETS = ["packages/keiko-ui/public/assets/icons", "design-system/assets/file-icons"];

/** Where the plain line icon means an action or a kind of source, not one file. */
export const GENERIC_FILE_ICON_USES = Object.freeze({
  [`${UI}/app/components/desktop/AttachmentStrip.tsx`]: "the Attach file action",
  [`${UI}/app/components/desktop/skills/MarkdownSkillAuthor.tsx`]: "write a skill as text",
  [`${UI}/app/components/desktop/skills/SkillLibraryPane.tsx`]: "a skill, not a file",
  [`${UI}/app/components/desktop/widgets/cards/FilesWidget.tsx`]: "the New file action",
  [`${UI}/app/components/desktop/widgets/panels/PromptEnhancerPanel.tsx`]: "the insert action",
  [`${UI}/app/components/desktop/widgets/quality-intelligence/RunLauncher.tsx`]:
    "the kind of requirement source",
});

const DESKTOP = `${UI}/app/components/desktop`;

// Surfaces hidden by owner decision (AGENTS.md, "Hidden surfaces"); they are judged when they return.
const HIDDEN_SURFACES = /\/(?:figma|quality-intelligence)\/|PromptEnhancer/u;

/**
 * Names that look like a file's and are not, each with what it is and, where the file writes it more
 * than once, how often: a further use is judged like any other.
 */
export const NAMED_WITHOUT_ICON = Object.freeze({
  [`${DESKTOP}/JiraChatTools.tsx`]: {
    "mcp ? exchange.call.name : t(jiraToolLabel(exchange))": "the name of a tool",
  },
  [`${DESKTOP}/modals/ViewerFileJump.tsx`]: {
    "file.path": "a native option holds no drawing; the chosen file's icon stands beside the list",
  },
  [`${DESKTOP}/skills/JiraTemplateTools.tsx`]: { "entry.name": "a ticket template" },
  [`${DESKTOP}/skills/SkillWorkspacePane.tsx`]: {
    'skillHeading(document.text) ?? document.stored?.name ?? t("chat.skills.untitled")':
      "a skill's title",
  },
  [`${DESKTOP}/workspace-trust/WorkspaceTrustPanel.tsx`]: { "project.path": "a folder" },
  [`${DESKTOP}/widgets/cards/FilesWidget.tsx`]: { "entry.name": "a folder in the tree" },
  [`${DESKTOP}/widgets/cards/shared/diffView.tsx`]: {
    "labels?.previousPath(file.oldPath) ?? ` (was ${file.oldPath})`":
      "a sentence about a renamed file",
  },
  [`${DESKTOP}/widgets/coding-workbench/CodingWorkbenchInfoPanel.tsx`]: {
    path: "the folder a run works in",
  },
  [`${DESKTOP}/widgets/cards/git-client/ConnectPanel.tsx`]: {
    "repo.path": ["a repository folder", 2],
  },
});

const SOURCE_RULES = [
  {
    rule: "second-icon-set",
    pattern: /assets\/(?:file-)?icons\/|\bev-ft\b/u,
    applies: () => true,
    fix: "add the format to design-system/file-types.js and run node scripts/generate-file-types.mjs",
  },
  {
    rule: "raw-sprite",
    pattern: /assets\/file-types\.svg/u,
    applies: (path) => path.startsWith(UI) && !path.startsWith(FILES),
    fix: "render <FileTypeIcon name={…} />",
  },
  {
    rule: "generic-file-icon",
    pattern: /\bIcons\.file\b|\bIcons\[\s*["']file["']\s*\]|\bfile\b[^{}]*\}\s*=\s*Icons\b/u,
    applies: (path) => path.startsWith(UI) && !Object.hasOwn(GENERIC_FILE_ICON_USES, path),
    fix: "render <FileTypeIcon name={…} />",
  },
  {
    rule: "raw-file-name",
    // A JSX child, not a prop: `{attachment.name}` after a tag or text, never after `=`. The file may
    // itself be read from something, as in `{props.attachment?.name}`.
    pattern: /(?<![=$\w])\{\s*(?:\w+\??\.)+(?:name|file[nN]ame)\s*\}/gu,
    shows: /(?:\bfile|[aA]ttachment|[sS]ent(?:Image|File|Document|Picture))\??\.\w+\s*\}$/u,
    applies: (path) => path.startsWith(UI) && !path.startsWith(FILES),
    fix: "render the file through files/FileCard.tsx",
  },
];

/** Lift glyphs that once stood in for a thing, and the words beside them that name the thing. */
// The words are only looked at, so that a glyph among them is judged with its own words as well.
const LIFT_GLYPH = /data-licon="(?<glyph>[a-z]+)"[^>]*>(?=(?<beside>(?:\s*<[^>]*>|[^<]){0,60}))/gu;
// Words beyond the end of the glyph's form or section belong to another part of the page.
const PART_END = /<\/(?:form|section)>/u;
const GLYPHS_FOR_A_THING = new Set([
  "layers",
  "link",
  "plug",
  "cube",
  "code",
  "file",
  "files",
  "terminal",
]);
const NAMES_A_THING =
  /^\s*(?:Knowledge Pod\b|Jira\b|Confluence\b|Chat\b|Coding Workbench\b|[\w.-]+\.[a-z]{2,4}(?!\w))/u;

const STATE_SELECTOR =
  /(?:[.\-_"']|=)(?:ok|pass|passed|success|succeeded|ready|connected|done|completed?)(?![\w-])/u;
/** Product rules from before the colour rule. This list only shrinks: move one, delete its line. */
export const BRAND_AS_STATE_LEFT = Object.freeze({
  "packages/keiko-ui/src/app/globals.css": [
    ".evl-score.ok",
    '.evl-row[data-state="pass"] .evl-ico',
    ".gw-success",
    '.lk-badge[data-state="ready"]',
    ".qi-badge-succeeded, .cmp-budget-badge-low",
    '[data-theme="light"] .run-summary-card-status[data-status="succeeded"], [data-theme="light"] .run-summary-card-status[data-status="completed"]',
  ],
  "packages/keiko-ui/src/app/components/desktop/widgets/cards/TerminalWidget.module.css": [
    ".lazyWidgetScope :global(.tm-badge-ok)",
  ],
});

const lineAt = (text, index) => text.slice(0, index).split("\n").length;

/** Design pages that draw a thing with a control's glyph. */
export function glyphForThingFindings(path, text) {
  if (!path.startsWith("design-system/") || !path.endsWith(".html")) return [];
  return [...text.matchAll(LIFT_GLYPH)]
    .filter(({ groups }) => GLYPHS_FOR_A_THING.has(groups.glyph))
    .filter(({ groups }) => namesAThing(groups.beside))
    .map(({ index }) => ({
      rule: "glyph-for-a-thing",
      path,
      line: lineAt(text, index),
      fix: 'use data-mark="…" (marks.js) or data-file="…" (file-types.js)',
    }));
}

function namesAThing(beside) {
  const [samePart] = beside.split(PART_END);
  return NAMES_A_THING.test(samePart.replaceAll(/<[^<>]*>/gu, " "));
}

/** Rules that give a good state the brand colour, each with the selector that names the state. */
export function brandAsStateRules(path, text) {
  if (!/\.(?:css|html)$/u.test(path)) return [];
  const css = text.replaceAll(/\/\*[\s\S]*?\*\//gu, (comment) =>
    comment.replaceAll(/[^\n]/gu, " "),
  );
  return cssRules(css)
    .filter(
      ({ selector, body }) => STATE_SELECTOR.test(selector) && /(?<!, ?)var\(--accent/u.test(body),
    )
    .map(({ index, selector }) => ({
      selector: selector.trim().replaceAll(/\s+/gu, " "),
      line: lineAt(css, index + selector.search(/\S/u)),
    }));
}

/** The innermost rules of a style sheet, each with the place its selector begins at. */
function cssRules(css) {
  const rules = [];
  let at = 0;
  for (const block of css.split("}").slice(0, -1)) {
    const open = block.lastIndexOf("{");
    const head = block.slice(0, Math.max(open, 0));
    const start = Math.max(...["{", "<", ">", ";"].map((sign) => head.lastIndexOf(sign))) + 1;
    const selector = head.slice(start);
    if (selector !== "") rules.push({ selector, body: block.slice(open + 1), index: at + start });
    at += block.length + 1;
  }
  return rules;
}

function brandAsStateFindings(path, text) {
  const left = BRAND_AS_STATE_LEFT[path] ?? [];
  const found = brandAsStateRules(path, text);
  return [
    ...found
      .filter(({ selector }) => !left.includes(selector))
      .map(({ line }) => ({
        rule: "brand-as-state",
        path,
        line,
        fix: "use --feedback-success; the brand colour belongs to Keiko's own things",
      })),
    ...left
      .filter((selector) => !found.some((rule) => rule.selector === selector))
      .map((selector) => ({
        rule: "brand-as-state",
        path,
        line: 1,
        fix: `remove "${selector}" from BRAND_AS_STATE_LEFT`,
      })),
  ];
}

function breaks({ pattern, shows }, line) {
  if (shows === undefined) return pattern.test(line);
  return [...line.matchAll(pattern)].some(([found]) => shows.test(found));
}

/** The findings in one source text, each `{ rule, path, line, fix }`. */
export function findingsInSource(path, text) {
  const rules = SOURCE_RULES.filter((rule) => rule.applies(path));
  return text
    .split("\n")
    .flatMap((line, index) =>
      rules
        .filter((rule) => breaks(rule, line))
        .map(({ rule, fix }) => ({ rule, path, line: index + 1, fix })),
    );
}

const judgesNames = (path) =>
  path.startsWith(UI) &&
  path.endsWith(".tsx") &&
  !path.startsWith(FILES) &&
  !HIDDEN_SURFACES.test(path);

/** The file names written without an icon, and allowances whose name is gone. */
export function unmarkedFindings(path, text) {
  if (!judgesNames(path)) return [];
  const allowed = new Map(Object.entries(NAMED_WITHOUT_ICON[path] ?? {}));
  const left = new Map([...allowed].map(([expression, why]) => [expression, usesOf(why)]));
  const fix = "put <FileTypeIcon name={…} inline /> before the name";
  const unmarked = unmarkedFileNames(path, text).filter(({ expression }) => {
    const uses = left.get(expression) ?? 0;
    left.set(expression, uses - 1);
    return uses <= 0;
  });
  return [
    ...unmarked.map(({ line }) => ({ rule: "unmarked-file-name", path, line, fix })),
    ...[...allowed.keys()]
      .filter((expression) => left.get(expression) > 0)
      .map((expression) => ({
        rule: "unmarked-file-name",
        path,
        line: 1,
        fix: `remove "${expression}" from NAMED_WITHOUT_ICON or lower its count`,
      })),
  ];
}

const usesOf = (why) => (Array.isArray(why) ? why[1] : 1);

const isTest = (path) => /\.test\.|\/__tests__\//u.test(path);

function sourcePaths(repoRoot, directory, ending) {
  return readdirSync(join(repoRoot, directory), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && ending.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name).slice(repoRoot.length + 1))
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => !isTest(path));
}

/** Every finding in the tree, plus allow-list entries whose use is gone. */
export function fileTypeIconFindings(repoRoot = REPO_ROOT) {
  const paths = [
    ...sourcePaths(repoRoot, UI, /\.(?:tsx?|css)$/u),
    ...sourcePaths(repoRoot, "design-system", /\.(?:html|css|jsx?)$/u),
  ];
  const texts = new Map(paths.map((path) => [path, readFileSync(join(repoRoot, path), "utf8")]));
  return [
    ...staleFileTypes(repoRoot).map((path) => ({
      rule: "stale-generated",
      path,
      line: 1,
      fix: "run node scripts/generate-file-types.mjs",
    })),
    ...SECOND_SETS.filter((path) => existsSync(join(repoRoot, path))).map((path) => ({
      rule: "second-icon-set",
      path,
      line: 1,
      fix: "delete the folder; design-system/file-types.js draws every format",
    })),
    ...[...texts].flatMap(([path, text]) => [
      ...findingsInSource(path, text),
      ...glyphForThingFindings(path, text),
      ...brandAsStateFindings(path, text),
      ...unmarkedFindings(path, text),
    ]),
    ...Object.keys(NAMED_WITHOUT_ICON)
      .filter((path) => !texts.has(path))
      .map((path) => ({
        rule: "unmarked-file-name",
        path,
        line: 1,
        fix: "remove the entry from NAMED_WITHOUT_ICON",
      })),
    ...Object.keys(GENERIC_FILE_ICON_USES)
      .filter((path) => !/\bIcons\.file\b/u.test(texts.get(path) ?? ""))
      .map((path) => ({
        rule: "generic-file-icon",
        path,
        line: 1,
        fix: "remove the entry from GENERIC_FILE_ICON_USES",
      })),
  ];
}

if (isMainModule(import.meta.url)) {
  const findings = fileTypeIconFindings();
  for (const { rule, path, line, fix } of findings) {
    console.error(`file-type-icons: FAIL - ${rule} ${path}:${String(line)} - ${fix}`);
  }
  if (findings.length === 0) {
    console.log(
      "file-type-icons: PASS - one icon family, one file display, one meaning per colour.",
    );
  }
  process.exitCode = findings.length === 0 ? 0 : 1;
}

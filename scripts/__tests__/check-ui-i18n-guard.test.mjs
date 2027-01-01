import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { URL } from "node:url";
import { expect, test, vi } from "vitest";

import {
  changedFilesFromGit,
  changedFilesFromInput,
  checkUiI18nGuard,
  DE_CATALOG,
  EN_CATALOG,
  hasI18nRelevantAddedLine,
  hasNewI18nSignature,
  hasUserFacingTextLine,
  I18N_EXEMPT_MIN_REASON,
  isTranslatableCopy,
  isUiProductionSource,
  pruneLiteralBaseline,
  LITERAL_BASELINE,
  runUiI18nGuard,
  untranslatedLiteralsInLine,
  untranslatedLiteralsInSource,
} from "../check-ui-i18n-guard.mjs";

const UI_FILE = "packages/keiko-ui/src/app/components/NewFeature.tsx";

async function writeRepoFile(repoRoot, file, contents) {
  const absolutePath = join(repoRoot, file);
  await mkdir(dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, contents, "utf8");
}

async function withFixture(files, callback) {
  const repoRoot = await mkdtemp(join(tmpdir(), "keiko-i18n-guard-"));

  try {
    // The literal ledger is a required repository artifact (the guard fails loudly without it rather
    // than defaulting to "no known debt"), so every fixture repo carries one. A test that needs
    // pre-existing debt supplies its own via `baselineFixture`.
    const withBaseline = { [LITERAL_BASELINE]: '{ "files": {} }\n', ...files };
    for (const [file, contents] of Object.entries(withBaseline)) {
      await writeRepoFile(repoRoot, file, contents);
    }

    return await callback(repoRoot);
  } finally {
    await rm(repoRoot, { recursive: true, force: true });
  }
}

function baselineFixture(entries) {
  return { [LITERAL_BASELINE]: `${JSON.stringify({ files: entries }, null, 2)}\n` };
}

const matchingCatalogs = {
  [EN_CATALOG]: 'export const EN_MESSAGES = {\n  "feature.title": "Title",\n} as const;\n',
  [DE_CATALOG]:
    'import type { MessageCatalog } from "./i18n-messages.en";\n\nexport const DE_MESSAGES = {\n  "feature.title": "Titel",\n} satisfies MessageCatalog;\n',
};

test.each([
  ["locale", true],
  ['"en"', false],
  ["undefined", false],
])(
  "recognizes selected-locale number formatting, not fixed locale %s",
  async (locale, accepted) => {
    const file = "packages/keiko-ui/src/lib/format.ts";
    await withFixture(
      {
        ...matchingCatalogs,
        [file]: `export function formatMs(value, locale) {\n  return \`${"${"}new Intl.NumberFormat(${locale}, { maximumFractionDigits: 1 }).format(value)} s\`;\n}\n`,
      },
      (repoRoot) => {
        const result = checkUiI18nGuard({
          repoRoot,
          changedFiles: [file, EN_CATALOG, DE_CATALOG],
        });
        expect(result.ok, result.problems.join("; ")).toBe(accepted);
        expect(result.problems.some((problem) => problem.includes("do not use the i18n API"))).toBe(
          !accepted,
        );
      },
    );
  },
);

test.each([
  ["t", "", "Intl.NumberFormat(t.locale)", true],
  ["resolvedLocale", "", "new Intl.DateTimeFormat(resolvedLocale)", true],
  ["locale", "", "Intl.PluralRules(locale)", true],
  ["locale", "", "new Intl.NumberFormat(locale)", true],
  ["locale", "", 'new Intl.NumberFormat("en")', false],
  ["unused", 'const locale = "en";', "new Intl.NumberFormat(locale)", false],
  ["unused", 'const fixed = "en"; const locale = fixed;', "new Intl.NumberFormat(locale)", false],
  [
    "selectedLocale",
    "const resolvedLocale = selectedLocale;",
    "Intl.NumberFormat(resolvedLocale)",
    true,
  ],
  ["locale", "", 'new Intl.NumberFormat(locale ?? "en")', true],
  [
    "locale",
    'const resolvedLocale = locale ?? "en";',
    "new Intl.NumberFormat(resolvedLocale)",
    true,
  ],
  [
    "unused",
    'const fixed = "de"; const resolvedLocale = fixed ?? "en";',
    "new Intl.NumberFormat(resolvedLocale)",
    false,
  ],
  ["locale", "", 'new Intl.NumberFormat("en" ?? locale)', false],
  ["locale", "", 'new Intl.NumberFormat(locale + "-DE")', false],
  ["locale", "", 'new Intl.NumberFormat(locale || "en")', false],
])(
  "recognizes dynamic Intl at file scope: %s %s %s",
  async (parameter, binding, formatter, accepted) => {
    const file = "packages/keiko-ui/src/lib/format.ts";
    await withFixture(
      {
        ...matchingCatalogs,
        [file]: `export function format(value, ${parameter}) { ${binding}\n  return \`${"${"}${formatter}.${formatter.includes("PluralRules") ? "select" : "format"}(value)} s\`;\n}`,
      },
      (repoRoot) => {
        const result = checkUiI18nGuard({ repoRoot, changedFiles: [file, EN_CATALOG, DE_CATALOG] });
        expect(result.ok, result.problems.join("; ")).toBe(accepted);
        expect(result.problems.some((problem) => problem.includes("do not use the i18n API"))).toBe(
          !accepted,
        );
      },
    );
  },
);

test("recognizes the real cached numeric presenter and rejects its fixed-locale counterfactual", async () => {
  const file = "packages/keiko-ui/src/lib/format.ts";
  const source = await readFile(new URL(`../../${file}`, import.meta.url), "utf8");
  const baseline = await readFile(new URL(`../../${LITERAL_BASELINE}`, import.meta.url), "utf8");
  // Every Intl formatter of the file takes the selected locale (numbers and dates); the
  // counterfactual fixes each of them, so no other selected-locale call can carry the file.
  const fixedNumbers = source.replace('locale ?? "en"', '"en"');
  const counterfactual = fixedNumbers.replace(
    "new Intl.DateTimeFormat(locale,",
    'new Intl.DateTimeFormat("en",',
  );
  expect(fixedNumbers).not.toBe(source);
  expect(counterfactual).not.toBe(fixedNumbers);
  for (const [contents, accepted] of [
    [source, true],
    [counterfactual, false],
  ]) {
    await withFixture(
      { ...matchingCatalogs, [LITERAL_BASELINE]: baseline, [file]: contents },
      (repoRoot) => {
        const result = checkUiI18nGuard({ repoRoot, changedFiles: [file, EN_CATALOG, DE_CATALOG] });
        expect(result.ok, result.problems.join("; ")).toBe(accepted);
        expect(result.problems.some((problem) => problem.includes("do not use the i18n API"))).toBe(
          !accepted,
        );
      },
    );
  }
});

test("pure number formatting changes do not require catalog edits", async () => {
  const file = "packages/keiko-ui/src/lib/format.ts";
  await withFixture(
    {
      ...matchingCatalogs,
      [file]:
        "export function format(value, locale) { return new Intl.NumberFormat(locale).format(value); }",
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({ repoRoot, changedFiles: [file] });
      expect(result.ok, result.problems.join("; ")).toBe(true);
    },
  );
});

test("Intl formatting is file usage rather than a new translated-message signature", () => {
  const line = "return new Intl.NumberFormat(locale).format(value);";
  expect(hasNewI18nSignature([line], [])).toBe(false);
  expect(hasI18nRelevantAddedLine(line)).toBe(false);
});

test("selected-locale number formatting does not excuse untranslated adjacent copy", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'const formatter = new Intl.NumberFormat(locale);\nexport const rows = [{ label: "Private status" }];\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, EN_CATALOG, DE_CATALOG],
      });
      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toContain("Private status");
    },
  );
});

test("recognizes production UI source under the Keiko UI app tree", () => {
  expect(isUiProductionSource(UI_FILE)).toBe(true);
  expect(isUiProductionSource("packages/keiko-ui/src/app/components/NewFeature.test.tsx")).toBe(
    false,
  );
  // Strengthened, not relaxed: a `.ts` file under the UI tree IS production UI source. The previous
  // expectation (`false`) encoded the structural blind spot that let the whole window-type registry —
  // every window title, description and launcher-field label the three window-launching surfaces
  // render — ship as English literals with this gate reporting OK on every change to it.
  expect(isUiProductionSource("packages/keiko-ui/src/app/components/copy.ts")).toBe(true);
  expect(isUiProductionSource("packages/keiko-ui/src/lib/run-summary.ts")).toBe(true);
  expect(isUiProductionSource("packages/keiko-ui/src/app/components/copy.d.ts")).toBe(false);
  // The i18n layer itself is never a subject: catalogs, the provider, and `*-i18n.ts` helpers.
  expect(isUiProductionSource(EN_CATALOG)).toBe(false);
  expect(isUiProductionSource("packages/keiko-ui/src/lib/i18n-messages.optional.en.ts")).toBe(
    false,
  );
  expect(isUiProductionSource("packages/keiko-ui/src/lib/optional-widget-i18n.ts")).toBe(false);
  expect(
    isUiProductionSource("packages/keiko-ui/src/app/components/desktop/widgets/feature-i18n.ts"),
  ).toBe(false);
  expect(isUiProductionSource("src/server.ts")).toBe(false);
});

test("passes when changed files are outside UI production source", async () => {
  await withFixture(matchingCatalogs, (repoRoot) => {
    const result = checkUiI18nGuard({
      repoRoot,
      changedFiles: ["docs/architecture.md"],
    });

    expect(result.ok).toBe(true);
    expect(result.problems).toEqual([]);
  });
});

test("passes changed UI helper files without user-facing text", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        "export function clampValue(value, min, max) {\n  return Math.max(min, Math.min(max, value));\n}\n",
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE],
      });

      expect(result.ok).toBe(true);
      expect(result.problems).toEqual([]);
      expect(result.i18nRelevantFiles).toEqual([]);
    },
  );
});

test("recognizes user-facing JSX, a11y attributes, and return strings", () => {
  expect(hasUserFacingTextLine("<p>Hard-coded text</p>")).toBe(true);
  expect(hasUserFacingTextLine("<section><p>Nested text</p></section>")).toBe(true);
  expect(hasUserFacingTextLine("<p>Wrong closing tag</span>")).toBe(false);
  expect(hasUserFacingTextLine('<p data-note="a > b">Visible text</p>')).toBe(true);
  expect(hasUserFacingTextLine("<><p>Fragment text</p></>")).toBe(true);
  expect(hasUserFacingTextLine('<p>{t("feature.title")}</p>')).toBe(false);
  expect(hasUserFacingTextLine('<button aria-label="Open">')).toBe(true);
  expect(hasUserFacingTextLine('return "Enter a name.";')).toBe(true);
  expect(
    hasUserFacingTextLine(
      "async (event: SubmitEvent<HTMLFormElement>): Promise<void> => undefined;",
    ),
  ).toBe(false);
  expect(hasUserFacingTextLine('<g transform="translate(10 10)">')).toBe(false);
  expect(hasUserFacingTextLine("// Called when the user opens a file.")).toBe(false);
});

test.each([
  'return ok ? "already saved" : "try later";',
  'return ok ? t("ok.done") : "try later";',
  'return ok ? "already saved" : t("ok.failed");',
  'return "Saved";',
  'return "Loading…";',
  'return ok ? "Saved" : "Failed";',
  '  return state.name ?? "Untitled";',
  '    ? "Speichern"',
  '    : "Verworfen";',
  'const title = label ?? "Untitled";',
  'const x = ok ? "Saved" : "No";',
  '{busy ? "Saving" : "Save"}',
  '<Button>{done ? t("a.done") : "Retry"}</Button>',
  'const text = name || "Unknown";',
  'const verb = remove ? "Delete" : "Keep";',
])("recognizes single-word and conditional copy: %s", (line) => {
  expect(hasUserFacingTextLine(line)).toBe(true);
});

test.each([
  'const sample = \'return ok ? "already saved" : "try later"\';',
  'return ok ? "idle" : "var(--opacity-disabled, 0.6)";',
  'return "idle";',
  'return ok ? "ready" : "blocked";',
  'return "POST";',
  'return "AbortError";',
  'return { kind: "Error" };',
  'return state === "Failed";',
  '  : "var(--opacity-disabled, 0.6)";',
  'const key = isLast ? "Enter" : "Tab";',
  'return "Escape";',
  'const next = back ? "ArrowUp" : "ArrowDown";',
  'headers.set(name ?? "Content-Type", value);',
  'return "Authorization";',
  'const font = family || "Inter, sans-serif";',
  'const kind = { type: "Error" };',
  'const script = \'const a = ok ? "Saved" : "No";\';',
  'const x = y; // return ok ? "Saved"',
])("leaves a machine value alone: %s", (line) => {
  expect(hasUserFacingTextLine(line)).toBe(false);
});

// SonarCloud S8786 regression: USER_FACING_ATTRIBUTE_PATTERN's quoted-value alternatives used to
// sandwich the required letter between two unbounded [^"]* groups that both overlap the letter
// class, so an unterminated quoted attribute value made the engine try every split between the
// two groups — O(n^2) worst case. A 20,000-character attribute value with no closing quote must
// stay well under budget now that the leading group excludes letters.
test("stays fast on an unterminated attribute value with no closing quote", () => {
  const line = `title="${"a".repeat(20_000)}`;
  const start = Date.now();
  const result = hasUserFacingTextLine(line);
  expect(Date.now() - start).toBeLessThan(300);
  expect(result).toBe(false);
});

// SonarCloud S8786 regression (found while fixing the sibling above): the return-string check used
// a `"[^"]*\s[A-Za-z][^"]*"`-shaped alternation whose two unbounded groups both overlap the `\s`
// half of the pivot, so an unterminated quoted return value made the engine try every split between
// them — O(n^2) worst case (314ms observed at just 20,000 characters before the fix). A 100,000
// character return value with no closing quote must now resolve in well under budget.
test("stays fast on an unterminated return string with no closing quote", () => {
  const line = `return "${"a ".repeat(100_000)}`;
  const start = Date.now();
  const result = hasUserFacingTextLine(line);
  expect(Date.now() - start).toBeLessThan(300);
  expect(result).toBe(false);
});

test("still finds a whitespace/letter pivot that isn't the first whitespace in the return string", () => {
  // The first space (before "2") is not part of a valid pivot; only the second space (before "a")
  // is. A leading-quantifier fix that merely excludes letters (like the sibling attribute fix)
  // would stop scanning at the first space and miss this — the correct fix must not do that.
  expect(hasUserFacingTextLine('return "1 2 a";')).toBe(true);
  expect(hasUserFacingTextLine('return "1 2 3";')).toBe(false);
});

test("requires catalog review only for i18n-relevant added lines", () => {
  expect(hasI18nRelevantAddedLine('return <p>{t("feature.title")}</p>;')).toBe(true);
  expect(hasI18nRelevantAddedLine("return <p>{t(`feature.title`)}</p>;")).toBe(true);
  expect(hasI18nRelevantAddedLine("const t = useTranslate();")).toBe(true);
  expect(hasI18nRelevantAddedLine("const t = useOptionalWidgetTranslate();")).toBe(true);
  expect(hasI18nRelevantAddedLine("const t = useCodingWorkbenchTranslate();")).toBe(true);
  expect(hasI18nRelevantAddedLine("const i18n = useI18n();")).toBe(true);
  expect(hasI18nRelevantAddedLine('<I18nTranslate id="feature.title" />')).toBe(true);
  expect(hasI18nRelevantAddedLine("type T = OptionalWidgetTranslate;")).toBe(true);
  expect(hasI18nRelevantAddedLine('<button aria-label="Open">')).toBe(true);
  expect(hasI18nRelevantAddedLine("readonly titleRef: RefObject<HTMLElement | null>;")).toBe(false);
  expect(hasI18nRelevantAddedLine("// Improve compatibility with the current renderer.")).toBe(
    false,
  );
});

// `return \`...\`` looks identical to the heuristic whether the string is rendered to a user or only
// ever passed to `console.warn` — a redacted operator diagnostic has exactly this shape. The
// `i18n-exempt` marker the ledger scan already trusts for "provably not user-facing" now suppresses
// relevance here too, own-line only (this pre-filter sees a diffed, filtered list of added lines, not
// full source, so an "or the line above" lookup is not reliably available).
test("an i18n-exempt marker suppresses relevance for a diagnostic-only string return", () => {
  const line =
    "return `shell-shortcuts: refused override (${id})`; // i18n-exempt: console-only operator diagnostic, never rendered";
  expect(hasI18nRelevantAddedLine(line)).toBe(false);
});

// The counterpart: recognising the marker must not become a way to smuggle real UI copy past the
// gate. An identically-shaped return with no marker is still caught.
test("still requires review for the same shape with no i18n-exempt marker", () => {
  expect(hasI18nRelevantAddedLine("return `shell-shortcuts: refused override (${id})`;")).toBe(
    true,
  );
});

// And the marker cannot be used wordlessly here either — the ledger scan's own invariant, which this
// return-statement position is not covered by that scan's own weak-exemption check.
test("a wordless i18n-exempt does not suppress relevance for a string return", () => {
  expect(
    hasI18nRelevantAddedLine(
      "return `shell-shortcuts: refused override (${id})`; // i18n-exempt: x",
    ),
  ).toBe(true);
});

test("detects changed files from the push event before SHA", () => {
  const calls = [];
  const files = changedFilesFromGit(
    "repo",
    (_repoRoot, range) => {
      calls.push(range);
      return range === "abc1234..HEAD"
        ? { ok: true, error: "", files: [UI_FILE, EN_CATALOG, DE_CATALOG] }
        : { ok: false, error: "missing range", files: [] };
    },
    {
      GITHUB_EVENT_NAME: "push",
      KEIKO_I18N_GUARD_BASE_SHA: "abc1234",
    },
  );

  expect(files).toEqual([UI_FILE, EN_CATALOG, DE_CATALOG]);
  expect(calls[0]).toBe("abc1234..HEAD");
});

test("falls back to the dev diff when the push event before SHA is unreachable", () => {
  const calls = [];

  const files = changedFilesFromGit(
    "repo",
    (_repoRoot, range) => {
      calls.push(range);
      return range === "origin/dev...HEAD"
        ? { ok: true, error: "", files: [UI_FILE] }
        : { ok: false, error: "missing range", files: [] };
    },
    {
      GITHUB_EVENT_NAME: "push",
      KEIKO_I18N_GUARD_BASE_SHA: "deadbee",
    },
  );

  expect(files).toEqual([UI_FILE]);
  expect(calls).toEqual(["deadbee..HEAD", "deadbee...HEAD", "origin/dev...HEAD"]);
});

test("detects changed files from workflow_dispatch base ref safely", () => {
  const calls = [];
  const files = changedFilesFromGit(
    "repo",
    (_repoRoot, range) => {
      calls.push(range);
      return range === "origin/release-1209...HEAD"
        ? { ok: true, error: "", files: [UI_FILE] }
        : { ok: false, error: "missing range", files: [] };
    },
    {
      GITHUB_EVENT_NAME: "workflow_dispatch",
      KEIKO_I18N_GUARD_BASE_REF: "release-1209",
    },
  );

  expect(files).toEqual([UI_FILE]);
  expect(calls[0]).toBe("origin/release-1209...HEAD");
});

test("uses only the parent commit fallback for event runs without a base", () => {
  const calls = [];
  const files = changedFilesFromGit(
    "repo",
    (_repoRoot, range) => {
      calls.push(range);
      return range === "HEAD^1..HEAD"
        ? { ok: true, error: "", files: [UI_FILE] }
        : { ok: false, error: "missing range", files: [] };
    },
    {
      GITHUB_EVENT_NAME: "workflow_dispatch",
    },
  );

  expect(files).toEqual([UI_FILE]);
  expect(calls).toEqual(["HEAD^1..HEAD"]);
});

test("prefers pull request base ref over synchronize before SHA", () => {
  const calls = [];
  const files = changedFilesFromGit(
    "repo",
    (_repoRoot, range) => {
      calls.push(range);
      return range === "origin/dev...HEAD"
        ? { ok: true, error: "", files: [EN_CATALOG, DE_CATALOG] }
        : { ok: false, error: "missing range", files: [] };
    },
    {
      GITHUB_EVENT_NAME: "pull_request",
      KEIKO_I18N_GUARD_BASE_REF: "dev",
      KEIKO_I18N_GUARD_BASE_SHA: "abc1234",
    },
  );

  expect(files).toEqual([EN_CATALOG, DE_CATALOG]);
  expect(calls[0]).toBe("origin/dev...HEAD");
});

test("rejects unsafe git env values before spawning git", () => {
  expect(() =>
    changedFilesFromGit("repo", () => ({ ok: true, error: "", files: [] }), {
      KEIKO_I18N_GUARD_BASE_REF: "--help",
    }),
  ).toThrow(/unsafe base ref/);
});

test("fails closed when changed files cannot be determined from git", () => {
  expect(() =>
    changedFilesFromGit("repo", () => ({ ok: false, error: "missing range", files: [] }), {
      GITHUB_EVENT_NAME: "push",
    }),
  ).toThrow(/could not determine changed files/);
});

test("reads explicit changed files from argv", () => {
  const files = changedFilesFromInput("repo", ["node", "script.mjs", "--files", UI_FILE], {});

  expect(files).toEqual([UI_FILE]);
});

test("reads explicit changed files from env", () => {
  const files = changedFilesFromInput("repo", ["node", "script.mjs"], {
    KEIKO_I18N_GUARD_CHANGED_FILES: `${UI_FILE}\ndocs/architecture.md`,
  });

  expect(files).toEqual([UI_FILE, "docs/architecture.md"]);
});

test("fails UI source changes that do not update both catalogs", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() { const t = useTranslate(); return <p>{t("feature.title")}</p>; }\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/i18n-messages\.en\.ts/);
      expect(result.problems.join("\n")).toMatch(/i18n-messages\.de\.ts/);
    },
  );
});

// The split-file `*-i18n.en.ts` / `*-i18n.de.ts` convention has one instance in this package; the
// dominant one is a single `*-i18n.ts` holding both language maps, which the guard used to miss —
// it told such a feature to update shared catalogs its component never reads. These pin that the
// single-file form satisfies the requirement WITHOUT weakening the English-and-German guarantee.
const SINGLE_FILE_CATALOG = "packages/keiko-ui/src/app/feature/feature-i18n.ts";
const SINGLE_FILE_UI = "packages/keiko-ui/src/app/feature/Feature.tsx";
const SINGLE_FILE_SOURCE =
  'import { useTranslate } from "@/lib/i18n";\n' +
  'export function Feature() { const t = useTranslate(); return <p>{t("feature.title")}</p>; }\n';

function singleFileCatalog(englishKeys, germanKeys) {
  const render = (entries) =>
    Object.entries(entries)
      .map(([key, value]) => `  "${key}": "${value}",`)
      .join("\n");
  return (
    `const FEATURE_EN_MESSAGES = {\n${render(englishKeys)}\n} as const;\n\n` +
    `const FEATURE_DE_MESSAGES = {\n${render(germanKeys)}\n} as const;\n`
  );
}

test("accepts a single-file feature catalog carrying both language maps", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [SINGLE_FILE_CATALOG]: singleFileCatalog(
        { "feature.title": "Title" },
        { "feature.title": "Titel" },
      ),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, SINGLE_FILE_CATALOG],
      });

      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

const FILES_FEATURE_CATALOG =
  "packages/keiko-ui/src/app/components/desktop/widgets/cards/files-widget-i18n.ts";
const FILES_FEATURE_COPY = { "tree.projectRoot": "Project", "tree.connectionFailed": "Failed" };

test.each([
  ["translated", { "qi.run.openFromHub": "Lauf öffnen" }, "", true],
  ["missing German", {}, "", false],
  ["untranslated copy", { "qi.run.openFromHub": "Lauf öffnen" }, "Open the run now", false],
])("recognizes the existing QI translation hook: %s", async (_name, german, literal, accepted) => {
  const catalog =
    "packages/keiko-ui/src/app/components/desktop/widgets/quality-intelligence/qi-i18n.ts";
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]: `export function Run() { const t = useQiTranslate(); return <p>{t("qi.run.openFromHub")}${literal}</p>; }`,
      [catalog]: singleFileCatalog({ "qi.run.openFromHub": "Open run" }, german),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({ repoRoot, changedFiles: [UI_FILE, catalog] });
      expect(result.i18nRelevantFiles).toEqual([UI_FILE]);
      expect(result.ok, result.problems.join("; ")).toBe(accepted);
      expect(result.problems.some((problem) => problem.includes("do not use the i18n API"))).toBe(
        false,
      );
    },
  );
});

test("tracks QI hook additions as localization changes", () => {
  const line = "const t = useQiTranslate();";
  expect(hasI18nRelevantAddedLine(line)).toBe(true);
  expect(hasNewI18nSignature([line], [])).toBe(true);
});

function filesWidgetCatalog(englishKeys, germanKeys) {
  return singleFileCatalog(englishKeys, germanKeys)
    .replace("FEATURE_EN_MESSAGES", "EN_FILES_WIDGET_MESSAGES")
    .replace("FEATURE_DE_MESSAGES", "DE_FILES_WIDGET_MESSAGES");
}

test.each([
  'export function Tree() { const t = useFilesWidgetTranslate(); return <button aria-label={t("tree.projectRoot")} />; }',
  'export function Connection() { const t = useFilesWidgetTranslate(); return t("tree.connectionFailed"); }',
  'export function label(t: FilesWidgetTranslate) { return t("tree.projectRoot"); }',
  'export function label(locale) { return translateFilesWidget(locale, "tree.projectRoot"); }',
])("recognizes existing Files localization API: %s", async (source) => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]: source,
      [FILES_FEATURE_CATALOG]: filesWidgetCatalog(FILES_FEATURE_COPY, FILES_FEATURE_COPY),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, FILES_FEATURE_CATALOG],
      });
      expect(result.i18nRelevantFiles).toEqual([UI_FILE]);
      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

test("still rejects untranslated copy alongside the Files localization hook", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'export function Tree() { const t = useFilesWidgetTranslate(); return <button aria-label={t("tree.projectRoot")}>Open folder now</button>; }',
      [FILES_FEATURE_CATALOG]: filesWidgetCatalog(FILES_FEATURE_COPY, FILES_FEATURE_COPY),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, FILES_FEATURE_CATALOG],
      });
      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toContain('"Open folder now"');
    },
  );
});

test("still rejects missing German Files catalog keys", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'export function Tree() { const t = useFilesWidgetTranslate(); return <button aria-label={t("tree.projectRoot")} />; }',
      [FILES_FEATURE_CATALOG]: filesWidgetCatalog(FILES_FEATURE_COPY, {}),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, FILES_FEATURE_CATALOG],
      });
      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/same keys.*tree\.projectRoot/u);
    },
  );
});

const JSON_FEATURE_CATALOG = "packages/keiko-ui/src/app/feature/feature-i18n.messages.json";
const NON_I18N_UI_FILE = "packages/keiko-ui/src/app/feature/arithmetic.ts";
const NON_I18N_UI_SOURCE = "export const add = (left, right) => left + right;\n";

test("accepts a JSON feature catalog carrying both languages", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [JSON_FEATURE_CATALOG]: JSON.stringify({
        "feature.title": { en: "Title", de: "Titel" },
      }),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, JSON_FEATURE_CATALOG],
      });

      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

test("fails a JSON feature catalog with a missing language", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [JSON_FEATURE_CATALOG]: JSON.stringify({
        "feature.title": { en: "Title" },
      }),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, JSON_FEATURE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/feature\.title/);
    },
  );
});

test.each(["", "   "])("fails a JSON feature catalog with a blank language: %j", async (de) => {
  await withFixture(
    {
      ...matchingCatalogs,
      [JSON_FEATURE_CATALOG]: JSON.stringify({
        "feature.title": { en: "Title", de },
      }),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [JSON_FEATURE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/feature\.title/u);
    },
  );
});

test.each([
  ["malformed JSON", "{"],
  ["a null root", "null"],
  ["an array root", "[]"],
  ["an empty object", "{}"],
])("fails a JSON feature catalog with %s", async (_description, catalogSource) => {
  await withFixture(
    {
      ...matchingCatalogs,
      [NON_I18N_UI_FILE]: NON_I18N_UI_SOURCE,
      [JSON_FEATURE_CATALOG]: catalogSource,
    },
    (repoRoot) => {
      for (const changedFiles of [
        [JSON_FEATURE_CATALOG],
        [NON_I18N_UI_FILE, JSON_FEATURE_CATALOG],
      ]) {
        const result = checkUiI18nGuard({ repoRoot, changedFiles });

        expect(result.ok).toBe(false);
        expect(result.problems).toHaveLength(1);
        expect(result.problems[0]).toMatch(/must contain (valid JSON|a non-empty JSON object)/u);
      }
    },
  );
});

// A keyed lookup declared AFTER the two catalogs — e.g. a closed Record mapping a server reason code
// onto a catalog key — is not catalog content. The parity slice used to run to end of file, so those
// code names read as German-only entries and broke parity in a file whose catalogs are identical.
const TRAILING_LOOKUP =
  "\nconst GUIDANCE_KEYS: Readonly<Record<string, string>> = {\n" +
  '  "pdf-needs-ocr": "feature.title",\n' +
  '  "unsupported-format": "feature.title",\n' +
  "};\n";

test("ignores a non-catalog keyed lookup declared after the two language maps", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [SINGLE_FILE_CATALOG]:
        singleFileCatalog({ "feature.title": "Title" }, { "feature.title": "Titel" }) +
        TRAILING_LOOKUP,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, SINGLE_FILE_CATALOG],
      });

      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

// The counterpart: bounding the slice must not stop the guard from seeing a REAL parity break in the
// same file shape. A German half missing a key still fails even with a trailing lookup present.
test("still fails a real parity break when a non-catalog lookup follows the maps", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [SINGLE_FILE_CATALOG]:
        singleFileCatalog(
          { "feature.title": "Title", "feature.subtitle": "Subtitle" },
          { "feature.title": "Titel" },
        ) + TRAILING_LOOKUP,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, SINGLE_FILE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/feature\.subtitle/);
    },
  );
});

test("fails a single-file feature catalog whose German half is missing a key", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [SINGLE_FILE_CATALOG]: singleFileCatalog(
        { "feature.title": "Title", "feature.subtitle": "Subtitle" },
        { "feature.title": "Titel" },
      ),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, SINGLE_FILE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/feature\.subtitle/);
    },
  );
});

test("fails a single-file feature catalog that declares only one language map", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [SINGLE_FILE_CATALOG]:
        'const FEATURE_EN_MESSAGES = {\n  "feature.title": "Title",\n} as const;\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, SINGLE_FILE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/both an English and a German message map/);
    },
  );
});

// A `-i18n.ts` file can also be a key-mapping HELPER routing through the shared catalogs
// (`managed-language-i18n.ts`, `problems-i18n.ts`, …): no local language map, values typed against
// the shared catalog's MessageKey. These pin that the guard classifies such a file by content —
// exempt from the local-map requirement, while NOT letting it satisfy the catalog-update
// requirement in place of the shared catalogs its keys actually live in.
const KEY_HELPER_FILE = "packages/keiko-ui/src/app/feature/feature-keys-i18n.ts";
const KEY_HELPER_SOURCE =
  'import type { I18nTranslate } from "@/lib/i18n";\n' +
  'import type { MessageKey } from "@/lib/i18n-messages.en";\n\n' +
  'const FEATURE_KEYS = {\n  title: "feature.title",\n} as const satisfies Readonly<Record<string, MessageKey>>;\n\n' +
  "export function featureTranslate(t: I18nTranslate) {\n" +
  "  return (key: keyof typeof FEATURE_KEYS) => t(FEATURE_KEYS[key]);\n" +
  "}\n";

test("accepts a shared-catalog key helper with the -i18n.ts suffix and no local maps", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [KEY_HELPER_FILE]: KEY_HELPER_SOURCE,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, KEY_HELPER_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

// A feature-scoped catalog has the same two seams as the shared one: a hook for components, and the
// translate TYPE as a parameter for the non-component modules that cannot call a hook. The guard
// listed `useCodingWorkbenchTranslate` but not `CodingWorkbenchTranslate`, so a label module that
// routes every string through `t(...)` was still reported as "does not use the i18n API".
const SCOPED_SEAM_FILE = "packages/keiko-ui/src/app/feature/feature-labels.ts";
const SCOPED_SEAM_SOURCE =
  'import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";\n\n' +
  "export function stateLabel(t: CodingWorkbenchTranslate): string {\n" +
  '  return t("codingWorkbench.state.idle");\n' +
  "}\n";

test("accepts a non-component module that takes a feature-scoped translate function", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [SCOPED_SEAM_FILE]: SCOPED_SEAM_SOURCE,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, SCOPED_SEAM_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

// The counterpart: recognising the scoped seam must not become a way to opt out of i18n. Naming the
// type buys a file nothing on the per-literal ledger, which is the rule that actually protects the
// rendered positions — here a registry `label` field.
test("still rejects a hardcoded registry label in a module that names the scoped translate type", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [SCOPED_SEAM_FILE]:
        'import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";\n\n' +
        'export const ROWS = [{ id: "idle", label: "Run is idle" }];\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, SCOPED_SEAM_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/untranslated user-facing literal/);
    },
  );
});

// Whole-gate regression pin for the shellShortcutState.ts refusal diagnostic (0.3.0 audit, #2802):
// a module whose ONLY "user-facing-shaped" line is a marked, redacted, console-only operator
// diagnostic must not be forced to adopt the i18n API — the string is never rendered.
const DIAGNOSTIC_ONLY_FILE = "packages/keiko-ui/src/app/feature/feature-diagnostic.ts";
const DIAGNOSTIC_ONLY_SOURCE =
  "export function featureRefusalDiagnostic(id) {\n" +
  "  // i18n-exempt: console-only operator diagnostic, never rendered to the end user\n" +
  "  return `feature: refused override (${id})`;\n" +
  "}\n\n" +
  "export function surfaceFeatureRefusal(id) {\n" +
  "  const message = featureRefusalDiagnostic(id);\n" +
  '  if (typeof console !== "undefined") console.warn(message);\n' +
  "}\n";

test("does not require the i18n API for a module whose only literal is a marked operator diagnostic", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [DIAGNOSTIC_ONLY_FILE]: DIAGNOSTIC_ONLY_SOURCE,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, DIAGNOSTIC_ONLY_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.i18nRelevantFiles).not.toContain(DIAGNOSTIC_ONLY_FILE);
      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

// The counterpart at whole-gate level: the same shape with NO marker still fails, so the exemption
// cannot be read as "diagnostic strings are exempt from i18n by convention".
test("still requires the i18n API for the same diagnostic shape with no i18n-exempt marker", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [DIAGNOSTIC_ONLY_FILE]: DIAGNOSTIC_ONLY_SOURCE.replace(
        "  // i18n-exempt: console-only operator diagnostic, never rendered to the end user\n",
        "",
      ),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, DIAGNOSTIC_ONLY_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.i18nRelevantFiles).toContain(DIAGNOSTIC_ONLY_FILE);
      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/do not use the i18n API/);
    },
  );
});

// And a wordless marker on that same file must not succeed either — the escape hatch cannot be used
// wordlessly at this position any more than at a JSX/attribute/label position.
test("still requires the i18n API when the marker's reason is too short", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [DIAGNOSTIC_ONLY_FILE]: DIAGNOSTIC_ONLY_SOURCE.replace(
        "console-only operator diagnostic, never rendered to the end user",
        "x",
      ),
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, DIAGNOSTIC_ONLY_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/do not use the i18n API/);
    },
  );
});

test("a key helper does not satisfy the catalog-update requirement by itself", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [SINGLE_FILE_UI]: SINGLE_FILE_SOURCE,
      [KEY_HELPER_FILE]: KEY_HELPER_SOURCE,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [SINGLE_FILE_UI, KEY_HELPER_FILE],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/was not updated/);
    },
  );
});

// The invariant this pins is "a UI file that touches the i18n module and STILL hardcodes text must
// fail". It is unchanged; the reason reported for it is now stronger. `I18nTranslate` is a real i18n
// seam (a non-component module receives the translate function as a parameter — how the window-type
// registry localizes), so the file-level "does not use the i18n API" heuristic no longer fires on it.
// The per-literal rule catches the same file and names the exact untranslated string instead, which is
// the failure the author can act on. The file-level heuristic keeps its own coverage below, in the
// case where the file has no i18n seam at all.
test("fails UI source changes that only import the i18n module", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'import type { I18nTranslate } from "@/lib/i18n";\nexport function NewFeature() { return <p>Hard-coded text</p>; }\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/untranslated user-facing literal/);
      expect(result.problems.join("\n")).toMatch(/"Hard-coded text"/);
    },
  );
});

test("fails mixed UI diffs when one file hard-codes text", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() { const t = useTranslate(); return <p>{t("feature.title")}</p>; }\n',
      "packages/keiko-ui/src/app/components/AnotherFeature.tsx":
        "export function AnotherFeature() { return <p>Hard-coded text</p>; }\n",
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [
          UI_FILE,
          "packages/keiko-ui/src/app/components/AnotherFeature.tsx",
          EN_CATALOG,
          DE_CATALOG,
        ],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/AnotherFeature\.tsx/);
    },
  );
});

test("fails UI source changes that only contain raw translate syntax", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'export function NewFeature() {\n  return <svg><g transform="translate(10 10)"><text>Label</text></g></svg>;\n}\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/do not use the i18n API/);
    },
  );
});

test("passes UI source changes with i18n usage and both catalogs", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]:
        'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() { const t = useTranslate(); return <p>{t("feature.title")}</p>; }\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.ok).toBe(true);
      expect(result.problems).toEqual([]);
    },
  );
});

test("fails when English and German catalog keys drift", async () => {
  await withFixture(
    {
      [EN_CATALOG]:
        'export const EN_MESSAGES = {\n  "feature.title": "Title",\n  "feature.subtitle": "Subtitle",\n} as const;\n',
      [DE_CATALOG]:
        'import type { MessageCatalog } from "./i18n-messages.en";\n\nexport const DE_MESSAGES = {\n  "feature.title": "Titel",\n} satisfies MessageCatalog;\n',
      [UI_FILE]:
        'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() { const t = useTranslate(); return <p>{t("feature.title")}</p>; }\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, EN_CATALOG, DE_CATALOG],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toMatch(/feature\.subtitle/);
    },
  );
});

async function withGitFixture(callback) {
  const repoRoot = await mkdtemp(join(tmpdir(), "keiko-i18n-guard-git-"));
  const savedBaseSha = process.env.KEIKO_I18N_GUARD_BASE_SHA;
  const run = (args) => spawnSync("git", args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" });

  try {
    run(["init", "-q"]);
    run(["config", "user.email", "test@example.com"]);
    run(["config", "user.name", "Test"]);
    for (const [file, contents] of Object.entries({
      [LITERAL_BASELINE]: '{ "files": {} }\n',
      ...matchingCatalogs,
    })) {
      await writeRepoFile(repoRoot, file, contents);
    }
    await writeRepoFile(
      repoRoot,
      UI_FILE,
      'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() {\n  const t = useTranslate();\n  return (\n    <p>\n      {t("feature.title")}\n    </p>\n  );\n}\n',
    );
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "base"]);
    const baseSha = run(["rev-parse", "HEAD"]).stdout.trim();
    process.env.KEIKO_I18N_GUARD_BASE_SHA = baseSha;

    return await callback(repoRoot, run);
  } finally {
    if (savedBaseSha === undefined) delete process.env.KEIKO_I18N_GUARD_BASE_SHA;
    else process.env.KEIKO_I18N_GUARD_BASE_SHA = savedBaseSha;
    await rm(repoRoot, { recursive: true, force: true });
  }
}

test("the i18n entry point prefers explicit files to the environment selection", async () => {
  vi.stubEnv("KEIKO_I18N_GUARD_CHANGED_FILES", "README.md");
  try {
    await withFixture(
      { [UI_FILE]: "export const Example = () => <p>Untranslated copy</p>;\n" },
      async (repoRoot) => {
        expect(await runUiI18nGuard([], repoRoot)).toBe(0);
        expect(await runUiI18nGuard(["--files", UI_FILE], repoRoot)).toBe(1);
      },
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

test.each(["--write-baseline", "--prune-baseline"])(
  "%s keeps the i18n baseline in the repository's Prettier format",
  async (mode) => {
    await withGitFixture(async (repoRoot) => {
      await writeRepoFile(repoRoot, ".prettierrc.json", '{"useTabs":true}\n');
      await writeRepoFile(repoRoot, UI_FILE, "export const Example = () => <p>Legacy title</p>;\n");
      await writeRepoFile(
        repoRoot,
        LITERAL_BASELINE,
        baselineFixture({ [UI_FILE]: ["Legacy title", "Removed title"] })[LITERAL_BASELINE],
      );
      expect(await runUiI18nGuard([mode], repoRoot)).toBe(0);
      const baseline = await readFile(join(repoRoot, LITERAL_BASELINE), "utf8");
      expect(JSON.parse(baseline).files).toEqual({ [UI_FILE]: ["Legacy title"] });
      expect(baseline).toContain(`\t\t"${UI_FILE}": ["Legacy title"]`);
      expect(await runUiI18nGuard([mode], repoRoot)).toBe(0);
      expect(await readFile(join(repoRoot, LITERAL_BASELINE), "utf8")).toBe(baseline);
      expect(await runUiI18nGuard(["--all"], repoRoot)).toBe(0);

      await writeRepoFile(
        repoRoot,
        UI_FILE,
        "export const Example = () => <p>Untranslated copy</p>;\n",
      );
      expect(await runUiI18nGuard(["--all"], repoRoot)).toBe(1);
      await rm(join(repoRoot, LITERAL_BASELINE));
      expect(await runUiI18nGuard(["--prune-baseline"], repoRoot)).toBe(1);
    });
  },
);

test("passes a pure refactor of an already-translated file with no new user-facing text", async () => {
  const result = await withGitFixture(async (repoRoot, run) => {
    // The unchanged t("feature.title") call stays on its own line, untouched, exactly like a real
    // diff hunk that only edits nearby structural code (e.g. adding a ref/tabIndex to a heading).
    await writeRepoFile(
      repoRoot,
      UI_FILE,
      'import { useRef } from "react";\nimport { useTranslate } from "@/lib/i18n";\nexport function NewFeature() {\n  const t = useTranslate();\n  const ref = useRef(null);\n  return (\n    <p ref={ref}>\n      {t("feature.title")}\n    </p>\n  );\n}\n',
    );

    run(["add", "-A"]);
    run(["commit", "-q", "-m", "refactor"]);

    return checkUiI18nGuard({ repoRoot, changedFiles: [UI_FILE] });
  });

  expect(result.ok).toBe(true);
  expect(result.problems).toEqual([]);
});

test("passes when an existing translation key moves into a different JSX element", async () => {
  const result = await withGitFixture(async (repoRoot, run) => {
    await writeRepoFile(
      repoRoot,
      UI_FILE,
      'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() {\n  const t = useTranslate();\n  return (\n    <output>\n      {t("feature.title")}\n    </output>\n  );\n}\n',
    );
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "use semantic output"]);

    return checkUiI18nGuard({ repoRoot, changedFiles: [UI_FILE] });
  });

  expect(result.ok).toBe(true);
  expect(result.problems).toEqual([]);
});

// A split-file feature catalog pair (the Coding Workbench boundary) is a catalog like the shared
// ones: a control reusing a key both of its halves already hold adds no text, while a key only one
// half holds still demands the catalog update (#4271).
const PAIR_EN_CATALOG = "packages/keiko-ui/src/app/components/feature/feature-i18n.en.ts";
const PAIR_DE_CATALOG = "packages/keiko-ui/src/app/components/feature/feature-i18n.de.ts";

async function reuseFeatureKey(deKeys) {
  return withGitFixture(async (repoRoot, run) => {
    await writeRepoFile(
      repoRoot,
      PAIR_EN_CATALOG,
      'export const FEATURE_EN_MESSAGES = {\n  "feature.controls.stop": "Stop",\n} as const;\n',
    );
    const deEntries = deKeys.map((key) => `  "${key}": "Anhalten",\n`).join("");
    await writeRepoFile(
      repoRoot,
      PAIR_DE_CATALOG,
      `export const FEATURE_DE_MESSAGES = {\n${deEntries}};\n`,
    );
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "feature catalog"]);
    process.env.KEIKO_I18N_GUARD_BASE_SHA = run(["rev-parse", "HEAD"]).stdout.trim();
    await writeRepoFile(
      repoRoot,
      UI_FILE,
      'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() {\n  const t = useTranslate();\n  return (\n    <p>\n      {t("feature.title")}\n      <button aria-label={t("feature.controls.stop")} />\n    </p>\n  );\n}\n',
    );
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "reuse"]);
    return checkUiI18nGuard({ repoRoot, changedFiles: [UI_FILE] });
  });
}

test("passes a control that reuses a key both halves of a feature catalog pair hold", async () => {
  const result = await reuseFeatureKey(["feature.controls.stop"]);
  expect(result.problems).toEqual([]);
  expect(result.ok).toBe(true);
});

test("still demands a catalog update when only one half of a feature pair holds the key", async () => {
  const result = await reuseFeatureKey([]);
  expect(result.ok).toBe(false);
  expect(result.problems.join("\n")).toContain(EN_CATALOG);
});

test("fails a change that adds a genuinely new translation key without updating catalogs", async () => {
  const result = await withGitFixture(async (repoRoot, run) => {
    await writeRepoFile(
      repoRoot,
      UI_FILE,
      'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() {\n  const t = useTranslate();\n  return (\n    <>\n      <p>{t("feature.title")}</p>\n      <p>{t("feature.subtitle")}</p>\n    </>\n  );\n}\n',
    );
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "add subtitle"]);

    return checkUiI18nGuard({ repoRoot, changedFiles: [UI_FILE] });
  });

  expect(result.ok).toBe(false);
  expect(result.problems.join("\n")).toMatch(/i18n-messages\.en\.ts/);
});

test("fails a change that adds new hard-coded user-facing text", async () => {
  const result = await withGitFixture(async (repoRoot, run) => {
    await writeRepoFile(
      repoRoot,
      UI_FILE,
      'import { useTranslate } from "@/lib/i18n";\nexport function NewFeature() {\n  const t = useTranslate();\n  return (\n    <>\n      <p>{t("feature.title")}</p>\n      <p>Hard-coded text</p>\n    </>\n  );\n}\n',
    );
    run(["add", "-A"]);
    run(["commit", "-q", "-m", "add hard-coded text"]);

    return checkUiI18nGuard({ repoRoot, changedFiles: [UI_FILE] });
  });

  expect(result.ok).toBe(false);
  expect(result.problems.join("\n")).toMatch(/i18n-messages\.en\.ts/);
});

const FEATURE_EN = "packages/keiko-ui/src/app/components/widgets/example/example-i18n.en.ts";
const FEATURE_DE = "packages/keiko-ui/src/app/components/widgets/example/example-i18n.de.ts";
const FEATURE_UI_FILE = "packages/keiko-ui/src/app/components/widgets/example/ExamplePanel.tsx";
const featureUiSource =
  'const t = useCodingWorkbenchTranslate();\nexport const label = t("example.title");\n';

test("accepts a changed feature catalog pair in place of the shared catalogs", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [FEATURE_UI_FILE]: featureUiSource,
      [FEATURE_EN]: 'export const EN = {\n  "example.title": "Example",\n} as const;\n',
      [FEATURE_DE]: 'export const DE = {\n  "example.title": "Beispiel",\n} as const;\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [FEATURE_UI_FILE, FEATURE_EN, FEATURE_DE],
      });

      expect(result.problems).toEqual([]);
      expect(result.ok).toBe(true);
    },
  );
});

test("flags a feature catalog changed without its language counterpart", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [FEATURE_UI_FILE]: featureUiSource,
      [FEATURE_EN]: 'export const EN = {\n  "example.title": "Example",\n} as const;\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [FEATURE_UI_FILE, FEATURE_EN],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toContain("without its language counterpart");
    },
  );
});

test("flags mismatched keys across a changed feature catalog pair", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [FEATURE_UI_FILE]: featureUiSource,
      [FEATURE_EN]:
        'export const EN = {\n  "example.title": "Example",\n  "example.extra": "Extra",\n} as const;\n',
      [FEATURE_DE]: 'export const DE = {\n  "example.title": "Beispiel",\n} as const;\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [FEATURE_UI_FILE, FEATURE_EN, FEATURE_DE],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toContain("must expose the same keys");
    },
  );
});

// The optional-widget catalog pair (`useOptionalWidgetTranslate`) is a real English/German catalog
// that predates the `-i18n.{en,de}.ts` naming, so the guard used to send a component reading it to
// shared catalogs it never touches (#2768). These pin that the pair satisfies the requirement
// WITHOUT weakening the English-and-German guarantee: one half alone still fails.
const OPTIONAL_EN = "packages/keiko-ui/src/lib/i18n-messages.optional.en.ts";
const OPTIONAL_DE = "packages/keiko-ui/src/lib/i18n-messages.optional.de.ts";
const optionalUiSource =
  'const t = useOptionalWidgetTranslate();\nexport const label = t("quickAccess.title");\n';

test("accepts a changed optional-widget catalog pair in place of the shared catalogs", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]: optionalUiSource,
      [OPTIONAL_EN]:
        'export const OPTIONAL_WIDGET_EN_MESSAGES = {\n  "quickAccess.title": "Quick access",\n} as const;\n',
      [OPTIONAL_DE]:
        'export const OPTIONAL_WIDGET_DE_MESSAGES = {\n  "quickAccess.title": "Schnellzugriff",\n} satisfies OptionalWidgetMessageCatalog;\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, OPTIONAL_EN, OPTIONAL_DE],
      });

      expect(result.problems.join("\n")).toBe("");
      expect(result.ok).toBe(true);
    },
  );
});

test("rejects a one-sided optional-widget catalog change and names the missing half", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [UI_FILE]: optionalUiSource,
      [OPTIONAL_EN]:
        'export const OPTIONAL_WIDGET_EN_MESSAGES = {\n  "quickAccess.title": "Quick access",\n} as const;\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({
        repoRoot,
        changedFiles: [UI_FILE, OPTIONAL_EN],
      });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toContain("without its counterpart");
      expect(result.problems.join("\n")).toContain("i18n-messages.optional.de.ts");
    },
  );
});

// ---------------------------------------------------------------------------
// Untranslated user-facing literal detection.
//
// The guard's original question — "does this changed .tsx mention an i18n API anywhere in the file?" —
// cannot fail on the case it exists to prevent. These tests pin the per-literal rule that can.

const REGISTRY_FILE = "packages/keiko-ui/src/app/components/desktop/windows/Registry.ts";
const REGISTRY_SOURCE =
  'export const WINDOWS = [\n  { id: "files", label: "Files", desc: "Browse a folder" },\n];\n';

test("flags a user-facing literal in each of the three positions a user reads it", () => {
  expect(untranslatedLiteralsInLine('      <span className="pal-name">New window</span>')).toEqual([
    "New window",
  ]);
  expect(untranslatedLiteralsInLine('        aria-label="Browse source file"')).toEqual([
    "Browse source file",
  ]);
  expect(untranslatedLiteralsInLine('  { id: "unit", label: "Unit Test Agent" },')).toEqual([
    "Unit Test Agent",
  ]);
  expect(untranslatedLiteralsInLine('  descKey: "window.type.files.desc",')).toEqual([]);
  expect(untranslatedLiteralsInLine('      <span>{t("workspace.newWindow")}</span>')).toEqual([]);
  expect(untranslatedLiteralsInLine('  // label: "Commented out copy"')).toEqual([]);
});

// KEIKO-0299: the line-scoped scanner was blind to two real positions. The AST rewrite catches
// both, and these are the reproductions the finding requires.
test("catches JSX text whose opening and closing tags are on different lines", () => {
  const findings = untranslatedLiteralsInSource(`<div>\n  Hello there\n</div>`).findings;
  expect(findings.length).toBeGreaterThan(0);
  expect(findings[0].text).toContain("Hello there");
});

test("catches a string-literal JSX expression-container child in both quote styles", () => {
  for (const src of [`<p>{"No chats"}</p>`, `<p>{'No chats'}</p>`]) {
    const findings = untranslatedLiteralsInSource(src).findings;
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0].text).toContain("No chats");
  }
});

test("still ignores dynamic JSX expressions and machine tokens", () => {
  expect(untranslatedLiteralsInSource(`<span>{ready}</span>`).findings).toEqual([]);
  expect(untranslatedLiteralsInSource(`<span>{"open-directory"}</span>`).findings).toEqual([]);
});

// KEIKO-0299 (review-follow-up): the AST scanner used to collect ANY string-literal expression
// container, including those inside JsxAttribute values. `className={"Internal label"}` is code,
// not user-visible text, and the per-line attribute pass already inspects which attribute names
// are user-facing — double-counting under different rules would generate false ledger entries.
test("does not scan string literals inside JSX attribute expression containers", () => {
  expect(
    untranslatedLiteralsInSource(
      `<Widget className={"Internal label"} data-test-id={'internal token'} />`,
    ).findings,
  ).toEqual([]);
});

// KEIKO-0299 (review-follow-up): the initial ship of the AST scanner parsed EVERY UI source as
// TSX. That made TypeScript-generic syntax in ordinary `.ts` files (`<T>`, `ReadonlySet<...>`)
// look like JSX opening tags — the parser then emitted their surrounding source as a stream of
// JsxText nodes, generating dozens of false untranslated-copy entries for pure-code files. The
// fix picks ScriptKind by extension; these two cases pin that choice: identical source, parsed
// as TS, produces zero findings; parsed as TSX (via a `.tsx` filename), produces the JsxText
// interpretation.
test("parses .ts sources with the TypeScript grammar (no JSX interpretation)", () => {
  const generic = `const asType = <T,>(value: T): T => value;\nconst set: ReadonlySet<string> = new Set();\n`;
  expect(untranslatedLiteralsInSource(generic, "packages/x/y.ts").findings).toEqual([]);
});

test("still parses .tsx sources as TSX", () => {
  const jsx = `<p>\n  Hello there\n</p>`;
  const findings = untranslatedLiteralsInSource(jsx, "packages/x/y.tsx").findings;
  expect(findings.length).toBeGreaterThan(0);
});

// KEIKO-0299 (review-follow-up): boundary inputs the scanner must not throw on. Empty source,
// whitespace-only source, and a source with an unterminated JSX element (mid-edit state) all
// need to produce a valid `{findings, weakExemptions}` shape instead of a parser exception.
test("returns an empty result for empty and whitespace-only sources", () => {
  expect(untranslatedLiteralsInSource("").findings).toEqual([]);
  expect(untranslatedLiteralsInSource("").weakExemptions).toEqual([]);
  expect(untranslatedLiteralsInSource("   \n\n  \n").findings).toEqual([]);
});

// Coderabbit outside-diff on 889eff53: `ts.createSourceFile` returns a partial AST on
// malformed input, so the JSX visitor sees a subset of nodes and the gate can silently pass
// on a syntactically broken file. The scanner now fails-closed on any parse diagnostic when
// a REAL filename is passed (production `literalScanForFile` call site always does). Test
// fragments without a filename still get graceful degradation (top-level JSX reports parse
// diagnostics even though the fragment is meaningful to the AST visitor) — the fragment
// path is unit-test-only and cannot ship code.
test("throws on malformed source when a real filename is passed", () => {
  expect(() => untranslatedLiteralsInSource(`<div>{"Hello"`, "packages/x/y.tsx")).toThrow(
    /parse diagnostic/u,
  );
});

test("still allows test fragments without a filename to scan gracefully", () => {
  // Top-level JSX like this reports parse diagnostics under TSX ScriptKind, but the AST
  // visitor still walks JsxText/JsxExpression meaningfully. Fragment path only, no filename.
  const result = untranslatedLiteralsInSource(`<div>{"Hello"`);
  expect(result).toHaveProperty("findings");
  expect(Array.isArray(result.findings)).toBe(true);
});

// KEIKO-0299 (review-follow-up): the initial ship reclassified parsed JSX text via
// `isCommentLine(lines[line - 1])`, which discarded legitimate user copy whose source line
// happened to start with `*`, `//`, or `/*` (an indented `* Required fields` inside a multi-line
// paragraph is the canonical example). The parser already strips C-style comments from JsxText
// nodes, so no line-level reclassification is correct here.
test("does not discard parsed JSX text whose source line looks like a comment", () => {
  const src = `<p>\n  * Required fields\n</p>`;
  const findings = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings;
  expect(findings.length).toBeGreaterThan(0);
  expect(findings[0].text).toContain("Required fields");
});

// KEIKO-0299 (review-follow-up): a JSX child template expression (`` `Hello ${name}` ``) is
// neither a StringLiteral nor a NoSubstitutionTemplateLiteral, so the initial ship silently
// ignored the literal spans it carries. Extract them (head + each templateSpan.literal) so newly
// added user copy in that shape lands in the ledger; templates that contain only interpolations
// stay ignored because their combined literal text is empty.
test("collects literal spans from JSX child template expressions", () => {
  const src = "<p>{`Hello ${name}, welcome`}</p>";
  const findings = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings;
  expect(findings.length).toBeGreaterThan(0);
  expect(findings[0].text).toContain("Hello");
  expect(findings[0].text).toContain("welcome");
});

test("still ignores JSX child template expressions that contain only interpolations", () => {
  expect(
    untranslatedLiteralsInSource("<p>{`${prefix}${value}`}</p>", "packages/x/y.tsx").findings,
  ).toEqual([]);
});

// KEIKO-0299 (review-follow-up on 4b557d96): a template expression whose SUBSTITUTIONS contain
// literals (`` `${expanded ? "Collapse" : "Expand"} ${project.name}` ``) had its branch strings
// invisible to the ledger — the template-part scan sees only whitespace between the spans. Codex
// 3792964062. Recurse into each `span.expression` using the same helper so conditionals,
// templates, and logical fallbacks inside substitutions all surface.
test("collects literals inside template substitutions", () => {
  const src = '<span>{`${expanded ? "Collapse" : "Expand"} ${project.name}`}</span>';
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx")
    .findings.map((f) => f.text)
    .sort();
  expect(texts).toContain("Collapse");
  expect(texts).toContain("Expand");
});

test("collects a `??` fallback inside a template substitution", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>{`Prefix ${label ?? "Fallback label"} suffix`}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Fallback label");
});

// KEIKO-0299 (review-follow-up rollup, codex 3792986615 + 3792824431): positive JSX-child
// recursion cases share the same shape (define a source string, extract literals, assert
// containment). SonarCloud S5976 flagged the earlier per-test spelling as unnecessary
// duplication; consolidated via `test.each` while preserving each case's semantic intent in
// its `name`. Recursion covers: call arguments (`definedOr(x, "this file")` — returns fallback
// verbatim), simple conditionals, and nested conditionals + template branches.
test.each([
  {
    name: "a call-expression argument",
    src: '<p>{`Agent patch review for ${definedOr(name, "this file")}`}</p>',
    expected: ["this file"],
  },
  {
    name: "each branch of a conditional expression",
    src: '<span>{cond ? "Indexing" : "Index"}</span>',
    expected: ["Indexing", "Index"],
  },
  {
    name: "nested conditionals and template branches",
    src: '<span>{a ? (b ? "First one" : "Second one") : `Third ${x} one`}</span>',
    expected: ["First one", "Second one"],
  },
])("collects rendered literals from $name", ({ src, expected }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  for (const literal of expected) expect(texts).toContain(literal);
});

// Negative complements for the same set: shapes whose only "literals" are machine tokens or
// non-literal expressions must not enter the ledger.
test.each([
  {
    name: "call whose only literal is a machine token",
    src: '<p>{translate("feature.title")}</p>',
  },
  {
    name: "conditional whose branches are only expressions",
    src: "<span>{cond ? a : b}</span>",
  },
])("does not flag $name", ({ src }) => {
  expect(untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings).toEqual([]);
});

// KEIKO-0299 (review-follow-up on 44b9ef9b): `{label ?? "Default"}`, `{a || "Fallback"}`,
// `{ready && "Ready now"}` — the logical-fallback shapes that used to be invisible to both
// the AST scanner and the per-line fallback.
test("collects literal operands of `??`, `||`, and `&&` in JSX children", () => {
  for (const src of [
    '<span>{label ?? "Default label"}</span>',
    '<span>{label || "Fallback label"}</span>',
    '<span>{ready && "Ready now"}</span>',
  ]) {
    const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx")
      .findings.map((f) => f.text)
      .join(" | ");
    expect(texts.length).toBeGreaterThan(0);
  }
});

// KEIKO-0299 (review-follow-up on 44b9ef9b): user-facing attribute EXPRESSIONS. The per-line
// pass only sees `aria-label="Copy"`; an `aria-label={cond ? "Copied" : "Copy code block"}` or
// `title={hasSources ? undefined : "Attach a source…"}` used to be invisible. The AST pass now
// restricts to the same attribute-name set the per-line policy targets.
test("collects literals from user-facing attribute value expressions", () => {
  const texts = untranslatedLiteralsInSource(
    '<button aria-label={copied ? "Copied" : "Copy code block"}>x</button>',
    "packages/x/y.tsx",
  )
    .findings.map((f) => f.text)
    .sort();
  expect(texts).toContain("Copied");
  expect(texts).toContain("Copy code block");
});

test("collects a `??` fallback in a user-facing attribute expression", () => {
  const texts = untranslatedLiteralsInSource(
    '<div title={label ?? "Attach a source"} />',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Attach a source");
});

test("still ignores expression values on non-user-facing attributes", () => {
  expect(
    untranslatedLiteralsInSource(
      '<div className={cond ? "primary" : "secondary"} />',
      "packages/x/y.tsx",
    ).findings,
  ).toEqual([]);
});

// KEIKO-0299 (review-follow-up on a0ee79ae): `&&` short-circuits. The LEFT operand only
// controls evaluation and is NEVER rendered as user copy; only the right operand is. A
// literal on the left (`{"Feature enabled" && value}`) is code, not rendered text, and must
// not enter the ledger. Coderabbit 3792888551.
test("does not collect the left operand of `&&` in JSX children", () => {
  expect(
    untranslatedLiteralsInSource('<span>{"Feature enabled" && value}</span>', "packages/x/y.tsx")
      .findings,
  ).toEqual([]);
});

test("still collects the right operand of `&&` in JSX children", () => {
  const findings = untranslatedLiteralsInSource(
    '<span>{ready && "Ready now"}</span>',
    "packages/x/y.tsx",
  ).findings;
  expect(findings.map((f) => f.text)).toContain("Ready now");
});

// KEIKO-0299 (review-follow-up on a0ee79ae): each recursively-extracted literal must carry its
// own source position, not the outer expression's start line. A multi-line conditional whose
// branches sit on different lines has to report those lines exactly so an exemption on one
// branch does not silently cover the other and the ledger diff points reviewers at the right
// spot. Coderabbit 3792888549.
test("assigns each conditional branch its own source line", () => {
  const src = '<span>{\n  cond\n    ? "First branch"\n    : "Second branch"\n}</span>';
  const byText = new Map(
    untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => [f.text, f.line]),
  );
  expect(byText.get("First branch")).toBe(3);
  expect(byText.get("Second branch")).toBe(4);
});

test("assigns each attribute-expression branch its own source line", () => {
  const src = '<button aria-label={\n  cond\n    ? "Copied"\n    : "Copy code block"\n}>x</button>';
  const byText = new Map(
    untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => [f.text, f.line]),
  );
  expect(byText.get("Copied")).toBe(3);
  expect(byText.get("Copy code block")).toBe(4);
});

// KEIKO-0299 (review-follow-up on af74e79b): custom components spell accessible-name props in
// camelCase (`<KeikoSelect ariaLabel="…">`), so the AST attribute pass now recognises both
// kebab-case ARIA names AND their camelCase equivalents plus the label-field set custom
// components use for the same role. Codex 3792890962.
test("collects literals from camelCase user-facing attribute expressions", () => {
  const texts = untranslatedLiteralsInSource(
    '<KeikoSelect ariaLabel={busy ? "Working now" : "Select source"} />',
    "packages/x/y.tsx",
  )
    .findings.map((f) => f.text)
    .sort();
  expect(texts).toContain("Working now");
  expect(texts).toContain("Select source");
});

test("collects literals from `label` and `description` prop expressions on custom components", () => {
  const texts = untranslatedLiteralsInSource(
    '<Item label={cond ? "Enabled" : "Disabled"} description={fallback ?? "Long description"} />',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Enabled");
  expect(texts).toContain("Disabled");
  expect(texts).toContain("Long description");
});

// KEIKO-0299 (review-follow-up on 9547abd1): a directly-quoted camelCase prop like
// `<KeikoSelect ariaLabel="Relationship type" />` has a StringLiteral initializer (not a
// JsxExpression), so the AST attribute pass silently dropped it. The per-line fallback only
// recognises kebab-case attribute names before `=`, and LABEL_FIELD_NAME_RE expects `:`, so
// nothing caught it. Codex 3792941801.
test("collects directly quoted camelCase prop literals", () => {
  const texts = untranslatedLiteralsInSource(
    '<KeikoSelect ariaLabel="Relationship type" label="Source" />',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Relationship type");
  expect(texts).toContain("Source");
});

// Values here MUST pass `isTranslatableCopy` (multi-word letter phrases) so that if `testId` or
// `className` were mistakenly added to `USER_FACING_ATTRIBUTE_NAMES`, the assertion would fail.
// Single lowercase tokens (`"primary"`, `"relationship-picker"`) are rejected by
// `isTranslatableCopy` regardless of the attribute name, so they can't pin the name gate.
// Coderabbit 3793025303.
test("still ignores directly quoted values on non-user-facing camelCase props", () => {
  expect(
    untranslatedLiteralsInSource(
      '<KeikoSelect testId="Relationship picker" className="Primary button" />',
      "packages/x/y.tsx",
    ).findings,
  ).toEqual([]);
});

// KEIKO-0299 (review-follow-up on 23447289, codex 3793028199): transparent TypeScript
// wrappers (AsExpression, SatisfiesExpression, NonNullExpression) don't change runtime value,
// so a literal wrapped in them still renders as user copy. Recursion must unwrap them. All
// wrapper shapes and both JSX-child and JSX-attribute positions live in the same parameterised
// case so a fifth wrapper is one row, not one new test (SonarCloud S5976).
test.each([
  { src: '<p>{"Delete account" as const}</p>', expected: "Delete account" },
  { src: '<p>{"Delete account" satisfies string}</p>', expected: "Delete account" },
  { src: '<p>{("Delete account" as string | undefined)!}</p>', expected: "Delete account" },
  {
    src: '<button aria-label={"Copy code block" as const}>x</button>',
    expected: "Copy code block",
  },
])(
  "unwraps transparent TypeScript wrappers around a rendered literal ($src)",
  ({ src, expected }) => {
    const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
    expect(texts).toContain(expected);
  },
);

// KEIKO-0299 (review-follow-up on 23447289, codex 3793028208): a JSX spread attribute
// `<button {...{ "aria-label": "…" }} />` reaches the element as JsxSpreadAttribute. When the
// spread expression is an inline ObjectLiteral, inspect its properties against the same
// user-facing name set so a spread rendering an accessible label enters the ledger.
test("collects user-facing literals in inline JSX spread attributes", () => {
  const texts = untranslatedLiteralsInSource(
    '<button {...{ "aria-label": "Delete account", label: "Delete" }} />',
    "packages/x/y.tsx",
  )
    .findings.map((f) => f.text)
    .sort();
  expect(texts).toContain("Delete account");
  expect(texts).toContain("Delete");
});

test("still ignores non-user-facing keys in JSX spread attributes", () => {
  expect(
    untranslatedLiteralsInSource(
      '<button {...{ testId: "Test button", className: "Primary large" }} />',
      "packages/x/y.tsx",
    ).findings,
  ).toEqual([]);
});

test("still ignores non-inline JSX spreads (dynamic props object)", () => {
  expect(
    untranslatedLiteralsInSource("<button {...restProps} />", "packages/x/y.tsx").findings,
  ).toEqual([]);
});

// Codex 3793436213 on 85fae083: `<button {...({ "aria-label": "Delete account" } as const)}`
// — the spread expression is an AsExpression wrapping the ObjectLiteral, so the direct-type
// check used to miss it. Unwrap transparent wrappers (parens, `as`, `satisfies`, `!`) before
// inspecting the object properties, matching the JSX-child recursion policy.
test.each([
  {
    label: "as const wrapper",
    src: '<button {...({ "aria-label": "Delete account" } as const)} />',
  },
  {
    label: "satisfies wrapper",
    src: '<button {...({ "aria-label": "Delete account" } satisfies Record<string, string>)} />',
  },
  {
    label: "parenthesised object",
    src: '<button {...({ "aria-label": "Delete account" })} />',
  },
])("unwraps transparent wrappers around a JSX spread object literal ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("Delete account");
});

// Codex 3793469155 on 15310097: `<button {...{ ["aria-label"]: "Delete account" }} />` — TS
// represents the key as a ComputedPropertyName wrapping a StringLiteral. The earlier
// `objectPropertyKey` returned null for it and the value was never scanned. Unwrap constant
// computed keys (StringLiteral / NoSubstitutionTemplateLiteral) so the value reaches the ledger.
test.each([
  {
    label: "string-literal computed key",
    src: '<button {...{ ["aria-label"]: "Delete account" }} />',
  },
  {
    label: "template-literal computed key",
    src: "<button {...{ [`aria-label`]: 'Delete account' }} />",
  },
])("unwraps constant computed property keys in JSX spread objects ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("Delete account");
});

// Coderabbit 3793501299 on 9dd3bf78: pin that the user-facing-attribute-name gate STILL fires
// for computed keys. Without a negative case, dropping the `USER_FACING_ATTRIBUTE_NAMES` check
// on the computed-key path would keep every positive test above green while silently ingesting
// values under keys like `data-testid` that are not user copy.
test("ignores computed keys that are not user-facing attribute names", () => {
  const texts = untranslatedLiteralsInSource(
    '<button {...{ ["data-testid"]: "Delete account" }} />',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).not.toContain("Delete account");
});

// Codex 3793501037 on 9dd3bf78: conditional / logical spread compositions such as
// `<button {...(danger ? { "aria-label": "…" } : {})} />` used to return no results because
// the direct-object check saw only the ConditionalExpression. Recurse through `?:`, `&&`,
// `||`, `??` to reach every inline ObjectLiteralExpression that could reach the spread at
// runtime.
test.each([
  {
    label: "conditional whenTrue branch",
    src: '<button {...(danger ? { "aria-label": "Delete account" } : {})} />',
  },
  {
    label: "conditional whenFalse branch",
    src: '<button {...(danger ? {} : { "aria-label": "Delete account" })} />',
  },
  {
    label: "logical && short-circuit",
    src: '<button {...(active && { "aria-label": "Delete account" })} />',
  },
  {
    label: "nullish ?? fallback",
    src: '<button {...(props ?? { "aria-label": "Delete account" })} />',
  },
])("traverses conditional/logical spread compositions ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("Delete account");
});

// Codex 3793642840 on cea4bfde: nested spread inside a spread object — `<button {...{ ...{
// "aria-label": "Delete account" }} } />`. The outer object was collected, but the
// SpreadAssignment used to be skipped, so accessible copy in the inner object never reached
// the ledger. Recurse through SpreadAssignment using the same object-literal collector.
test("recurses into nested spread assignments inside a spread object", () => {
  const texts = untranslatedLiteralsInSource(
    '<button {...{ ...{ "aria-label": "Delete account" } }} />',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Delete account");
});

// Codex 3793642864 on cea4bfde: `<p>{await Promise.resolve("Delete account")}</p>` — an async
// component with an awaited literal-producing expression. AwaitExpression is value-preserving
// (the resolved value renders), so recurse into `.expression` via the transparent-wrapper set.
test("recurses through await expressions", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>{await Promise.resolve("Delete account")}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Delete account");
});

// Codex 3793642869 on cea4bfde: every nested function-like scope terminates the return walk.
// The earlier list only covered plain function forms, so a callback with an object method or
// class method leaked ITS return as rendered copy.
test.each([
  {
    label: "object method",
    src: '<p>{items.map(() => { const helper = { label() { return "Internal diagnostic"; } }; return null; })}</p>',
  },
  {
    label: "getter",
    src: '<p>{items.map(() => { const helper = { get label() { return "Internal getter"; } }; return null; })}</p>',
  },
  {
    label: "class method",
    src: '<p>{items.map(() => { class H { label() { return "Internal method"; } }; return null; })}</p>',
  },
])("does not surface returns from nested $label scopes inside a callback", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).not.toContain("Internal diagnostic");
  expect(texts).not.toContain("Internal getter");
  expect(texts).not.toContain("Internal method");
});

// KEIKO-0299 (review-follow-up on b5cb3f6c, codex 3793101250): `{items.map(() => "Delete
// account")}` — the ArrowFunction body IS user-visible copy that gets rendered per item, but
// the previous CallExpression recursion stopped at the function argument and never inspected
// its body. Handle expression-bodied AND block-bodied arrows/functions, and stop at nested
// function scopes so their returns don't leak into the outer copy set. All three cases share
// one parameterised case (SonarCloud S5976).
test.each([
  {
    label: "expression-bodied arrow",
    src: '<p>{items.map(() => "Delete account")}</p>',
    include: ["Delete account"],
    exclude: [],
  },
  {
    label: "block-bodied arrow with ReturnStatement",
    src: '<p>{items.map(() => { return "Return delete"; })}</p>',
    include: ["Return delete"],
    exclude: [],
  },
  {
    label: "nested function scope's returns are not leaked",
    src: '<p>{items.map(() => { const inner = () => "Inner return"; return "Outer return"; })}</p>',
    include: ["Outer return"],
    exclude: ["Inner return"],
  },
])("collects rendered copy from callback bodies ($label)", ({ src, include, exclude }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  for (const text of include) expect(texts).toContain(text);
  for (const text of exclude) expect(texts).not.toContain(text);
});

// KEIKO-0299 (review-follow-up on 889eff53, codex 3793145626): `{["Delete account",
// "Cancel"]}` — React renders each element as user copy but ArrayLiteralExpression was
// invisible to the recursion. Now traverses each element.
test("collects literals from array elements rendered as JSX children", () => {
  const src = '<p>{["Delete account", "Cancel operation"]}</p>';
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx")
    .findings.map((f) => f.text)
    .sort();
  expect(texts).toContain("Delete account");
  expect(texts).toContain("Cancel operation");
});

// KEIKO-0299 (review-follow-up on 889eff53, codex 3793145631): template spans must be joined
// WITHOUT an inserted separator. `` `memoria.settings.mode.${x}Error` `` used to become
// `"memoria.settings.mode. Error"` (injected space made isTranslatableCopy see it as prose);
// now it becomes `"memoria.settings.mode.Error"` — a dotted machine token, correctly rejected.
test("does not flag dotted-key templates with interpolated tail", () => {
  const src = "<p>{t(`memoria.settings.mode.${errorKind}Error`)}</p>";
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).not.toContain("memoria.settings.mode. Error");
  expect(texts).not.toContain("memoria.settings.mode.Error");
});

test("still flags real prose across template spans", () => {
  const src = "<p>{`Hello ${user} World`}</p>";
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("Hello World");
});

// Parameterised JSX-child recall table (SonarCloud S5976). Every row asserts one JSX shape
// surfaces a specific rendered phrase — adding a sixth row is one line, not one new test. Each
// row cites the review that motivated its recall path.
//   - codex 3793198455 (d753717d): `String.raw\`…\`` tagged-template recurses into `.template`.
//   - codex 3793229700 (d753717d): CallExpression receiver traversal picks up array literals on
//     the LHS of `.map` / `["map"]` — element-access receiver form covered too.
//   - codex 3793229704 (d753717d): JsxText fragments split by inline formatting elements
//     (`<code>`, `<em>`, `<strong>`, …) aggregate into one phrase.
test.each([
  {
    label: "tagged template",
    src: "<p>{String.raw`Delete account`}</p>",
    expected: "Delete account",
  },
  {
    label: "call receiver via property access",
    src: '<p>{["Delete account"].map((l) => <span>{l}</span>)}</p>',
    expected: "Delete account",
  },
  {
    label: "call receiver via element access",
    src: '<p>{["Save changes"]["map"]((l) => <span>{l}</span>)}</p>',
    expected: "Save changes",
  },
  {
    label: "phrase split across one inline formatting element",
    src: "<p>open <code>settings</code></p>",
    expected: "open settings",
  },
  {
    label: "phrase split across multiple inline formatting elements",
    src: "<p>this <em>is</em> <strong>a</strong> <code>phrase</code></p>",
    expected: "this is a phrase",
  },
])("surfaces $expected from the JSX shape ($label)", ({ src, expected }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain(expected);
});

// Kept separate because it uses a `.some(…includes…)` assertion instead of `toContain` — the
// tagged template with an interpolation returns spans that include but do not exactly equal
// the expected substring.
test("collects tagged-template spans with an interpolation", () => {
  const texts = untranslatedLiteralsInSource(
    "<p>{String.raw`Welcome back, ${user}!`}</p>",
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts.some((t) => t.includes("Welcome back,"))).toBe(true);
});

// Codex 3793469157 on 15310097: appending a non-translatable tail ("now") to an ALREADY
// translatable phrase ("Save your changes") extends the phrase the reader sees. The earlier
// anti-double-count check ("skip aggregate if any part is translatable") silently suppressed
// the widened aggregate, so `<p>Save your changes <code>now</code></p>` shipped without
// entering "Save your changes now" into the ledger — new untranslated copy bypassed the gate.
// Now: DEDUPE against IDENTICAL parts (aggregate == some part is pure duplication), but ALWAYS
// emit when the aggregate text differs from every part.
test("emits both the translatable individual and the widened aggregate", () => {
  const findings = untranslatedLiteralsInSource(
    "<p>Save your changes <code>now</code></p>",
    "packages/x/y.tsx",
  ).findings;
  const savePhraseTexts = findings.map((f) => f.text);
  expect(savePhraseTexts).toContain("Save your changes");
  expect(savePhraseTexts).toContain("Save your changes now");
});

// Coderabbit 3793329579 on 53d22f73: `<p><span>open <code>settings</code></span></p>` — the
// visitor runs the aggregator at BOTH `<p>` and `<span>`, and the inner `<span>` (an inline
// formatting element) flattens the same "open settings" parts as its parent. Without the outer-
// only guard, both containers would emit — the aggregate lands in the ledger twice from
// otherwise-identical source. Emit only from the outermost eligible container.
test("does not double-emit when an inline formatting element wraps the phrase inside a container", () => {
  const findings = untranslatedLiteralsInSource(
    "<p><span>open <code>settings</code></span></p>",
    "packages/x/y.tsx",
  ).findings;
  const matches = findings.filter((f) => f.text === "open settings");
  expect(matches).toHaveLength(1);
});

// Parameterised JSX-text ↔ literal-expression adjacency table (SonarCloud S5976).
//   - codex 3793642835 (cea4bfde): NO trailing whitespace before `{"mode"}` — join must NOT
//     insert a space (`memoria.settings.mode`, not `memoria.settings. mode`). Neither variant
//     is prose-classifiable, so both must be absent from the ledger.
//   - `open ` HAS a trailing space in source — the join keeps it as `open settings`
//     (previously-verified case, re-pinned after the raw-adjacency refactor).
test.each([
  {
    label: "no trailing whitespace before literal expression",
    src: '<code>memoria.settings.{"mode"}</code>',
    include: [],
    exclude: ["memoria.settings. mode", "memoria.settings.mode"],
  },
  {
    label: "trailing whitespace before literal expression",
    src: '<p>open {"settings"}</p>',
    include: ["open settings"],
    exclude: [],
  },
])("JSX-text/literal adjacency ($label)", ({ src, include, exclude }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  for (const t of include) expect(texts).toContain(t);
  for (const t of exclude) expect(texts).not.toContain(t);
});

// Codex 3793744727 on ab2c8bcd: `<p>open {"settings" as const}</p>` — the JsxExpression wraps
// a StringLiteral in a transparent AsExpression. Without unwrapping, the aggregator's direct-
// node check treats the expression as a segment boundary and each JsxText fragment (`open`,
// then nothing more in this segment) is rejected as a machine token. Unwrap transparent
// wrappers before deciding the expression participates in the phrase.
test.each([
  {
    label: "as const wrapper around literal",
    src: '<p>open {"settings" as const}</p>',
  },
  {
    label: "satisfies wrapper around literal",
    src: '<p>open {"settings" satisfies string}</p>',
  },
  {
    label: "non-null assertion around literal",
    src: '<p>open {("settings" as string | undefined)!}</p>',
  },
  {
    label: "parenthesised literal",
    src: '<p>open {("settings")}</p>',
  },
])(
  "unwraps transparent wrappers around a literal JSX expression in aggregation ($label)",
  ({ src }) => {
    const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
    expect(texts).toContain("open settings");
  },
);

// Codex 3793772901 on 79b516b2: `<p>open {cond ? "settings" : "account"}</p>` renders as
// EITHER "open settings" OR "open account". The aggregator forks the active segment on a
// literal-branch conditional, so BOTH aggregates enter the ledger. Partial-literal shapes
// (`cond ? "x" : maybeVar`) fall through to segment-break because one branch is dynamic and
// fabricating a phrase across it would be wrong.
test("emits an aggregate for each branch of a literal-branch conditional", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>open {cond ? "settings" : "account"}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("open settings");
  expect(texts).toContain("open account");
});

test("partial-literal conditional does not fabricate an aggregate", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>open {cond ? "settings" : maybeVar}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).not.toContain("open settings");
});

test("literal-branch conditional at the end of a phrase forks both aggregates", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>Save {cond ? "changes" : "draft"}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Save changes");
  expect(texts).toContain("Save draft");
});

// Codex 3793944197 on 680205f9: nested conditional with all-literal leaves —
// `<p>open {cond ? (nested ? "settings" : "account") : "profile"}</p>` renders one of three
// possible phrases. Recurse through nested ConditionalExpression + transparent wrappers so
// every statically-known leaf contributes.
test("emits aggregates for every leaf of a nested literal-only conditional", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>open {cond ? (nested ? "settings" : "account") : "profile"}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("open settings");
  expect(texts).toContain("open account");
  expect(texts).toContain("open profile");
});

test("nested conditional with a dynamic leaf falls through (no fabricated phrase)", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>open {cond ? (nested ? "settings" : maybe) : "profile"}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).not.toContain("open settings");
  expect(texts).not.toContain("open profile");
});

// Codex 3793982007 on 626a3de1: React drops `null` / `undefined` / `false` / `true` — they
// render NOTHING. `<p>open {cond ? "settings" : null}</p>` renders EITHER "open settings"
// OR "open ". Treat these as an empty-string alternative so the aggregate still emits.
test.each([
  { label: "null branch", src: '<p>open {cond ? "settings" : null}</p>' },
  { label: "undefined branch", src: '<p>open {cond ? "settings" : undefined}</p>' },
  { label: "false branch", src: '<p>open {cond ? "settings" : false}</p>' },
  { label: "reversed literal / null", src: '<p>open {cond ? null : "settings"}</p>' },
])(
  "aggregates literal branch when the other branch is a React non-rendering literal ($label)",
  ({ src }) => {
    const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
    expect(texts).toContain("open settings");
  },
);

// Codex 3793795574 on 6d137202: `aria-valuetext` is the human-readable text assistive tech
// announces for `<progress>`, `<meter>`, and range widgets whose numeric value doesn't map
// cleanly to speech. Both kebab-case (intrinsic elements) and camelCase (custom components)
// spellings enter the ledger.
test.each([
  {
    label: "aria-valuetext on intrinsic element",
    src: '<progress aria-valuetext="Half complete" />',
  },
  {
    label: "ariaValueText on custom component",
    src: '<KeikoProgress ariaValueText="Half complete" />',
  },
])("scans `aria-valuetext` accessible copy ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("Half complete");
});

// Codex 3793874125 on 4a2e8002: `aria-roledescription` is the author-supplied role text
// assistive tech announces in place of the intrinsic role (`<section aria-roledescription=
// "Slide deck">` → "Slide deck" instead of "region"). Same policy as `aria-label`. Both
// kebab-case and camelCase spellings enter the ledger.
test.each([
  {
    label: "aria-roledescription on intrinsic element",
    src: '<section aria-roledescription="Slide deck" />',
  },
  {
    label: "ariaRoleDescription on custom component",
    src: '<KeikoSlide ariaRoleDescription="Slide deck" />',
  },
])("scans `aria-roledescription` accessible copy ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("Slide deck");
});

// Codex 3793905521 on 6aa0eb82: `<div children="Delete account" />` — `children` as a JSX
// prop renders the literal as ordinary child text. Same policy as `label`; enter the ledger.
test("scans literal `children` prop copy on intrinsic and custom elements", () => {
  for (const src of [
    '<div children="Delete account" />',
    '<KeikoDialog children="Delete account" />',
  ]) {
    const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
    expect(texts).toContain("Delete account");
  }
});

// Codex 3793944206 on 680205f9: `React.createElement("button", null, "Delete account")` — the
// non-JSX form. The third and later arguments are CHILDREN and render as ordinary text.
// Recognise both `createElement(...)` (unqualified) and `React.createElement(...)`.
test.each([
  {
    label: "unqualified createElement",
    src: 'const el = createElement("button", null, "Delete account");',
  },
  {
    label: "React.createElement",
    src: 'const el = React.createElement("button", null, "Delete account");',
  },
])("scans createElement child argument copy ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("Delete account");
});

test("scans multiple createElement child arguments", () => {
  // Coderabbit 3794185711 on #3202: assert BOTH child arguments so the loop bound stays
  // pinned. If `reactCreateElementChildResults` stopped after the first child the earlier
  // form (`expect(texts).toContain("Save changes")` only) would stay green while missing
  // the second child. The scanner trims and collapses whitespace, so ` immediately now`
  // records as `immediately now`.
  const texts = untranslatedLiteralsInSource(
    'const el = createElement("p", null, "Save changes", " immediately now");',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Save changes");
  expect(texts).toContain("immediately now");
});

// Codex 3793905529 on 6aa0eb82: bilingual UI copy like `Übernehmen` and `Löschen` — the old
// `[A-Z][a-z]` sentence-start requirement rejected both (uppercase `Ü` isn't ASCII;
// `Löschen`'s second letter `ö` isn't ASCII). The Unicode `\p{Lu}\p{Ll}` pattern now
// accepts them, letting hardcoded German copy enter the ledger.
test.each([
  {
    label: "Übernehmen (Unicode uppercase start)",
    src: '<p>{"Übernehmen"}</p>',
    expected: "Übernehmen",
  },
  {
    label: "Löschen (Unicode lowercase second char)",
    src: '<p>{"Löschen"}</p>',
    expected: "Löschen",
  },
  { label: "Ändern (Unicode uppercase A-umlaut)", src: '<p>{"Ändern"}</p>', expected: "Ändern" },
])("classifies non-ASCII single-word copy ($label)", ({ src, expected }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain(expected);
});

// Codex 3793795566 on 6d137202: `<p>{["open ", "settings"]}</p>` renders "open settings" but
// per-element emission alone drops both fragments as machine tokens. When EVERY element is a
// string literal, ALSO emit the concatenated form as one aggregate. Dynamic elements disable
// the aggregate (per-element emission still runs so existing recall stays intact).
test("aggregates all-literal array element renders into one phrase", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>{["open ", "settings"]}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("open settings");
});

test("array-literal aggregation preserves per-element findings for translatable elements", () => {
  // Both "Delete account" and "Cancel operation" pass the classifier individually. The
  // aggregate "Delete accountCancel operation" is not translatable prose. Per-element
  // findings must still land.
  const texts = untranslatedLiteralsInSource(
    '<p>{["Delete account", "Cancel operation"]}</p>',
    "packages/x/y.tsx",
  )
    .findings.map((f) => f.text)
    .sort();
  expect(texts).toContain("Delete account");
  expect(texts).toContain("Cancel operation");
});

test("array with a dynamic element does not fabricate an aggregate", () => {
  // `["open ", maybeVar]` — one element is dynamic; the aggregator can't know its rendered
  // value, so fabricating "open " alone as a phrase would be wrong. Fall through to per-
  // element emission (which drops the lowercase "open" token).
  const texts = untranslatedLiteralsInSource(
    '<p>{["open ", maybeVar]}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).not.toContain("open");
  expect(texts).not.toContain("open settings");
});

// Codex 3793830382 on ebd2fabc: `<p>open {cond && "settings"}</p>` renders EITHER "open
// settings" OR "open" (React drops falsy `cond &&`). Same for `??` and `||` when the LEFT
// operand is unknown and the RIGHT is a literal. Fork with `[literalText, ""]` so the
// literal-present aggregate lands in the ledger; the empty alternative degrades to a
// single-content-part segment the ≥2 gate skips.
test.each([
  {
    label: "&& short-circuit",
    src: '<p>open {cond && "settings"}</p>',
  },
  {
    label: "?? nullish fallback",
    src: '<p>open {cond ?? "settings"}</p>',
  },
  {
    label: "|| fallback",
    src: '<p>open {cond || "settings"}</p>',
  },
])("forks a segment for a literal-right-operand JSX logical expression ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("open settings");
});

// Codex 3793830385 on ebd2fabc: `<p>open <>settings</></p>` — a JsxFragment is purely
// syntactic grouping. Flatten it like an inline formatting element so surrounding JsxText
// still aggregates into one phrase.
//
// Coderabbit 3793899412 on 680205f9: `toContain` would silently accept duplicate emission
// (both the parent and the fragment). Pin exactly one — the outer-only guard in
// `jsxAggregatedTextResults` treats the fragment as an inline formatting child of its
// container and skips its own aggregate.
test("flattens JSX fragments the same way as inline formatting elements (single emission)", () => {
  const texts = untranslatedLiteralsInSource(
    "<p>open <>settings</></p>",
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts.filter((t) => t === "open settings")).toHaveLength(1);
});

// Codex 3793356672 on af9f5ede: line-break phrasing elements (`<br/>`, `<wbr/>`) split copy at
// whitespace boundaries. `<p>open<br/>settings</p>` renders "open settings" but the aggregator
// used to break the segment at `<br/>` (a non-inline non-formatting element), so each half was
// rejected as a machine-token. Treat `<br/>` and `<wbr/>` as pure whitespace: don't break, don't
// contribute a part — the joiner supplies the space.
test.each([
  { label: "self-closing br", src: "<p>open<br/>settings</p>" },
  { label: "explicit br element", src: "<p>open<br></br>settings</p>" },
  { label: "self-closing wbr", src: "<p>open<wbr/>settings</p>" },
])("treats line-break phrasing elements as whitespace separators ($label)", ({ src }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  expect(texts).toContain("open settings");
});

// Codex 3793356675 on af9f5ede: `{({ idle: "Open settings", done: "Close settings" })[state]}`
// — the values of an inline object map reached via element-access render as user copy but the
// expression collector had no ObjectLiteralExpression case. Recurse through property values
// (keys are code, analogous to element-access argument policy).
test("collects literals from inline object-literal values via element-access lookup", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>{({ idle: "Open settings", done: "Close settings" })[state]}</p>',
    "packages/x/y.tsx",
  )
    .findings.map((f) => f.text)
    .sort();
  expect(texts).toContain("Open settings");
  expect(texts).toContain("Close settings");
});

// Parameterised binary-operator recall table (SonarCloud S5976). Every row asserts one JSX
// expression shape surfaces (or hides) specific rendered phrases — one row per recall path so
// adding a sixth is one row, not one new test.
//   - codex 3793356682 (af9f5ede): pure-literal `+` chains fold to one phrase before
//     classification.
//   - codex 3793578608 (5436cf04): comma operator returns its RIGHT operand's value; the
//     left is a side-effect sequence and must NOT enter the ledger.
//   - existing behaviour: literal-plus-variable-plus-literal `+` chains keep per-operand
//     emission so both surviving literals are pinned.
test.each([
  {
    label: "literal `+` two-operand fold",
    src: '<p>{"open " + "settings"}</p>',
    include: ["open settings"],
    exclude: [],
  },
  {
    label: "literal `+` chained fold",
    src: '<p>{"press " + "Ctrl " + "K" + " now"}</p>',
    include: ["press Ctrl K now"],
    exclude: [],
  },
  {
    label: "comma expression right operand",
    src: '<p>{(track(), "Delete account")}</p>',
    include: ["Delete account"],
    exclude: [],
  },
  {
    label: "comma expression left operand is a side-effect sequence",
    src: '<p>{("internal debug", "Rendered copy here")}</p>',
    include: ["Rendered copy here"],
    exclude: ["internal debug"],
  },
  {
    label: "literal-plus-variable-plus-literal per-operand",
    src: '<p>{"Welcome back, " + user + " to Keiko"}</p>',
    include: ["Welcome back,", "to Keiko"],
    exclude: [],
  },
])("binary-operator recall ($label)", ({ src, include, exclude }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  for (const t of include) expect(texts).toContain(t);
  for (const t of exclude) expect(texts).not.toContain(t);
});

// Codex 3793398793 on 8ce536db: `{"open " + section + " settings"}` — the fold above returns
// null because one operand is dynamic, and per-operand emission leaves "open" and "settings"
// as machine tokens the classifier rejects. Aggregate the literal fragments alone (skipping
// the dynamic operand) and emit as a phrase when translatable and no individual operand
// already tripped.
test("aggregates literal fragments around a dynamic `+` operand", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>{"open " + section + " settings"}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("open settings");
});

test("literal-fragment aggregation does not double-count when an operand already trips the classifier", () => {
  // "Welcome back," is translatable on its own; the aggregate "Welcome back, to Keiko" would
  // OVERLAP with it and add noise without new signal. Bail out of the aggregate for this case
  // so the baseline stays stable — same anti-double-count policy as the JsxText aggregator.
  const findings = untranslatedLiteralsInSource(
    '<p>{"Welcome back, " + user + " to Keiko"}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(findings).not.toContain("Welcome back, to Keiko");
});

// Codex 3793398796 on 8ce536db: the aggregated phrase used to be attributed to the container's
// opening tag; `reportOnLine` only checks that line and the previous one, so an
// `// i18n-exempt` marker adjacent to the phrase's own text could not exempt the aggregate.
// Attribute to the FIRST text fragment's line so documented markers apply.
test("aggregated phrase is reported on the first text fragment's line, not the container line", () => {
  // The `<p>` opens on line 1; the phrase parts start on line 3. The aggregate must land on
  // line 3 so a marker on line 2 or 3 can exempt it.
  const src = "<p>\n  {}\n  open <code>settings</code>\n</p>";
  const finding = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.find(
    (f) => f.text === "open settings",
  );
  expect(finding).toBeDefined();
  expect(finding.line).toBe(3);
});

test("aggregation does not cross block-level element boundaries", () => {
  // `<div>` is a block container, not text-level inline formatting; the two `<p>` phrases render
  // as separate paragraphs and each is its own aggregate context. `open` and `settings` remain
  // per-fragment tokens (rejected as machine tokens), so no aggregate is emitted.
  const texts = untranslatedLiteralsInSource(
    "<div><p>open</p><p>settings</p></div>",
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).not.toContain("open settings");
});

// Codex 3793282537 on 86ecd7a3: `<p>open {"settings"}</p>` renders "open settings" — the
// string literal INSIDE the expression brace belongs to the containing phrase. The earlier
// aggregation stopped at any expression brace, so this bypass reappeared even after the
// inline-formatting-element fix. Aggregate direct string literals inside JsxExpressions too.
// Parameterised aggregation-across-expression table (SonarCloud S5976). Every row asserts
// whether a specific `{…}` shape inside a phrase does or does not weld the surrounding
// JsxText into an aggregate. Direct string / template literals contribute their text; a
// non-literal expression (`{maybe}`) breaks the segment so no fictional phrase is fabricated.
test.each([
  {
    label: "string-literal expression joins the phrase",
    src: '<p>open {"settings"}</p>',
    include: ["open settings"],
    exclude: [],
  },
  {
    label: "template-literal expression joins the phrase",
    src: "<p>open {`settings`}</p>",
    include: ["open settings"],
    exclude: [],
  },
  {
    label: "non-literal expression breaks the segment (no fabrication)",
    src: "<p>open {maybe} settings</p>",
    include: [],
    exclude: ["open settings"],
  },
])("aggregation-across-expression recall ($label)", ({ src, include, exclude }) => {
  const texts = untranslatedLiteralsInSource(src, "packages/x/y.tsx").findings.map((f) => f.text);
  for (const t of include) expect(texts).toContain(t);
  for (const t of exclude) expect(texts).not.toContain(t);
});

// KEIKO-0299 (review-follow-up on af74e79b): a JSX child like `{"Welcome back, " + name}`
// renders the concatenation as user copy — the literal on either operand IS user-visible and
// must enter the ledger. Codex 3792890969.
test("collects literals from `+` string concatenation in JSX children", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>{"Welcome back, " + name}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Welcome back,");
});

test("collects literals on both sides of a JSX child `+`", () => {
  const texts = untranslatedLiteralsInSource(
    '<p>{"Hello, " + name + " your account"}</p>',
    "packages/x/y.tsx",
  ).findings.map((f) => f.text);
  expect(texts).toContain("Hello,");
  expect(texts).toContain("your account");
});

// KEIKO-0299 (review-follow-up): multi-line JSX text now collapses intra-node whitespace so a
// reformat or indentation change does not churn the ratcheted ledger. Same rendered copy, same
// ledger entry, either shape.
test("normalizes intra-node whitespace in multi-line JSX text", () => {
  const compact = untranslatedLiteralsInSource(
    `<p>Hello there friend</p>`,
    "packages/x/y.tsx",
  ).findings;
  const wrapped = untranslatedLiteralsInSource(
    `<p>\n  Hello\n  there\n  friend\n</p>`,
    "packages/x/y.tsx",
  ).findings;
  expect(compact.length).toBeGreaterThan(0);
  expect(wrapped.length).toBeGreaterThan(0);
  expect(wrapped[0].text).toBe(compact[0].text);
});

test("separates human copy from the machine tokens that share those positions", () => {
  for (const copy of ["Close", "New window", "Toggle light / dark theme", "Source file"]) {
    expect(isTranslatableCopy(copy)).toBe(true);
  }
  for (const token of [
    "governed-assist",
    "open-directory",
    "chat",
    "editor.command.runLint",
    "https://intranet/handbook",
    "/absolute/folder/path",
    "src/file.ts",
    "OK",
    "0 B",
    "100%",
    "${title} — ${subtitle}",
    '${f.prefix ?? ""}${option}',
  ]) {
    expect(isTranslatableCopy(token)).toBe(false);
  }
});

test("fails a changed .ts registry that carries an English label literal", async () => {
  await withFixture({ ...matchingCatalogs, [REGISTRY_FILE]: REGISTRY_SOURCE }, (repoRoot) => {
    const result = checkUiI18nGuard({ repoRoot, changedFiles: [REGISTRY_FILE] });

    expect(result.ok).toBe(false);
    const joined = result.problems.join("\n");
    expect(joined).toContain("untranslated user-facing literal");
    expect(joined).toContain('"Files"');
    expect(joined).toContain('"Browse a folder"');
  });
});

test("tolerates a literal already recorded in the ratcheted ledger", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      ...baselineFixture({ [REGISTRY_FILE]: ["Browse a folder", "Files"] }),
      [REGISTRY_FILE]: REGISTRY_SOURCE,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({ repoRoot, changedFiles: [REGISTRY_FILE] });

      expect(result.problems.join("\n")).toBe("");
      expect(result.ok).toBe(true);
    },
  );
});

test("still fails when a NEW literal joins a file that already carries known debt", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      ...baselineFixture({ [REGISTRY_FILE]: ["Files"] }),
      [REGISTRY_FILE]: REGISTRY_SOURCE,
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({ repoRoot, changedFiles: [REGISTRY_FILE] });

      expect(result.ok).toBe(false);
      const joined = result.problems.join("\n");
      expect(joined).toContain('"Browse a folder"');
      expect(joined).not.toContain('2: "Files"');
    },
  );
});

test("requires the ledger to shrink when a literal is translated away", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      ...baselineFixture({ [REGISTRY_FILE]: ["Files"] }),
      [REGISTRY_FILE]: 'export const WINDOWS = [{ id: "files", labelKey: "window.files" }];\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({ repoRoot, changedFiles: [REGISTRY_FILE] });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toContain("The ledger only shrinks");
    },
  );
});

test("honours a documented opt-out and rejects a wordless one", () => {
  const documented = untranslatedLiteralsInSource(
    '  const glyph = { label: "Item separator glyph" }; // i18n-exempt: internal join token, never rendered\n',
  );
  expect(documented.findings).toEqual([]);
  expect(documented.weakExemptions).toEqual([]);

  const wordless = untranslatedLiteralsInSource(
    "  <span>Raw copy</span> {/* i18n-exempt: n/a */}\n",
  );
  expect(wordless.findings).toEqual([]);
  expect(wordless.weakExemptions).toEqual([{ line: 1, reason: "n/a" }]);
  expect("n/a".length).toBeLessThan(I18N_EXEMPT_MIN_REASON);
});

test("reports a wordless opt-out as a gate failure with the offending line", async () => {
  await withFixture(
    {
      ...matchingCatalogs,
      [REGISTRY_FILE]: 'export const T = { title: "Open windows" }; // i18n-exempt: no\n',
    },
    (repoRoot) => {
      const result = checkUiI18nGuard({ repoRoot, changedFiles: [REGISTRY_FILE] });

      expect(result.ok).toBe(false);
      expect(result.problems.join("\n")).toContain('claims `// i18n-exempt:` with reason "no"');
    },
  );
});

test("treats a registry label literal as an i18n-relevant added line", () => {
  expect(hasI18nRelevantAddedLine('  { id: "files", label: "Files" },')).toBe(true);
  expect(hasI18nRelevantAddedLine('  label: t("window.field.folder"),')).toBe(true);
  expect(hasI18nRelevantAddedLine("  const total = left + right;")).toBe(false);
});

// A translated value moving between files is not new text (#3376): a `t("key")` whose key both shared
// catalogs already hold, and the i18n API adopted alongside only such keys, must not force a catalog
// touch — while an unknown key, or the API adopted with no literal key at all, stays relevant.
test("hasNewI18nSignature: a known key moving into a file is not a new signature", () => {
  const known = new Set(["common.loading"]);
  expect(hasNewI18nSignature(['      {t("common.loading")}'], [], known)).toBe(false);
  expect(
    hasNewI18nSignature(["  const t = useTranslate();", '  {t("common.loading")}'], [], known),
  ).toBe(false);
});

test("hasNewI18nSignature: an unknown key, or the API with no literal key, is new", () => {
  const known = new Set(["common.loading"]);
  expect(hasNewI18nSignature(['      {t("brand.new")}'], [], known)).toBe(true);
  expect(hasNewI18nSignature(["  const t = useTranslate();"], [], known)).toBe(true);
  // The same patch removing the signature from this file keeps the old rule.
  expect(hasNewI18nSignature(['{t("brand.new")}'], ['{t("brand.new")}'], known)).toBe(false);
});

// One usage line per i18n API the guard recognises. Relevance and the change signature must agree
// for EVERY one of them: a usage that is relevant but yields no signature is a new i18n adoption the
// guard would accept without catalog evidence — which is exactly what happened for the feature-scoped
// hooks before the two lists became one table (#3376 review).
const I18N_API_USAGE_LINES = [
  "  const t = useTranslate();",
  "  const t = useOptionalWidgetTranslate();",
  "  const t = useCodingWorkbenchTranslate();",
  "  const { locale } = useI18n();",
  '  return <I18nTranslate id="x" />;',
  "  return <OptionalWidgetTranslate id={id} />;",
  "export function labelFor(t: I18nTranslate): string {",
  "export function labelFor(t: CodingWorkbenchTranslate): string {",
  '  return translateOptionalWidget(locale, "x");',
  '  return localizedWindowTitle(t, "files");',
  "  const t = useProblemsTranslate();",
  "  const t = useFilesWidgetTranslate();",
  "  const t = useFileText();",
  "export function labelFor(t: FilesWidgetTranslate): string {",
  '  return translateFilesWidget(locale, "x");',
];

test("every recognised i18n API usage is both relevant and a new signature when adopted alone", () => {
  const known = new Set(["common.loading"]);
  for (const line of I18N_API_USAGE_LINES) {
    expect(hasI18nRelevantAddedLine(line), line).toBe(true);
    // Adopted with no key at all: new, so a catalog touch is demanded.
    expect(hasNewI18nSignature([line], [], known), line).toBe(true);
    // The same patch removing the identical usage from this file: a move, not an adoption.
    expect(hasNewI18nSignature([line], [line], known), line).toBe(false);
    // Adopted alongside only a key both catalogs already hold: the translated value moved.
    expect(hasNewI18nSignature([line, '  {t("common.loading")}'], [], known), line).toBe(false);
  }
});

test("hasNewI18nSignature: empty, whitespace and non-i18n input introduces nothing", () => {
  expect(hasNewI18nSignature([], [], new Set())).toBe(false);
  expect(hasNewI18nSignature(["", "   ", "\t"], [], new Set())).toBe(false);
  expect(hasNewI18nSignature(["  const total = left + right;"], [], new Set())).toBe(false);
  // A look-alike identifier is not the API: no word boundary, no call.
  expect(hasNewI18nSignature(["  const t = myuseTranslate();"], [], new Set())).toBe(false);
  expect(hasNewI18nSignature(["  const useTranslateCount = 1;"], [], new Set())).toBe(false);
});

test("hasNewI18nSignature: a key missing from the EN/DE intersection stays new even next to the API", () => {
  // The caller passes the intersection of both catalogs; a key present in only one of them is not in
  // it, so it must demand a catalog touch — hostile input included.
  const known = new Set(["common.loading"]);
  expect(
    hasNewI18nSignature(
      ["  const t = useProblemsTranslate();", '  {t("problems.only-en")}'],
      [],
      known,
    ),
  ).toBe(true);
  expect(hasNewI18nSignature(['  {t("../../etc/passwd")}'], [], known)).toBe(true);
  expect(hasNewI18nSignature(['  {t("<script>alert(1)</script>")}'], [], known)).toBe(true);
});

test("pruning the literal ledger only drops literals and files that are gone, never adds one", () => {
  const recorded = {
    "a.tsx": ["Gone", "Kept"],
    "b.tsx": ["Only gone"],
    "c.tsx": ["Still here"],
  };
  const current = {
    "a.tsx": ["Kept", "New in a"],
    "c.tsx": ["Still here"],
    "d.tsx": ["New file literal"],
  };
  expect(pruneLiteralBaseline(recorded, current)).toEqual({
    "a.tsx": ["Kept"],
    "c.tsx": ["Still here"],
  });
  expect(pruneLiteralBaseline(recorded, recorded)).toEqual(recorded);
  expect(pruneLiteralBaseline({}, current)).toEqual({});
});

test("preserves direct returns after a regexp and scopes conditional phrases to value branches", () => {
  expect(hasUserFacingTextLine(`if (/'/.test(name)) return "please retry";`)).toBe(true);
  expect(hasUserFacingTextLine('return ok ? ok : { key: "left right" };')).toBe(false);
  expect(hasUserFacingTextLine('    ? "already saved"')).toBe(true);
  expect(hasUserFacingTextLine('    : "try later";')).toBe(true);
});

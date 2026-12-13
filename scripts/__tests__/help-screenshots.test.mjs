import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { HELP_FIGURES } from "../../packages/keiko-ui/src/app/components/desktop/help/helpFigures.ts";
import { runCheck } from "../check-help-screenshots.mjs";
import { checkoutFiles, generateHelpScreenshots } from "../generate-help-screenshots.mjs";
import {
  buildHelpManifest,
  checkHelpScreenshots,
  declaredHelpImages,
  HELP_MANIFEST_PATH,
  HELP_PUBLIC_ROOT,
  helpPayloadBudget,
} from "../lib/help-screenshot-manifest.mjs";
import {
  HELP_GUIDE_SOURCES,
  HELP_WINDOW_ENTRIES,
  measureHelpScreenshotSources,
  memoizeByContent,
} from "../lib/help-screenshot-sources.mjs";

const repoRoot = process.cwd();
const DESKTOP = "packages/keiko-ui/src/app/components/desktop";
const GIT_CHILD = `${DESKTOP}/widgets/cards/git-client/ChangesPane.tsx`;
const CATALOGS = ["en", "de", "optional.en", "optional.de"].map(
  (name) => `packages/keiko-ui/src/lib/i18n-messages.${name}.ts`,
);
const measured = measureHelpScreenshotSources(repoRoot);

let root;

function put(path, content) {
  const target = join(root, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, content);
}

// The smallest file the manifest accepts: a PNG signature and an IHDR chunk with the size.
function png(width, height) {
  const bytes = Buffer.alloc(33);
  Buffer.from("89504e470d0a1a0a0000000d49484452", "hex").copy(bytes);
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
}

function writeImages() {
  for (const image of declaredHelpImages()) {
    put(`${HELP_PUBLIC_ROOT}/${image.path}`, png(image.width, image.height));
  }
}

function writeManifest() {
  put(HELP_MANIFEST_PATH, `${JSON.stringify(buildHelpManifest(root), null, 2)}\n`);
}

function replaceIn(path, from, to) {
  const before = readFileSync(join(root, path), "utf8");
  const after = before.replace(from, to);
  expect(after).not.toBe(before);
  writeFileSync(join(root, path), after);
}

// A copy of exactly the real sources the production measurement reads, so a case can change one.
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "keiko-help-screenshots-"));
  const inputs = [
    ...Object.keys(measured.sources),
    ...Object.keys(measured.harness),
    ...CATALOGS,
    ...HELP_GUIDE_SOURCES,
    "docs/release/1209-bundle-evidence.json",
  ];
  for (const path of inputs) cpSync(join(repoRoot, path), join(root, path));
  writeImages();
  writeManifest();
  // Copying every source takes longer than the default hook timeout on a cold Windows disk.
}, 60_000);

// Removing the copied tree needs the same room as copying it when other suites load the disk.
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
}, 60_000);

describe("help screenshot sources", () => {
  it("knows the sources of every window that has a figure", () => {
    expect(Object.keys(HELP_WINDOW_ENTRIES).sort()).toEqual(Object.keys(HELP_FIGURES).sort());
  });

  it("follows imports down to child components, styles and design tokens", () => {
    const git = measured.windowSources.governedGit;
    expect(git).toContain(GIT_CHILD);
    expect(git).toContain("packages/keiko-ui/src/app/globals.css");
    expect(git).toContain("design-system/keiko-tokens.css");
    expect(measured.windowSources.editor).toContain("packages/keiko-editor/src/index.ts");
  });

  it("keeps the shell around the windows and the message catalogs out of the file digests", () => {
    for (const path of [`${DESKTOP}/AppShell.tsx`, ...CATALOGS]) {
      expect(measured.sources).not.toHaveProperty([path]);
    }
  });

  it("counts the help button as part of the frame, but not the guide it opens", () => {
    for (const sources of Object.values(measured.windowSources)) {
      expect(sources).toContain(`${DESKTOP}/help/WindowHelpButton.tsx`);
      for (const guide of HELP_GUIDE_SOURCES) expect(sources).not.toContain(guide);
    }
  });

  it("covers the producer, its fixtures and the figure declaration", () => {
    expect(Object.keys(measured.harness)).toEqual(
      expect.arrayContaining([
        "tests/e2e/help-screenshots/fixtures.ts",
        "tests/e2e/help-screenshots/scenes.ts",
        "tests/e2e/help-screenshots/keiko.help.config.json",
        `${DESKTOP}/help/helpFigures.ts`,
      ]),
    );
  });

  it("measures the same digests on a CRLF checkout", () => {
    const before = measureHelpScreenshotSources(root);
    const source = readFileSync(join(root, GIT_CHILD), "utf8");
    writeFileSync(join(root, GIT_CHILD), source.replaceAll(/\r?\n/gu, "\r\n"));
    expect(measureHelpScreenshotSources(root)).toEqual(before);
  });

  // Parsing dominates a measurement; a suite that parsed every source again for each case took more
  // than its time limit on the coverage runner (#4656).
  it("parses a source again only when its path or its content changed", () => {
    const parse = vi.fn((path, source) => ({ path, source }));
    const read = memoizeByContent(parse);
    const first = read("a.ts", "one");
    expect(read("a.ts", "one")).toBe(first);
    expect(parse).toHaveBeenCalledTimes(1);
    expect(read("a.ts", "two")).toEqual({ path: "a.ts", source: "two" });
    expect(read("b.ts", "one")).toEqual({ path: "b.ts", source: "one" });
    expect(parse).toHaveBeenCalledTimes(3);
  });

  it("fails closed when an import does not resolve", () => {
    appendFileSync(join(root, GIT_CHILD), 'import "./does-not-exist";\n');
    expect(() => measureHelpScreenshotSources(root)).toThrow(/does-not-exist.*does not resolve/u);
  });
});

describe("help screenshot freshness gate", () => {
  it("passes on current screenshots", () => {
    expect(checkHelpScreenshots(root)).toEqual([]);
  });

  it("turns red when a window's component changes and green once it is regenerated", () => {
    appendFileSync(join(root, GIT_CHILD), "// changed\n");
    const problems = checkHelpScreenshots(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^governedGit: a source changed .*ChangesPane\.tsx\.$/u);
    writeManifest();
    expect(checkHelpScreenshots(root)).toEqual([]);
  });

  it("turns every window red when the shared frame changes", () => {
    appendFileSync(join(root, `${DESKTOP}/windows/WindowFrame.tsx`), "// changed\n");
    const windows = checkHelpScreenshots(root).map((problem) => problem.split(":")[0]);
    expect(windows.sort()).toEqual(Object.keys(HELP_FIGURES).sort());
  });

  it("turns red for the language whose message changed, and only for it", () => {
    const literal = /("gitClientWindow\.ui\.changedFiles":\s*)"/u;
    const catalog = CATALOGS.filter((path) => path.endsWith(".de.ts")).find((path) =>
      literal.test(readFileSync(join(root, path), "utf8")),
    );
    replaceIn(catalog, literal, '$1"X ');
    const problems = checkHelpScreenshots(root);
    expect(problems).toContain("governedGit: a message it shows changed after its de screenshot.");
    expect(problems.filter((problem) => problem.includes(" en screenshot"))).toEqual([]);
  });

  it("stays green for a message no guided window names", () => {
    replaceIn(CATALOGS[0], /\n\} /u, '\n  "unrelated.message": "Nothing shows this",\n} ');
    expect(checkHelpScreenshots(root)).toEqual([]);
  });

  it("stays green when only a guide's own text changes", () => {
    const [, content] = HELP_GUIDE_SOURCES;
    writeFileSync(join(root, content), `${readFileSync(join(root, content), "utf8")}\n// edited\n`);
    replaceIn(CATALOGS[2], '"Choose a model"', '"Pick a model"');
    expect(checkHelpScreenshots(root)).toEqual([]);
  });

  it("turns red when the producer changes", () => {
    appendFileSync(join(root, "tests/e2e/help-screenshots/scenes.ts"), "// changed\n");
    expect(checkHelpScreenshots(root)).toEqual([
      "The producer changed: tests/e2e/help-screenshots/scenes.ts.",
    ]);
  });

  it("names a missing, a replaced and a hand-placed image", () => {
    const [missing, replaced] = declaredHelpImages();
    rmSync(join(root, HELP_PUBLIC_ROOT, missing.path));
    appendFileSync(join(root, HELP_PUBLIC_ROOT, replaced.path), "edited");
    put(`${HELP_PUBLIC_ROOT}/help/chat.png`, png(1, 1));
    expect(checkHelpScreenshots(root)).toEqual([
      `${missing.path} is missing.`,
      `${replaced.path} is not the image the manifest describes.`,
      "help/chat.png belongs to no guide.",
    ]);
  });

  it("refuses an image of another size and a file that is no PNG", () => {
    const [image] = declaredHelpImages();
    put(`${HELP_PUBLIC_ROOT}/${image.path}`, png(10, 10));
    expect(() => buildHelpManifest(root)).toThrow(/is 10x10, but its guide declares/u);
    put(`${HELP_PUBLIC_ROOT}/${image.path}`, "no image");
    expect(() => buildHelpManifest(root)).toThrow(/is not a PNG image/u);
    expect(checkHelpScreenshots(root)).toEqual([`${image.path} is not a PNG image.`]);
  });

  it("keeps the payload inside the bundle evidence's budget", () => {
    const [image] = declaredHelpImages();
    const padding = Buffer.alloc(helpPayloadBudget(root));
    put(
      `${HELP_PUBLIC_ROOT}/${image.path}`,
      Buffer.concat([png(image.width, image.height), padding]),
    );
    writeManifest();
    expect(checkHelpScreenshots(root)).toEqual([
      expect.stringMatching(/^The help payload is \d+ bytes, above the budget of \d+\.$/u),
    ]);
  });

  it.each([
    ["no manifest", undefined],
    ["broken JSON", "{"],
    ["null", "null"],
    ["another schema", '{"schemaVersion":2}'],
  ])("fails closed on %s", (_label, content) => {
    if (content === undefined) rmSync(join(root, HELP_MANIFEST_PATH));
    else put(HELP_MANIFEST_PATH, content);
    expect(checkHelpScreenshots(root)).toEqual([expect.stringContaining("is unreadable")]);
  });

  it("reports every window when the manifest is empty", () => {
    put(HELP_MANIFEST_PATH, '{"schemaVersion":1}');
    const problems = checkHelpScreenshots(root);
    for (const topic of Object.keys(HELP_FIGURES)) {
      expect(problems).toContain(`${topic}: the manifest does not know this window.`);
    }
  });

  it("exits with the verdict and names the command that repairs it", () => {
    const log = { log: vi.fn(), error: vi.fn() };
    expect(runCheck(root, log)).toBe(0);
    expect(log.log).toHaveBeenCalledWith("Help screenshot freshness: PASS");
    rmSync(join(root, HELP_MANIFEST_PATH));
    expect(runCheck(root, log)).toBe(1);
    expect(log.error).toHaveBeenLastCalledWith(
      expect.stringContaining("npm run generate:help-screenshots"),
    );
  });
});

describe("help screenshot generator", () => {
  beforeEach(() => {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["-c", "core.autocrlf=false", "add", "."], { cwd: root });
  });

  it("passes the working tree without files that were deleted on disk", () => {
    rmSync(join(root, GIT_CHILD));
    put("new-file.txt", "new");
    const files = checkoutFiles(root);
    expect(files).toContain("new-file.txt");
    expect(files).not.toContain(GIT_CHILD);
    expect(new Set(files).size).toBe(files.length);
  });

  it("captures in the gates image and writes a manifest the gate accepts", () => {
    rmSync(join(root, HELP_MANIFEST_PATH));
    const capture = vi.fn();
    const manifest = generateHelpScreenshots(root, capture);
    expect(capture.mock.calls.map(([, args]) => args[0])).toEqual(["build", "run"]);
    expect(capture.mock.calls[1][2].split("\0")).toContain(GIT_CHILD);
    expect(manifest.images).toHaveLength(declaredHelpImages().length);
    expect(checkHelpScreenshots(root)).toEqual([]);
  });

  it("writes nothing when a source changes while the images are captured", () => {
    const manifest = readFileSync(join(root, HELP_MANIFEST_PATH), "utf8");
    const capture = (_root, [command]) => {
      if (command === "run") appendFileSync(join(root, GIT_CHILD), "// changed\n");
    };
    expect(() => generateHelpScreenshots(root, capture)).toThrow(/Run the command again/u);
    expect(readFileSync(join(root, HELP_MANIFEST_PATH), "utf8")).toBe(manifest);
  });
});

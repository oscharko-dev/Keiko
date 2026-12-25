// A check that reads the static UI export judges whatever the last `npm run build:ui` left behind. On
// an older export it passes or fails for code that is no longer there. `build:ui` therefore writes a
// digest of what it was built from into the export, and the checks compare it with the sources.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { compareStrings } from "./compare-strings.mjs";

export const UI_INPUT_PATHS = Object.freeze([
  "design-system",
  "package-lock.json",
  "packages/keiko-contracts/package.json",
  "packages/keiko-contracts/src",
  "packages/keiko-contracts/tsconfig.json",
  "packages/keiko-editor/package.json",
  "packages/keiko-editor/src",
  "packages/keiko-editor/tsconfig.json",
  "packages/keiko-ui/design-tokens.mjs",
  "packages/keiko-ui/next.config.mjs",
  "packages/keiko-ui/package.json",
  "packages/keiko-ui/postcss.config.mjs",
  "packages/keiko-ui/public",
  "packages/keiko-ui/read-stylesheet.mjs",
  "packages/keiko-ui/src",
  "packages/keiko-ui/tsconfig.build.json",
  "packages/keiko-ui/tsconfig.json",
  "scripts/build-ui.mjs",
  "scripts/lib/ui-dependency-build.mjs",
  "scripts/transpile-ui-static-js.mjs",
  "scripts/ui-static-cleanup.mjs",
  "tsconfig.base.json",
]);

export const UI_OUTPUT_DIRECTORY = "packages/keiko-ui/out";
export const UI_INPUT_STAMP = `${UI_OUTPUT_DIRECTORY}/.ui-input.sha256`;
/** The copy of the export that the release evidence measures. */
const UI_PACKAGED_INDEX = "dist/ui/static/index.html";

const TEST_ONLY = /(?:(?:^|\/)__tests__\/)|(?:\.(?:test|spec)\.[cm]?[jt]sx?$)/u;
// The design system also holds pages and their scripts, which no build reads.
const DESIGN_DIRECTORY = "design-system/";
const DESIGN_BUILD_INPUT = /\.(?:css|json|woff2)$/u;

function filesOf(root, path) {
  if (!statSync(join(root, path)).isDirectory()) return [path];
  return readdirSync(join(root, path)).flatMap((name) => filesOf(root, `${path}/${name}`));
}

// The Finder leaves these in any folder it has shown.
const DESKTOP_METADATA = /(?:^|\/)\.DS_Store$/u;

function shapesTheExport(path) {
  if (DESKTOP_METADATA.test(path)) return false;
  if (path.startsWith(DESIGN_DIRECTORY)) return DESIGN_BUILD_INPUT.test(path);
  return !TEST_ONLY.test(path);
}

export function uiInputFiles(root) {
  return UI_INPUT_PATHS.filter((path) => existsSync(join(root, path)))
    .flatMap((path) => filesOf(root, path))
    .filter(shapesTheExport)
    .sort(compareStrings);
}

export function uiInputDigest(root) {
  const hash = createHash("sha256");
  for (const path of uiInputFiles(root)) {
    const content = readFileSync(join(root, path));
    hash.update(`${path}\0${String(content.length)}\0`);
    hash.update(content);
  }
  return hash.digest("hex");
}

export function writeUiInputStamp(root, digest) {
  writeFileSync(join(root, UI_INPUT_STAMP), `${digest}\n`, "utf8");
}

/** Why the export must not be judged, or undefined. A missing export is for its reader to report. */
export function uiOutputProblem(root) {
  const indexes = [`${UI_OUTPUT_DIRECTORY}/index.html`, UI_PACKAGED_INDEX];
  if (!indexes.some((path) => existsSync(join(root, path)))) return undefined;
  const stamp = join(root, UI_INPUT_STAMP);
  const built = existsSync(stamp) ? readFileSync(stamp, "utf8").trim() : undefined;
  if (built === uiInputDigest(root)) return undefined;
  return (
    `${UI_OUTPUT_DIRECTORY} was not built from the present sources. ` +
    "Build the packages, run `npm run build:ui`, then run this check again."
  );
}

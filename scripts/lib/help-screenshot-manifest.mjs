// The manifest of the shipped help screenshots (Issue #4652): what each image is, and the digests of
// everything it was captured from. The producer writes it, the freshness gate rebuilds it and compares.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import {
  HELP_FIGURE_LOCALES,
  HELP_FIGURES,
  helpFigurePath,
} from "../../packages/keiko-ui/src/app/components/desktop/help/helpFigures.ts";
import { compareStrings } from "./compare-strings.mjs";
import { measureHelpScreenshotSources, sha256 } from "./help-screenshot-sources.mjs";

export const HELP_PUBLIC_ROOT = "packages/keiko-ui/public";
export const HELP_IMAGE_ROOT = `${HELP_PUBLIC_ROOT}/help`;
export const HELP_MANIFEST_PATH = `${HELP_IMAGE_ROOT}/manifest.json`;
export const HELP_REGENERATE_COMMAND = "npm run generate:help-screenshots";
const BUNDLE_EVIDENCE_PATH = "docs/release/1209-bundle-evidence.json";
const PNG_SIGNATURE = "89504e470d0a1a0a";

/** Every image the guides declare, one per figure and language. */
export function declaredHelpImages() {
  return Object.entries(HELP_FIGURES).flatMap(([topic, figures]) =>
    figures.flatMap(({ step, width, height }) =>
      HELP_FIGURE_LOCALES.map((locale) => ({
        path: helpFigurePath(topic, step, locale).slice(1),
        topic,
        step,
        locale,
        width,
        height,
      })),
    ),
  );
}

/** Every file below public/help/ except the manifest, as paths below public/. */
export function shippedHelpFiles(repoRoot) {
  const root = join(repoRoot, HELP_IMAGE_ROOT);
  if (!existsSync(root)) return [];
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) =>
      join(entry.parentPath, entry.name).slice(join(repoRoot, HELP_PUBLIC_ROOT).length + 1),
    )
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path !== "help/manifest.json")
    .sort(compareStrings);
}

// A PNG stores its pixel size in the IHDR chunk: width at byte 16, height at byte 20.
function pngSize(bytes) {
  const isPng = bytes.length >= 24 && bytes.subarray(0, 8).toString("hex") === PNG_SIGNATURE;
  return isPng ? { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } : null;
}

function measureImage(repoRoot, image) {
  const bytes = readFileSync(join(repoRoot, HELP_PUBLIC_ROOT, image.path));
  const size = pngSize(bytes);
  if (size === null) throw new Error(`${image.path} is not a PNG image.`);
  if (size.width !== image.width || size.height !== image.height) {
    throw new Error(
      `${image.path} is ${String(size.width)}x${String(size.height)}, but its guide declares ` +
        `${String(image.width)}x${String(image.height)}.`,
    );
  }
  return { ...image, bytes: bytes.length, sha256: sha256(bytes) };
}

export function helpPayloadBudget(repoRoot) {
  const evidence = JSON.parse(readFileSync(join(repoRoot, BUNDLE_EVIDENCE_PATH), "utf8"));
  const budget = evidence?.b2?.budgetBytes;
  if (!Number.isSafeInteger(budget) || budget <= 0) {
    throw new Error(`${BUNDLE_EVIDENCE_PATH} names no bundle budget.`);
  }
  return budget;
}

export function buildHelpManifest(repoRoot, measured = measureHelpScreenshotSources(repoRoot)) {
  return {
    schemaVersion: 1,
    generator: HELP_REGENERATE_COMMAND,
    images: declaredHelpImages().map((image) => measureImage(repoRoot, image)),
    windows: measured.windows,
    sources: measured.sources,
    harness: measured.harness,
  };
}

function changedPaths(recorded, current) {
  const paths = new Set([...Object.keys(recorded ?? {}), ...Object.keys(current)]);
  return [...paths].filter((path) => recorded?.[path] !== current[path]).sort(compareStrings);
}

const NAMED_FILES = 5;

function listed(paths) {
  const rest = paths.length - NAMED_FILES;
  const named = paths.slice(0, NAMED_FILES).join(", ");
  return rest > 0 ? `${named} and ${String(rest)} more` : named;
}

function harnessProblems(manifest, measured) {
  const changed = changedPaths(manifest.harness, measured.harness);
  return changed.length === 0 ? [] : [`The producer changed: ${listed(changed)}.`];
}

function windowProblems(manifest, measured, topic) {
  const recorded = manifest.windows?.[topic];
  const current = measured.windows[topic];
  if (recorded === undefined) return [`${topic}: the manifest does not know this window.`];
  const problems = [];
  if (recorded.sourcesSha256 !== current.sourcesSha256) {
    const rendered = new Set(measured.windowSources[topic]);
    const changed = changedPaths(manifest.sources, measured.sources);
    const own = changed.filter((path) => rendered.has(path) || !(path in measured.sources));
    const cause = own.length === 0 ? "the set of files it renders from" : listed(own);
    problems.push(`${topic}: a source changed after its screenshot was produced: ${cause}.`);
  }
  for (const locale of HELP_FIGURE_LOCALES) {
    if (recorded.messagesSha256?.[locale] !== current.messagesSha256[locale]) {
      problems.push(`${topic}: a message it shows changed after its ${locale} screenshot.`);
    }
  }
  return problems;
}

function shippedImageProblem(repoRoot, image, recorded) {
  try {
    const current = JSON.stringify(measureImage(repoRoot, image));
    return JSON.stringify(recorded) === current
      ? null
      : `${image.path} is not the image the manifest describes.`;
  } catch (error) {
    return error.message;
  }
}

function imageProblems(repoRoot, manifest) {
  const recorded = new Map((manifest.images ?? []).map((image) => [image.path, image]));
  const declared = declaredHelpImages();
  const problems = [];
  for (const image of declared) {
    if (!existsSync(join(repoRoot, HELP_PUBLIC_ROOT, image.path))) {
      problems.push(`${image.path} is missing.`);
      continue;
    }
    const problem = shippedImageProblem(repoRoot, image, recorded.get(image.path));
    if (problem !== null) problems.push(problem);
  }
  const known = new Set(declared.map((image) => image.path));
  const strays = [...new Set([...shippedHelpFiles(repoRoot), ...recorded.keys()])];
  problems.push(
    ...strays.filter((path) => !known.has(path)).map((path) => `${path} belongs to no guide.`),
  );
  return problems;
}

function budgetProblems(repoRoot, manifest) {
  const images = (manifest.images ?? []).reduce((sum, image) => sum + image.bytes, 0);
  const total = images + readFileSync(join(repoRoot, HELP_MANIFEST_PATH)).length;
  const budget = helpPayloadBudget(repoRoot);
  return total <= budget
    ? []
    : [`The help payload is ${String(total)} bytes, above the budget of ${String(budget)}.`];
}

function readManifest(repoRoot) {
  const manifest = JSON.parse(readFileSync(join(repoRoot, HELP_MANIFEST_PATH), "utf8"));
  if (manifest === null || typeof manifest !== "object" || manifest.schemaVersion !== 1) {
    throw new Error("unsupported manifest schema");
  }
  return manifest;
}

/** Every reason the shipped screenshots are not current; an empty list means they are. */
export function checkHelpScreenshots(repoRoot) {
  let manifest;
  try {
    manifest = readManifest(repoRoot);
  } catch (error) {
    return [`${HELP_MANIFEST_PATH} is unreadable: ${error.message}`];
  }
  const measured = measureHelpScreenshotSources(repoRoot);
  return [
    ...imageProblems(repoRoot, manifest),
    ...harnessProblems(manifest, measured),
    ...Object.keys(HELP_FIGURES).flatMap((topic) => windowProblems(manifest, measured, topic)),
    ...budgetProblems(repoRoot, manifest),
  ];
}

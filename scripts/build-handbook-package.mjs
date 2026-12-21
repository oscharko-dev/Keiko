#!/usr/bin/env node
// Builds the illustrated handbook as its own npm package (Issue #4711, ADR-0188): static HTML and a
// PDF in every guide language, from the shipped guide texts and the pictures of
// `npm run generate:help-screenshots`. It needs no network and publishes nothing.
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL, URL } from "node:url";

import { chromium } from "@playwright/test";

import { HELP_OUTPUT_ROOT } from "./generate-help-screenshots.mjs";
import { handbookHtml, packagedFigurePath } from "./lib/handbook-page.mjs";
import { loadHandbook } from "./lib/handbook-sources.mjs";
import { resolveHostExecutable } from "./lib/host-executable.mjs";
import { hostNpmInvocation } from "./lib/host-npm-invocation.mjs";

export const HANDBOOK_PACKAGE_NAME = "@oscharko-dev/keiko-handbook";
const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, ".keiko", "handbook");
const PDF_NAME = "keiko-handbook.pdf";
const PNG_SIGNATURE = "89504e470d0a1a0a";

// Every file the package takes over unchanged, by its place in the package.
const STATIC_FILES = {
  "README.md": "scripts/handbook/README.md",
  LICENSE: "LICENSE",
  NOTICE: "NOTICE",
  "TRADEMARKS.md": "TRADEMARKS.md",
  "assets/handbook.css": "scripts/handbook/handbook.css",
  "assets/keiko-tokens.css": "design-system/keiko-tokens.css",
  "assets/keiko-logo.svg": "design-system/assets/keiko-logo.svg",
  "assets/jetbrains-mono-latin-wght-normal.woff2":
    "packages/keiko-ui/public/fonts/jetbrains-mono-latin-wght-normal.woff2",
  "assets/OFL.txt": "packages/keiko-ui/public/fonts/OFL.txt",
};

const REGENERATE = "Run `npm run generate:help-screenshots` first.";

/** Refuses pictures of another Keiko version: the cover would name the wrong one. */
async function assertPictureVersion(pictures, version) {
  const captured = await readFile(join(pictures, "keiko-version.txt"), "utf8").catch((cause) => {
    throw new Error(`The handbook pictures are missing. ${REGENERATE}`, { cause });
  });
  if (captured.trim() !== version)
    throw new Error(
      `The handbook pictures show Keiko ${captured.trim()}, not ${version}. ${REGENERATE}`,
    );
}

async function copyFigure(pictures, staging, figure) {
  const image = await readFile(join(pictures, figure.path)).catch((cause) => {
    throw new Error(`The handbook picture ${figure.path} is missing. ${REGENERATE}`, { cause });
  });
  const matches =
    image.length > 24 &&
    image.toString("hex", 0, 8) === PNG_SIGNATURE &&
    image.readUInt32BE(16) === figure.width &&
    image.readUInt32BE(20) === figure.height;
  if (!matches)
    throw new Error(`The handbook picture ${figure.path} is no PNG of its size. ${REGENERATE}`);
  await writePackaged(staging, packagedFigurePath(figure), image);
}

async function writePackaged(staging, path, content) {
  const target = join(staging, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content);
}

function figuresOf({ chapters }) {
  return chapters.flatMap(({ steps }) =>
    steps.flatMap(({ figure }) => (figure === undefined ? [] : [figure])),
  );
}

/** Prints the packaged page with Chromium, offline: a page that asks for anything else fails. */
export async function printHandbook(page, target, engine = chromium) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ offline: true });
    const tab = await context.newPage();
    const failed = [];
    tab.on("requestfailed", (request) => failed.push(request.url()));
    await tab.goto(pathToFileURL(page).href, { waitUntil: "load" });
    await tab.evaluate("document.fonts.ready.then(() => undefined)");
    if (failed.length > 0) throw new Error(`The handbook page could not load ${failed.join(", ")}`);
    // Chromium writes the bookmarks only into a tagged PDF.
    await tab.pdf({
      path: target,
      preferCSSPageSize: true,
      printBackground: true,
      tagged: true,
      outline: true,
    });
  } finally {
    await browser.close();
  }
}

function publishedManifest(rootManifest, files) {
  return {
    name: HANDBOOK_PACKAGE_NAME,
    version: rootManifest.version,
    description: "The illustrated handbook of Keiko in English and German, as HTML and PDF.",
    license: rootManifest.license,
    repository: rootManifest.repository,
    files,
    publishConfig: { access: "public", provenance: true },
  };
}

function pack(staging, destination) {
  const npm = hostNpmInvocation(resolveHostExecutable("npm"));
  const packed = execFileSync(
    npm.command,
    [
      ...npm.args,
      "pack",
      staging,
      "--ignore-scripts",
      "--offline",
      "--json",
      "--pack-destination",
      destination,
    ],
    { cwd: root, encoding: "utf8", timeout: 120_000 },
  );
  return JSON.parse(packed)[0];
}

/** Waits for every task before it fails, so none still writes into the removed staging folder. */
async function allDone(tasks) {
  const results = await Promise.allSettled(tasks);
  const failed = results.find(({ status }) => status === "rejected");
  if (failed !== undefined) throw failed.reason;
}

async function copyStaticFile(staging, path, source) {
  await mkdir(dirname(join(staging, path)), { recursive: true });
  await copyFile(join(root, source), join(staging, path));
}

async function stageEdition(staging, edition, { pictures, version, print }) {
  await allDone(figuresOf(edition).map((figure) => copyFigure(pictures, staging, figure)));
  const page = `${edition.locale}/index.html`;
  await writePackaged(staging, page, handbookHtml(edition, version));
  await print(join(staging, page), join(staging, edition.locale, PDF_NAME));
}

async function stageHandbook(staging, handbook, options) {
  // The pages need the shared assets before they are printed.
  await allDone(
    Object.entries(STATIC_FILES).map(([path, source]) => copyStaticFile(staging, path, source)),
  );
  await allDone(handbook.map((edition) => stageEdition(staging, edition, options)));
}

/** Every file of the package, named one by one: a file nobody declared is never packed. */
export function handbookPackageFiles(handbook) {
  return [
    ...Object.keys(STATIC_FILES),
    ...handbook.flatMap((edition) => [
      `${edition.locale}/index.html`,
      `${edition.locale}/${PDF_NAME}`,
      ...figuresOf(edition).map(packagedFigurePath),
    ]),
  ];
}

export async function buildHandbookPackage({
  destination = output,
  pictures = join(root, HELP_OUTPUT_ROOT),
  handbook,
  print = printHandbook,
} = {}) {
  const rootManifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  await assertPictureVersion(pictures, rootManifest.version);
  const content = handbook ?? (await loadHandbook(root));
  await mkdir(destination, { recursive: true });
  const staging = await mkdtemp(join(destination, ".candidate-"));
  try {
    await stageHandbook(staging, content, { pictures, version: rootManifest.version, print });
    const manifest = publishedManifest(rootManifest, handbookPackageFiles(content));
    await writePackaged(staging, "package.json", `${JSON.stringify(manifest, null, 2)}\n`);
    return pack(staging, destination);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const artifact = await buildHandbookPackage();
  console.log(`Packed ${artifact.filename} (SHA-512 integrity ${artifact.integrity}).`);
}

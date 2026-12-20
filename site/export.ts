// Export only the public pages, scripts and explicitly selected static files.
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join, resolve } from "node:path";
import process from "node:process";

const assets = [
  "keiko-fonts.css",
  "keiko-tokens.css",
  "keiko-semantic-tokens.css",
  "surface-tokens.css",
  "surface-tokens-states.css",
  "surface-tokens-change.css",
  "surface-tokens-ink.css",
  "components.css",
  "lift-glyphs.js",
  "assets/keiko-logo.svg",
  "assets/fonts/OFL.txt",
  ...["Regular", "Medium", "SemiBold", "Bold", "Italic", "BoldItalic"].map(
    (name) => "assets/fonts/JetBrainsMono-" + name + ".woff2",
  ),
];

interface Publication {
  posts: string[];
  media: string[];
}

function filenames(entries: unknown, valid: RegExp): string[] {
  if (
    !Array.isArray(entries) ||
    !entries.every(
      (entry: unknown): entry is string => typeof entry === "string" && valid.test(entry),
    ) ||
    new Set(entries).size !== entries.length
  ) {
    throw new Error("Invalid or duplicate publication entry.");
  }
  return entries;
}

async function regular(root: string, name: string): Promise<string> {
  const file = join(root, name);
  if (!(await lstat(file)).isFile()) throw new Error("Expected a regular file: " + name);
  return file;
}

async function localFolder(root: string, name: string): Promise<string> {
  const path = join(root, name);
  if (!(await lstat(path)).isDirectory()) throw new Error("Expected a local directory: " + name);
  return path;
}

export async function readPublication(root: string): Promise<Publication> {
  const data: unknown = JSON.parse(await readFile(await regular(root, "publication.json"), "utf8"));
  if (typeof data !== "object" || data === null || !("posts" in data && "media" in data)) {
    throw new Error("Invalid publication manifest.");
  }
  return {
    posts: filenames(data.posts, /^[a-z0-9]+(?:-[a-z0-9]+)*$/u),
    media: filenames(data.media, /^[a-z0-9]+(?:-[a-z0-9]+)*[.](?:mp4|webm|vtt|webp|avif)$/u),
  };
}

async function copyAsset(root: string, output: string, name: string): Promise<void> {
  await copyFile(await regular(root, name), join(output, name), constants.COPYFILE_EXCL);
}

// A failed copy must settle alongside its siblings before the caller removes
// the incomplete directory. Preserve the original file error for the author.
async function writeGroup(names: string[], write: (name: string) => Promise<void>): Promise<void> {
  const results = await Promise.allSettled(names.map(write));
  const failed = results.find((item) => item.status === "rejected");
  if (failed) throw failed.reason;
}

export async function publishPages(root: string, directory: string): Promise<void> {
  const { posts, media } = await readPublication(root);
  const pages = filenames(["index", "docs", "blog", ...posts], /^[a-z0-9-]+$/u);
  await writeGroup(pages, async (slug) => {
    const name = slug + ".html";
    const html = await readFile(await regular(root, name), "utf8");
    await writeFile(
      join(directory, name),
      html.replaceAll("../design-system/", "./design-system/"),
      { flag: "wx" },
    );
  });
  if (!media.length) return;
  const source = await localFolder(root, "media");
  const target = join(directory, "media");
  await mkdir(target);
  await writeGroup(media, (name) => copyAsset(source, target, name));
}

async function publishAssets(root: string, directory: string): Promise<void> {
  const source = await localFolder(root, "../design-system");
  const target = join(directory, "design-system");
  const artwork = await localFolder(source, "assets");
  await localFolder(artwork, "fonts");
  await mkdir(join(target, "assets", "fonts"), { recursive: true });
  await writeGroup(assets, (name) => copyAsset(source, target, name));
  await writeGroup(["site.css", "library.css"], (name) => copyAsset(root, directory, name));
  await writeGroup(["demos", "theme", "guide"], async (script) => {
    const input = await readFile(await regular(root, script + ".ts"), "utf8");
    await writeFile(join(directory, script + ".js"), stripTypeScriptTypes(input), { flag: "wx" });
  });
}

export async function exportSite(directory: string): Promise<void> {
  // A pre-existing path must always survive, even when publication fails.
  await mkdir(directory);
  try {
    await publishAssets(import.meta.dirname, directory);
    await publishPages(import.meta.dirname, directory);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  if (!process.argv[2]) throw new Error("Provide a new output directory.");
  await exportSite(resolve(process.argv[2]));
}

// Publish only an explicit list of static files. An existing output directory is never overwritten.
import { copyFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import process from "node:process";

const assets = [
  "keiko-fonts.css",
  "keiko-tokens.css",
  "keiko-semantic-tokens.css",
  "surface-tokens.css",
  "components.css",
  "lift-glyphs.js",
  "assets/keiko-logo.svg",
  "assets/fonts/OFL.txt",
  ...["Regular", "Medium", "SemiBold", "Bold", "Italic", "BoldItalic"].map(
    (name) => "assets/fonts/JetBrainsMono-" + name + ".woff2",
  ),
];

/** @param {unknown} entries @param {RegExp} valid @returns {string[]} */
function filenames(entries, valid) {
  if (
    !Array.isArray(entries) ||
    !entries.every((entry) => typeof entry === "string" && valid.test(entry)) ||
    new Set(entries).size !== entries.length
  )
    throw new Error("Invalid or duplicate publication entry.");
  return entries;
}

/** @param {string} root @param {string} name @returns {Promise<string>} */
async function regular(root, name) {
  const file = join(root, name);
  if (!(await lstat(file)).isFile()) throw new Error("Expected a regular file: " + name);
  return file;
}

/** @param {string} root @param {string} directory @returns {Promise<void>} */
export async function publishPages(root, directory) {
  const manifest = JSON.parse(await readFile(await regular(root, "publication.json"), "utf8"));
  const posts = filenames(manifest.posts, /^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
  const media = filenames(
    manifest.media,
    /^[a-z0-9]+(?:-[a-z0-9]+)*[.](?:mp4|webm|vtt|webp|avif)$/u,
  );
  const pages = filenames(["index", "docs", "blog", ...posts], /^[a-z0-9-]+$/u);
  for (const slug of pages) {
    const name = slug + ".html";
    const html = await readFile(await regular(root, name), "utf8");
    await writeFile(
      join(directory, name),
      html.replaceAll("../design-system/", "./design-system/"),
      { flag: "wx" },
    );
  }
  if (!media.length) return;
  const source = join(root, "media");
  if (!(await lstat(source)).isDirectory()) throw new Error("Expected a local media directory.");
  await mkdir(join(directory, "media"));
  for (const name of media) {
    await copyFile(await regular(source, name), join(directory, "media", name));
  }
}

/** @param {string} directory @returns {Promise<void>} */
export async function exportSite(directory) {
  const root = import.meta.dirname;
  const target = join(directory, "design-system");
  await mkdir(directory);
  await mkdir(join(target, "assets", "fonts"), { recursive: true });
  for (const name of assets)
    await copyFile(join(root, "../design-system", name), join(target, name));
  for (const name of ["demos.js", "theme.js", "site.css", "library.css", "guide.js"])
    await copyFile(await regular(root, name), join(directory, name));
  await publishPages(root, directory);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("Provide a new output directory.");
  await exportSite(resolve(process.argv[2]));
}

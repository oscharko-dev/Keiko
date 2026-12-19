// Publish only an explicit list of static files. An existing output directory is never overwritten.
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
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

/** @param {string} directory @returns {Promise<void>} */
export async function exportSite(directory) {
  const root = import.meta.dirname;
  const target = join(directory, "design-system");
  await mkdir(directory);
  await mkdir(join(target, "assets", "fonts"), { recursive: true });
  for (const name of assets)
    await copyFile(join(root, "../design-system", name), join(target, name));
  for (const name of ["demos.js", "theme.js", "site.css"])
    await copyFile(join(root, name), join(directory, name));
  const html = await readFile(join(root, "index.html"), "utf8");
  await writeFile(
    join(directory, "index.html"),
    html.replaceAll("../design-system/", "./design-system/"),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("Provide a new output directory.");
  await exportSite(resolve(process.argv[2]));
}

// Export only the public pages, scripts and explicitly selected static files.
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import postcss from "postcss";
import process from "node:process";

const assets = [
  "keiko-fonts.css",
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

function pageAssets(slug: string): string {
  if (slug === "index") return '<script defer src="demos.js"></script>';
  const styles = '<link rel="stylesheet" href="library.css" />';
  if (slug === "docs" || slug === "blog")
    return styles + '\n    <script defer src="guide.js"></script>';
  return styles;
}

function sharedHead(slug: string): string {
  return `<link rel="icon" href="../design-system/assets/keiko-logo.svg" />
    <script src="theme.js"></script>
    <link rel="stylesheet" href="../design-system/keiko-fonts.css" />
    <link rel="stylesheet" href="../design-system/keiko-tokens.css" />
    <link rel="stylesheet" href="../design-system/keiko-semantic-tokens.css" />
    <link rel="stylesheet" href="../design-system/surface-tokens.css" />
    <link rel="stylesheet" href="../design-system/components.css" />
    <link rel="stylesheet" href="site.css" />
    <script defer src="../design-system/lift-glyphs.js"></script>
    ${pageAssets(slug)}`;
}

function currentLink(target: "blog" | "docs", slug: string): string {
  if (slug === target) return ' aria-current="page"';
  if (target === "blog" && slug !== "docs" && slug !== "index") return ' aria-current="location"';
  return "";
}

const brand =
  '<img width="34" height="34" alt="" src="../design-system/assets/keiko-logo.svg" />Keiko';

function masthead(slug: string): string {
  const home = slug === "index" ? "" : "index.html";
  return `<a class="skip" href="#main">Skip to content</a>
    <header class="wrap mast">
      <a href="${home}#top" class="brand">${brand}</a>
      <details class="sections">
        <summary>
          Product <span data-licon="chevron" aria-hidden="true" data-size="15"></span>
        </summary>
        <div class="section-links">
          <nav aria-label="Product">
            <a href="${home}#pods">Knowledge Pods</a><a href="${home}#chat">Chat</a
            ><a href="${home}#coding">Coding</a><a href="${home}#enterprise">Enterprise</a>
          </nav>
        </div>
      </details>
      <div class="tools">
        <a href="docs.html"${currentLink("docs", slug)}>Docs</a><a href="blog.html"${currentLink("blog", slug)}>Blog</a>
        <button id="theme" hidden aria-label="Dark mode" type="button">
          <span aria-hidden="true" data-licon="sun" data-size="20"></span
          ><span aria-hidden="true" data-licon="moon" data-size="20"></span>
        </button>
        <a class="repository" href="https://github.com/oscharko-dev/Keiko"
          >GitHub <span aria-hidden="true" data-licon="external" data-size="15"></span
        ></a>
      </div>
      <p class="theme-status" id="theme-status" role="status" aria-atomic="true"></p>
    </header>`;
}

const footer = `<footer class="wrap">
      <a href="#top" class="brand">${brand}</a><span>maintainer-curated open source</span>
      <nav aria-label="Resources">
        <a href="https://github.com/oscharko-dev/Keiko">GitHub</a><a href="docs.html">Docs</a
        ><a href="blog.html">Blog</a
        ><a href="https://github.com/oscharko-dev/Keiko/blob/dev/LICENSE">Apache 2.0 licence</a>
      </nav>
    </footer>`;

// Layout slots are fixed, ordered and used once. Plain fragments have no slots.
export function renderPage(slug: string, html: string): string {
  const prefix = "<!-- site:";
  if (!html.includes(prefix)) return html;
  const layout = { head: sharedHead(slug), mast: masthead(slug), footer };
  let page = html;
  for (const [part, markup] of Object.entries(layout)) {
    const slot = prefix + part + " -->";
    if (!page.startsWith(slot, page.indexOf(prefix))) throw new Error("Expected " + slot);
    page = page.replace(slot, () => markup);
  }
  if (page.includes(prefix)) throw new Error("Unexpected extra layout slot.");
  return page;
}

export async function publishPages(root: string, directory: string): Promise<void> {
  const { posts, media } = await readPublication(root);
  const pages = filenames(["index", "docs", "blog", ...posts], /^[a-z0-9-]+$/u);
  await writeGroup(pages, async (slug) => {
    const name = slug + ".html";
    const html = await readFile(await regular(root, name), "utf8");
    await writeFile(
      join(directory, name),
      renderPage(slug, html).replaceAll("../design-system/", "./design-system/"),
      { flag: "wx" },
    );
  });
  if (!media.length) return;
  const source = await localFolder(root, "media");
  const target = join(directory, "media");
  await mkdir(target);
  await writeGroup(media, (name) => copyAsset(source, target, name));
}

function isCompiler(value: unknown): value is (root: string) => unknown {
  return typeof value === "function";
}

export function productTokens(): string {
  const tokens: unknown = createRequire(import.meta.url)("../packages/keiko-ui/design-tokens.mjs");
  assert.ok(tokens && typeof tokens === "object" && "compileProductDesignTokens" in tokens);
  const compile = tokens.compileProductDesignTokens;
  assert.ok(isCompiler(compile));
  const css: unknown = compile(join(import.meta.dirname, ".."));
  assert.ok(typeof css === "string");
  return css;
}

// Standard primitives come from the same compiled bindings as the installed app.
// A light theme may inherit the root value instead of supplying its own.
function bindPalette(css: postcss.Root): void {
  const values = new Map<string, string>();
  postcss.parse(productTokens()).walkRules((rule) => {
    if (rule.parent?.type !== "root") return;
    rule.walkDecls(/^--/u, (decl) => {
      values.set(rule.selector + decl.prop, decl.value);
    });
  });
  css.walkRules((rule) => {
    if (rule.parent?.type !== "root") return;
    if (rule.selector !== ":root" && rule.selector !== '[data-theme="light"]') return;
    rule.walkDecls(/^--/u, (decl) => {
      const value = values.get(rule.selector + decl.prop) ?? values.get(":root" + decl.prop);
      if (value !== undefined) decl.value = value;
    });
  });
}

// Keep the app's two standard palettes and native forced colours. The alternate
// product palette is an app setting and is never part of the static site.
async function publishPalette(source: string, target: string): Promise<void> {
  const name = "keiko-tokens.css";
  const css = postcss.parse(await readFile(await regular(source, name), "utf8"));
  css.walkAtRules("media", (rule) => {
    if (rule.params.includes("prefers-contrast")) rule.remove();
  });
  css.walkRules((rule) => {
    if (rule.selector.includes("[data-hc")) rule.remove();
  });
  css.walkDecls(/^--hc-/u, (decl) => {
    decl.remove();
  });
  css.walkComments((comment) => {
    comment.remove();
  });
  bindPalette(css);
  await writeFile(join(target, name), css.toString(), { flag: "wx" });
}

async function publishAssets(root: string, directory: string): Promise<void> {
  const source = await localFolder(root, "../design-system");
  const target = join(directory, "design-system");
  const artwork = await localFolder(source, "assets");
  await localFolder(artwork, "fonts");
  await mkdir(join(target, "assets", "fonts"), { recursive: true });
  await publishPalette(source, target);
  await writeGroup(assets, (name) => copyAsset(source, target, name));
  await writeGroup(["site.css", "library.css"], (name) => copyAsset(root, directory, name));
  await writeGroup(["demos", "theme", "guide"], async (script) => {
    const input = await readFile(await regular(root, script + ".ts"), "utf8");
    await writeFile(join(directory, script + ".js"), stripTypeScriptTypes(input), { flag: "wx" });
  });
}

export async function exportSite(directory: string, root = import.meta.dirname): Promise<void> {
  // A pre-existing path must always survive, even when publication fails.
  await mkdir(directory);
  try {
    await publishAssets(root, directory);
    await publishPages(root, directory);
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

if (import.meta.main) {
  if (process.argv.length > 2) throw new Error("Run node site/export.ts without arguments.");
  const root = await mkdtemp(join(tmpdir(), "keiko-site-"));
  const directory = join(root, "public");
  await exportSite(directory);
  process.stdout.write(directory + "\n");
}

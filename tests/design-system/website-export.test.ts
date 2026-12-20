import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { exportSite, publishPages, readPublication } from "../../site/export.js";

it("publishes the declared content with browser assets and leaves existing exports intact", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-web-export-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "web");
  await exportSite(output);
  await expect(exportSite(output)).rejects.toMatchObject({ code: "EEXIST" });
  const files = await readdir(output);
  expect(files).toEqual(
    expect.arrayContaining([
      "index.html",
      "docs.html",
      "blog.html",
      "theme.js",
      "guide.js",
      "demos.js",
    ]),
  );
  expect(files.some((name) => name.endsWith(".ts"))).toBe(false);
  const assets = join(output, "design-system");
  expect(await readdir(assets)).toContain("surface-tokens-ink.css");
  expect(await readdir(assets)).not.toContain("evidence");
  const palette = await readFile(join(assets, "keiko-tokens.css"), "utf8");
  expect(palette).toContain("forced-colors: active");
  expect(palette).toContain('[data-theme="light"]');
  expect(palette).not.toMatch(/--hc-|data-hc|prefers-contrast/u);
  expect(await readFile(join(output, "index.html"), "utf8")).not.toContain("../design-system/");
});

it("allows only explicitly named media and rejects malformed publication data", async ({
  onTestFinished,
}) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-web-manifest-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const manifest = join(root, "publication.json");
  for (const entry of [
    null,
    {},
    { posts: {}, media: [] },
    { posts: [1], media: [] },
    { posts: ["x", "x"], media: [] },
    { posts: [], media: ["../invalid.mp4"] },
  ]) {
    await writeFile(manifest, JSON.stringify(entry));
    await expect(readPublication(root)).rejects.toThrow("Invalid");
  }
  const output = join(root, "web");
  await mkdir(output);
  await writeFile(join(root, "bad.html"), "");
  await writeFile(manifest, JSON.stringify({ posts: ["bad"], media: [] }));
  await mkdir(join(root, "index.html"));
  await expect(publishPages(root, output)).rejects.toThrow("Expected a regular file");
  await rm(join(root, "index.html"), { recursive: true });

  for (const slug of ["index", "blog", "docs"]) await writeFile(join(root, slug + ".html"), slug);
  await writeFile(join(root, "media"), "unexpected file");
  await writeFile(manifest, JSON.stringify({ posts: [], media: ["lesson.vtt"] }));
  await expect(publishPages(root, output)).rejects.toThrow("Expected a local directory");
  await rm(join(root, "media"));
  await mkdir(join(root, "media"));
  await writeFile(join(root, "media", "lesson.vtt"), "WEBVTT");
  const published = join(root, "published");
  await mkdir(published);
  await publishPages(root, published);
  expect(await readFile(join(published, "media", "lesson.vtt"), "utf8")).toBe("WEBVTT");
});

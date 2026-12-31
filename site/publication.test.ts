import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { execPath } from "node:process";
import { promisify } from "node:util";
import { Script } from "node:vm";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { publishPages, exportSite, readPublication } from "./export.ts";

await test("a failed export removes only the directory it created", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-failure-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "public");
  const fixture = join(root, "site");
  await mkdir(fixture);
  const cli = join(import.meta.dirname, "export.ts");
  // The incomplete checkout is missing its design assets.
  await assert.rejects(exportSite(output, fixture), { code: "ENOENT" });
  await assert.rejects(promisify(execFile)(execPath, [cli, output]), /without arguments/u);
  assert.deepEqual(await readdir(root), ["site"]);
  await mkdir(output);
  const existing = join(output, "previous.html");
  await writeFile(existing, "previous release");
  await assert.rejects(exportSite(output), { code: "EEXIST" });
  assert.equal(await readFile(existing, "utf8"), "previous release");
});

await test("the public site contains every linked local page and fragment, with no draft or avatar payload", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "public");
  await exportSite(output);
  const files = await readdir(output, { recursive: true });
  assert.deepEqual(
    files.filter((name) =>
      /avatars|templates|[.]test[.]|publication[.]json|[.](?:ts|gif|png|jpeg)$/u.test(name),
    ),
    [],
  );
  for (const script of ["demos.js", "guide.js", "theme.js"]) {
    const source = await readFile(join(output, script), "utf8");
    assert.doesNotThrow(() => new Script(source, { filename: script }));
  }
  const guide = await readFile(join(output, "guide.js"), "utf8");
  const globals = { document: { querySelector: (): null => null } };
  new Script(guide).runInNewContext(globals);
  assert.deepEqual(Object.keys(globals), ["document"]);
  const pages = files.filter((name) => name.endsWith(".html"));
  const blog = await readFile(join(output, "blog.html"), "utf8");
  for (const name of pages) {
    const text = await readFile(join(output, name), "utf8");
    if (!["blog.html", "index.html", "docs.html"].includes(name))
      assert.ok(blog.includes('href="' + name + '"'), name);
    for (const [, url] of text.matchAll(/(?:href|src|poster)="([^"]+)"/gu)) {
      assert.ok(url);
      if (url.startsWith("https://")) continue;
      const [path = "", id] = url.split("#");
      const target = (path || name).replace(/^\.\//u, "");
      assert.ok(files.includes(target.replaceAll("/", sep)), url);
      if (id)
        assert.ok((await readFile(join(output, target), "utf8")).includes('id="' + id + '"'), url);
    }
  }
});

await test("video lessons ship only the listed recording, local poster and timed captions", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-publish-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const fragment = await readFile(join(import.meta.dirname, "templates", "video.html"), "utf8");
  const media = ["citation.mp4", "citation.webp", "citation-en.vtt"];
  const output = join(root, "out");
  await mkdir(output);
  await mkdir(join(root, "media"));
  for (const name of [...media, "draft.mp4"]) await writeFile(join(root, "media", name), name);
  for (const slug of ["index", "docs", "blog", "lesson", "draft"])
    await writeFile(join(root, slug + ".html"), fragment);
  const publication = join(root, "publication.json");
  await writeFile(publication, JSON.stringify({ posts: ["lesson"], media }));
  await publishPages(root, output);
  assert.deepEqual((await readdir(join(output, "media"))).sort(), [...media].sort());
  assert.equal((await readdir(output)).includes("draft.html"), false);
  const lesson = await readFile(join(output, "lesson.html"), "utf8");
  for (const name of media) assert.ok(lesson.includes("media/" + name));
  assert.match(lesson, /<video\b[^>]*\bcontrols\b[^>]*preload="none"/u);
  assert.match(lesson, /<track\b[^>]*kind="captions"/u);
  assert.doesNotMatch(lesson, /autoplay|<iframe/u);
});

await test("the publication list rejects malformed, duplicate or unsafe entries", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-list-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const publication = join(root, "publication.json");
  for (const malformed of [null, [], {}, { media: [] }, { posts: [] }]) {
    await writeFile(publication, JSON.stringify(malformed));
    await assert.rejects(readPublication(root), /publication manifest/u);
  }
  for (const invalid of [
    { posts: ["double", "double"] },
    { posts: [7] },
    { media: "intro.mp4" },
    { media: ["intro.mp4", "intro.mp4"] },
    { posts: ["index"] },
    { posts: ["../private"] },
    { media: ["../private.mp4"] },
    { media: ["draft.html"] },
  ]) {
    await writeFile(publication, JSON.stringify({ posts: [], media: [], ...invalid }));
    await assert.rejects(publishPages(root, root), /publication entry/u);
  }
});

await test("every CSS import and font is in the nested static export", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-styles-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "subdirectory");
  await exportSite(output);
  const files = await readdir(output, { recursive: true });
  const missing: string[] = [];
  for (const name of files.filter((entry) => entry.endsWith(".css"))) {
    const css = await readFile(join(output, name), "utf8");
    for (const [, path] of css.matchAll(/(?:@import\s+|url\(\s*)["']?([^\s)"']+)/gu)) {
      assert.ok(path);
      const file = join(dirname(name), path);
      if (!files.includes(file)) missing.push(file);
    }
  }
  assert.deepEqual(missing, []);
});

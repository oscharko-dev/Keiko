import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { publishPages, exportSite } from "./export.js";

test("the public site contains every linked local page and fragment, with no draft or avatar payload", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "keiko-pages-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = join(root, "public");
  await exportSite(output);
  const files = await readdir(output, { recursive: true });
  assert.deepEqual(
    files.filter((name) =>
      /avatars|templates|[.]test[.]|publication[.]json|[.](?:gif|png|jpeg)$/u.test(name),
    ),
    [],
  );
  const pages = files.filter((name) => name.endsWith(".html"));
  const blog = await readFile(join(output, "blog.html"), "utf8");
  for (const name of pages) {
    const text = await readFile(join(output, name), "utf8");
    if (!["blog.html", "index.html", "docs.html"].includes(name))
      assert.ok(blog.includes('href="' + name + '"'), name);
    for (const [, url] of text.matchAll(/(?:href|src|poster)="([^"]+)"/gu)) {
      if (url.startsWith("https://")) continue;
      const [path, id] = url.split("#");
      const target = (path || name).replace(/^\.\//u, "");
      assert.ok(files.includes(target.replaceAll("/", sep)), url);
      if (id)
        assert.ok((await readFile(join(output, target), "utf8")).includes('id="' + id + '"'), url);
    }
  }
});

test("video lessons ship only the listed recording, local poster and timed captions", async (t) => {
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
  for (const invalid of [
    { posts: ["index"] },
    { posts: ["../private"] },
    { media: ["../private.mp4"] },
    { media: ["draft.html"] },
  ]) {
    await writeFile(publication, JSON.stringify({ posts: [], media: [], ...invalid }));
    await assert.rejects(publishPages(root, output), /publication entry/u);
  }
});

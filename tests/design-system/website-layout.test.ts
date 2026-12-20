// @vitest-environment jsdom
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { publishPages, readPublication, renderPage } from "../../site/export.js";
import { checkProperty } from "../support/property-testing.js";

const root = resolve(import.meta.dirname, "../../site");

it("keeps the common assets, masthead and footer out of individual page sources", async () => {
  const { posts } = await readPublication(root);
  for (const slug of ["index", "docs", "blog", ...posts]) {
    const source = await readFile(join(root, slug + ".html"), "utf8");
    const page = new DOMParser().parseFromString(source, "text/html");
    expect(page.querySelector("script, body > header, body > footer"), slug).toBeNull();
  }
});

it("publishes the correct static navigation and scripts for each page", async ({
  onTestFinished,
}) => {
  const output = await mkdtemp(join(tmpdir(), "keiko-layout-"));
  onTestFinished(() => rm(output, { recursive: true, force: true }));
  await publishPages(root, output);
  const { posts } = await readPublication(root);
  const shared = ["theme.js", "./design-system/lift-glyphs.js"];
  const pages = [
    { slug: "index", current: [], scripts: [...shared, "demos.js"] },
    { slug: "docs", current: ["docs.html:page"], scripts: [...shared, "guide.js"] },
    { slug: "blog", current: ["blog.html:page"], scripts: [...shared, "guide.js"] },
    ...posts.map((slug) => ({ slug, current: ["blog.html:location"], scripts: shared })),
  ];
  for (const { slug, current, scripts } of pages) {
    const html = await readFile(join(output, slug + ".html"), "utf8");
    const page = new DOMParser().parseFromString(html, "text/html");
    expect(html, slug).not.toContain("<!-- site:");
    expect(
      Array.from(page.scripts, (script) => script.getAttribute("src")),
      slug,
    ).toEqual(scripts);
    expect(page.querySelectorAll('link[href="library.css"]'), slug).toHaveLength(
      slug === "index" ? 0 : 1,
    );
    expect(page.querySelectorAll("body > header.mast"), slug).toHaveLength(1);
    expect(page.querySelectorAll("body > footer"), slug).toHaveLength(1);
    expect(page.querySelector("a.skip")?.getAttribute("href"), slug).toBe("#main");
    expect(page.querySelector("footer .brand")?.getAttribute("href"), slug).toBe("#top");
    const home = slug === "index" ? "" : "index.html";
    expect(page.querySelector(".mast .brand")?.getAttribute("href"), slug).toBe(home + "#top");
    const links = Array.from(page.querySelectorAll(".sections a"), (a) => a.getAttribute("href"));
    expect(links, slug).toEqual(
      ["#pods", "#chat", "#coding", "#enterprise"].map((id) => home + id),
    );
    const active = Array.from(page.querySelectorAll(".tools [aria-current]"), (a) =>
      [a.getAttribute("href"), a.getAttribute("aria-current")].join(":"),
    );
    expect(active, slug).toEqual(current);
  }
});

it("keeps fragments intact and rejects missing, repeated or unknown slots", async () => {
  const fragment = await readFile(join(root, "templates/video.html"), "utf8");
  expect(renderPage("lesson", fragment)).toBe(fragment);
  const source = await readFile(join(root, "blog.html"), "utf8");
  expect(() => renderPage("blog", source + "<!-- site:footer -->")).toThrow("extra layout slot");
  await checkProperty({
    name: "Changing any single layout slot prevents publishing a partial page",
    generate: (random) => {
      const marker = "<!-- site:" + random.pick(["head", "mast", "footer"]) + " -->";
      return { marker, replacement: random.pick(["", marker.repeat(2), "<!-- site:other -->"]) };
    },
    property: ({ marker, replacement }) => {
      const broken = source.replace(marker, replacement);
      expect(() => renderPage("blog", broken)).toThrow();
    },
  });
});

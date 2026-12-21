import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  buildHandbookPackage,
  HANDBOOK_PACKAGE_NAME,
  printHandbook,
} from "../build-handbook-package.mjs";
import { handbookHtml } from "../lib/handbook-page.mjs";
import { loadHandbook } from "../lib/handbook-sources.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const rootManifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
const FIGURE_SIZE = { width: 960, height: 640 };

// A small handbook of the shape loadHandbook returns. The packer is tested with it, so a change to a
// guide or a window never turns an ordinary pull request red here.
function edition(locale) {
  return {
    locale,
    chapters: [
      {
        topic: "demo",
        title: `Title <${locale}>`,
        summary: "Summary & more",
        lead: "Lead",
        steps: [
          {
            title: 'First "step"',
            body: "Body",
            figure: { path: `${locale}/demo-step1.png`, ...FIGURE_SIZE },
          },
          { title: "Second step", body: "Body" },
        ],
        noteLabel: "Good to know.",
        note: "Note",
      },
    ],
  };
}
const HANDBOOK = [edition("en"), edition("de")];

/** The bytes the packer reads from a picture: the PNG signature and the size in its first chunk. */
function pngHeader({ width, height }) {
  const image = Buffer.alloc(33);
  image.write("89504e470d0a1a0a", 0, "hex");
  image.writeUInt32BE(width, 16);
  image.writeUInt32BE(height, 20);
  return image;
}

let directory;
let pictures;
let destination;

async function writePicture(path, size = FIGURE_SIZE) {
  await mkdir(dirname(join(pictures, path)), { recursive: true });
  await writeFile(join(pictures, path), pngHeader(size));
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "keiko-handbook-test-"));
  pictures = join(directory, "pictures");
  destination = join(directory, "out");
  await writePicture("en/demo-step1.png");
  await writePicture("de/demo-step1.png");
  await writeFile(join(pictures, "keiko-version.txt"), `${rootManifest.version}\n`);
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

const printStub = vi.fn((_page, target) => writeFile(target, "%PDF-stub"));

function build() {
  return buildHandbookPackage({ destination, pictures, handbook: HANDBOOK, print: printStub });
}

function tar(args) {
  return execFileSync(resolveHostExecutable("tar"), args, { cwd: destination, encoding: "utf8" });
}

describe("the packed handbook package", () => {
  it("contains only the expected files", async () => {
    // An undeclared picture beside the declared ones must not reach the package.
    await writePicture("en/undeclared.png");
    const { filename } = await build();
    const packed = tar(["-tf", filename]).trim().split(/\r?\n/u).sort();
    expect(packed).toEqual(
      [
        "LICENSE",
        "NOTICE",
        "README.md",
        "TRADEMARKS.md",
        "assets/OFL.txt",
        "assets/handbook.css",
        "assets/jetbrains-mono-latin-wght-normal.woff2",
        "assets/keiko-logo.svg",
        "assets/keiko-tokens.css",
        "de/index.html",
        "de/keiko-handbook.pdf",
        "en/index.html",
        "en/keiko-handbook.pdf",
        "images/de/demo-step1.png",
        "images/en/demo-step1.png",
        "package.json",
      ]
        .map((path) => `package/${path}`)
        .sort(),
    );
    expect(await readdir(destination)).toEqual([filename]);
  });

  it("has no install script, no dependency and nothing to run", async () => {
    const { filename } = await build();
    const manifest = JSON.parse(tar(["-xOf", filename, "package/package.json"]));
    expect(manifest).toMatchObject({
      name: HANDBOOK_PACKAGE_NAME,
      version: rootManifest.version,
    });
    expect(Object.keys(manifest).sort()).toEqual([
      "description",
      "files",
      "license",
      "name",
      "publishConfig",
      "repository",
      "version",
    ]);
  });
});

describe("the handbook pictures", () => {
  it("are refused when they show another Keiko version", async () => {
    await writeFile(join(pictures, "keiko-version.txt"), "0.0.1\n");
    await expect(build()).rejects.toThrow("The handbook pictures show Keiko 0.0.1, not");
  });

  it("are required", async () => {
    await rm(join(pictures, "keiko-version.txt"));
    await expect(build()).rejects.toThrow("Run `npm run generate:help-screenshots` first.");
  });

  it("are refused when one is missing, leaving no package behind", async () => {
    await rm(join(pictures, "de/demo-step1.png"));
    await expect(build()).rejects.toThrow("The handbook picture de/demo-step1.png is missing.");
    expect(await readdir(destination)).toEqual([]);
  });

  it("are refused when one has another size or is no PNG", async () => {
    await writePicture("en/demo-step1.png", { width: 1, height: 640 });
    await expect(build()).rejects.toThrow("en/demo-step1.png is no PNG of its size");
    await writeFile(join(pictures, "en/demo-step1.png"), "text");
    await expect(build()).rejects.toThrow("en/demo-step1.png is no PNG of its size");
  });
});

describe("the handbook page", () => {
  const html = handbookHtml(HANDBOOK[1], "9.8.7");

  it("names the Keiko version on the cover and on the first page", () => {
    const [cover, content] = html.split("</header>");
    expect(cover.split("<body>")[1]).toContain("Für Keiko 9.8.7");
    expect(content).toContain("Keiko-Handbuch · Für Keiko 9.8.7");
  });

  it("escapes the texts", () => {
    expect(html).toContain("Title &lt;de&gt;");
    expect(html).toContain("Summary &amp; more");
    expect(html).toContain('alt="Title &lt;de&gt;: First &quot;step&quot;"');
  });

  it("names no script and no external address", async () => {
    const styles = await readFile(join(root, "scripts/handbook/handbook.css"), "utf8");
    expect(html).not.toMatch(/<script|\son\w+=/iu);
    expect(`${html}${styles}`).not.toMatch(/(?:https?:)?\/\/[a-z]/iu);
  });

  it("refuses a language without labels", () => {
    expect(() => handbookHtml(edition("fr"), "1.0.0")).toThrow("no labels for fr");
  });
});

describe("the handbook PDF", () => {
  // Stands in for Chromium: unit tests run where no browser is installed.
  function engineLoading(failedUrls) {
    const tab = {
      on: (_event, listener) => {
        tab.fail = listener;
      },
      goto: () => {
        for (const url of failedUrls) tab.fail({ url: () => url });
        return Promise.resolve();
      },
      evaluate: () => Promise.resolve(),
      pdf: vi.fn(() => Promise.resolve()),
    };
    const browser = {
      newContext: vi.fn(() => Promise.resolve({ newPage: () => Promise.resolve(tab) })),
      close: vi.fn(() => Promise.resolve()),
    };
    return { tab, browser, launch: () => Promise.resolve(browser) };
  }

  it("is printed offline and with bookmarks", async () => {
    const engine = engineLoading([]);
    await printHandbook(join(directory, "index.html"), "out.pdf", engine);
    expect(engine.browser.newContext).toHaveBeenCalledWith({ offline: true });
    expect(engine.tab.pdf.mock.calls[0][0]).toMatchObject({ path: "out.pdf", outline: true });
    expect(engine.browser.close).toHaveBeenCalledOnce();
  });

  it("is not written when the page could not load a file", async () => {
    const engine = engineLoading(["https://example.test/a.png"]);
    await expect(printHandbook(join(directory, "index.html"), "out.pdf", engine)).rejects.toThrow(
      "could not load https://example.test/a.png",
    );
    expect(engine.tab.pdf).not.toHaveBeenCalled();
    expect(engine.browser.close).toHaveBeenCalledOnce();
  });
});

describe("the handbook sources", () => {
  it("are the shipped guides themselves, one chapter per guide and language", async () => {
    const [handbook, english, german] = await Promise.all([
      loadHandbook(root),
      readFile(join(root, "packages/keiko-ui/src/lib/i18n-messages.optional.en.ts"), "utf8"),
      readFile(join(root, "packages/keiko-ui/src/lib/i18n-messages.optional.de.ts"), "utf8"),
    ]);
    expect(handbook.map(({ locale }) => locale)).toEqual(["en", "de"]);
    for (const [index, catalog] of [english, german].entries()) {
      const { chapters } = handbook[index];
      expect(chapters.length).toBeGreaterThan(0);
      for (const { topic, title } of chapters)
        expect(catalog).toContain(`"help.topic.${topic}.title": ${JSON.stringify(title)}`);
    }
  });
});

describe("the handbook stays out of ordinary pull requests", () => {
  const COMMAND = /package:handbook|build-handbook-package|generate:help-screenshots/u;

  it("is built by one workflow, which only a person starts", async () => {
    const folder = join(root, ".github/workflows");
    const names = await readdir(folder);
    const sources = await Promise.all(
      names.map(async (name) => [name, await readFile(join(folder, name), "utf8")]),
    );
    const building = sources.filter(([, source]) => COMMAND.test(source));
    expect(building.map(([name]) => name)).toEqual(["handbook.yml"]);
    const workflow = parse(building[0][1]);
    expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
    expect(workflow.permissions).toEqual({});
    expect(building[0][1]).not.toMatch(/npm publish|id-token|secrets\./u);
  });

  it("is part of no other npm script", () => {
    const scripts = Object.entries(rootManifest.scripts).filter(([, line]) => COMMAND.test(line));
    expect(scripts.map(([name]) => name)).toEqual(["package:handbook"]);
  });
});

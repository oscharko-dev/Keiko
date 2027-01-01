import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { nextLink, updateNextLink, withNextLink } from "../update-readme-next-link.mjs";

const readmeFor = (version) =>
  `a <!-- next-release -->${nextLink(version)}<!-- /next-release --> b`;
const roots = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(version) {
  const root = mkdtempSync(join(tmpdir(), "readme-next-"));
  roots.push(root);
  const path = join(root, "README.md");
  writeFileSync(path, readmeFor(version));
  return path;
}

const answers = (version, release) => (command) =>
  command === "npm" ? `${version}\n` : JSON.stringify(release);

describe("README link to the next release", () => {
  it("keeps exactly one block with a release link in the README", () => {
    const readme = readFileSync(resolve(import.meta.dirname, "../../README.md"), "utf8");
    const current = /releases\/tag\/v(\d+\.\d+\.\d+)"><strong>Download Next/u.exec(readme)?.[1];
    expect(withNextLink(readme, current ?? "")).toBe(readme);
  });

  it("moves the link once the new next release is public with downloads", () => {
    const path = fixture("1.14.0");
    const run = answers("1.15.0", { draft: false, assets: [{}] });
    expect(updateNextLink({ path, run })).toEqual({ version: "1.15.0", changed: true });
    expect(readFileSync(path, "utf8")).toBe(readmeFor("1.15.0"));
    expect(updateNextLink({ path, run })).toEqual({ version: "1.15.0", changed: false });
  });

  it.each([
    ["a draft", { draft: true, assets: [{}] }],
    ["a release without downloads", { draft: false, assets: [] }],
  ])("leaves the link alone for %s", (_, release) => {
    const path = fixture("1.14.0");
    expect(() => updateNextLink({ path, run: answers("1.15.0", release) })).toThrow(
      "the link stays as it is",
    );
    expect(readFileSync(path, "utf8")).toBe(readmeFor("1.14.0"));
  });

  it("refuses a missing block and a version that is no release", () => {
    expect(() => withNextLink("no block", "1.15.0")).toThrow("exactly one");
    expect(() => withNextLink(readmeFor("1.14.0"), "1.15.0-beta.1")).toThrow("not a stable");
    expect(() => withNextLink(readmeFor("1.14.0"), "")).toThrow("not a stable");
  });
});

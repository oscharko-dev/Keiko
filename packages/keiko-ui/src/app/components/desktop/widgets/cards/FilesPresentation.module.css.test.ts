import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(import.meta.dirname, "FilesPresentation.module.css"), "utf8");

describe("Files toolbar", () => {
  // globals.css hides `.files-refresh` until the window is hovered; the module lifts that.
  it("is visible at rest, outside every media query (FU-1222-02.20)", () => {
    expect(css).toMatch(/^\.cmpTool\.cmpTool \{\n {2}opacity: 1;\n\}/mu);
  });
});

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = resolve(import.meta.dirname, "..", "..");
const workflows = [
  ".github/workflows/e2e-extended.yml",
  ".github/workflows/portable-assets.yml",
  ".github/workflows/npm-qualification.yml",
  ".github/workflows/release.yml",
];

describe("workflow package installation security", () => {
  it.each(workflows)("disables implicit lifecycle scripts in %s", (workflow) => {
    const source = readFileSync(resolve(repoRoot, workflow), "utf8");
    const installCommands = source
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.startsWith("run: npm ci"));
    expect(installCommands.length).toBeGreaterThan(0);
    expect(installCommands.every((line) => line === "run: npm ci --ignore-scripts")).toBe(true);
  });

  it.each([
    [".github/workflows/e2e-extended.yml", "run: node scripts/install-playwright.mjs chromium"],
    [
      ".github/workflows/coding-workbench-customer-shape.yml",
      "run: node node_modules/playwright/cli.js install --with-deps chromium",
    ],
  ])(
    "invokes the locked Playwright CLI without on-demand npx installation in %s",
    (workflow, command) => {
      const source = readFileSync(resolve(repoRoot, workflow), "utf8");
      expect(source).not.toMatch(/^\s*run:\s+npx\b/mu);
      expect(source).toContain(command);
    },
  );

  it("installs through the locked Playwright CLI in the bounded installer too", () => {
    const source = readFileSync(resolve(repoRoot, "scripts/install-playwright.mjs"), "utf8");

    expect(source).toContain('resolve("node_modules/playwright/cli.js")');
    expect(source).not.toContain("npx");
  });
});

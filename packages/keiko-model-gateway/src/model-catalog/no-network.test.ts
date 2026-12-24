// The catalogue ships with the product and Keiko never downloads it (#4978, #4980). This test proves
// both halves: no product source names a models.dev address except the snapshot's provenance, and
// the lookups work while every network request would throw.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

const REPO_ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const SNAPSHOT = [
  "packages",
  "keiko-model-gateway",
  "src",
  "model-catalog",
  "snapshot.generated.ts",
];
const SOURCE_FILE = /\.(?:[cm]?[jt]s|tsx|jsx)$/u;
const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const SKIPPED_DIRECTORIES = new Set(["node_modules", "dist", "__tests__", "__fixtures__"]);
// An address, not the project's name in prose: `//models.dev` or `models.dev/`.
const MODELS_DEV_ADDRESS = /\/\/models\.dev|models\.dev\//iu;

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return SKIPPED_DIRECTORIES.has(entry.name) ? [] : sourceFiles(path);
    return entry.isFile() && SOURCE_FILE.test(entry.name) && !TEST_FILE.test(entry.name)
      ? [path]
      : [];
  });
}

function productSourceRoots(): string[] {
  const packages = readdirSync(join(REPO_ROOT, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(REPO_ROOT, "packages", entry.name, "src"));
  return [join(REPO_ROOT, "src"), ...packages].filter((root) => existsSync(root));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("model catalogue without network", () => {
  it("leaves the models.dev address to the snapshot's provenance alone", () => {
    const files = productSourceRoots().flatMap(sourceFiles);
    expect(files.length).toBeGreaterThan(100);
    const offenders = files
      .filter((file) => MODELS_DEV_ADDRESS.test(readFileSync(file, "utf8")))
      .map((file) => relative(REPO_ROOT, file).split(sep).join("/"));
    expect(offenders).toEqual([SNAPSHOT.join("/")]);
  });

  it("loads and answers every lookup while each network request would throw", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("the model catalogue must not use the network");
    });
    vi.stubGlobal("fetch", fetchSpy);
    vi.resetModules();
    const catalog = await import("./index.js");
    for (const provider of ["anthropic", "deepseek", "google", "openai"] as const) {
      for (const model of catalog.listCatalogModels(provider)) {
        expect(catalog.lookupCatalogModel(provider, model.id)).toBe(model);
        catalog.catalogSpendLimitPricing(model);
      }
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

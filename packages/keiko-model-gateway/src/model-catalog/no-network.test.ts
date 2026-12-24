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
// The host in any written form (a URL, a bare host string, a subdomain), but not the project's name
// in prose, which follows a space.
const MODELS_DEV_ADDRESS = /["'`/.@]models\.dev\b/iu;
// Quoted identifiers that only look like a host: OpenCode's service id, which Keiko refuses because
// it leaves the machine (#3905).
const NOT_AN_ADDRESS = ['"opencode.models.dev"'];
// What the catalogue's own sources may import: each other, and types from the contracts package.
const ALLOWED_CATALOG_IMPORT = /^(?:\.\/[a-z.-]+\.js|@oscharko-dev\/keiko-contracts)$/u;
const IMPORT_SPECIFIER = /\b(?:from|import)\s*\(?\s*["']([^"']+)["']/gu;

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
      .filter((file) => {
        const text = NOT_AN_ADDRESS.reduce(
          (rest, identifier) => rest.replaceAll(identifier, ""),
          readFileSync(file, "utf8"),
        );
        return MODELS_DEV_ADDRESS.test(text);
      })
      .map((file) => relative(REPO_ROOT, file).split(sep).join("/"));
    expect(offenders).toEqual([SNAPSHOT.join("/")]);
  });

  it("lets the catalogue's sources import nothing but each other and contract types", () => {
    const folder = join(REPO_ROOT, ...SNAPSHOT.slice(0, -1));
    const files = sourceFiles(folder);
    expect(files.length).toBeGreaterThanOrEqual(4);
    const imports = files.flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(IMPORT_SPECIFIER)].map((match) => match[1]),
    );
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.filter((specifier) => !ALLOWED_CATALOG_IMPORT.test(specifier ?? ""))).toEqual(
      [],
    );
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

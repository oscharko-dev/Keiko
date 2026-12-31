import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  buildPackages,
  cleanPackageOutputs,
  findEmptyPackageBuildOutputs,
} from "../build-packages.mjs";

const roots = [];

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "keiko-build-packages-"));
  const output = join(root, "packages", "fixture", "dist", "index.js");
  mkdirSync(join(root, "packages", "fixture", "dist"), { recursive: true });
  roots.push(root);
  return { root, output };
}

function writeSolution(root, names) {
  const references = names.map((name) => {
    mkdirSync(join(root, "packages", name), { recursive: true });
    const path = `./packages/${name}/tsconfig.json`;
    writeFileSync(join(root, path), JSON.stringify({ compilerOptions: { outDir: "dist" } }));
    return { path };
  });
  writeFileSync(join(root, "tsconfig.packages.json"), JSON.stringify({ references }));
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("native TypeScript package build", () => {
  it("returns no empty outputs when the repository has no packages directory", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-build-packages-empty-"));
    roots.push(root);

    expect(findEmptyPackageBuildOutputs(root)).toEqual([]);
  });

  it("reports zero-byte outputs with repository-relative paths", () => {
    const { root, output } = fixture();
    writeFileSync(output, "");

    expect(findEmptyPackageBuildOutputs(root)).toEqual(["packages/fixture/dist/index.js"]);
  });

  it("accepts an explicitly governed legitimately empty output", () => {
    const { root, output } = fixture();
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(output, "");
    writeFileSync(
      join(root, "scripts", "empty-build-output-allowlist.json"),
      '["packages/fixture/dist/index.js"]\n',
    );

    expect(findEmptyPackageBuildOutputs(root)).toEqual([]);
  });

  it("rejects allowlist entries outside package build outputs", () => {
    const { root } = fixture();
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "empty-build-output-allowlist.json"), '["../secret"]\n');

    expect(() => findEmptyPackageBuildOutputs(root)).toThrow("Invalid empty build-output");
  });

  it("rejects a non-array empty-output allowlist fail-closed", () => {
    const { root } = fixture();
    mkdirSync(join(root, "scripts"), { recursive: true });
    writeFileSync(join(root, "scripts", "empty-build-output-allowlist.json"), "{}\n");

    expect(() => findEmptyPackageBuildOutputs(root)).toThrow(
      "Empty build-output allowlist must be an array",
    );
  });

  it("rejects malformed empty-output allowlist entries fail-closed", () => {
    const { root } = fixture();
    mkdirSync(join(root, "scripts"), { recursive: true });
    const allowlist = [
      "packages/fixture/dist/../index.js",
      "packages/fixture/dist/index.js",
      "packages/fixture/dist/index.js",
      "packages/fixture/dist//index.js",
      "packages\\fixture\\dist\\index.js",
      42,
    ];
    writeFileSync(
      join(root, "scripts", "empty-build-output-allowlist.json"),
      `${JSON.stringify(allowlist)}\n`,
    );

    expect(() => findEmptyPackageBuildOutputs(root)).toThrow("Invalid empty build-output");
  });

  it("orders empty output reports by deterministic code-unit order", () => {
    const { root, output } = fixture();
    const upper = join(root, "packages", "fixture", "dist", "B.js");
    const lower = join(root, "packages", "fixture", "dist", "a.js");
    writeFileSync(output, "");
    writeFileSync(lower, "");
    writeFileSync(upper, "");

    expect(findEmptyPackageBuildOutputs(root)).toEqual([
      "packages/fixture/dist/B.js",
      "packages/fixture/dist/a.js",
      "packages/fixture/dist/index.js",
    ]);
  });

  it("preserves dist when the project emits elsewhere", () => {
    const { root, output } = fixture();
    writeSolution(root, ["fixture"]);
    writeFileSync(
      join(root, "packages", "fixture", "tsconfig.json"),
      JSON.stringify({ compilerOptions: { outDir: "out" } }),
    );
    writeFileSync(output, "keep");

    expect(() => cleanPackageOutputs(root)).toThrow("Unexpected package output");
    expect(existsSync(output)).toBe(true);
  });

  it("keeps existing outputs when the caller compiles only a subset", () => {
    const { root, output } = fixture();
    writeSolution(root, ["fixture"]);
    writeFileSync(output, "export {};\n");
    buildPackages({ root, runCompiler: () => ({ status: 0 }) });
    expect(existsSync(output)).toBe(true);
  });

  it("removes obsolete emits only from the projects in the forced build", () => {
    const { root } = fixture();
    writeSolution(root, ["fixture"]);
    const stale = join(root, "packages", "fixture", "dist", "removed.d.ts");
    writeFileSync(stale, "export {};\n");
    const other = join(root, "packages", "other", "dist");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "keep.js"), "export {};\n");

    cleanPackageOutputs(root);

    expect(existsSync(stale)).toBe(false);
    expect(existsSync(join(root, "packages", "fixture", "dist"))).toBe(false);
    expect(existsSync(join(other, "keep.js"))).toBe(true);
  });

  it.each(["link", "file"])("rejects a %s before deleting any project output", (kind) => {
    const { root, output } = fixture();
    writeSolution(root, ["fixture", "second"]);
    writeFileSync(output, "export {};\n");
    const dist = join(root, "packages", "second", "dist");
    if (kind === "link") symlinkSync(join(root, "packages", "fixture", "dist"), dist, "junction");
    else writeFileSync(dist, "keep");

    expect(() => cleanPackageOutputs(root)).toThrow("Invalid package build directory");
    expect(existsSync(output)).toBe(true);
    expect(existsSync(dist)).toBe(true);
  });

  it("retries a successful compiler process that emits an empty file", () => {
    const { root, output } = fixture();
    let attempts = 0;

    buildPackages({
      root,
      runCompiler: () => {
        attempts += 1;
        writeFileSync(output, attempts === 1 ? "" : "export {};\n");
        return { status: 0 };
      },
    });

    expect(attempts).toBe(2);
  });

  it("fails closed after repeated empty output", () => {
    const { root, output } = fixture();

    expect(() =>
      buildPackages({
        root,
        runCompiler: () => {
          writeFileSync(output, "");
          return { status: 0 };
        },
      }),
    ).toThrow("packages/fixture/dist/index.js");
  });

  it("propagates compiler spawn errors without retrying", () => {
    const { root } = fixture();
    const failure = new Error("compiler unavailable");
    let attempts = 0;

    expect(() =>
      buildPackages({
        root,
        runCompiler: () => {
          attempts += 1;
          return { error: failure };
        },
      }),
    ).toThrow(failure);
    expect(attempts).toBe(1);
  });

  it("fails closed on a non-zero compiler exit before inspecting stale outputs", () => {
    const { root, output } = fixture();
    writeFileSync(output, "");

    expect(() =>
      buildPackages({
        root,
        runCompiler: () => ({ status: 2 }),
      }),
    ).toThrow("Native TypeScript package build exited with 2");
  });
});

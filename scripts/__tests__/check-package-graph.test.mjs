import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import { checkWorkspacePackageGraph } from "../check-package-graph.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeRoot(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJson(root, relative, value) {
  const absolute = join(root, relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function writePackage(root, name, dependencyNames = []) {
  writeJson(root, `packages/${name}/package.json`, {
    name: `@oscharko-dev/${name}`,
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        import: "./dist/index.js",
      },
    },
    dependencies: Object.fromEntries(
      dependencyNames.map((dependencyName) => [dependencyName, "*"]),
    ),
  });
  writeJson(root, `packages/${name}/tsconfig.json`, {
    compilerOptions: { rootDir: "src" },
    include: ["src"],
    references: dependencyNames.map((dependencyName) => ({
      path: `../${dependencyName.slice("@oscharko-dev/".length)}/tsconfig.json`,
    })),
  });
}

function writeCleanRoot(root) {
  writeJson(root, "package.json", {
    name: "synthetic-root",
    private: true,
    workspaces: ["packages/*"],
    scripts: {
      "build:packages": "npm run check:typescript-toolchain && node scripts/build-packages.mjs",
      typecheck:
        "npm run build:packages && npm run check:package-graph && node node_modules/@typescript/native/bin/tsc -p tsconfig.json --noEmit && node node_modules/@typescript/native/bin/tsc -p site/tsconfig.json --noEmit",
    },
  });
  writeJson(root, "tsconfig.packages.json", {
    files: [],
    references: [
      { path: "./packages/keiko-contracts/tsconfig.json" },
      { path: "./packages/keiko-security/tsconfig.json" },
    ],
  });
  writePackage(root, "keiko-contracts");
  writePackage(root, "keiko-security", ["@oscharko-dev/keiko-contracts"]);
}

function writeDriftedRoot(root) {
  writeCleanRoot(root);
  writeJson(root, "tsconfig.packages.json", {
    files: [],
    references: [{ path: "./packages/keiko-contracts" }],
  });
  writeJson(root, "packages/keiko-security/package.json", {
    name: "@oscharko-dev/keiko-security",
    main: "./dist/packages/keiko-security/src/index.js",
    types: "./dist/packages/keiko-security/src/index.d.ts",
    exports: {
      ".": {
        types: "./dist/packages/keiko-security/src/index.d.ts",
        import: "./dist/packages/keiko-security/src/index.js",
      },
    },
    dependencies: {
      "@oscharko-dev/keiko-harness": "*",
    },
  });
  writeJson(root, "packages/keiko-security/tsconfig.json", {
    compilerOptions: { rootDir: "../.." },
    include: ["src", "../../src/sdk/**/*.ts"],
    references: [],
  });
}

describe("checkWorkspacePackageGraph", () => {
  let root;

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("rejects a root check that silently omits the public site project", async () => {
    root = makeRoot("pkg-graph-site-");
    writeCleanRoot(root);
    const path = join(root, "package.json");
    const manifest = JSON.parse(readFileSync(path, "utf8"));
    manifest.scripts.typecheck = manifest.scripts.typecheck.split(" && ").slice(0, -1).join(" && ");
    writeJson(root, "package.json", manifest);

    expect(await checkWorkspacePackageGraph(root)).toEqual([
      expect.stringContaining("-p site/tsconfig.json --noEmit"),
    ]);
  });

  it("passes on the live repository", async () => {
    await expect(checkWorkspacePackageGraph(REPO_ROOT)).resolves.toEqual([]);
  });

  it("detects drift in solution refs, package refs, and dist/packages exports", async () => {
    root = makeRoot("pkg-graph-");
    writeDriftedRoot(root);

    const failures = await checkWorkspacePackageGraph(root);
    expect(failures).toEqual(
      expect.arrayContaining([
        expect.stringContaining("tsconfig.packages.json references"),
        expect.stringContaining("@oscharko-dev/keiko-security: tsconfig references"),
        expect.stringContaining(
          "@oscharko-dev/keiko-security: workspace dependencies @oscharko-dev/keiko-harness",
        ),
        expect.stringContaining(
          '@oscharko-dev/keiko-security: compilerOptions.rootDir must be "src"',
        ),
        expect.stringContaining(
          "@oscharko-dev/keiko-security: tsconfig include still contains a root-relative path",
        ),
        expect.stringContaining(
          "@oscharko-dev/keiko-security: manifest still points at dist/packages/... output",
        ),
      ]),
    );
  });

  it("rejects malformed, boundary, and escaped package project references", async () => {
    root = makeRoot("pkg-graph-refs-");
    writeCleanRoot(root);
    writeJson(root, "packages/keiko-security/tsconfig.json", {
      compilerOptions: { rootDir: "src" },
      include: ["src"],
      references: [
        { path: "../../../outside/keiko-contracts/tsconfig.json" },
        { path: "../../keiko-contracts/tsconfig.json" },
        { path: "" },
        {},
      ],
    });

    const failures = await checkWorkspacePackageGraph(root);

    expect(failures).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          '@oscharko-dev/keiko-security: tsconfig reference "../../../outside/keiko-contracts/tsconfig.json" must resolve to a known workspace package tsconfig.json',
        ),
        expect.stringContaining(
          '@oscharko-dev/keiko-security: tsconfig reference "../../keiko-contracts/tsconfig.json" must resolve to a known workspace package tsconfig.json',
        ),
        expect.stringContaining(
          "@oscharko-dev/keiko-security: tsconfig reference must specify a non-empty string path",
        ),
      ]),
    );
    expect(
      failures.filter((failure) =>
        failure.includes("tsconfig reference must specify a non-empty string path"),
      ),
    ).toHaveLength(2);
  });

  it("guards keiko-ui workspace dependencies without requiring package project references", async () => {
    root = makeRoot("pkg-graph-ui-");
    writeCleanRoot(root);
    writeJson(root, "packages/keiko-ui/package.json", {
      name: "@oscharko-dev/keiko-ui",
      private: true,
      dependencies: {
        "@oscharko-dev/keiko-contracts": "*",
        "@oscharko-dev/keiko-editor": "*",
        "@oscharko-dev/keiko-harness": "*",
      },
    });

    const failures = await checkWorkspacePackageGraph(root);

    expect(failures).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          "@oscharko-dev/keiko-ui: workspace dependencies @oscharko-dev/keiko-harness",
        ),
      ]),
    );
    expect(failures).not.toEqual(
      expect.arrayContaining([
        expect.stringContaining("@oscharko-dev/keiko-ui: tsconfig references"),
        expect.stringContaining("@oscharko-dev/keiko-ui: compilerOptions.rootDir"),
      ]),
    );
  });
});

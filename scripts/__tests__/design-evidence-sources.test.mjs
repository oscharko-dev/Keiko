import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, relative, resolve, sep } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import paths from "../../docs/design-system/evidence/1300/source-inputs.json" with { type: "json" };
import {
  PRODUCER_ROOT_PACKAGES,
  designEvidenceSourceHashes,
  renderClosureProjection,
  uiManifestProjection,
} from "../lib/design-evidence-sources.mjs";

// Minimal manifests for the two projected inputs: the UI workspace, one runtime dependency with a
// nested transitive dependency, an optional platform binary that is absent, and the producers'
// root packages.
const lock = (overrides = {}) => ({
  name: "@oscharko-dev/keiko",
  version: "1.5.17",
  lockfileVersion: 3,
  packages: {
    "": { name: "@oscharko-dev/keiko", version: "1.5.17", devDependencies: { knip: "^6.0.0" } },
    "packages/keiko-ui": {
      name: "@oscharko-dev/keiko-ui",
      version: "1.5.17",
      dependencies: { "@oscharko-dev/keiko-contracts": "1.5.17", next: "16.0.0" },
      devDependencies: { postcss: "8.5.0" },
    },
    "packages/keiko-contracts": { name: "@oscharko-dev/keiko-contracts", version: "1.5.17" },
    "node_modules/@oscharko-dev/keiko-contracts": {
      resolved: "packages/keiko-contracts",
      link: true,
    },
    "node_modules/next": {
      version: "16.0.0",
      integrity: "sha512-next",
      dependencies: { "styled-jsx": "5.1.0" },
      optionalDependencies: { "@next/swc-win32-x64-msvc": "16.0.0" },
    },
    "node_modules/next/node_modules/styled-jsx": { version: "5.1.0", integrity: "sha512-sj" },
    "node_modules/styled-jsx": { version: "4.0.0", integrity: "sha512-old" },
    "node_modules/knip": { version: "6.0.0", integrity: "sha512-knip" },
    ...Object.fromEntries(
      PRODUCER_ROOT_PACKAGES.map((name) => [
        `node_modules/${name}`,
        { version: "1.0.0", integrity: `sha512-${name}` },
      ]),
    ),
    ...overrides,
  },
});
const uiManifest = (version = "1.5.17") =>
  JSON.stringify({
    name: "@oscharko-dev/keiko-ui",
    version,
    dependencies: { "@oscharko-dev/keiko-contracts": version, next: "16.0.0" },
  });
const MANIFESTS = {
  "package-lock.json": JSON.stringify(lock()),
  "packages/keiko-ui/package.json": uiManifest(),
};
const closure = (value) => renderClosureProjection(JSON.stringify(value));

it("no longer binds the proofs to the root manifest, whose scripts no producer reads", () => {
  expect(paths).not.toContain("package.json");
});

it("ignores Keiko's own release version in the UI manifest and the lockfile", () => {
  expect(uiManifestProjection(uiManifest("1.5.18"))).toBe(uiManifestProjection(uiManifest()));
  const bumped = lock({
    "": { name: "@oscharko-dev/keiko", version: "1.5.18", devDependencies: { knip: "^6.0.0" } },
    "packages/keiko-contracts": { name: "@oscharko-dev/keiko-contracts", version: "1.5.18" },
  });
  bumped.version = "1.5.18";
  bumped.packages["packages/keiko-ui"] = {
    ...bumped.packages["packages/keiko-ui"],
    version: "1.5.18",
    dependencies: { "@oscharko-dev/keiko-contracts": "1.5.18", next: "16.0.0" },
  };
  expect(closure(bumped)).toBe(closure(lock()));
});

it("ignores a dependency outside the render closure", () => {
  expect(
    closure(lock({ "node_modules/knip": { version: "6.1.0", integrity: "sha512-knip2" } })),
  ).toBe(closure(lock()));
});

it("invalidates the proofs when a package the rendering loads moves", () => {
  // The nested copy is the one next resolves; the hoisted 4.0.0 is not in the closure.
  const nested = lock({
    "node_modules/next/node_modules/styled-jsx": { version: "5.1.1", integrity: "sha512-sj2" },
  });
  expect(closure(nested)).not.toBe(closure(lock()));
  const hoisted = lock({ "node_modules/styled-jsx": { version: "4.0.1", integrity: "sha512-x" } });
  expect(closure(hoisted)).toBe(closure(lock()));
  const producer = lock({ "node_modules/axe-core": { version: "1.0.1", integrity: "sha512-a" } });
  expect(closure(producer)).not.toBe(closure(lock()));
  const ui = JSON.stringify({ name: "@oscharko-dev/keiko-ui", dependencies: { next: "16.1.0" } });
  expect(uiManifestProjection(ui)).not.toBe(uiManifestProjection(uiManifest()));
});

it("fails closed when a required package of the closure does not resolve", () => {
  const missing = lock();
  delete missing.packages["node_modules/next/node_modules/styled-jsx"];
  delete missing.packages["node_modules/styled-jsx"];
  expect(() => closure(missing)).toThrow(/requires styled-jsx/u);
  const noProducer = lock();
  delete noProducer.packages["node_modules/playwright"];
  expect(() => closure(noProducer)).toThrow(/playwright is not in package-lock.json/u);
});

it("skips an absent optional peer but fails closed on an absent required peer", () => {
  const withPeers = (meta) =>
    lock({
      "node_modules/next": {
        ...lock().packages["node_modules/next"],
        peerDependencies: { sass: "^1.0.0" },
        ...(meta === undefined ? {} : { peerDependenciesMeta: meta }),
      },
    });
  expect(() => closure(withPeers({ sass: { optional: true } }))).not.toThrow();
  expect(() => closure(withPeers(undefined))).toThrow(/requires sass/u);
});

it("invalidates the proofs when a dependency without integrity moves its source", () => {
  const git = (resolved) =>
    lock({ "node_modules/next/node_modules/styled-jsx": { version: "5.1.0", resolved } });
  expect(closure(git("git+https://example.test/a.git#1"))).not.toBe(
    closure(git("git+https://example.test/a.git#2")),
  );
});

it("binds the committed lockfile to a non-empty closure that names the producers", () => {
  const records = JSON.parse(renderClosureProjection(readFileSync("package-lock.json", "utf8")));
  const closurePaths = records.map((record) => record.path);
  expect(closurePaths).toContain("packages/keiko-ui");
  for (const name of PRODUCER_ROOT_PACKAGES) expect(closurePaths).toContain(`node_modules/${name}`);
  expect(closurePaths).toContain("node_modules/next");
});

it("pins every local static dependency of the shared evidence producers", () => {
  expect(new Set(paths).size).toBe(paths.length);
  for (const file of paths.filter((path) => path.endsWith(".mjs"))) {
    const ast = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    for (const node of ast.statements) {
      if (!(ts.isImportDeclaration(node) || ts.isExportDeclaration(node))) continue;
      const module = node.moduleSpecifier?.text;
      if (module?.startsWith("."))
        expect(paths, file).toContain(
          relative(process.cwd(), resolve(dirname(file), module))
            .split(sep)
            .join("/"),
        );
    }
  }
});
it.each([
  "docs/design-system/evidence/1300/component-fixture-data.json",
  "packages/keiko-contracts/src/bff-wire.ts",
])("invalidates evidence when the capture input %s changes", (fixture) => {
  expect(paths).toContain(fixture);
  const root = mkdtempSync(resolve(tmpdir(), "keiko-source-evidence-"));
  try {
    for (const path of paths) {
      const file = resolve(root, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, MANIFESTS[path] ?? path);
    }
    const before = designEvidenceSourceHashes(root);
    writeFileSync(resolve(root, fixture), "changed owned fixture");
    const after = designEvidenceSourceHashes(root);
    expect(after.filter((row, index) => row.sha256 !== before[index].sha256)).toEqual([
      { path: fixture, sha256: createHash("sha256").update("changed owned fixture").digest("hex") },
    ]);
    expect(after.map((row) => row.path)).toEqual(paths);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

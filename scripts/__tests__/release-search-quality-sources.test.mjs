import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { checkReleaseSearchQuality, defaultIo } from "../check-release-search-quality.mjs";
import {
  productionSource,
  SEARCH_QUALITY_SOURCES,
  searchCommit,
  searchQualityDigest,
} from "../lib/search-quality-sources.mjs";
import { NOT_SEARCH } from "./support/search-quality-not-searched.mjs";

const root = resolve(import.meta.dirname, "../..");
function fixtureWriter(rootDir) {
  return (relative, text) => {
    const file = join(rootDir, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
}

// An inherited GIT_DIR would point the fixture's and the listing's Git at another repository.
function repositoryFreeEnv() {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")),
  );
}

// The gate's own Git calls inherit the environment too: a hook's GIT_DIR must not reach them.
for (const name of Object.keys(process.env))
  if (name.startsWith("GIT_")) vi.stubEnv(name, undefined);

function fixtureGit(cwd) {
  const env = repositoryFreeEnv();
  const git = (...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: "pipe" });
  git("init", "--template=");
  git("config", "core.autocrlf", "false");
  git("config", "core.hooksPath", join(cwd, "empty-hooks"));
  git("config", "user.name", "Search quality fixture");
  git("config", "user.email", "fixture@example.test");
  return {
    commit() {
      git("add", "--all");
      git("commit", "--no-gpg-sign", "-m", "fixture tree");
    },
    git,
  };
}

function writeSearchInputs(write) {
  const paths = [
    ...SEARCH_QUALITY_SOURCES.paths,
    ...SEARCH_QUALITY_SOURCES.prefixes.map((prefix) => `${prefix}Fixture.ts`),
  ];
  for (const path of paths) {
    if (path.endsWith("package.json")) write(path, '{"version":"1.0.0"}\n');
    else write(path, "export const pin = 1;\n");
  }
  write(
    "package-lock.json",
    JSON.stringify({
      lockfileVersion: 3,
      packages: {
        "node_modules/yauzl": {
          version: "3.4.0",
          integrity: "sha512-test",
          dependencies: { child: "^1.0.0" },
        },
        "node_modules/child": { version: "1.0.0", integrity: "sha512-test" },
        ...Object.fromEntries(
          ["java-parser", "typescript", "yaml"].map((name) => [
            `node_modules/${name}`,
            { version: "1.0.0", integrity: "sha512-test" },
          ]),
        ),
      },
    }),
  );
}

describe("search digest", () => {
  it("contains existing production paths in the checkout's committed tree", () => {
    expect(searchQualityDigest(root, "HEAD", { requireInventory: true })).toMatch(
      /^[a-f0-9]{64}$/u,
    );
  });

  it("hashes the Git bytes, ignores tests and line endings, and refuses a missing owned path", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-inputs-"));
    try {
      const write = fixtureWriter(dir);
      const { commit, git } = fixtureGit(dir);
      const retrieval = SEARCH_QUALITY_SOURCES.paths.find((path) =>
        path.endsWith("/retrieval-runner.ts"),
      );
      writeSearchInputs(write);
      commit();
      const original = searchQualityDigest(dir, "HEAD");
      write(retrieval, "export const pin = 1;\r\n");
      write("packages/keiko-local-knowledge/package.json", '{"version":"1.0.1"}\n');
      write("packages/keiko-local-knowledge/src/version.ts", "export const VERSION = '1.0.1';\n");
      write(retrieval.replace(".ts", ".test.ts"), "only tests\n");
      write("packages/keiko-local-knowledge/src/retrieval/_support.ts", "only fixtures\n");
      write("packages/keiko-local-knowledge/src/crawl/manual-fixtures.ts", "only fixtures\n");
      write("packages/keiko-local-knowledge/src/discovery/test-support.ts", "only fixtures\n");
      commit();
      expect(searchQualityDigest(dir, "HEAD")).toBe(original);
      const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
      lock.packages["node_modules/child"].version = "1.1.0";
      write("package-lock.json", JSON.stringify(lock));
      commit();
      const lockChanged = searchQualityDigest(dir, "HEAD");
      expect(lockChanged).not.toBe(original);
      write(retrieval, "export const pin = 2;\n");
      expect(searchQualityDigest(dir, "HEAD")).toBe(lockChanged);
      commit();
      expect(searchQualityDigest(dir, "HEAD")).not.toBe(lockChanged);
      git("rm", retrieval);
      commit();
      expect(() => searchQualityDigest(dir, "HEAD", { requireInventory: true })).toThrow(
        "search source path is missing",
      );
      expect(() => searchQualityDigest(dir, "HEAD")).not.toThrow();
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("hashes transitive manual discovery, binary filtering and result ordering", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-transitive-"));
    const htmlManual = "packages/keiko-contracts/src/html-manual-source.ts";
    const binaryFilter = "packages/keiko-workspace/src/binaryDetect.ts";
    const ordering = "packages/keiko-contracts/src/comparators.ts";
    try {
      const write = fixtureWriter(dir);
      const { commit } = fixtureGit(dir);
      writeSearchInputs(write);
      write(htmlManual, "export const selection = 1;\n");
      write(binaryFilter, "export const filter = 1;\n");
      write(ordering, "export const order = 1;\n");
      commit();
      const original = searchQualityDigest(dir, "HEAD");
      write(htmlManual, "export const selection = 2;\n");
      commit();
      const manualChanged = searchQualityDigest(dir, "HEAD");
      expect(manualChanged).not.toBe(original);
      write(binaryFilter, "export const filter = 2;\n");
      commit();
      const binaryChanged = searchQualityDigest(dir, "HEAD");
      expect(binaryChanged).not.toBe(manualChanged);
      write(ordering, "export const order = 2;\n");
      commit();
      expect(searchQualityDigest(dir, "HEAD")).not.toBe(binaryChanged);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("does not move for wiring, the voice adapters or the Git process runner", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-unrelated-"));
    const unrelated = [
      "packages/keiko-server/src/routes.ts",
      "packages/keiko-server/src/deps.ts",
      "packages/keiko-model-gateway/src/realtime-voice-adapter.ts",
      "packages/keiko-model-gateway/src/speech-to-text-adapter.ts",
      "packages/keiko-model-gateway/src/text-to-speech-adapter.ts",
      "packages/keiko-git/src/runner.ts",
      "packages/keiko-git/src/env.ts",
      "packages/keiko-git/src/line-ending-config.ts",
      "packages/keiko-contracts/src/process-environment.ts",
    ];
    try {
      const write = fixtureWriter(dir);
      const { commit } = fixtureGit(dir);
      writeSearchInputs(write);
      for (const path of unrelated) write(path, "export const wiring = 1;\n");
      commit();
      const original = searchQualityDigest(dir, "HEAD");
      for (const path of unrelated) write(path, "export const wiring = 2;\n");
      commit();
      expect(searchQualityDigest(dir, "HEAD")).toBe(original);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it("keeps the files it names, so that dropping one from the inventory turns red", () => {
    const { paths, prefixes, externalRuntimePackages } = SEARCH_QUALITY_SOURCES;
    for (const prefix of ["local-knowledge-", "grounded-", "knowledge-", "manual/"])
      expect(prefixes).toContain(`packages/keiko-server/src/${prefix}`);
    expect(prefixes).toContain("packages/keiko-security/src/redaction");
    expect(prefixes).toContain("packages/keiko-contracts/src/local-knowledge");
    for (const part of ["planner", "ranking", "contextpack", "context-budget"])
      expect(prefixes).toContain(`packages/keiko-workflows/src/${part}/`);
    expect(paths).toContain("packages/keiko-security/src/zip-entry-kind.ts");
    for (const file of ["silent-reranker.ts", "connected-folder-documents.ts"])
      expect(paths).toContain(`packages/keiko-server/src/${file}`);
    expect(paths).toContain("packages/keiko-security/src/content-redaction.ts");
    expect(externalRuntimePackages.map(([, name]) => name).sort()).toEqual([
      "java-parser",
      "typescript",
      "yaml",
      "yauzl",
    ]);
  });

  it("follows the resolved dependencies and leaves unrelated manifest and lock changes out", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-lock-"));
    const manifest = "packages/keiko-local-knowledge/package.json";
    const entry = (version, extra = {}) => ({ version, integrity: "sha512-a", ...extra });
    try {
      const write = fixtureWriter(dir);
      const { commit } = fixtureGit(dir);
      writeSearchInputs(write);
      const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
      const digestAfter = (path, value) => {
        write(path, `${JSON.stringify(value)}\n`);
        commit();
        return searchQualityDigest(dir, "HEAD");
      };
      write(manifest, '{"version":"1.0.0","dependencies":{"parser":"^1.0.0"}}\n');
      lock.packages["node_modules/parser"] = entry("1.0.0", { peerDependencies: { peer: "*" } });
      lock.packages["node_modules/peer"] = entry("1.0.0");
      const original = digestAfter("package-lock.json", lock);
      lock.packages["node_modules/unrelated"] = entry("9.0.0");
      expect(digestAfter("package-lock.json", lock)).toBe(original);
      expect(digestAfter("packages/keiko-server/package.json", { version: "1.0.0", x: 1 })).toBe(
        original,
      );
      lock.packages["node_modules/peer"] = entry("1.0.1");
      const peer = digestAfter("package-lock.json", lock);
      expect(peer).not.toBe(original);
      lock.packages["node_modules/peer"].integrity = "sha512-b";
      expect(digestAfter("package-lock.json", lock)).not.toBe(peer);
      lock.packages["packages/keiko-local-knowledge/node_modules/parser"] = entry("2.0.0");
      const nested = digestAfter("package-lock.json", lock);
      expect(nested).not.toBe(peer);
      const own = { version: "1.0.0", dependencies: { parser: "^1.0.0" }, type: "module" };
      expect(digestAfter(manifest, own)).not.toBe(nested);
      delete lock.packages["node_modules/yauzl"];
      expect(() => digestAfter("package-lock.json", lock)).toThrow("no resolved lock entry");
      lock.packages["node_modules/yauzl"] = entry("1.0.0", { link: true });
      expect(() => digestAfter("package-lock.json", lock)).toThrow("locked version and integrity");
      lock.packages["node_modules/yauzl"] = { version: "1.0.0" };
      expect(() => digestAfter("package-lock.json", lock)).toThrow("locked version and integrity");
      expect(() => digestAfter("package-lock.json", { lockfileVersion: 2 })).toThrow(
        "readable npm lockfile",
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });

  it.each([
    "src/a.spec.ts",
    "src/a.bench.ts",
    "src/__tests__/a.ts",
    "src/__snapshots__/a.ts",
    "src/__fixtures__/a.ts",
    "src/fixtures/a.ts",
    "src/testing/a.ts",
  ])("does not take %s for production source", (path) => {
    expect(productionSource(`packages/keiko-local-knowledge/${path}`)).toBe(false);
  });

  it("does not take an answer of Git that is no commit", () => {
    expect(() => searchCommit(root, "HEAD", () => Buffer.from("main\n"))).toThrow(
      "did not identify a commit",
    );
  });

  function inFixture(run) {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-guards-"));
    try {
      const write = fixtureWriter(dir);
      const fixture = fixtureGit(dir);
      writeSearchInputs(write);
      return run({ dir, write, ...fixture });
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  }

  it("refuses a candidate that lacks every file of an owned prefix", () => {
    inFixture(({ dir, commit, git }) => {
      commit();
      git("rm", "-q", "packages/keiko-security/src/redactionFixture.ts");
      commit();
      expect(() => searchQualityDigest(dir, "HEAD", { requireInventory: true })).toThrow(
        "search source prefix is missing",
      );
    });
  });

  it.each([
    [
      "a replaced commit",
      ({ write, commit, git }) => {
        const original = git("rev-parse", "HEAD").trim();
        write("packages/keiko-local-knowledge/src/added.ts", "export const added = 1;\n");
        commit();
        git("replace", original, git("rev-parse", "HEAD").trim());
        return original;
      },
    ],
    [
      "a replaced blob",
      ({ write, git }) => {
        const path = "packages/keiko-local-knowledge/src/retrieval/retrieval-runner.ts";
        write("other.ts", "export const pin = 9;\n");
        const other = git("hash-object", "-w", "other.ts").trim();
        git("replace", git("rev-parse", `HEAD:${path}`).trim(), other);
        return "HEAD";
      },
    ],
  ])("reads the committed bytes despite %s", (_label, replace) => {
    inFixture((fixture) => {
      fixture.commit();
      const original = searchQualityDigest(fixture.dir, "HEAD");
      const ref = replace(fixture);
      expect(searchQualityDigest(fixture.dir, ref)).toBe(original);
    });
  });

  it("refuses a release input that is a link", () => {
    inFixture(({ dir, write, commit, git }) => {
      commit();
      write("target", "elsewhere");
      const blob = git("hash-object", "-w", "target").trim();
      git("update-index", "--add", "--cacheinfo", `120000,${blob},package.json`);
      git("commit", "--no-gpg-sign", "-m", "linked manifest");
      expect(() => defaultIo(dir).file("HEAD", "package.json")).toThrow("not a regular Git blob");
    });
  });

  it.each([
    ["an internal version", { dependencies: { "@oscharko-dev/keiko-contracts": "1.0.1" } }],
    ["another key order", undefined],
  ])("keeps the digest over %s in a hashed manifest", (_label, patch) => {
    const manifest = "packages/keiko-local-knowledge/package.json";
    const base = {
      version: "1.0.0",
      type: "module",
      dependencies: { "@oscharko-dev/keiko-contracts": "1.0.0" },
    };
    const changed = patch
      ? { ...base, ...patch }
      : Object.fromEntries(Object.entries(base).reverse());
    inFixture(({ dir, write, commit }) => {
      write(manifest, `${JSON.stringify(base)}\n`);
      commit();
      const original = searchQualityDigest(dir, "HEAD");
      write(manifest, `${JSON.stringify(changed)}\n`);
      commit();
      expect(searchQualityDigest(dir, "HEAD")).toBe(original);
    });
  });

  it("names only excluded files that exist", () => {
    for (const path of SEARCH_QUALITY_SOURCES.excluded)
      expect(existsSync(join(root, path))).toBe(true);
  });
});

// The packages the inventory takes only in part. A value that searched code takes from one of them has
// to be classified by the file that declares it: searched code, or listed as not.
const PARTIAL = ["contracts", "git", "security", "server", "workflows"];

function takenBy(files, base = root) {
  const paths = Object.fromEntries(
    PARTIAL.flatMap((name) => {
      const scope = `@oscharko-dev/keiko-${name}`;
      const source = `packages/keiko-${name}/src`;
      return [
        [scope, [`${source}/index.ts`]],
        [`${scope}/runtime/*`, [`${source}/*`]],
        [`${scope}/*`, [`${source}/*`]],
      ];
    }),
  );
  const program = ts.createProgram(
    files.map((file) => join(base, file)),
    {
      baseUrl: base,
      paths,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noLib: true,
      types: [],
      noEmit: true,
    },
  );
  const checker = program.getTypeChecker();
  return (file) => importedValues(program.getSourceFile(join(base, file)), checker, base);
}

function importedValues(source, checker, base) {
  return source.statements.flatMap((statement) => [
    ...unresolvedSource(statement, checker),
    ...effectImport(statement, checker, base),
    ...namesTakenBy(statement).flatMap((name) => declaringFiles(checker, name, base)),
  ]);
}

// An import that resolves to nothing, or to a built file, would drop out without a trace.
function unresolvedSource({ moduleSpecifier }, checker) {
  const text = moduleSpecifier?.text;
  const followed = new RegExp(`^(?:\\.|@oscharko-dev/keiko-(?:${PARTIAL.join("|")})(?:/|$))`, "u");
  if (text === undefined || !followed.test(text) || text.endsWith(".json")) return [];
  const file = checker.getSymbolAtLocation(moduleSpecifier)?.declarations[0].getSourceFile();
  return file && !file.isDeclarationFile ? [] : [`unresolved: ${text}`];
}

// A bare import runs the module for its effects, so the module itself is what is taken.
function effectImport(statement, checker, base) {
  if (!ts.isImportDeclaration(statement) || statement.importClause) return [];
  const symbol = checker.getSymbolAtLocation(statement.moduleSpecifier);
  const file = symbol && declaringFile(checker, symbol, base);
  return file ? [file] : [];
}

// The names one import or re-export statement takes as values; a whole module counts as its file.
function namesTakenBy(statement) {
  if (ts.isImportDeclaration(statement)) return importedNames(statement);
  return ts.isExportDeclaration(statement) ? reexportedNames(statement) : [];
}

function importedNames({ importClause, moduleSpecifier }) {
  if (importClause === undefined) return [];
  if (importClause.isTypeOnly) return [];
  const { name, namedBindings } = importClause;
  const first = name ? [name] : [];
  return namedBindings ? [...first, ...boundNames(namedBindings, moduleSpecifier)] : first;
}

function boundNames(bindings, moduleSpecifier) {
  return ts.isNamedImports(bindings) ? valueNames(bindings.elements) : [moduleSpecifier];
}

function reexportedNames({ isTypeOnly, moduleSpecifier, exportClause }) {
  if (isTypeOnly || !moduleSpecifier) return [];
  return exportClause && ts.isNamedExports(exportClause)
    ? valueNames(exportClause.elements)
    : [moduleSpecifier];
}

function valueNames(elements) {
  return elements.filter((element) => !element.isTypeOnly).map((element) => element.name);
}

// A whole module (`import * as`, `export *`) takes every value it exports, wherever that is declared.
function declaringFiles(checker, name, base) {
  const symbol = checker.getSymbolAtLocation(name);
  if (!symbol) return [];
  const exported = ts.isStringLiteral(name) ? checker.getExportsOfModule(symbol) : [];
  const files = exported.flatMap((taken) => declaringFile(checker, taken, base) ?? []);
  // A whole module that exports no value declared in a partly hashed package is taken for itself.
  if (files.length > 0) return files;
  const file = declaringFile(checker, symbol, base);
  return file ? [file] : [];
}

function declaringFile(checker, taken, base) {
  const symbol = taken.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(taken) : taken;
  const isValue = symbol.flags & (ts.SymbolFlags.Value | ts.SymbolFlags.ValueModule);
  const file = isValue && relative(base, symbol.declarations[0].getSourceFile().fileName);
  return file ? partialSource(file) : undefined;
}

// `relative` answers with the separators of the host, so the path is normalised before it is judged.
function partialSource(file) {
  const path = file.replaceAll("\\", "/");
  const partial = new RegExp(`^packages/keiko-(?:${PARTIAL.join("|")})/src/`, "u");
  return partial.test(path) ? path : undefined;
}

describe("search inventory closure", () => {
  it("judges a source path written with Windows separators like any other", () => {
    expect(partialSource("packages\\keiko-server\\src\\b.ts")).toBe(
      "packages/keiko-server/src/b.ts",
    );
    expect(partialSource("node_modules\\left\\index.js")).toBeUndefined();
  });

  it("takes a module imported for its effects, whatever it exports", () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-closure-"));
    try {
      const write = fixtureWriter(dir);
      write("packages/keiko-server/src/a.ts", 'import "./b.js";\nexport * from "./c.js";\n');
      write("packages/keiko-server/src/c.ts", "export type T = 1;\nglobalThis.y = 1;\n");
      write("packages/keiko-server/src/b.ts", "export type T = 1;\nglobalThis.z = 1;\n");
      const taken = takenBy(["packages/keiko-server/src/a.ts"], dir);
      expect(taken("packages/keiko-server/src/a.ts")).toEqual([
        "packages/keiko-server/src/b.ts",
        "packages/keiko-server/src/c.ts",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it(
    "classifies every module that declares a value searched code takes",
    { timeout: 120_000 },
    () => {
      const { paths, prefixes } = SEARCH_QUALITY_SOURCES;
      const hashed = (file) =>
        paths.includes(file) ||
        (prefixes.some((p) => file.startsWith(p)) && productionSource(file));
      const files = execFileSync("git", ["ls-files", "packages"], {
        cwd: root,
        encoding: "utf8",
        env: repositoryFreeEnv(),
      })
        .split("\n")
        .filter((file) => file.endsWith(".ts") && !/\.(?:test|spec|bench)\.ts$/u.test(file));
      const searched = files.filter(hashed);
      expect(searched.length).toBeGreaterThan(100);
      const taken = new Set(searched.flatMap(takenBy(searched)));
      const unclassified = [...taken].filter((f) => !hashed(f) && !NOT_SEARCH.includes(f));
      expect(unclassified.sort()).toEqual([]);
      expect(NOT_SEARCH.filter((file) => !taken.has(file))).toEqual([]);
    },
  );
});

describe("the gate over a real repository", () => {
  const record = (digest) =>
    JSON.stringify({ kind: "waiver", candidateVersion: "1.1.0", candidateDigest: digest });

  it("reads tags, records and the inventory from Git, and no branch as a tag", async () => {
    const dir = mkdtempSync(join(tmpdir(), "keiko-search-gate-"));
    const retrieval = "packages/keiko-local-knowledge/src/retrieval/retrieval-runner.ts";
    const release = (version) => `{"name":"@oscharko-dev/keiko","version":"${version}"}\n`;
    try {
      const write = fixtureWriter(dir);
      const { commit, git } = fixtureGit(dir);
      writeSearchInputs(write);
      write("package.json", release("1.0.0"));
      commit();
      git("tag", "v1.0.0");
      write("package.json", release("1.1.0"));
      write(retrieval, "export const pin = 2;\n");
      commit();
      const io = { ...defaultIo(dir), versions: () => '["1.0.0"]' };
      await expect(checkReleaseSearchQuality({ io })).rejects.toThrow("measurement needed");
      git("branch", "refs/tags/v0.9.0", "HEAD");
      await expect(
        checkReleaseSearchQuality({ io: { ...io, versions: () => '["0.9.0"]' } }),
      ).rejects.toThrow("baseline tag v0.9.0 is missing");
      for (const digest of ["a".repeat(64), "b".repeat(64)])
        write(`docs/release/search-quality/${digest}.json`, record(digest));
      commit();
      await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(
        "more than one search record",
      );
      git("rm", "-q", retrieval);
      commit();
      await expect(checkReleaseSearchQuality({ io })).rejects.toThrow(
        "search source path is missing",
      );
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  });
});

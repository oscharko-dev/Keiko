import { Buffer } from "node:buffer";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { secureWindowsVaultDirectory } from "@oscharko-dev/keiko-security";
import { expect, it } from "vitest";
import { buildConnectorPackage, connectorShrinkwrap } from "../build-connector-mcp-package.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { manifestRuntimeEdges, resolveLockfileEdge } from "../lib/runtime-requirements.mjs";

const lockEntry = {
  version: "1.0.0",
  resolved: "https://registry.npmjs.org/fixture-leaf/-/fixture-leaf-1.0.0.tgz",
  integrity: `sha512-${Buffer.alloc(64).toString("base64")}`,
};
const fixtureManifest = {
  name: "test-connectors",
  version: "0.1.0",
  dependencies: { "fixture-root": "1.0.0" },
};

function closureFixture(leaf) {
  return {
    packages: {
      "node_modules/fixture-root": {
        ...lockEntry,
        resolved: "https://registry.npmjs.org/fixture-root/-/fixture-root-1.0.0.tgz",
        dependencies: { "fixture-leaf": "^1.0.0" },
      },
      ...(leaf === undefined ? {} : { "node_modules/fixture-leaf": leaf }),
    },
  };
}

it("includes an admitted transitive dependency in the shrinkwrap", () => {
  const lock = closureFixture(lockEntry);
  expect(connectorShrinkwrap(lock, fixtureManifest).packages).toMatchObject(lock.packages);
});

it.each([
  ["missing", undefined],
  ["incompatible version", { ...lockEntry, version: "2.0.0" }],
  ["development-only", { ...lockEntry, dev: true }],
  ["install script", { ...lockEntry, hasInstallScript: true }],
  ["unapproved registry", { ...lockEntry, resolved: "https://example.test/fixture-leaf.tgz" }],
  ["invalid integrity", { ...lockEntry, integrity: "sha512-truncated" }],
])("rejects a %s transitive dependency", (_case, leaf) => {
  expect(() => connectorShrinkwrap(closureFixture(leaf), fixtureManifest)).toThrow(
    "The connector runtime dependency is not pinned and install-safe: fixture-leaf",
  );
});

function packedJson(file, name) {
  return JSON.parse(
    execFileSync(resolveHostExecutable("tar"), ["-xOf", file, `package/${name}`], {
      encoding: "utf8",
    }),
  );
}

async function assertPinnedClosure(file, manifest) {
  const shrinkwrap = packedJson(file, "npm-shrinkwrap.json");
  const root = JSON.parse(
    await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"),
  );
  const graph = new Map(Object.entries(shrinkwrap.packages));
  const visited = new Set([""]);
  const queue = [""];
  for (const origin of queue) {
    for (const { name } of manifestRuntimeEdges(graph.get(origin))) {
      const path = resolveLockfileEdge(graph, origin, name);
      expect(path).toBeDefined();
      if (visited.has(path)) continue;
      const pinned = graph.get(path);
      expect(pinned).toMatchObject({
        version: root.packages[path].version,
        integrity: root.packages[path].integrity,
        resolved: root.packages[path].resolved,
      });
      expect(pinned.integrity).toMatch(/^sha512-/u);
      visited.add(path);
      queue.push(path);
    }
  }
  expect(graph.get("").dependencies).toEqual(manifest.dependencies);
  expect(visited).toEqual(new Set(graph.keys()));
  expect(visited.size).toBeGreaterThan(Object.keys(manifest.dependencies).length + 1);
}

async function assertSealedActivityLog(directory, file) {
  execFileSync(resolveHostExecutable("tar"), ["-xf", file, "-C", directory]);
  const stateDirectory = join(directory, "state");
  const config = join(directory, "jira.json");
  await writeFile(
    config,
    JSON.stringify({
      url: "https://127.0.0.1",
      stateDirectory,
      credential: { kind: "environment", name: "KEIKO_PACK_TEST_CREDENTIAL" },
    }),
    { mode: 0o600 },
  );
  const child = spawnSync(
    process.execPath,
    [join(directory, "package", "keiko-jira-mcp.mjs"), "--config", config],
    {
      env: {
        ...process.env,
        KEIKO_LOG_LEVEL: "info",
        KEIKO_PACK_TEST_CREDENTIAL: "synthetic-standalone-pack-credential",
      },
      encoding: "utf8",
      input: "",
      timeout: 10_000,
    },
  );
  expect(child.status).toBe(0);
  expect(child.stderr).not.toContain("server-log.write-failed");
  const logs = join(stateDirectory, "logs");
  const segments = (await readdir(logs)).filter((name) => name.endsWith(".jsonl"));
  expect(segments).toHaveLength(1);
  expect(segments[0]).not.toContain(".active.");
  const log = await readFile(join(logs, segments[0]), "utf8");
  expect(log).toContain('"phase":"startup"');
  expect(log).toContain('"op":"activity-log.segment.sealed"');
}

it("packs the two installable connectors and only approved runtime dependencies", async () => {
  // The extracted package resolves the workspace's pinned npm dependencies without a network install.
  const fixtures = fileURLToPath(new URL("../../.keiko", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const directory = await mkdtemp(join(fixtures, "keiko-standalone-mcp-pack-"));
  try {
    if (process.platform === "win32") secureWindowsVaultDirectory({ directory });
    const result = await buildConnectorPackage(directory);
    const file = join(directory, result.filename);
    await assertSealedActivityLog(directory, file);
    const manifest = packedJson(file, "package.json");
    expect(manifest.name).toBe("@oscharko-dev/keiko-mcp-connectors");
    expect(manifest.bin).toEqual({
      "keiko-github-mcp": "./keiko-github-mcp.mjs",
      "keiko-jira-mcp": "./keiko-jira-mcp.mjs",
    });
    expect(Object.keys(manifest.dependencies).sort()).toEqual([
      "@modelcontextprotocol/server",
      "ajv",
      "ajv-formats",
      "marked",
    ]);
    expect(manifest.scripts).toBeUndefined();
    await assertPinnedClosure(file, manifest);
    expect(manifest.publishConfig.provenance).toBe(true);
    expect(result.files.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "README.md",
        "LICENSE",
        "NOTICE",
        "keiko-github-mcp.mjs",
        "keiko-jira-mcp.mjs",
        "safe-artifact-directory-mutation.js",
      ]),
    );
    expect(
      result.files.every(({ path }) =>
        /^(?:README\.md|LICENSE|NOTICE|TRADEMARKS\.md|package\.json|npm-shrinkwrap\.json|safe-artifact-directory-mutation\.js|[\w-]+\.mjs)$/u.test(
          path,
        ),
      ),
    ).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

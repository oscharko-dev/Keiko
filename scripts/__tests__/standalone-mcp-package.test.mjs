import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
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

it("packs the two installable connectors and only approved runtime dependencies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "keiko-standalone-mcp-pack-"));
  try {
    const result = await buildConnectorPackage(directory);
    const file = join(directory, result.filename);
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
      ]),
    );
    expect(
      result.files.every(({ path }) =>
        /^(?:README\.md|LICENSE|NOTICE|TRADEMARKS\.md|package\.json|npm-shrinkwrap\.json|[\w-]+\.mjs)$/u.test(
          path,
        ),
      ),
    ).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

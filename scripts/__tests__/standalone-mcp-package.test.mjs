import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { expect, it } from "vitest";
import { buildConnectorPackage } from "../build-connector-mcp-package.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";
import { manifestRuntimeEdges, resolveLockfileEdge } from "../lib/runtime-requirements.mjs";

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

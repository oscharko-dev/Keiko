import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { buildConnectorPackage } from "../build-connector-mcp-package.mjs";
import { resolveHostExecutable } from "../lib/host-executable.mjs";

it("packs the two installable connectors and only approved runtime dependencies", async () => {
  const directory = await mkdtemp(join(tmpdir(), "keiko-standalone-mcp-pack-"));
  try {
    const result = await buildConnectorPackage(directory);
    const file = join(directory, result.filename);
    const manifest = JSON.parse(
      execFileSync(resolveHostExecutable("tar"), ["-xOf", file, "package/package.json"], {
        encoding: "utf8",
      }),
    );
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
        /^(?:README\.md|LICENSE|NOTICE|TRADEMARKS\.md|package\.json|[\w-]+\.mjs)$/u.test(path),
      ),
    ).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

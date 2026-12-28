import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { it, expect, vi } from "vitest";
import { generatedCutFiles } from "../lib/ci-version-cut.mjs";
import { reproduceCut } from "../lib/ci-version-replay.mjs";
import { CODING_RUNTIME_RELEASES_FILE } from "../lib/coding-runtime-releases.mjs";

const base = "62aa7cc74f52585af5d0ef7e79f307fb2d4ef4cc";
const rootText = '{"name":"keiko","version":"1.12.0"}';
const candidate = { version: "1.13.0" };
function scratchHost(fail = false) {
  let scratch;
  const observed = [];
  const save = (path, text) => {
    const file = join(scratch, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  };
  function execute(command, args, dir) {
    observed.push([command, args, dir]);
    if (args[0] === "tag") return "v1.11.0\nv1.12.0\n";
    if (args[0] === "checkout") {
      scratch = dir;
      save("package.json", rootText);
      save(CODING_RUNTIME_RELEASES_FILE, "{}");
      save("package-lock.json", '{"packages":{"":{"name":"keiko"}}}');
      save("packages/keiko-cli/package.json", '{"name":"keiko-cli","version":"1.12.0"}');
      save(
        "packages/keiko-cli/src/version.ts",
        'export const KEIKO_CLI_VERSION = "1.12.0" as const;',
      );
    }
    if (args[0] === "ls-tree")
      return "packages/keiko-cli/package.json\0packages/keiko-cli/src/version.ts\0";
    if (args[0]?.startsWith("scripts/generate-")) {
      if (fail) throw new Error(args[0]);
      const value = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
      expect(value.version).toBe("1.13.0");
      for (const path of generatedCutFiles) save(path, "new stamp");
    }
    return "";
  }
  return { execute, observed, root: () => scratch };
}

it("regenerates all three files from a detached checkout for #5017 and #5029", () => {
  const io = scratchHost();
  const actual = reproduceCut(base, candidate, ".", io.execute);
  for (const path of generatedCutFiles) expect(actual.get(path)).toBe("new stamp");
  expect(io.observed[0][1]).toContain("--merged");
  expect(io.observed.find(([, args]) => args[0] === "fetch")[1]).toContain(
    "refs/tags/v1.12.0:refs/tags/v1.12.0",
  );
  expect(
    io.observed.filter(([cmd, [file]]) => cmd === "node" && file.startsWith("scripts/generate-")),
  ).toHaveLength(3);
  expect(existsSync(io.root())).toBe(false);
});

it("cleans up an interrupted generator and refuses incomplete tag proof", () => {
  const io = scratchHost(true);
  expect(() => reproduceCut(base, candidate, ".", io.execute)).toThrow("generate");
  expect(existsSync(io.root())).toBe(false);
  expect(() => reproduceCut(base, candidate, ".", vi.fn().mockReturnValue(""))).toThrow("tags");
});

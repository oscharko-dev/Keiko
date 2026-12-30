import { Buffer } from "node:buffer";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { URL, fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import {
  askHumanPackageManifest,
  assertAskHumanModuleGraph,
  buildAskHumanPackage,
  runAskHumanBuild,
  writeAskHumanCandidate,
} from "../build-ask-human-mcp-package.mjs";
import { isBrowserEngineRelevantChange } from "../lib/browser-engine-relevant-change.mjs";

function chunk(path, imports = []) {
  return {
    type: "chunk",
    fileName: "keiko-mcp-ask-human.mjs",
    modules: { [path]: {} },
    imports,
    dynamicImports: [],
  };
}

it("keeps the standalone answer page eligible for browser engine checks", () => {
  expect(isBrowserEngineRelevantChange(["packages/keiko-ask-human-mcp/src/page-style.ts"])).toBe(
    true,
  );
});

it("admits only standalone workspace modules and approved external imports", () => {
  expect(
    assertAskHumanModuleGraph([
      chunk(
        fileURLToPath(new URL("../../packages/keiko-ask-human/dist/owner.js", import.meta.url)),
        ["node:crypto", "@modelcontextprotocol/server/stdio"],
      ),
    ]),
  ).toEqual(["@modelcontextprotocol/server"]);
  expect(() =>
    assertAskHumanModuleGraph([chunk("fixture\\packages\\keiko-model-gateway\\dist\\index.js")]),
  ).toThrow("product-only workspace");
  expect(() =>
    assertAskHumanModuleGraph([
      chunk("fixture/node_modules/@oscharko-dev/keiko-model-gateway/dist/index.js"),
    ]),
  ).toThrow("product-only workspace");
  expect(() => assertAskHumanModuleGraph([chunk("fixture", ["marked"])])).toThrow(
    "forbidden runtime import",
  );
  expect(() => assertAskHumanModuleGraph([chunk("fixture", ["openai"])])).toThrow(
    "forbidden import",
  );
});

it("assembles the installed entry, shared custody helper and design files into an npm tarball", async () => {
  const destination = await mkdtemp(join(tmpdir(), "ask-human-build-"));
  try {
    const candidate = await buildAskHumanPackage(destination);
    expect(candidate.name).toBe("@oscharko-dev/keiko-mcp-ask-human");
    expect(candidate.files.map(({ path }) => path)).toEqual(
      expect.arrayContaining([
        "keiko-mcp-ask-human.mjs",
        "safe-artifact-directory-mutation.js",
        "design-system/components.css",
        "design-system/surface-tokens-states.css",
        "npm-shrinkwrap.json",
      ]),
    );
    const packed = await readFile(join(destination, candidate.filename));
    expect(packed.subarray(0, 2)).toEqual(Buffer.from([0x1f, 0x8b]));
  } finally {
    await rm(destination, { recursive: true, force: true });
  }
});

it("writes a candidate with a pinned closure, canonical design assets and no lifecycle scripts", async () => {
  const product = { version: "1.0.0", license: "Apache-2.0", engines: { node: ">=26.13.1 <27" } };
  const integrity = `sha512-${"A".repeat(86)}==`;
  const lock = {
    packages: {
      "node_modules/@modelcontextprotocol/server": {
        version: "2.4.0",
        resolved: "https://registry.npmjs.org/@modelcontextprotocol/server/example.tgz",
        integrity,
        dependencies: { zod: "^4.0.0" },
      },
      "node_modules/zod": {
        version: "4.2.0",
        resolved: "https://registry.npmjs.org/zod/example.tgz",
        integrity,
      },
    },
  };
  const stage = await mkdtemp(join(tmpdir(), "ask-human-pack-"));
  try {
    const manifest = await writeAskHumanCandidate(stage, product, lock, [
      "@modelcontextprotocol/server",
    ]);
    expect(manifest.scripts).toBeUndefined();
    expect(manifest.bin).toEqual({ "keiko-mcp-ask-human": "./keiko-mcp-ask-human.mjs" });
    expect(manifest.dependencies).toEqual({ "@modelcontextprotocol/server": "2.4.0" });
    const shrinkwrap = JSON.parse(await readFile(join(stage, "npm-shrinkwrap.json"), "utf8"));
    expect(shrinkwrap.packages["node_modules/zod"]).toMatchObject({ version: "4.2.0", integrity });
    const tokens = "design-system/keiko-tokens.css";
    expect(await readFile(join(stage, tokens), "utf8")).toBe(
      await readFile(new URL(`../../${tokens}`, import.meta.url), "utf8"),
    );
    expect(() => askHumanPackageManifest(product, lock, ["unlisted"])).toThrow("pinned version");
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
});
it("rejects a standalone candidate missing the shared request owner", () => {
  expect(() =>
    assertAskHumanModuleGraph([chunk("fixture/packages/keiko-ask-human-mcp/dist/entry.js")]),
  ).toThrow("shared request owner");
});

it("packs only into the working directory, the home folder or the temporary folder", async () => {
  const destinations = [];
  const errors = [];
  const io = { log: () => undefined, error: (line) => errors.push(line) };
  const build = async (destination) => {
    destinations.push(destination);
    return { filename: "candidate.tgz", integrity: "sha512-fixture" };
  };
  const outside = join(parse(process.cwd()).root, "keiko-outside-every-root", "candidate");

  expect(await runAskHumanBuild(["node", "script", outside], io, build)).toBe(1);
  expect(destinations).toEqual([]);
  expect(errors).toEqual([expect.stringContaining("build-ask-human-mcp-package: FAIL")]);

  const inside = join(tmpdir(), "ask-human-destination");
  expect(await runAskHumanBuild(["node", "script", inside], io, build)).toBe(0);
  expect(await runAskHumanBuild(["node", "script"], io, build)).toBe(0);
  expect(destinations).toEqual([
    join(await realpath(tmpdir()), "ask-human-destination"),
    undefined,
  ]);
});

import { Buffer } from "node:buffer";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { clearTimeout, setTimeout } from "node:timers";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { secureWindowsVaultDirectory } from "@oscharko-dev/keiko-security";
import { expect, it } from "vitest";
import {
  buildConnectorPackage,
  connectorShrinkwrap,
  emittedDependencies,
} from "../build-connector-mcp-package.mjs";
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

function chunk(modules, imports = []) {
  return { type: "chunk", fileName: "entry.mjs", modules, imports, dynamicImports: [] };
}

it("admits only approved runtime imports from the connector bundle", () => {
  const admitted = chunk({ "/repo/packages/keiko-connectors/dist/index.js": {} }, [
    "node:fs",
    "ajv",
    "@modelcontextprotocol/server/stdio",
  ]);
  expect(emittedDependencies([admitted])).toEqual(["@modelcontextprotocol/server", "ajv"]);
});

it.each(["openai", "@anthropic-ai/sdk", "@ai-sdk/openai", "express"])(
  "refuses a bundle that imports %s",
  (specifier) => {
    expect(() => emittedDependencies([chunk({}, [specifier])])).toThrow(
      `The connector bundle has a forbidden import: ${specifier}`,
    );
  },
);

it.each([
  "/repo/packages/keiko-server/dist/routes.js",
  "C:\\repo\\packages\\keiko-ui\\out\\page.js",
  "/repo/node_modules/@oscharko-dev/keiko-cli/dist/main.js",
  "/repo/packages/keiko-editor/dist/index.js",
])("refuses a bundle that reaches the product-only module %s", (id) => {
  expect(() => emittedDependencies([chunk({ [id]: {} })])).toThrow(
    "The connector bundle reached a product-only package",
  );
});

it("refuses an emitted asset in the connector bundle", () => {
  expect(() => emittedDependencies([{ type: "asset", fileName: "style.css" }])).toThrow(
    "The connector bundle emitted an unexpected asset",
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

// The bound for each default profile's serialized tool list (ADR-0186 D2).
// Jira lists its tools without reaching the instance, so the shipped entry point runs hermetically.
const DEFAULT_CATALOG_MAX_BYTES = 8_192;
const STDIO_CREDENTIAL = "synthetic-standalone-stdio-credential";
const MODERN = "2026-07-28";

function frame(id, method) {
  const meta = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientCapabilities": {},
    "io.modelcontextprotocol/clientInfo": { name: "package-test", version: "1" },
  };
  return `${JSON.stringify({ jsonrpc: "2.0", id, method, params: { _meta: meta } })}\n`;
}

// Below the 15-second test timeout, so the watchdog reports and reaps before vitest gives up.
const STDIO_EXCHANGE_MS = 8_000;

async function nextFrame(reader) {
  const { done, value } = await reader.next();
  if (done === true || value === undefined)
    throw new Error("The packaged connector closed stdout before answering");
  return value;
}

async function exchange(child, reader) {
  const frames = [];
  child.stdin.write(frame(1, "server/discover"));
  frames.push(await nextFrame(reader));
  child.stdin.write(frame(2, "tools/list"));
  frames.push(await nextFrame(reader));
  child.stdin.end();
  return frames;
}

async function listOverStdio(entry, config) {
  const args = [entry, "--config", config];
  const child = spawn(process.execPath, args, {
    env: { ...process.env, KEIKO_PACK_TEST_CREDENTIAL: STDIO_CREDENTIAL },
    stdio: ["pipe", "pipe", "pipe"],
  });
  // A child that dies early surfaces through its exit status, not as an uncaught pipe error.
  child.stdin.on("error", () => undefined);
  const exit = once(child, "exit");
  exit.catch(() => undefined);
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (text) => {
    stderr += text;
  });
  const lines = createInterface({ input: child.stdout });
  // One watchdog bounds the whole exchange and the exit; it always reaps the child.
  let timer;
  const watchdog = new Promise((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error("The packaged connector did not finish its stdio exchange in time"));
    }, STDIO_EXCHANGE_MS);
  });
  const conversation = exchange(child, lines[Symbol.asyncIterator]());
  conversation.catch(() => undefined);
  try {
    const frames = await Promise.race([conversation, watchdog]);
    const [status] = await Promise.race([exit, watchdog]);
    return { args, frames, stderr, status };
  } finally {
    clearTimeout(timer);
    lines.close();
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exit;
    }
  }
}

async function assertDefaultProfileOverStdio(directory, connector) {
  const config = join(directory, `${connector}.json`);
  await writeFile(
    config,
    JSON.stringify({
      url: "https://127.0.0.1",
      stateDirectory: join(directory, `${connector}-stdio-state`),
      credential: { kind: "environment", name: "KEIKO_PACK_TEST_CREDENTIAL" },
    }),
    { mode: 0o600 },
  );
  const entry = join(directory, "package", `keiko-${connector}-mcp.mjs`);
  const { args, frames, stderr, status } = await listOverStdio(entry, config);
  expect({ status, stderr }).toEqual({ status: 0, stderr: "" });
  const messages = frames.map((line) => JSON.parse(line));
  expect(messages.map(({ jsonrpc, id }) => ({ jsonrpc, id }))).toEqual([
    { jsonrpc: "2.0", id: 1 },
    { jsonrpc: "2.0", id: 2 },
  ]);
  const tools = messages[1].result.tools;
  expect(tools.map(({ name }) => name)).toEqual(
    expect.arrayContaining(["connector_discover", "connector_describe", "connector_execute_read"]),
  );
  expect(tools.some(({ name }) => name === "connector_execute_write")).toBe(false);
  expect(Buffer.byteLength(JSON.stringify(tools))).toBeLessThanOrEqual(DEFAULT_CATALOG_MAX_BYTES);
  for (const text of [frames.join("\n"), stderr, args.join(" ")])
    expect(text).not.toContain(STDIO_CREDENTIAL);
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
    await assertDefaultProfileOverStdio(directory, "jira");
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

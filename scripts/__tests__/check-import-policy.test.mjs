import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  checkArchitectureImportPolicy,
  countImportPolicyViolationsByRule,
} from "../check-import-policy.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

function makeRoot(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeText(root, relative, value) {
  const absolute = join(root, relative);
  mkdirSync(dirname(absolute), { recursive: true });
  writeFileSync(absolute, value, "utf8");
}

describe("checkArchitectureImportPolicy", () => {
  let root;

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("isolates all official MCP SDK imports to the managed host", async () => {
    root = makeRoot("mcp-import-policy-");
    writeText(
      root,
      "packages/keiko-server/src/leak.ts",
      'import { Client } from "@modelcontextprotocol/client";\nexport const leaked = Client;',
    );
    writeText(
      root,
      "packages/keiko-connectors/src/leak.ts",
      'export const leaked = import("@modelcontextprotocol/server");',
    );
    writeText(
      root,
      "packages/keiko-mcp/src/allowed.ts",
      'import { Client } from "@modelcontextprotocol/client";\nexport const allowed = Client;',
    );
    const violations = await checkArchitectureImportPolicy(root);
    expect(violations.filter((entry) => entry.rule === "adr-0181-mcp-sdk-isolation")).toHaveLength(
      2,
    );
  });

  it("allows provider SDK imports inside keiko-model-gateway", async () => {
    root = makeRoot("import-policy-");
    writeText(
      root,
      "packages/keiko-model-gateway/src/openai-adapter.ts",
      'import OpenAI from "openai";\nexport const provider = OpenAI;\n',
    );

    await expect(checkArchitectureImportPolicy(root)).resolves.toEqual([]);
  });

  it("keeps the pure tool catalog on its contracts/security boundary in every import form", async () => {
    root = makeRoot("catalog-import-policy-");
    writeText(
      root,
      "packages/keiko-tool-catalog/src/invalid.ts",
      [
        'import { readFile } from "node:fs/promises";',
        'export const remote = import("node:https");',
        'export const vm = require("node:vm");',
        'fetch("https://example.invalid");',
        'import "../../keiko-server/src/index.js";',
        'import "@oscharko-dev/keiko-contracts-extra";',
      ].join("\n"),
    );
    const violations = await checkArchitectureImportPolicy(root);
    expect(violations).toHaveLength(6);
    expect(violations.every((entry) => entry.rule === "adr-0175-tool-catalog-pure-imports")).toBe(
      true,
    );
  });

  it("admits only exact standard validator imports in the external schema owner", async () => {
    root = makeRoot("catalog-import-policy-");
    writeText(
      root,
      "packages/keiko-tool-catalog/src/external-schema.ts",
      [
        'import { Ajv } from "ajv";',
        'import { Ajv2019 } from "ajv/dist/2019.js";',
        'import { Ajv2020 } from "ajv/dist/2020.js";',
        'import formats from "ajv-formats";',
      ].join("\n"),
    );
    await expect(checkArchitectureImportPolicy(root)).resolves.toEqual([]);
  });

  it("allows the catalog's own modules and existing pure contract/security owners", async () => {
    root = makeRoot("catalog-import-policy-");
    writeText(
      root,
      "packages/keiko-tool-catalog/src/valid.ts",
      [
        'import type { ToolProfile } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";',
        'import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";',
        'import { compile } from "./compiler.js";',
      ].join("\n"),
    );
    await expect(checkArchitectureImportPolicy(root)).resolves.toEqual([]);
  });

  it("allows only the reviewed Local Knowledge ANN worker boundary", async () => {
    root = makeRoot("import-policy-");
    writeText(
      root,
      "packages/keiko-local-knowledge/src/retrieval/usearch-ann-index.ts",
      'import { Worker } from "node:worker_threads";\nexport const worker = Worker;\n',
    );
    writeText(
      root,
      "packages/keiko-local-knowledge/src/retrieval/usearch-index-worker.ts",
      'import { workerData } from "node:worker_threads";\nexport const data = workerData;\n',
    );
    await expect(checkArchitectureImportPolicy(root)).resolves.toEqual([]);

    writeText(
      root,
      "packages/keiko-local-knowledge/src/retrieval/second-worker.ts",
      'import { Worker } from "node:worker_threads";\nexport const worker = Worker;\n',
    );
    const violations = await checkArchitectureImportPolicy(root);
    expect(violations).toMatchObject([{ rule: "adr-0019-trust-9-local-knowledge-no-egress" }]);
  });

  it("keeps Local Knowledge egress matching exact at module and package boundaries", async () => {
    root = makeRoot("import-policy-");
    const cases = [
      ["node:https", true],
      ["node:https/subpath", false],
      ["fetch", true],
      ["fetch/subpath", false],
      ["axios", true],
      ["axios/request", true],
      ["axios-extra", false],
      ["sharp", true],
      ["sharp/codec", true],
      ["sharpness", false],
    ];
    for (const [index, [specifier]] of cases.entries()) {
      const path = `packages/keiko-local-knowledge/src/case-${String(index)}.ts`;
      writeText(root, path, `import value from "${specifier}";\nexport default value;\n`);
    }

    const violations = await checkArchitectureImportPolicy(root);
    expect(violations.map((violation) => violation.specifier).sort()).toEqual(
      cases
        .filter(([, forbidden]) => forbidden)
        .map(([specifier]) => specifier)
        .sort(),
    );
  });

  it("rejects production import-specifier policy violations", async () => {
    root = makeRoot("import-policy-");
    writeText(root, "packages/keiko-tools/src/fs.ts", 'import { readFileSync } from "node:fs";\n');
    writeText(root, "packages/keiko-harness/src/patch.ts", 'const fs = require("fs/promises");\n');
    writeText(root, "src/workflows/provider.ts", 'await import("@anthropic-ai/sdk");\n');
    writeText(root, "packages/keiko-local-knowledge/src/egress.ts", "await fetch(url);\n");
    writeText(
      root,
      "packages/keiko-server/src/bypass.ts",
      'import { OpenAIChatAdapter } from "../../keiko-model-gateway/dist/openai-adapter.js";\n',
    );
    writeText(
      root,
      "packages/keiko-cli/src/bypass.ts",
      'const normalize = require("node_modules/@oscharko-dev/keiko-model-gateway/dist/normalize.js");\n',
    );

    const violations = await checkArchitectureImportPolicy(root);
    expect(violations.map((violation) => violation.rule).sort()).toEqual([
      "adr-0019-trust-1-provider-sdk-isolation",
      "adr-0019-trust-4-no-direct-fs-outside-workspace",
      "adr-0019-trust-5-patch-routes-through-tools",
      "adr-0019-trust-9-local-knowledge-no-egress",
      "adr-0112-provider-runtime-no-internal-bypass",
      "adr-0112-provider-runtime-no-internal-bypass",
    ]);
  });

  it("rejects subpaths of forbidden Ask Human core modules", async () => {
    root = makeRoot("ask-human-import-policy-");
    const specifiers = [
      "dns/promises",
      "inspector/promises",
      "node:dns/promises",
      "node:inspector/promises",
    ];
    writeText(
      root,
      "packages/keiko-ask-human/src/capabilities.ts",
      specifiers.map((specifier) => `import ${JSON.stringify(specifier)};`).join("\n"),
    );
    const violations = await checkArchitectureImportPolicy(root);
    expect(violations.map(({ rule }) => rule)).toEqual(
      specifiers.map(() => "adr-0188-ask-human-no-io"),
    );
    expect(violations.map(({ specifier }) => specifier).sort()).toEqual(specifiers.sort());
  });

  it("counts the import-policy negative fixtures by rule", async () => {
    const counts = countImportPolicyViolationsByRule(
      await checkArchitectureImportPolicy(REPO_ROOT, { mode: "fixtures" }),
    );

    expect(Object.fromEntries([...counts.entries()].sort())).toEqual({
      // Both core filesystem access and third-party SDK access are independently forbidden.
      "adr-0175-tool-catalog-pure-imports": 4,
      "adr-0165-raw-coordinate-owner": 1,
      "adr-0005-owned-root-authority-implementation-private": 1,
      "adr-0005-owned-root-containment-allowed-callers": 1,
      "adr-0005-owned-root-lookup-allowed-callers": 1,
      "adr-0005-owned-root-mint-allowed-callers": 1,
      "adr-0005-owned-root-preserve-allowed-callers": 1,
      "adr-0019-trust-1-provider-sdk-isolation": 1,
      "adr-0181-mcp-sdk-isolation": 1,
      "adr-0019-trust-4-no-direct-fs-outside-workspace": 1,
      "adr-0019-trust-5-patch-routes-through-tools": 1,
      "adr-0019-trust-9-local-knowledge-no-egress": 1,
      "adr-0112-provider-runtime-no-internal-bypass": 3,
      "adr-0128-connectors-no-direct-egress": 6,
      "adr-0185-connector-runtime-http-only": 2,
      "adr-0185-provider-no-host": 5,
      "adr-0185-server-connector-runtime-package-export": 2,
      "adr-0186-standalone-connector-governed-egress": 3,
      "adr-0188-ask-human-no-io": 6,
      "gen-arch-coding-runtime-restricted-egress": 1,
      "gen-perf-cli-001-cli-heavy-graphs-load-lazily": 1,
    });
  });
});

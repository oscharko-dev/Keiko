import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { expect, it } from "vitest";

// The lab scripts run under plain Node, which loads a TypeScript helper of tests/ as it stands: a
// helper that imports a sibling as "./name.js" type-checks and passes under Vite, and only the lab
// run fails with ERR_MODULE_NOT_FOUND. Vitest resolves like Vite, so the load runs in its own Node.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const HELPER = /["'](?:\.\.\/)+(tests\/[^"']+\.ts)["']/gu;

function labScripts(folder) {
  return readdirSync(folder, { recursive: true })
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => join(folder, name));
}

it("loads every test helper a lab script imports in plain Node", () => {
  const helpers = new Set(
    labScripts(join(root, "scripts/testing")).flatMap((file) =>
      [...readFileSync(file, "utf8").matchAll(HELPER)].map((match) => match[1]),
    ),
  );
  expect(helpers).toContain("tests/e2e/support/chat-composer.ts");
  const urls = [...helpers].sort().map((name) => pathToFileURL(join(root, name)).href);
  const loaded = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      "for (const url of process.argv.slice(1)) await import(url);",
      ...urls,
    ],
    { cwd: root, encoding: "utf8" },
  );
  expect(loaded.stderr).not.toContain("ERR_");
  expect(loaded.status).toBe(0);
});

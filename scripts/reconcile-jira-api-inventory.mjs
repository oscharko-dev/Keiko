#!/usr/bin/env node
// Refresh constrained implementation mappings; never invent acceptance or runtime qualification.
import { writeFileSync } from "node:fs";
import { URL } from "node:url";
import { format } from "prettier";
import { readJsonFile } from "./lib/json.mjs";
import {
  readJiraNativeRegistry,
  reconcileJiraImplementation,
} from "./lib/jira-api-implementation.mjs";
import { startedDirectly } from "./lib/started-directly.mjs";

export async function reconcileJiraApiInventory(
  file = new URL("../docs/local-knowledge/jira-api-coverage/operations.json", import.meta.url),
) {
  const ledger = reconcileJiraImplementation(readJsonFile(file), readJiraNativeRegistry());
  writeFileSync(
    file,
    await format(JSON.stringify(ledger, null, 2), { parser: "json", printWidth: 100 }),
  );
  return ledger.currentRegistry.nativeOperationCount;
}
if (startedDirectly(import.meta)) {
  try {
    if (process.argv.length !== 2) throw new TypeError("No command arguments are accepted");
    const count = await reconcileJiraApiInventory();
    process.stdout.write(
      `Reconciled ${count} constrained native tool mappings; runtime qualification unchanged.\n`,
    );
  } catch (error) {
    process.stderr.write(
      `Jira inventory reconciliation failed: ${error instanceof Error ? error.message : "invalid-input"}\n`,
    );
    process.exitCode = 1;
  }
}

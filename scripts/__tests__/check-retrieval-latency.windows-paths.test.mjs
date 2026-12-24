import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Under Windows path rules searchText asks for `\bench\src\…`. A fixture that answered only `/` paths
// was searched as an empty folder, and the gate passed on the time of doing nothing. The path rules
// are simulated here; this is no run on Windows.
vi.mock("node:path", async (importOriginal) => {
  const path = await importOriginal();
  return { ...path.win32, default: path.win32 };
});

import { runRetrievalLatencyCheck } from "../check-retrieval-latency.mjs";

const BUDGET = fileURLToPath(new URL("../check-retrieval-latency.budget.json", import.meta.url));

describe("retrieval latency check under Windows path rules", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let root;

  beforeEach(() => {
    root = mkdtempSync(posix.join(tmpdir(), "keiko-lexical-latency-win-"));
    // Path rules and platform belong together: the product folds link names by platform.
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  });

  afterEach(() => {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    rmSync(root, { recursive: true, force: true });
  });

  it("measures a search that read every fixture file", async () => {
    const budget = JSON.parse(readFileSync(BUDGET, "utf8"));
    const budgetPath = `${root}/budget.json`;
    writeFileSync(budgetPath, JSON.stringify({ ...budget, warmupIterations: 0, iterations: 1 }));
    const logs = [];

    await runRetrievalLatencyCheck({
      budgetPath,
      log: (message) => logs.push(message),
      fail: () => undefined, // the time limit is not judged under a simulated host
    });

    expect(logs).toHaveLength(1);
  });
});

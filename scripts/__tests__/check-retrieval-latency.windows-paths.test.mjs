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

const scanned = vi.hoisted(() => ({ counts: [], report: (count) => count }));
vi.mock("@oscharko-dev/keiko-workspace", async (importOriginal) => {
  const workspace = await importOriginal();
  return {
    ...workspace,
    searchText: async (...args) => {
      const found = await workspace.searchText(...args);
      scanned.counts.push(found.filesScanned);
      return { ...found, filesScanned: scanned.report(found.filesScanned) };
    },
  };
});

import { runRetrievalLatencyCheck } from "../check-retrieval-latency.mjs";

const BUDGET = fileURLToPath(new URL("../check-retrieval-latency.budget.json", import.meta.url));

describe("retrieval latency check under Windows path rules", () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  let root;

  beforeEach(() => {
    scanned.counts = [];
    scanned.report = (count) => count;
    root = mkdtempSync(posix.join(tmpdir(), "keiko-lexical-latency-win-"));
    // Path rules and platform belong together: the product folds link names by platform.
    Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
  });

  afterEach(() => {
    if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    rmSync(root, { recursive: true, force: true });
  });

  // The time limit is not judged under a simulated host, so only the fixture failures are returned.
  async function fixtureFailures() {
    const budget = JSON.parse(readFileSync(BUDGET, "utf8"));
    const budgetPath = `${root}/budget.json`;
    writeFileSync(budgetPath, JSON.stringify({ ...budget, warmupIterations: 0, iterations: 1 }));
    const failures = [];
    await runRetrievalLatencyCheck({
      budgetPath,
      log: () => undefined,
      fail: (message) => failures.push(message),
    });
    return failures.filter((message) => message.includes("fixture files"));
  }

  it("measures a search that read every fixture file", async () => {
    expect(await fixtureFailures()).toEqual([]);
    expect(scanned.counts).toEqual([2003]);
  });

  it("fails when the search left out a fixture file", async () => {
    scanned.report = (count) => count - 1;

    expect(await fixtureFailures()).toEqual(["searched 2002 of 2003 fixture files"]);
  });
});

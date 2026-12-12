import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const CODING_RUNTIME_DIR = new URL("./", import.meta.url);
const UI_SELECTION_MODULES = new Set([
  "codingRuntimeWorkspaceAdmission.ts",
  "codingHistoryRoutes.ts",
]);
const READS_SELECTION = /\b(?:getActive|activeWorkspaceId|activeRepositoryRoot)\b/u;
const IMPORTS_SELECTION_STORE = /["'][^"']*task-workspace\/active-store(?:\.js)?["']/u;

describe("coding runtime workspace ownership", () => {
  it("keeps Workbench selection access outside run paths", () => {
    const sources = readdirSync(CODING_RUNTIME_DIR).filter(
      (name) => name.endsWith(".ts") && !name.endsWith(".test.ts"),
    );
    expect(sources).toContain("productionRuntimeWorkspaceAuthority.ts");
    for (const name of sources) {
      const source = readFileSync(new URL(name, CODING_RUNTIME_DIR), "utf8");
      expect(source, name).not.toMatch(IMPORTS_SELECTION_STORE);
      if (!UI_SELECTION_MODULES.has(name)) expect(source, name).not.toMatch(READS_SELECTION);
    }
  });
});

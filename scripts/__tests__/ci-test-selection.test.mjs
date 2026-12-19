import { basename } from "node:path";
import { describe, expect, it } from "vitest";

import {
  coverageSelection,
  selectPackages,
  skippedTestPaths,
  workspaceGraph,
} from "../lib/ci-test-selection.mjs";
import { collectWorkspacePackages } from "../workspace-graph.mjs";

const workspaces = [
  ["keiko-editor", { name: "@keiko/editor", internalDeps: new Set() }],
  ["keiko-ui", { name: "@keiko/ui", internalDeps: new Set(["@keiko/editor"]) }],
  ["keiko-sdk", { name: "@keiko/sdk", internalDeps: new Set(["@keiko/ui"]) }],
  ["keiko-server", { name: "@keiko/server", internalDeps: new Set(["@keiko/sdk"]) }],
  ["keiko-security", { name: "@keiko/security", internalDeps: new Set() }],
];

describe("CI test selection", () => {
  it("includes the changed workspace and every reverse dependent", () => {
    const graph = workspaceGraph(workspaces);
    expect(selectPackages(graph, ["packages/keiko-editor/src/range.ts"])).toEqual([
      "keiko-editor",
      "keiko-sdk",
      "keiko-server",
      "keiko-ui",
    ]);
    expect(
      selectPackages(graph, [
        "packages/keiko-ui/src/app/components/desktop/widgets/cards/EditorBreadcrumbBar.tsx",
      ]),
    ).toEqual(["keiko-sdk", "keiko-server", "keiko-ui"]);
  });

  it("covers the real editor barrel consumers, including the server's test-only edge", async () => {
    const packages = await collectWorkspacePackages(".", { includeDevDependencies: true });
    const graph = workspaceGraph(packages.map((workspace) => [basename(workspace.dir), workspace]));
    expect(
      selectPackages(graph, ["packages/keiko-editor/src/components/EditorStatusBar.tsx"]),
    ).toEqual(["keiko-cli", "keiko-editor", "keiko-server", "keiko-ui"]);
  });

  it.each([
    "package.json",
    "package-lock.json",
    ".github/workflows/ci.yml",
    "scripts/lib/ci-test-selection.mjs",
    "src/index.ts",
    "tests/root.test.ts",
    "docs/release/release-policy.md",
    "packages/keiko-security/src/redaction.ts",
    "packages/keiko-server/src/store/new-module.ts",
    "packages/keiko-ui/src/lib/updater.ts",
    "packages/keiko-ui/src/lib/api.ts",
    "packages/keiko-ui/src/lib/coding-workbench-runtime-mutations.ts",
    "packages/keiko-ui/src/app/components/desktop/hooks/useCodingWorkbenchApprovalReview.ts",
    "packages/keiko-quality-intelligence/src/hardening/promptInjectionScrub.ts",
    "packages/keiko-editor/src/unreviewed.ts",
    "packages/keiko-editor/src/content-free-guard.ts",
    "packages/keiko-editor/src/../range.ts",
    "packages/keiko-editor/package.json",
    "packages/keiko-editor/src/package-lock.json",
    "packages/unknown/src/index.ts",
  ])("falls back to every suite for %s even in an otherwise scoped diff", (path) => {
    expect(
      selectPackages(workspaceGraph(workspaces), ["packages/keiko-editor/src/range.ts", path]),
    ).toBeNull();
  });

  it("rejects ambiguous workspace graphs and treats an empty diff as full", () => {
    expect(() => workspaceGraph([...workspaces, ["duplicate", workspaces[0][1]]])).toThrow();
    expect(selectPackages(workspaceGraph(workspaces), [])).toBeNull();
    expect(() => coverageSelection('["unknown"]')).toThrow();
    expect(() => coverageSelection("[]")).toThrow();
    expect(coverageSelection("")).toBeNull();
  });

  it("records skipped workspace and script tests while keeping root integration and dependents", () => {
    expect(
      skippedTestPaths(
        [
          "packages/keiko-editor/src/Editor.test.tsx",
          "packages/keiko-ui/src/app/page.test.tsx",
          "packages/keiko-sdk/src/index.test.ts",
          "packages/keiko-security/src/index.test.ts",
          "packages/keiko-security/src/ignored.test.tsx",
          "scripts/__tests__/one.test.mjs",
          "scripts/production.mjs",
          "tests/integration.test.ts",
        ],
        ["keiko-sdk"],
      ),
    ).toEqual([
      "packages/keiko-editor/src/Editor.test.tsx",
      "packages/keiko-security/src/index.test.ts",
      "packages/keiko-ui/src/app/page.test.tsx",
      "scripts/__tests__/one.test.mjs",
    ]);
  });
});

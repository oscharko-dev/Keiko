import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { URL, fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));
const retired = new Set([
  "createNodeGitPullRequestAdapter",
  "createNodeGitMergeAdapter",
  "createNodeGitCiReader",
  "createNodeGitJourneyReader",
  "prepareGitHubPushAuthentication",
  "gitCredentialHelperCommand",
  "buildPrCreateArgv",
  "buildPrUpdateArgv",
  "buildMergeArgv",
]);

function productionModules(relativeDir, admits = () => true) {
  return readdirSync(join(root, relativeDir), { withFileTypes: true })
    .filter(({ name }) => name !== "test-support" && !name.endsWith("-regression"))
    .flatMap((entry) => {
      const location = `${relativeDir}/${entry.name}`;
      if (entry.isDirectory()) return productionModules(location, admits);
      if (
        !entry.name.endsWith(".ts") ||
        /(?:\.test|\.bench|_support|test-support)\.ts$/u.test(entry.name)
      )
        return [];
      return admits(entry.name) ? [location] : [];
    });
}

function retiredExecutors(location, text) {
  const parsed = ts.createSourceFile(location, text, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    if (ts.isIdentifier(node) && retired.has(node.text)) found.push(node.text);
    if (
      ts.isStringLiteralLike(node) &&
      (node.text === "gh" || node.text.includes("auth git-credential"))
    ) {
      found.push("GitHub CLI command");
    }
    ts.forEachChild(node, visit);
  };
  visit(parsed);
  return found;
}

describe("Git Delivery and Coding Workbench own no GitHub CLI executors", () => {
  it("keeps retired CLI adapters out of production source and package barrels", () => {
    const files = [
      ...productionModules(
        "packages/keiko-tools/src",
        (name) => name.startsWith("git-") || name === "index.ts",
      ),
      ...productionModules("packages/keiko-server/src/gitDelivery"),
      ...productionModules("packages/keiko-server/src/coding-context"),
      "packages/keiko-server/src/coding-runtime/productionDraftDeliveryDependencies.ts",
      "packages/keiko-server/src/gitChangeRoutes.ts",
    ];
    expect(files).toContain("packages/keiko-tools/src/git-publish-node.ts");
    expect(files).toContain("packages/keiko-server/src/gitDelivery/githubPushPreparation.ts");
    expect(
      files.flatMap((location) =>
        retiredExecutors(location, readFileSync(join(root, location), "utf8")).map(
          (name) => `${location}: ${name}`,
        ),
      ),
    ).toEqual([]);
  });

  it.each([
    [
      "export const createNodeGitMergeAdapter = createConnectorAdapter",
      "createNodeGitMergeAdapter",
    ],
    ['runCommand({ command: "gh" })', "GitHub CLI command"],
    ["const helper = `!fixed auth git-credential`", "GitHub CLI command"],
  ])("rejects %s", (source, violation) => {
    expect(retiredExecutors("fixture.ts", source)).toContain(violation);
  });
});

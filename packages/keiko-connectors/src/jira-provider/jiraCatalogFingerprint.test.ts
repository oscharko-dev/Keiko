import { expect, it } from "vitest";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { jiraOperationForTool } from "./jiraManagedProvider.js";
import { jiraOperationDefinitions } from "./jiraOperationRegistry.js";
import { JIRA_TOOL_GUIDANCE } from "./jiraToolGuidance.js";

it("preserves every Jira operation contract and the shared tool guidance", () => {
  const operations = jiraOperationDefinitions().map(({ tool, identity }) => {
    const operation = jiraOperationForTool(tool);
    if (operation === undefined) throw new TypeError(`Missing Jira operation: ${tool}`);
    const { inputSchema, resultSchema, description } = operation.declaration.descriptor;
    return {
      tool,
      identity,
      contractDigest: operation.binding.contractDigest,
      inputSchema,
      resultSchema,
      description,
    };
  });

  const fingerprint = sha256Hex(canonicalise({ operations, guidance: JIRA_TOOL_GUIDANCE }));
  expect(fingerprint).toBe("c43aaa545179e43e353fa7b7bd6eb5ef9000199b03da17329955fd8db9c69c16");
});

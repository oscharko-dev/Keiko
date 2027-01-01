import { expect, it } from "vitest";
import type { ManagedMcpToolDeclaration } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { CODING_JIRA_SERVER_NAME } from "../../packages/keiko-server/src/coding-runtime/codingJiraPodBinding.js";
import {
  JIRA_OUT_OF_RELEASE_GUIDANCE,
  createJiraCatalogDiscoveryProvider,
} from "../../packages/keiko-server/src/atlassian/jiraDiscoveryComposition.js";
import { JIRA_DEFAULT_CATALOG_TOOLS } from "../../packages/keiko-server/src/atlassian/jiraChatCatalogRuntime.js";
import {
  isCurrentJiraOperationBinding,
  jiraOperationForTool,
} from "@oscharko-dev/keiko-connectors/jira-provider";
import { jiraOperationDefinitions } from "@oscharko-dev/keiko-connectors/jira-operation-registry";
import { JIRA_OPERATION_SUMMARIES } from "../../packages/keiko-connectors/src/jira-provider/jiraOperationSummaries.generated.js";
import { JIRA_TOOL_GUIDANCE } from "@oscharko-dev/keiko-connectors/jira-tool-guidance";

function discoveryDeclarations(
  options?: Parameters<typeof createJiraCatalogDiscoveryProvider>[0],
): readonly ManagedMcpToolDeclaration[] {
  return createJiraCatalogDiscoveryProvider(options)
    .tools()
    .map(({ name, risk, title, annotations, descriptor }) => ({
      name,
      risk,
      title,
      annotations,
      descriptor,
    }));
}

it("preserves the complete Jira catalog and shared tool guidance", () => {
  const operations = jiraOperationDefinitions().map(({ tool, identity }) => {
    const operation = jiraOperationForTool(tool);
    if (operation === undefined) throw new TypeError(`Missing Jira operation: ${tool}`);
    const { annotations, descriptor, risk, title } = operation.declaration;
    const { inputSchema, resultSchema, description } = descriptor;
    return {
      tool,
      identity,
      contractDigest: operation.binding.contractDigest,
      annotations,
      risk,
      title,
      inputSchema,
      resultSchema,
      description,
    };
  });
  const fingerprint = sha256Hex(
    canonicalise({
      operations,
      discovery: discoveryDeclarations(),
      codingDiscovery: discoveryDeclarations({
        nativeToolNames: true,
        callNamespace: CODING_JIRA_SERVER_NAME,
      }),
      summaries: JIRA_OPERATION_SUMMARIES,
      outOfReleaseGuidance: JIRA_OUT_OF_RELEASE_GUIDANCE,
      defaultCatalog: [...JIRA_DEFAULT_CATALOG_TOOLS],
      guidance: JIRA_TOOL_GUIDANCE,
    }),
  );
  expect(fingerprint).toBe("057273bf1277269ae51568502a3e8c25859cb225914f14f71f36b5a32d3e66c4");
});

it("still accepts a saved edit binding after adding create identity conflicts", () => {
  const savedEdit = {
    identity: "PUT /rest/api/2/issue/{issueIdOrKey}",
    contractDigest: "66c35212d8bb3c2e084b920d08b9193f91a7a8fe1f2bc9b736b57fcce2f72bfb",
  };
  expect(isCurrentJiraOperationBinding("jira.edit", savedEdit)).toBe(true);
});

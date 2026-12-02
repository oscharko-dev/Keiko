import { expect, it } from "vitest";
import type { ManagedMcpToolDeclaration } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { CODING_JIRA_SERVER_NAME } from "../../packages/keiko-server/src/coding-runtime/codingJiraPodBinding.js";
import {
  JIRA_OUT_OF_RELEASE_GUIDANCE,
  createJiraCatalogDiscoveryProvider,
} from "../../packages/keiko-server/src/atlassian/jiraDiscoveryComposition.js";
import { JIRA_DEFAULT_CATALOG_TOOLS } from "../../packages/keiko-server/src/atlassian/jiraChatCatalogRuntime.js";
import { jiraOperationForTool } from "@oscharko-dev/keiko-connectors/jira-provider";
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
  expect(fingerprint).toBe("dd44148c82f1331e210141179608d018cf589e907a34f53593f1c106bb97ceae");
});

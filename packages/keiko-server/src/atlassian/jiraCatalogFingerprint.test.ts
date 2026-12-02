import { expect, it } from "vitest";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import {
  JIRA_OUT_OF_RELEASE_GUIDANCE,
  createJiraCatalogDiscoveryProvider,
} from "./jiraCatalogDiscovery.js";
import { JIRA_DEFAULT_CATALOG_TOOLS } from "./jiraChatCatalogRuntime.js";
import { jiraOperationForTool } from "./jiraManagedProvider.js";
import { jiraOperationDefinitions } from "./jiraOperationRegistry.js";
import { JIRA_OPERATION_SUMMARIES } from "./jiraOperationSummaries.generated.js";
import { JIRA_TOOL_GUIDANCE } from "./jiraToolGuidance.js";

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
  const discovery = createJiraCatalogDiscoveryProvider()
    .tools()
    .map(({ name, risk, title, annotations, descriptor }) => ({
      name,
      risk,
      title,
      annotations,
      descriptor,
    }));

  const fingerprint = sha256Hex(
    canonicalise({
      operations,
      discovery,
      summaries: JIRA_OPERATION_SUMMARIES,
      outOfReleaseGuidance: JIRA_OUT_OF_RELEASE_GUIDANCE,
      defaultCatalog: [...JIRA_DEFAULT_CATALOG_TOOLS],
      guidance: JIRA_TOOL_GUIDANCE,
    }),
  );
  expect(fingerprint).toBe("e46fb9bbefede33959c946b70c6427a8b97363981675a0831107496dcb10c636");
});

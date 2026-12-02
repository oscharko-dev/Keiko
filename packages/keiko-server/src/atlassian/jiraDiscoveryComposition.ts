import {
  createJiraCatalogDiscoveryProvider as createDiscoveryProvider,
  jiraToolsForIdentities as projectIdentities,
  type JiraCatalogDiscoveryContext,
  type JiraCatalogDiscoveryOptions,
  type JiraDiscoveryDispatch,
} from "@oscharko-dev/keiko-connectors/jira-discovery";
import type { ManagedMcpProvider } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { CatalogDispatchFault, requireDispatch } from "../tool-catalog/catalogToolErrors.js";

export {
  JIRA_CATALOG_DISCOVERY_TOOLS,
  JIRA_OUT_OF_RELEASE_GUIDANCE,
  jiraOperationNameKey,
  resolveNamedOperation,
  type JiraCatalogDiscoveryContext,
  type JiraCatalogDiscoveryToolName,
} from "@oscharko-dev/keiko-connectors/jira-discovery";

const dispatch: JiraDiscoveryDispatch = {
  require: requireDispatch,
  faultReason: (error) => (error instanceof CatalogDispatchFault ? error.reason : undefined),
};

export function createJiraCatalogDiscoveryProvider(
  options?: JiraCatalogDiscoveryOptions,
): ManagedMcpProvider<JiraCatalogDiscoveryContext> {
  return createDiscoveryProvider(dispatch, options);
}

export function jiraToolsForIdentities(identities: readonly string[]): readonly string[] {
  return projectIdentities(identities, dispatch);
}

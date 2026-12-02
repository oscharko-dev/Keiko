import type {
  JiraDraftBatchExecutor,
  JiraDraftToolDeps,
  JiraManagedConnection,
  JiraManagedMutationExecutor,
  JiraReportToolDeps,
} from "@oscharko-dev/keiko-connectors";
import {
  createJiraProviderForCatalog as createProvider,
  type JiraProviderActivity,
} from "@oscharko-dev/keiko-connectors/jira-provider";
import type {
  JiraManagedReadToolName,
  JiraMutationOperation,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpProvider,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  isJiraProviderRefusalReason,
  recordJiraProviderCall,
  recordJiraReleaseScopeRefusal,
} from "./jiraOperationActivity.js";

export {
  isCurrentJiraOperationBinding,
  jiraDeclarationForTool,
  jiraOperationBindingForTool,
  jiraOperationContracts,
  jiraOperationForTool,
} from "@oscharko-dev/keiko-connectors/jira-provider";

const activity: JiraProviderActivity = {
  recordCall: (correlationId, operation, outcome, refusal) => {
    recordJiraProviderCall(
      correlationId,
      operation,
      outcome,
      isJiraProviderRefusalReason(refusal) ? refusal : undefined,
    );
  },
  recordReleaseScopeRefusal: recordJiraReleaseScopeRefusal,
};

export function createJiraProviderForCatalog<Context extends ManagedMcpInvocationContext>(
  connection: (context: Context) => JiraManagedConnection | Promise<JiraManagedConnection>,
  tools?: readonly (JiraManagedReadToolName | JiraMutationOperation)[],
  executeMutation?: JiraManagedMutationExecutor<Context>,
  report?: JiraReportToolDeps<Context>,
  draft?: JiraDraftToolDeps<Context>,
  batch?: JiraDraftBatchExecutor<Context>,
): ManagedMcpProvider<Context> {
  return createProvider(connection, tools, executeMutation, report, draft, batch, activity);
}

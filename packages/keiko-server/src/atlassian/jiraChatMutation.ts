import {
  executeJournaledJiraMutation,
  type JiraMutationExecution,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { recordJiraTemplateAttempt } from "./jiraTemplateLog.js";

export type JiraChatMutationExecution = Omit<
  JiraMutationExecution,
  "recordFailure" | "recordAttempt"
>;

export function executeJiraChatMutation(
  source: JiraChatMutationExecution,
): Promise<ManagedMcpToolResult> {
  return executeJournaledJiraMutation({
    ...source,
    recordAttempt: recordJiraTemplateAttempt,
    recordFailure: (correlationId, error) => {
      emitServerDiagnostic(
        undefined,
        serverDiagnosticFromError({
          correlationId,
          operation: "jira.mutation-execution-failed",
          source: "jira-chat-mutation",
          error,
          redact: () => "server-operation-failed",
        }),
      );
    },
  });
}

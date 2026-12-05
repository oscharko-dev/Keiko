import { randomUUID } from "node:crypto";
import {
  checkJiraManagedMutation,
  type JiraManagedConnection,
  type JiraManagedMutationExecutor,
} from "@oscharko-dev/keiko-connectors";
import {
  createJiraProviderForCatalog,
  jiraStandaloneGuidance,
  type JiraProviderActivity,
} from "@oscharko-dev/keiko-connectors/jira-provider";
import {
  jiraAttemptToolResult,
  jiraMutationToolResult,
} from "@oscharko-dev/keiko-connectors/jira-mutation-result";
import {
  executeJournaledJiraMutation,
  type JiraChatToolMutationIntent,
  type JiraMutationExecution,
} from "@oscharko-dev/keiko-connector-runtime/journal";
import {
  JIRA_MANAGED_READ_TOOLS,
  JIRA_MUTATION_OPERATIONS,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { ConnectorConfirmation, ConnectorMcpInvocation } from "@oscharko-dev/keiko-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { JiraConfig } from "./config.js";
import type { ApplicationPorts, ConnectorApplication } from "./application.js";
import { recordStandalone } from "./activity.js";
import { standaloneCatalog } from "./catalog.js";
import { persistedDrafts } from "./drafts.js";
import { jiraHttp } from "./jira-http.js";
import { jiraTemplates } from "./jira-templates.js";

type Executor = JiraManagedMutationExecutor<ConnectorMcpInvocation>;
type ExecuteArguments = Parameters<Executor>;

function activity(log: ApplicationPorts["state"]["log"]): JiraProviderActivity {
  return {
    recordCall: (correlationId, _operation, outcome): void => {
      recordStandalone(
        log,
        "jira",
        correlationId,
        "operation",
        outcome === "completed" ? "ready" : "failed",
      );
    },
    recordReleaseScopeRefusal: (correlationId): void => {
      recordStandalone(log, "jira", correlationId, "operation", "refused");
    },
  };
}

function mutationIntent(
  identity: string,
  [operation, args, context]: ExecuteArguments,
): JiraChatToolMutationIntent {
  const digest = sha256Hex(canonicalise([identity, operation, args]));
  return {
    invocationId: digest,
    chatId: identity,
    userMessageId: digest,
    turnRef: digest,
    actorId: identity,
    authorityDigest: identity,
    actionDigest: digest,
    operation,
    podId: "standalone",
    bindingGeneration: 1,
    credentialGeneration: 1,
    correlationId: context.correlationId,
  };
}

function approval(decision: ConnectorConfirmation): (() => boolean) | undefined {
  if (decision.decision === "unsupported") return () => true;
  if (decision.decision !== "accepted") return undefined;
  let claimed = false;
  return () => {
    if (claimed) return decision.current();
    claimed = decision.consume();
    return claimed;
  };
}

type Context = ReturnType<typeof jiraConnections>;
function journaledJira(config: JiraConfig, ports: ApplicationPorts, connection: Context): Executor {
  const identity = sha256Hex(canonicalise(["jira-data-center", config.url]));
  const { log } = ports.state;
  const journal = ports.state.journal(
    (intent) => config.writesEnabled && intent.chatId === identity,
  );
  return async (...call) => {
    const [operation, args, context, execute] = call;
    if (!config.writesEnabled || !context.beforeEffect())
      return jiraMutationToolResult("not-dispatched", "permission-denied");
    const intent = mutationIntent(identity, call);
    const base: Omit<JiraMutationExecution, "beforeMutation"> = {
      journal,
      intent,
      beforeEffect: context.beforeEffect,
      httpPortFactory: (lifecycle) => connection.http(context, lifecycle),
      execute: (http) => execute(http),
      recordFailure: (id) => {
        recordStandalone(log, "jira", id, "mutation", "failed");
      },
      recordAttempt: (id, _operation, attempt) => {
        if (!attempt.ok) recordStandalone(log, "jira", id, "mutation", "refused");
      },
    };
    if (journal.find(intent.invocationId)?.phase !== undefined)
      return executeJournaledJiraMutation({ ...base, beforeMutation: () => false });
    const checked = await checkJiraManagedMutation(
      operation,
      args,
      context,
      connection.resolve(context),
    );
    if (!checked.ok) return jiraAttemptToolResult("rejected", checked);
    const decision = await context.confirm({
      digest: sha256Hex(canonicalise([intent.actionDigest, connection.library(context).digest])),
      message: `Confirm ${operation} on ${config.url} with these exact arguments.\n\n${JSON.stringify(args, null, 2)}`,
    });
    const beforeMutation = approval(decision);
    if (beforeMutation === undefined) return jiraMutationToolResult("not-dispatched", "cancelled");
    return executeJournaledJiraMutation({ ...base, beforeMutation });
  };
}

function jiraConnections(
  config: JiraConfig,
  ports: ApplicationPorts,
  fetchImpl?: typeof fetch,
): {
  readonly http: ReturnType<typeof jiraHttp>;
  readonly library: (context: ConnectorMcpInvocation) => ReturnType<typeof jiraTemplates>;
  readonly resolve: (context: ConnectorMcpInvocation) => JiraManagedConnection;
} {
  const http = jiraHttp(config, ports, fetchImpl);
  const held = new WeakMap<ConnectorMcpInvocation, ReturnType<typeof jiraTemplates>>();
  const library = (context: ConnectorMcpInvocation): ReturnType<typeof jiraTemplates> => {
    const existing = held.get(context);
    if (existing !== undefined) return existing;
    const loaded = jiraTemplates(config, ports.credential.assertNoCredential, () => {
      recordStandalone(ports.state.log, "jira", context.correlationId, "template", "refused");
    });
    held.set(context, loaded);
    return loaded;
  };
  return {
    http,
    library,
    resolve: (context) => ({
      baseUrl: config.url,
      deployment: "data-center",
      http: http(context),
      ...(config.templateDirectory === undefined ? {} : { issueTemplates: () => library(context) }),
    }),
  };
}

export function composeJira(
  config: JiraConfig,
  ports: ApplicationPorts,
  fetchImpl?: typeof fetch,
): ConnectorApplication {
  const connection = jiraConnections(config, ports, fetchImpl);
  const operations = JIRA_MANAGED_READ_TOOLS.filter((name) => name !== "jira.draft-batch");
  return {
    instructions: jiraStandaloneGuidance,
    templates: (signal): ReturnType<ConnectorApplication["templates"]> => {
      signal.throwIfAborted();
      const id = randomUUID();
      const loaded = jiraTemplates(config, ports.credential.assertNoCredential, () => {
        recordStandalone(ports.state.log, "jira", id, "template", "refused");
      });
      return Promise.resolve(loaded.prompts);
    },
    provider: standaloneCatalog(
      createJiraProviderForCatalog<ConnectorMcpInvocation>(
        activity(ports.state.log),
        connection.resolve,
        config.writesEnabled ? [...operations, ...JIRA_MUTATION_OPERATIONS] : operations,
        config.writesEnabled ? journaledJira(config, ports, connection) : undefined,
        undefined,
        {
          store: persistedDrafts(ports.state.db),
          owner: () => sha256Hex(canonicalise(["jira-data-center", config.url])),
        },
      ),
      ["jira.issue"],
      config.writesEnabled,
    ),
  };
}

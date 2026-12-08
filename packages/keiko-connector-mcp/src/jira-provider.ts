import { randomUUID } from "node:crypto";
import {
  checkJiraManagedMutation,
  parseJsonRecord,
  type AtlassianHttpBodyResult,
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
import type { ConnectorConfirmation } from "@oscharko-dev/keiko-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { InputError, type JiraConfig } from "./config.js";
import type { ApplicationPorts, ConnectorApplication } from "./application.js";
import { recordStandalone, type TargetFailure } from "./activity.js";
import { standaloneCatalog, StandaloneWriteRefusal, type StandaloneInvocation } from "./catalog.js";
import { persistedDrafts } from "./drafts.js";
import { findUnsettledJiraEffect, jiraEffectGuard, type EarlierEffect } from "./jira-effects.js";
import { jiraHttp, type JiraCallContext } from "./jira-http.js";
import { jiraTemplates } from "./jira-templates.js";

type Executor = JiraManagedMutationExecutor<StandaloneInvocation>;
type ExecuteArguments = Parameters<Executor>;
type IdentityContext = JiraCallContext & Pick<StandaloneInvocation, "signal">;
type JiraIdentity = (context: IdentityContext) => Promise<string>;
const JIRA_IDENTITY_FAILURE =
  "Jira identity verification failed. Check the URL, credential and TLS trust, then retry.";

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
  key: string,
  [operation, args, context]: ExecuteArguments,
): JiraChatToolMutationIntent {
  const digest = sha256Hex(canonicalise([identity, operation, args]));
  const invocationId = sha256Hex(canonicalise([identity, key]));
  return {
    invocationId,
    chatId: identity,
    userMessageId: invocationId,
    turnRef: invocationId,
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

function approval(
  decision: ConnectorConfirmation,
  unconfirmedWrites: boolean,
): (() => boolean) | undefined {
  if (decision.decision === "unsupported")
    return unconfirmedWrites ? (): boolean => true : undefined;
  if (decision.decision !== "accepted") return undefined;
  let claimed = false;
  return () => {
    if (claimed) return decision.current();
    claimed = decision.consume();
    return claimed;
  };
}

type Context = ReturnType<typeof jiraConnections>;

function refuseUnsupportedConfirmation(
  state: ApplicationPorts["state"],
  correlationId: string,
): never {
  recordStandalone(state.log, "jira", correlationId, "mutation", "refused");
  throw new StandaloneWriteRefusal({
    reason: "confirmation-unavailable",
    guidance: "Use a client that can display and relay the exact Jira confirmation.",
  });
}

function journaledJira(
  config: JiraConfig,
  ports: ApplicationPorts,
  connection: Context,
  identity: JiraIdentity,
): Executor {
  return async (...call) => {
    const [, , context] = call;
    if (!config.writesEnabled || !context.beforeEffect())
      return jiraMutationToolResult("not-dispatched", "permission-denied");
    if (context.writeKey === undefined)
      return jiraMutationToolResult("not-dispatched", "malformed-payload");
    const actor = await identity(context).catch(() => undefined);
    if (actor === undefined) return jiraMutationToolResult("pending", "unavailable");
    const guard = ports.state.guardJiraWrite();
    if (guard === undefined) {
      recordStandalone(
        ports.state.log,
        "jira",
        context.correlationId,
        "mutation",
        "not-dispatched",
      );
      return jiraMutationToolResult("pending", "unavailable");
    }
    try {
      const journal = ports.state.journal(
        (intent) => config.writesEnabled && intent.chatId === actor,
      );
      return await executeJiraWrite(
        { ports, journal, connection },
        mutationIntent(actor, context.writeKey, call),
        config,
        call,
      );
    } finally {
      guard.close();
    }
  };
}

interface JiraWrite {
  readonly ports: ApplicationPorts;
  readonly journal: ReturnType<ApplicationPorts["state"]["journal"]>;
  readonly connection: Context;
}

function jiraExecution(
  { ports, journal, connection }: JiraWrite,
  intent: JiraChatToolMutationIntent,
  [, , context, execute]: ExecuteArguments,
): Omit<JiraMutationExecution, "beforeMutation"> {
  const {
    state: { log },
  } = ports;
  return {
    journal,
    intent,
    reportUnsettledOutcome: true,
    beforeEffect: context.beforeEffect,
    httpPortFactory: (lifecycle) => connection.http(context, lifecycle),
    execute: (http) => execute(http),
    recordFailure: (id): void => {
      recordStandalone(log, "jira", id, "mutation", "failed");
    },
    recordAttempt: (id, _operation, attempt): void => {
      if (!attempt.ok) recordStandalone(log, "jira", id, "mutation", "refused");
    },
  };
}

async function executeJiraWrite(
  write: JiraWrite,
  intent: JiraChatToolMutationIntent,
  config: JiraConfig,
  call: ExecuteArguments,
): ReturnType<Executor> {
  const { ports, journal } = write;
  const base = jiraExecution(write, intent, call);
  const previous = priorJiraIntent(ports.state, journal, intent, base.recordFailure);
  if (typeof previous !== "string") refuseEarlierEffect(ports.state, intent, previous);
  if (previous === "unavailable") return jiraMutationToolResult("pending", "unavailable");
  if (previous === "conflict") return jiraMutationToolResult("not-dispatched", "conflict");
  if (previous === "replay")
    return await executeJournaledJiraMutation({ ...base, beforeMutation: () => false });
  return await executeFreshJiraWrite(write, base, config, call);
}

async function executeFreshJiraWrite(
  { ports, connection }: JiraWrite,
  base: ReturnType<typeof jiraExecution>,
  config: JiraConfig,
  call: ExecuteArguments,
): ReturnType<Executor> {
  const { intent } = base;
  const [operation, args, context] = call;
  if (!config.unconfirmedWrites && context.supportsConfirmation === false)
    refuseUnsupportedConfirmation(ports.state, context.correlationId);
  const checked = await checkJiraManagedMutation(
    operation,
    args,
    context,
    connection.resolve(context),
  );
  if (!checked.ok) return jiraAttemptToolResult("rejected", checked);
  const decision = await context.confirm(jiraConfirmation(config, connection, call, intent));
  if (decision.decision === "unsupported" && !config.unconfirmedWrites)
    refuseUnsupportedConfirmation(ports.state, context.correlationId);
  const beforeMutation = approval(decision, config.unconfirmedWrites);
  if (beforeMutation === undefined) return jiraMutationToolResult("not-dispatched", "cancelled");
  const effect = jiraEffectGuard(ports.state.db, intent);
  const result = await executeJournaledJiraMutation({
    ...base,
    beforeMutation,
    beforePrimaryDispatch: effect.admit,
  });
  const earlier = effect.blocker();
  if (earlier !== undefined) refuseEarlierEffect(ports.state, intent, earlier);
  return result;
}

function refuseEarlierEffect(
  state: ApplicationPorts["state"],
  intent: JiraChatToolMutationIntent,
  effect: EarlierEffect,
): never {
  recordStandalone(state.log, "jira", intent.correlationId, "mutation", "refused", effect);
  throw new StandaloneWriteRefusal({
    reason: "earlier-effect-unsettled",
    ...effect,
    guidance: "Verify the earlier Jira effect before attempting this operation again.",
  });
}

function jiraConfirmation(
  config: JiraConfig,
  connection: Context,
  [operation, args, context]: ExecuteArguments,
  intent: JiraChatToolMutationIntent,
): Parameters<StandaloneInvocation["confirm"]>[0] {
  const { digest: template } = connection.library(context);
  return {
    digest: sha256Hex(canonicalise([intent.invocationId, intent.actionDigest, template])),
    message: `Confirm ${operation} on ${config.url} with these exact arguments.\n\n${JSON.stringify(args, null, 2)}`,
  };
}

function priorJiraIntent(
  state: ApplicationPorts["state"],
  journal: NonNullable<JiraMutationExecution["journal"]>,
  intent: JiraChatToolMutationIntent,
  recordFailure: JiraMutationExecution["recordFailure"],
): "fresh" | "replay" | "conflict" | "unavailable" | EarlierEffect {
  try {
    const existing = journal.find(intent.invocationId);
    if (existing !== undefined && existing.actionDigest !== intent.actionDigest) return "conflict";
    // The interprocess write guard proves no live executor owns an earlier reservation.
    const abandoned = state.db
      .prepare(
        `SELECT invocation_id AS id FROM chat_tool_mutations
       WHERE chat_id=? AND action_digest=? AND source_kind='jira' AND phase='prepared'`,
      )
      .get(intent.chatId, intent.actionDigest);
    if (typeof abandoned?.id === "string")
      journal.settle(abandoned.id, "not-dispatched", undefined, undefined, { reason: "cancelled" });
    if (existing !== undefined) return "replay";
    return findUnsettledJiraEffect(state.db, intent) ?? "fresh";
  } catch (error) {
    recordFailure(intent.correlationId, error);
    return "unavailable";
  }
}

function jiraConnections(
  config: JiraConfig,
  ports: ApplicationPorts,
  fetchImpl?: typeof fetch,
): {
  readonly http: ReturnType<typeof jiraHttp>;
  readonly library: (context: StandaloneInvocation) => ReturnType<typeof jiraTemplates>;
  readonly resolve: (context: StandaloneInvocation) => JiraManagedConnection;
} {
  const http = jiraHttp(config, ports, fetchImpl);
  const held = new WeakMap<StandaloneInvocation, ReturnType<typeof jiraTemplates>>();
  const library = (context: StandaloneInvocation): ReturnType<typeof jiraTemplates> => {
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

function jiraActor(config: JiraConfig, ports: ApplicationPorts, connection: Context): JiraIdentity {
  let actor: string | undefined;
  return async (context) => {
    if (actor !== undefined) return actor;
    const identity = await readJiraActor(config, ports, connection, context);
    const { correlationId } = context;
    const log = ports.state.log;
    if ("targetFailure" in identity) {
      recordStandalone(log, "jira", correlationId, "target-admission", "failed", identity);
      throw new InputError(JIRA_IDENTITY_FAILURE);
    }
    recordStandalone(log, "jira", correlationId, "target-admission", "ready");
    actor = sha256Hex(canonicalise(["jira-data-center", config.url, identity.key]));
    return actor;
  };
}

type ActorResult = { readonly key: string } | { readonly targetFailure: TargetFailure };

async function readJiraActor(
  config: JiraConfig,
  ports: ApplicationPorts,
  connection: Context,
  context: IdentityContext,
): Promise<ActorResult> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]);
  try {
    const http = connection.http(context);
    const result = await http({
      method: "GET",
      url: `${config.url}/rest/api/2/myself`,
      timeoutMs: 30_000,
      maxBodyBytes: 16_384,
      signal,
    });
    return parseJiraActor(result);
  } catch {
    recordStandalone(ports.state.log, "jira", context.correlationId, "target-admission", "failed", {
      targetFailure: signal.aborted ? "timeout" : "network",
    });
    throw new InputError(JIRA_IDENTITY_FAILURE);
  }
}

function parseJiraActor(result: AtlassianHttpBodyResult): ActorResult {
  if (result.kind === "timeout") return { targetFailure: "timeout" };
  if (result.kind === "network-error") return { targetFailure: result.reason ?? "network" };
  if (result.status !== 200) return { targetFailure: "http-response" };
  if (result.truncated) return { targetFailure: "response-too-large" };
  return parseActorDocument(result.bodyText);
}

function parseActorDocument(body: string): ActorResult {
  const actor = parseJsonRecord(body);
  return actor?.active === true &&
    typeof actor.key === "string" &&
    /^[^\p{Cc}]{1,255}$/u.test(actor.key)
    ? { key: actor.key }
    : { targetFailure: "invalid-identity" };
}

const CHECK_DEADLINE_MS = 60_000;

export async function composeJira(
  config: JiraConfig,
  ports: ApplicationPorts,
  fetchImpl?: typeof fetch,
): Promise<ConnectorApplication> {
  const connection = jiraConnections(config, ports, fetchImpl);
  const identity = jiraActor(config, ports, connection);
  // `--check` proves the connection: the identity read must succeed before the verdict.
  if (ports.check === true)
    await identity({
      correlationId: randomUUID(),
      signal: AbortSignal.timeout(CHECK_DEADLINE_MS),
      beforeEffect: () => true,
    });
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
      createJiraProviderForCatalog<StandaloneInvocation>(
        activity(ports.state.log),
        connection.resolve,
        config.writesEnabled ? [...operations, ...JIRA_MUTATION_OPERATIONS] : operations,
        config.writesEnabled ? journaledJira(config, ports, connection, identity) : undefined,
        undefined,
        {
          store: persistedDrafts(ports.state.db),
          owner: identity,
        },
      ),
      ["jira.issue"],
      config.writesEnabled,
      true,
    ),
  };
}

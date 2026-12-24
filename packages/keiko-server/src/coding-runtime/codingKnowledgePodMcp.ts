// Knowledge Pods in a Coding run. The human picks local Knowledge Pods (capsules or capsule
// sets) for the run; the run reads exactly those through Keiko's read-only Knowledge documents tool,
// served by Keiko's managed MCP relay like the Jira and GitHub Pods. OpenCode sees an ordinary MCP
// server: nothing here depends on its internals.
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { CodingWorkbenchKnowledgeScope } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import type { ManagedMcpTool } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { compareStrings } from "@oscharko-dev/keiko-contracts/runtime/comparators";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { correlationIdOrUnknown } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import { createKnowledgeDocumentsTool } from "../knowledgeDocumentsTool.js";
import {
  createKnowledgeRetrievalTurn,
  type KnowledgeRetrievalTurn,
} from "../knowledge-retrieval-turn.js";
import { openKnowledgeStoreForDeps } from "../local-knowledge-store-open.js";
import { knowledgeScopesAvailable, type RequirementScopeQuery } from "../requirement-inventory.js";
import { KNOWLEDGE_DOCUMENTS_TOOL } from "../requirementsToolName.js";
import type { RequirementsToolContext } from "../requirementsTool.js";
import type { CodingJiraConnections } from "./codingJiraPodMcp.js";
import {
  CODING_RUN_TOOL_LOG_OUTCOME_FIELDS,
  CODING_RUN_TOOL_LOG_SHAPE,
  CodingRunToolRelay,
  type CodingRunToolConnections,
  type CodingRunToolInvocationContext,
  closeAllRuns,
  closeBoundRun,
  codingRunToolServerDefinition,
  type CodingRunToolAuthority,
} from "./codingRunToolRelay.js";
import type { CodingRuntimeTaskDispatcher } from "./productionCodingRuntimeHost.js";

export const CODING_KNOWLEDGE_SERVER_NAME = "keiko-knowledge";
/**
 * The Chat id a Coding run's Knowledge reads carry: no Chat exists and the run's selection decides
 * the scope; one id per run, so no chat-keyed state can be shared between runs.
 */
function codingKnowledgeReader(runId: string): string {
  return `coding-run:${runId}`;
}
const TOOLS: Readonly<Record<string, "read">> = Object.freeze({
  [KNOWLEDGE_DOCUMENTS_TOOL]: "read",
});

/** The Knowledge Pods a run was started with, canonical order, and their digest. */
export interface CodingKnowledgePodBinding {
  readonly scopes: readonly CodingWorkbenchKnowledgeScope[];
  readonly digest: string;
}

export type CodingKnowledgeRunAuthority = CodingRunToolAuthority;

export type CodingKnowledgeBindOutcome =
  "completed" | "unsupported-runtime" | "pod-unavailable" | "confirmation-unconfirmed";

export interface CodingKnowledgePods {
  readonly attach: (deps: UiHandlerDeps) => void;
  /** The run's binding when every selected Pod still exists and holds no refused scope. */
  readonly resolve: (
    runId: string,
    scopes: readonly CodingWorkbenchKnowledgeScope[],
  ) => CodingKnowledgePodBinding | undefined;
  readonly recordBind: (runId: string, result: CodingKnowledgeBindOutcome, count?: number) => void;
  readonly connections: (
    base: CodingJiraConnections | undefined,
    binding: CodingKnowledgePodBinding,
    authority: CodingKnowledgeRunAuthority,
    modelWindowTokens?: number,
  ) => CodingRunToolConnections;
  /** A message of the person starts a new search turn of the run. */
  readonly newSearchTurn: (runId: string) => void;
  readonly closeRun: (runId: string) => Promise<void>;
  readonly close: () => Promise<void>;
}

type KnowledgeContext = RequirementsToolContext & CodingRunToolInvocationContext;

// ─── Activity Log ───────────────────────────────────────────────────────────────────────────────

const KNOWLEDGE_POD_REASONS = [
  "unsupported-runtime",
  "pod-unavailable",
  "confirmation-unconfirmed",
] as const;

const CODING_KNOWLEDGE_POD_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-runtime.knowledge-pod",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-runtime.codingKnowledgePodMcp.recordCodingKnowledgePod",
  fields: {
    action: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["bind", "unbind", "search-turn"],
    },
    reason: {
      type: "string",
      dataClass: "closed-enum",
      required: false,
      values: [...KNOWLEDGE_POD_REASONS],
    },
    // How many Knowledge Pods the run was bound to; never their ids or names.
    count: { type: "integer", dataClass: "count", required: false },
    ...CODING_RUN_TOOL_LOG_OUTCOME_FIELDS,
  },
  ...CODING_RUN_TOOL_LOG_SHAPE,
  failureClasses: ["coding-runtime-knowledge-pod"],
  proofIds: ["coding-runtime.knowledge-pod.body-free"],
});

function recordCodingKnowledgePod(
  log: ServerLogSink | undefined,
  runId: string,
  action: "bind" | "unbind" | "search-turn",
  reason: (typeof KNOWLEDGE_POD_REASONS)[number] | undefined,
  count?: number,
): void {
  log?.write(
    activityLogEvent(
      CODING_KNOWLEDGE_POD_OPERATION,
      { correlationId: runId, level: reason === undefined ? "info" : "warn" },
      {
        action,
        outcome: reason === undefined ? "completed" : "refused",
        completeness: "complete",
        loss: "none",
        ...(reason === undefined ? {} : { reason }),
        ...(count === undefined ? {} : { count }),
      },
    ),
  );
}

// ─── Binding ────────────────────────────────────────────────────────────────────────────────────

function scopeKey(scope: CodingWorkbenchKnowledgeScope): string {
  return scope.kind === "capsule"
    ? `capsule:${scope.capsuleId}`
    : `capsule-set:${scope.capsuleSetId}`;
}

function canonicalScopes(
  scopes: readonly CodingWorkbenchKnowledgeScope[],
): readonly CodingWorkbenchKnowledgeScope[] {
  const byKey = new Map(scopes.map((scope) => [scopeKey(scope), scope] as const));
  return [...byKey]
    .sort(([left], [right]) => compareStrings(left, right))
    .map(([, scope]) => scope);
}

function scopeQuery(scope: CodingWorkbenchKnowledgeScope): RequirementScopeQuery {
  return scope.kind === "capsule"
    ? { capsuleId: scope.capsuleId as RequirementScopeQuery["capsuleId"] }
    : { capsuleSetId: scope.capsuleSetId as RequirementScopeQuery["capsuleSetId"] };
}

/** The managed server a bound run sees; its configuration digest moves with the selection. */
export function codingKnowledgeServerDefinition(
  binding: CodingKnowledgePodBinding,
): McpServerDefinition {
  return codingRunToolServerDefinition(CODING_KNOWLEDGE_SERVER_NAME, TOOLS, binding);
}

class CodingKnowledgePodService implements CodingKnowledgePods {
  readonly #log: ServerLogSink | undefined;
  readonly #bound = new Set<string>();
  readonly #relay: CodingRunToolRelay<CodingKnowledgePodBinding, KnowledgeContext>;
  // One follow-up search state per message of a run (#4799); it ends with the run.
  readonly #retrievalTurns = new Map<string, KnowledgeRetrievalTurn>();
  // The window of each run's model, which decides how many passages a search returns.
  readonly #modelWindows = new Map<string, number>();

  constructor(log: ServerLogSink | undefined) {
    this.#log = log;
    this.#relay = new CodingRunToolRelay({
      serverName: CODING_KNOWLEDGE_SERVER_NAME,
      receiptDiagnostic: {
        operation: "coding-runtime.knowledge-pod",
        source: "coding-knowledge-pod",
      },
      tools: TOOLS,
      createTools: (deps): readonly ManagedMcpTool<KnowledgeContext>[] => [
        createKnowledgeDocumentsTool<KnowledgeContext>(deps, "coding-run"),
      ],
      invocation: (binding, authority, context): KnowledgeContext => ({
        ...context,
        chatId: codingKnowledgeReader(authority.runId),
        knowledgeScopes: binding.scopes.map(scopeQuery),
        knowledgeRetrievalTurn: this.#retrievalTurn(authority.runId),
      }),
      log,
    });
  }

  #retrievalTurn(runId: string): KnowledgeRetrievalTurn {
    let turn = this.#retrievalTurns.get(runId);
    if (turn === undefined) {
      turn = createKnowledgeRetrievalTurn("run");
      turn.modelWindowTokens = this.#modelWindows.get(runId);
      this.#retrievalTurns.set(runId, turn);
    }
    return turn;
  }

  // Searches still running keep the turn they started in; the next one opens a fresh turn, which
  // also takes the search model that is central then.
  newSearchTurn(runId: string): void {
    if (this.#retrievalTurns.delete(runId))
      recordCodingKnowledgePod(this.#log, runId, "search-turn", undefined);
  }

  attach(deps: UiHandlerDeps): void {
    this.#relay.attach(deps);
  }

  resolve(
    runId: string,
    scopes: readonly CodingWorkbenchKnowledgeScope[],
  ): CodingKnowledgePodBinding | undefined {
    const deps = this.#relay.deps;
    if (deps === undefined || scopes.length === 0) return undefined;
    const canonical = canonicalScopes(scopes);
    if (!this.#available(deps, canonical, runId)) return undefined;
    return { scopes: canonical, digest: sha256Hex(JSON.stringify(canonical.map(scopeKey))) };
  }

  #available(
    deps: UiHandlerDeps,
    scopes: readonly CodingWorkbenchKnowledgeScope[],
    runId: string,
  ): boolean {
    let session: ReturnType<typeof openKnowledgeStoreForDeps> | undefined;
    try {
      session = openKnowledgeStoreForDeps(deps, { recover: false });
      return knowledgeScopesAvailable(session.store, scopes.map(scopeQuery));
    } catch (error) {
      // An unreadable Knowledge store binds nothing; `recordBind` records the refusal itself.
      emitServerDiagnostic(
        deps.diagnostics,
        serverDiagnosticFromError({
          correlationId: correlationIdOrUnknown(runId),
          operation: "coding-runtime.knowledge-pod",
          source: "coding-knowledge-pod",
          error,
          redact: () => "server-operation-failed",
        }),
      );
      return false;
    } finally {
      session?.close();
    }
  }

  recordBind(runId: string, result: CodingKnowledgeBindOutcome, count?: number): void {
    if (result !== "completed") {
      recordCodingKnowledgePod(this.#log, runId, "bind", result);
      return;
    }
    if (this.#bound.has(runId)) return;
    this.#bound.add(runId);
    recordCodingKnowledgePod(this.#log, runId, "bind", undefined, count);
  }

  connections(
    base: CodingJiraConnections | undefined,
    binding: CodingKnowledgePodBinding,
    authority: CodingKnowledgeRunAuthority,
    modelWindowTokens?: number,
  ): CodingRunToolConnections {
    if (modelWindowTokens !== undefined) this.#modelWindows.set(authority.runId, modelWindowTokens);
    return this.#relay.connections(base, binding, authority);
  }

  closeRun(runId: string): Promise<void> {
    this.#retrievalTurns.delete(runId);
    this.#modelWindows.delete(runId);
    return closeBoundRun(this.#relay, this.#bound, runId, () => {
      recordCodingKnowledgePod(this.#log, runId, "unbind", undefined);
    });
  }

  close(): Promise<void> {
    return closeAllRuns(this.#relay, this.#bound, (runId) => this.closeRun(runId));
  }
}

export function createCodingKnowledgePods(log: ServerLogSink | undefined): CodingKnowledgePods {
  return new CodingKnowledgePodService(log);
}

/**
 * The run's task dispatcher, telling the Knowledge Pods about every message it hands to the run: a
 * follow-up, a replacement into a pause or a message into a running turn starts a new search turn.
 */
export function withKnowledgeSearchTurns(
  dispatcher: CodingRuntimeTaskDispatcher,
  pods: CodingKnowledgePods | undefined,
): CodingRuntimeTaskDispatcher {
  if (pods === undefined) return dispatcher;
  const { dispatch, replace, deliver } = dispatcher;
  const inNewTurn =
    <Request extends { readonly runId: string }, Result>(send: (request: Request) => Result) =>
    (request: Request): Result => {
      pods.newSearchTurn(request.runId);
      return send(request);
    };
  return {
    ...dispatcher,
    dispatch: inNewTurn(dispatch),
    ...(replace === undefined ? {} : { replace: inNewTurn(replace) }),
    ...(deliver === undefined ? {} : { deliver: inNewTurn(deliver) }),
  };
}

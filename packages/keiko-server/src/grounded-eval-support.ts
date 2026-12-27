// Shared eval support: assemble a fully-typed, minimal `ConnectedContextPack` from just the evidence
// a grounding eval controls (files + uncertainty). Every other pack field is filled with an inert,
// valid default here — once — so the eval harnesses never reach for `as unknown as ConnectedContextPack`
// (which would silently hide a missing or invalid field as the pack contract evolves). The grounding
// checkers under test only read `files[].scopePath`, `excerpts[].atom.lineRange`, `excerpts[].content`,
// `excerpts.length`, and `uncertainty[].kind`; the remaining fields carry deterministic placeholders
// and never influence a score.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { groundedConversationContinuity } from "./grounded-conversation-continuity.js";
import {
  retrieveConnectedContextPack,
  runGroundedExploration,
  type OrchestratorDeps,
  type OrchestratorInput,
  type GroundedAnswerer,
  type OrchestratorOutput,
} from "./grounded-orchestrator.js";
import { buildRedactor, type UiHandlerDeps } from "./deps.js";
import { createInMemoryUiStore, type ChatMessage, type UiStore } from "./store/index.js";
import { createRunRegistry } from "./runs.js";
import { observedGitRunner } from "./gitProcessActivity.js";
import { processServerLogSink } from "./process-log-sink.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import {
  defaultGitProcessRunner,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";

import type {
  ConnectedContextPack,
  ConnectedFileEntry,
  EvidenceAtom,
  ExplorationBudget,
  ExplorationUsage,
  LineRange,
  RetrievalQuery,
  SelectedScope,
  UncertaintyMarker,
  UncertaintyMarkerKind,
} from "@oscharko-dev/keiko-contracts";
import { CONNECTED_CONTEXT_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/connected-context";

const EVAL_SCOPE: SelectedScope = {
  schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
  scopeId: "eval-scope",
  workspaceRoot: "/eval",
  kind: "directory",
  relativePaths: [],
  conversationId: undefined,
  connectedAtMs: 0,
  explicitConnection: true,
};

const EVAL_QUERY: RetrievalQuery = {
  kind: "natural-language",
  text: "eval",
  caseSensitive: false,
  maxResults: 0,
  emittedAtMs: 0,
};

const EVAL_LIMIT: ExplorationBudget = {
  searchCallsMax: 0,
  filesReadMax: 0,
  excerptBytesMax: 0,
  modelInputTokensMax: 0,
  modelOutputTokensMax: 0,
  elapsedMsMax: 0,
  rerankCallsMax: 0,
};

const EVAL_USAGE: ExplorationUsage = {
  searchCalls: 0,
  filesRead: 0,
  excerptBytes: 0,
  modelInputTokens: 0,
  modelOutputTokens: 0,
  elapsedMs: 0,
  rerankCalls: 0,
};

// A complete evidence atom for the given path/line window; every non-evidence field is a fixed,
// valid placeholder (the checkers under test never read them).
export function evalEvidenceAtom(
  scopePath: string,
  lineRange: LineRange | undefined,
): EvidenceAtom {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId: `eval:${scopePath}`,
    scopePath,
    lineRange,
    score: 1,
    provenance: { kind: "excerpt-read", tool: "eval", queryFingerprint: "eval" },
    redactionState: "redacted",
    emittedAtMs: 0,
    ledgerRef: undefined,
  };
}

export interface EvalExcerptInput {
  readonly content: string;
  readonly lineRange?: LineRange | undefined;
}

// A file entry carrying the fixture's excerpts, with the required role/selectionReason filled in.
export function evalFileEntry(
  scopePath: string,
  excerpts: readonly EvalExcerptInput[],
): ConnectedFileEntry {
  return {
    scopePath,
    role: "read-only",
    selectionReason: "eval-fixture",
    excerpts: excerpts.map((excerpt) => ({
      atom: evalEvidenceAtom(scopePath, excerpt.lineRange),
      content: excerpt.content,
      contentBytes: excerpt.content.length,
    })),
  };
}

// A complete uncertainty marker of the given kind (claim/atom-ids/timestamp are inert placeholders).
export function evalUncertainty(kind: UncertaintyMarkerKind): UncertaintyMarker {
  return { kind, claim: "eval", impactedAtomIds: [], emittedAtMs: 0 };
}

// Assemble a fully-typed pack from the fixture's files + uncertainty; no cast, no hidden field.
export function buildEvalContextPack(
  files: readonly ConnectedFileEntry[],
  uncertainty: readonly UncertaintyMarker[] = [],
): ConnectedContextPack {
  return {
    schemaVersion: CONNECTED_CONTEXT_SCHEMA_VERSION,
    stableId: "eval-pack",
    scope: EVAL_SCOPE,
    query: EVAL_QUERY,
    budget: EVAL_LIMIT,
    usage: EVAL_USAGE,
    files,
    omitted: [],
    uncertainty,
    emittedAtMs: 0,
    ledgerRef: undefined,
  };
}

/** The incident gate drives the real conversation and retrieval composition, with fixture-owned IO. */
export interface ConnectedRetrievalEvalInput {
  readonly contextProfile?: OrchestratorDeps["contextProfile"];
  readonly nowMs?: OrchestratorDeps["nowMs"];
  readonly signal?: AbortSignal | undefined;
  readonly answerer?: GroundedAnswerer | undefined;
  readonly budget?: ExplorationBudget | undefined;
  readonly files: Readonly<Record<string, string>>;
  /**
   * An already materialized fixture root. Scale gates write a large corpus once and ask several
   * questions over it; `files` is then ignored and the root is neither written nor removed.
   */
  readonly root?: string | undefined;
  readonly query: string;
  /** The chat's scope id and the moment its folder was connected; both differ in every chat. */
  readonly connection?: { readonly scopeId: string; readonly connectedAtMs: number };
  readonly history?: readonly { readonly role: "user" | "assistant"; readonly content: string }[];
  readonly correlationId?: string;
  readonly activityLog?: ServerLogSink;
  readonly answer?: string;
  readonly detectWorkspace?: OrchestratorDeps["detectWorkspace"];
  readonly contentRedaction?: OrchestratorDeps["contentRedaction"];
  /** Fault-injecting filesystem port over the materialized fixture, e.g. a locked entry. */
  readonly fs?: OrchestratorDeps["fs"];
  /**
   * An empty store the caller already opened; the eval closes it. Opening one replays the whole
   * schema history, which a caller that times the run must keep out of its measurement.
   */
  readonly store?: UiStore;
}

function connectedEvalRuntime(store: UiStore): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
  };
}

function evalChatMessage(
  deps: UiHandlerDeps,
  chatId: string,
  role: "user" | "assistant",
  content: string,
  timestamp: number,
): ChatMessage {
  return deps.store.createMessage({
    chatId,
    role,
    content,
    timestamp,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  });
}

export async function materializeConnectedFixture(
  root: string,
  files: Readonly<Record<string, string>>,
  runner: GitProcessRunner = observedGitRunner(
    defaultGitProcessRunner,
    processServerLogSink(),
    undefined,
  ),
): Promise<void> {
  const gitFixture = files[".git/HEAD"] !== undefined;
  for (const [path, content] of Object.entries(files)) {
    if (gitFixture && path.startsWith(".git/")) continue;
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  if (gitFixture) await initializeConnectedFixtureRepository(root, runner);
}

/**
 * A bound against a hung Git only. A loaded CI runner took longer than the former three seconds
 * for one of these local commands, which ended a healthy evaluation run (dev run on `3dace7247`).
 */
const FIXTURE_GIT_TIMEOUT_MS = 30_000;

/**
 * The test timeout of a suite that materializes a connected fixture: above the three bounded Git
 * commands together, so a hung Git ends with the fixture's named cause instead of a test timeout.
 */
export const CONNECTED_FIXTURE_TEST_TIMEOUT_MS = 4 * FIXTURE_GIT_TIMEOUT_MS;

function fixtureGitFailure(result: GitProcessResult): string {
  if (result.timedOut === true) return "timed out";
  if (result.truncated) return "output cut";
  return result.exitCode === null
    ? `signal ${String(result.signal)}`
    : `exit ${String(result.exitCode)}`;
}

async function initializeConnectedFixtureRepository(
  root: string,
  runner: GitProcessRunner,
): Promise<void> {
  const commands = [
    ["init", "--quiet", "--initial-branch=fixture", "--template="],
    ["add", "--", "."],
    [
      "-c",
      "user.name=Keiko Fixture",
      "-c",
      "user.email=fixture@keiko.invalid",
      "commit",
      "--quiet",
      "--no-verify",
      "--no-gpg-sign",
      "--allow-empty",
      "-m",
      "Connected retrieval fixture baseline",
    ],
  ];
  const options = { cwd: root, maxBytes: 65_536, timeoutMs: FIXTURE_GIT_TIMEOUT_MS };
  for (const args of commands) {
    const result = await runner(args, options); // NOSONAR typescript:S9382 -- init, add and commit build on the previous command's repository state
    if (result.exitCode !== 0 || result.truncated) {
      const step = args.find((arg) => ["init", "add", "commit"].includes(arg)) ?? "git";
      throw new Error(
        `Connected retrieval fixture Git initialization failed: ${step} ${fixtureGitFailure(result)}`,
      );
    }
  }
}

function connectedEvalInput(
  fixture: ConnectedRetrievalEvalInput,
  root: string,
  continuity: ReturnType<typeof groundedConversationContinuity>,
  conversationId: string,
): OrchestratorInput {
  return {
    scope: {
      ...EVAL_SCOPE,
      scopeId: "incident-retrieval-miss",
      ...fixture.connection,
      workspaceRoot: root,
      kind: "workspace-root" as const,
      conversationId: conversationId,
    },
    query: { ...EVAL_QUERY, text: continuity.retrievalContent, maxResults: 100 },
    currentQuestion: fixture.query,
    ...(fixture.budget === undefined ? {} : { budget: fixture.budget }),
    assistantReferents: continuity.assistantReferents,
    continuityReferentSource: continuity.continuityReferentSource,
    ...(continuity.previousRetrievalIntent === undefined
      ? {}
      : { previousRetrievalIntent: continuity.previousRetrievalIntent }),
    workspaceRoot: root,
  };
}

function connectedEvalRetrievalDeps(fixture: ConnectedRetrievalEvalInput): OrchestratorDeps {
  return {
    contextProfile: fixture.contextProfile,
    ...(fixture.nowMs === undefined ? {} : { nowMs: fixture.nowMs }),
    signal: fixture.signal,
    correlationId: fixture.correlationId,
    activityLog: fixture.activityLog,
    ...(fixture.detectWorkspace === undefined ? {} : { detectWorkspace: fixture.detectWorkspace }),
    ...(fixture.fs === undefined ? {} : { fs: fixture.fs }),
    ...(fixture.contentRedaction === undefined
      ? {}
      : { contentRedaction: fixture.contentRedaction }),
    answerer: fixture.answerer ?? {
      answer: (): Promise<string> => Promise.resolve(fixture.answer ?? ""),
    },
  };
}

/** No private continuity formula is copied into the gate; every history resolves through its owner. */
export async function runConnectedRetrievalEval(fixture: ConnectedRetrievalEvalInput): Promise<{
  readonly pack: ConnectedContextPack;
  readonly retrievalContent: string;
  readonly answer?: OrchestratorOutput;
}> {
  const owned = fixture.root === undefined;
  const root = fixture.root ?? mkdtempSync(join(tmpdir(), "keiko-connected-retrieval-eval-"));
  const deps = connectedEvalRuntime(fixture.store ?? createInMemoryUiStore());
  try {
    if (owned) await materializeConnectedFixture(root, fixture.files);
    deps.store.createProject(root, "Connected retrieval fixture");
    const chat = deps.store.createChat(root, "Connected retrieval fixture", "fixture");
    let timestamp = 1_700_000_000_000;
    for (const message of fixture.history ?? [])
      evalChatMessage(deps, chat.id, message.role, message.content, timestamp++);
    const user = evalChatMessage(deps, chat.id, "user", fixture.query, timestamp);
    const continuity = groundedConversationContinuity(deps, user, "fixture", fixture.correlationId);
    const input = connectedEvalInput(fixture, root, continuity, user.chatId);
    const retrievalDeps = connectedEvalRetrievalDeps(fixture);
    const result =
      fixture.answer === undefined && fixture.answerer === undefined
        ? await retrieveConnectedContextPack(input, retrievalDeps)
        : await runGroundedExploration(input, retrievalDeps);
    return {
      pack: result.pack,
      retrievalContent: continuity.retrievalContent,
      ...("assistantContent" in result ? { answer: result } : {}),
    };
  } finally {
    deps.store.close();
    if (owned) rmSync(root, { recursive: true, force: true });
  }
}

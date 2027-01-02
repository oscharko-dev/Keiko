import { CODING_RUN_PAUSE_HOLD_MAX_MS } from "./codingRunPauseHold.js";
import { createHash } from "node:crypto";
import { Script } from "node:vm";

import { OPENCODE_PINNED_VERSION } from "./opencodeRuntimeVersions.js";
import { describe, expect, it, vi } from "vitest";
import type { CodingSafeActivitySignal } from "./codingSafeActivityProjection.js";
import type { OpenCodeReconciliationEvent } from "./opencodeReconciler.js";
import { OPENCODE_PINNED_BUILT_IN_TOOLS } from "./opencodeToolSchemas.js";
import { parseOpenCodeHistory } from "./opencodeProtocol.js";
import { OPENCODE_V2_TEXT_PREFIX_INVALID, OpenCodeV2HistoryError } from "./opencodeV2History.js";
import { OpenCodeV2HttpStatusError } from "./opencodeV2HttpClient.js";
import { opencodeRegistrationSet } from "@oscharko-dev/keiko-tool-catalog";
import {
  DEFAULT_SANDBOX_POLICY,
  GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS,
  GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
} from "@oscharko-dev/keiko-contracts/runtime/tools";
import {
  createGeneratedOpenCodeBundle,
  OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS,
  openCodeToolClientTimeoutMs,
  type OpenCodeTurnOutcome,
} from "./opencodeRuntimeAdapter.js";
import {
  DEFAULT_RUNTIME_MAX_DURATION_MINUTES,
  runtimeMaxDurationMs,
} from "./productionRuntimeWorkspaceAuthority.js";
import { CODING_TOOL_MAX_BODY_BYTES, parseCodingToolRequest } from "./codingToolIpc.js";
import { ScriptedGovernedTools } from "./opencodeFunctionalHarness/_governedTools.js";
import {
  OPENCODE_NATIVE_CONTEXT_FACTS,
  openCodeNativeContextFacts,
} from "./opencodeNativeContext.js";
import type { ServerLogEvent, ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { ServerDiagnosticRecord, ServerDiagnosticSink } from "../diagnostics-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";

const DIGEST = "a".repeat(64);
const SECRET = "SENTINEL_OPENCODE_RUNTIME_SECRET";
const KEIKO_PRODUCER_TOOLS = [
  "keiko_workspace_discover",
  "keiko_workspace_read",
  "keiko_repository_search",
  "keiko_changeset_edit",
  "keiko_verification",
  "keiko_research_fetch",
  "keiko_skill_discover",
  "keiko_skill",
  "keiko_child_agent",
  "keiko_git_status",
  "keiko_git_diff",
  "keiko_git_stage",
  "keiko_git_commit",
  "keiko_git_push",
  "keiko_pull_request",
  "keiko_git_execute",
  "keiko_git_sync",
  "keiko_git_branch",
  "keiko_ci_status",
] as const;
const MODEL_VISIBLE_TOOLS = ["question", ...KEIKO_PRODUCER_TOOLS] as const;
const READY_LINE = "server listening on http://127.0.0.1:43123\n";

type ReadinessPhase =
  | "target-attestation"
  | "config-materialization"
  | "endpoint"
  | "authenticated-health"
  | "authenticated-health-version"
  | "unauthenticated-health"
  | "openapi-digest"
  | "policy-plugin"
  | "mcp-readiness"
  | "gateway-challenge"
  | "tool-facade-challenge"
  | "sse-history-reconciliation"
  | "session-echo";

interface AdapterFailure {
  readonly ok: false;
  readonly phase: ReadinessPhase;
  readonly reason: "readiness-failed";
}

interface AdapterReady {
  readonly ok: true;
  readonly endpoint: string;
  readonly sessionId: string;
  readonly configDigest: string;
}

type GovernedEvent = OpenCodeReconciliationEvent;

type OpenCodeSyncHint =
  | { readonly id: string; readonly requiresHistoryIdentity?: true }
  | {
      readonly requiresHistoryIdentity: false;
      readonly control?: {
        readonly sessionId: string;
        readonly state: "activity" | "interrupted" | "terminal";
      };
    };

interface OpenCodeRuntimeAdapter {
  readonly start: () => Promise<AdapterReady | AdapterFailure>;
  readonly reconcile: () => Promise<AdapterReady | AdapterFailure>;
  readonly monitor: (onFailure: () => void) => () => void;
  readonly close: () => Promise<void>;
  readonly armTurn: () => boolean;
  readonly turnInFlight: () => boolean;
  readonly cancelTurn: () => void;
  readonly waitForTerminal: (signal: AbortSignal) => Promise<boolean | "interrupted">;
  readonly turnWaitExpired?: () => boolean;
}

interface OpenCodeRuntimeAdapterModule {
  readonly OPEN_CODE_MAX_TURN_WAIT_MS: number;
  readonly createOpenCodeRuntimeAdapter: (
    ports: OpenCodeRuntimeAdapterPorts,
  ) => OpenCodeRuntimeAdapter;
}

interface OpenCodeRuntimeAdapterPorts {
  readonly activityLog?: ServerLogSink;
  readonly correlationId?: string;
  readonly maxTurnWaitMs?: number;
  readonly diagnostics?: ServerDiagnosticSink;
  readonly reconnect?: {
    readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
    readonly random?: () => number;
    readonly now?: () => number;
    readonly budgetMs?: number;
  };
  readonly contextGeometry?: {
    readonly contextWindowTokens: number;
    readonly maxInputTokens: number;
    readonly maxOutputTokens: number;
    readonly imageInput?: boolean;
  };
  readonly readiness: {
    readonly verifiedTarget: {
      readonly executable: string;
      readonly attestationDigest: string;
      readonly version: string;
    };
    readonly configDigest: string;
    readonly nativeContextProfile?: "mapped" | "native";
    readonly verifyTargetAttestation: () => Promise<boolean>;
    readonly materialize: () => Promise<boolean>;
    readonly startupLine: () => Promise<string>;
    readonly health: (
      authorization: "basic" | "none",
    ) => Promise<{ readonly status: number; readonly version?: string }>;
    readonly openApiDigest: () => Promise<string>;
    policyPluginActive?: () => Promise<boolean>;
    gatewayChallenge: () => Promise<boolean>;
    readonly toolFacadeChallenge: () => Promise<boolean>;
    subscribe: (signal: AbortSignal) => AsyncIterable<OpenCodeSyncHint>;
    history: (
      checkpoints: Readonly<Record<string, number>>,
      signal: AbortSignal,
    ) => Promise<readonly GovernedEvent[]>;
    takeSafeActivity?: (identityKey: string) => CodingSafeActivitySignal | undefined;
    clearSafeActivity?: () => void;
    readonly sessionEcho: () => Promise<string>;
  };
  readonly governedSink: {
    readonly execute: (
      identityKey: string,
      event: GovernedEvent,
    ) => Promise<"applied" | "duplicate">;
  };
  safeActivitySink?: {
    readonly ingest: (signal: CodingSafeActivitySignal) => boolean;
    readonly recordDrops: (count: number) => void;
  };
  readonly control: {
    status: () => Promise<"activity" | "held" | "interrupted" | "terminal" | undefined>;
  };
  readonly safety: {
    readonly revokeAudiences: () => void;
    readonly abortGovernedActions: () => void;
    readonly wipeEphemeralState: () => void;
    readonly requireManagerReap: () => void;
  };
}

interface GeneratedOpenCodeBundle {
  readonly config: {
    readonly snapshot: boolean;
    readonly model: string;
    readonly agent: Readonly<Record<string, { readonly prompt: string }>>;
    readonly provider: Readonly<Record<string, unknown>>;
    readonly compaction: Readonly<Record<string, boolean | number>>;
    readonly tool_output: { readonly max_bytes: number; readonly max_lines: number };
    readonly tools: Readonly<Record<string, boolean>>;
    readonly permission: Readonly<Record<string, string>>;
  };
  readonly toolSources: Readonly<Record<string, string>>;
}

interface GeneratedVerificationTool {
  readonly execute: (
    args: { readonly verifierId: string; readonly targetPath: string },
    context: {
      readonly sessionID: string;
      readonly callID: string;
      readonly abort: AbortSignal;
      readonly ask: (request: Record<string, unknown>) => Promise<void>;
    },
  ) => Promise<{ readonly title: string; readonly output: string; readonly metadata: unknown }>;
}

type GeneratedVerificationToolContext = Parameters<GeneratedVerificationTool["execute"]>[1];

function loadGeneratedVerificationTool(fetchImpl: typeof fetch): GeneratedVerificationTool {
  const source = createGeneratedOpenCodeBundle().toolSources.keiko_verification;
  if (source === undefined) throw new Error("keiko_verification tool source missing");
  const script = new Script(`${source.replace("export default", "const generated =")}\ngenerated;`);
  const value: unknown = script.runInNewContext(
    {
      process: {
        env: {
          KEIKO_CODING_MODE: "autonomous-delivery",
          KEIKO_TOOL_FACADE_URL: "https://tool-facade.internal/invoke",
          KEIKO_TOOL_FACADE_CAPABILITY: "capability-token",
        },
      },
      fetch: fetchImpl,
      AbortController,
      TextEncoder,
      TextDecoder,
      Uint8Array,
      setTimeout,
      clearTimeout,
    },
    { timeout: 1000 },
  );
  if (
    typeof value !== "object" ||
    value === null ||
    !("execute" in value) ||
    typeof value.execute !== "function"
  ) {
    throw new Error("generated verification tool invalid");
  }
  return value as GeneratedVerificationTool;
}

describe("generated OpenCode bundle", () => {
  it("keeps the model-visible output cap apart from the governed response ceiling", () => {
    const bundle = createGeneratedOpenCodeBundle();
    expect(bundle.config.tool_output).toEqual({ max_bytes: 51_200, max_lines: 2_000 });
    expect(bundle.toolSources.keiko_verification).toContain(
      `const MAX_RESPONSE_BYTES = ${String(CODING_TOOL_MAX_BODY_BYTES)};`,
    );
  });

  it("normalizes the required provider target sentinel before strict production IPC", async () => {
    const requests: unknown[] = [];
    const tool = loadGeneratedVerificationTool((_input, init) => {
      requests.push(typeof init?.body === "string" ? JSON.parse(init.body) : undefined);
      return Promise.resolve(
        new Response(JSON.stringify({ status: "completed", evidence: [] }), {
          headers: { "content-type": "application/json" },
        }),
      );
    });
    const context = (callID: string): GeneratedVerificationToolContext => ({
      sessionID: "ses_1",
      callID,
      abort: new AbortController().signal,
      ask: (): Promise<void> => Promise.resolve(),
    });

    await tool.execute({ verifierId: "test", targetPath: "" }, context("ordinary"));
    await tool.execute(
      { verifierId: "targeted-test", targetPath: "src/math.test.ts" },
      context("targeted"),
    );

    expect(requests).toHaveLength(2);
    const ordinary = parseCodingToolRequest(
      JSON.stringify(requests[0]),
      CODING_TOOL_MAX_BODY_BYTES,
    );
    const targeted = parseCodingToolRequest(
      JSON.stringify(requests[1]),
      CODING_TOOL_MAX_BODY_BYTES,
    );
    expect(ordinary).toMatchObject({ action: "verification", verifierId: "test" });
    expect(ordinary).not.toHaveProperty("targetPath");
    expect(targeted).toMatchObject({
      action: "verification",
      verifierId: "targeted-test",
      targetPath: "src/math.test.ts",
    });
  });
});

async function adapterModule(): Promise<OpenCodeRuntimeAdapterModule> {
  return await import("./opencodeRuntimeAdapter.js");
}

function event(sequence: number, kind: GovernedEvent["kind"] = "observation"): GovernedEvent {
  return {
    id: `evt_${String(sequence)}`,
    aggregateId: "ses_1",
    sequence,
    digest: createHash("sha256").update(String(sequence)).digest("hex"),
    kind,
  };
}

function eventFor(
  aggregateId: string,
  sequence: number,
  kind: GovernedEvent["kind"],
): GovernedEvent {
  return {
    id: `evt_${aggregateId}_${String(sequence)}`,
    aggregateId,
    sequence,
    digest: createHash("sha256")
      .update(`${aggregateId}:${String(sequence)}`)
      .digest("hex"),
    kind,
  };
}

async function* hints(
  values: readonly OpenCodeSyncHint[],
  signal: AbortSignal,
): AsyncIterable<OpenCodeSyncHint> {
  for (const value of values) yield value;
  if (values.length === 0) return;
  if (signal.aborted) return;
  await new Promise<void>((resolve) => {
    signal.addEventListener(
      "abort",
      () => {
        resolve();
      },
      { once: true },
    );
  });
}

async function* finiteHints(values: readonly OpenCodeSyncHint[]): AsyncIterable<OpenCodeSyncHint> {
  await Promise.resolve();
  for (const value of values) yield value;
}

// A live stream the test feeds: the first hint opens it, every later push wakes its reader.
function hintChannel(first: OpenCodeSyncHint): {
  readonly subscribe: (signal: AbortSignal) => AsyncIterable<OpenCodeSyncHint>;
  readonly push: (hint: OpenCodeSyncHint) => void;
} {
  const queue: OpenCodeSyncHint[] = [first];
  let wake: (() => void) | undefined;
  const take = (): IteratorResult<OpenCodeSyncHint> => {
    const hint = queue.shift();
    return hint === undefined ? { done: true, value: undefined } : { done: false, value: hint };
  };
  const next = (signal: AbortSignal): Promise<IteratorResult<OpenCodeSyncHint>> => {
    if (queue.length > 0 || signal.aborted) return Promise.resolve(take());
    return new Promise((resolve) => {
      const settle = (): void => {
        wake = undefined;
        resolve(take());
      };
      wake = settle;
      signal.addEventListener("abort", settle, { once: true });
    });
  };
  return {
    subscribe: (signal) => ({
      [Symbol.asyncIterator]: (): AsyncIterator<OpenCodeSyncHint> => ({
        next: (): Promise<IteratorResult<OpenCodeSyncHint>> => next(signal),
      }),
    }),
    push: (hint): void => {
      queue.push(hint);
      wake?.();
    },
  };
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected object");
  }
  return value as Readonly<Record<string, unknown>>;
}

function parsedNoFinishCompactionFailure(): GovernedEvent {
  const parsed = parseOpenCodeHistory([
    {
      id: "evt_compaction_no_finish",
      aggregate_id: "ses_1",
      seq: 6,
      type: "message.updated.1",
      data: {
        sessionID: "ses_1",
        info: {
          id: "msg_assistant",
          sessionID: "ses_1",
          role: "assistant",
          time: { created: 1, completed: 2 },
          parentID: "msg_compaction_no_finish",
          modelID: "coding",
          providerID: "keiko-runtime",
          mode: "compaction",
          agent: "compaction",
          path: { cwd: "/private/workspace", root: "/" },
          cost: 0,
          tokens: {
            total: 0,
            input: 0,
            output: 0,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
          summary: true,
          error: {
            name: "ContextOverflowError",
            data: { message: "SENTINEL_PRIVATE_PROVIDER_BODY" },
          },
        },
      },
    },
  ]);
  if (!parsed.ok || parsed.value[0] === undefined) {
    throw new Error("expected valid no-finish compaction failure");
  }
  return parsed.value[0];
}

function readinessPorts(failAt?: ReadinessPhase): {
  readonly ports: OpenCodeRuntimeAdapterPorts;
  readonly effects: string[];
  readonly materialized: GeneratedOpenCodeBundle[];
} {
  const effects: string[] = [];
  const materialized: GeneratedOpenCodeBundle[] = [];
  const failed = (phase: ReadinessPhase): boolean => failAt !== phase;
  return {
    ports: {
      contextGeometry: {
        contextWindowTokens: 32_768,
        maxInputTokens: 28_672,
        maxOutputTokens: 4_096,
      },
      readiness: {
        verifiedTarget: {
          executable: "/verified/opencode",
          attestationDigest: DIGEST,
          version: OPENCODE_PINNED_VERSION,
        },
        configDigest: DIGEST,
        verifyTargetAttestation: (): Promise<boolean> =>
          Promise.resolve(failed("target-attestation")),
        materialize: (): Promise<boolean> => {
          materialized.push(createGeneratedOpenCodeBundle());
          return Promise.resolve(failed("config-materialization"));
        },
        startupLine: (): Promise<string> =>
          Promise.resolve(failed("endpoint") ? READY_LINE : "untrusted endpoint\n"),
        health: (
          authorization: "basic" | "none",
        ): Promise<{ readonly status: number; readonly version?: string }> => {
          if (authorization === "basic") {
            if (!failed("authenticated-health")) return Promise.resolve({ status: 500 });
            return Promise.resolve(
              failed("authenticated-health-version")
                ? { status: 200, version: OPENCODE_PINNED_VERSION }
                : { status: 200, version: "wrong-version" },
            );
          }
          return Promise.resolve({ status: failed("unauthenticated-health") ? 401 : 200 });
        },
        openApiDigest: (): Promise<string> =>
          Promise.resolve(failed("openapi-digest") ? DIGEST : "b".repeat(64)),
        policyPluginActive: (): Promise<boolean> => Promise.resolve(failed("policy-plugin")),
        gatewayChallenge: (): Promise<boolean> => Promise.resolve(failed("gateway-challenge")),
        toolFacadeChallenge: (): Promise<boolean> =>
          Promise.resolve(failed("tool-facade-challenge")),
        subscribe: (signal): AsyncIterable<OpenCodeSyncHint> =>
          hints(failed("sse-history-reconciliation") ? [{ id: "evt_0" }] : [], signal),
        history: (): Promise<readonly GovernedEvent[]> =>
          Promise.resolve(failed("sse-history-reconciliation") ? [event(0, "terminal")] : []),
        sessionEcho: (): Promise<string> =>
          Promise.resolve(failed("session-echo") ? "ses_1" : "other"),
      },
      governedSink: {
        execute: (_identityKey, value): Promise<"applied"> => {
          effects.push(value.id);
          return Promise.resolve("applied");
        },
      },
      control: { status: (): Promise<undefined> => Promise.resolve(undefined) },
      safety: {
        revokeAudiences: () => effects.push("revoke-audiences"),
        abortGovernedActions: () => effects.push("abort-governed-actions"),
        wipeEphemeralState: () => effects.push("wipe-ephemeral-state"),
        requireManagerReap: () => effects.push("require-manager-reap"),
      },
    },
    effects,
    materialized,
  };
}

// #3612: the V2 governed ask names its tool call, so the server can settle that call with the
// decision. A refused ask may answer 409 with the call's own refusal result, which the plugin
// returns to the model in place of the call, so the tool endpoint is never reached. A file edit
// asks no one (owner decision 2026-09-26, ADR-0124 D6); the verification ask carries the protocol.
describe("generated V2 governed ask", () => {
  const ASK_ENV = {
    KEIKO_CODING_MODE: "governed-assist",
    KEIKO_TOOL_FACADE_URL: "http://127.0.0.1/api/coding-sidecar/tool",
    KEIKO_TOOL_FACADE_CAPABILITY: "capability-token",
    KEIKO_CODING_RUN_ID: "run-ask",
  };
  const VERIFY_CALL = {
    id: "call_verify",
    name: "keiko_verification",
    args: { verifierId: "typecheck" },
  };
  const REFUSAL = {
    status: "failed",
    evidence: [{ kind: "governed-delegate", code: "CONTENT_HASH_MISMATCH" }],
    guidance: "Re-read the file.",
  };

  function governedTool(askResponse: () => Response): {
    readonly tools: ScriptedGovernedTools;
    readonly bodies: unknown[];
  } {
    const bodies: unknown[] = [];
    const tools = new ScriptedGovernedTools({
      env: ASK_ENV,
      pluginVersion: "v2",
      sessionId: "ses_ask",
      broadcast: (): void => undefined,
      fetch: (_url, init): Promise<Response> => {
        const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
        bodies.push(body);
        return Promise.resolve(askResponse());
      },
    });
    return { tools, bodies };
  }

  it("names the call and returns a refusal result in place of the call", async () => {
    const { tools, bodies } = governedTool(
      () => new Response(JSON.stringify(REFUSAL), { status: 409 }),
    );
    const output = await tools.execute(VERIFY_CALL, new AbortController().signal);
    expect(JSON.parse(output)).toEqual(REFUSAL);
    // Only the ask went out: the call itself never reached the tool endpoint.
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      action: "permission-request",
      runId: "run-ask",
      actionId: "ses_ask:call_verify",
    });
  });

  it.each([
    [
      "a result of an unknown status",
      JSON.stringify({ status: "approved-anyway" }),
      "keiko-tool-invalid",
    ],
    [
      "an oversized result",
      JSON.stringify({ ...REFUSAL, guidance: "x".repeat(CODING_TOOL_MAX_BODY_BYTES) }),
      "keiko-tool-oversized",
    ],
  ])("refuses %s on a 409", async (_name, body, message) => {
    const { tools } = governedTool(() => new Response(body, { status: 409 }));
    await expect(tools.execute(VERIFY_CALL, new AbortController().signal)).rejects.toThrow(message);
  });

  // #4698 review: a pause that ended without Resume answers 410; both the ask and the call end with
  // the one closed interruption, never as an invalid result or a denied tool.
  it("ends an ask or a call whose pause ended without Resume with the closed pause-ended reason", async () => {
    const ask = governedTool(() => new Response(null, { status: 410 }));
    await expect(ask.tools.execute(VERIFY_CALL, new AbortController().signal)).rejects.toThrow(
      "keiko-run-pause-ended",
    );
    const responses = [
      new Response('{"status":"approved"}', { status: 200 }),
      new Response(null, { status: 410 }),
    ];
    const call = governedTool(() => responses.shift() ?? new Response(null, { status: 500 }));
    await expect(call.tools.execute(VERIFY_CALL, new AbortController().signal)).rejects.toThrow(
      "keiko-run-pause-ended",
    );
  });

  it("still fails a refused ask as denied, and proceeds with the call once approved", async () => {
    const denied = governedTool(() => new Response(null, { status: 403 }));
    await expect(denied.tools.execute(VERIFY_CALL, new AbortController().signal)).rejects.toThrow(
      "keiko-tool-denied",
    );
    const responses = [
      new Response('{"status":"approved"}', { status: 200 }),
      new Response(JSON.stringify({ status: "completed", evidence: [] }), { status: 200 }),
    ];
    const approved = governedTool(() => responses.shift() ?? new Response(null, { status: 500 }));
    const output = await approved.tools.execute(VERIFY_CALL, new AbortController().signal);
    expect(JSON.parse(output)).toEqual({ status: "completed", evidence: [] });
    expect(approved.bodies).toHaveLength(2);
    expect(approved.bodies[1]).toMatchObject({ action: "verification", verifierId: "typecheck" });
  });
});

describe("OpenCode runtime adapter readiness", () => {
  it("records configured native guidance facts only for the explicit V2 composition", async () => {
    const harness = readinessPorts();
    const events: ServerLogEvent[] = [];
    const ports = {
      ...harness.ports,
      activityLog: {
        write: (entry: ServerLogEvent): void => {
          events.push(entry);
        },
      },
      correlationId: "run-native-context",
      readiness: { ...harness.ports.readiness, nativeContextProfile: "native" as const },
    };
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(ports);
    try {
      expect(await adapter.start()).toMatchObject({ ok: true });
      const event = events.find(
        (item) =>
          item.op === "coding-runtime.readiness.phase" &&
          item.extra?.phase === "config-materialization",
      );
      const proof = expectActivityLogProof(
        "coding-runtime.readiness.phase.emitted-line",
        formatActivityLogProofLine(event ?? {}),
      );
      expect(proof).toMatchObject(openCodeNativeContextFacts("native"));
      expect(proof.nativeContextSha256).not.toBe(OPENCODE_NATIVE_CONTEXT_FACTS.nativeContextSha256);
      expect(proof.configDigest).toBe(DIGEST);
      expect(JSON.stringify(proof)).not.toMatch(/repository-instructions|Keiko interface/);
    } finally {
      await adapter.close();
    }
  });

  // #3897 S14: the native run's configured model either declares image input or does not; the line
  // records that declaration (never an image), and the mapped profiles record nothing about it.
  it.each([
    { profile: "native" as const, imageInput: true, recorded: true },
    { profile: "native" as const, imageInput: false, recorded: false },
    { profile: "native" as const, imageInput: undefined, recorded: false },
    { profile: "mapped" as const, imageInput: true, recorded: undefined },
  ])(
    "records the image-input declaration only for the native composition ($profile, $imageInput)",
    async ({ profile, imageInput, recorded }) => {
      const harness = readinessPorts();
      const events: ServerLogEvent[] = [];
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
        ...harness.ports,
        contextGeometry: {
          ...(harness.ports.contextGeometry ?? {
            contextWindowTokens: 32_768,
            maxInputTokens: 28_672,
            maxOutputTokens: 4_096,
          }),
          ...(imageInput === undefined ? {} : { imageInput }),
        },
        activityLog: {
          write: (entry: ServerLogEvent): void => {
            events.push(entry);
          },
        },
        correlationId: "run-image-declaration",
        readiness: { ...harness.ports.readiness, nativeContextProfile: profile },
      });
      try {
        expect(await adapter.start()).toMatchObject({ ok: true });
        const event = events.find(
          (item) =>
            item.op === "coding-runtime.readiness.phase" &&
            item.extra?.phase === "config-materialization",
        );
        // The registered line's field set is pinned by the emitted-line proofs above; this case
        // reads the declaration from the event the adapter produced.
        if (recorded === undefined) expect(event?.extra).not.toHaveProperty("imageInputDeclared");
        else expect(event?.extra?.imageInputDeclared).toBe(recorded);
      } finally {
        await adapter.close();
      }
    },
  );

  it("records the entered phase while the real readiness operation is still pending", async () => {
    const harness = readinessPorts();
    const events: ServerLogEvent[] = [];
    let resolvePending: ((result: IteratorResult<OpenCodeSyncHint>) => void) | undefined;
    const pending = new Promise<IteratorResult<OpenCodeSyncHint>>((resolve) => {
      resolvePending = resolve;
    });
    const next = vi.fn((): Promise<IteratorResult<OpenCodeSyncHint>> => pending);
    harness.ports.readiness.subscribe = (): AsyncIterable<OpenCodeSyncHint> => ({
      [Symbol.asyncIterator]: (): AsyncIterator<OpenCodeSyncHint> => ({ next }),
    });
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      correlationId: "run-pending-handshake",
      activityLog: {
        write: (entry): void => {
          events.push(entry);
        },
      },
    });
    const starting = adapter.start();
    try {
      await vi.waitFor(() => {
        expect(next).toHaveBeenCalledOnce();
      });
      expect(events.at(-1)).toMatchObject({
        op: "coding-runtime.readiness.phase",
        correlationId: "run-pending-handshake",
        extra: { phase: "sse-history-reconciliation" },
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          op: "coding-runtime.readiness.phase",
          correlationId: "run-pending-handshake",
          extra: {
            completeness: "complete",
            loss: "none",
            phase: "config-materialization",
            dependencyInstallPolicy: "offline",
            planningMode: "conversation-text",
            configDigest: DIGEST,
            contextWindowTokens: 32_768,
            maxInputTokens: 28_672,
            maxOutputTokens: 4_096,
            compactionAuto: true,
            compactionPrune: true,
          },
        }),
      );
      expect(JSON.stringify(events)).not.toContain(SECRET);
      const readinessPhaseEvent = events.find(
        (entry) =>
          entry.op === "coding-runtime.readiness.phase" &&
          entry.extra?.phase === "config-materialization",
      );
      const readinessPhaseProof = expectActivityLogProof(
        "coding-runtime.readiness.phase.emitted-line",
        formatActivityLogProofLine(readinessPhaseEvent ?? {}),
      );
      expect(readinessPhaseProof).toMatchObject({
        correlationId: "run-pending-handshake",
        phase: "config-materialization",
        dependencyInstallPolicy: "offline",
        planningMode: "conversation-text",
        configDigest: DIGEST,
        contextWindowTokens: 32_768,
        maxInputTokens: 28_672,
        maxOutputTokens: 4_096,
        compactionAuto: true,
        compactionPrune: true,
      });
      expect(readinessPhaseProof).not.toHaveProperty("nativeContextSha256");
      expect(readinessPhaseProof).not.toHaveProperty("nativeContextUtf8Bytes");
    } finally {
      resolvePending?.({ done: true, value: undefined });
      await starting;
      await adapter.close();
    }
  });

  it("records the failing readiness phase and body-free cause before cleanup", async () => {
    const harness = readinessPorts();
    const events: ServerLogEvent[] = [];
    harness.ports.readiness.subscribe = (): AsyncIterable<OpenCodeSyncHint> => ({
      [Symbol.asyncIterator]: (): AsyncIterator<OpenCodeSyncHint> => ({
        next: (): Promise<IteratorResult<OpenCodeSyncHint>> =>
          Promise.reject(new TypeError(SECRET)),
      }),
    });
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      correlationId: "run-handshake-1",
      activityLog: {
        write: (entry): void => {
          events.push(entry);
        },
      },
    });
    await expect(adapter.start()).resolves.toMatchObject({
      ok: false,
      phase: "sse-history-reconciliation",
    });
    const failures = events.filter((event) => event.op === "coding-runtime.readiness.failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      op: "coding-runtime.readiness.failed",
      correlationId: "run-handshake-1",
      errorKind: "internal",
      extra: {
        phase: "sse-history-reconciliation",
        frames: expect.any(Array) as unknown,
        causeChain: expect.any(Array) as unknown,
      },
    });
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(harness.effects).toContain("require-manager-reap");
    const readinessFailedProof = expectActivityLogProof(
      "coding-runtime.readiness.failed.emitted-line",
      formatActivityLogProofLine(failures[0] ?? {}),
    );
    expect(readinessFailedProof).toMatchObject({
      correlationId: "run-handshake-1",
      phase: "sse-history-reconciliation",
    });
  });

  // #4068: a confined Windows runtime announced its server, then the first request to it failed
  // with no Keiko-code frame and a bare `Error` cause, which named neither a refusal nor a timeout.
  it.each([
    [
      "a refused socket",
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error(`connect ECONNREFUSED ${SECRET}`), {
          code: "ECONNREFUSED",
        }),
      }),
      { errorClass: "TypeError", transportCode: "ECONNREFUSED" },
    ],
    [
      "a socket code outside the closed set",
      Object.assign(new TypeError("fetch failed"), {
        cause: Object.assign(new Error(SECRET), { code: "EWHATEVER" }),
      }),
      { errorClass: "TypeError", transportCode: "other" },
    ],
    [
      "an HTTP refusal",
      new OpenCodeV2HttpStatusError(503),
      { errorClass: "OpenCodeV2HttpStatusError", httpStatus: 503 },
    ],
  ])("records the error class, socket code and status of %s", async (_name, thrown, facts) => {
    const harness = readinessPorts();
    const events: ServerLogEvent[] = [];
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      readiness: {
        ...harness.ports.readiness,
        health: (): Promise<never> => Promise.reject(thrown),
      },
      correlationId: "run-4068-health",
      activityLog: {
        write: (entry): void => {
          events.push(entry);
        },
      },
    });
    await expect(adapter.start()).resolves.toMatchObject({
      ok: false,
      phase: "authenticated-health",
    });
    const failure = events.find((event) => event.op === "coding-runtime.readiness.failed");
    expect(
      expectActivityLogProof(
        "coding-runtime.readiness.failed.emitted-line",
        formatActivityLogProofLine(failure ?? {}),
      ),
    ).toMatchObject({ correlationId: "run-4068-health", phase: "authenticated-health", ...facts });
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  // #3873: this wait bounds one submitted task's WHOLE agent loop (every model turn until the
  // session is idle), not one model call, so a fixed thirty minutes cut a legitimate run short once
  // the envelope duration became an operator setting with a longer default. Without a run-bound
  // ceiling the backstop is the default envelope duration, derived from the producer that owns it.
  it("bounds a turn by the default envelope duration when the run supplies no ceiling", async () => {
    expect((await adapterModule()).OPEN_CODE_MAX_TURN_WAIT_MS).toBe(
      runtimeMaxDurationMs(DEFAULT_RUNTIME_MAX_DURATION_MINUTES),
    );
  });

  it("bounds a turn by the run-supplied ceiling while caller cancellation can still shorten it", async () => {
    vi.useFakeTimers();
    try {
      const harness = readinessPorts();
      harness.ports.control.status = (): Promise<"activity"> => Promise.resolve("activity");
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
        ...harness.ports,
        maxTurnWaitMs: 1_000,
      });

      await expect(adapter.start()).resolves.toMatchObject({ ok: true });
      expect(adapter.armTurn()).toBe(true);
      let settled: OpenCodeTurnOutcome | undefined;
      const waiting = adapter.waitForTerminal(new AbortController().signal).then((result) => {
        settled = result;
        return result;
      });
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(false);
      await expect(waiting).resolves.toBe(false);
      // KEIKO-0240: the deadline settled the turn, so the next turn can still be armed.
      expect(adapter.armTurn()).toBe(true);
      adapter.cancelTurn();
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("orders attested readiness through history before exposing a fixed session", async () => {
    const harness = readinessPorts();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toEqual({
      ok: true,
      endpoint: "http://127.0.0.1:43123",
      sessionId: "ses_1",
      configDigest: DIGEST,
    });
    expect(harness.effects).toEqual(["evt_0"]);
    expect(harness.materialized).toHaveLength(1);
    const bundle = harness.materialized[0];
    if (bundle === undefined) throw new Error("expected generated config bundle");
    expect(bundle.config.snapshot).toBe(false);
    expect(bundle.config.model).toBe("keiko-runtime/coding");
    expect(Object.keys(bundle.config.agent)).toEqual(["build", "compaction"]);
    expect(bundle.config.agent.build?.prompt).toContain("keiko_workspace_read");
    expect(bundle.config.agent.build?.prompt).toContain("must never be called");
    expect(bundle.config.agent.compaction?.prompt).toContain("acceptance criteria");
    const provider = record(bundle.config.provider["keiko-runtime"]);
    const options = record(provider.options);
    const headers = record(options.headers);
    expect(typeof provider.npm).toBe("string");
    expect(provider.name).toBe("Keiko Governed Coding Gateway");
    expect(provider.env).toEqual([]);
    expect(Object.keys(record(provider.models))).toEqual(["coding"]);
    expect(record(record(provider.models).coding)).toEqual({
      name: "Keiko Governed Coding",
      tool_call: true,
      limit: { context: 32_768, input: 28_672, output: 4_096 },
      cost: { input: 0, output: 0 },
    });
    expect(bundle.config.compaction).toMatchObject({ auto: true, prune: true, tail_turns: 2 });
    expect(options.baseURL).toBe("{env:KEIKO_MODEL_GATEWAY_URL}");
    // Owner decision 2026-11-24: the runtime defaults (300 s headers, 900 s chunks) are raised; the
    // header wait also outlasts the longest pause hold (#4698 R10).
    expect(options.headerTimeout).toBe(30 * 60_000 + CODING_RUN_PAUSE_HOLD_MAX_MS);
    expect(options.chunkTimeout).toBe(30 * 60_000);
    expect(Object.keys(options)).toEqual(["baseURL", "headerTimeout", "chunkTimeout", "headers"]);
    expect(headers.Authorization).toBe("Bearer {env:KEIKO_MODEL_GATEWAY_CAPABILITY}");
    expect(bundle.config.tools).toMatchObject({
      question: true,
      todowrite: false,
      keiko_workspace_read: true,
      keiko_changeset_edit: true,
      bash: false,
      edit: false,
      git: false,
    });
    expect(
      Object.entries(bundle.config.tools)
        .filter(([, enabled]) => enabled)
        .map(([name]) => name)
        .sort(),
    ).toEqual([...MODEL_VISIBLE_TOOLS].sort());
    expect(bundle.config.permission).toMatchObject({
      "*": "deny",
      keiko_governed_action: "ask",
      question: "allow",
      todowrite: "deny",
      keiko_workspace_read: "allow",
      keiko_changeset_edit: "allow",
    });
    for (const tool of OPENCODE_PINNED_BUILT_IN_TOOLS) {
      expect(bundle.config.permission[tool]).toBe("deny");
    }
    expect(Object.keys(bundle.toolSources).sort()).toEqual([...KEIKO_PRODUCER_TOOLS].sort());
    expect(JSON.stringify(bundle.toolSources)).not.toMatch(/\b(?:import|require)\b/u);
    expect(JSON.stringify(bundle.toolSources)).not.toContain(SECRET);
    for (const [name, source] of Object.entries(bundle.toolSources)) {
      expect(source).toContain(`const TIMEOUT_MS = ${String(expectedClientTimeoutMs(name))};`);
      expect(source).toContain('redirect: "manual"');
      expect(source).toContain("signal:");
      expect(source).toMatch(/timeout|AbortController/u);
      expect(source).toMatch(/TextDecoder|utf-8/u);
      expect(source).toContain("askForGovernedPermission");
    }
    expect(bundle.toolSources.keiko_changeset_edit).toContain("context.ask");
    expect(bundle.toolSources.keiko_changeset_edit).toContain(
      "const mode = process.env.KEIKO_CODING_MODE;",
    );
    // Owner decision 2026-09-26 (ADR-0124 D6): a file edit raises no governed ask in any mode. Its
    // one human approval is the change review the mode policy requires before the write
    // (`requiresEditorReview`, pinned by the ADR-0138 matrix in coding-workbench.test.ts).
    expect(bundle.toolSources.keiko_changeset_edit).not.toContain("editPermission");
    expect(bundle.toolSources.keiko_changeset_edit).not.toContain('action === "edit") request');
    const verificationSource = bundle.toolSources.keiko_verification;
    if (verificationSource === undefined) throw new TypeError("verification source missing");
    expect(verificationSource).toContain('actionClass: "command-execution"');
    expect(verificationSource).toContain('crypto.subtle.digest("SHA-256"');
    expect(verificationSource).toContain("request.targetPath");
    expect(verificationSource).toContain("targeted-test:${targetPathHash}");
    expect(verificationSource).toContain("targetPathHash");
    expect(verificationSource).toContain("includes(request.action)");
    expect(verificationSource).toContain("actionId: request.actionId");
    expect(verificationSource).toContain(
      "request.approvalProof = { approvalId: approvalProof.approvalId",
    );
    expect(verificationSource.indexOf("await askForGovernedPermission")).toBeLessThan(
      verificationSource.indexOf("fetch(endpoint"),
    );
    // #2473 large-file read window: the child-side source forwards the optional window arguments
    // and validates the transient pagination facts the bridge returns.
    expect(bundle.toolSources.keiko_workspace_read).toContain('"startLine"');
    expect(bundle.toolSources.keiko_workspace_read).toContain('"maxLines"');
    expect(bundle.toolSources.keiko_workspace_read).toContain("totalLines");
    expect(bundle.toolSources.keiko_workspace_read).toContain("nextStartLine");
    expect(Object.values(bundle.toolSources).join("\n")).toMatch(/changeset/u);
    // #3386/#3387/#3388: each propose-phase Git/delivery tool posts its fixed wire action/intent
    // literal, never a model-supplied one; the model never commits, pushes or opens a pull
    // request directly, it only proposes.
    expect(bundle.toolSources.keiko_git_status).toContain('const wireAction = "git";');
    expect(bundle.toolSources.keiko_git_status).toContain('"operation":"status"');
    expect(bundle.toolSources.keiko_git_diff).toContain('"operation":"diff"');
    expect(bundle.toolSources.keiko_git_stage).toContain('"operation":"stage","phase":"propose"');
    // #3902 AC2: `unstage: true` turns the stage proposal into an unstage proposal on the wire.
    expect(bundle.toolSources.keiko_git_stage).toContain(
      'if (args.unstage === true) request.operation = "unstage";',
    );
    expect(bundle.toolSources.keiko_git_stage).toContain("delete request.unstage;");
    expect(bundle.toolSources.keiko_git_commit).toContain('const wireAction = "delivery";');
    expect(bundle.toolSources.keiko_git_commit).toContain('"intent":"commit","phase":"propose"');
    expect(bundle.toolSources.keiko_git_push).toContain('"intent":"push","phase":"propose"');
    expect(bundle.toolSources.keiko_pull_request).toContain(
      '"intent":"pull-request","phase":"propose"',
    );
    expect(bundle.toolSources.keiko_ci_status).toContain('"operation":"ci"');
    const deliverySources = [
      bundle.toolSources.keiko_git_stage,
      bundle.toolSources.keiko_git_commit,
      bundle.toolSources.keiko_git_push,
      bundle.toolSources.keiko_pull_request,
      bundle.toolSources.keiko_git_execute,
    ].join("\n");
    expect(deliverySources).not.toContain("A human must approve");
    expect(deliverySources).toContain("recorded status is ready");
    expect(deliverySources).toContain("fresh approvalDisposition is ready");
    expect(deliverySources).toContain(
      "immutable recorded receipt may retain status approval-required",
    );
    expect(deliverySources).toContain("A denied proposal authorizes no effect");
    // keiko_git_execute is the one tool whose wire action/operation/intent is computed from the
    // model-supplied `kind` at call time, never a fixed literal.
    const execute = bundle.toolSources.keiko_git_execute;
    if (execute === undefined) throw new TypeError("keiko_git_execute source missing");
    expect(execute).toContain('const index = args.kind === "stage" || args.kind === "unstage";');
    expect(execute).toContain('request.action = index ? "git" : "delivery";');
    expect(execute).toContain("delete request.kind;");
    expect(JSON.stringify(harness.materialized)).toContain("{env:");
    expect(
      JSON.stringify({ result: await adapter.reconcile(), effects: harness.effects }),
    ).not.toContain(SECRET);
  });

  it.each([
    "target-attestation",
    "config-materialization",
    "endpoint",
    "authenticated-health",
    "authenticated-health-version",
    "unauthenticated-health",
    "openapi-digest",
    "policy-plugin",
    "gateway-challenge",
    "tool-facade-challenge",
    "sse-history-reconciliation",
    "session-echo",
  ] as const)("fails closed at %s without signalling a process", async (phase) => {
    const harness = readinessPorts(phase);
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toEqual({
      ok: false,
      phase,
      reason: "readiness-failed",
    });
    expect(harness.effects).toEqual([
      ...((["gateway-challenge", "tool-facade-challenge"] as readonly ReadinessPhase[]).includes(
        phase,
      )
        ? ["evt_0"]
        : []),
      "revoke-audiences",
      "abort-governed-actions",
      "wipe-ephemeral-state",
      "require-manager-reap",
    ]);
  });

  // #3897 review (P1): only a profile that depends on a governing plugin carries the port; a mapped
  // profile's configured rules govern on their own, so its readiness never enters the phase.
  it("enters the policy-plugin phase only when the composition supplies the check", async () => {
    const harness = readinessPorts();
    const { policyPluginActive: _omitted, ...withoutCheck } = harness.ports.readiness;
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      readiness: withoutCheck,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
  });

  it("keeps readiness closed until pending history covers a live identity", async () => {
    const harness = readinessPorts();
    let releaseHistory: ((events: readonly GovernedEvent[]) => void) | undefined;
    let historyCalls = 0;
    harness.ports.readiness.subscribe = (signal): AsyncIterable<OpenCodeSyncHint> =>
      hints([{ id: "evt_0" }], signal);
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> => {
      historyCalls += 1;
      if (historyCalls > 1) return Promise.resolve([]);
      return new Promise((resolve) => {
        releaseHistory = resolve;
      });
    };
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    let settled = false;
    const starting = adapter.start().finally(() => {
      settled = true;
    });
    await vi.waitFor(() => {
      expect(releaseHistory).toBeTypeOf("function");
    });

    expect(settled).toBe(false);
    releaseHistory?.([event(0, "terminal")]);
    await expect(starting).resolves.toMatchObject({ ok: true, sessionId: "ses_1" });
  });

  it("syncs once for an ephemeral server hint without requiring its identity in history", async () => {
    const harness = readinessPorts();
    const historyCheckpoints: Readonly<Record<string, number>>[] = [];
    harness.ports.readiness.subscribe = (signal): AsyncIterable<OpenCodeSyncHint> =>
      hints([{ requiresHistoryIdentity: false }], signal);
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> => {
      historyCheckpoints.push(checkpoints);
      return Promise.resolve([event(0, "terminal")]);
    };
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true, sessionId: "ses_1" });
    expect(historyCheckpoints).toEqual([{}, { ses_1: 0 }]);
    expect(harness.effects).toEqual(["evt_0"]);
  });

  it("rate-limits a 1,000-event observation burst while never dropping critical projections", async () => {
    const burst = Array.from({ length: 1_000 }, (_, index) =>
      event(
        index,
        index === 100
          ? "permission"
          : index === 300
            ? "question"
            : index === 500
              ? "tool"
              : index === 700
                ? "terminal"
                : "observation",
      ),
    );
    const historyPages = [
      burst.slice(0, 256),
      burst.slice(250, 506),
      burst.slice(500, 756),
      burst.slice(750, 1_000),
    ] as const;
    let historyPage = 0;
    const historyCheckpoints: (Readonly<Record<string, number>> | undefined)[] = [];
    const harness = readinessPorts();
    harness.ports.readiness.history = (
      checkpoints?: Readonly<Record<string, number>>,
    ): Promise<readonly GovernedEvent[]> => {
      historyCheckpoints.push(checkpoints);
      const page = historyPages[historyPage] ?? [];
      historyPage += 1;
      return Promise.resolve(page);
    };
    harness.ports.readiness.subscribe = (signal): AsyncIterable<OpenCodeSyncHint> =>
      hints([{ id: "evt_0" }, { id: "evt_700" }, { id: "evt_999" }], signal);
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    expect(historyPages.every((page) => page.length <= 256)).toBe(true);
    expect(harness.effects.length).toBeLessThanOrEqual(44);
    expect(harness.effects).toEqual(
      expect.arrayContaining(["evt_100", "evt_300", "evt_500", "evt_700"]),
    );
    expect(new Set(harness.effects).size).toBe(harness.effects.length);
    // #2254: SSE only indicates that history may have advanced. Every reconnect must resume
    // from the reconciler's last committed checkpoint, never from an implicit empty cursor.
    expect(historyCheckpoints).toEqual([
      {},
      { ses_1: 255 },
      { ses_1: 505 },
      { ses_1: 755 },
      { ses_1: 999 },
    ]);
  });

  it("bounds aggregate checkpoint copies across paged churn while preserving fixed-session terminal authority", async () => {
    let aggregate = 0;
    const churnPages = [64, 64, 64, 63].map((length) =>
      Array.from({ length }, () => {
        const result = eventFor(`ses_churn_${String(aggregate)}`, 0, "observation");
        aggregate += 1;
        return result;
      }),
    );
    const recent = churnPages.at(-1)?.at(-1);
    if (recent === undefined) throw new Error("missing churn fixture");
    const setupPages: readonly (readonly GovernedEvent[])[] = [
      [event(0, "terminal")],
      [],
      ...churnPages,
      [recent],
      [event(1, "observation"), event(2, "terminal")],
    ];
    const returnedPages: (readonly GovernedEvent[])[] = [];
    const historyCheckpoints: Readonly<Record<string, number>>[] = [];
    let page = 0;
    const harness = readinessPorts();
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> => {
      historyCheckpoints.push({ ...checkpoints });
      const result = setupPages[page] ?? [
        eventFor(`ses_overflow_${String(page - setupPages.length)}`, 0, "observation"),
      ];
      page += 1;
      returnedPages.push(result);
      return Promise.resolve(result);
    };
    harness.ports.control.status = (): Promise<"terminal"> => Promise.resolve("terminal");
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true, sessionId: "ses_1" });
    for (const pageEvents of churnPages) {
      expect(pageEvents.length).toBeGreaterThan(0);
      await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    }
    const effectsBeforeDuplicate = harness.effects.length;
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    expect(harness.effects).toHaveLength(effectsBeforeDuplicate);

    expect(adapter.armTurn()).toBe(true);
    await expect(adapter.waitForTerminal(new AbortController().signal)).resolves.toBe(true);
    const terminalResume = historyCheckpoints.at(-1);
    expect(terminalResume).toBeDefined();
    expect(Object.keys(terminalResume ?? {})).toHaveLength(256);
    expect(terminalResume?.ses_1).toBe(0);

    const effectsBeforeOverflow = harness.effects.length;
    const overflowHistoryStart = historyCheckpoints.length;
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      await expect(adapter.reconcile()).resolves.toEqual({
        ok: false,
        phase: "sse-history-reconciliation",
        reason: "readiness-failed",
      });
    }
    expect(harness.effects).toHaveLength(effectsBeforeOverflow + 4);
    expect(returnedPages.every((events) => events.length <= 1_024)).toBe(true);
    expect(
      returnedPages.every(
        (events) => Buffer.byteLength(JSON.stringify(events), "utf8") <= 1024 * 1024,
      ),
    ).toBe(true);
    expect(historyCheckpoints.every((checkpoints) => Object.keys(checkpoints).length <= 256)).toBe(
      true,
    );
    const overflowSnapshots = historyCheckpoints.slice(overflowHistoryStart);
    expect(overflowSnapshots).toHaveLength(1_000);
    expect(overflowSnapshots.every((checkpoints) => checkpoints.ses_1 === 2)).toBe(true);
    expect(overflowSnapshots.every((checkpoints) => Object.keys(checkpoints).length === 256)).toBe(
      true,
    );
    await adapter.close();
  });

  it("delivers every freshly admitted safe mutation even when observation projection is throttled", async () => {
    const harness = readinessPorts();
    const signals = new Map<string, CodingSafeActivitySignal>([
      [
        "ses_1\u00000",
        {
          kind: "message",
          messageId: "msg_user",
          role: "user",
          occurredAt: "2026-07-18T17:00:00.000Z",
        },
      ],
      [
        "ses_1\u00001",
        {
          kind: "text",
          messageId: "msg_user",
          text: "Visible",
          occurredAt: "2026-07-18T17:00:00.001Z",
        },
      ],
      [
        "ses_1\u00002",
        {
          kind: "message",
          messageId: "msg_assistant",
          role: "assistant",
          parentMessageId: "msg_user",
          occurredAt: "2026-07-18T17:00:00.002Z",
        },
      ],
    ]);
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> =>
      Promise.resolve([event(0), event(1), event(2)]);
    harness.ports.readiness.takeSafeActivity = (
      identityKey,
    ): CodingSafeActivitySignal | undefined => {
      const signal = signals.get(identityKey);
      signals.delete(identityKey);
      return signal;
    };
    const ingested: CodingSafeActivitySignal[] = [];
    harness.ports.safeActivitySink = {
      ingest: (signal): boolean => {
        ingested.push(signal);
        return true;
      },
      recordDrops: vi.fn(),
    };
    harness.ports.readiness.clearSafeActivity = vi.fn(() => {
      signals.clear();
    });
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(harness.effects.filter((value) => value.startsWith("evt_"))).toEqual(["evt_0"]);
    expect(ingested.map(({ kind }) => kind)).toEqual(["message", "text", "message"]);
    expect(harness.ports.readiness.clearSafeActivity).toHaveBeenCalledTimes(2);
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    expect(harness.ports.readiness.clearSafeActivity).toHaveBeenCalledTimes(3);
    await adapter.close();
  });

  it("does not double-count a safe-activity rejection already recorded by the projection", async () => {
    const harness = readinessPorts();
    const signal: CodingSafeActivitySignal = {
      kind: "text",
      messageId: "msg_missing",
      text: "Visible",
      occurredAt: "2026-07-18T17:00:00.001Z",
    };
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> =>
      Promise.resolve([event(0)]);
    harness.ports.readiness.takeSafeActivity = (): CodingSafeActivitySignal => signal;
    const recordDrops = vi.fn();
    harness.ports.safeActivitySink = {
      ingest: vi.fn(() => false),
      recordDrops,
    };
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(harness.ports.safeActivitySink.ingest).toHaveBeenCalledOnce();
    expect(recordDrops).not.toHaveBeenCalled();
    await adapter.close();
  });

  it("records committed native compaction lifecycle projections once with run correlation", async () => {
    const harness = readinessPorts();
    const log: ServerLogEvent[] = [];
    const compactionIdSha256 = "b".repeat(64);
    const failedCompactionIdSha256 = "d".repeat(64);
    const tailStartIdSha256 = "c".repeat(64);
    const noFinishFailure = parsedNoFinishCompactionFailure();
    const lifecycle: readonly GovernedEvent[] = [
      {
        ...event(1),
        compaction: {
          event: "started",
          compactionIdSha256,
          auto: true,
          overflow: true,
          retainedTail: false,
        },
      },
      {
        ...event(2),
        compaction: { event: "completed", compactionIdSha256 },
      },
      {
        ...event(3),
        compaction: {
          event: "tail-retained",
          compactionIdSha256,
          tailStartIdSha256,
          auto: true,
          overflow: true,
          retainedTail: true,
        },
      },
      {
        ...event(4),
        compaction: {
          event: "started",
          compactionIdSha256: failedCompactionIdSha256,
          auto: true,
          overflow: false,
          retainedTail: false,
        },
      },
      {
        ...event(5),
        kind: "terminal-failure",
        compaction: {
          event: "failed",
          compactionIdSha256: failedCompactionIdSha256,
          errorKind: "ContextOverflowError",
          finishReason: "error",
        },
      },
      noFinishFailure,
    ];
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      correlationId: "run-native-compaction",
      activityLog: {
        write: (event): void => {
          log.push(event);
        },
      },
    });

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(lifecycle);
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });

    expect(log.filter(({ op }) => op === "coding-runtime.compaction")).toEqual([
      expect.objectContaining({
        correlationId: "run-native-compaction",
        extra: {
          completeness: "complete",
          loss: "none",
          event: "started",
          compactionIdSha256,
          auto: true,
          overflow: true,
          retainedTail: false,
        },
      }),
      expect.objectContaining({
        correlationId: "run-native-compaction",
        extra: {
          completeness: "complete",
          loss: "none",
          event: "completed",
          compactionIdSha256,
        },
      }),
      expect.objectContaining({
        correlationId: "run-native-compaction",
        extra: {
          completeness: "complete",
          loss: "none",
          event: "tail-retained",
          compactionIdSha256,
          tailStartIdSha256,
          auto: true,
          overflow: true,
          retainedTail: true,
        },
      }),
      expect.objectContaining({
        correlationId: "run-native-compaction",
        extra: {
          completeness: "complete",
          loss: "none",
          event: "started",
          compactionIdSha256: failedCompactionIdSha256,
          auto: true,
          overflow: false,
          retainedTail: false,
        },
      }),
      expect.objectContaining({
        level: "error",
        correlationId: "run-native-compaction",
        errorKind: "internal",
        extra: {
          completeness: "complete",
          loss: "none",
          event: "failed",
          compactionIdSha256: failedCompactionIdSha256,
          compactionErrorKind: "ContextOverflowError",
          finishReason: "error",
        },
      }),
      expect.objectContaining({
        level: "error",
        correlationId: "run-native-compaction",
        errorKind: "internal",
        extra: {
          completeness: "complete",
          loss: "none",
          event: "failed",
          compactionIdSha256: createHash("sha256").update("msg_compaction_no_finish").digest("hex"),
          compactionErrorKind: "ContextOverflowError",
          finishReason: "error",
        },
      }),
    ]);
    expect(JSON.stringify(log)).not.toMatch(/msg_|provider body/u);
    const startedCompactionEvent = log.find(
      (entry) => entry.op === "coding-runtime.compaction" && entry.extra?.event === "started",
    );
    const compactionProof = expectActivityLogProof(
      "coding-runtime.compaction.emitted-line",
      formatActivityLogProofLine(startedCompactionEvent ?? {}),
    );
    expect(compactionProof).toMatchObject({
      correlationId: "run-native-compaction",
      event: "started",
      compactionIdSha256,
      auto: true,
      overflow: true,
      retainedTail: false,
    });
    await adapter.close();
  });

  it("delivers more than 256 critical events across acknowledged pages exactly once", async () => {
    const harness = readinessPorts();
    let sequence = 0;
    const activityLog = createBufferedServerLogSink();
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> => {
      const page = Array.from({ length: 64 }, () => event(sequence++, "tool"));
      return Promise.resolve(page);
    };
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      activityLog,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    for (let page = 0; page < 8; page += 1)
      await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    expect(harness.effects.filter((value) => value.startsWith("evt_"))).toHaveLength(sequence);
    expect(new Set(harness.effects).size).toBe(harness.effects.length);
    expect(
      activityLog.events
        .filter((event) => event.op === "coding-runtime.readiness.phase")
        .map((event) => event.extra),
    ).toContainEqual(expect.objectContaining({ phase: "sse-history-reconciliation" }));
    await adapter.close();
  });

  it("fails closed when a critical-only reconciliation page exceeds bounded staging", async () => {
    const harness = readinessPorts();
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(Array.from({ length: 257 }, (_, index) => event(index, "permission")));
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toEqual({
      ok: false,
      phase: "sse-history-reconciliation",
      reason: "readiness-failed",
    });
    expect(harness.effects.filter((value) => value.startsWith("evt_"))).toEqual([]);
  });

  it("does not repeat an already prepared governed effect after a later effect fails and retry runs", async () => {
    const harness = readinessPorts();
    let failSecond = true;
    let historyCalls = 0;
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> => {
      historyCalls += 1;
      return Promise.resolve([event(0, "permission"), event(1, "tool")]);
    };
    const applied = new Set<string>();
    const sink = harness.ports.governedSink as {
      execute: (identityKey: string, value: GovernedEvent) => Promise<"applied" | "duplicate">;
    };
    sink.execute = (identityKey, value): Promise<"applied" | "duplicate"> => {
      if (value.id === "evt_1" && failSecond) {
        failSecond = false;
        return Promise.reject(new Error("sink-failed"));
      }
      if (applied.has(identityKey)) return Promise.resolve("duplicate");
      applied.add(identityKey);
      harness.effects.push(value.id);
      return Promise.resolve("applied");
    };
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: false });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(historyCalls).toBeGreaterThanOrEqual(2);
    expect(harness.effects.filter((value) => value === "evt_0")).toHaveLength(1);
  });

  // The first subscription readies the adapter; every later one ends without a hint.
  function failStreamAfterReady(harness: ReturnType<typeof readinessPorts>): void {
    let subscriptions = 0;
    harness.ports.readiness.subscribe = (): AsyncIterable<OpenCodeSyncHint> => {
      subscriptions += 1;
      return subscriptions === 1 ? finiteHints([{ id: "evt_0" }]) : finiteHints([]);
    };
  }

  // A fake monitor clock: every backoff wait advances it, so the time budget is deterministic.
  function backoffClock(): {
    readonly reconnect: NonNullable<OpenCodeRuntimeAdapterPorts["reconnect"]>;
    readonly delays: number[];
  } {
    const delays: number[] = [];
    let nowMs = 0;
    return {
      delays,
      reconnect: {
        random: (): number => 1,
        now: (): number => nowMs,
        delay: (ms): Promise<void> => {
          delays.push(ms);
          nowMs += ms;
          return Promise.resolve();
        },
      },
    };
  }

  // Audit finding 15: the monitor used to reconnect three times back to back, so a sidecar that
  // refused a connection burned the whole budget in milliseconds. Reconnects now back off
  // exponentially with jitter inside a time budget, and a stream that keeps failing still ends in
  // exactly one terminal monitor failure.
  it("backs off exponentially between reconnects and reports one terminal failure when the time budget is spent", async () => {
    const harness = readinessPorts();
    failStreamAfterReady(harness);
    const clock = backoffClock();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      reconnect: clock.reconnect,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));

    await vi.waitFor(() => {
      expect(failures).toEqual(["failed"]);
    });
    expect(clock.delays).toEqual([250, 500, 1_000, 2_000, 4_000, 8_000, 8_000]);
    dispose();
    await adapter.close();
  });

  it("jitters each reconnect delay between half and all of its backoff ceiling", async () => {
    const harness = readinessPorts();
    failStreamAfterReady(harness);
    const clock = backoffClock();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      reconnect: { ...clock.reconnect, random: (): number => 0 },
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));

    await vi.waitFor(() => {
      expect(failures).toEqual(["failed"]);
    });
    expect(clock.delays.slice(0, 4)).toEqual([125, 250, 500, 1_000]);
    dispose();
    await adapter.close();
  });

  it("stops waiting between reconnects as soon as the monitor is disposed", async () => {
    const harness = readinessPorts();
    failStreamAfterReady(harness);
    let waiting: AbortSignal | undefined;
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      reconnect: {
        delay: (_ms, signal): Promise<void> => {
          waiting = signal;
          return new Promise<void>((resolve) => {
            signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
        },
      },
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));
    await vi.waitFor(() => {
      expect(waiting).toBeDefined();
    });

    dispose();
    await adapter.close();

    expect(waiting?.aborted).toBe(true);
    expect(failures).toEqual([]);
  });

  it("records the cause of a reconciliation that throws, body-free, under the run's correlation", async () => {
    const harness = readinessPorts();
    const records: ServerDiagnosticRecord[] = [];
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      diagnostics: { record: (record) => void records.push(record) },
      correlationId: "run-reconcile-1",
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    harness.ports.readiness.history = (): Promise<readonly GovernedEvent[]> =>
      Promise.reject(new Error("SENTINEL_HISTORY_BODY"));

    await expect(adapter.reconcile()).resolves.toEqual({
      ok: false,
      phase: "sse-history-reconciliation",
      reason: "readiness-failed",
    });

    expect(records).toEqual([
      expect.objectContaining({
        correlationId: "run-reconcile-1",
        operation: "coding-runtime.monitor",
        source: "opencode.reconcile",
        code: "stage=reconcile:reason=history-reconcile-failed",
      }),
    ]);
    expect(JSON.stringify(records)).not.toContain("SENTINEL_HISTORY_BODY");
    await adapter.close();
  });

  it("records each reconnect decision as a body-free diagnostic under the run's correlation", async () => {
    const harness = readinessPorts();
    failStreamAfterReady(harness);
    const records: ServerDiagnosticRecord[] = [];
    const clock = backoffClock();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      diagnostics: { record: (record) => void records.push(record) },
      correlationId: "run-reconnect-1",
      reconnect: clock.reconnect,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));
    await vi.waitFor(() => {
      expect(failures).toEqual(["failed"]);
    });

    const reconnects = records.filter((record) => record.source === "opencode.monitor.reconnect");
    // Each code is the pinned text plus one closed `cause` token, and nothing else: a cause outside
    // the closed vocabulary leaves its suffix in place and fails the comparison below.
    expect(
      reconnects.map((record) =>
        record.code?.replace(
          /:cause=(?:events-ended|events-invalid|history-incomplete|history-invalid|stream-error)$/u,
          "",
        ),
      ),
    ).toEqual([
      "stage=monitor:reason=backoff:attempt=1:delayMs=250:failingForMs=0",
      "stage=monitor:reason=backoff:attempt=2:delayMs=500:failingForMs=250",
      "stage=monitor:reason=backoff:attempt=3:delayMs=1000:failingForMs=750",
      "stage=monitor:reason=backoff:attempt=4:delayMs=2000:failingForMs=1750",
      "stage=monitor:reason=backoff:attempt=5:delayMs=4000:failingForMs=3750",
      "stage=monitor:reason=backoff:attempt=6:delayMs=8000:failingForMs=7750",
      "stage=monitor:reason=backoff:attempt=7:delayMs=8000:failingForMs=15750",
      "stage=monitor:reason=budget-exhausted:attempt=8:delayMs=8000:failingForMs=23750",
    ]);
    expect(reconnects.every((record) => record.correlationId === "run-reconnect-1")).toBe(true);
    dispose();
    await adapter.close();
  });

  // Audit finding 2: a half-dead runtime that delivers one hint and then drops used to reset the
  // reconnect budget on every hint, so the monitor reconnected every 250 ms forever.
  it("fails a flapping stream (one hint, then a drop) instead of reconnecting forever", async () => {
    const harness = readinessPorts();
    let subscriptions = 0;
    harness.ports.readiness.subscribe = (): AsyncIterable<OpenCodeSyncHint> => {
      subscriptions += 1;
      if (subscriptions === 1) return finiteHints([{ id: "evt_0" }]);
      return (async function* (): AsyncIterable<OpenCodeSyncHint> {
        await Promise.resolve();
        yield { requiresHistoryIdentity: false };
        throw new TypeError("socket-reset");
      })();
    };
    const records: ServerDiagnosticRecord[] = [];
    const clock = backoffClock();
    // Each wait yields to the macrotask queue, so an unbounded reconnect loop fails the wait below
    // instead of starving the test's own timers.
    const advance = clock.reconnect.delay;
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      diagnostics: { record: (record) => void records.push(record) },
      reconnect: {
        ...clock.reconnect,
        delay: async (ms, signal): Promise<void> => {
          await advance?.(ms, signal);
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        },
      },
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));

    await vi.waitFor(() => {
      expect(failures).toEqual(["failed"]);
    });
    expect(subscriptions).toBeLessThan(60);
    expect(Math.max(...clock.delays)).toBe(8_000);
    const lines = records.filter((record) => record.source === "opencode.monitor.reconnect");
    expect(lines.at(-1)?.code).toContain("reason=budget-exhausted");
    // The first line is the finished first subscription; every later one is the dropped stream.
    expect(lines.slice(1).every((r) => r.code?.endsWith(":cause=stream-error") === true)).toBe(
      true,
    );
    dispose();
    await adapter.close();
  });

  it("records the closed cause of each reconnect on the reconnect line", async () => {
    const harness = readinessPorts();
    failStreamAfterReady(harness);
    const records: ServerDiagnosticRecord[] = [];
    const clock = backoffClock();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      diagnostics: { record: (record) => void records.push(record) },
      reconnect: clock.reconnect,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));
    await vi.waitFor(() => {
      expect(failures).toEqual(["failed"]);
    });
    const lines = records.filter((record) => record.source === "opencode.monitor.reconnect");
    // The first subscription ended; every reopened one ended before its first hint.
    expect(lines[0]?.code).toMatch(/:cause=events-ended$/u);
    expect(lines.slice(1).every((r) => r.code?.endsWith(":cause=events-invalid") === true)).toBe(
      true,
    );
    dispose();
    await adapter.close();
  });

  it("fails the monitor at once on a history the projection deterministically refuses", async () => {
    const harness = readinessPorts();
    let subscriptions = 0;
    let broken = false;
    harness.ports.readiness.subscribe = (signal): AsyncIterable<OpenCodeSyncHint> => {
      subscriptions += 1;
      return subscriptions === 1
        ? finiteHints([{ id: "evt_0" }])
        : hints([{ requiresHistoryIdentity: false }], signal);
    };
    const readHistory = harness.ports.readiness.history;
    harness.ports.readiness.history = (...args): ReturnType<typeof readHistory> => {
      if (broken) {
        return Promise.reject(new OpenCodeV2HistoryError("reason=event-unknown:type=unsupported"));
      }
      return readHistory(...args);
    };
    const records: ServerDiagnosticRecord[] = [];
    const clock = backoffClock();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      diagnostics: { record: (record) => void records.push(record) },
      reconnect: clock.reconnect,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    broken = true;
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));
    await vi.waitFor(() => {
      expect(failures).toEqual(["failed"]);
    });
    // The refusal repeats on every read, so a reconnect can only fail again: no backoff is spent.
    expect(clock.delays.length).toBeLessThanOrEqual(1);
    const lines = records.filter((record) => record.source === "opencode.monitor.reconnect");
    expect(lines.at(-1)?.code).toMatch(/:cause=history-invalid$/u);
    dispose();
    await adapter.close();
  });

  it("reconnects after a refusal that depends on the projection's own checkpoint", async () => {
    const harness = readinessPorts();
    let subscriptions = 0;
    let refusals = 0;
    let broken = false;
    harness.ports.readiness.subscribe = (signal): AsyncIterable<OpenCodeSyncHint> => {
      subscriptions += 1;
      return subscriptions === 1
        ? finiteHints([{ id: "evt_0" }])
        : hints([{ requiresHistoryIdentity: false }], signal);
    };
    const readHistory = harness.ports.readiness.history;
    harness.ports.readiness.history = (...args): ReturnType<typeof readHistory> => {
      if (broken) {
        broken = false;
        refusals += 1;
        return Promise.reject(new OpenCodeV2HistoryError(OPENCODE_V2_TEXT_PREFIX_INVALID));
      }
      return readHistory(...args);
    };
    const clock = backoffClock();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      reconnect: clock.reconnect,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    broken = true;
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));
    await vi.waitFor(() => {
      expect(refusals).toBe(1);
      expect(subscriptions).toBeGreaterThanOrEqual(3);
    });
    expect(failures).toEqual([]);
    dispose();
    await adapter.close();
  });

  it("resets the reconnect budget after each successful live reconciliation", async () => {
    const harness = readinessPorts();
    let subscriptions = 0;
    harness.ports.readiness.subscribe = (signal): AsyncIterable<OpenCodeSyncHint> => {
      subscriptions += 1;
      if (subscriptions === 1) return finiteHints([{ id: "evt_0" }]);
      if (subscriptions <= 9) return finiteHints([{ requiresHistoryIdentity: false }]);
      return hints([{ requiresHistoryIdentity: false }], signal);
    };
    const clock = backoffClock();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
      ...harness.ports,
      reconnect: clock.reconnect,
    });
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    const failures: string[] = [];
    const dispose = adapter.monitor(() => failures.push("failed"));

    await vi.waitFor(() => {
      expect(subscriptions).toBe(10);
    });
    expect(failures).toEqual([]);
    dispose();
    await adapter.close();
  });

  it("arms before live activity and accepts terminal only after matching-session activity", async () => {
    const harness = readinessPorts();
    let postArmHistory = false;
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(
        checkpoints.ses_1 === undefined
          ? [event(0, "terminal")]
          : postArmHistory && checkpoints.ses_1 === 0
            ? [event(1, "observation"), event(2, "terminal")]
            : [],
      );
    let subscriptions = 0;
    harness.ports.readiness.subscribe = (signal): AsyncIterable<OpenCodeSyncHint> => {
      subscriptions += 1;
      return subscriptions === 1
        ? finiteHints([
            { requiresHistoryIdentity: false },
            {
              requiresHistoryIdentity: false,
              control: { sessionId: "ses_other", state: "terminal" },
            },
            {
              requiresHistoryIdentity: false,
              control: { sessionId: "ses_1", state: "activity" },
            },
            {
              requiresHistoryIdentity: false,
              control: { sessionId: "ses_1", state: "terminal" },
            },
          ])
        : hints([{ requiresHistoryIdentity: false }], signal);
    };
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    postArmHistory = true;
    expect(adapter.armTurn()).toBe(true);
    const dispose = adapter.monitor(() => undefined);
    await expect(adapter.waitForTerminal(new AbortController().signal)).resolves.toBe(true);
    dispose();
    await adapter.close();
  });

  it("reconciles the readiness challenge terminal before exposing ready", async () => {
    const harness = readinessPorts();
    let challenged = false;
    harness.ports.readiness.gatewayChallenge = (): Promise<boolean> => {
      challenged = true;
      return Promise.resolve(true);
    };
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(
        checkpoints.ses_1 === undefined
          ? [event(0)]
          : challenged && checkpoints.ses_1 === 0
            ? [event(1, "terminal")]
            : [],
      );
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(harness.effects).toEqual(["evt_0", "evt_1"]);
    await adapter.close();
  });

  it("accepts causally ordered post-arm evidence and terminal history when live status was missed", async () => {
    const harness = readinessPorts();
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(
        checkpoints.ses_1 === undefined
          ? [event(0)]
          : checkpoints.ses_1 === 0
            ? [event(1, "terminal")]
            : checkpoints.ses_1 === 1
              ? [event(2, "observation")]
              : checkpoints.ses_1 === 2
                ? [event(3, "terminal"), event(4, "observation")]
                : [],
      );
    harness.ports.control.status = (): Promise<"terminal"> => Promise.resolve("terminal");
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(adapter.armTurn()).toBe(true);
    await expect(adapter.waitForTerminal(AbortSignal.timeout(750))).resolves.toBe(true);
    await adapter.close();
  });

  it("returns failure for a causally ordered failed assistant completion", async () => {
    const harness = readinessPorts();
    let postArmHistory = false;
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(
        checkpoints.ses_1 === undefined
          ? [event(0, "terminal")]
          : postArmHistory && checkpoints.ses_1 === 0
            ? [event(1, "observation"), event(2, "terminal-failure")]
            : [],
      );
    harness.ports.control.status = (): Promise<"terminal"> => Promise.resolve("terminal");
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    postArmHistory = true;
    expect(adapter.armTurn()).toBe(true);
    await expect(adapter.waitForTerminal(AbortSignal.timeout(750))).resolves.toBe(false);
    await adapter.close();
  });

  it("keeps history reconciliation live across terminal-control and terminal-failure events (#2644)", async () => {
    const harness = readinessPorts();
    let postReady = false;
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(
        checkpoints.ses_1 === undefined
          ? [event(0, "terminal")]
          : postReady && checkpoints.ses_1 === 0
            ? [event(1, "terminal-control"), event(2, "terminal-failure"), event(3, "observation")]
            : [],
      );
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    postReady = true;
    // The classifier emits session.idle as terminal-control and a non-stop assistant completion
    // as terminal-failure; both must reconcile as history, not collapse the whole plan.
    await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
    expect(harness.effects).toEqual(expect.arrayContaining(["evt_1", "evt_2", "evt_3"]));
    await adapter.close();
  });

  it("waits for terminal status after fresh post-arm completion arrives while status is busy", async () => {
    vi.useFakeTimers();
    try {
      const harness = readinessPorts();
      let postArmHistory = false;
      harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
        Promise.resolve(
          checkpoints.ses_1 === undefined
            ? [event(0)]
            : postArmHistory && checkpoints.ses_1 === 0
              ? [event(1, "observation")]
              : checkpoints.ses_1 === 1
                ? [event(2, "terminal")]
                : [],
        );
      let statusCalls = 0;
      harness.ports.control.status = (): Promise<"activity" | "terminal"> => {
        statusCalls += 1;
        return Promise.resolve(statusCalls === 1 ? "activity" : "terminal");
      };
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

      await expect(adapter.start()).resolves.toMatchObject({ ok: true });
      postArmHistory = true;
      expect(adapter.armTurn()).toBe(true);
      await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
      let settled: OpenCodeTurnOutcome | undefined;
      const waiting = adapter.waitForTerminal(new AbortController().signal).then((result) => {
        settled = result;
        return result;
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(statusCalls).toBe(1);
      expect(settled).toBeUndefined();
      await vi.advanceTimersByTimeAsync(250);
      await expect(waiting).resolves.toBe(true);
      expect(statusCalls).toBe(2);
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a pre-task terminal status when activity follows before durable completion", async () => {
    vi.useFakeTimers();
    try {
      const harness = readinessPorts();
      let freshAvailable = false;
      let postArmHistory = false;
      harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
        Promise.resolve(
          checkpoints.ses_1 === undefined
            ? [event(0)]
            : postArmHistory && checkpoints.ses_1 === 0
              ? [event(1, "observation")]
              : freshAvailable && checkpoints.ses_1 === 1
                ? [event(2, "terminal")]
                : [],
        );
      let statusCalls = 0;
      harness.ports.control.status = (): Promise<"activity" | "terminal"> => {
        statusCalls += 1;
        return Promise.resolve(statusCalls === 2 ? "activity" : "terminal");
      };
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

      await expect(adapter.start()).resolves.toMatchObject({ ok: true });
      postArmHistory = true;
      expect(adapter.armTurn()).toBe(true);
      let settled: OpenCodeTurnOutcome | undefined;
      const waiting = adapter.waitForTerminal(new AbortController().signal).then((result) => {
        settled = result;
        return result;
      });
      await Promise.resolve();
      await Promise.resolve();
      expect(statusCalls).toBe(1);
      expect(settled).toBeUndefined();

      await vi.advanceTimersByTimeAsync(250);
      expect(statusCalls).toBe(2);
      freshAvailable = true;
      await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
      await Promise.resolve();
      expect(settled).toBeUndefined();

      await vi.advanceTimersByTimeAsync(250);
      await expect(waiting).resolves.toBe(true);
      expect(statusCalls).toBe(3);
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects a readiness terminal that is not newer than the armed checkpoint", async () => {
    const harness = readinessPorts();
    let historyCalls = 0;
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> => {
      historyCalls += 1;
      return Promise.resolve(
        checkpoints.ses_1 === undefined
          ? [event(0)]
          : checkpoints.ses_1 === 0
            ? [event(1, "terminal")]
            : [],
      );
    };
    harness.ports.control.status = (): Promise<"terminal"> => Promise.resolve("terminal");
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(adapter.armTurn()).toBe(true);
    const caller = new AbortController();
    const waiting = adapter.waitForTerminal(caller.signal);
    await vi.waitFor(() => {
      expect(historyCalls).toBeGreaterThanOrEqual(3);
    });
    caller.abort();
    await expect(waiting).resolves.toBe(false);
    await adapter.close();
  });

  it("rejects a fresh terminal history event for a different session", async () => {
    const harness = readinessPorts();
    const otherTerminal = eventFor("ses_other", 0, "terminal");
    harness.ports.readiness.history = (checkpoints): Promise<readonly GovernedEvent[]> =>
      Promise.resolve(
        checkpoints.ses_1 === undefined
          ? [event(0)]
          : checkpoints.ses_1 === 0
            ? [event(1, "terminal")]
            : checkpoints.ses_other === undefined
              ? [otherTerminal]
              : [],
      );
    harness.ports.control.status = (): Promise<"terminal"> => Promise.resolve("terminal");
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(adapter.armTurn()).toBe(true);
    const caller = new AbortController();
    const waiting = adapter.waitForTerminal(caller.signal);
    await vi.waitFor(() => {
      expect(harness.effects).toContain(otherTerminal.id);
    });
    caller.abort();
    await expect(waiting).resolves.toBe(false);
    await adapter.close();
  });

  // Audit finding 6: the status poll ran every 250 ms for the whole turn even while the live
  // stream was healthy and would have woken the wait on any change.
  it("backs off the status poll while the live stream is healthy", async () => {
    vi.useFakeTimers();
    try {
      const harness = readinessPorts();
      let statusCalls = 0;
      harness.ports.control.status = (): Promise<"activity"> => {
        statusCalls += 1;
        return Promise.resolve("activity");
      };
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
      await expect(adapter.start()).resolves.toMatchObject({ ok: true });
      const stopMonitor = adapter.monitor(() => undefined);
      expect(adapter.armTurn()).toBe(true);
      const waiting = adapter.waitForTerminal(new AbortController().signal);

      await vi.advanceTimersByTimeAsync(4_000);

      expect(statusCalls).toBeLessThanOrEqual(6);
      expect(statusCalls).toBeGreaterThanOrEqual(3);
      adapter.cancelTurn();
      stopMonitor();
      await expect(waiting).resolves.toBe(false);
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the status poll to its base delay when a live notification ends a wait", async () => {
    vi.useFakeTimers();
    try {
      const harness = readinessPorts();
      const channel = hintChannel({ id: "evt_0" });
      harness.ports.readiness.subscribe = channel.subscribe;
      const pollTimes: number[] = [];
      harness.ports.control.status = (): Promise<"activity"> => {
        pollTimes.push(Date.now());
        return Promise.resolve("activity");
      };
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
      await expect(adapter.start()).resolves.toMatchObject({ ok: true });
      const stopMonitor = adapter.monitor(() => undefined);
      expect(adapter.armTurn()).toBe(true);
      const waiting = adapter.waitForTerminal(new AbortController().signal);
      await vi.advanceTimersByTimeAsync(5_000);
      const gaps = (times: readonly number[]): number[] =>
        times.slice(1).map((time, index) => time - (times[index] ?? time));
      expect(gaps(pollTimes).at(-1)).toBe(2_000);

      const quietPolls = pollTimes.length;
      channel.push({
        requiresHistoryIdentity: false,
        control: { sessionId: "ses_1", state: "terminal" },
      });
      await vi.advanceTimersByTimeAsync(260);

      // The notification ends the wait at once; the next wait starts again at 250 ms, not 2 s.
      expect(gaps(pollTimes.slice(quietPolls - 1)).slice(1)).toEqual([250]);
      adapter.cancelTurn();
      stopMonitor();
      await expect(waiting).resolves.toBe(false);
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a failing status poll on a bounded diagnostic line", async () => {
    vi.useFakeTimers();
    try {
      const harness = readinessPorts();
      harness.ports.control.status = (): Promise<never> =>
        Promise.reject(new TypeError("status-unreachable"));
      const records: ServerDiagnosticRecord[] = [];
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter({
        ...harness.ports,
        diagnostics: { record: (record) => void records.push(record) },
        correlationId: "run-poll-1",
      });
      await expect(adapter.start()).resolves.toMatchObject({ ok: true });
      expect(adapter.armTurn()).toBe(true);
      const waiting = adapter.waitForTerminal(new AbortController().signal);

      await vi.advanceTimersByTimeAsync(3_000);

      const lines = records.filter((line) => line.source === "opencode.turn.poll");
      expect(lines.map((line) => line.code)).toEqual([
        "stage=turn-poll:reason=status-failed:streak=1",
        "stage=turn-poll:reason=status-failed:streak=2",
        "stage=turn-poll:reason=status-failed:streak=4",
        "stage=turn-poll:reason=status-failed:streak=8",
      ]);
      expect(lines.every((line) => line.correlationId === "run-poll-1")).toBe(true);
      expect(lines.every((line) => line.errorClass === "TypeError")).toBe(true);
      adapter.cancelTurn();
      await expect(waiting).resolves.toBe(false);
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the bounded poll interval after activity before requesting status again", async () => {
    vi.useFakeTimers();
    try {
      const harness = readinessPorts();
      let statusCalls = 0;
      let releaseSecondStatus: ((value: undefined) => void) | undefined;
      harness.ports.control.status = (): Promise<"activity" | undefined> => {
        statusCalls += 1;
        if (statusCalls === 1) return Promise.resolve("activity");
        return new Promise((resolve) => {
          releaseSecondStatus = resolve;
        });
      };
      const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);

      await expect(adapter.start()).resolves.toMatchObject({ ok: true });
      expect(adapter.armTurn()).toBe(true);
      const waiting = adapter.waitForTerminal(new AbortController().signal);
      await Promise.resolve();
      await Promise.resolve();
      expect(statusCalls).toBe(1);

      await vi.advanceTimersByTimeAsync(250);
      expect(statusCalls).toBe(2);
      adapter.cancelTurn();
      releaseSecondStatus?.(undefined);
      await expect(waiting).resolves.toBe(false);
      await adapter.close();
    } finally {
      vi.useRealTimers();
    }
  });

  // Regression: PR #3099 P2 follow-up. `waitForTerminal` has an outer guard that returns before
  // entering the poll loop when the caller signal is already aborted. The turn-settlement
  // finally must sit OUTSIDE that guard so the already-aborted path also clears turnArmed —
  // otherwise the next armTurn() short-circuits and no further turn can ever run.
  it("KEIKO-0240 (early-abort): settles the turn when waitForTerminal receives an already-aborted signal", async () => {
    const harness = readinessPorts();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(adapter.armTurn()).toBe(true);
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(adapter.waitForTerminal(preAborted.signal)).resolves.toBe(false);
    // Before the fix: turnArmed remained true → next armTurn returned false.
    expect(adapter.armTurn()).toBe(true);
    await adapter.close();
  });

  // Regression: KEIKO-0240. Before this fix, when waitForTerminal exited via caller abort or
  // its own 30-minute deadline WITHOUT the turn ever settling, `turnArmed` stayed true — every
  // subsequent armTurn() on the same adapter instance short-circuited to `false` and no further
  // turns could run. Any unsettled exit must now settle the turn as failed so armTurn() can
  // succeed again. Exercised here through the caller-signal abort seam because the mock
  // control.status signature this suite uses does not accept a signal parameter (a fake-timer
  // path against the internal 30-minute deadline needs a signal-aware status mock, which the
  // test-local Ports type does not model).
  it("KEIKO-0240: settles the turn on caller abort so a subsequent armTurn() can succeed", async () => {
    const harness = readinessPorts();
    let releaseStatus: (() => void) | undefined;
    harness.ports.control.status = (): Promise<undefined> =>
      new Promise<undefined>((resolve) => {
        releaseStatus = (): void => {
          resolve(undefined);
        };
      });
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(adapter.armTurn()).toBe(true);
    const caller = new AbortController();
    const waiting = adapter.waitForTerminal(caller.signal);
    // Give the poll loop a microtask to reach the awaiting-status state, then abort the caller.
    await Promise.resolve();
    caller.abort();
    releaseStatus?.();
    await expect(waiting).resolves.toBe(false);
    // Before the fix, this returned false because turnArmed was still true from the leaked turn.
    expect(adapter.armTurn()).toBe(true);
    await adapter.close();
  });

  // ADR-0137 D10: a steering or queued message only has a turn to join while one is in flight. The
  // adapter is the one place that knows: armed and not settled, failed, cancelled or closed.
  it("reports a turn in flight exactly from arming until it settles, is cancelled or the adapter closes", async () => {
    const harness = readinessPorts();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(adapter.turnInFlight()).toBe(false);

    expect(adapter.armTurn()).toBe(true);
    expect(adapter.turnInFlight()).toBe(true);
    adapter.cancelTurn();
    expect(adapter.turnInFlight()).toBe(false);

    expect(adapter.armTurn()).toBe(true);
    const preAborted = new AbortController();
    preAborted.abort();
    await expect(adapter.waitForTerminal(preAborted.signal)).resolves.toBe(false);
    expect(adapter.turnInFlight(), "a settled (failed) turn is no longer in flight").toBe(false);

    expect(adapter.armTurn()).toBe(true);
    expect(adapter.turnInFlight()).toBe(true);
    await adapter.close();
    expect(adapter.turnInFlight(), "a closed adapter has no turn").toBe(false);
  });

  it("reports no turn in flight when the turn could not be armed", async () => {
    const harness = readinessPorts();
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
    expect(adapter.armTurn()).toBe(false);
    expect(adapter.turnInFlight()).toBe(false);
    await adapter.close();
  });
});

// #3406/#3414: dispatches the model-visible keiko_repository_search tool through the same
// generated-source mechanism every other governed tool uses (GeneratedToolAction/toolSource),
// consuming #3386's already-mounted H1 handler rather than adding a second dispatch path.
describe("keiko_repository_search generated tool dispatch", () => {
  interface GeneratedRepositorySearchContext {
    readonly sessionID: string;
    readonly callID: string;
    readonly abort: AbortSignal;
    readonly ask: (request: Record<string, unknown>) => Promise<void>;
  }
  interface GeneratedRepositorySearchTool {
    readonly execute: (
      args: Record<string, unknown>,
      context: GeneratedRepositorySearchContext,
    ) => Promise<{ readonly title: string; readonly output: string; readonly metadata: unknown }>;
  }

  /** Executes the repository-owned generated shim in isolation, never model- or workspace-supplied source. */
  function loadRepositorySearchTool(fetchImpl: typeof fetch): GeneratedRepositorySearchTool {
    const source = createGeneratedOpenCodeBundle().toolSources.keiko_repository_search;
    if (source === undefined) throw new Error("keiko_repository_search tool source missing");
    const script = new Script(
      `${source.replace("export default", "const generated =")}\ngenerated;`,
    );
    const value: unknown = script.runInNewContext(
      {
        process: {
          env: {
            KEIKO_TOOL_FACADE_URL: "https://tool-facade.internal/invoke",
            KEIKO_TOOL_FACADE_CAPABILITY: "capability-token",
          },
        },
        fetch: fetchImpl,
        AbortController,
        TextEncoder,
        TextDecoder,
        Uint8Array,
        setTimeout,
        clearTimeout,
      },
      { timeout: 1000 },
    );
    if (
      typeof value !== "object" ||
      value === null ||
      !("execute" in value) ||
      typeof value.execute !== "function"
    ) {
      throw new Error("generated repository-search tool invalid");
    }
    return value as GeneratedRepositorySearchTool;
  }

  function boundedCompletedSearchResponse(): Response {
    return new Response(
      JSON.stringify({
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
        search: {
          ok: true,
          kind: "search",
          hits: [
            {
              path: "src/a.ts",
              startLine: 1,
              endLine: 2,
              snippet: "const a = 1;",
              redacted: false,
              snippetTruncated: false,
            },
          ],
          truncationReasons: [],
          metrics: { candidatesDiscovered: 1, filesScanned: 1, skippedFiles: 0, durationMs: 1 },
        },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }

  // Fails before #3414: without a `keiko_repository_search` entry in
  // OPENCODE_TOOL_SOURCE_DEFINITIONS, createGeneratedOpenCodeBundle().toolSources never has this
  // key, so the real pinned OpenCode runtime would have no generated tool to expose at all.
  it("is present in the generated bundle", () => {
    expect(createGeneratedOpenCodeBundle().toolSources.keiko_repository_search).toBeDefined();
  });

  it("nests the model's arguments under repositoryRequest so the real production parser accepts the request, and returns the bounded result", async () => {
    let capturedBody: string | undefined;
    const tool = loadRepositorySearchTool((_input: unknown, init?: RequestInit) => {
      capturedBody = typeof init?.body === "string" ? init.body : undefined;
      return Promise.resolve(boundedCompletedSearchResponse());
    });

    const result = await tool.execute(
      {
        mode: "lexical",
        query: "safeActivity",
        caseSensitive: false,
        includeGlobs: [],
        excludeGlobs: [],
        maxResults: 10,
      },
      {
        sessionID: "ses_1",
        callID: "call_1",
        abort: new AbortController().signal,
        ask: (): Promise<void> => Promise.resolve(),
      },
    );

    if (capturedBody === undefined) throw new Error("expected the generated tool to call fetch");
    // Reaches the handler: codingToolIpc.ts's real `searchRequest` parser (the exact production
    // entry point productionManagedWorktreeTools.ts's repositorySearch port dispatches from) must
    // accept the generated wire body as a "search" action with the model's arguments intact.
    const parsed = parseCodingToolRequest(capturedBody, CODING_TOOL_MAX_BODY_BYTES);
    if (parsed?.action !== "search")
      throw new Error("expected the real production parser to accept a search action request");
    expect(parsed.repositoryRequest).toEqual({
      kind: "search",
      mode: "lexical",
      query: "safeActivity",
      caseSensitive: false,
      includeGlobs: [],
      excludeGlobs: [],
      maxResults: 10,
    });
    expect(result.title).toBe("repository-search");
    const output: unknown = JSON.parse(result.output);
    expect(output).toMatchObject({ status: "completed" });
    const hits = (output as { search: { hits: readonly unknown[] } }).search.hits;
    // Bounded per #3414: never more than the handler's own returnedHits ceiling.
    expect(hits.length).toBeLessThanOrEqual(50);
  });

  it("accepts the canonical timeout result from the server without collapsing it", async () => {
    const tool = loadRepositorySearchTool(() =>
      Promise.resolve(
        new Response(JSON.stringify({ status: "timeout", evidence: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );

    const result = await tool.execute(
      {
        mode: "lexical",
        query: "safeActivity",
        caseSensitive: false,
        includeGlobs: [],
        excludeGlobs: [],
        maxResults: 10,
      },
      {
        sessionID: "ses_1",
        callID: "call_timeout",
        abort: new AbortController().signal,
        ask: (): Promise<void> => Promise.resolve(),
      },
    );

    expect(JSON.parse(result.output)).toEqual({ status: "timeout", evidence: [] });
  });

  it("rejects a flat, unnested wire body the same real parser would reject (proves the nesting is load-bearing)", () => {
    const flatBody = JSON.stringify({
      action: "search",
      actionId: "ses_1:call_1",
      idempotencyKey: "ses_1:call_1",
      mode: "lexical",
      query: "safeActivity",
      caseSensitive: false,
      includeGlobs: [],
      excludeGlobs: [],
      maxResults: 10,
    });
    expect(parseCodingToolRequest(flatBody, CODING_TOOL_MAX_BODY_BYTES)).toBeUndefined();
  });
});

// The generated plugin client outlives the server-side bound of each tool, read from the tool's own
// catalog descriptor rather than a list restated here: the verification tool is settled at the
// contract-derived verification budget, the proposal tools at their wait for the operator's
// approval, every other tool at the sandbox default (PR #3452, F44).
function catalogBudgetMs(alias: string): number {
  const entry = opencodeRegistrationSet().entries.find((candidate) => candidate.alias === alias);
  if (entry === undefined) throw new TypeError(`catalog entry missing for ${alias}`);
  return entry.descriptor.bounds.maxDurationMs;
}

// PR #3452 (F44): each proposal tool waits for the operator's approval inside its own call, so its
// client must outlive the whole wait and the bridge's deadline for it; a client sized to the wait
// alone, or the 35 s default, answered `timeout` while the operator was still deciding.
describe("the generated client timeout of a tool that waits for an approval", () => {
  it("outlives the approval wait and the bridge deadline for every proposal tool", () => {
    for (const alias of [
      "keiko_git_stage",
      "keiko_git_commit",
      "keiko_git_push",
      "keiko_pull_request",
      // The changeset edit waits on the operator's decision in the review panel exactly as the
      // proposal tools wait on an approval, so its client must outlive that wait too.
      "keiko_changeset_edit",
    ]) {
      const budgetMs = catalogBudgetMs(alias);
      expect(budgetMs).toBe(GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS);
      expect(openCodeToolClientTimeoutMs(budgetMs)).toBeGreaterThan(
        budgetMs + GOVERNED_TOOL_SETTLEMENT_GRACE_MS,
      );
    }
    expect(openCodeToolClientTimeoutMs(DEFAULT_SANDBOX_POLICY.defaultTimeoutMs)).toBe(
      125_000 + CODING_RUN_PAUSE_HOLD_MAX_MS,
    );
  });

  // Owner decision 2026-11-24: the bridge round trip of an ordinary governed tool (a git command, a
  // search, a patch on a large tree) may take two minutes on a self-hosted setup; the generated
  // client keeps the same five-second margin above it, derived, so the two never drift apart.
  // #4698 R10: a pause holds the call before the bridge deadline starts, so every client also
  // outlasts the longest hold; the server, never the client, ends a held call.
  it("keeps the ordinary tool client five seconds above the 120 s bridge deadline plus the longest pause hold", () => {
    expect(OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS).toBe(120_000);
    expect(openCodeToolClientTimeoutMs(DEFAULT_SANDBOX_POLICY.defaultTimeoutMs)).toBe(
      OPEN_CODE_TOOL_BRIDGE_DEADLINE_MS + 5_000 + CODING_RUN_PAUSE_HOLD_MAX_MS,
    );
    // The longest admitted run plus the longest credited pause (FU-1214-13.1).
    expect(CODING_RUN_PAUSE_HOLD_MAX_MS).toBe((480 + 24 * 60) * 60_000);
    for (const budgetMs of [GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS]) {
      expect(openCodeToolClientTimeoutMs(budgetMs)).toBeGreaterThan(
        budgetMs + CODING_RUN_PAUSE_HOLD_MAX_MS,
      );
    }
  });
});

function expectedClientTimeoutMs(name: string): number {
  return openCodeToolClientTimeoutMs(catalogBudgetMs(name));
}

// PR #4064: the run's session tree decides when a turn is over, and a turn the runtime ends at a
// human's refusal of a question has no idle message.
describe("OpenCode runtime adapter native session tree and interrupted turns", () => {
  type ControlHint = NonNullable<
    Extract<OpenCodeSyncHint, { readonly requiresHistoryIdentity: false }>["control"]
  >["state"];
  type TreeStatus = "activity" | "held" | "interrupted" | "terminal" | undefined;

  const control = (state: ControlHint): OpenCodeSyncHint => ({
    requiresHistoryIdentity: false,
    control: { sessionId: "ses_1", state },
  });

  interface TurnHarness {
    readonly ports: OpenCodeRuntimeAdapterPorts;
    /** The history the runtime reports after the checkpoint it is keyed by, once the turn is armed. */
    readonly later: Record<number, readonly GovernedEvent[]>;
    status: () => TreeStatus;
    readonly statusCalls: () => number;
    /** Sends one live hint and returns once the adapter has reconciled and observed it. */
    readonly deliver: (hint: OpenCodeSyncHint) => Promise<void>;
    /** Marks the turn armed: from here the runtime reports `later`. */
    live: boolean;
  }

  function turnHarness(
    overrides: Partial<Pick<OpenCodeRuntimeAdapterPorts, "activityLog" | "maxTurnWaitMs">> = {},
  ): TurnHarness {
    const base = readinessPorts();
    const later: Record<number, readonly GovernedEvent[]> = {};
    const queue: OpenCodeSyncHint[] = [{ requiresHistoryIdentity: false }];
    let wake: (() => void) | undefined;
    let statusCalls = 0;
    let historyCalls = 0;
    async function* source(signal: AbortSignal): AsyncIterable<OpenCodeSyncHint> {
      while (!signal.aborted) {
        const next = queue.shift();
        if (next !== undefined) yield next;
        else
          await new Promise<void>((resolve) => {
            wake = resolve;
            signal.addEventListener(
              "abort",
              () => {
                resolve();
              },
              { once: true },
            );
          });
      }
    }
    const harness: TurnHarness = {
      later,
      live: false,
      status: () => undefined,
      statusCalls: () => statusCalls,
      deliver: async (hint): Promise<void> => {
        const before = historyCalls;
        queue.push(hint);
        wake?.();
        await vi.waitFor(() => {
          expect(historyCalls).toBeGreaterThan(before);
        });
        // The hint is observed in the turn after its history read resolved.
        await new Promise<void>((resolve) => setImmediate(resolve));
      },
      ports: {
        ...base.ports,
        ...overrides,
        readiness: {
          ...base.ports.readiness,
          subscribe: source,
          history: (checkpoints): Promise<readonly GovernedEvent[]> => {
            historyCalls += 1;
            const checkpoint = checkpoints.ses_1;
            if (checkpoint === undefined) return Promise.resolve([event(0, "terminal")]);
            return Promise.resolve(harness.live ? (later[checkpoint] ?? []) : []);
          },
        },
        control: {
          status: (): Promise<TreeStatus> => {
            statusCalls += 1;
            return Promise.resolve(harness.status());
          },
        },
      },
    };
    return harness;
  }

  async function armed(harness: TurnHarness): Promise<{
    readonly adapter: OpenCodeRuntimeAdapter;
    readonly stop: () => Promise<void>;
  }> {
    const adapter = (await adapterModule()).createOpenCodeRuntimeAdapter(harness.ports);
    await expect(adapter.start()).resolves.toMatchObject({ ok: true });
    expect(adapter.armTurn()).toBe(true);
    harness.live = true;
    const dispose = adapter.monitor(() => undefined);
    return {
      adapter,
      stop: async (): Promise<void> => {
        dispose();
        await adapter.close();
      },
    };
  }

  /** Waits for the turn on `adapter`, and says whether it had settled by a later check. */
  function waiting(adapter: OpenCodeRuntimeAdapter): {
    readonly result: Promise<boolean | "interrupted">;
    readonly settled: () => boolean;
  } {
    let done = false;
    const result = adapter.waitForTerminal(AbortSignal.timeout(10_000)).then((value) => {
      done = true;
      return value;
    });
    return { result, settled: () => done };
  }

  it("keeps a success open while the status port reports an owned child active", async () => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "observation"), event(2, "terminal")];
    let childActive = true;
    harness.status = (): TreeStatus => (childActive ? "held" : "terminal");
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      // The primary's idle hint and its terminal history are in; the child still works.
      await harness.deliver(control("activity"));
      await harness.deliver(control("terminal"));
      await vi.waitFor(() => {
        expect(harness.statusCalls()).toBeGreaterThanOrEqual(2);
      });
      expect(turn.settled()).toBe(false);
      childActive = false;
      await expect(turn.result).resolves.toBe(true);
    } finally {
      await stop();
    }
  });

  it("settles a failure without waiting for the tree: the settlement reaps it", async () => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "observation"), event(2, "terminal-failure")];
    harness.status = (): TreeStatus => "held";
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      await harness.deliver(control("activity"));
      await harness.deliver(control("terminal"));
      await expect(turn.result).resolves.toBe(false);
    } finally {
      await stop();
    }
  });

  it("settles a turn the runtime interrupted at a human's refusal, though no idle message follows", async () => {
    const activityLog = createBufferedServerLogSink();
    const harness = turnHarness({ activityLog });
    // The user message and the assistant message the runtime marks aborted; no idle message.
    harness.later[0] = [event(1, "observation"), event(2, "observation")];
    harness.status = (): TreeStatus => "terminal";
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      await harness.deliver(control("activity"));
      await harness.deliver(control("interrupted"));
      await expect(turn.result).resolves.toBe("interrupted");
      const [line, ...rest] = activityLog.events.filter(
        (entry) => entry.op === "coding-runtime.native-turn.interrupted",
      );
      expect(rest).toHaveLength(0);
      expect(line?.extra).toMatchObject({ settledAfterMs: expect.any(Number) as unknown });
      expect(adapter.turnInFlight()).toBe(false);
      expectActivityLogProof(
        "coding-runtime.native-turn.interrupted.emitted-line",
        formatActivityLogProofLine(line ?? {}),
      );
    } finally {
      await stop();
    }
  });

  it.each(["history", "control"])("settles a refused question with %s first", async (first) => {
    const activityLog = createBufferedServerLogSink();
    const harness = turnHarness({ activityLog });
    harness.later[0] = [event(1, "question")];
    harness.status = (): TreeStatus => "held";
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      await harness.deliver(control("activity"));
      if (first === "control") await harness.deliver(control("interrupted"));
      harness.later[1] = [event(2, "terminal-interrupted")];
      await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
      if (first === "history") await harness.deliver(control("interrupted"));
      expect(turn.settled()).toBe(false);
      harness.status = (): TreeStatus => "terminal";
      await harness.deliver(control("terminal"));
      await expect(turn.result).resolves.toBe("interrupted");
      expect(
        activityLog.events.filter((line) => line.op === "coding-runtime.native-turn.interrupted"),
      ).toHaveLength(1);
    } finally {
      await stop();
    }
  });

  it.each([
    ["question", "history"],
    ["question", "control"],
    ["permission", "history"],
    ["permission", "control"],
  ] as const)("keeps a genuine failure of a %s with %s first", async (kind, first) => {
    const harness = turnHarness();
    harness.later[0] = [event(1, kind)];
    const { adapter, stop } = await armed(harness);
    try {
      await harness.deliver(control("activity"));
      if (first === "control") await harness.deliver(control("interrupted"));
      harness.later[1] = [event(2, "terminal-failure")];
      if (first === "history") await harness.deliver(control("interrupted"));
      harness.status = (): TreeStatus => "terminal";
      await expect(waiting(adapter).result).resolves.toBe(false);
    } finally {
      await stop();
    }
  });

  it.each(["question", "permission"] as const)(
    "settles an interrupted %s from history alone, without a live report",
    async (kind) => {
      const harness = turnHarness();
      harness.later[0] = [event(1, kind), event(2, "terminal-interrupted")];
      harness.status = (): TreeStatus => "terminal";
      const { adapter, stop } = await armed(harness);
      try {
        await expect(waiting(adapter).result).resolves.toBe("interrupted");
        expect(adapter.armTurn()).toBe(true);
        harness.later[2] = [event(3, kind), event(4, "terminal")];
        await expect(waiting(adapter).result).resolves.toBe(true);
      } finally {
        await stop();
      }
    },
  );

  it("retries rejected history before accepting a live interruption", async () => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "question")];
    const { adapter, stop } = await armed(harness);
    try {
      await harness.deliver(control("activity"));
      await harness.deliver(control("interrupted"));
      const history = vi
        .fn<() => readonly GovernedEvent[]>()
        .mockReturnValueOnce([event(3, "terminal-failure")]) // Skips sequence 2.
        .mockReturnValue([event(2, "observation"), event(3, "terminal-failure")]);
      Object.defineProperty(harness.later, 1, { get: history });
      harness.status = (): TreeStatus => "terminal";
      await expect(waiting(adapter).result).resolves.toBe(false);
      expect(history).toHaveBeenCalledTimes(2);
    } finally {
      await stop();
    }
  });

  it.each(["history", "control"])("leaves Stop to its caller with %s first", async (first) => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "question")];
    harness.status = (): TreeStatus => "held";
    const { adapter, stop } = await armed(harness);
    try {
      const caller = new AbortController();
      const turn = adapter.waitForTerminal(caller.signal);
      await harness.deliver(control("activity"));
      if (first === "control") await harness.deliver(control("interrupted"));
      harness.later[1] = [event(2, "terminal-interrupted")];
      await harness.deliver(control(first === "control" ? "terminal" : "interrupted"));
      caller.abort();
      await expect(turn).resolves.toBe(false);
      expect(adapter.turnWaitExpired?.()).toBe(false);
      expect(adapter.armTurn()).toBe(true);
    } finally {
      await stop();
    }
  });

  it("releases the next turn right after an interrupted one", async () => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "observation"), event(2, "observation")];
    harness.status = (): TreeStatus => "terminal";
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      await harness.deliver(control("activity"));
      await harness.deliver(control("interrupted"));
      await expect(turn.result).resolves.toBe("interrupted");
      expect(adapter.armTurn()).toBe(true);
      // The next turn ends with an idle message; the earlier interruption is no part of it.
      harness.later[2] = [event(3, "observation"), event(4, "terminal")];
      await expect(adapter.waitForTerminal(AbortSignal.timeout(10_000))).resolves.toBe(true);
    } finally {
      await stop();
    }
  });

  it("lets a verdict recorded after the interruption decide the turn", async () => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "observation")];
    // The tree is held, so the interruption alone does not settle the turn yet.
    harness.status = (): TreeStatus => "held";
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      await harness.deliver(control("activity"));
      await harness.deliver(control("interrupted"));
      expect(turn.settled()).toBe(false);
      harness.later[1] = [event(2, "observation"), event(3, "terminal-failure")];
      await expect(adapter.reconcile()).resolves.toMatchObject({ ok: true });
      await expect(turn.result).resolves.toBe(false);
    } finally {
      await stop();
    }
  });

  it("ignores an interruption of an execution this turn was never seen running", async () => {
    const harness = turnHarness({ maxTurnWaitMs: 600 });
    harness.later[0] = [event(1, "observation")];
    harness.status = (): TreeStatus => "terminal";
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      // A late interruption of the turn this one replaced says nothing about it: nothing settles
      // the turn but its deadline.
      await harness.deliver(control("interrupted"));
      await expect(turn.result).resolves.toBe(false);
    } finally {
      await stop();
    }
  });

  // W9 (#4068): a turn wait that ran out of its own time is the run's duration bound, not a runtime
  // failure, so the composition must be able to tell it apart from a failed or abandoned turn.
  it("reports a turn whose own wait ran out of time as expired", async () => {
    const harness = turnHarness({ maxTurnWaitMs: 200 });
    harness.status = (): TreeStatus => "activity";
    const { adapter, stop } = await armed(harness);
    try {
      expect(adapter.turnWaitExpired?.()).toBe(false);
      await expect(waiting(adapter).result).resolves.toBe(false);
      expect(adapter.turnWaitExpired?.()).toBe(true);
      // The next turn starts unexpired.
      expect(adapter.armTurn()).toBe(true);
      expect(adapter.turnWaitExpired?.()).toBe(false);
    } finally {
      await stop();
    }
  });

  it("does not report a turn its caller abandoned as expired", async () => {
    const harness = turnHarness({ maxTurnWaitMs: 10_000 });
    harness.status = (): TreeStatus => "activity";
    const { adapter, stop } = await armed(harness);
    try {
      const caller = new AbortController();
      const result = adapter.waitForTerminal(caller.signal);
      caller.abort();
      await expect(result).resolves.toBe(false);
      expect(adapter.turnWaitExpired?.()).toBe(false);
    } finally {
      await stop();
    }
  });

  it("does not take the interruption of an execution that then ran again for the turn's end", async () => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "observation"), event(2, "terminal")];
    // The execution is running again when the status is read after the interruption.
    harness.status = (): TreeStatus => "activity";
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      await harness.deliver(control("activity"));
      await harness.deliver(control("interrupted"));
      await vi.waitFor(() => {
        expect(harness.statusCalls()).toBeGreaterThanOrEqual(1);
      });
      expect(turn.settled()).toBe(false);
      harness.status = (): TreeStatus => "terminal";
      await harness.deliver(control("terminal"));
      await expect(turn.result).resolves.toBe(true);
    } finally {
      await stop();
    }
  });

  it("keeps an interrupted turn open while the status port reports an owned child active", async () => {
    const harness = turnHarness();
    harness.later[0] = [event(1, "observation")];
    let childActive = true;
    harness.status = (): TreeStatus => (childActive ? "held" : "terminal");
    const { adapter, stop } = await armed(harness);
    try {
      const turn = waiting(adapter);
      await harness.deliver(control("activity"));
      await harness.deliver(control("interrupted"));
      await vi.waitFor(() => {
        expect(harness.statusCalls()).toBeGreaterThanOrEqual(1);
      });
      expect(turn.settled()).toBe(false);
      childActive = false;
      await expect(turn.result).resolves.toBe("interrupted");
    } finally {
      await stop();
    }
  });
});

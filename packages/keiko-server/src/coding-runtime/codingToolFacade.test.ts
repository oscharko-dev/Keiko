import {
  EditorAgentHttpClient,
  type EditorAgentHttpTransportResponse,
} from "@oscharko-dev/keiko-tools";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { projectRuntimeWorkspace } from "./runtimeAuthorityProjection.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";

import {
  EDITOR_AGENT_CONFLICT_CODES,
  EDITOR_AGENT_FAILURE_CODES,
  isEditorAgentAction,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import { CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-delivery";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  defaultServerDiagnosticSink,
  type ServerDiagnosticRecord,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import { VERIFICATION_RUNNER_ERROR_CODES } from "../editor/verificationRunnerErrors.js";
import { DraftDeliveryFixture } from "../gitDelivery/draftDeliveryServiceTestSupport.js";
import {
  createCanonicalCatalogFacadeBridge,
  type CanonicalCatalogContext,
} from "../tool-catalog/catalogToolFacadeBridge.js";
import {
  createCodingToolFacade,
  codingToolEditPresentation,
  codingToolGitPresentation,
  codingToolGitProposalPresentation,
  codingToolHumanDecisionPresentation,
  codingToolVerificationPresentation,
  humanDecisionFeedback,
  humanDecisionToolResult,
} from "./codingToolFacade.js";
import type {
  CodingToolAuthorityPort,
  CodingToolDelegatePort,
  CodingToolEditOutcome,
  CodingToolFacade,
  CodingToolMutationGuard,
} from "./codingToolFacadePorts.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import { SHELL_VERIFICATION_STATUS_RULE } from "./codingRuntimeVerificationContinuation.js";
import type { CodingRepositoryResult } from "@oscharko-dev/keiko-contracts/runtime/coding-repository-search";
import type { CodingToolActionRequest, CodingToolResult } from "./codingToolIpc.js";
import { codingToolDiscoveryText, dependencyBootstrapFailureSummary } from "./codingToolIpc.js";
import { createCodingToolReadEditPorts } from "./codingToolReadEditPorts.js";
import { createCodingToolGovernedDelegate } from "./codingToolGovernedDelegate.js";
import { memFs } from "@oscharko-dev/keiko-workspace/testing";
import {
  decodeGovernedToolModelContent,
  recordGovernedToolModelContent,
} from "./governedToolModelContent.js";
import { ScriptedGovernedTools } from "./opencodeFunctionalHarness/_governedTools.js";
import { VERIFIED_COMMIT_BLOCKING_PATHS_MAX } from "../gitDelivery/verifiedCommitTypes.js";

const capability = "capability-1-opaque-runtime-secret";
const deliveryFixtures: DraftDeliveryFixture[] = [];
afterEach(() => {
  for (const fixture of deliveryFixtures.splice(0)) fixture.close();
});
const changeset = {
  patch: "--- a/src/file.ts\n+++ b/src/file.ts\n@@\n-old\n+new\n",
  files: [{ file: "src/file.ts", expectedContentHash: "a".repeat(64) }],
};

function requestBody(value: Readonly<Record<string, unknown>>): string {
  return JSON.stringify({ actionId: "action-1", idempotencyKey: "idempotency-1", ...value });
}

function sparseVerificationLocations(): readonly unknown[] {
  const locations: unknown[] = [];
  locations.length = 1;
  return locations;
}

// The three runner codes only the HTTP verification routes can mint (a malformed body, an oversized
// body, a run id naming no in-flight run). `runToReport` — the single runner entry point the
// governed verification port calls — cannot answer one, so the facade deliberately keeps them out
// of the model-facing vocabulary.
const HTTP_ONLY_VERIFICATION_RUNNER_CODES = ["BAD_REQUEST", "PAYLOAD_TOO_LARGE", "RUN_NOT_FOUND"];
// Derived from the runner's OWN closed vocabulary, never a restated copy: the whole point of the
// facade sourcing `VERIFICATION_RUNNER_ERROR_CODES` is that a code added there reaches the model
// without a coordinated edit, and a fixture that restated the five known codes could not fail for
// the sixth (AGENTS.md §7; PR #3381 review).
const FORWARDED_VERIFICATION_RUNNER_CODES = Object.values(VERIFICATION_RUNNER_ERROR_CODES).filter(
  (code) => !HTTP_ONLY_VERIFICATION_RUNNER_CODES.includes(code),
);

interface MutableFacadePorts {
  authority: { admit: CodingToolAuthorityPort["admit"] };
  delegate: { execute: CodingToolDelegatePort["execute"] };
}

// A valid CodingRepositoryResult (#3386 H1), included on every stub outcome so the exhaustive
// "one delegate call per action" test's blanket mock also satisfies the search action's own
// projection without a special case; other actions ignore the unrelated field.
const stubSearchResult = {
  ok: true as const,
  kind: "search" as const,
  hits: [],
  metrics: { candidatesDiscovered: 0, filesScanned: 0, skippedFiles: 0, durationMs: 0 },
  truncationReasons: [],
};

function facade(admitted = true): MutableFacadePorts {
  return {
    authority: {
      admit: vi.fn(() =>
        admitted
          ? { ok: true as const, mutationGuard: { check: (): true => true } }
          : { ok: false as const },
      ),
    },
    delegate: {
      execute: vi.fn(() =>
        Promise.resolve({ outcome: "completed", evidence: [], search: stubSearchResult }),
      ),
    },
  };
}

function discoveryFacadeFixture(files: Readonly<Record<string, string>>): CodingToolFacade {
  const root = "/discovery-model-content-fixture";
  const fs = memFs(root, { "package.json": '{"name":"fixture"}', ...files });
  const activityLog = createBufferedServerLogSink();
  const ports = createCodingToolReadEditPorts({
    secureWorkspaceTextRead: { readText: vi.fn() },
    editorAgentClient: { action: vi.fn() },
    resolveEditorActionContext: vi.fn(),
    resolveWorkspaceRootAccess: () => ({ kind: "ordinary", canonicalRoot: root, fs }),
    activityLog,
  });
  return readEditFacade(ports, activityLog);
}

function readEditFacade(
  ports: ReturnType<typeof createCodingToolReadEditPorts>,
  activityLog: ReturnType<typeof createBufferedServerLogSink>,
): CodingToolFacade {
  const unused = {
    execute: (): Promise<{ readonly status: "failed" }> => Promise.resolve({ status: "failed" }),
  };
  return createCodingToolFacade({
    authority: facade().authority,
    delegate: createCodingToolGovernedDelegate(
      {
        ...ports,
        repositorySearch: unused,
        commandRunner: unused,
        verificationRunner: unused,
        gitAuthority: unused,
        deliveryAuthority: unused,
        connectorAuthority: unused,
        egressAuthority: unused,
      },
      undefined,
      activityLog,
    ),
  });
}

function refusingEditorClient(code: string): EditorAgentHttpClient {
  return new EditorAgentHttpClient({
    baseUrl: "http://127.0.0.1",
    transport: {
      request: ({ url, body }): Promise<EditorAgentHttpTransportResponse> => {
        const action: unknown = JSON.parse(body ?? "null");
        if (!isEditorAgentAction(action)) throw new TypeError("Expected an editor action");
        const { schemaVersion, actionId, sessionId } = action;
        const reason = { code, message: "PRIVATE_route_message" };
        const failed = code === "LIMIT_EXCEEDED";
        const result = {
          schemaVersion,
          actionId,
          sessionId,
          ...(failed
            ? { status: "failed", failure: reason }
            : { status: "conflict", conflict: reason }),
        };
        return Promise.resolve({
          url,
          status: failed ? 200 : 409,
          redirected: false,
          body: Buffer.from(JSON.stringify({ result })),
        });
      },
    },
  });
}

it.each([
  ["INVALID_EDITS", "validation-failed", "Re-read the file"],
  ["CONTENT_HASH_MISMATCH", "conflict", "Re-read the file"],
  ["PRECONDITION_REQUIRED", "validation-failed", "Read the file"],
  ["OUT_OF_SCOPE", "authority-denied", "do not retry"],
  ["LIMIT_EXCEEDED", "validation-failed", "split the call"],
] as const)(
  "keeps %s guidance without the HTTP redaction marker",
  async (code, errorKind, hint) => {
    const activityLog = createBufferedServerLogSink();
    const ports = createCodingToolReadEditPorts({
      secureWorkspaceTextRead: { readText: vi.fn() },
      editorAgentClient: refusingEditorClient(code),
      resolveEditorActionContext: () => ({
        origin: "agent",
        authorityRef: { runId: "run-4931", envelopeDigest: "a".repeat(64) },
        sessionId: "session-4931",
      }),
      activityLog,
    });
    const result = await readEditFacade(ports, activityLog).execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });
    expect(result).toMatchObject({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code }],
    });
    expect(result).toHaveProperty("guidance", expect.stringContaining(hint));
    expect(result).not.toHaveProperty("detail");
    expect(codingToolEditPresentation(result)).toMatchObject({ refusalReason: code });
    const refused = activityLog.events.filter(
      (event) => event.op === "coding-runtime.edit.refused",
    );
    expect(refused).toMatchObject([
      {
        correlationId: "run-4931",
        errorKind,
        extra: { reasonCode: code, executionPath: "browser" },
      },
    ]);
    expect(JSON.stringify([result, activityLog.events])).not.toContain("PRIVATE_route_message");
  },
);

const CLIENT_FAILURES = [
  ["timeout", "TIMED_OUT", "timeout"],
  ["malformed", "EDIT_RESULT_UNAVAILABLE", "unavailable"],
  ["unknown", "EDIT_RESULT_UNAVAILABLE", "unavailable"],
  ["large", "RESPONSE_TOO_LARGE", "unavailable"],
  ["disconnect", "TRANSPORT_FAILURE", "unavailable"],
  ["redirect", "REDIRECT_BLOCKED", "authority-denied"],
] as const;
type EditorFailure = (typeof CLIENT_FAILURES)[number][0];

function failingEditorClient(fault: EditorFailure, calls: string[]): EditorAgentHttpClient {
  return new EditorAgentHttpClient({
    baseUrl: "http://127.0.0.1",
    maxResponseBytes: 128,
    scheduler: {
      set: (callback): void => {
        if (fault === "timeout") callback();
      },
      clear: (): void => undefined,
    },
    transport: {
      request: ({ method, url, maxResponseBytes }): Promise<EditorAgentHttpTransportResponse> => {
        calls.push(method);
        if (fault === "timeout") return new Promise(() => undefined);
        if (fault === "disconnect") return Promise.reject(new Error("PRIVATE_cause"));
        return Promise.resolve({
          url,
          status: fault === "unknown" ? 500 : 200,
          redirected: fault === "redirect",
          body:
            fault === "large"
              ? new Uint8Array(maxResponseBytes + 1)
              : Buffer.from(
                  fault === "unknown" ? '{"error":{"code":"PRIVATE_route"}}' : "PRIVATE_malformed",
                ),
        });
      },
    },
  });
}

describe.each(["GET", "POST"] as const)("editor client %s through the edit facade", (method) => {
  it.each(CLIENT_FAILURES)(
    "preserves %s without exposing route details",
    async (fault, code, errorKind) => {
      const activityLog = createBufferedServerLogSink();
      const calls: string[] = [];
      const ports = createCodingToolReadEditPorts({
        secureWorkspaceTextRead: { readText: vi.fn() },
        editorAgentClient: failingEditorClient(fault, calls),
        resolveEditorActionContext: () => ({
          origin: "agent",
          authorityRef: { runId: "run-4931", envelopeDigest: "a".repeat(64) },
          sessionId: "session-4931",
          ...(method === "GET" ? { workspaceRoot: "/review" } : {}),
        }),
        activityLog,
      });
      const result = await readEditFacade(ports, activityLog).execute({
        body: requestBody({ action: "edit", changeset }),
        capability,
      });
      expect(calls).toEqual([method]);
      expect(result).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code }],
      });
      const lookup = method === "GET";
      const guidance = lookup ? "No edit was submitted" : "Check the files";
      expect(result).toHaveProperty("guidance", expect.stringContaining(guidance));
      if (lookup) expect(result).toHaveProperty("reasonCode", "EDIT_SESSION_LOOKUP_FAILED");
      expect(codingToolEditPresentation(result)).toMatchObject({
        refusalReason: lookup ? "EDIT_SESSION_LOOKUP_FAILED" : code,
      });
      const refused = activityLog.events.filter(
        (event) => event.op === "coding-runtime.edit.refused",
      );
      expect(refused).toMatchObject([
        {
          correlationId: "run-4931",
          errorKind,
          extra: { reasonCode: code, executionPath: "browser" },
        },
      ]);
      if (lookup) expect(refused[0]?.extra).toHaveProperty("stage", "session-list");
      else expect(refused[0]?.extra).not.toHaveProperty("stage");
      expect(JSON.stringify([result, activityLog.events])).not.toContain("PRIVATE_");
    },
  );
});

it("reports a thrown lookup before sending an edit and keeps its cause private", async () => {
  const activityLog = createBufferedServerLogSink();
  const records: ServerDiagnosticRecord[] = [];
  const action = vi.fn();
  const ports = createCodingToolReadEditPorts({
    secureWorkspaceTextRead: { readText: vi.fn() },
    editorAgentClient: {
      action,
      listSessions: () => Promise.reject(new Error("PRIVATE_cause")),
    },
    resolveEditorActionContext: () => ({
      origin: "agent",
      authorityRef: { runId: "run-4931", envelopeDigest: "a".repeat(64) },
      sessionId: "session-4931",
      workspaceRoot: "/review",
    }),
    activityLog,
    diagnostics: { record: (record): void => void records.push(record) },
  });
  const result = await readEditFacade(ports, activityLog).execute({
    body: requestBody({ action: "edit", changeset }),
    capability,
  });
  expect(action).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    status: "failed",
    evidence: [{ kind: "governed-delegate", code: "EDIT_TRANSPORT_ERROR" }],
    reasonCode: "EDIT_SESSION_LOOKUP_FAILED",
  });
  expect(result).toHaveProperty("guidance", expect.stringContaining("No edit was submitted"));
  expect(codingToolEditPresentation(result)).toMatchObject({
    refusalReason: "EDIT_SESSION_LOOKUP_FAILED",
    failureOrigin: "tool-error",
  });
  expect(records).toMatchObject([
    { correlationId: "run-4931", operation: "coding-runtime.editor-changeset" },
  ]);
  const refusals = activityLog.events.filter((event) => event.op === "coding-runtime.edit.refused");
  expect(refusals).toMatchObject([
    {
      correlationId: "run-4931",
      errorKind: "unavailable",
      extra: {
        stage: "session-list",
        executionPath: "browser",
        reasonCode: "EDIT_TRANSPORT_ERROR",
      },
    },
  ]);
  expect(JSON.stringify([result, records, activityLog.events])).not.toContain("PRIVATE_");
});

function generatedDiscoveryTools(subject: CodingToolFacade): ScriptedGovernedTools {
  return new ScriptedGovernedTools({
    env: {
      KEIKO_CODING_MODE: "supervised-coding",
      KEIKO_TOOL_FACADE_URL: "http://127.0.0.1/api/coding-sidecar/tool",
      KEIKO_TOOL_FACADE_CAPABILITY: capability,
      KEIKO_CODING_RUN_ID: "run-discovery-content",
    },
    pluginVersion: "v2",
    sessionId: "ses_discoverycontent",
    broadcast: (): void => undefined,
    fetch: async (_input, init): Promise<Response> => {
      const body = init?.body;
      if (typeof body !== "string") throw new TypeError("Expected generated IPC JSON body");
      return new Response(JSON.stringify(await subject.execute({ body, capability })), {
        status: 200,
      });
    },
  });
}

describe("canonical discovery metadata projection", () => {
  const entry = { relativePath: "src/target.ts", kind: "file", sizeBytes: 6 } as const;
  const discovery = {
    entries: [entry],
    matchedCount: 1,
    coverageIncomplete: false,
    truncationReasons: [],
  };

  async function projectedDiscovery(change: Readonly<Record<string, unknown>>): Promise<unknown> {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        read: {
          text: codingToolDiscoveryText(discovery.entries),
          byteCount: 14,
          digest: "b".repeat(64),
          totalLines: 1,
          returnedPathCount: 1,
          discovery,
          ...change,
        },
      }),
    );
    return createCodingToolFacade(ports).execute({
      body: requestBody({ action: "discover", query: "target", maxResults: 10 }),
      capability,
    });
  }

  it("passes truthful partial coverage and canonical entries to the model", async () => {
    expect(
      await projectedDiscovery({
        discovery: { ...discovery, coverageIncomplete: true, truncationReasons: ["io-error"] },
      }),
    ).toMatchObject({
      status: "completed",
      read: {
        returnedPathCount: 1,
        discovery: { ...discovery, coverageIncomplete: true, truncationReasons: ["io-error"] },
      },
    });
  });

  it.each([
    { discovery: { ...discovery, matchedCount: 0 } },
    { discovery: { ...discovery, coverageIncomplete: true } },
    { discovery: { ...discovery, truncationReasons: ["future-reason"], coverageIncomplete: true } },
    { discovery: { ...discovery, entries: [{ ...entry, relativePath: "../outside" }] } },
    { discovery: { ...discovery, entries: [{ ...entry, relativePath: ".env" }] } },
    { discovery: { ...discovery, entries: [{ ...entry, kind: "symlink" }] } },
    { discovery: { ...discovery, entries: [{ ...entry, sizeBytes: -1 }] } },
    { discovery: { ...discovery, entries: [{ ...entry, extra: "unknown" }] } },
    { discovery: { ...discovery, extra: "unknown" } },
    { returnedPathCount: 2 },
    { returnedPathCount: undefined },
    { totalLines: 2 },
    { text: "other.ts\n" },
  ])("refuses inconsistent or unadmitted discovery metadata: %j", async (change) => {
    expect(await projectedDiscovery(change)).toMatchObject({ status: "failed" });
  });

  it("refuses sparse metadata arrays instead of admitting an unverified entry", async () => {
    const entries: unknown[] = [];
    entries.length = 1;
    expect(await projectedDiscovery({ discovery: { ...discovery, entries } })).toMatchObject({
      status: "failed",
    });
  });

  it("refuses accessor metadata before reading or projecting its fields", async () => {
    const path = vi.fn(() => entry.relativePath);
    const accessor = { ...entry };
    Object.defineProperty(accessor, "relativePath", { enumerable: true, get: path });
    expect(
      await projectedDiscovery({ discovery: { ...discovery, entries: [accessor] } }),
    ).toMatchObject({ status: "failed" });
    expect(path).not.toHaveBeenCalled();
  });

  it("refuses symbol metadata instead of silently dropping undeclared fields", async () => {
    expect(
      await projectedDiscovery({
        discovery: { ...discovery, [Symbol("undeclared")]: "unexpected" },
      }),
    ).toMatchObject({ status: "failed" });
  });

  it("preserves the actual producer result through the generated V2 tool and model-content codec", async () => {
    const subject = discoveryFacadeFixture({
      "line\nfilename-target.ts": "source",
      "second-target.ts": "source",
    });
    const expected = await subject.execute({
      body: requestBody({ action: "discover", query: "target", maxResults: 1 }),
      capability,
    });
    const content = await generatedDiscoveryTools(subject).execute(
      {
        id: "call_discovery_content",
        name: "keiko_workspace_discover",
        args: { query: "target", maxResults: 1 },
      },
      new AbortController().signal,
    );
    expect(decodeGovernedToolModelContent(content)).toEqual(expected);
    expect(expected).toMatchObject({
      status: "completed",
      read: {
        returnedPathCount: 1,
        totalLines: 2,
        discovery: {
          entries: [{ relativePath: "line\nfilename-target.ts", kind: "file", sizeBytes: 6 }],
          matchedCount: 2,
          coverageIncomplete: true,
          truncationReasons: ["result-limit"],
        },
      },
    });
    expect(Buffer.byteLength(content, "utf8")).toBeLessThanOrEqual(262_144);
  });
});

describe("CodingToolFacade", () => {
  it("admits an exact edit request before making exactly one governed delegate call", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });

    expect(result).toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
    });
    expect(ports.authority.admit).toHaveBeenCalledTimes(1);
    expect(ports.delegate.execute).toHaveBeenCalledTimes(1);
    expect(ports.authority.admit).toHaveBeenCalledBefore(
      ports.delegate.execute as ReturnType<typeof vi.fn>,
    );
  });

  it("#3417: returns a discovery's closed listing and fails any that leaves the contract", async () => {
    const listing = {
      schemaVersion: 1,
      catalogDigest: "a".repeat(64),
      skills: [
        {
          skillId: "skl_repo-structure-summary@1",
          version: "1",
          sourceDigest: "b".repeat(64),
          category: "repository-analysis",
          capabilities: ["keiko.workspace.read"],
          compatibility: { profile: "opencode", minVersion: 1, maxVersion: 1 },
          readiness: { state: "ready" },
        },
      ],
    };
    const withSummary = {
      ...listing,
      skills: listing.skills.map((skill) => ({ ...skill, summary: "reads every file" })),
    };
    const cases: readonly (readonly [unknown, "listing" | "failed"])[] = [
      [{ outcome: "completed", skills: listing }, "listing"],
      [{ outcome: "completed", skills: withSummary }, "failed"],
      [{ outcome: "completed" }, "failed"],
    ];
    for (const [delegated, expected] of cases) {
      const ports = facade();
      ports.delegate.execute = vi.fn(() => Promise.resolve(delegated));
      const result = await createCodingToolFacade(ports).execute({
        body: requestBody({ action: "skill-discover" }),
        capability,
      });
      if (expected === "failed") expect(result).toMatchObject({ status: "failed" });
      else
        expect(result).toEqual({
          status: "completed",
          evidence: [{ kind: "governed-delegate", code: "completed" }],
          skills: listing,
        });
    }
  });

  // PR #3452 review: an empty listing is a valid answer, no approved skill being ready now, and the
  // facade returns it as it is.
  it("#3417: returns an empty discovery listing as it is", async () => {
    const empty = { schemaVersion: 1, catalogDigest: "a".repeat(64), skills: [] };
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "completed", skills: empty }));

    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "skill-discover" }),
      capability,
    });

    expect(result).toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      skills: empty,
    });
  });

  it("preserves canonical discovery item counts without treating text lines as paths", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        read: {
          text: "one\nfilename.ts\nsecond.ts\n",
          byteCount: 0,
          digest: "b".repeat(64),
          totalLines: 3,
          returnedPathCount: 2,
        },
      }),
    );
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "discover", query: "*", maxResults: 10 }),
      capability,
    });
    expect(result).toMatchObject({
      status: "completed",
      read: {
        totalLines: 3,
        returnedPathCount: 2,
      },
    });
  });

  it("passes the whole-file digest and window facts through instead of recomputing them (#2473)", async () => {
    const ports = facade();
    const wholeFileDigest = "b".repeat(64);
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        read: {
          text: "line two\n",
          byteCount: 9,
          digest: wholeFileDigest,
          totalLines: 40,
          nextStartLine: 3,
        },
      }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "read", relativePath: "src/a.ts", startLine: 2, maxLines: 1 }),
      capability,
    });

    expect(result).toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      read: {
        text: "line two\n",
        byteCount: Buffer.byteLength("line two\n", "utf8"),
        digest: wholeFileDigest,
        totalLines: 40,
        nextStartLine: 3,
      },
    });
  });

  it.each([
    ["a malformed digest", { digest: "not-a-digest", totalLines: 4 }],
    ["a missing totalLines", { digest: "b".repeat(64) }],
    ["a negative totalLines", { digest: "b".repeat(64), totalLines: -1 }],
    ["a nextStartLine below two", { digest: "b".repeat(64), totalLines: 4, nextStartLine: 1 }],
  ])("fails closed when the delegate read carries %s", async (_name, readFacts) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        read: { text: "line\n", byteCount: 5, ...readFacts },
      }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "read", relativePath: "src/a.ts" }),
      capability,
    });

    expect(result).toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
    });
  });

  it("denies forged and missing capabilities without calling a delegate", async () => {
    const ports = facade(false);
    const subject = createCodingToolFacade(ports);
    const body = requestBody({ action: "command", commandId: "test" });

    await expect(subject.execute({ body, capability })).resolves.toMatchObject({
      status: "denied",
    });
    await expect(subject.execute({ body })).resolves.toMatchObject({ status: "denied" });
    expect(ports.authority.admit).toHaveBeenCalledTimes(2);
    expect(ports.delegate.execute).not.toHaveBeenCalled();
  });

  it("carries replay identities to authoritative admission and never re-executes a replay", async () => {
    const ports = facade();
    const admitted = new Set<string>();
    ports.authority.admit = vi.fn(
      (_capability: string | undefined, request: CodingToolActionRequest) => {
        const replayKey = `${request.actionId}:${request.idempotencyKey}`;
        if (admitted.has(replayKey)) {
          return { ok: false as const, reason: "authority-replayed" };
        }
        admitted.add(replayKey);
        return { ok: true as const, mutationGuard: { check: (): true => true } };
      },
    );
    const subject = createCodingToolFacade(ports);
    const body = requestBody({ action: "command", commandId: "test" });

    await expect(subject.execute({ body, capability })).resolves.toMatchObject({
      status: "completed",
    });
    await expect(subject.execute({ body, capability })).resolves.toMatchObject({
      status: "denied",
    });
    expect(ports.delegate.execute).toHaveBeenCalledTimes(1);
  });

  it("rejects every Origin header, including same-origin", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "command", commandId: "test" }),
        capability,
        headers: { Origin: "http://127.0.0.1" },
      }),
    ).resolves.toMatchObject({ status: "denied" });
    expect(ports.authority.admit).not.toHaveBeenCalled();
    expect(ports.delegate.execute).not.toHaveBeenCalled();
  });

  it("fails closed for unknown actions and extra request keys", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({ body: requestBody({ action: "shell" }), capability }),
    ).resolves.toMatchObject({ status: "invalid" });
    await expect(
      subject.execute({
        body: requestBody({ action: "command", commandId: "test", extra: true }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "invalid" });
    await expect(
      subject.execute({
        body: requestBody({ action: "command", commandId: "test", capability: "forged" }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "invalid" });
    expect(ports.authority.admit).not.toHaveBeenCalled();
    expect(ports.delegate.execute).not.toHaveBeenCalled();
  });

  it("enforces bounded body and in-flight limits", async () => {
    const ports = facade();
    let release: (() => void) | undefined;
    ports.delegate.execute = vi.fn(
      () =>
        new Promise((resolve) => {
          release = (): void => {
            resolve({ outcome: "completed" });
          };
        }),
    );
    const subject = createCodingToolFacade(ports, { maxBodyBytes: 256, maxInFlight: 1 });
    const body = requestBody({ action: "command", commandId: "test" });

    await expect(subject.execute({ body: "x".repeat(257), capability })).resolves.toMatchObject({
      status: "invalid",
    });
    const first = subject.execute({ body, capability });
    await expect(subject.execute({ body, capability })).resolves.toMatchObject({ status: "busy" });
    release?.();
    await expect(first).resolves.toMatchObject({ status: "completed" });
  });

  // Audit 2026-11-06 finding 9: calls that park on an operator decision held the shared slots for the
  // whole wait, so a handful of pending approvals refused every read and search as busy.
  it("keeps calls that may await the operator in their own in-flight lane", async () => {
    const ports = facade();
    const releases: (() => void)[] = [];
    ports.delegate.execute = vi.fn(
      (request: { readonly action: string }) =>
        new Promise((resolve) => {
          if (request.action === "verification") {
            releases.push(() => {
              resolve({ outcome: "completed" });
            });
          } else resolve({ outcome: "completed" });
        }),
    );
    const subject = createCodingToolFacade(ports, { maxInFlight: 1 });
    const verify = requestBody({ action: "verification", verifierId: "test" });
    const parked = subject.execute({ body: verify, capability });
    await vi.waitFor(() => {
      expect(releases).toHaveLength(1);
    });
    // The lane of the parked verification is full: a second one is busy, as before.
    await expect(subject.execute({ body: verify, capability })).resolves.toMatchObject({
      status: "busy",
    });
    // A read is not held up by it.
    await expect(
      subject.execute({
        body: requestBody({ action: "read", relativePath: "src/example.ts" }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "completed" });
    releases[0]?.();
    await expect(parked).resolves.toMatchObject({ status: "completed" });
  });

  it("does not delegate denied or cancelled actions", async () => {
    const ports = facade();
    const controller = new AbortController();
    controller.abort();
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "command", commandId: "test" }),
        capability,
        signal: controller.signal,
      }),
    ).resolves.toMatchObject({ status: "cancelled" });
    expect(ports.authority.admit).not.toHaveBeenCalled();
    expect(ports.delegate.execute).not.toHaveBeenCalled();
  });

  it("treats permission observation as non-executable", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: JSON.stringify({ action: "permission-event", requestId: "request-1" }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "observed" });
    expect(ports.authority.admit).not.toHaveBeenCalled();
    expect(ports.delegate.execute).not.toHaveBeenCalled();
  });

  // #3873: the run's effort roll-up counts the calls the facade answered, by action and answer. A
  // malformed edit is still a refused edit, so the closed action it names is reported with it.
  it("tells its observer each answered call's closed action and status, never the call", async () => {
    const settled: unknown[][] = [];
    const onToolSettled = (...args: unknown[]): void => {
      settled.push(args);
    };
    const subject = createCodingToolFacade(facade(), { onToolSettled });
    const refusing = createCodingToolFacade(facade(false), { onToolSettled });

    await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });
    await refusing.execute({
      body: requestBody({ action: "command", commandId: "test" }),
      capability,
    });
    await subject.execute({ body: requestBody({ action: "edit", changeset: {} }), capability });
    await subject.execute({ body: requestBody({ action: "constructor" }), capability });
    await subject.execute({ body: "not a request", capability });
    await subject.execute({
      body: JSON.stringify({ action: "permission-event", requestId: "request-1" }),
      capability,
    });
    await subject.execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
      headers: { Origin: "http://127.0.0.1" },
    });

    expect(settled).toEqual([
      ["edit", "completed"],
      ["command", "denied"],
      ["edit", "invalid"],
      [undefined, "invalid"],
      [undefined, "invalid"],
    ]);
    expect(JSON.stringify(settled)).not.toContain("src/file.ts");
  });

  it("delegates each closed governed action exactly once", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);
    const bodies = [
      { action: "edit", changeset },
      {
        action: "search",
        repositoryRequest: {
          kind: "search",
          mode: "literal",
          query: "safeActivity",
          caseSensitive: false,
          includeGlobs: [],
          excludeGlobs: [],
          maxResults: 20,
        },
      },
      { action: "command", commandId: "test" },
      { action: "verification", verifierId: "unit" },
      { action: "git", operation: "read" },
      { action: "delivery", intent: "push" },
      { action: "connector", scope: "source-control.read" },
      { action: "egress", target: "https://example.test" },
    ];

    for (const body of bodies)
      await expect(subject.execute({ body: requestBody(body), capability })).resolves.toMatchObject(
        { status: "completed" },
      );
    expect(ports.authority.admit).toHaveBeenCalledTimes(bodies.length);
    expect(ports.delegate.execute).toHaveBeenCalledTimes(bodies.length);
  });

  it("rechecks revocation immediately before dispatch", async () => {
    const ports = facade();
    ports.authority.admit = vi.fn((): ReturnType<CodingToolAuthorityPort["admit"]> => ({
      ok: true as const,
      mutationGuard: { check: (): false => false },
    }));
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "command", commandId: "test" }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "denied" });
    expect(ports.authority.admit).toHaveBeenCalledTimes(1);
    expect(ports.delegate.execute).not.toHaveBeenCalled();
  });

  it("replaces delegate evidence with fixed server-owned labels", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        stdout: "SECRET-SENTINEL",
        evidence: [
          {
            kind: "/private/SECRET-SENTINEL",
            code: "curl https://SECRET-SENTINEL.example",
            content: "SECRET-SENTINEL",
          },
        ],
      }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "verification", verifierId: "unit" }),
      capability,
    });
    expect(result).toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
    });
    expect(JSON.stringify(result)).not.toContain("SECRET-SENTINEL");
  });

  it("rejects rollback and accepts only existing safe delivery intents", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "delivery", operation: "rollback" }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "invalid" });
    await expect(
      subject.execute({
        body: requestBody({ action: "delivery", intent: "merge" }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "completed" });
  });

  it("contains delegate failures without exposing their content", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.reject(new Error("SECRET-SENTINEL")));
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "command", commandId: "test" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "failed" }],
    });
  });

  // Owner audit finding b2-5: a draft-delivery attempt (push/pull-request, propose/execute/reconcile)
  // whose delegate outcome carries `draftDelivery: { status: "unavailable", reason }` — no lease
  // granted, or a busy delivery service — must never report "completed": nothing was recorded.
  it("fails closed when a draft delivery attempt could not be recorded", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        evidence: [],
        draftDelivery: { status: "unavailable", reason: "provider-unavailable" },
      }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "delivery", intent: "push", phase: "reconcile" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "provider-unavailable" }],
      reasonCode: "provider-unavailable",
      guidance: expect.stringContaining("Retry once") as string,
    });
  });

  it.each([
    ["push", "verified-commit-required"],
    ["push", "remote-required"],
    ["pull-request", "github-origin-required"],
    ["pull-request", "github-connection-required"],
  ] as const)("keeps the closed %s refusal %s in safe activity", async (intent, reasonCode) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed" as const, reasonCode }),
    );
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({
        action: "delivery",
        intent,
        phase: "propose",
        ...(intent === "push" ? {} : { title: "t" }),
      }),
      capability,
    });
    expect(result.status).toBe("failed");
    expect(codingToolGitPresentation(result, intent)).toEqual({ gitOutcome: reasonCode });
    expect(codingToolGitPresentation(result)).toEqual({});
    expect(codingToolGitPresentation(result, "commit")).toEqual({});
    expect(
      codingToolGitPresentation(
        { status: "failed", reasonCode: "unexpected", evidence: [] },
        intent,
      ),
    ).toEqual({});
  });

  // Coding Workbench live lab, 2026-10-30: an issue-free run pushed six times and each refusal reached
  // the model as a bare "failed", so it invented a "remote that is not accessible". Every reason in the
  // contract's closed vocabulary is forwarded for the delivery action, with the true cause as guidance.
  it.each(CODING_RUNTIME_DELIVERY_UNAVAILABLE_REASONS)(
    "forwards the delivery refusal %s to the model with its cause",
    async (reasonCode) => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "failed", reasonCode }));
      const subject = createCodingToolFacade(ports);

      const result = await subject.execute({
        body: requestBody({ action: "delivery", intent: "push", phase: "propose" }),
        capability,
      });

      expect(result).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: reasonCode }],
        reasonCode,
        guidance: expect.stringMatching(/^.{41,}$/su) as string,
      });
    },
  );

  it.each([
    ["repository-required", "not a remote or network problem"],
    ["remote-required", "no 'origin' remote"],
    ["github-origin-required", "GitHub server connected in Knowledge Pods"],
    ["issue-binding-required", "bound to an issue"],
  ])("tells the model why a delivery is refused: %s", async (reasonCode, cause) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "failed", reasonCode }));
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({
        action: "delivery",
        intent: "pull-request",
        phase: "propose",
        title: "t",
      }),
      capability,
    });

    expect(result).toMatchObject({ guidance: expect.stringContaining(cause) as string });
    expect(JSON.stringify(result)).not.toMatch(/inaccessible|not accessible/iu);
  });

  // Coding Workbench Jira lab, 2026-10-30: a Local checkout on `main` had its verified commit blocked
  // as `protected-branch`, the model saw only the code, tried the pull request and looped until the
  // run timed out. The blocked commit names the cause and the one step that is the model's: since
  // the owner decision of 2026-10-31 that is a task branch of its own through keiko_git_branch, and
  // the operator report stays only as the fallback when that tool refuses too.
  it("tells the model to create a task branch when a commit is blocked on a protected branch (#3907)", async () => {
    const digest = "a".repeat(64);
    const verifiedCommit = {
      schemaVersion: "1",
      proposalId: "commit-protected",
      runId: "run-1",
      envelopeDigest: digest,
      runtimeAuthorityDigest: digest,
      workspaceDigest: digest,
      repositoryDigest: digest,
      baseSha: "1".repeat(40),
      parentSha: "2".repeat(40),
      stagedTreeDigest: digest,
      verificationEvidenceId: "verification-1",
      messageDigest: digest,
      status: "blocked",
      reason: "policy-block",
      blockReason: "protected-branch",
      recordedAt: "2026-10-30T23:20:00.000Z",
    };
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "completed", evidence: [], verifiedCommit }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "delivery", intent: "commit", phase: "propose", message: "m" }),
      capability,
    });

    expect(result).toMatchObject({
      status: "completed",
      verifiedCommit: { status: "blocked", blockReason: "protected-branch" },
      guidance: expect.stringContaining("protected branch") as string,
    });
    const guidance = (result as { readonly guidance?: string }).guidance ?? "";
    // It points at the governed tool, keeps the operator report as the fallback, and never hands
    // the model a raw shell command: the shell keeps refusing `git checkout -b`.
    expect(guidance).toContain("Create a task branch with keiko_git_branch");
    expect(guidance).toContain("commit again");
    expect(guidance).toContain("report to the operator");
    expect(guidance).not.toMatch(/git (checkout|switch|branch)/u);
    expect(guidance).not.toContain("does not create or switch branches");

    verifiedCommit.blockReason = "risk-class-ceiling";
    const other = await subject.execute({
      body: requestBody({ action: "delivery", intent: "commit", phase: "propose", message: "m" }),
      capability,
    });
    expect(other).not.toHaveProperty("guidance");
  });

  // Lab T17 on OpenCode 2.4.1 (#4546): a commit Git could not sign was repeated until the deadline.
  // The result now tells the model that nothing was committed and that only the person can repair
  // the signing setup; the plain execution failure keeps its bare code.
  it("tells the model not to retry a commit Git could not sign (#4546)", async () => {
    const digest = "a".repeat(64);
    const verifiedCommit = {
      schemaVersion: "1",
      proposalId: "commit-unsigned",
      runId: "run-1",
      envelopeDigest: digest,
      runtimeAuthorityDigest: digest,
      workspaceDigest: digest,
      repositoryDigest: digest,
      baseSha: "1".repeat(40),
      parentSha: "2".repeat(40),
      stagedTreeDigest: digest,
      verificationEvidenceId: "verification-1",
      messageDigest: digest,
      status: "failed",
      reason: "signing-failed",
      recordedAt: "2026-11-24T19:41:53.000Z",
    };
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "completed", evidence: [], verifiedCommit }),
    );
    const subject = createCodingToolFacade(ports);
    const propose = (): ReturnType<typeof subject.execute> =>
      subject.execute({
        body: requestBody({ action: "delivery", intent: "commit", phase: "propose", message: "m" }),
        capability,
      });

    const result = await propose();
    expect(result).toMatchObject({
      status: "completed",
      verifiedCommit: { status: "failed", reason: "signing-failed" },
      guidance: expect.stringContaining("Do not retry this commit") as string,
    });
    const guidance = (result as { readonly guidance?: string }).guidance;
    expect(guidance).toContain("nothing was committed");
    expect(guidance).toContain("actual verification result");
    expect(guidance).not.toContain("staged and verified");

    verifiedCommit.reason = "execution-failed";
    expect(await propose()).not.toHaveProperty("guidance");
  });

  // AC3 lab T17 (round I, #3907): the staged candidate had no verification, the governed verifier
  // could not run on this host and named the shell instead, and the model, reading only
  // `verification-missing` on each commit, restaged and re-proposed until the deadline. The refusal
  // now names the one step that is the model's: verify the staged change, then commit again.
  it.each(["native", "direct", "code-mode", undefined] as const)(
    "offers only available checks for a staged change on profile %s (#3907)",
    async (toolProfile) => {
      const digest = "a".repeat(64);
      const verifiedCommit = {
        schemaVersion: "1",
        proposalId: "commit-unverified",
        runId: "run-1",
        envelopeDigest: digest,
        runtimeAuthorityDigest: digest,
        workspaceDigest: digest,
        repositoryDigest: digest,
        baseSha: "1".repeat(40),
        parentSha: "2".repeat(40),
        stagedTreeDigest: digest,
        verificationEvidenceId: "verification-1",
        messageDigest: digest,
        status: "verification-failed",
        reason: "verification-missing",
        recordedAt: "2026-10-31T08:30:56.000Z",
      };
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "completed", evidence: [], verifiedCommit }),
      );
      const subject = createCodingToolFacade(ports, { toolProfile });
      const propose = (): Promise<unknown> =>
        subject.execute({
          body: requestBody({
            action: "delivery",
            intent: "commit",
            phase: "propose",
            message: "m",
          }),
          capability,
        });

      const result = await propose();
      expect(result).toMatchObject({
        status: "completed",
        verifiedCommit: { status: "verification-failed", reason: "verification-missing" },
      });
      const guidance = (result as { readonly guidance?: string }).guidance ?? "";
      expect(guidance).toContain("keiko_verification");

      expect(guidance).toContain("Do not stage again");
      // #4271 lab: a check piped into `tail` passed and did not count; the refusal says why.
      if (toolProfile === "native") {
        expect(guidance).toContain("in your shell");
        expect(guidance).toContain(SHELL_VERIFICATION_STATUS_RULE);
      } else {
        expect(guidance).not.toMatch(/shell/iu);
        expect(guidance).toContain("If verification cannot run");
      }
      expect(guidance).not.toContain("only after verification passes");
      expect(guidance).toContain("current commit policy");
      expect(guidance).toContain("No verification covers this commit candidate yet");

      verifiedCommit.reason = "verification-failed";
      expect(await propose()).not.toHaveProperty("guidance");
    },
  );

  it("keeps the delivery vocabulary out of every other action", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "remote-required" }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "command", commandId: "test" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "failed" }],
    });
  });

  it("reports a recorded draft delivery as completed", async () => {
    const ports = facade();
    const fixture = new DraftDeliveryFixture();
    deliveryFixtures.push(fixture);
    await fixture.recordVerifiedCommit();
    const draftDelivery = await fixture.service.proposePush();
    expect(draftDelivery.status).toBe("recorded");
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "completed", evidence: [], draftDelivery }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "delivery", intent: "push", phase: "reconcile" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      draftDelivery,
    });
  });

  it("rejects a recorded delivery whose payload is not a validated delivery record", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        draftDelivery: { status: "recorded", record: { phase: "push-proposed", runId: "run-1" } },
      }),
    );
    await expect(
      createCodingToolFacade(ports).execute({
        body: requestBody({ action: "delivery", intent: "push", phase: "reconcile" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "failed" }],
    });
  });

  it("accepts only the exact bounded repository-read shape and never trusts a runtime root or authority", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);
    const read = { action: "read", relativePath: "src/a.ts" };

    await expect(subject.execute({ body: requestBody(read), capability })).resolves.toMatchObject({
      status: "completed",
    });
    for (const forged of [
      { ...read, relativePath: "../outside.ts" },
      { ...read, relativePath: "/workspace/a.ts" },
      { ...read, workspaceRoot: "/forged" },
      { ...read, authorityRef: { runId: "forged" } },
      { ...read, approvalRef: "forged" },
      { ...read, byteCount: 1 },
    ]) {
      await expect(
        subject.execute({ body: requestBody(forged), capability }),
      ).resolves.toMatchObject({ status: "invalid" });
    }
    expect(ports.delegate.execute).toHaveBeenCalledTimes(1);
    expect(ports.delegate.execute).toHaveBeenLastCalledWith(
      expect.objectContaining({ action: "read", relativePath: "src/a.ts" }),
      undefined,
      expect.anything(),
    );
  });

  it.each([".env", ".ENV", "services/.env", "secrets/.ENV"])(
    "rejects canonical deny-listed repository reads for %s before authority admission",
    async (relativePath) => {
      const ports = facade();
      const subject = createCodingToolFacade(ports);

      await expect(
        subject.execute({ body: requestBody({ action: "read", relativePath }), capability }),
      ).resolves.toMatchObject({ status: "invalid" });

      expect(ports.authority.admit).not.toHaveBeenCalled();
      expect(ports.delegate.execute).not.toHaveBeenCalled();
    },
  );

  it("aligns the raw invocation body cap with the 256 KiB registry entry cap while retaining changeset validation", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);
    const largeButValidChangeset = {
      action: "edit",
      changeset: {
        patch: "x".repeat(16_385),
        files: [{ file: "src/a.ts", expectedContentHash: "a".repeat(64) }],
      },
    };

    await expect(
      subject.execute({ body: requestBody(largeButValidChangeset), capability }),
    ).resolves.toMatchObject({ status: "completed" });
    await expect(subject.execute({ body: "x".repeat(262_145), capability })).resolves.toMatchObject(
      { status: "invalid" },
    );
    expect(ports.delegate.execute).toHaveBeenCalledOnce();
  });

  it("keeps no legacy targetPath/patchBytes request type or parser lane", async () => {
    const legacy: CodingToolActionRequest = {
      action: "edit",
      actionId: "legacy-action",
      idempotencyKey: "legacy-key",
      // @ts-expect-error Issue #2332 removes the metadata-only edit request variant entirely.
      targetPath: "src/a.ts",
      patchBytes: 1,
    };
    const ports = facade();
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({ body: JSON.stringify(legacy), capability }),
    ).resolves.toMatchObject({ status: "invalid" });
    expect(ports.authority.admit).not.toHaveBeenCalled();
    expect(ports.delegate.execute).not.toHaveBeenCalled();
  });

  it("accepts only an exact validated changeset edit and never projects its raw payload into facade results", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        patch: "SENTINEL_RAW_PATCH",
        capability: "SENTINEL_RUNTIME_CAPABILITY",
      }),
    );
    const subject = createCodingToolFacade(ports);
    const edit = {
      action: "edit",
      changeset: {
        patch: "--- a/src/a.ts\n+++ b/src/a.ts\n@@\n-old\n+new\n",
        files: [{ file: "src/a.ts", expectedContentHash: "a".repeat(64) }],
      },
    };

    const result = await subject.execute({ body: requestBody(edit), capability });
    await expect(
      subject.execute({ body: requestBody({ ...edit, patchBytes: 1 }), capability }),
    ).resolves.toMatchObject({ status: "invalid" });
    await expect(
      subject.execute({
        body: requestBody({ ...edit, changeset: { patch: "x", files: [] } }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "invalid" });

    expect(result).toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
    });
    expect(JSON.stringify(result)).not.toContain("SENTINEL_");
  });

  it("forwards a closed-vocabulary edit reasonCode to the model instead of a bare failed status", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "CONTENT_HASH_MISMATCH" }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });

    expect(result).toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "CONTENT_HASH_MISMATCH" }],
      guidance: expect.stringContaining("Re-read the file with keiko_workspace_read") as unknown,
    });
  });

  // ADR-0147 D3 (Coding Workbench run 8, 2026-09-10): a verification the runner refused for want of
  // package-script trust is the operator's decision, not the model's. The fixed guidance says so and
  // names the one place it can change, so the model reports the blocker instead of retrying the
  // verifier or routing around it.
  it("keeps plain-folder Git guidance within the available file and verification tools", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "repository-required" }),
    );
    const value = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "git", operation: "status" }),
      capability,
    });
    expect(value).toHaveProperty(
      "guidance",
      expect.stringContaining("file edits and verification"),
    );
    expect(JSON.stringify(value)).not.toMatch(/commands|shell/u);
  });

  it("tells the model that a trust-refused verification is the operator's decision", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "WORKSPACE_TRUST_REQUIRED" }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "WORKSPACE_TRUST_REQUIRED" }],
      reasonCode: "WORKSPACE_TRUST_REQUIRED",
      guidance: expect.stringMatching(
        /The check that needs approval has not started.*Only the operator/u,
      ) as string,
    });
  });

  // F74 (Coding Workbench run 24): a verifier with nothing to run answered a bare code, so the model
  // picked another verifier at once without knowing why. The steps that did not run are named with
  // their closed reasons, and a step the facade cannot recognise is not forwarded.
  it("tells the model which verification steps did not run and why", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "VERIFICATION_NOT_RUN",
        notRun: [
          { kind: "typecheck", reason: "script-missing" },
          { kind: "test", reason: "dependencies-unavailable" },
          { kind: "../../etc", reason: "script-missing" },
          { kind: "lint", reason: "made-up" },
        ],
      }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "VERIFICATION_NOT_RUN" }],
      reasonCode: "VERIFICATION_NOT_RUN",
      detail:
        "These verification steps did not run: typecheck (no such script in package.json), test (dependencies did not install).",
      guidance: expect.stringContaining("Not every verification step ran") as string,
    });
  });

  // PR #3452 review: every closed reason reaches the model in its own words; a cancelled or denied
  // step is never called skipped.
  it("words every reason a verification step did not run", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "VERIFICATION_NOT_RUN",
        notRun: [
          { kind: "typecheck", reason: "script-missing" },
          { kind: "test", reason: "dependencies-unavailable" },
          {
            kind: "lint",
            reason: "denied",
            windowsIssue: "Windows execution isolation refused the step: PRIVATE_RAW_DETAIL",
          },
          { kind: "build", reason: "cancelled" },
          { kind: "targeted-test", reason: "skipped" },
        ],
      }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      }),
    ).resolves.toMatchObject({
      reasonCode: "VERIFICATION_NOT_RUN",
      detail:
        "These verification steps did not run: typecheck (no such script in package.json), test (dependencies did not install), lint (denied by policy), build (cancelled), targeted-test (skipped).",
    });
  });

  it.each(["direct", "code-mode", undefined] as const)(
    "offers only available verification recovery without a native shell (%s)",
    async (toolProfile) => {
      for (const reasonCode of [
        "VERIFICATION_NOT_RUN",
        "NO_RUNNABLE_STEPS",
        "VERIFICATION_RESOURCE_EXCEEDED",
      ]) {
        const ports = facade();
        ports.delegate.execute = vi.fn(() =>
          Promise.resolve({
            outcome: "failed",
            reasonCode,
            notRun: [{ kind: "test", reason: "native-shell-required" }],
            shellDependencies: "installed",
          }),
        );
        const result = await createCodingToolFacade(ports, { toolProfile }).execute({
          body: requestBody({ action: "verification", verifierId: "test" }),
          capability,
        });
        expect(result).toMatchObject({ status: "failed", reasonCode });
        expect(result).toHaveProperty(
          "guidance",
          expect.stringContaining("Do not retry") as unknown,
        );
        expect(JSON.stringify(result)).not.toMatch(
          /your (?:own )?shell|shell of your own|npm test|python3|pytest/iu,
        );
      }
    },
  );

  it("keeps a native run's shell advice after a resource limit", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "VERIFICATION_RESOURCE_EXCEEDED" }),
    );
    const result = await createCodingToolFacade(ports, { toolProfile: "native" }).execute({
      body: requestBody({ action: "verification", verifierId: "test" }),
      capability,
    });
    expect(result).toHaveProperty("guidance", expect.stringContaining("shell of your own"));
  });

  // AC3 lab T19 (#3907): in a repository without package.json the guidance read "add the script"
  // as an order, and the model added an npm project the task forbade. It now points to the
  // repository's own command in the shell, which already counts, and rules the manifest out.
  it("sends a repository without a verifier script to its own command, never to a new package.json", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "VERIFICATION_NOT_RUN",
        notRun: [{ kind: "test", reason: "script-missing" }],
      }),
    );
    const subject = createCodingToolFacade(ports, { toolProfile: "native" });

    const result = await subject.execute({
      body: requestBody({ action: "verification", verifierId: "unit" }),
      capability,
    });

    expect(result).toMatchObject({ reasonCode: "VERIFICATION_NOT_RUN" });
    const guidance = (result as { guidance?: string }).guidance ?? "";
    expect(guidance).toContain("or the repository has no package.json at all");
    expect(guidance).toContain("python3 -m unittest");
    expect(guidance).toContain(
      "Never add a package.json or a script only to satisfy this verifier",
    );
    expect(guidance).not.toContain("add the script as part of your change");
  });

  // Keiko 1.3.0 test on macOS (#3897): a check the isolated verifier cannot install for is named
  // as one to run in the runtime's own shell, and the guidance says that result counts.
  it("tells the model to run a check its isolated verifier cannot install for in its own shell", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "VERIFICATION_NOT_RUN",
        notRun: [{ kind: "typecheck", reason: "native-shell-required" }],
      }),
    );
    const subject = createCodingToolFacade(ports, { toolProfile: "native" });

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "VERIFICATION_NOT_RUN" }],
      reasonCode: "VERIFICATION_NOT_RUN",
      detail:
        "These verification steps did not run: typecheck (the isolated verifier cannot install dependencies for this host; run this check in your own shell).",
      guidance: expect.stringContaining(
        "run the repository's own command for that check (its package script, or the tool itself) in your shell, where its result counts as that verification",
      ) as string,
    });
  });

  // #4271 lab (T39): a verifier with nothing to run for the resolved package answered a bare code,
  // and the model ended without running the repository's own build tool in its shell.
  it("tells the model how a verifier without runnable steps is still evidenced", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "NO_RUNNABLE_STEPS" }),
    );
    const subject = createCodingToolFacade(ports, { toolProfile: "native" });
    const result = (await subject.execute({
      body: requestBody({ action: "verification", verifierId: "unit" }),
      capability,
    })) as { readonly reasonCode?: string; readonly guidance?: string; readonly detail?: string };
    expect(result.reasonCode).toBe("NO_RUNNABLE_STEPS");
    expect(result.detail).toBeUndefined();
    expect(result.guidance).toContain("run the repository's own test command");
    expect(result.guidance).toContain("pass one as packageDir");
    expect(result.guidance).toContain(SHELL_VERIFICATION_STATUS_RULE);
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "VERIFICATION_NOT_RUN", notRun: [] }),
    );
    const notRun = (await createCodingToolFacade(ports, { toolProfile: "native" }).execute({
      body: requestBody({ action: "verification", verifierId: "unit" }),
      capability,
    })) as { readonly guidance?: string };
    expect(notRun.guidance).toContain(SHELL_VERIFICATION_STATUS_RULE);
  });

  // An empty not-run list names no step, so the facade forwards no detail; the guidance still stands
  // (PR #3452 review).
  it("forwards no detail for an empty not-run list", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "VERIFICATION_NOT_RUN", notRun: [] }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "VERIFICATION_NOT_RUN" }],
      reasonCode: "VERIFICATION_NOT_RUN",
      guidance: expect.stringContaining("Not every verification step ran") as string,
    });
  });

  // Coding Workbench run 13 (2026-09-10): a stage proposal the runtime Git service blocks is a
  // completed Git result, not a failure — but its closed reason alone left the model guessing. The
  // admission reasons carry the one recovery the model can perform itself.
  it("tells the model how to recover from a blocked stage proposal", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        evidence: [],
        git: {
          kind: "stage",
          proposalId: "stage-13",
          status: "blocked",
          reason: "selection-unreviewed",
          pathCount: 1,
        },
      }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "git", operation: "stage", phase: "propose", paths: ["src"] }),
        capability,
      }),
    ).resolves.toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      git: {
        kind: "stage",
        proposalId: "stage-13",
        status: "blocked",
        reason: "selection-unreviewed",
        pathCount: 1,
      },
      guidance: expect.stringContaining("keiko_git_status") as string,
    });
  });

  // U-28: a status list of 50 files that says "truncated" left the model to loop on shell output.
  // It now names the one governed way forward, and only when the list really was cut.
  it("tells the model a truncated status is staged by directory", async () => {
    const status = (truncated: boolean): Record<string, unknown> => ({
      kind: "status",
      head: "born",
      headSha: "a".repeat(40),
      stagedTreeDigest: "b".repeat(64),
      branch: "main",
      changes: [],
      truncated,
    });
    const run = async (truncated: boolean): Promise<unknown> => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "completed", evidence: [], git: status(truncated) }),
      );
      return createCodingToolFacade(ports).execute({
        body: requestBody({ action: "git", operation: "status" }),
        capability,
      });
    };
    const guidance = ((await run(true)) as { readonly guidance?: string }).guidance ?? "";
    expect(guidance).toContain("keiko_git_stage");
    expect(guidance).toContain("directory");
    expect(guidance).toContain('"."');
    expect(await run(false)).not.toHaveProperty("guidance");
  });

  // A status persisted by 1.5.10 has a commit and no `head` marker. The facade reads it as a born
  // branch before the guard, and still fails one that names no commit.
  it("reads a persisted status without the head marker as born", async () => {
    const persisted = {
      kind: "status",
      headSha: "a".repeat(40),
      stagedTreeDigest: "b".repeat(64),
      branch: "main",
      changes: [],
      truncated: false,
    };
    const run = async (git: Record<string, unknown>): Promise<unknown> => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "completed", evidence: [], git }),
      );
      return createCodingToolFacade(ports).execute({
        body: requestBody({ action: "git", operation: "status" }),
        capability,
      });
    };
    expect(await run(persisted)).toMatchObject({
      status: "completed",
      git: { head: "born", headSha: "a".repeat(40) },
    });
    const { headSha: _sha, ...unmarked } = persisted;
    expect(await run(unmarked)).toMatchObject({ status: "failed" });
  });

  // #4068: on a stock Git for Windows host the system scope sets core.autocrlf=true, so every stage
  // was blocked as unsupported-transformation and the model guessed at file locks and hooks.
  it("names the line-ending conversion and the operator's opt-out for a blocked stage", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        evidence: [],
        git: {
          kind: "stage",
          proposalId: "stage-4068",
          status: "blocked",
          reason: "unsupported-transformation",
          pathCount: 2,
        },
      }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({
        action: "git",
        operation: "stage",
        phase: "propose",
        paths: ["math.js", "math.test.js"],
      }),
      capability,
    });
    const guidance = (result as { readonly guidance?: string }).guidance ?? "";

    expect(result).toMatchObject({
      status: "completed",
      git: { kind: "stage", status: "blocked", reason: "unsupported-transformation" },
    });
    expect(guidance).toContain("Do not retry");
    expect(guidance).toContain("operator");
    // #4491: Keiko's sandbox refuses `git config`, so the model is never told to run it.
    expect(guidance).not.toContain("git config");
  });

  // #4491: a refusal that carries its closed cause gets the guidance of that cause, never a hint
  // about another one (a Markdown attribute rule once sent the model chasing core.autocrlf).
  it.each([
    ["config-unsupported", "core.safecrlf", "operator"],
    ["filter-driver", "filter driver", "operator"],
    ["attribute-filter", "applies a filter", ".git/info/attributes"],
    ["attribute-encoding", "working-tree-encoding", "Stage the other files"],
    ["attribute-ident", "ident expansion", "Stage the other files"],
    ["attribute-line-ending", "line-ending conversion", "one extension"],
    ["attribute-unreadable", "could not report the attribute rules", "operator"],
    ["content-conversion", "round-trip", "Rewrite the file"],
  ] as const)("names the %s cause of a blocked stage", async (cause, named, step) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "completed",
        evidence: [],
        git: {
          kind: "stage",
          proposalId: "stage-4491",
          status: "blocked",
          reason: "unsupported-transformation",
          pathCount: 1,
          cause,
        },
      }),
    );
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({
        action: "git",
        operation: "stage",
        phase: "propose",
        paths: ["README.md"],
      }),
      capability,
    });
    const guidance = (result as { readonly guidance?: string }).guidance ?? "";

    expect(guidance).toContain(named);
    expect(guidance).toContain(step);
    expect(guidance).not.toContain("git config");
    if (cause !== "config-unsupported") expect(guidance).not.toContain("core.autocrlf");
  });

  // #3907: a task branch Keiko refused is a completed Git result with a closed reason, and each
  // refusal the model can act on carries the one step that is its own.
  it.each([
    ["invalid-name", "not starting with '-'"],
    ["protected-name", "Choose a new task branch name"],
    ["branch-exists", "never moves, resets or deletes"],
    ["not-on-base", "Continue on it"],
    ["not-local-checkout", "Local checkout"],
    ["executable-filters", "executable Git filters"],
    ["authority-denied", "Report this blocker"],
    ["policy-block", "Git policy"],
    ["preflight-block", "keiko_git_status"],
  ] as const)(
    "tells the model what to do about a task branch refused as %s",
    async (reason, coaching) => {
      const ports = facade();
      const git = { kind: "branch", status: "blocked", reason };
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "completed", evidence: [], git }),
      );
      const subject = createCodingToolFacade(ports);

      await expect(
        subject.execute({
          body: requestBody({ action: "git", operation: "branch", branchName: "main" }),
          capability,
        }),
      ).resolves.toEqual({
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
        git,
        guidance: expect.stringContaining(coaching) as string,
      });
    },
  );

  it("keeps a created task branch, and a failed one, free of guidance", async () => {
    for (const git of [
      { kind: "branch", status: "succeeded", reason: "none", branch: "feature/x" },
      { kind: "branch", status: "failed", reason: "rebind-failed", branch: "feature/x" },
    ]) {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "completed", evidence: [], git }),
      );
      const subject = createCodingToolFacade(ports);
      await expect(
        subject.execute({
          body: requestBody({ action: "git", operation: "branch", branchName: "feature/x" }),
          capability,
        }),
      ).resolves.toEqual({
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
        git,
      });
    }
  });

  it("keeps a ready stage proposal free of guidance", async () => {
    const ports = facade();
    const git = {
      kind: "stage",
      proposalId: "stage-14",
      status: "ready",
      reason: "none",
      pathCount: 2,
    };
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "completed", evidence: [], git }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({
          action: "git",
          operation: "stage",
          phase: "propose",
          paths: ["a.js", "b.js"],
        }),
        capability,
      }),
    ).resolves.toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      git,
    });
  });

  it.each([
    ["git-proposal-unknown", "Propose the change again"],
    ["git-execution-failed", "keiko_git_status"],
  ])("forwards a %s Git refusal with its recovery guidance", async (reasonCode, coaching) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "failed", reasonCode }));
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({
          action: "git",
          operation: "stage",
          phase: "execute",
          proposalId: "stage-15",
        }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: reasonCode }],
      reasonCode,
      guidance: expect.stringContaining(coaching) as string,
    });
  });

  // #3390: a structural refusal carries the route's sentence and a fixed recovery instruction, so
  // the model repairs the patch instead of resending it. The sentence is admitted only as one
  // bounded printable-ASCII line, and only for the structural codes.
  it("tells the model why a structural edit refusal happened and how to recover", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "INVALID_EDITS",
        message: "context mismatch at original line 12",
      }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({ body: requestBody({ action: "edit", changeset }), capability }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "INVALID_EDITS" }],
      detail: "context mismatch at original line 12",
      guidance: expect.stringContaining("does not apply to the file as it is now") as string,
    });
  });

  it.each([
    ["a multi-line message", "line one\nline two"],
    ["a non-ASCII message", "kontext stimmt nicht überein"],
    ["an over-long message", "x".repeat(241)],
    ["a non-string message", 12],
  ])("drops %s from an edit refusal's detail", async (_label, message) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "INVALID_EDITS", message }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });

    expect(result).not.toHaveProperty("detail");
    expect(result).toHaveProperty("guidance");
  });

  it("gives fixed transport advice without exposing the original error", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "EDIT_TRANSPORT_ERROR",
        message: "socket hang up at 10.0.0.7",
      }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({ body: requestBody({ action: "edit", changeset }), capability }),
    ).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "EDIT_TRANSPORT_ERROR" }],
      guidance: "Keiko could not reach the editor. Check the files before continuing.",
    });
  });

  it("forwards the recoverable CI observation requirement on an edit refusal", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "ci-observation-required" }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "edit", changeset }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      reasonCode: "ci-observation-required",
      guidance: "Check the latest CI result before proposing another edit.",
      evidence: [{ kind: "governed-delegate", code: "ci-observation-required" }],
    });
  });

  it("drops an edit reasonCode outside the closed vocabulary instead of forwarding it verbatim", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "SENTINEL_UNVETTED_CODE" }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });

    expect(result).toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "failed" }],
    });
    expect(JSON.stringify(result)).not.toContain("SENTINEL_");
  });

  // Regression: KEIKO-0292. The facade's closed vocabulary must remain the union of the two
  // contract-owned enums (EDITOR_AGENT_CONFLICT_CODES ∪ EDITOR_AGENT_FAILURE_CODES) plus this
  // port's own transport markers. Iterating the exported enums proves that a future addition to
  // either canonical list reaches this facade without a coordinated edit — the previous
  // hand-restated 21-entry Set silently drifted on every new contract code.
  it("forwards every canonical contract EditorAgent conflict and failure code", async () => {
    const canonical = [...EDITOR_AGENT_CONFLICT_CODES, ...EDITOR_AGENT_FAILURE_CODES];
    expect(canonical.length).toBeGreaterThanOrEqual(11 + 6);

    for (const code of canonical) {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "failed", reasonCode: code }),
      );
      const subject = createCodingToolFacade(ports);

      const result = await subject.execute({
        body: requestBody({ action: "edit", changeset }),
        capability,
      });

      expect(result).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code }],
      });
      // Fixed advice must survive even when no editor sentence is safe to forward.
      expect(result).toHaveProperty("guidance", expect.stringMatching(/\S+\s+\S+/u));
      expect(result).not.toHaveProperty("detail");
    }
  });

  // The read/edit port's own pre-dispatch refusals: an edit the prepare stage rejected, and one
  // whose workspace access stopped resolving while the port waited for a live editor session. Both
  // reached the model as a bare "failed" before the cursor review of PR #3381, so a revoked
  // workspace authority looked exactly like a retryable editor conflict.
  it.each([
    [
      "EDIT_IDENTITY_MISMATCH",
      "keiko-refused",
      "The session, run or action did not match this edit",
    ],
    ["EDIT_LEASE_REFUSED", "keiko-refused", "The edit had no current write permission"],
    ["EDIT_WORKSPACE_UNAVAILABLE", "keiko-refused", "The workspace folder is unavailable"],
    ["EDIT_OUTSIDE_WORKSPACE", "keiko-refused", "The edit targets a path outside the workspace"],
    ["NO_ACTIVE_SESSION", "keiko-refused", "reopen this task"],
    ["NO_ACTIVE_BRIDGE", "keiko-refused", "reopen this task"],
    ["EDIT_REVIEW_REQUIRED", "keiko-refused", "Submit a fresh proposal for review"],
    ["EDIT_WRITE_BUSY", "keiko-refused", "A native write is in progress"],
    ["EDIT_VALIDATION_FAILED", "keiko-refused", "The final check rejected the edit"],
    [
      "EDIT_WRITE_NOT_APPLIED",
      "tool-error",
      "Keiko changed no files. Ask the user to check folder access and whether another app has a file open. Read the files again before editing.",
    ],
    ["EDIT_LEASE_ROLLED_BACK", "keiko-refused", "Write permission ended"],
    ["EDIT_CANCELLED_ROLLED_BACK", "cancelled", "The edit was cancelled"],
    ["EDIT_WRITE_ROLLED_BACK", "tool-error", "The write failed and was rolled back"],
    ["EDIT_COMMIT_FAILED", "tool-error", "The file changes could not be committed atomically"],
    ["EDIT_RESULT_UNAVAILABLE", "tool-error", "The edit result is unknown"],
    ["EDIT_REVIEW_FAILED", "tool-error", "The queued review failed without a clear result"],
  ] as const)(
    "projects %s as a specific refusal and fixed coaching",
    async (reasonCode, failureOrigin, explanation) => {
      const ports = facade();
      const outcomes: CodingToolEditOutcome[] = [];
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({
          outcome: "failed",
          reasonCode,
          message: "PRIVATE_route_message",
          affectedRelativePath: "src/PRIVATE_path.ts",
          prepareCause: "guard-denied",
        }),
      );
      const result = await createCodingToolFacade(ports, {
        observeEditOutcome: (outcome) => void outcomes.push(outcome),
      }).execute({ body: requestBody({ action: "edit", changeset }), capability });
      expect(result).toMatchObject({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: reasonCode }],
      });
      expect(result).toHaveProperty("guidance", expect.stringContaining(explanation));
      expect(codingToolEditPresentation(result)).toEqual({
        refusalReason: reasonCode,
        failureOrigin,
      });
      expect(outcomes).toEqual([{ kind: "refused", reasonCode }]);
      expect(JSON.stringify(result)).not.toContain("PRIVATE_");
    },
  );

  it("counts a proven sharing lock separately without forwarding its path", async () => {
    const ports = facade();
    const outcomes: CodingToolEditOutcome[] = [];
    const windowsSharingPath = "src/PRIVATE_path.ts";
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "EDIT_WRITE_NOT_APPLIED",
        windowsSharingPath,
      }),
    );
    const result = await createCodingToolFacade(ports, {
      observeEditOutcome: (outcome) => void outcomes.push(outcome),
    }).execute({ body: requestBody({ action: "edit", changeset }), capability });
    expect(outcomes).toEqual([
      { kind: "refused", reasonCode: "EDIT_WRITE_NOT_APPLIED", confirmedSharingLock: true },
    ]);
    expect(codingToolEditPresentation(result).affectedRelativePath).toBe(windowsSharingPath);
    expect(JSON.stringify(result)).not.toContain(windowsSharingPath);
  });

  it("names a pending Windows cleanup file only in authenticated Workbench presentation", async () => {
    const ports = facade();
    const name = ".keiko-remove.913dc4e0-e201-4365-ad80-8020c8ccaa1d.tmp";
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "EDIT_WRITE_NOT_APPLIED",
        affectedRelativePath: name,
      }),
    );
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });
    expect(result).toHaveProperty("guidance", expect.stringContaining("temporary file"));
    expect(codingToolEditPresentation(result)).toMatchObject({
      refusalReason: "EDIT_WRITE_NOT_APPLIED",
      affectedRelativePath: name,
    });
    expect(JSON.stringify(result)).not.toContain(name);
  });

  it.each([
    ["src/deep/", ".keiko-remove", "src/deep/"],
    ["src/", ".a.ts.keiko-write.42", "src/"],
    ["~drafts/", ".keiko-remove", ""],
    ["../", ".keiko-remove", ""],
    [".ssh/", ".keiko-remove", undefined],
    ["src\\", ".keiko-remove", undefined],
    ["src/", ".keiko-other", undefined],
  ])("shows a leftover in %s with the folder the page may show (%s)", async (from, stem, shown) => {
    const ports = facade();
    const name = `${stem}.913dc4e0-e201-4365-ad80-8020c8ccaa1d.tmp`;
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "EDIT_WRITE_NOT_APPLIED",
        affectedRelativePath: from + name,
      }),
    );
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });
    expect(codingToolEditPresentation(result).affectedRelativePath).toBe(
      shown === undefined ? undefined : shown + name,
    );
    expect(JSON.stringify(result)).not.toContain(name);
  });

  it("keeps a legacy mutation failure out of new edit answers", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "EDIT_MUTATION_FAILED",
        message: "PRIVATE_error",
      }),
    );
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });
    expect(codingToolEditPresentation(result)).toEqual({
      refusalReason: "EDIT_RESULT_UNAVAILABLE",
      failureOrigin: "tool-error",
    });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE_|EDIT_MUTATION_FAILED/u);
  });

  it("directs a human review after incomplete rollback without repeating a raw failure", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "EDIT_ROLLBACK_INCOMPLETE",
        message: "PRIVATE_error",
      }),
    );
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });
    expect(result).toMatchObject({
      status: "failed",
      guidance:
        "Some files could not be restored. Stop editing and ask the user to review the workspace.",
    });
    expect(codingToolEditPresentation(result)).toEqual({
      refusalReason: "EDIT_ROLLBACK_INCOMPLETE",
      failureOrigin: "tool-error",
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_");
  });

  it.each(["EDIT_PREPARE_FAILED", "WORKSPACE_ACCESS_LOST"])(
    "forwards the read/edit port's closed %s refusal",
    async (code) => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "failed", reasonCode: code }),
      );
      const subject = createCodingToolFacade(ports);

      const result = await subject.execute({
        body: requestBody({ action: "edit", changeset }),
        capability,
      });

      expect(result).toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code }],
        guidance:
          code === "WORKSPACE_ACCESS_LOST"
            ? "Workspace access was lost. Ask the user to reconnect the folder."
            : "The edit could not be prepared. Read the files again and check the proposed changes.",
      });
    },
  );

  // Owner decision 2026-09-26 (ADR-0124 D6): a change the human rejected in its review, the only
  // approval an edit asks for, is a declined step. The model was told the edit had failed and could
  // resend it; it now reads the same decision as a declined ask, and the step reads Denied.
  it("answers a change rejected in its review as the human's declined step", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "CHANGE_REJECTED" }),
    );

    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });

    expect(result).toEqual(humanDecisionToolResult("denied"));
  });

  it("answers a change review nobody decided as an expired approval, not an editor timeout", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "CHANGE_REVIEW_EXPIRED" }),
    );

    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });

    expect(result).toEqual(humanDecisionToolResult("expired"));
    expect(codingToolHumanDecisionPresentation(result)).toEqual({
      failureOrigin: "keiko-refused",
      refusalCause: "approval-expired",
    });
  });

  it("never forwards a reasonCode for a non-edit action's failure", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "TIMED_OUT" }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "command", commandId: "test" }),
      capability,
    });

    expect(result).toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "failed" }],
    });
  });

  it("forwards the closed command backend unavailable reason", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "failed", reasonCode: "command-backend-unavailable" }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "command", commandId: "test" }),
      capability,
    });

    expect(result).toEqual({
      status: "failed",
      reasonCode: "command-backend-unavailable",
      evidence: [{ kind: "governed-delegate", code: "command-backend-unavailable" }],
    });
  });

  // Every closed verification code reaches the model: a refusal must be told apart from a red run
  // (end-to-end run, 2026-09-03). The last two are the PORT's own pre-run refusals — the run's
  // authority or managed-workspace liveness already gone, and an unimplemented verifier id — which
  // returned a bare "failed" until the cursor review of PR #3381.
  it.each([
    ...FORWARDED_VERIFICATION_RUNNER_CODES,
    // The port's own markers: two pre-run refusals, and the four codes a finished run earns —
    // VERIFICATION_FAILED is reserved for a RED run, so a timeout, a resource ceiling and a run
    // that never executed each keep their own signal (PR #3381 review).
    "VERIFICATION_FAILED",
    "VERIFICATION_TIMED_OUT",
    "VERIFICATION_RESOURCE_EXCEEDED",
    "VERIFICATION_NOT_RUN",
    "verification-authority-revoked",
    "verification-verifier-unsupported",
  ])("forwards the closed verification %s refusal", async (code) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "failed", reasonCode: code }));
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "verification", verifierId: "unit" }),
      capability,
    });

    expect(result).toEqual({
      status: "failed",
      reasonCode: code,
      evidence: [{ kind: "governed-delegate", code }],
      // Three refusals carry guidance: the trust refusal is the operator's decision to change, not
      // the model's (ADR-0147 D3, 2026-09-10), a run that left a step unexecuted tells the model
      // what that means for its next step (F74), and a verifier with nothing to run names the
      // shell check that still counts (#4271). Every other code stays bare.
      ...(code === "WORKSPACE_TRUST_REQUIRED"
        ? { guidance: expect.stringContaining("Only the operator can allow them") as unknown }
        : {}),
      ...(code === "VERIFICATION_NOT_RUN"
        ? { guidance: expect.stringContaining("Not every verification step ran") as unknown }
        : {}),
      ...(code === "NO_RUNNABLE_STEPS"
        ? { guidance: expect.stringContaining("This verifier has nothing to run") as unknown }
        : {}),
      // A limit a step reached is neither red nor green, so the model is told what happened.
      ...(code === "VERIFICATION_RESOURCE_EXCEEDED"
        ? { guidance: expect.stringContaining("reached a resource limit") as unknown }
        : {}),
      ...(code === "VERIFICATION_TIMED_OUT"
        ? { guidance: expect.stringContaining("ran out of its wall-time limit") as unknown }
        : {}),
    });
  });

  it("names the closed limit a verification step reached, and withholds any other word", async () => {
    const run = async (resourceLimit: string): Promise<unknown> => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({
          outcome: "failed",
          reasonCode: "VERIFICATION_RESOURCE_EXCEEDED",
          resourceLimit,
        }),
      );
      return createCodingToolFacade(ports).execute({
        body: requestBody({ action: "verification", verifierId: "test" }),
        capability,
      });
    };

    await expect(run("output-limit")).resolves.toMatchObject({
      reasonCode: "VERIFICATION_RESOURCE_EXCEEDED",
      detail: "Limit reached: output-limit.",
    });
    const hostile = (await run("/Users/someone/secret")) as { detail?: string };
    expect(hostile.detail).toBeUndefined();
  });

  it("forwards only the bounded structured diagnostics of a failed verifier", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "VERIFICATION_FAILED",
        verificationFailure: {
          summary: "test failed; 1 structured failure location",
          locations: [
            {
              file: "ci/numerical-stability.test.js",
              line: 19,
              column: 5,
              message: "expected the stable average to remain finite",
            },
          ],
          truncated: false,
        },
      }),
    );
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "test" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      reasonCode: "VERIFICATION_FAILED",
      evidence: [{ kind: "governed-delegate", code: "VERIFICATION_FAILED" }],
      verificationFailure: {
        summary: "test failed; 1 structured failure location",
        locations: [
          {
            file: "ci/numerical-stability.test.js",
            line: 19,
            column: 5,
            message: "expected the stable average to remain finite",
          },
        ],
        truncated: false,
      },
    });
  });

  it.each([
    {
      summary: "test failed; 1 structured failure location",
      locations: [{ file: "/private/customer.test.js", message: "PRIVATE_FAILURE_CANARY" }],
      truncated: false,
    },
    {
      summary: "PRIVATE_FAILURE_CANARY",
      locations: [],
      truncated: false,
      rawOutput: "PRIVATE_FAILURE_CANARY",
    },
    {
      summary: "test failed; 1 structured failure location",
      locations: sparseVerificationLocations(),
      truncated: false,
    },
  ])("drops malformed verification diagnostics instead of exposing them", async (diagnostics) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({
        outcome: "failed",
        reasonCode: "VERIFICATION_FAILED",
        verificationFailure: diagnostics,
      }),
    );
    const subject = createCodingToolFacade(ports);

    const result = await subject.execute({
      body: requestBody({ action: "verification", verifierId: "test" }),
      capability,
    });

    expect(result).toEqual({
      status: "failed",
      reasonCode: "VERIFICATION_FAILED",
      evidence: [{ kind: "governed-delegate", code: "VERIFICATION_FAILED" }],
    });
    expect(JSON.stringify(result)).not.toContain("PRIVATE_FAILURE_CANARY");
  });

  // #3615: a read the secure read refused for the model's own request names its code to the model,
  // and the catalog settles it as that refusal instead of a handler fault.
  it.each([
    "workspace-read-denied",
    "workspace-read-not-found",
    "workspace-read-not-text",
    "workspace-read-too-large",
    "workspace-read-changed",
  ])("names a read refused as %s to the model", async (reasonCode) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "failed", reasonCode }));
    await expect(
      createCodingToolFacade(ports).execute({
        body: requestBody({ action: "read", relativePath: "src/example.ts" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      reasonCode,
      evidence: [{ kind: "governed-delegate", code: reasonCode }],
      // Audit 2026-11-06 finding 6: every closed read refusal tells the model its next step.
      guidance: expect.stringMatching(/\S{3,}/u) as string,
    });
  });

  // #4130 lab: a discovery the port refused for the model's own request names its code and the
  // next step, like a refused read, instead of a bare failure the model retries unchanged.
  it.each([
    "WORKSPACE_DISCOVERY_SCOPE_DENIED",
    "WORKSPACE_DISCOVERY_INVALID_REQUEST",
    "WORKSPACE_DISCOVERY_TIMEOUT",
  ])("names a discovery refused as %s to the model with its next step", async (reasonCode) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "failed", reasonCode }));
    await expect(
      createCodingToolFacade(ports).execute({
        body: requestBody({ action: "discover", query: "target", maxResults: 10 }),
        capability,
      }),
    ).resolves.toEqual({
      status: "failed",
      reasonCode,
      evidence: [{ kind: "governed-delegate", code: reasonCode }],
      guidance: expect.stringMatching(/\S{3,}/u) as string,
    });
  });

  it.each([
    { commitProof: "recorded", unexpected: true },
    {
      commitProof: "unavailable",
      reasonCode: "proof-unavailable",
      nextAction: "stage-then-verify",
    },
    {
      commitProof: "unavailable",
      reasonCode: "proof-unavailable",
      nextAction: "verify-again",
      extra: true,
    },
    // #4491: a permanent cause never answers `verify-again`; an unknown cause is no cause.
    {
      commitProof: "unavailable",
      reasonCode: "proof-unavailable",
      nextAction: "verify-again",
      cause: "unborn-head",
    },
    {
      commitProof: "unavailable",
      reasonCode: "proof-unavailable",
      nextAction: "resolve-then-verify",
      cause: "read-failed",
    },
    {
      commitProof: "unavailable",
      reasonCode: "proof-unavailable",
      nextAction: "resolve-then-verify",
      cause: "invented",
    },
    { commitProof: "unavailable", reasonCode: "candidate-not-staged", nextAction: "verify-again" },
    // #3612: unsaved buffers are saved, never staged, and name no paths.
    { commitProof: "unavailable", reasonCode: "buffers-dirty", nextAction: "stage-then-verify" },
    {
      commitProof: "unavailable",
      reasonCode: "buffers-dirty",
      nextAction: "save-then-verify",
      blocking: { unstagedCount: 0, untrackedCount: 0, unstaged: [], untracked: [] },
    },
    { commitProof: "unavailable", reasonCode: "candidate-drift", nextAction: "save-then-verify" },
    { commitProof: "unavailable", reasonCode: "unknown-reason", nextAction: "verify-again" },
    { commitProof: "admitted" },
    { commitProof: "admitted", blocking: { unstagedCount: 0, untrackedCount: 1 } },
  ])("strips a malformed verification proof payload", async (commit) => {
    const verification = { status: "passed", completed: ["test"], commit };
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "completed", verification }));
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
    });
  });

  it.each([
    null,
    { status: "completed", completed: ["test"] },
    { status: "passed", completed: "test" },
    { status: "passed", completed: [] },
    { status: "passed", completed: ["unknown"] },
    { status: "passed", completed: ["test", "test"] },
    { status: "passed", completed: new Array<unknown>(1) },
    { status: "passed", completed: ["test"], unexpected: true },
    { status: "passed", completed: ["test"], commit: undefined },
    { status: "passed", completed: ["test"], commit: null },
  ])("rejects an invalid executed-check summary", async (verification) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "completed", verification }));
    await expect(
      createCodingToolFacade(ports).execute({
        body: requestBody({ action: "verification", verifierId: "test" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
    });
  });

  it.each([
    { status: "passed", completed: ["test", "build"] },
    {
      status: "passed",
      completed: ["test"],
      commit: {
        commitProof: "unavailable",
        reasonCode: "proof-unavailable",
        nextAction: "verify-again",
      },
    },
    {
      status: "passed",
      completed: ["test"],
      commit: {
        commitProof: "unavailable",
        reasonCode: "proof-unavailable",
        nextAction: "resolve-then-verify",
        cause: "unborn-head",
      },
    },
    {
      status: "passed",
      completed: ["test"],
      commit: {
        commitProof: "unavailable",
        reasonCode: "proof-unavailable",
        nextAction: "verify-again",
        cause: "snapshot-drift",
      },
    },
    { status: "passed", completed: ["test"], commit: { commitProof: "recorded" } },
    {
      status: "passed",
      completed: ["test"],
      commit: {
        commitProof: "admitted",
        blocking: { unstagedCount: 0, untrackedCount: 1, unstaged: [], untracked: ["a.json"] },
      },
    },
    {
      status: "passed",
      completed: ["test"],
      commit: {
        commitProof: "unavailable",
        reasonCode: "buffers-dirty",
        nextAction: "save-then-verify",
      },
    },
  ])("preserves executed checks independently of commit proof", async (verification) => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "completed", verification }));
    await expect(
      createCodingToolFacade(ports).execute({
        body: requestBody({ action: "verification", verifierId: "test" }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "completed", verification });
  });

  // Owner decision 2026-09-26 (ADR-0124 D6): a declined or expired governed ask answers the model
  // in place of its call. No evidence claims the step ran; the fixed guidance says how to go on.
  it.each([
    ["denied", "denied", "The user declined this step"],
    ["expired", "cancelled", "Nobody decided this approval in time"],
  ] as const)("answers a %s step with its own result", (outcome, status, guidance) => {
    expect(humanDecisionToolResult(outcome)).toEqual({
      status,
      evidence: [],
      guidance: expect.stringContaining(guidance) as string,
    });
    expect(humanDecisionToolResult(outcome)).toMatchObject({
      guidance: humanDecisionFeedback(outcome),
    });
  });

  // Both approval sources answer with this one result, so both name the same closed cause; a refusal
  // Keiko's own policy made names none (the row then says Keiko blocked it).
  it.each([
    ["denied", "approval-declined"],
    ["expired", "approval-expired"],
  ] as const)("names %s as %s on the row of the human's decision only", (outcome, cause) => {
    expect(codingToolHumanDecisionPresentation(humanDecisionToolResult(outcome))).toEqual({
      failureOrigin: "keiko-refused",
      refusalCause: cause,
    });
    expect(codingToolHumanDecisionPresentation({ status: "denied", evidence: [] })).toEqual({});
  });

  // isVerifiedCommitBlockingPaths/isBlockingPathList: bounded, workspace-relative, exact-keyed.
  const validBlocking = {
    unstagedCount: 1,
    untrackedCount: 1,
    unstaged: ["src/a.ts"],
    untracked: ["src/b.ts"],
  };
  function candidateNotStagedVerification(
    blocking: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, unknown>> {
    return {
      status: "passed",
      completed: ["test"],
      commit: {
        commitProof: "unavailable",
        reasonCode: "candidate-not-staged",
        nextAction: "stage-then-verify",
        blocking,
      },
    };
  }

  it("accepts a candidate-not-staged verification proof with a well-formed blocking payload", async () => {
    const ports = facade();
    const verification = candidateNotStagedVerification(validBlocking);
    ports.delegate.execute = vi.fn(() => Promise.resolve({ outcome: "completed", verification }));
    const subject = createCodingToolFacade(ports);

    await expect(
      subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      }),
    ).resolves.toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      verification,
    });
  });

  it.each([
    ["an absolute unstaged path", { ...validBlocking, unstaged: ["/etc/passwd"] }],
    [
      "an untracked path escaping the workspace with ..",
      { ...validBlocking, untracked: ["../secrets.env"] },
    ],
    // The canonical root-relative identifier contract (isRootRelativeFileIdentifier), not a
    // POSIX-only approximation of it: Windows drive, rooted and backslash forms are foreign too.
    ["a drive-absolute unstaged path", { ...validBlocking, unstaged: [String.raw`C:\repo\file`] }],
    ["a drive-relative untracked path", { ...validBlocking, untracked: ["C:file"] }],
    ["a backslash-rooted unstaged path", { ...validBlocking, unstaged: [String.raw`\repo\file`] }],
    [
      "a backslash traversal in an untracked path",
      { ...validBlocking, untracked: [String.raw`..\file`] },
    ],
    ["a NUL byte in an unstaged path", { ...validBlocking, unstaged: ["src/a\u0000.ts"] }],
    [
      `more than ${String(VERIFIED_COMMIT_BLOCKING_PATHS_MAX)} unstaged paths`,
      {
        ...validBlocking,
        unstagedCount: VERIFIED_COMMIT_BLOCKING_PATHS_MAX + 1,
        unstaged: Array.from(
          { length: VERIFIED_COMMIT_BLOCKING_PATHS_MAX + 1 },
          (_, index) => `src/file-${String(index)}.ts`,
        ),
      },
    ],
  ])(
    "strips a candidate-not-staged verification proof whose blocking payload has %s",
    async (_label, blocking) => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({
          outcome: "completed",
          verification: candidateNotStagedVerification(blocking),
        }),
      );
      const subject = createCodingToolFacade(ports);

      await expect(
        subject.execute({
          body: requestBody({ action: "verification", verifierId: "unit" }),
          capability,
        }),
      ).resolves.toEqual({
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
      });
    },
  );

  // The other half of sourcing the runner vocabulary: the exclusion is a decision, not an accident.
  // A route-only code has no meaning for a tool call, so it collapses to the bare status instead of
  // being handed to the model as if the runner had refused.
  it.each(HTTP_ONLY_VERIFICATION_RUNNER_CODES)(
    "never forwards the HTTP-only runner code %s",
    async (code) => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({ outcome: "failed", reasonCode: code }),
      );
      const subject = createCodingToolFacade(ports);

      const result = await subject.execute({
        body: requestBody({ action: "verification", verifierId: "unit" }),
        capability,
      });

      expect(result).toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "failed" }],
      });
    },
  );

  it("forwards a search domain outcome, including its own ok:false reason, as evidence (#3386 H1)", async () => {
    const ports = facade();
    const denied = { ok: false as const, reason: "scope-denied" as const };
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "completed", evidence: [], search: denied }),
    );
    const subject = createCodingToolFacade(ports);
    const body = requestBody({
      action: "search",
      repositoryRequest: {
        kind: "read",
        path: ".env",
        startLine: 1,
        endLine: 1,
        maxBytes: 4096,
      },
    });

    const result = await subject.execute({ body, capability });

    expect(result).toEqual({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "scope-denied" }],
      search: denied,
    });
  });

  it("fails closed for a malformed search delegate outcome instead of trusting an unvalidated shape", async () => {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "completed", evidence: [], search: { ok: "not-a-boolean" } }),
    );
    const subject = createCodingToolFacade(ports);
    const body = requestBody({
      action: "search",
      repositoryRequest: {
        kind: "search",
        mode: "literal",
        query: "safeActivity",
        caseSensitive: false,
        includeGlobs: [],
        excludeGlobs: [],
        maxResults: 20,
      },
    });

    await expect(subject.execute({ body, capability })).resolves.toEqual({
      status: "failed",
      evidence: [{ kind: "governed-delegate", code: "failed" }],
    });
  });

  it("fails closed for blocked, denied, and malformed delegate outcomes", async () => {
    const ports = facade();
    const subject = createCodingToolFacade(ports);
    const body = requestBody({ action: "command", commandId: "test" });

    for (const outcome of [{ outcome: "blocked" }, { outcome: "denied" }, {}, null]) {
      ports.delegate.execute = vi.fn(() => Promise.resolve(outcome));
      await expect(subject.execute({ body, capability })).resolves.toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "failed" }],
      });
    }
  });

  // #3390 rubric: the coding model must observe the RED state (which check failed and why) before
  // it may claim a fix. `keiko_verification` is bound through the governed catalog in production
  // (catalogToolFacadeBridge.ts). A verifier that ran and reported failing tests is a completed
  // execution effect with a failed verification result, not a catalog dispatch failure. These tests
  // pin that the structured payload survives this file's catalog composition
  // (`executeCatalogRequest`'s `delegateState.threw` guard) all the way to the value returned to
  // the caller -- the same value `opencodeRuntimeComposition.ts` JSON-serializes as the HTTP 200
  // body the coding model's tool call receives -- and that a handler which never ran at all still
  // collapses to the pre-existing opaque marker.
  describe("catalog-bound verification failure delivery", () => {
    const catalogContext: CanonicalCatalogContext = {
      runId: "run-1",
      correlationId: "c".repeat(36),
      workspaceRoot: "/workspace",
      workspaceIdentity: "workspace-1",
      workspaceRevision: "d".repeat(64),
      authorityExpiresAt: "2030-01-01T00:00:00.000Z",
      now: 0,
    };

    function catalogBoundFacade(): {
      readonly subject: CodingToolFacade;
      readonly ports: MutableFacadePorts;
      readonly log: ReturnType<typeof createBufferedServerLogSink>;
    } {
      const ports = facade();
      const log = createBufferedServerLogSink();
      const bridge = createCanonicalCatalogFacadeBridge({
        authority: {
          admit: (): {
            readonly ok: true;
            readonly mutationGuard: { readonly check: () => boolean };
          } => ({ ok: true, mutationGuard: { check: () => true } }),
        },
        previewAuthority: () => ({ ok: true }),
        invocationRegistry: createCodingToolInvocationRegistry({ now: () => 0 }),
        context: () => catalogContext,
        elapsedNow: () => catalogContext.now,
        logPort: { primary: log, diagnostics: defaultServerDiagnosticSink },
        approvalAvailable: true,
      });
      return { subject: createCodingToolFacade(ports, { catalogBridge: bridge }), ports, log };
    }

    it("observes the actual canonical catalog delegate after admission without exposing the callback", async () => {
      const { subject, ports, log } = catalogBoundFacade();
      const onDelegateStarted = vi.fn();
      ports.delegate.execute = vi.fn(() => {
        expect(onDelegateStarted).toHaveBeenCalledTimes(1);
        return Promise.resolve({ outcome: "completed" });
      });
      const result = await subject.execute({
        body: requestBody({ action: "git", operation: "status" }),
        capability,
        onDelegateStarted,
      });
      expect(ports.delegate.execute).toHaveBeenCalledOnce();
      expect(log.events.some((event) => event.op === "tool-catalog.invocation-settled")).toBe(true);
      expect(JSON.stringify(result)).not.toContain("onDelegateStarted");
    });

    it("carries the structured failure payload through a red run instead of a bare dispatch fault", async () => {
      const { subject, ports, log } = catalogBoundFacade();
      const verificationFailure = {
        summary: "test failed; 1 structured failure location",
        locations: [
          {
            file: "ci/numerical-stability.test.js",
            line: 19,
            column: 5,
            message: "expected the stable average to remain finite",
          },
        ],
        truncated: false,
      };
      ports.delegate.execute = vi.fn(
        (
          _request: CodingToolActionRequest,
          _signal: AbortSignal | undefined,
          mutationGuard: CodingToolMutationGuard,
        ) => {
          expect(mutationGuard.check()).toBe(true);
          return Promise.resolve({
            outcome: "failed",
            reasonCode: "VERIFICATION_FAILED",
            verificationFailure,
          });
        },
      );

      const result = await subject.execute({
        body: requestBody({ action: "verification", verifierId: "test" }),
        capability,
      });

      expect(ports.delegate.execute).toHaveBeenCalledOnce();
      expect(result).toEqual({
        status: "failed",
        reasonCode: "VERIFICATION_FAILED",
        evidence: [{ kind: "governed-delegate", code: "VERIFICATION_FAILED" }],
        verificationFailure,
      });
      // The catalog records a completed execution effect and commits its budget. The failed test
      // result remains available to the model in the facade result above.
      expect(log.events.at(-1)).toMatchObject({
        op: "tool-catalog.invocation-settled",
        extra: { status: "completed", reason: "none" },
      });
    });

    it("keeps a handler that never ran the opaque failure marker, never a fabricated payload", async () => {
      const { subject, ports, log } = catalogBoundFacade();
      ports.delegate.execute = vi.fn(() => Promise.reject(new Error("workspace gone")));

      const result = await subject.execute({
        body: requestBody({ action: "verification", verifierId: "test" }),
        capability,
      });

      expect(result).toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "failed" }],
      });
      expect(log.events.at(-1)).toMatchObject({
        op: "tool-catalog.invocation-settled",
        extra: { status: "failed", reason: "handler-failed" },
      });
    });
  });
});

// #3579: a refused or skipped verification used to read as a failed one in the Workbench timeline,
// because the card knew only that the tool reported an error. The presentation names, in the
// contract's closed words, why the call the model received ended as it did.
// PERF-2: the generated tool shim states `truncated: false`, so the runtime never shortens a
// governed result. That holds only because the facade bounds the model-visible result itself, at
// 64 KiB: a repository search, a read, a discovery and a research page. Each oversized producer
// answer is bounded here with an honest marker, and stays valid JSON.
describe("the model-visible bound of a governed result (PERF-2)", () => {
  const BOUND = 64 * 1024;
  const hit = (index: number): Record<string, unknown> => ({
    path: `src/file-${String(index)}.ts`,
    startLine: 1,
    endLine: 2,
    snippet: "s".repeat(4_000),
    redacted: false,
    snippetTruncated: false,
  });

  interface Answered {
    readonly status: string;
    readonly search?: CodingRepositoryResult;
    readonly read?: { readonly text: string; readonly byteCount: number };
  }

  async function answerFor(
    body: Record<string, unknown>,
    delegated: Record<string, unknown>,
  ): Promise<Answered> {
    const ports = facade();
    ports.delegate.execute = vi.fn(() =>
      Promise.resolve({ outcome: "completed", evidence: [], ...delegated }),
    );
    const answer = await createCodingToolFacade(ports).execute({
      body: requestBody(body),
      capability,
    });
    return answer;
  }

  it("drops the trailing hits of an oversized search and says output-limit", async () => {
    const hits = Array.from({ length: 200 }, (_, index) => hit(index));
    const result = await answerFor(
      {
        action: "search",
        repositoryRequest: {
          kind: "search",
          mode: "literal",
          query: "needle",
          caseSensitive: false,
          includeGlobs: [],
          excludeGlobs: [],
          maxResults: 50,
        },
      },
      { search: { ...stubSearchResult, hits, truncationReasons: ["result-limit"] } },
    );
    const search = result.search;
    if (search?.ok !== true || search.kind !== "search") throw new Error("expected a search");
    expect(Buffer.byteLength(JSON.stringify(search))).toBeLessThanOrEqual(BOUND);
    expect(search.hits.length).toBeGreaterThan(0);
    expect(search.hits.length).toBeLessThan(hits.length);
    expect(search.truncationReasons).toEqual(["result-limit", "output-limit"]);
    expect(search.hits[0]).toEqual(hits[0]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("refuses a search that no number of hits makes fit", async () => {
    const result = await answerFor(
      {
        action: "search",
        repositoryRequest: {
          kind: "search",
          mode: "literal",
          query: "needle",
          caseSensitive: false,
          includeGlobs: [],
          excludeGlobs: [],
          maxResults: 50,
        },
      },
      {
        search: {
          ...stubSearchResult,
          hits: [],
          truncationReasons: [],
          diagnostics: { huge: "x".repeat(BOUND) },
        },
      },
    );
    expect(result.status).toBe("failed");
    expect(result).not.toHaveProperty("search");
  });

  it("cuts an oversized research page at the read bound, on a whole character", async () => {
    const text = "é".repeat(150_000);
    const result = await answerFor(
      { action: "egress", target: "https://example.test" },
      { read: { text } },
    );
    const { read } = result;
    if (read === undefined) throw new Error("expected a research page");
    expect(read.byteCount).toBeLessThanOrEqual(BOUND);
    expect(Buffer.byteLength(read.text)).toBe(read.byteCount);
    expect(text.startsWith(read.text)).toBe(true);
    expect(JSON.stringify(result).length).toBeLessThan(BOUND * 2);
  });

  it("refuses a repository read above the read bound instead of passing it on", async () => {
    const result = await answerFor(
      { action: "read", relativePath: "src/a.ts", startLine: 1, maxLines: 10 },
      { read: { text: "x".repeat(BOUND + 1), digest: "a".repeat(64), totalLines: 1 } },
    );
    expect(result).not.toHaveProperty("read");
  });
});

describe("CodingToolFacade verification presentation (#3579)", () => {
  async function presented(delegateOutcome: unknown): Promise<unknown> {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve(delegateOutcome));
    const result = await createCodingToolFacade(ports).execute({
      body: requestBody({ action: "verification", verifierId: "test" }),
      capability,
    });
    return codingToolVerificationPresentation(result);
  }

  it.each([
    ["WORKSPACE_TRUST_REQUIRED", "waiting-for-trust"],
    ["NO_RUNNABLE_STEPS", "no-runnable-steps"],
    ["VERIFICATION_NOT_RUN", "not-run"],
    ["VERIFICATION_FAILED", "failed-check"],
  ] as const)("presents the refusal %s as %s", async (reasonCode, verificationOutcome) => {
    await expect(presented({ outcome: "failed", reasonCode })).resolves.toEqual({
      verificationOutcome,
    });
  });

  function dependencyFailure(
    state: "refused" | "failed" | "timed-out",
    consumer: "host-shell" | "verification-steps" | undefined,
    refusalReason?:
      | "project-npm-config"
      | "install-scripts-required"
      | "package-manager-unsupported"
      | "lockfile-mismatch"
      | "installed-platform-foreign"
      | "unapproved-source",
  ): Record<string, unknown> {
    return {
      outcome: "failed",
      reasonCode: "VERIFICATION_FAILED",
      verificationFailure: {
        summary: dependencyBootstrapFailureSummary(state),
        locations: [],
        truncated: false,
        dependencies: {
          state,
          lockfile: "absent",
          exitCode: null,
          durationMs: 4,
          detail: "dependency installation did not complete",
          ...(refusalReason === undefined ? {} : { refusalReason }),
          ...(consumer === undefined ? {} : { consumer }),
        },
      },
    };
  }

  it.each([true, false])(
    "shows only a recognized Windows probe refusal for dependency setup (%s)",
    async (recognized) => {
      const detail = recognized
        ? "Windows execution isolation refused the step: the supervisor refused the launch (99)"
        : "private raw output";
      const result = await modelResult({
        outcome: "failed",
        reasonCode: "VERIFICATION_FAILED",
        verificationFailure: {
          summary: dependencyBootstrapFailureSummary("failed"),
          locations: [],
          truncated: false,
          dependencies: {
            state: "failed",
            lockfile: "absent",
            exitCode: null,
            durationMs: 1,
            detail,
          },
        },
      });
      const row = codingToolVerificationPresentation(result);
      expect(row.verificationOutcome).toBe("dependencies-unavailable");
      expect(row.errorText?.text).toBe(recognized ? detail : undefined);
      expect(result).toMatchObject({
        status: "failed",
        verificationFailure: { dependencies: { detail } },
      });
    },
  );

  // #4522: a refused or failed installation for the run's own shell fails the report, but no check
  // ran; the card says so. A red step keeps "failed-check", and a summary the facade withholds
  // claims nothing more.
  it.each([
    ["refused", "install-scripts-required"],
    ["refused", "installed-platform-foreign"],
    ["failed", undefined],
    ["timed-out", undefined],
  ] as const)(
    "presents a %s installation for the run's shell as dependencies-unavailable",
    async (state, refusalReason) => {
      await expect(
        presented(dependencyFailure(state, "host-shell", refusalReason)),
      ).resolves.toEqual({ verificationOutcome: "dependencies-unavailable" });
    },
  );

  // ADR-0043 D17 fails the report, but the verifier skipped the checks. The Workbench and
  // the Activity Log distinguish that cause from a test that actually ran and failed.
  it.each([
    ["refused", "verification-steps", "project-npm-config"],
    ["refused", undefined, "project-npm-config"],
    ["failed", "verification-steps", undefined],
    ["failed", undefined, undefined],
    ["timed-out", "verification-steps", undefined],
  ] as const)(
    "keeps the failed report and names the %s installation for %s (%s)",
    async (state, consumer, reason) => {
      const result = await modelResult(dependencyFailure(state, consumer, reason));
      expect(result).toMatchObject({
        status: "failed",
        reasonCode: "VERIFICATION_FAILED",
        verificationFailure: {
          summary: dependencyBootstrapFailureSummary(state),
          locations: [],
          dependencies: { state, ...(reason === undefined ? {} : { refusalReason: reason }) },
        },
      });
      expect(result).not.toHaveProperty("guidance");
      const { verificationOutcome } = codingToolVerificationPresentation(result);
      expect(verificationOutcome).toBe("dependencies-unavailable");
      const log = createBufferedServerLogSink();
      recordGovernedToolModelContent(log, "run-bootstrap", result, 4, verificationOutcome);
      expect(log.events[0]).toMatchObject({
        op: "coding-runtime.tool-result-rendered",
        correlationId: "run-bootstrap",
        extra: { resultStatus: "failed", verificationOutcome: "dependencies-unavailable" },
      });
      expect(JSON.stringify(log.events)).not.toContain("dependency installation");
    },
  );

  it.each([
    {
      locations: [{ file: "test.js", line: 12, column: 7, message: "assertion failed" }],
      truncated: false,
    },
    { locations: [], truncated: true },
  ])(
    "does not hide check diagnostics behind contradictory dependency metadata ($truncated)",
    async (diagnostics) => {
      const result = await modelResult({
        outcome: "failed",
        reasonCode: "VERIFICATION_FAILED",
        verificationFailure: {
          summary: dependencyBootstrapFailureSummary("refused"),
          dependencies: {
            state: "refused",
            lockfile: "absent",
            exitCode: null,
            durationMs: 0,
            refusalReason: "project-npm-config",
          },
          ...diagnostics,
        },
      });
      expect(result).toMatchObject({ status: "failed", verificationFailure: diagnostics });
      expect(codingToolVerificationPresentation(result)).toEqual({
        verificationOutcome: "failed-check",
      });
    },
  );

  // #4522 AC4: the model reads one fixed sentence per refusal of the installation for its shell,
  // and the general one for any other failure of it; the verifier's own installation adds none.
  async function modelResult(delegateOutcome: Record<string, unknown>): Promise<CodingToolResult> {
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.resolve(delegateOutcome));
    return createCodingToolFacade(ports, { toolProfile: "native" }).execute({
      body: requestBody({ action: "verification", verifierId: "test" }),
      capability,
    });
  }

  it.each([
    { toolProfile: "direct" },
    { toolProfile: "code-mode" },
    { toolProfile: "native", toolIsolation: "sandbox" },
    {},
  ] as const)(
    "withholds shell recovery from a shell-free profile %j despite host-shell metadata",
    async (options) => {
      const ports = facade();
      ports.delegate.execute = vi.fn(() =>
        Promise.resolve({
          ...dependencyFailure("refused", "host-shell", "unapproved-source"),
          shellDependencies: "installed",
        }),
      );
      const result = await createCodingToolFacade(ports, options).execute({
        body: requestBody({ action: "verification", verifierId: "test" }),
        capability,
      });

      expect(result).toMatchObject({ status: "failed", reasonCode: "VERIFICATION_FAILED" });
      expect(result).not.toHaveProperty("guidance");
      expect(codingToolVerificationPresentation(result)).toEqual({
        verificationOutcome: "dependencies-unavailable",
      });
    },
  );

  function expectEvidenceBasedReport(guidance: unknown): void {
    expect(guidance).not.toMatch(/the change is applied/iu);
    expect(guidance).toContain("Report only edits confirmed by tool results");
  }

  it.each([
    ["install-scripts-required", /names an install script/u],
    ["package-manager-unsupported", /belong to Yarn or pnpm/u],
    ["lockfile-mismatch", /lockfile no longer records what package\.json declares/u],
    ["installed-platform-foreign", /installed for another operating system.*installed again/u],
    // #4491: the person's own registry answers the shell through the relay, so the shell installs.
    [
      "unapproved-source",
      /install the dependencies there with the project's own command.*If that installation fails too, do not work around it/u,
    ],
  ] as const)(
    "tells the model why its shell's installation was refused: %s",
    async (reason, words) => {
      const result = await modelResult(dependencyFailure("refused", "host-shell", reason));
      expect(result).toMatchObject({ status: "failed", reasonCode: "VERIFICATION_FAILED" });
      const guidance = (result as { readonly guidance?: unknown }).guidance;
      expect(guidance).toMatch(words);
      expectEvidenceBasedReport(guidance);
      expect(guidance).toMatch(/Nothing was verified/u);
      expect(guidance).toMatch(/Do not retry keiko_verification unchanged/u);
    },
  );

  it("tells the model the general sentence for any other failure of its shell's installation", async () => {
    const result = await modelResult(dependencyFailure("timed-out", "host-shell"));
    const guidance = (result as { readonly guidance?: unknown }).guidance;
    expectEvidenceBasedReport(guidance);
    expect(guidance).toMatch(
      /could not install this project's dependencies, so nothing was verified/u,
    );
  });

  it.each([["verification-steps"], [undefined]] as const)(
    "adds no sentence to the verifier's own failed installation (consumer %s)",
    async (consumer) => {
      const result = await modelResult(dependencyFailure("failed", consumer));
      expect(result).toMatchObject({ status: "failed", reasonCode: "VERIFICATION_FAILED" });
      expect(result).not.toHaveProperty("guidance");
    },
  );

  it("keeps failed-check for a red step and for a dependency summary it withholds", async () => {
    await expect(
      presented({
        outcome: "failed",
        reasonCode: "VERIFICATION_FAILED",
        verificationFailure: {
          summary: "test failed; 0 structured failure locations",
          locations: [],
          truncated: false,
        },
      }),
    ).resolves.toEqual({ verificationOutcome: "failed-check" });
    await expect(
      presented({
        outcome: "failed",
        reasonCode: "VERIFICATION_FAILED",
        verificationFailure: {
          summary: "dependency installation refused; no verification step ran",
          locations: [],
          truncated: false,
          dependencies: { state: "refused", lockfile: "absent", consumer: "elsewhere" },
        },
      }),
    ).resolves.toEqual({ verificationOutcome: "failed-check" });
  });

  it("presents a completed verification as passed, with or without commit proof", async () => {
    const passed = { status: "passed", completed: ["test", "lint"] };
    await expect(presented({ outcome: "completed", verification: passed })).resolves.toEqual({
      verificationOutcome: "passed",
    });
    await expect(
      presented({
        outcome: "completed",
        verification: {
          ...passed,
          commit: {
            commitProof: "unavailable",
            reasonCode: "candidate-drift",
            nextAction: "verify-again",
          },
        },
      }),
    ).resolves.toEqual({ verificationOutcome: "passed" });
  });

  it.each([
    ["VERIFICATION_RUNNER_UNAVAILABLE", "runner-unavailable"],
    ["PROJECT_NOT_FOUND", "runner-refused"],
    ["verification-verifier-unsupported", "runner-refused"],
    ["verification-plan-changed", "runner-refused"],
  ] as const)(
    "distinguishes %s as %s without claiming a check ran",
    async (reasonCode, verificationOutcome) => {
      await expect(presented({ outcome: "failed", reasonCode })).resolves.toEqual({
        verificationOutcome,
      });
    },
  );

  // A timeout, a resource ceiling and a bare failure claim no more
  // than the card's generic failure; an unknown code and every non-failed status present nothing.
  it.each([
    { outcome: "failed", reasonCode: "verification-authority-revoked" },
    { outcome: "failed", reasonCode: "VERIFICATION_TIMED_OUT" },
    { outcome: "failed", reasonCode: "VERIFICATION_RESOURCE_EXCEEDED" },
    { outcome: "failed", reasonCode: "verification-command-denied" },
    { outcome: "failed", reasonCode: "RAW_PROVIDER_SENTINEL" },
    { outcome: "failed" },
  ])("presents no outcome for %j", async (delegateOutcome) => {
    await expect(presented(delegateOutcome)).resolves.toEqual({});
  });

  it("presents no outcome for a completed result that carries no verification", () => {
    expect(
      codingToolVerificationPresentation({
        status: "completed",
        evidence: [{ kind: "governed-delegate", code: "completed" }],
      }),
    ).toEqual({});
    for (const status of ["denied", "cancelled", "timeout", "busy"] as const) {
      expect(codingToolVerificationPresentation({ status, evidence: [] })).toEqual({});
    }
  });
});

// Lab T37 (2026-11-07, #4271): the facade answers a refused Git step as a completed call that
// carries the refusal, so the Workbench card read "Succeeded" for a commit that never happened. The
// presentation names, in the contract's closed words, how the step the model received really ended.
describe("CodingToolFacade Git presentation (#4271)", () => {
  const completedWith = (
    field: "verifiedCommit" | "draftDelivery" | "git",
    value: unknown,
  ): CodingToolResult =>
    ({
      status: "completed",
      evidence: [{ kind: "governed-delegate", code: "completed" }],
      [field]: value,
    }) as unknown as CodingToolResult;

  it.each([
    ["succeeded", "completed", "completed"],
    ["approval-required", "approval-required", "waiting-for-approval"],
    ["blocked", "policy-block", "blocked"],
    ["blocked", "message-policy", "blocked"],
    ["verification-failed", "verification-failed", "verification-failed"],
    ["verification-failed", "verification-missing", "verification-missing"],
    ["verification-failed", "candidate-not-staged", "not-staged"],
    ["blocked", "buffers-dirty", "unsaved-changes"],
    ["drift", "verification-stale", "changed"],
    ["failed", "execution-failed", "not-done"],
    ["recovery-required", "execution-uncertain", "not-done"],
  ] as const)("presents a commit answered %s/%s as %s", (status, reason, gitOutcome) => {
    expect(codingToolGitPresentation(completedWith("verifiedCommit", { status, reason }))).toEqual({
      gitOutcome,
    });
  });

  // Lab U-48: a commit refused on a protected branch read only the generic policy sentence.
  it("names a commit refused on a protected branch, and keeps other policy blocks generic", () => {
    const blocked = (blockReason: string): CodingToolResult =>
      completedWith("verifiedCommit", {
        status: "blocked",
        reason: "policy-block",
        blockReason,
      });
    expect(codingToolGitPresentation(blocked("protected-branch"))).toEqual({
      gitOutcome: "commit-protected-branch",
    });
    expect(codingToolGitPresentation(blocked("policy-forbidden"))).toEqual({
      gitOutcome: "blocked",
    });
  });

  it.each([
    [{ kind: "stage", status: "succeeded", reason: "none" }, "completed"],
    [{ kind: "stage", status: "blocked", reason: "scope-denied" }, "blocked"],
    [{ kind: "unstage", status: "drift", reason: "candidate-drift" }, "changed"],
    [
      { kind: "stage", status: "approval-required", reason: "approval-required" },
      "waiting-for-approval",
    ],
    [{ kind: "stage", status: "failed", reason: "execution-failed" }, "not-done"],
    [{ kind: "branch", status: "succeeded", reason: "none" }, "completed"],
    [{ kind: "branch", status: "blocked", reason: "invalid-name" }, "branch-invalid-name"],
    [{ kind: "branch", status: "blocked", reason: "protected-name" }, "branch-protected-name"],
    [{ kind: "branch", status: "blocked", reason: "branch-exists" }, "branch-exists"],
    [{ kind: "branch", status: "blocked", reason: "not-on-base" }, "branch-not-on-base"],
    [
      { kind: "branch", status: "blocked", reason: "not-local-checkout" },
      "branch-not-local-checkout",
    ],
    [
      { kind: "branch", status: "blocked", reason: "executable-filters" },
      "branch-executable-filters",
    ],
    [{ kind: "branch", status: "blocked", reason: "preflight-block" }, "branch-preflight"],
    [{ kind: "branch", status: "blocked", reason: "authority-denied" }, "blocked"],
    [{ kind: "branch", status: "blocked", reason: "policy-block" }, "blocked"],
    [{ kind: "branch", status: "failed", reason: "rebind-failed" }, "not-done"],
    [{ kind: "fetch", status: "succeeded" }, "completed"],
    [{ kind: "pull", status: "up-to-date" }, "completed"],
    [{ kind: "pull", status: "not-fast-forward" }, "not-done"],
    [{ kind: "fetch", status: "auth-failed" }, "not-done"],
  ] as const)("presents the Git result %j as %s", (git, gitOutcome) => {
    // The index steps also name which direction they took; every other kind presents its outcome only.
    const action = git.kind === "stage" || git.kind === "unstage" ? { gitAction: git.kind } : {};
    expect(codingToolGitPresentation(completedWith("git", git))).toEqual({ gitOutcome, ...action });
  });

  // Lab 2026-11-27 (Full access): the policy authorized the commit proposal, no decision was ever
  // asked, and the card still read "Waiting for approval". A proposal answered ready needs none.
  it("presents a commit proposal answered ready as prepared, never as waiting for a decision", () => {
    const proposal = { status: "approval-required", reason: "approval-required" };
    expect(
      codingToolGitPresentation({
        ...completedWith("verifiedCommit", proposal),
        approvalDisposition: "ready",
      } as CodingToolResult),
    ).toEqual({ gitOutcome: "prepared" });
    expect(codingToolGitPresentation(completedWith("verifiedCommit", proposal))).toEqual({
      gitOutcome: "waiting-for-approval",
    });
  });

  // Real Windows, 2026-12-22: a refused push read "Succeeded", so a person took it for done.
  it.each([
    ["pushed", "completed", "completed"],
    ["draft-created", "completed", "completed"],
    ["push-proposed", "approval-required", "waiting-for-approval"],
    ["recovery-required", "authority-denied", "blocked"],
    ["recovery-required", "approval-invalid", "not-done"],
    ["recovery-required", "preflight-failed", "not-done"],
    ["recovery-required", "remote-drift", "changed"],
    ["recovery-required", "issue-drift", "changed"],
    ["recovery-required", "payload-changed", "changed"],
    ["recovery-required", "github-access-required", "not-done"],
    ["recovery-required", "provider-failed", "not-done"],
    ["pushing", "in-flight", "not-done"],
  ] as const)("presents a delivery recorded %s/%s as %s", (phase, reason, gitOutcome) => {
    const recorded = { status: "recorded", record: { phase, reason } };
    expect(codingToolGitPresentation(completedWith("draftDelivery", recorded))).toEqual({
      gitOutcome,
    });
  });

  // One record serves both steps, so the step asked for decides what its phase means.
  it.each([
    ["push", "pushed", "completed", "completed"],
    ["push", "pr-proposed", "approval-required", "completed"],
    ["push", "recovery-required", "remote-drift", "changed"],
    ["pull-request", "pushed", "completed", "not-done"],
    ["pull-request", "pr-proposed", "approval-required", "waiting-for-approval"],
    ["pull-request", "draft-created", "completed", "completed"],
  ] as const)("presents a %s answered %s/%s as %s", (intent, phase, reason, gitOutcome) => {
    const recorded = { status: "recorded", record: { phase, reason } };
    expect(codingToolGitPresentation(completedWith("draftDelivery", recorded), intent)).toEqual({
      gitOutcome,
    });
  });

  it("presents a push proposal answered ready as prepared, and an unrecorded delivery as not done", () => {
    const proposal = {
      status: "recorded",
      record: { phase: "push-proposed", reason: "approval-required" },
    };
    expect(
      codingToolGitPresentation({
        ...completedWith("draftDelivery", proposal),
        approvalDisposition: "ready",
      } as CodingToolResult),
    ).toEqual({ gitOutcome: "prepared" });
    expect(
      codingToolGitPresentation(completedWith("draftDelivery", { status: "unavailable" })),
    ).toEqual({ gitOutcome: "not-done" });
  });

  // U-49: stage and unstage share the `keiko_git_stage` tool name, so the row learns which one it
  // was from the result's own kind; a proposal answered ready carries no outcome, only its action.
  it.each([
    [{ kind: "unstage", status: "ready", reason: "none" }, { gitAction: "unstage" }],
    [{ kind: "stage", status: "ready", reason: "none" }, { gitAction: "stage" }],
    [
      { kind: "unstage", status: "succeeded", reason: "none" },
      { gitOutcome: "completed", gitAction: "unstage" },
    ],
    [{ kind: "branch", status: "succeeded", reason: "none" }, { gitOutcome: "completed" }],
  ] as const)("presents the index step %j as %j", (git, presentation) => {
    expect(codingToolGitPresentation(completedWith("git", git))).toEqual(presentation);
  });

  // A Git proposal and the execute that redeems it carry one opaque reference, so the Workbench
  // names the proposal an execute carried out instead of guessing from order.
  it("gives a proposal and its execute the same opaque reference, and none to a call naming no proposal", () => {
    const proposal = codingToolGitProposalPresentation(
      { action: "git", operation: "stage", phase: "propose", paths: ["a.ts"] } as never,
      completedWith("git", {
        kind: "stage",
        proposalId: "stage-7",
        status: "ready",
        reason: "none",
      }),
    );
    const execute = codingToolGitProposalPresentation(
      { action: "git", operation: "stage", phase: "execute", proposalId: "stage-7" } as never,
      { status: "denied", evidence: [] } as never,
    );
    expect(proposal.gitProposalRef).toMatch(/^[0-9a-f]{16}$/u);
    expect(execute).toEqual(proposal);
    const other = codingToolGitProposalPresentation(
      { action: "git", operation: "stage", phase: "execute", proposalId: "stage-8" } as never,
      { status: "denied", evidence: [] } as never,
    );
    expect(other.gitProposalRef).not.toBe(proposal.gitProposalRef);
    expect(JSON.stringify(proposal)).not.toContain("stage-7");
    expect(
      codingToolGitProposalPresentation(
        { action: "git", operation: "status" } as never,
        completedWith("git", { kind: "fetch", status: "succeeded" }),
      ),
    ).toEqual({});
  });

  it("fails closed to not done for a Git or commit status it does not know", () => {
    expect(
      codingToolGitPresentation(completedWith("git", { kind: "stage", status: "unexpected" })),
    ).toEqual({ gitOutcome: "not-done", gitAction: "stage" });
    expect(
      codingToolGitPresentation(
        completedWith("verifiedCommit", { status: "unexpected", reason: "unexpected" }),
      ),
    ).toEqual({ gitOutcome: "not-done" });
  });

  it("presents no outcome for reads, an unprepared proposal, other results and other statuses", () => {
    expect(codingToolGitPresentation(completedWith("git", { kind: "status" }))).toEqual({});
    expect(codingToolGitPresentation(completedWith("git", { kind: "diff" }))).toEqual({});
    expect(
      codingToolGitPresentation(
        completedWith("git", { kind: "stage", status: "ready", reason: "none" }),
      ),
    ).toEqual({ gitAction: "stage" });
    expect(
      codingToolGitPresentation({
        status: "completed",
        evidence: [],
        verification: {},
      } as unknown as CodingToolResult),
    ).toEqual({});
    for (const status of ["failed", "denied", "cancelled", "timeout", "busy"] as const) {
      expect(codingToolGitPresentation({ status, evidence: [] })).toEqual({});
    }
  });
});

// F5 (#3873, live Gemma qualification): a run whose edits were refused NO_ACTIVE_SESSION eleven
// times was never stopped, because nothing above the edit port saw the refusals. The facade tells
// the run's orchestration each applied or refused edit, as the model received it, so the run can
// bound consecutive refusals; everything else it answers stays unobserved.
describe("CodingToolFacade edit outcome observation (F5, #3873)", () => {
  function observedFacade(
    delegateOutcome: unknown,
    admitted = true,
  ): { readonly subject: CodingToolFacade; readonly outcomes: CodingToolEditOutcome[] } {
    const ports = facade(admitted);
    ports.delegate.execute = vi.fn(() => Promise.resolve(delegateOutcome));
    const outcomes: CodingToolEditOutcome[] = [];
    const subject = createCodingToolFacade(ports, {
      observeEditOutcome: (outcome) => void outcomes.push(outcome),
    });
    return { subject, outcomes };
  }

  it("reports a refused edit under the closed code the model received", async () => {
    const { subject, outcomes } = observedFacade({
      outcome: "failed",
      reasonCode: "NO_ACTIVE_SESSION",
      message: "no Coding Workbench is connected for this workspace; keep the Workbench open",
    });

    await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

    expect(outcomes).toEqual([{ kind: "refused", reasonCode: "NO_ACTIVE_SESSION" }]);
  });

  it("reports an applied edit", async () => {
    const { subject, outcomes } = observedFacade({ outcome: "completed" });

    await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

    // The applied outcome now also carries the paths the edit changed (in memory, for the
    // documentation-only decision); the closed kind is unchanged.
    expect(outcomes).toEqual([{ kind: "applied", changedPaths: ["src/file.ts"] }]);
  });

  // #4491: a replacement edit names renames and deletions beside its files; every touched path is
  // handed to the run's ledger, so a code change can never hide behind a documentation file.
  it("reports every path of a replacement edit: files, deletions and both sides of a rename", async () => {
    const { subject, outcomes } = observedFacade({ outcome: "completed" });
    const replacement = {
      edits: [{ file: "README.md", oldString: "a", newString: "b" }],
      deletions: ["old/Removed.java"],
      renames: [{ from: "src/Old.ts", to: "src/New.ts" }],
      files: [
        { file: "README.md", expectedContentHash: "a".repeat(64) },
        { file: "old/Removed.java", expectedContentHash: "b".repeat(64) },
      ],
    };

    await subject.execute({
      body: requestBody({ action: "edit", changeset: replacement }),
      capability,
    });

    expect(outcomes).toEqual([
      {
        kind: "applied",
        changedPaths: ["README.md", "old/Removed.java", "src/Old.ts", "src/New.ts"],
      },
    ]);
  });

  it("never reports a path with a refused edit", async () => {
    const { subject, outcomes } = observedFacade({
      outcome: "failed",
      reasonCode: "NO_ACTIVE_SESSION",
    });

    await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

    expect(JSON.stringify(outcomes)).not.toContain("src/file.ts");
  });

  it("reports the exposed reason of a CI observation refusal", async () => {
    const { subject, outcomes } = observedFacade({
      outcome: "failed",
      reasonCode: "ci-observation-required",
    });

    await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

    expect(outcomes).toEqual([{ kind: "refused", reasonCode: "ci-observation-required" }]);
  });

  it("reports a refusal whose code the facade withheld as UNCLASSIFIED, never the raw code", async () => {
    const { subject, outcomes } = observedFacade({
      outcome: "failed",
      reasonCode: "SENTINEL_UNVETTED_CODE",
    });

    await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

    expect(outcomes).toEqual([{ kind: "refused", reasonCode: "UNCLASSIFIED" }]);
    expect(JSON.stringify(outcomes)).not.toContain("SENTINEL_");
  });

  it("does not report a human decision, a refused admission or a call that is not an edit", async () => {
    const declined = observedFacade({ outcome: "failed", reasonCode: "CHANGE_REJECTED" });
    await declined.subject.execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });
    const unadmitted = observedFacade(
      { outcome: "failed", reasonCode: "NO_ACTIVE_SESSION" },
      false,
    );
    await unadmitted.subject.execute({
      body: requestBody({ action: "edit", changeset }),
      capability,
    });
    const read = observedFacade({ outcome: "failed", reasonCode: "workspace-read-denied" });
    await read.subject.execute({
      body: requestBody({ action: "read", relativePath: "src/file.ts" }),
      capability,
    });

    expect([...declined.outcomes, ...unadmitted.outcomes, ...read.outcomes]).toEqual([]);
  });

  it("reports an edit the catalog bridge answered", async () => {
    const outcomes: CodingToolEditOutcome[] = [];
    const subject = createCodingToolFacade(facade(), {
      catalogBridge: {
        covers: () => true,
        recordUnbound: vi.fn(),
        execute: () => Promise.resolve({ status: "failed", evidence: [] }),
      },
      observeEditOutcome: (outcome) => void outcomes.push(outcome),
    });

    await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

    expect(outcomes).toEqual([{ kind: "refused", reasonCode: "UNCLASSIFIED" }]);
  });

  // #3873 review (PR #3876): `EDIT_PREPARE_FAILED` covers causes the model can repair (an invalid
  // changeset) and causes it cannot (a governed read of a denied or non-text file, a lost
  // workspace). The code alone cannot tell them apart, so the outcome carries the closed words the
  // edit port gave the refusal, which the run's refusal bound classifies by.
  describe("the cause of an EDIT_PREPARE_FAILED refusal", () => {
    const unreadable = {
      outcome: "failed",
      reasonCode: "EDIT_PREPARE_FAILED",
      message: "src/private-notes.txt is not a UTF-8 text file; leave it in place and report it.",
      prepareCause: "replacement-read-failed",
      readReason: "not-text",
    };

    it.each(["src/deep/AFFECTED_FILE.ts", "../escape.ts", "/private/file.ts", ".env"])(
      "projects only a safe authoritative refusal path and keeps it out of evidence: %s",
      async (affectedRelativePath) => {
        const { subject, outcomes } = observedFacade({ ...unreadable, affectedRelativePath });
        const result = await subject.execute({
          body: requestBody({ action: "edit", changeset }),
          capability,
        });
        expect(codingToolEditPresentation(result)).toEqual({
          refusalReason: "EDIT_PREPARE_FAILED",
          failureOrigin: "keiko-refused",
          editPrepareCause: "replacement-read-failed",
          editReadReason: "not-text",
          ...(affectedRelativePath === "src/deep/AFFECTED_FILE.ts" ? { affectedRelativePath } : {}),
        });
        expect(JSON.stringify(result)).not.toContain(affectedRelativePath);
        expect(JSON.stringify(outcomes)).not.toContain(affectedRelativePath);
      },
    );

    it("keeps unknown refusals and a path without an authoritative read absent", async () => {
      expect(
        codingToolEditPresentation({
          status: "failed",
          evidence: [],
          reasonCode: "RAW_PROVIDER_SENTINEL",
        }),
      ).toEqual({});
      const { subject } = observedFacade({
        ...unreadable,
        prepareCause: "guard-denied",
        affectedRelativePath: "src/UNPROVEN_CULPRIT.ts",
      });
      const result = await subject.execute({
        body: requestBody({ action: "edit", changeset }),
        capability,
      });
      expect(codingToolEditPresentation(result)).toEqual({
        refusalReason: "EDIT_PREPARE_FAILED",
        failureOrigin: "keiko-refused",
        editPrepareCause: "guard-denied",
      });
    });

    it.each([
      ["workspace-access-lost", "Workspace access was lost"],
      ["binding-unavailable", "could not verify the edit belongs to this run"],
      ["editor-context-unavailable", "could not verify the edit belongs to this run"],
      ["lease-unavailable", "could not obtain write permission"],
    ] as const)(
      "distinguishes %s in the presentation and fixed instructions",
      async (prepareCause, words) => {
        const { subject } = observedFacade({
          outcome: "failed",
          reasonCode: "EDIT_PREPARE_FAILED",
          message: "PRIVATE_error",
          prepareCause,
        });
        const result = await subject.execute({
          body: requestBody({ action: "edit", changeset }),
          capability,
        });
        expect(codingToolEditPresentation(result)).toEqual({
          refusalReason: "EDIT_PREPARE_FAILED",
          editPrepareCause: prepareCause,
          failureOrigin: "keiko-refused",
        });
        expect(result).toHaveProperty("guidance", expect.stringContaining(words));
        expect(JSON.stringify(result)).not.toContain("PRIVATE_");
      },
    );

    it("reports the closed prepare cause and read reason beside the code", async () => {
      const { subject, outcomes } = observedFacade(unreadable);

      await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

      expect(outcomes).toEqual([
        {
          kind: "refused",
          reasonCode: "EDIT_PREPARE_FAILED",
          prepareCause: "replacement-read-failed",
          readReason: "not-text",
        },
      ]);
    });

    it("reports a cause without a read reason for a refusal that read nothing", async () => {
      const { subject, outcomes } = observedFacade({
        outcome: "failed",
        reasonCode: "EDIT_PREPARE_FAILED",
        prepareCause: "guard-denied",
      });

      await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

      expect(outcomes).toEqual([
        { kind: "refused", reasonCode: "EDIT_PREPARE_FAILED", prepareCause: "guard-denied" },
      ]);
    });

    it("never hands the model the cause, the read reason or the port's message", async () => {
      const { subject } = observedFacade(unreadable);

      const result = await subject.execute({
        body: requestBody({ action: "edit", changeset }),
        capability,
      });

      expect(result).toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "EDIT_PREPARE_FAILED" }],
        guidance: "The file is not UTF-8 text. Leave it unchanged and report the failed read.",
      });
      const wire = JSON.stringify(result);
      expect(wire).not.toContain("replacement-read-failed");
      expect(wire).not.toContain("not-text");
      expect(wire).not.toContain("private-notes");
    });

    it("drops a word outside the closed vocabularies, never echoing it", async () => {
      const { subject, outcomes } = observedFacade({
        outcome: "failed",
        reasonCode: "EDIT_PREPARE_FAILED",
        prepareCause: "SENTINEL_UNVETTED_CAUSE",
        readReason: "SENTINEL_UNVETTED_READ",
      });

      await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

      expect(outcomes).toEqual([{ kind: "refused", reasonCode: "EDIT_PREPARE_FAILED" }]);
      expect(JSON.stringify(outcomes)).not.toContain("SENTINEL_");
    });

    it("attaches a cause to no refusal but EDIT_PREPARE_FAILED", async () => {
      const { subject, outcomes } = observedFacade({
        outcome: "failed",
        reasonCode: "INVALID_EDITS",
        prepareCause: "guard-denied",
        readReason: "denied",
      });

      await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

      expect(outcomes).toEqual([{ kind: "refused", reasonCode: "INVALID_EDITS" }]);
    });

    it("reports it for the staged edit production answers, whose binding it needs", async () => {
      const outcomes: CodingToolEditOutcome[] = [];
      const ports = facade();
      ports.authority.admit = vi.fn((): ReturnType<CodingToolAuthorityPort["admit"]> => ({
        ok: true as const,
        mutationGuard: { check: (): true => true },
        binding: {
          runId: "run-1",
          envelopeDigest: "e".repeat(64),
          ...projectRuntimeWorkspace({
            workspaceId: privateWorkspaceId("workspace-1"),
            workspaceRoot: "fixture-root",
          }),
          expiresAt: "2030-01-01T00:00:00.000Z",
        },
      }));
      ports.delegate.execute = vi.fn(() => Promise.resolve(unreadable));
      const subject = createCodingToolFacade(ports, {
        invocationRegistry: createCodingToolInvocationRegistry({ now: () => 0 }),
        requireInvocationRegistryForEdits: true,
        observeEditOutcome: (outcome) => void outcomes.push(outcome),
      });

      await subject.execute({ body: requestBody({ action: "edit", changeset }), capability });

      expect(outcomes).toEqual([
        {
          kind: "refused",
          reasonCode: "EDIT_PREPARE_FAILED",
          prepareCause: "replacement-read-failed",
          readReason: "not-text",
        },
      ]);
    });

    it("reports it for an edit the real catalog bridge answered", async () => {
      const outcomes: CodingToolEditOutcome[] = [];
      const logPort = createBufferedServerLogSink();
      const catalogContext: CanonicalCatalogContext = {
        runId: "run-1",
        correlationId: "c".repeat(36),
        workspaceRoot: "/workspace",
        workspaceIdentity: "workspace-1",
        workspaceRevision: "d".repeat(64),
        authorityExpiresAt: "2030-01-01T00:00:00.000Z",
        now: 0,
      };
      const bridge = createCanonicalCatalogFacadeBridge({
        authority: {
          admit: (): {
            readonly ok: true;
            readonly mutationGuard: { readonly check: () => boolean };
          } => ({ ok: true, mutationGuard: { check: () => true } }),
        },
        previewAuthority: () => ({ ok: true }),
        invocationRegistry: createCodingToolInvocationRegistry({ now: () => 0 }),
        context: () => catalogContext,
        elapsedNow: () => catalogContext.now,
        logPort: {
          primary: logPort,
          diagnostics: defaultServerDiagnosticSink,
        },
        approvalAvailable: true,
      });
      const ports = facade();
      ports.delegate.execute = vi.fn(() => Promise.resolve(unreadable));
      const subject = createCodingToolFacade(ports, {
        catalogBridge: bridge,
        observeEditOutcome: (outcome) => void outcomes.push(outcome),
      });

      // The catalog's own edit form: exact replacements, as the model sends them.
      const result = await subject.execute({
        body: requestBody({
          action: "edit",
          changeset: {
            edits: [{ file: "src/file.ts", oldString: "old", newString: "new", replaceAll: false }],
            deletions: [],
            renames: [],
            files: [{ file: "src/file.ts", expectedContentHash: "a".repeat(64) }],
            selectedFiles: ["src/file.ts"],
          },
        }),
        capability,
      });

      expect(logPort.events.at(-1)).toMatchObject({ op: "tool-catalog.invocation-settled" });
      expect(ports.delegate.execute).toHaveBeenCalledOnce();
      expect(result).toEqual({
        status: "failed",
        evidence: [{ kind: "governed-delegate", code: "EDIT_PREPARE_FAILED" }],
        guidance: "The file is not UTF-8 text. Leave it unchanged and report the failed read.",
      });
      expect(outcomes).toEqual([
        {
          kind: "refused",
          reasonCode: "EDIT_PREPARE_FAILED",
          prepareCause: "replacement-read-failed",
          readReason: "not-text",
        },
      ]);
    });
  });
});

describe("server-owned admitted delegate observation", () => {
  it("observes a plain delegate only after genuine authority and guard admission", async () => {
    const ports = facade();
    const onDelegateStarted = vi.fn();
    ports.delegate.execute = vi.fn(() => {
      expect(onDelegateStarted).toHaveBeenCalledTimes(1);
      return Promise.resolve({ outcome: "completed" });
    });
    const input = {
      body: requestBody({ action: "command", commandId: "test" }),
      capability,
      onDelegateStarted,
    };
    await expect(createCodingToolFacade(ports).execute(input)).resolves.toMatchObject({
      status: "completed",
    });
    expect(onDelegateStarted).toHaveBeenCalledTimes(1);
    onDelegateStarted.mockClear();
    await createCodingToolFacade(facade(false)).execute(input);
    expect(onDelegateStarted).not.toHaveBeenCalled();
  });
});

it("never emits an admitted delegate observation for revoked guards, cancellation or a wire field", async () => {
  const onDelegateStarted = vi.fn();
  const ports = facade();
  ports.authority.admit = vi.fn((): ReturnType<CodingToolAuthorityPort["admit"]> => ({
    ok: true,
    mutationGuard: { check: () => false },
  }));
  const input = {
    body: requestBody({ action: "command", commandId: "test" }),
    capability,
    onDelegateStarted,
  };
  const cancelled = facade();
  const wire = facade();
  await createCodingToolFacade(ports).execute(input);
  await createCodingToolFacade(cancelled).execute({ ...input, signal: AbortSignal.abort() });
  await createCodingToolFacade(wire).execute({
    ...input,
    body: requestBody({ action: "command", commandId: "test", onDelegateStarted: true }),
  });
  expect(onDelegateStarted).not.toHaveBeenCalled();
  for (const subject of [ports, cancelled, wire])
    expect(subject.delegate.execute).not.toHaveBeenCalled();
});

it("observes a claimed edit once while real in-flight duplicates and replay never execute again", async () => {
  const registry = createCodingToolInvocationRegistry({ now: () => 0 });
  const ports = facade();
  ports.authority.admit = vi.fn((): ReturnType<CodingToolAuthorityPort["admit"]> => ({
    ok: true,
    binding: {
      runId: "run-1",
      envelopeDigest: "a".repeat(64),
      ...projectRuntimeWorkspace({
        workspaceId: privateWorkspaceId("workspace"),
        workspaceRoot: "fixture-root",
      }),
      expiresAt: "2030-01-01T00:00:00.000Z",
    },
    mutationGuard: { check: () => true },
  }));
  let resolve!: (result: unknown) => void;
  ports.delegate.execute = vi.fn(
    () =>
      new Promise((accept) => {
        resolve = accept;
      }),
  );
  const onDelegateStarted = vi.fn();
  const subject = createCodingToolFacade(ports, {
    invocationRegistry: registry,
    requireInvocationRegistryForEdits: true,
  });
  const input = { body: requestBody({ action: "edit", changeset }), capability, onDelegateStarted };
  try {
    const running = subject.execute(input);
    await Promise.resolve();
    expect(onDelegateStarted).toHaveBeenCalledTimes(1);
    expect((await subject.execute(input)).status).toBe("denied");
    resolve({ outcome: "completed" });
    expect((await running).status).toBe("completed");
    expect((await subject.execute(input)).status).toBe("denied");
    expect(onDelegateStarted).toHaveBeenCalledTimes(1);
    expect(ports.delegate.execute).toHaveBeenCalledTimes(1);
  } finally {
    registry.dispose();
  }
});

it("keeps an observer technical failure outside the delegate catch and never executes", async () => {
  const ports = facade();
  const failure = new TypeError("private-observer-failure");
  await expect(
    createCodingToolFacade(ports).execute({
      body: requestBody({ action: "command", commandId: "test" }),
      capability,
      onDelegateStarted: (): never => {
        throw failure;
      },
    }),
  ).rejects.toBe(failure);
  expect(ports.delegate.execute).not.toHaveBeenCalled();
});

// Audit 2026-11-06 finding 12: a handler that threw was answered `failed` with no trace.
describe("a governed handler that throws", () => {
  class HandlerBoom extends Error {}
  const DISCARDED = "HANDLER_SECRET_CANARY";

  function recorder(): { records: ServerDiagnosticRecord[]; sink: ServerDiagnosticSink } {
    const records: ServerDiagnosticRecord[] = [];
    return {
      records,
      sink: {
        record: (record: ServerDiagnosticRecord): void => {
          records.push(record);
        },
      },
    };
  }

  function expectRecorded(records: readonly ServerDiagnosticRecord[]): void {
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      correlationId: "tool-call_throw",
      operation: "coding-runtime.tool-bridge",
      source: "coding-tool-facade.handler",
      errorClass: "HandlerBoom",
      message: "tool-facade-failed",
    });
    expect(JSON.stringify(records)).not.toContain(DISCARDED);
  }

  it("records a plain action failure under the call's correlation and still answers failed", async () => {
    const { records, sink } = recorder();
    const ports = facade();
    ports.delegate.execute = vi.fn(() => Promise.reject(new HandlerBoom(DISCARDED)));
    const subject = createCodingToolFacade(ports, { diagnostics: sink });

    await expect(
      subject.execute({
        body: JSON.stringify({
          action: "read",
          relativePath: "src/example.ts",
          actionId: "tool:call_throw",
          idempotencyKey: "idempotency-throw",
        }),
        capability,
      }),
    ).resolves.toMatchObject({ status: "failed" });
    expectRecorded(records);
  });

  // Audit 2026-11-06 (#4271): a handler that threw because its caller went away was recorded as a
  // failure and answered failed; a real failure that raced the abort must still be recorded.
  async function abortedRead(
    thrown: (reason: Error) => Error,
  ): Promise<{ readonly status: unknown; readonly records: ServerDiagnosticRecord[] }> {
    const { records, sink } = recorder();
    const ports = facade();
    const controller = new AbortController();
    ports.delegate.execute = vi.fn(() => {
      controller.abort();
      // An abort without a reason carries the platform's AbortError, an Error.
      return Promise.reject(thrown(controller.signal.reason as Error));
    });
    const result = await createCodingToolFacade(ports, { diagnostics: sink }).execute({
      body: JSON.stringify({
        action: "read",
        relativePath: "src/example.ts",
        actionId: "tool:call_throw",
        idempotencyKey: "idempotency-throw",
      }),
      capability,
      signal: controller.signal,
    });
    return { status: result.status, records };
  }

  it("answers cancelled, and records no failure, when the handler threw its caller's abort", async () => {
    const own = await abortedRead((reason) => reason);
    expect(own).toEqual({ status: "cancelled", records: [] });
    const named = await abortedRead(() => new DOMException("aborted", "AbortError"));
    expect(named).toEqual({ status: "cancelled", records: [] });
  });

  it("records a real failure that raced its caller's abort, and answers cancelled", async () => {
    const raced = await abortedRead(() => new HandlerBoom(DISCARDED));
    expect(raced.status).toBe("cancelled");
    expectRecorded(raced.records);
  });

  it("records a claimed edit failure and still answers failed", async () => {
    const { records, sink } = recorder();
    const ports = facade();
    ports.authority.admit = vi.fn((): ReturnType<CodingToolAuthorityPort["admit"]> => ({
      ok: true as const,
      mutationGuard: { check: (): true => true },
      binding: {
        runId: "run-1",
        envelopeDigest: "e".repeat(64),
        ...projectRuntimeWorkspace({
          workspaceId: privateWorkspaceId("workspace-1"),
          workspaceRoot: "fixture-root",
        }),
        expiresAt: "2030-01-01T00:00:00.000Z",
      },
    }));
    ports.delegate.execute = vi.fn(() => Promise.reject(new HandlerBoom(DISCARDED)));
    const registry = createCodingToolInvocationRegistry({ now: () => 0 });
    const subject = createCodingToolFacade(ports, {
      invocationRegistry: registry,
      requireInvocationRegistryForEdits: true,
      diagnostics: sink,
    });
    try {
      await expect(
        subject.execute({
          body: JSON.stringify({
            action: "edit",
            changeset,
            actionId: "tool:call_throw",
            idempotencyKey: "idempotency-throw",
          }),
          capability,
        }),
      ).resolves.toMatchObject({ status: "failed" });
      expectRecorded(records);
    } finally {
      registry.dispose();
    }
  });
});

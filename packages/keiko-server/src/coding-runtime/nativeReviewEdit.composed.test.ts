import type { CodingToolProducerBinding as RunBinding } from "./codingToolFacadePorts.js";
import { privateWorkspaceId } from "./runtimeIdentifiers.js";
import { runtimeWorkspaceBindingFacts } from "./codingRuntimeWorkspaceBinding.js";
import type { BoundWorkspaceView } from "../task-workspace/types.js";
import { runNativeWorkspaceWrite } from "./nativeWriteGate.js";
import { workbenchEditSessionId } from "@oscharko-dev/keiko-contracts/editor-agent";
import { projectRuntimeAuthorityValue } from "./runtimeAuthorityProjection.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
// A review-required native edit through the composed BFF (ADR-0141 D2, ADR-0124 D6): the native
// edit port reaches the real Editor action route over loopback with the in-memory internal dispatch
// credential, the paired browser's Editor receives the pending change on its bridge, the file stays
// untouched until the human decides, and the run's edit settles only after that decision.
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import type {
  CodingWorkbenchAuthorityEnvelope,
  EditorAgentAction,
  EditorAgentGovernedAuthorityReference,
  EditorAgentSessionSnapshot,
} from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_MODE_POLICIES,
  CODING_WORKBENCH_SCHEMA_VERSION,
  resolveEffectiveCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  EDITOR_AGENT_SCHEMA_VERSION,
  isEditorAgentEvent,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import {
  createFetchEditorAgentHttpTransport,
  EditorAgentHttpClient,
} from "@oscharko-dev/keiko-tools";
import { afterEach, describe, expect, it } from "vitest";

import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { grantedWorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import { bffInternalDispatchFetch } from "../bff-internal-dispatch.js";
import {
  editorAgentAuthorityRegistry,
  editorAgentWorkspaceRootDigest,
} from "../editor/agentAuthorityRegistry.js";
import { _resetEditorAgentStateForTests } from "../editor/agentRoutes.js";
import { buildRedactor, createInMemoryUiStore, type UiHandlerDeps } from "../index.js";
import { createRunRegistry } from "../runs.js";
import { createUiServer, UI_HOST } from "../server.js";
import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import { createCodingRuntimeEditorMutationLeaseCoordinator } from "./codingRuntimeEditorMutationLeaseCoordinator.js";
import { createCodingToolInvocationRegistry } from "./codingToolInvocationRegistry.js";
import { createCodingToolReadEditPorts } from "./codingToolReadEditPorts.js";
import type { CodingToolActionRequest } from "./codingToolIpc.js";
import { secureWorkspaceTextDigest } from "./secureWorkspaceTextRead.js";

const pairedBrowser = createPairedBrowserFixture();
const CEILING = "autonomous-delivery" as const;
const MODE = "supervised-coding" as const;
const RUN_ID = "run-4673";
const SESSION_ID = workbenchEditSessionId(RUN_ID);
const WORKSPACE_ID = projectRuntimeAuthorityValue(
  "workspace",
  privateWorkspaceId("workspace-4673"),
);
const BEFORE = "export const value = 1;\n";
const AFTER = "export const value = 2;\n";

const roots: string[] = [];
const activityLog = createBufferedServerLogSink();
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(closeServer));
  _resetEditorAgentStateForTests();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
}

function workspace(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-native-review-")));
  roots.push(root);
  writeFileSync(join(root, "a.ts"), BEFORE, "utf8");
  return root;
}

function snapshot(root: string): EditorAgentSessionSnapshot {
  const stats = statSync(join(root, "a.ts"));
  const contentHash = createHash("sha256").update(BEFORE).digest("hex");
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    sessionId: SESSION_ID,
    windowId: "window-native-review",
    workspaceRoot: root,
    activePaneId: "pane-native-review",
    panes: [{ paneId: "pane-native-review", activeFile: "a.ts", openFiles: ["a.ts"] }],
    dirtyFiles: [],
    activeFile: "a.ts",
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    documentVersion: { sizeBytes: stats.size, modifiedAt: stats.mtimeMs, contentHash },
    activeFileContentHash: contentHash,
    textMode: "none",
    updatedAt: 1,
  };
}

function envelope(root: string): CodingWorkbenchAuthorityEnvelope {
  return {
    schemaVersion: CODING_WORKBENCH_SCHEMA_VERSION,
    runId: RUN_ID,
    localUser: "local-operator",
    taskRefs: ["issue-4673"],
    workspace: {
      workspaceId: WORKSPACE_ID,
      rootLabel: "workspace",
      rootDigest: editorAgentWorkspaceRootDigest(root),
    },
    branch: {
      baseRef: "dev",
      headRef: "local-workspace",
      allowDetachedHead: false,
      allowedPrefixes: ["local-"],
    },
    requestedMode: MODE,
    deploymentCeiling: CEILING,
    effectiveMode: resolveEffectiveCodingWorkbenchMode(MODE, CEILING),
    runtimeSource: "keiko-sidecar",
    actionClasses: CODING_WORKBENCH_MODE_POLICIES[MODE].allowedActionClasses,
    connectorScopes: [],
    modelProfile: {
      profileId: "profile-4673",
      source: "keiko-model-gateway",
      supportsStreaming: false,
      supportsToolCalling: true,
    },
    commandPolicy: {
      mode: "deny",
      allow: [],
      deny: [],
      maxCommandTimeoutMs: 1,
      requirePerCommandApproval: true,
    },
    networkPolicy: { mode: "deny-all", allowLoopback: false, connectorScopes: [] },
    gates: ["human-approval"],
    budget: { maxRuntimeMs: 300_000, maxToolCalls: 8, maxPatchBytes: 65_536 },
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
    approvalProofDigest: "a".repeat(64),
  };
}

function registerAuthority(root: string): EditorAgentGovernedAuthorityReference {
  const registered = editorAgentAuthorityRegistry.register(
    envelope(root),
    CEILING,
    new Date().toISOString(),
  );
  if (!registered.ok) throw new Error("expected authority registration");
  return registered.authorityRef;
}

async function listenComposedBff(
  root: string,
  lease: UiHandlerDeps["runtimeMutationLease"],
  accessible: () => boolean,
  localId?: () => string,
): Promise<string> {
  const store = createInMemoryUiStore();
  store.createProject(root, "fixture");
  function bound(): BoundWorkspaceView {
    const workspaceId = localId?.();
    return {
      instance: { workspaceId, executionLocation: "local", repositoryRoot: root },
      binding: { workspaceId, activeRoot: root },
    } as BoundWorkspaceView;
  }
  const handlerDeps = {
    autonomousDeliveryDeploymentCeiling: CEILING,
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    store,
    runtimeMutationLease: lease,
    codingRuntimeSnapshotStore: {
      get: (runId: string) =>
        runId === RUN_ID ? { runId, ...runtimeWorkspaceBindingFacts(bound()) } : undefined,
    },
    workspaceLifecycle: {
      getBoundWorkspace: (id: string, runId: string) =>
        id === localId?.() && runId === RUN_ID ? bound() : undefined,
    },
    workspaceRootAccessResolver: (requested: string) =>
      requested === root && accessible()
        ? localId
          ? grantedWorkspaceRootAccess({
              kind: "ordinary",
              canonicalRoot: root,
              fs: nodeWorkspaceFs,
            })
          : grantedWorkspaceRootAccess({
              kind: "managed-task",
              canonicalRoot: root,
              fs: nodeWorkspaceFs,
              repositoryRoot: root,
            })
        : { decision: "denied" },
    codingAppSessionChannel: pairedBrowser.channel,
  } as unknown as UiHandlerDeps;
  // The Host check needs the bound port, so learn it first and rebuild on that exact port.
  const probe = createUiServer({ staticRoot: root, csp: "", port: 0, handlerDeps });
  await new Promise<void>((resolve) => probe.listen(0, UI_HOST, resolve));
  const { port } = probe.address() as AddressInfo;
  await closeServer(probe);
  const server = createUiServer({ staticRoot: root, csp: "", port, handlerDeps });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(port, UI_HOST, resolve));
  return `http://${UI_HOST}:${String(port)}`;
}

async function pairedEditor(
  origin: string,
  root: string,
): Promise<{ readonly capability: string; readonly nextAction: () => Promise<EditorAgentAction> }> {
  const registered = await pairedBrowser.fetch(`${origin}/api/editor/agent/snapshot`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Keiko-CSRF": "1" },
    body: JSON.stringify({
      schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
      kind: "snapshot",
      snapshot: snapshot(root),
    }),
  });
  expect(registered.status).toBe(200);
  const { bridgeDecisionCapability: capability } = (await registered.json()) as {
    bridgeDecisionCapability: string;
  };
  const query = new URLSearchParams({
    sessionId: SESSION_ID,
    bridgeStreamId: "e".repeat(32),
    bridgeDecisionCapability: capability,
  });
  const events = await pairedBrowser.fetch(`${origin}/api/editor/agent/events?${query.toString()}`);
  expect(events.status).toBe(200);
  const reader = events.body?.getReader();
  if (reader === undefined) throw new Error("expected an Editor bridge stream");
  return { capability, nextAction: () => readAction(reader) };
}

async function readAction(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<EditorAgentAction> {
  const decoder = new TextDecoder();
  let buffered = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) throw new Error("the Editor bridge closed before an action arrived");
    buffered += decoder.decode(chunk.value, { stream: true });
    const action = bufferedAction(buffered);
    if (action !== undefined) return action;
  }
}

function bufferedAction(buffered: string): EditorAgentAction | undefined {
  for (const frame of buffered.split("\n\n")) {
    if (!frame.includes("event: editor-agent:action")) continue;
    const data = frame.split("\n").find((line) => line.startsWith("data: "));
    if (data === undefined) continue;
    const event: unknown = JSON.parse(data.slice("data: ".length));
    if (isEditorAgentEvent(event) && event.type === "action") return event.action;
  }
  return undefined;
}

const request: Extract<CodingToolActionRequest, { action: "edit" }> = {
  action: "edit",
  actionId: "edit-native-review",
  idempotencyKey: "edit-native-review-key",
  changeset: {
    edits: [{ file: "a.ts", oldString: "value = 1", newString: "value = 2", replaceAll: false }],
    deletions: [],
    renames: [],
    files: [{ file: "a.ts", expectedContentHash: secureWorkspaceTextDigest(BEFORE) }],
    selectedFiles: ["a.ts"],
  },
};

function runBinding(root: string, authorityRef: EditorAgentGovernedAuthorityReference): RunBinding {
  return {
    runId: RUN_ID,
    envelopeDigest: authorityRef.envelopeDigest,
    workspaceId: WORKSPACE_ID,
    workspaceRootDigest: editorAgentWorkspaceRootDigest(root),
    expiresAt: new Date(Date.now() + 300_000).toISOString(),
  };
}

function nativeEditPorts(
  origin: string,
  root: string,
  authorityRef: EditorAgentGovernedAuthorityReference,
  binding: RunBinding,
  coordinator: ReturnType<typeof createCodingRuntimeEditorMutationLeaseCoordinator>,
): ReturnType<typeof createCodingToolReadEditPorts> {
  return createCodingToolReadEditPorts({
    activityLog,
    secureWorkspaceTextRead: {
      readText: () =>
        Promise.resolve({ ok: true as const, text: readFileSync(join(root, "a.ts"), "utf8") }),
    },
    resolveRepositoryReadContext: () => binding,
    // The production client: the BFF's own Editor routes over loopback, no browser session.
    editorAgentClient: new EditorAgentHttpClient({
      baseUrl: origin,
      transport: createFetchEditorAgentHttpTransport(bffInternalDispatchFetch(origin)),
    }),
    mutationLeaseCoordinator: coordinator,
    requiresEditorReview: () => true,
    resolveEditorActionContext: () => ({
      sessionId: SESSION_ID,
      authorityRef,
      origin: "agent",
      workspaceId: WORKSPACE_ID,
      workspaceRootDigest: binding.workspaceRootDigest,
      expiresAt: binding.expiresAt,
      workspaceRoot: root,
    }),
  });
}

describe("native review-required edit through the composed BFF", () => {
  it.each(["apply", "busy", "missing", "local", "rebound"] as const)(
    "waits for the review and preserves the %s decision at commit",
    async (scenario) => {
      activityLog.clear();
      const root = workspace();
      const coordinator = createCodingRuntimeEditorMutationLeaseCoordinator({
        invocationRegistry: createCodingToolInvocationRegistry(),
        cancelPendingByAuthorityRun: () => 0,
      });
      try {
        let accessible = true;
        let selected = "workspace-4673";
        const local = scenario === "local" || scenario === "rebound";
        const origin = await listenComposedBff(
          root,
          coordinator.lease,
          () => accessible,
          local ? (): string => selected : undefined,
        );
        const editor = await pairedEditor(origin, root);
        const authorityRef = registerAuthority(root);
        const binding = runBinding(root, authorityRef);
        const ports = nativeEditPorts(origin, root, authorityRef, binding, coordinator);
        let settled = false;
        const edit = ports.editorChangeset
          .execute(request, new AbortController().signal, { check: (): boolean => true, binding })
          .then((outcome) => {
            settled = true;
            return outcome;
          });

        const pending = await Promise.race([
          editor.nextAction(),
          edit.then((outcome): never => {
            throw new Error(
              `the edit settled before the Editor's decision: ${JSON.stringify(outcome)}`,
            );
          }),
        ]);
        expect(pending).toMatchObject({ type: "applyChangeset", requiresReview: true });
        await setImmediate();
        expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(BEFORE);
        expect(settled).toBe(false);

        accessible = scenario !== "missing";
        // Same checkout and run, but both ledger and lifecycle now select a different project.
        if (scenario === "rebound") selected = "workspace-4674";
        const decide = (): Promise<Response> =>
          pairedBrowser.fetch(`${origin}/api/editor/agent/actions`, {
            method: "POST",
            headers: { "content-type": "application/json", "X-Keiko-CSRF": "1" },
            body: JSON.stringify({
              schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
              kind: "result",
              bridgeDecisionCapability: editor.capability,
              result: {
                schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
                actionId: pending.actionId,
                sessionId: pending.sessionId,
                status: "succeeded",
              },
            }),
          });
        const decision =
          scenario === "busy" ? await runNativeWorkspaceWrite(root, decide) : await decide();
        expect(decision.status).toBe(200);
        if (scenario !== "apply" && scenario !== "local") {
          const reasonCode = scenario === "busy" ? "EDIT_WRITE_BUSY" : "EDIT_WORKSPACE_UNAVAILABLE";
          await expect(edit).resolves.toMatchObject({ status: "failed", reasonCode });
          expect(await coordinator.waitForIdle(new AbortController().signal)).toBe(
            "idle-succeeded",
          );
          expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(BEFORE);
          expect(
            activityLog.events.filter((event) => event.op === "coding-runtime.edit.refused").at(-1)
              ?.extra,
          ).toMatchObject({ reasonCode });
          return;
        }
        await expect(edit).resolves.toMatchObject({ status: "completed" });
        expect(readFileSync(join(root, "a.ts"), "utf8")).toBe(AFTER);
        expect(
          activityLog.events.filter(
            (event) => event.op === "coding-runtime.editor-mutation.settled",
          ),
        ).toMatchObject([{ extra: { state: "succeeded" } }]);
      } finally {
        coordinator.dispose();
      }
    },
  );
});

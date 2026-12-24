import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { expect } from "vitest";
import type {
  EditorAgentAction,
  EditorAgentActionResult,
  EditorAgentSessionSnapshot,
} from "@oscharko-dev/keiko-contracts";
import { workbenchEditSessionId } from "@oscharko-dev/keiko-contracts/editor-agent";
import {
  EDITOR_AGENT_SCHEMA_VERSION,
  isEditorAgentEvent,
} from "@oscharko-dev/keiko-contracts/runtime/editor-agent";
import {
  createFetchEditorAgentHttpTransport,
  EditorAgentHttpClient,
} from "@oscharko-dev/keiko-tools";
import { bffInternalDispatchFetch } from "../bff-internal-dispatch.js";
import type { CodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { buildRedactor, type UiHandlerDeps } from "../index.js";
import { createRunRegistry } from "../runs.js";
import { createUiServer, UI_HOST } from "../server.js";

interface ReviewBrowser {
  readonly channel: CodingAppSessionChannel;
  readonly fetch: (input: string | URL, init?: RequestInit) => Promise<Response>;
}

export interface WorkbenchReview {
  readonly register: (root: string, runId: string) => Promise<Response>;
  readonly client: EditorAgentHttpClient;
  readonly nextAction: () => Promise<EditorAgentAction>;
  readonly decide: (
    pending: EditorAgentAction,
    accept: boolean,
    cookie?: string,
  ) => Promise<Response>;
}
function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
}

function headlessSnapshot(sessionId: string, root: string): EditorAgentSessionSnapshot {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    sessionId,
    windowId: "coding-workbench",
    workspaceRoot: root,
    activePaneId: null,
    panes: [],
    dirtyFiles: [],
    activeFile: null,
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    textMode: "none",
    updatedAt: Date.now(),
  };
}

export async function connectWorkbenchReview(
  pairedBrowser: ReviewBrowser,
  root: string,
  runId: string,
  deps: Partial<UiHandlerDeps>,
  onClose: (close: () => Promise<void>) => void,
  createClient: (
    options: ConstructorParameters<typeof EditorAgentHttpClient>[0],
  ) => EditorAgentHttpClient = (options) => new EditorAgentHttpClient(options),
): Promise<WorkbenchReview> {
  const handlerDeps = {
    autonomousDeliveryDeploymentCeiling: "autonomous-delivery",
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    ...deps,
    codingAppSessionChannel: pairedBrowser.channel,
  } as UiHandlerDeps;
  const origin = await listen(root, handlerDeps, onClose);
  const sessionId = workbenchEditSessionId(runId);
  const editor = await pairedEditor(origin, headlessSnapshot(sessionId, root), pairedBrowser);
  return {
    register: (path, id) =>
      postSnapshot(origin, headlessSnapshot(workbenchEditSessionId(id), path), pairedBrowser),
    client: createClient({
      baseUrl: origin,
      transport: createFetchEditorAgentHttpTransport(bffInternalDispatchFetch(origin)),
    }),
    nextAction: editor.nextAction,
    decide: (pending, accept, cookie) =>
      pairedBrowser.fetch(`${origin}/api/editor/agent/actions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Keiko-CSRF": "1",
          ...(cookie && { Cookie: cookie }),
        },
        body: JSON.stringify({
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "result",
          bridgeDecisionCapability: editor.capability,
          ...(accept ? {} : { reviewDecision: "rejected" }),
          result: reviewReply(pending, accept),
        }),
      }),
  };
}
function reviewReply(pending: EditorAgentAction, accept: boolean): EditorAgentActionResult {
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    actionId: pending.actionId,
    sessionId: pending.sessionId,
    ...(pending.rootBinding === undefined
      ? {}
      : {
          rootAttribution: {
            rootRef: pending.rootBinding.rootRef,
            rootIdentityDigest: pending.rootBinding.rootIdentityDigest,
          },
        }),
    status: accept ? "succeeded" : "failed",
  };
}

function postSnapshot(
  origin: string,
  session: EditorAgentSessionSnapshot,
  pairedBrowser: ReviewBrowser,
): Promise<Response> {
  return pairedBrowser.fetch(`${origin}/api/editor/agent/snapshot`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Keiko-CSRF": "1" },
    body: JSON.stringify({
      schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
      kind: "snapshot",
      snapshot: session,
    }),
  });
}

async function pairedEditor(
  origin: string,
  session: EditorAgentSessionSnapshot,
  pairedBrowser: ReviewBrowser,
): Promise<{ readonly capability: string; readonly nextAction: () => Promise<EditorAgentAction> }> {
  const registered = await postSnapshot(origin, session, pairedBrowser);
  expect(registered.status).toBe(200);
  const { bridgeDecisionCapability: capability } = (await registered.json()) as {
    bridgeDecisionCapability: string;
  };
  const query = new URLSearchParams({
    sessionId: session.sessionId,
    bridgeStreamId: "e".repeat(32),
    bridgeDecisionCapability: capability,
  });
  const events = await pairedBrowser.fetch(`${origin}/api/editor/agent/events?${query.toString()}`);
  expect(events.status).toBe(200);
  // Split each real event inside its frame, even when loopback delivers a single chunk.
  const reader = events.body
    ?.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(bytes, controller): void {
          const midpoint = Math.floor(bytes.length / 2);
          controller.enqueue(bytes.subarray(0, midpoint));
          controller.enqueue(bytes.subarray(midpoint));
        },
      }),
    )
    .getReader();
  if (reader === undefined) throw new Error("expected an Editor bridge stream");
  return { capability, nextAction: reviewActions(reader) };
}

function reviewActions(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): () => Promise<EditorAgentAction> {
  const decoder = new TextDecoder();
  let buffered = "";
  return async (): Promise<EditorAgentAction> => {
    for (;;) {
      const end = buffered.indexOf("\n\n");
      if (end >= 0) {
        const frame = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        const action = actionFrame(frame);
        if (action) return action;
        continue;
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error("The Workbench bridge closed before an action arrived");
      buffered += decoder.decode(chunk.value, { stream: true });
    }
  };
}

function actionFrame(frame: string): EditorAgentAction | undefined {
  if (!frame.includes("event: editor-agent:action")) return undefined;
  const data = frame.split("\n").find((line) => line.startsWith("data: "));
  if (data === undefined) return undefined;
  const event: unknown = JSON.parse(data.slice("data: ".length));
  return isEditorAgentEvent(event) && event.type === "action" ? event.action : undefined;
}

async function listen(
  root: string,
  handlerDeps: UiHandlerDeps,
  onClose: (callback: () => Promise<void>) => void,
): Promise<string> {
  // The Host check needs the bound port, so learn it first and rebuild on that exact port.
  const probe = createUiServer({ staticRoot: root, csp: "", port: 0, handlerDeps });
  await new Promise<void>((resolve) => probe.listen(0, UI_HOST, resolve));
  const { port } = probe.address() as AddressInfo;
  await closeServer(probe);
  const server = createUiServer({ staticRoot: root, csp: "", port, handlerDeps });
  onClose(() => closeServer(server));
  await new Promise<void>((resolve) => server.listen(port, UI_HOST, resolve));

  return `http://${UI_HOST}:${String(port)}`;
}

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { expect } from "vitest";
import type { EditorAgentAction, EditorAgentSessionSnapshot } from "@oscharko-dev/keiko-contracts";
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
import { createPairedBrowserFixture } from "./paired-browser.js";
import { buildRedactor, type UiHandlerDeps } from "../index.js";
import { createRunRegistry } from "../runs.js";
import { createUiServer, UI_HOST } from "../server.js";

export interface WorkbenchReview {
  readonly client: EditorAgentHttpClient;
  readonly nextAction: () => Promise<EditorAgentAction>;
  readonly decide: (pending: EditorAgentAction, accept: boolean) => Promise<Response>;
}
function closeServer(server: Server): Promise<void> {
  server.closeAllConnections();
  return new Promise((resolve) =>
    server.close(() => {
      resolve();
    }),
  );
}

function snapshot(root: string, sessionId: string, file: string): EditorAgentSessionSnapshot {
  const stats = statSync(join(root, file));
  const contentHash = createHash("sha256")
    .update(readFileSync(join(root, file)))
    .digest("hex");
  return {
    schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
    sessionId,
    windowId: "window-native-review",
    workspaceRoot: root,
    activePaneId: "pane-native-review",
    panes: [{ paneId: "pane-native-review", activeFile: file, openFiles: [file] }],
    dirtyFiles: [],
    activeFile: file,
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    documentVersion: { sizeBytes: stats.size, modifiedAt: stats.mtimeMs, contentHash },
    activeFileContentHash: contentHash,
    textMode: "none",
    updatedAt: 1,
  };
}

export async function connectWorkbenchReview(
  root: string,
  runId: string,
  file: string,
  deps: Partial<UiHandlerDeps>,
  onClose: (close: () => Promise<void>) => void,
): Promise<WorkbenchReview> {
  const pairedBrowser = createPairedBrowserFixture();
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
  const editor = await pairedEditor(origin, root, sessionId, file, pairedBrowser);
  return {
    client: new EditorAgentHttpClient({
      baseUrl: origin,
      transport: createFetchEditorAgentHttpTransport(bffInternalDispatchFetch(origin)),
    }),
    nextAction: editor.nextAction,
    decide: (pending, accept) =>
      pairedBrowser.fetch(`${origin}/api/editor/agent/actions`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Keiko-CSRF": "1" },
        body: JSON.stringify({
          schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
          kind: "result",
          bridgeDecisionCapability: editor.capability,
          ...(accept ? {} : { reviewDecision: "rejected" }),
          result: {
            schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
            actionId: pending.actionId,
            sessionId: pending.sessionId,
            status: accept ? "succeeded" : "failed",
          },
        }),
      }),
  };
}
async function pairedEditor(
  origin: string,
  root: string,
  sessionId: string,
  file: string,
  pairedBrowser: ReturnType<typeof createPairedBrowserFixture>,
): Promise<{ readonly capability: string; readonly nextAction: () => Promise<EditorAgentAction> }> {
  const registered = await pairedBrowser.fetch(`${origin}/api/editor/agent/snapshot`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Keiko-CSRF": "1" },
    body: JSON.stringify({
      schemaVersion: EDITOR_AGENT_SCHEMA_VERSION,
      kind: "snapshot",
      snapshot: snapshot(root, sessionId, file),
    }),
  });
  expect(registered.status).toBe(200);
  const { bridgeDecisionCapability: capability } = (await registered.json()) as {
    bridgeDecisionCapability: string;
  };
  const query = new URLSearchParams({
    sessionId,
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

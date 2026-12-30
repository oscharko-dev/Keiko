import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectedContextPack } from "@oscharko-dev/keiko-contracts/connected-context";
import {
  folderDeliveryObserver,
  knowledgeSourceRef,
  recordSourceDelivery,
  reportKnowledgeDelivery,
  withSourceDeliveryRequest,
  type SourceDeliveryReporter,
} from "./chat-source-delivery.js";
import {
  CHAT_MODEL_STATUS_KEY_HEADER,
  handleReadDesktopChatModelStatus,
  readBufferedChatModelStatus,
} from "./chat-buffered-model-status.js";
import { readSourceDeliveries } from "./chat-source-delivery-store.js";
import type { UiHandlerDeps } from "./deps.js";
import type { RouteContext } from "./routes.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";

import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const STREAM_ID = `status-${"0".repeat(15)}1`;
const POD = { kind: "capsule", id: "capsule-1" } as const;

function pack(excerpts: number): ConnectedContextPack {
  return {
    scope: { workspaceRoot: "/work/project", relativePaths: ["docs"] },
    files: [{ excerpts: Array.from({ length: excerpts }, () => ({})) }],
  } as unknown as ConnectedContextPack;
}

function collect(): { readonly seen: unknown[]; readonly report: SourceDeliveryReporter } {
  const seen: unknown[] = [];
  return { seen, report: (source, passages) => void seen.push({ source, passages }) };
}

afterEach(() => {
  resetServerLogger();
});

describe("source deliveries of a buffered grounded request", () => {
  it("counts deliveries up per request and records each one body-free", () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "info" }));
    const owner = {};
    recordSourceDelivery(owner, STREAM_ID, "correlation-delivery-0001", POD, 3);
    recordSourceDelivery(
      owner,
      STREAM_ID,
      "correlation-delivery-0001",
      { kind: "capsule-set", id: "set-1" },
      5,
    );

    expect(readSourceDeliveries(owner, STREAM_ID).map((d) => [d.sequence, d.passages])).toEqual([
      [1, 3],
      [2, 5],
    ]);
    expect(readSourceDeliveries(owner, "status-0000000000000002")).toEqual([]);
    for (const event of sink.events) {
      expectActivityLogProof(
        "search.grounded.source-delivered.line",
        formatActivityLogProofLine(event),
      );
    }
    const lines = JSON.stringify(sink.events);
    expect(lines).toContain("search.grounded.source-delivered");
    expect(lines).toContain("correlation-delivery-0001");
    expect(lines).not.toContain("capsule-1");
  });

  it("bounds the deliveries of one request and the requests of one store", () => {
    const owner = {};
    for (let i = 0; i < 70; i += 1) recordSourceDelivery(owner, STREAM_ID, undefined, POD, 1);
    const deliveries = readSourceDeliveries(owner, STREAM_ID);
    expect(deliveries).toHaveLength(64);
    expect(deliveries.at(-1)?.sequence).toBe(70);

    for (let i = 0; i < 64; i += 1) {
      recordSourceDelivery(owner, `status-other-${String(i).padStart(10, "0")}`, undefined, POD, 1);
    }
    expect(readSourceDeliveries(owner, STREAM_ID)).toEqual([]);
  });

  it("marks a second search for its own request without inventing a delivery", () => {
    const deps = { store: {} } as unknown as UiHandlerDeps;
    const req = {
      headers: { [CHAT_MODEL_STATUS_KEY_HEADER]: STREAM_ID },
    } as unknown as IncomingMessage;
    const active = withSourceDeliveryRequest(deps, { req, correlationId: undefined });
    const read = (): unknown => readBufferedChatModelStatus(deps.store, STREAM_ID);
    expect(read()).toEqual({ state: "waiting" });
    active.sourceDelivery?.followUpSearch?.(true);
    expect(read()).toEqual({ state: "waiting", searchingAgain: true });
    expect(readSourceDeliveries(deps.store, STREAM_ID)).toEqual([]);
    expect(readBufferedChatModelStatus(deps.store, "status-0000000000000009")).toEqual({
      state: "waiting",
    });
    expect(readBufferedChatModelStatus({}, STREAM_ID)).toEqual({ state: "waiting" });
    active.sourceDelivery?.followUpSearch?.(false);
    expect(read()).toEqual({ state: "waiting" });
  });

  it("reports only what a search returned", () => {
    const { seen, report } = collect();
    const deps = { sourceDelivery: report };
    folderDeliveryObserver(deps)?.(pack(0));
    reportKnowledgeDelivery(deps, POD, 0);
    expect(seen).toEqual([]);

    folderDeliveryObserver(deps)?.(pack(2));
    reportKnowledgeDelivery(
      deps,
      knowledgeSourceRef({ kind: "capsule", capsuleId: "capsule-1", connectedAtMs: 0 } as never),
      4,
    );
    expect(seen).toEqual([
      {
        source: { kind: "folder", root: "/work/project", relativePaths: ["docs"] },
        passages: 2,
      },
      { source: POD, passages: 4 },
    ]);
    expect(folderDeliveryObserver({})).toBeUndefined();
  });

  it("changes a request's deps only when the window named a status key", () => {
    const deps = { store: {} } as unknown as UiHandlerDeps;
    const request = (value?: string): { req: IncomingMessage; correlationId: string } => ({
      req: {
        headers: value === undefined ? {} : { [CHAT_MODEL_STATUS_KEY_HEADER]: value },
      } as unknown as IncomingMessage,
      correlationId: "corr-2",
    });
    expect(withSourceDeliveryRequest(deps, request())).toBe(deps);
    withSourceDeliveryRequest(deps, request(STREAM_ID)).sourceDelivery?.(POD, 2);
    expect(readSourceDeliveries(deps.store, STREAM_ID)).toHaveLength(1);
  });
});

describe("the status read of an open request", () => {
  const ask = (
    key: string,
    paired: boolean,
  ): ReturnType<typeof handleReadDesktopChatModelStatus> => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    const session = channel.pair(fakePairingRequestBody());
    if (!session.paired) throw new TypeError("pairing fixture failed");
    const store = {} as UiHandlerDeps["store"];
    recordSourceDelivery(store, STREAM_ID, undefined, POD, 2);
    const cookie = paired ? `${APP_SESSION_COOKIE_NAME}=${session.cookieToken}` : "";
    return handleReadDesktopChatModelStatus(
      {
        req: { headers: { cookie } } as IncomingMessage,
        url: new URL(`http://localhost/api/desktop/chat/model-status?statusKey=${key}`),
      } as RouteContext,
      { store, codingAppSessionChannel: channel },
    );
  };

  it("adds the deliveries to the model status for the app session only", () => {
    expect(ask(STREAM_ID, true)).toMatchObject({
      status: 200,
      body: { state: "waiting", deliveries: [{ sequence: 1, passages: 2 }] },
    });
    expect(ask("status-0000000000000009", true).body).toEqual({ state: "waiting" });
    expect(ask(STREAM_ID, false).status).toBe(404);
    expect(ask("short", true).status).toBe(400);
  });
});

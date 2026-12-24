import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import type { IncomingMessage } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { ConnectedContextPack } from "@oscharko-dev/keiko-contracts/connected-context";
import {
  folderDeliveryObserver,
  knowledgeSourceRef,
  readSourceDeliveries,
  recordSourceDelivery,
  reportKnowledgeDelivery,
  withSourceDeliveryRequest,
  type SourceDeliveryReporter,
} from "./chat-source-delivery.js";
import { CHAT_MODEL_STATUS_KEY_HEADER } from "./chat-buffered-model-status.js";
import type { UiHandlerDeps } from "./deps.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";

const KEY = "status-0000000000000001";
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
    recordSourceDelivery(owner, KEY, "correlation-delivery-0001", POD, 3);
    recordSourceDelivery(
      owner,
      KEY,
      "correlation-delivery-0001",
      { kind: "capsule-set", id: "set-1" },
      5,
    );

    expect(
      readSourceDeliveries(owner, KEY).deliveries.map((d) => [d.sequence, d.passages]),
    ).toEqual([
      [1, 3],
      [2, 5],
    ]);
    expect(readSourceDeliveries(owner, "status-0000000000000002").deliveries).toEqual([]);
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
    for (let i = 0; i < 70; i += 1) recordSourceDelivery(owner, KEY, undefined, POD, 1);
    const { deliveries } = readSourceDeliveries(owner, KEY);
    expect(deliveries).toHaveLength(64);
    expect(deliveries.at(-1)?.sequence).toBe(70);

    for (let i = 0; i < 64; i += 1) {
      recordSourceDelivery(owner, `status-other-${String(i).padStart(10, "0")}`, undefined, POD, 1);
    }
    expect(readSourceDeliveries(owner, KEY).deliveries).toEqual([]);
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
    withSourceDeliveryRequest(deps, request(KEY)).sourceDelivery?.(POD, 2);
    expect(readSourceDeliveries(deps.store, KEY).deliveries).toHaveLength(1);
  });
});

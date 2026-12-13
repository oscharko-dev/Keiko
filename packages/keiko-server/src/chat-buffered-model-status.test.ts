// Codex review #11/#12 (2026-12-12): a buffered Chat request's model status is bound to the request
// (its status key), never to its chat, and survives several model ports of one request.
import type { IncomingMessage } from "node:http";
import { describe, expect, it } from "vitest";
import type { ModelPort } from "@oscharko-dev/keiko-harness";
import {
  bufferedChatModelStatusObserver,
  bufferedChatWaitPolicy,
  CHAT_MODEL_STATUS_KEY_HEADER,
  readBufferedChatModelStatus,
  withBufferedChatModelStatus,
  withBufferedChatModelStatusRequest,
} from "./chat-buffered-model-status.js";
import type { UiHandlerDeps } from "./deps.js";
import { derivedSource } from "./request-deps-root.js";

const FIRST = "0d6b1f3a-1111-4c55-9d2e-6e7f8a9b0c1d";
const SECOND = "0d6b1f3a-2222-4c55-9d2e-6e7f8a9b0c1d";
const RETRY = { kind: "scheduled", attempt: 1, retryPolicy: "outage-window" } as const;
const ANSWERED = { kind: "settled", outcome: "answered" } as const;

describe("buffered Chat model status", () => {
  it("keeps two requests of the same chat apart", () => {
    const owner = {};
    const first = bufferedChatModelStatusObserver(owner, FIRST, undefined);
    bufferedChatModelStatusObserver(owner, SECOND, undefined);
    first(RETRY);
    expect(readBufferedChatModelStatus(owner, FIRST).state).toBe("retrying");
    expect(readBufferedChatModelStatus(owner, SECOND).state).toBe("waiting");
    first(ANSWERED);
    expect(readBufferedChatModelStatus(owner, FIRST).state).toBe("waiting");
  });

  it("stays retrying until every waiting model port of the request has settled", () => {
    const owner = {};
    const synthesis = bufferedChatModelStatusObserver(owner, FIRST, undefined);
    const summary = bufferedChatModelStatusObserver(owner, FIRST, undefined);
    synthesis(RETRY);
    summary(RETRY);
    synthesis(RETRY);
    synthesis(ANSWERED);
    expect(readBufferedChatModelStatus(owner, FIRST).state).toBe("retrying");
    summary({ kind: "settled", outcome: "failed" });
    expect(readBufferedChatModelStatus(owner, FIRST).state).toBe("waiting");
    summary(ANSWERED);
    expect(readBufferedChatModelStatus(owner, FIRST).state).toBe("waiting");
  });

  it("counts each parallel call of one model port, so one call's settle keeps the other's retry", async () => {
    const owner = {};
    type Observer = (notice: typeof RETRY | typeof ANSWERED) => void;
    const observers: Observer[] = [];
    const settles: (() => void)[] = [];
    const port = {
      call: (request: { readonly retryObserver?: Observer }) => {
        if (request.retryObserver !== undefined) observers.push(request.retryObserver);
        return new Promise((resolve) => {
          settles.push(() => {
            resolve({});
          });
        });
      },
    } as unknown as ModelPort;
    const wrapped = withBufferedChatModelStatus(port, owner, FIRST, undefined);
    // Entailment verification schedules several claims on the same port at once.
    const first = wrapped.call({ messages: [] } as never, new AbortController().signal);
    const second = wrapped.call({ messages: [] } as never, new AbortController().signal);
    const [one, two] = observers;
    if (one === undefined || two === undefined) throw new Error("expected two observed calls");
    one(RETRY);
    two(RETRY);
    one(ANSWERED);
    expect(readBufferedChatModelStatus(owner, FIRST).state).toBe("retrying");
    two(ANSWERED);
    expect(readBufferedChatModelStatus(owner, FIRST).state).toBe("waiting");
    for (const settle of settles) settle();
    await Promise.all([first, second]);
  });

  it("wraps the factory only for a request that names a valid key, as one derived from the graph's", () => {
    const port: ModelPort = { call: () => Promise.reject(new Error("not called")) };
    const factory = (): ModelPort => port;
    const deps = { store: {}, modelPortFactory: factory } as unknown as UiHandlerDeps;
    const request = (value?: string): IncomingMessage =>
      ({
        headers: value === undefined ? {} : { [CHAT_MODEL_STATUS_KEY_HEADER]: value },
      }) as IncomingMessage;
    expect(withBufferedChatModelStatusRequest(deps, request(), undefined)).toBe(deps);
    expect(withBufferedChatModelStatusRequest(deps, request("short"), undefined)).toBe(deps);
    expect(withBufferedChatModelStatusRequest(deps, {} as IncomingMessage, undefined)).toBe(deps);
    const scoped = withBufferedChatModelStatusRequest(deps, request(FIRST), undefined);
    expect(scoped.modelPortFactory).not.toBe(factory);
    expect(derivedSource(scoped.modelPortFactory)).toBe(factory);
  });

  // Review 4903487412: the Git-connected description calls the gateway directly, not a model port.
  it("gives a direct gateway call the outage window and the request's status", () => {
    const store = {};
    const keyed = {
      headers: { [CHAT_MODEL_STATUS_KEY_HEADER]: FIRST },
    } as unknown as IncomingMessage;
    const policy = bufferedChatWaitPolicy({ store } as unknown as UiHandlerDeps, keyed, undefined);
    expect(policy.outagePolicy).toBe("outage-window");
    policy.retryObserver?.(RETRY);
    expect(readBufferedChatModelStatus(store, FIRST).state).toBe("retrying");
    policy.retryObserver?.(ANSWERED);
    expect(readBufferedChatModelStatus(store, FIRST).state).toBe("waiting");
    const unkeyed = { headers: {} } as unknown as IncomingMessage;
    expect(
      bufferedChatWaitPolicy({ store } as unknown as UiHandlerDeps, unkeyed, undefined),
    ).toEqual({ outagePolicy: "outage-window" });
  });
});

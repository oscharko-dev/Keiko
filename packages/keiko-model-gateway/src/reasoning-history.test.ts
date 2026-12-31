import { describe, expect, it } from "vitest";
import {
  GatewayReasoningHistory,
  REASONING_HISTORY_MAX_ENTRIES,
  REASONING_HISTORY_MAX_BYTES,
  REASONING_HISTORY_OPEN_TURN_MS,
  REASONING_HISTORY_TTL_MS,
} from "./reasoning-history.js";
import { noteReasoningRejection } from "./reasoning-fold.js";
import type { GatewayCallRequest } from "./gateway.js";
import { gatewayCatalogAdvertisement } from "./__fixtures__/toolCatalog.js";
import type { ModelGatewayLogEvent } from "./observability.js";
import type { ModelProviderConfig, NormalizedResponse } from "./types.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const PROVIDER: ModelProviderConfig = {
  modelId: "fixture",
  baseUrl: "https://model.example/v1",
  apiKey: "fixture-secret-literal",
  timeoutMs: 1000,
  maxRetries: 0,
  retryBaseDelayMs: 1,
  reasoningHistory: "required-with-tools",
};
const CALL = {
  id: "call-1",
  name: "keiko_workspace_read",
  arguments: { relativePath: "fixture.ts" },
};
const ANSWER: NormalizedResponse = {
  modelId: "fixture",
  content: "Inspect the file.",
  toolCalls: [CALL],
  reasoning: "Prüfe die Datei.",
  structuredOutput: null,
  finishReason: "tool_calls",
  usage: {
    requestId: "fixture",
    promptTokens: 10,
    completionTokens: 10,
    latencyMs: 1,
    costClass: "low",
  },
};
const INITIAL: GatewayCallRequest = {
  modelId: "fixture",
  messages: [{ role: "user", content: "Inspect." }],
  reasoningScope: "scope-a",
  toolCatalog: gatewayCatalogAdvertisement(0),
  contentRedaction: "preserve",
};

function followup(response = ANSWER): GatewayCallRequest {
  return {
    ...INITIAL,
    messages: [
      ...INITIAL.messages,
      {
        role: "assistant",
        content: response.content,
        toolCalls: response.toolCalls,
        reasoningContent: "Forged runtime echo.",
      },
      ...response.toolCalls.map((call) => ({
        role: "tool" as const,
        content: "result",
        toolCallId: call.id,
      })),
    ],
  };
}
function fixture(): {
  readonly history: GatewayReasoningHistory;
  readonly events: ModelGatewayLogEvent[];
  readonly advance: (ms: number) => void;
} {
  let now = 0;
  const events: ModelGatewayLogEvent[] = [];
  return {
    history: new GatewayReasoningHistory(
      {
        write: (event): void => {
          events.push(event);
        },
      },
      () => now,
    ),
    events,
    advance: (ms): void => {
      now += ms;
    },
  };
}

function expectAsText(sent: GatewayCallRequest): void {
  expect(sent.messages.some((message) => message.reasoningContent !== undefined)).toBe(false);
  expect(sent.messages.some((message) => message.role === "assistant")).toBe(false);
}

describe("transient completed reasoning state", () => {
  it("records exact UTF-8 counts through the production log formatter, without content or scope", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    f.history.prepare(followup(), PROVIDER);
    expect(f.events.map((event) => event.extra?.reasoningBytes)).toEqual([
      Buffer.byteLength(ANSWER.reasoning ?? ""),
      Buffer.byteLength(ANSWER.reasoning ?? ""),
    ]);
    for (const event of f.events) {
      const line = formatActivityLogProofLine(event);
      expectActivityLogProof("gateway.reasoning-history.lifecycle", line);
      for (const value of [
        ANSWER.reasoning,
        ANSWER.content,
        INITIAL.reasoningScope,
        PROVIDER.baseUrl,
        PROVIDER.apiKey,
      ]) {
        expect(line).not.toContain(value);
      }
    }
  });

  it.each(["length", "content_filter"] as const)("never retains a %s answer", (finishReason) => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, { ...ANSWER, finishReason });
    expectAsText(f.history.prepare(followup(), PROVIDER));
  });

  it("never retains a cancelled answer", () => {
    const f = fixture();
    f.history.remember({ ...INITIAL, cancellationSignal: AbortSignal.abort() }, PROVIDER, ANSWER);
    expectAsText(f.history.prepare(followup(), PROVIDER));
  });

  it("ignores untrusted echoed reasoning and refuses missing scope or state", () => {
    const f = fixture();
    for (const value of [followup(), { ...followup(), reasoningScope: undefined }]) {
      expectAsText(f.history.prepare(value, PROVIDER));
    }
    expect(f.events.every((event) => event.extra?.state === "folded")).toBe(true);
  });

  it("keeps an open turn's reasoning however long the turn waits", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    f.advance(40 * REASONING_HISTORY_TTL_MS);
    const sent = f.history.prepare(followup(), PROVIDER);
    expect(sent.messages.some((message) => message.reasoningContent !== undefined)).toBe(true);
  });

  it.each([
    ["a title that ends", { ...ANSWER, content: "Title", toolCalls: [], finishReason: "stop" }],
    ["a subagent's tool round", { ...ANSWER, toolCalls: [{ ...CALL, id: "child" }] }],
    ["a call that fails", undefined],
  ] as const)("keeps an open turn's reasoning beside %s in the same scope", (_name, answer) => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    const beside = { ...INITIAL, messages: [{ role: "user" as const, content: "Another call." }] };
    if (answer !== undefined) f.history.remember(beside, PROVIDER, answer);
    if (answer?.finishReason !== "tool_calls") f.history.endTurn(beside, PROVIDER);
    f.advance(2 * REASONING_HISTORY_TTL_MS);
    const sent = f.history.prepare(followup(), PROVIDER);
    expect(sent.messages.some((message) => message.reasoningContent !== undefined)).toBe(true);
  });

  it("lets an abandoned turn's reasoning go", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    f.advance(REASONING_HISTORY_OPEN_TURN_MS);
    // Asserted here, not through expectAsText: the release-lab audit counts only a test's own expect.
    const sent = f.history.prepare(followup(), PROVIDER).messages;
    expect(sent.some((message) => message.reasoningContent !== undefined)).toBe(false);
    expect(sent.some((message) => message.role === "assistant")).toBe(false);
  });

  it("expires an ended turn's state and goes on as text", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    f.history.endTurn(INITIAL, PROVIDER);
    f.advance(REASONING_HISTORY_TTL_MS);
    // Asserted here, not through expectAsText: the release-lab audit counts only a test's own expect.
    const sent = f.history.prepare(followup(), PROVIDER).messages;
    expect(sent.some((message) => message.reasoningContent !== undefined)).toBe(false);
    expect(sent.some((message) => message.role === "assistant")).toBe(false);
  });

  it("ends the person's turn when its last step read an image", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    const withImage: GatewayCallRequest = {
      ...followup(),
      messages: [...followup().messages, { role: "user", content: "" }],
    };
    const final = { ...ANSWER, toolCalls: [], finishReason: "stop" as const };
    f.history.remember(withImage, PROVIDER, final);
    f.history.endTurn(withImage, PROVIDER);
    f.advance(REASONING_HISTORY_TTL_MS);
    expectAsText(f.history.prepare(followup(), PROVIDER));
  });

  it("counts the idle time from the end of a long turn, not from its entry", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    f.advance(1.5 * REASONING_HISTORY_TTL_MS);
    f.history.endTurn(INITIAL, PROVIDER);
    f.advance(REASONING_HISTORY_TTL_MS - 1);
    expect(f.history.prepare(followup(), PROVIDER).messages[1]?.reasoningContent).toBe(
      ANSWER.reasoning,
    );
  });

  // Owner decision 2026-11-24: a long run retains up to 16,384 entries and 128 MiB; the TTL is kept.
  it("retains up to 16,384 entries within 128 MiB", () => {
    expect(REASONING_HISTORY_MAX_ENTRIES).toBe(16_384);
    expect(REASONING_HISTORY_MAX_BYTES).toBe(128 * 1024 * 1024);
  });

  it("bounds retained entries and removes their tool-call lookup indexes", () => {
    const f = fixture();
    for (let index = 0; index <= REASONING_HISTORY_MAX_ENTRIES; index++) {
      f.history.remember(
        { ...INITIAL, reasoningScope: `scope-${String(index)}` },
        PROVIDER,
        ANSWER,
      );
    }
    expectAsText(f.history.prepare({ ...followup(), reasoningScope: "scope-0" }, PROVIDER));
    expect(
      f.history.prepare(
        { ...followup(), reasoningScope: `scope-${String(REASONING_HISTORY_MAX_ENTRIES)}` },
        PROVIDER,
      ).messages[1]?.reasoningContent,
    ).toBe(ANSWER.reasoning);
  });

  it("keeps an identical payload with different reasoning ambiguous until expiry", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    f.history.remember(INITIAL, PROVIDER, {
      ...ANSWER,
      reasoning: "Different successful reasoning.",
    });
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    expectAsText(f.history.prepare(followup(), PROVIDER));
  });

  it("evicts idle entries before recently restored history at the entry bound", () => {
    const f = fixture();
    for (let index = 0; index < REASONING_HISTORY_MAX_ENTRIES; index++)
      f.history.remember(
        { ...INITIAL, reasoningScope: `scope-${String(index)}` },
        PROVIDER,
        ANSWER,
      );
    const active = { ...followup(), reasoningScope: "scope-0" };
    f.history.prepare(active, PROVIDER);
    f.history.remember({ ...INITIAL, reasoningScope: "new-scope" }, PROVIDER, ANSWER);
    expect(f.history.prepare(active, PROVIDER).messages[1]?.reasoningContent).toBe(
      ANSWER.reasoning,
    );
    expectAsText(f.history.prepare({ ...followup(), reasoningScope: "scope-1" }, PROVIDER));
  });

  it.each(["baseUrl", "modelId", "deploymentIdentitySha256"] as const)(
    "does not borrow reasoning after %s changes",
    (field) => {
      const f = fixture();
      f.history.remember(INITIAL, PROVIDER, ANSWER);
      const value = field === "baseUrl" ? "https://other.example/v1" : "b".repeat(64);
      expectAsText(f.history.prepare(followup(), { ...PROVIDER, [field]: value }));
    },
  );

  it("retains the credential floor even when model content is preserved", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, {
      ...ANSWER,
      reasoning: `Check ${PROVIDER.apiKey} carefully.`,
    });
    const restored = f.history.prepare(followup(), PROVIDER).messages[1]?.reasoningContent;
    expect(restored).not.toContain(PROVIDER.apiKey);
    expect(restored).toContain("[REDACTED]");
  });

  it("does not add any reasoning field when the request has no tool catalog", () => {
    const f = fixture();
    f.history.remember(INITIAL, PROVIDER, ANSWER);
    const result = f.history.prepare({ ...followup(), toolCatalog: undefined }, PROVIDER);
    expect(result.messages.every((message) => message.reasoningContent === undefined)).toBe(true);
  });

  it("current-turn keeps only assistants after the latest human turn", () => {
    const f = fixture();
    const provider = { ...PROVIDER, reasoningHistory: "current-turn" as const };
    const current = { ...INITIAL, messages: [{ role: "user" as const, content: "Current." }] };
    f.history.remember(current, provider, ANSWER);
    const result = f.history.prepare(
      {
        ...current,
        messages: [
          { role: "user", content: "Uncached old question." },
          { role: "assistant", content: "Uncached old answer.", reasoningContent: "Old thinking." },
          ...current.messages,
          ...followup().messages.slice(1),
        ],
      },
      provider,
    );
    expect(result.messages[1]?.reasoningContent).toBeUndefined();
    expect(result.messages[3]?.reasoningContent).toBe(ANSWER.reasoning);
  });
});

it("refuses an oversized entry without logging assistant bytes as reasoning bytes", () => {
  const f = fixture();
  const oversized = { ...ANSWER, content: "x".repeat(REASONING_HISTORY_MAX_BYTES) };
  f.history.remember(INITIAL, PROVIDER, oversized);
  expect(f.events.at(-1)?.extra).toMatchObject({
    state: "capacity-exceeded",
    reasoningBytes: Buffer.byteLength(ANSWER.reasoning ?? ""),
  });
  expectAsText(f.history.prepare(followup(oversized), PROVIDER));
});

it("reapplies the current content policy when an earlier call preserved model content", () => {
  const f = fixture();
  f.history.remember(INITIAL, PROVIDER, {
    ...ANSWER,
    reasoning: "Contact: +49 30 12345678",
  });
  expect(
    f.history.prepare({ ...followup(), contentRedaction: undefined }, PROVIDER).messages[1]
      ?.reasoningContent,
  ).not.toContain("+49 30 12345678");
});

it("joins pre-existing refinement caches and follows late writes from either original owner", () => {
  const old = fixture();
  const next = fixture();
  const second = { ...INITIAL, reasoningScope: "second-scope" };
  old.history.remember(INITIAL, PROVIDER, ANSWER);
  next.history.remember(second, PROVIDER, ANSWER);
  next.history.join(old.history);
  expect(next.history.prepare(followup(), PROVIDER).messages[1]?.reasoningContent).toBe(
    ANSWER.reasoning,
  );
  expect(
    old.history.prepare({ ...followup(), reasoningScope: "second-scope" }, PROVIDER).messages[1]
      ?.reasoningContent,
  ).toBe(ANSWER.reasoning);
  old.history.remember({ ...INITIAL, reasoningScope: "late-writer" }, PROVIDER, ANSWER);
  expect(
    next.history.prepare({ ...followup(), reasoningScope: "late-writer" }, PROVIDER).messages[1]
      ?.reasoningContent,
  ).toBe(ANSWER.reasoning);
});

it("keeps a turn open across a join of refinement caches", () => {
  const old = fixture();
  const next = fixture();
  old.history.remember(INITIAL, PROVIDER, ANSWER);
  next.history.join(old.history);
  next.advance(2 * REASONING_HISTORY_TTL_MS);
  expect(next.history.prepare(followup(), PROVIDER).messages[1]?.reasoningContent).toBe(
    ANSWER.reasoning,
  );
});

it("refuses conflicts when pre-existing refinement caches join", () => {
  const old = fixture();
  const next = fixture();
  old.history.remember(INITIAL, PROVIDER, ANSWER);
  next.history.remember(INITIAL, PROVIDER, {
    ...ANSWER,
    reasoning: "Conflicting successful reasoning.",
  });
  next.history.join(old.history);
  // Asserted here, not through expectAsText: the release-lab audit counts only a test's own expect.
  for (const owner of [old, next]) {
    const sent = owner.history.prepare(followup(), PROVIDER).messages;
    expect(sent.some((message) => message.reasoningContent !== undefined)).toBe(false);
    expect(sent.some((message) => message.role === "assistant")).toBe(false);
  }
});

describe("what an unconfigured deployment keeps for one turn (#4351)", () => {
  const UNCONFIGURED: ModelProviderConfig = ((): ModelProviderConfig => {
    const { reasoningHistory: _setting, ...rest } = PROVIDER;
    return rest;
  })();

  const OTHER: GatewayCallRequest = {
    ...INITIAL,
    messages: [{ role: "user", content: "Another question." }],
  };
  const otherFollowup = (): GatewayCallRequest => ({
    ...OTHER,
    messages: [
      ...OTHER.messages,
      { role: "assistant", content: ANSWER.content, toolCalls: ANSWER.toolCalls },
      { role: "tool", content: "result", toolCallId: CALL.id },
    ],
  });

  it("evicts the oldest open turn even when later tool calls carry no reasoning", () => {
    const { history, advance } = fixture();
    history.remember(INITIAL, UNCONFIGURED, ANSWER);
    history.remember(OTHER, UNCONFIGURED, ANSWER);
    const plain = { ...ANSWER, reasoning: "" };
    for (let index = 2; index < REASONING_HISTORY_MAX_ENTRIES; index++) {
      history.remember(
        { ...INITIAL, reasoningScope: `scope-extra-${String(index)}` },
        UNCONFIGURED,
        plain,
      );
    }
    advance(REASONING_HISTORY_TTL_MS);
    expect(history.canRestoreCurrentTurn(followup(), UNCONFIGURED)).toBe(true);
    history.remember({ ...INITIAL, reasoningScope: "overflow" }, UNCONFIGURED, plain);
    advance(REASONING_HISTORY_TTL_MS);
    expect(history.canRestoreCurrentTurn(followup(), UNCONFIGURED)).toBe(false);
    expect(history.canRestoreCurrentTurn(otherFollowup(), UNCONFIGURED)).toBe(true);
  });

  it("holds the turn's reasoning until the turn ends, then nothing of it can be restored", () => {
    const { history } = fixture();
    history.remember(INITIAL, UNCONFIGURED, ANSWER);
    expect(history.canRestoreCurrentTurn(followup(), UNCONFIGURED)).toBe(true);
    history.endTurn(followup(), UNCONFIGURED);
    expect(history.canRestoreCurrentTurn(followup(), UNCONFIGURED)).toBe(false);
  });

  const beside = (messages: GatewayCallRequest["messages"], tools = true): GatewayCallRequest => ({
    ...INITIAL,
    messages,
    ...(tools ? {} : { toolCatalog: undefined }),
  });
  it.each([
    ["a title", beside([{ role: "user", content: "Name this conversation." }], false)],
    [
      "a compaction",
      beside([...followup().messages, { role: "user", content: "Summarize." }], false),
    ],
    ["a subagent", beside([{ role: "user", content: "Search the sources." }])],
  ])("keeps the waiting turn's reasoning beside %s in the same scope", (_name, side) => {
    const { history } = fixture();
    history.remember(INITIAL, UNCONFIGURED, ANSWER);
    history.prepare(side, UNCONFIGURED);
    history.remember(side, UNCONFIGURED, { ...ANSWER, toolCalls: [{ ...CALL, id: "child" }] });
    expect(history.canRestoreCurrentTurn(followup(), UNCONFIGURED)).toBe(true);
  });

  it.each([
    ["with its request", followup().messages],
    [
      "with its request worded anew",
      [{ role: "user" as const, content: "Inspect. (shortened)" }, ...followup().messages.slice(1)],
    ],
    ["without its steps", INITIAL.messages],
  ])("drops an abandoned turn's reasoning once a later turn carries it %s", (_name, earlier) => {
    const { history } = fixture();
    history.remember(INITIAL, UNCONFIGURED, ANSWER);
    history.prepare(beside([...earlier, { role: "user", content: "Next." }]), UNCONFIGURED);
    expect(history.canRestoreCurrentTurn(followup(), UNCONFIGURED)).toBe(false);
  });

  it("ends only its own turn and only turn-bound entries", () => {
    const { history } = fixture();
    history.remember(INITIAL, UNCONFIGURED, ANSWER);
    history.remember(OTHER, UNCONFIGURED, ANSWER);
    history.endTurn(followup(), UNCONFIGURED);
    expect(history.canRestoreCurrentTurn(followup(), UNCONFIGURED)).toBe(false);
    expect(history.canRestoreCurrentTurn(otherFollowup(), UNCONFIGURED)).toBe(true);
    // A configured deployment's longer-lived state is not turn-bound and survives a turn's end.
    history.remember(INITIAL, PROVIDER, ANSWER);
    history.endTurn(INITIAL, PROVIDER);
    expect(history.prepare(followup(), PROVIDER).messages[1]?.reasoningContent).toBe(
      ANSWER.reasoning,
    );
  });
});

describe("a reasoning demand the rejection did not name", () => {
  const unnamed = new Error("provider returned HTTP 400");
  const laterTurn: GatewayCallRequest = {
    ...INITIAL,
    messages: [
      { role: "user", content: "one" },
      { role: "assistant", content: "done" },
      { role: "user", content: "two" },
    ],
  };

  it("lasts for the instance and goes when the deployment stops asking", () => {
    const f = fixture();
    f.history.learnDemand(laterTurn, PROVIDER, unnamed);
    expect(f.history.isLearned(PROVIDER)).toBe(true);
    f.history.unlearn(laterTurn, PROVIDER);
    expect(f.history.isLearned(PROVIDER)).toBe(false);
  });

  it("goes together with a named one at the first unlearn", () => {
    const f = fixture();
    f.history.learnDemand(laterTurn, PROVIDER, unnamed);
    const named = new Error("provider returned HTTP 400");
    noteReasoningRejection(named, { message: "reasoning_content is required" });
    f.history.learnDemand(laterTurn, PROVIDER, named);
    f.history.unlearn(laterTurn, PROVIDER);
    expect(f.history.isLearned(PROVIDER)).toBe(false);
  });

  it("asks the store under the request's correlation, for its failure diagnostics", () => {
    const asked: [string, string | undefined][] = [];
    const history = new GatewayReasoningHistory({ write: (): void => undefined }, () => 0, {
      has: (_, correlationId): boolean => asked.push(["has", correlationId]) > 0,
      add: (_, correlationId): void => void asked.push(["add", correlationId]),
      delete: (_, correlationId): void => void asked.push(["delete", correlationId]),
    });
    const request = { ...laterTurn, logContext: { correlationId: "request-1" } };
    const named = new Error("provider returned HTTP 400");
    noteReasoningRejection(named, { message: "reasoning_content is required" });

    history.prepare(request, { ...PROVIDER, reasoningHistory: undefined });
    history.learnDemand(request, PROVIDER, named);
    history.unlearn(request, PROVIDER);
    history.isLearned(PROVIDER, "request-2");

    expect(asked).toEqual([
      ["has", "request-1"],
      ["add", "request-1"],
      ["has", "request-1"],
      ["delete", "request-1"],
      ["has", "request-2"],
    ]);
  });

  it("records whether a demand is kept beyond a restart", () => {
    const named = new Error("provider returned HTTP 400");
    noteReasoningRejection(named, { message: "reasoning_content is required" });
    const learnedFrom = (rejection: Error): unknown => {
      const f = fixture();
      f.history.learnDemand(laterTurn, PROVIDER, rejection);
      return f.events.map((event) => event.extra?.state);
    };
    expect(learnedFrom(named)).toEqual(["learned-kept"]);
    expect(learnedFrom(unnamed)).toEqual(["learned-until-restart"]);
    const f = fixture();
    f.history.learn(INITIAL, PROVIDER);
    expect(f.events.map((event) => event.extra?.state)).toEqual(["learned"]);
  });

  it("folds a rejection for a deployment seen reasoning, also after a join, and for no other", () => {
    const unset = { ...PROVIDER, reasoningHistory: undefined };
    const old = fixture();
    const next = fixture();
    old.history.remember(INITIAL, unset, ANSWER);
    expect(next.history.canFold(laterTurn, unset, unnamed)).toBe(false);
    next.history.join(old.history);
    expect(next.history.canFold(laterTurn, unset, unnamed)).toBe(true);
    expect(next.history.canFold({ ...laterTurn, toolCatalog: undefined }, unset, unnamed)).toBe(
      false,
    );
  });

  it("finds the reasoning of an answer to a folded request in the original conversation", () => {
    const { history } = fixture();
    const folded = history.fold(laterTurn);
    expect(folded.messages.some((message) => message.role === "assistant")).toBe(false);
    history.remember(folded, PROVIDER, ANSWER);
    const next = [...laterTurn.messages, ...followup().messages.slice(1)];
    const sent = history.prepare({ ...laterTurn, messages: next }, PROVIDER);
    expect(sent.messages.map((message) => message.reasoningContent)).toContain(ANSWER.reasoning);
  });

  it("folds nothing where the provider's own continuation setting decides", () => {
    const { history } = fixture();
    const unset = { ...PROVIDER, reasoningHistory: undefined };
    const continued = { ...unset, reasoningContinuation: "required-with-tools" as const };
    for (const provider of [unset, continued]) history.remember(INITIAL, provider, ANSWER);
    expect(history.canFold(laterTurn, unset, unnamed)).toBe(true);
    expect(history.canFold(laterTurn, continued, unnamed)).toBe(false);
  });

  it("survives a join of two instances of one generation", () => {
    const old = fixture();
    const next = fixture();
    old.history.learnDemand(laterTurn, PROVIDER, unnamed);
    next.history.join(old.history);
    expect(next.history.isLearned(PROVIDER)).toBe(true);
  });
});

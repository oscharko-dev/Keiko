import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelSpendStore } from "./store/model-spend.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Gateway,
  type GatewayConfig,
  type ModelCapability,
  type NormalizedResponse,
} from "@oscharko-dev/keiko-model-gateway";
import {
  acquireGatewaySpendBudgetForEnv,
  closeGatewaySpendBudget,
  createGatewaySpendBudget,
  gatewaySpendBudgetForEnv,
  reserveGatewaySpendForAttempt,
  QUALIFICATION_SPEND_BUDGET_USD_ENV,
  QUALIFICATION_SPEND_LEDGER_PATH_ENV,
} from "./gateway-spend-budget.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const capability: ModelCapability = {
  id: "spend-fixture",
  kind: "chat",
  contextWindow: 100,
  maxOutputTokens: 20,
  toolCalling: false,
  structuredOutput: false,
  streaming: true,
  supportsImageInput: false,
  supportsDocumentInput: false,
  workflowEligible: false,
  costClass: "low",
  latencyClass: "fast",
  throughputHint: "test",
  preferredUseCases: [],
  knownLimitations: [],
  pricing: { inputUsdPerMillionTokens: 1_000_000, outputUsdPerMillionTokens: 1_000_000 },
};
const request = {
  modelId: capability.id,
  messages: [{ role: "user" as const, content: "private input" }],
  maxOutputTokens: 20,
};
const response: NormalizedResponse = {
  modelId: capability.id,
  content: "private output",
  finishReason: "stop",
  toolCalls: [],
  structuredOutput: null,
  usage: {
    requestId: "request",
    promptTokens: 10,
    completionTokens: 10,
    latencyMs: 1,
    costClass: "low",
  },
};
let directory: string;
const events: ServerLogEvent[] = [];
function budget(
  limit = "150",
  path = join(directory, "spend.db"),
): NonNullable<ReturnType<typeof createGatewaySpendBudget>> {
  const result = createGatewaySpendBudget(
    { [QUALIFICATION_SPEND_BUDGET_USD_ENV]: limit, [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: path },
    {
      write: (event) => {
        events.push(event);
      },
    },
  );
  if (result === undefined) throw new TypeError("fixture budget missing");
  openBudgets.push(result);
  return result;
}
// Every fixture ledger is closed before its directory is removed, as a disposed server does.
const openBudgets: NonNullable<ReturnType<typeof createGatewaySpendBudget>>[] = [];

function expectStructuredRejection(reason: string, correlationId: string): void {
  const event = events.at(-1);
  expect(event?.op).toBe("gateway.spend.rejected");
  expect(event?.extra?.reason).toBe(reason);
  const frames = event?.extra?.frames;
  expect(Array.isArray(frames)).toBe(true);
  if (!Array.isArray(frames)) throw new TypeError("expected rejection frames");
  expect(frames.length).toBeGreaterThan(0);
  expect(Array.isArray(event?.extra?.causeChain)).toBe(true);
  const persisted = expectActivityLogProof(
    "gateway.spend.rejected.line",
    formatActivityLogProofLine(event ?? {}),
  );
  expect(persisted).toMatchObject({ correlationId, reason });
}

function incompleteUsageToolCallStream(): Response {
  const lines = [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call-1",
                function: { name: "read_file", arguments: "{}" },
              },
            ],
          },
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { completion_tokens: 7 } },
  ].map((payload) => `data: ${JSON.stringify(payload)}\n`);
  return new Response([...lines, "data: [DONE]\n"].join(""), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

async function consumeStream(stream: AsyncIterable<unknown>): Promise<void> {
  for await (const _chunk of stream) {
    // Consumption drives the provider stream through its terminal semantic validation.
  }
}
const config: GatewayConfig = {
  providers: [
    {
      modelId: capability.id,
      baseUrl: "https://provider.example/v1",
      apiKey: "fixture",
      timeoutMs: 1000,
      maxRetries: 0,
      retryBaseDelayMs: 1,
    },
  ],
  capabilities: [capability],
  circuitBreaker: { failureThreshold: 5, cooldownMs: 1000, halfOpenProbes: 1 },
};
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "keiko-spend-"));
  events.length = 0;
});
afterEach(() => {
  for (const open of openBudgets.splice(0)) closeGatewaySpendBudget(open);
  rmSync(directory, { recursive: true, force: true });
});

describe("shared persistent model spend admission", () => {
  it("refunds an unused reservation without recording invented provider usage", () => {
    const spend = budget();
    const unused = spend.reserve(capability, request, "not-dispatched");

    unused.settle(undefined, false);
    unused.settle(undefined);

    expect(events.at(-1)).toMatchObject({
      op: "gateway.spend.settled",
      correlationId: "not-dispatched",
      extra: { chargedNanoUsd: 0, measured: false, boundExceeded: false },
    });
    spend.reserve(capability, request, "dispatched-without-usage").settle(undefined);
    expect(() => spend.reserve(capability, request, "still-charged")).toThrow(
      "spend-budget-exceeded",
    );
  });

  // #4068: the lazily opened ledger was never closed, so on Windows its SQLite file kept the state
  // directory from being removed after the server's dependencies were disposed.
  it("closes its ledger on demand, releases the file, and reopens it with its charges", () => {
    const spend = budget();
    spend.reserve(capability, request, "before-close").settle(response.usage);
    closeGatewaySpendBudget(spend);
    // The ledger file is released: on Windows an open SQLite handle refuses this removal.
    const ledger = join(directory, "spend.db");
    expect(() => {
      rmSync(`${ledger}-wal`, { force: true });
      rmSync(`${ledger}-shm`, { force: true });
      rmSync(ledger);
    }).not.toThrow();
    // A later reservation reopens a ledger at the same path instead of using a closed handle.
    expect(() => {
      spend.reserve(capability, request, "after-close").settle(response.usage);
    }).not.toThrow();
    closeGatewaySpendBudget(spend);
    closeGatewaySpendBudget(undefined);
  });

  // #4068: a graph's disposal closed the ledger cached per environment object, under another graph
  // that shared it, and one it had not opened.
  it("closes a shared ledger only with its last holder and keeps one budget per environment", () => {
    const env = {
      [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "150",
      [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(directory, "shared.db"),
    };
    const close = vi.spyOn(ModelSpendStore.prototype, "close");
    const first = acquireGatewaySpendBudgetForEnv(env);
    const second = acquireGatewaySpendBudgetForEnv(env);
    expect(second.budget).toBe(first.budget);
    first.budget?.reserve(capability, request, "shared").settle(response.usage);

    first.release();
    first.release();
    expect(close).not.toHaveBeenCalled();
    const third = acquireGatewaySpendBudgetForEnv(env);
    expect(third.budget).toBe(first.budget);

    // The first holder released twice counted once; the ledger stays open until the last release.
    second.release();
    expect(close).not.toHaveBeenCalled();
    third.release();
    expect(close).toHaveBeenCalledTimes(1);
    // Every caller of the environment still shares this one budget; it reopens the same ledger,
    // with the charges already settled, instead of a second, never-closed ledger appearing.
    const later = acquireGatewaySpendBudgetForEnv(env);
    expect(later.budget).toBe(first.budget);
    expect(gatewaySpendBudgetForEnv(env)).toBe(first.budget);
    expect(() =>
      later.budget?.reserve(capability, request, "reopened").settle(response.usage),
    ).not.toThrow();
    later.release();
    expect(close).toHaveBeenCalledTimes(2);
    close.mockRestore();
  });

  it("never closes a ledger it did not acquire, and holds nothing without a budget", () => {
    const close = vi.spyOn(ModelSpendStore.prototype, "close");
    const injected = budget();
    injected.reserve(capability, request, "injected").settle(response.usage);
    const none = acquireGatewaySpendBudgetForEnv({});
    none.release();
    expect(none.budget).toBeUndefined();
    expect(close).not.toHaveBeenCalled();
    close.mockRestore();
  });

  it("records reconstructable diagnostics for caught and locally-constructed rejections", () => {
    expect(() =>
      budget().reserve({ ...capability, pricing: undefined }, request, "pricing-rejection"),
    ).toThrow("spend-pricing-unavailable");
    expectStructuredRejection("spend-pricing-unavailable", "pricing-rejection");

    expect(() => budget("0").reserve(capability, request, "budget-rejection")).toThrow(
      "spend-budget-exceeded",
    );
    expectStructuredRejection("spend-budget-exceeded", "budget-rejection");
  });

  it("bounds an embedding batch by all input windows before dispatch", () => {
    const embedding = { ...capability, kind: "embedding", maxOutputTokens: 0 } as const;
    const env = {
      [QUALIFICATION_SPEND_BUDGET_USD_ENV]: "150",
      [QUALIFICATION_SPEND_LEDGER_PATH_ENV]: join(directory, "batch.db"),
    };
    const call = { ...request, maxOutputTokens: 0 };
    try {
      expect(() => reserveGatewaySpendForAttempt(env, embedding, call, "array", 2)).toThrow(
        "spend-budget-exceeded",
      );
      const hold = reserveGatewaySpendForAttempt(env, embedding, call, "scalar", 1);
      expect(hold).toBeDefined();
      hold?.settle(undefined);
    } finally {
      closeGatewaySpendBudget(gatewaySpendBudgetForEnv(env));
    }
  });

  it("admits zero output only for a validated embedding capability", () => {
    const embedding: ModelCapability = {
      ...capability,
      id: "embedding-fixture",
      kind: "embedding",
      maxOutputTokens: 0,
    };
    const reservation = budget().reserve(
      embedding,
      { modelId: embedding.id, messages: [{ role: "user", content: "private input" }] },
      "embedding-probe",
    );
    reservation.settle({
      ...response.usage,
      promptTokens: 10,
      completionTokens: 0,
    });
    expect(() =>
      budget().reserve(
        { ...capability, maxOutputTokens: 0 },
        { modelId: capability.id, messages: [] },
        "invalid-chat",
      ),
    ).toThrow("spend-bound-unavailable");
  });

  // PR #3678 review: an assumed window's stored value is the setup placeholder; the request is
  // planned against the default window, so the reservation must cover that window.
  it("reserves the planned default window for an assumed window, not the placeholder", () => {
    budget("200000").reserve(
      { ...capability, contextWindowAssumed: true },
      request,
      "assumed-window",
    );
    const reservation = events.filter((event) => event.op === "gateway.spend.reserved").at(-1);
    const proof = expectActivityLogProof(
      "gateway.spend.reserved.line",
      formatActivityLogProofLine(reservation ?? {}),
    );
    // (128,000 planned input + 20 output tokens) at 1 USD per token.
    expect(proof).toMatchObject({
      correlationId: "assumed-window",
      reservedNanoUsd: 128_020_000_000_000,
    });
  });

  it("charges the reserved bound and keeps the response when the usage report cannot be priced", () => {
    // Keiko for Quality on #3394: `measuredCharge` threw from `settle`, which runs in a `finally`,
    // and a successful model response was replaced by a raw error. The reserved upper bound stays
    // charged -- the conservative outcome -- and the settlement line names the failure.
    const hold = budget().reserve(capability, request, "unpriceable-usage");
    const reservation = events.find((event) => event.op === "gateway.spend.reserved");
    const reservedProof = expectActivityLogProof(
      "gateway.spend.reserved.line",
      formatActivityLogProofLine(reservation ?? {}),
    );
    expect(reservedProof).toMatchObject({
      correlationId: "unpriceable-usage",
      reservedNanoUsd: 120_000_000_000,
      ceilingNanoUsd: 150_000_000_000,
    });
    expect(() => {
      hold.settle({ ...response.usage, promptTokens: Number.MAX_SAFE_INTEGER });
    }).not.toThrow();
    const settlement = events.find((event) => event.op === "gateway.spend.settled");
    expect(settlement?.level).toBe("warn");
    expect(settlement?.extra).toMatchObject({
      chargedNanoUsd: 120_000_000_000,
      measured: false,
      boundExceeded: false,
    });
    expect(typeof settlement?.extra?.measurementErrorKind).toBe("string");
    const settledProof = expectActivityLogProof(
      "gateway.spend.settled.line",
      formatActivityLogProofLine(settlement ?? {}),
    );
    expect(settledProof).toMatchObject({
      correlationId: "unpriceable-usage",
      chargedNanoUsd: 120_000_000_000,
      measured: false,
      boundExceeded: false,
    });
  });

  it("does not enforce a qualification ceiling when no spend budget is configured", async () => {
    const call = vi.fn(() => Promise.resolve(response));
    const spendBudget = createGatewaySpendBudget({});
    expect(spendBudget).toBeUndefined();
    const gateway = new Gateway(config, { adapter: { call }, spendBudget });
    await expect(gateway.chat(request)).resolves.toMatchObject({ content: response.content });
    expect(call).toHaveBeenCalledOnce();
  });

  it("retains uncertain reservations across new ports and rejects overlap before provider dispatch", async () => {
    const firstBudget = budget();
    const hold = firstBudget.reserve(capability, request, "first");
    const call = vi.fn(() => Promise.resolve(response));
    const gateway = new Gateway(config, { adapter: { call }, spendBudget: budget() });
    await expect(gateway.chat(request)).rejects.toThrow("spend-budget-exceeded");
    expect(call).not.toHaveBeenCalled();
    hold.settle(undefined);
    expect(() => budget().reserve(capability, request, "restart")).toThrow("spend-budget-exceeded");
  });

  it("retains a streamed semantic failure's upper reservation when provider usage is incomplete", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(incompleteUsageToolCallStream()));
    const gateway = new Gateway(config, { fetchImpl, spendBudget: budget() });

    await expect(consumeStream(gateway.chatStream(request))).rejects.toMatchObject({
      reason: "unoffered-tool",
    });
    await expect(gateway.chat(request)).rejects.toThrow("spend-budget-exceeded");

    expect(fetchImpl).toHaveBeenCalledOnce();
    const settlement = events.find((event) => event.op === "gateway.spend.settled");
    expect(settlement?.extra).toMatchObject({ chargedNanoUsd: 120_000_000_000, measured: false });
    expect(JSON.stringify(events)).not.toContain("private");
    expect(JSON.stringify(events)).not.toContain(directory);
  });

  it.each([
    { measured: true, usage: { ...response.usage, promptTokens: 100, completionTokens: 0 } },
    { measured: false, usage: undefined },
  ])("records measured $measured when the charge equals the reservation", ({ measured, usage }) => {
    const embedding: ModelCapability = { ...capability, kind: "embedding", maxOutputTokens: 0 };
    const hold = budget().reserve(embedding, { ...request, maxOutputTokens: 0 }, "embedding-bound");
    hold.settle(usage);

    const settlement = events.find((event) => event.op === "gateway.spend.settled");
    const persisted = expectActivityLogProof(
      "gateway.spend.settled.line",
      formatActivityLogProofLine(settlement ?? {}),
    );
    expect(persisted).toMatchObject({
      correlationId: "embedding-bound",
      chargedNanoUsd: 100_000_000_000,
      boundExceeded: false,
      measured,
    });
  });

  it("settles measured usage once and lets other model sources use the same remaining budget", () => {
    const hold = budget().reserve(capability, request, "workbench");
    hold.settle(response.usage);
    hold.settle(response.usage);
    const next = budget().reserve(capability, request, "chat");
    next.settle(response.usage);
    expect(() => budget().reserve(capability, request, "sidecar")).toThrow("spend-budget-exceeded");
    expect(events.filter((event) => event.op === "gateway.spend.settled")).toHaveLength(2);
    expect(JSON.stringify(events)).not.toContain("private");
    expect(JSON.stringify(events)).not.toContain(directory);
  });

  it.each([
    {
      name: "cache input reported in a separate total",
      usage: { promptTokens: 5, totalPromptTokens: 45 },
      charge: 55_000_000_000,
      measured: true,
    },
    {
      name: "cached input already included in the prompt count",
      usage: { promptTokens: 45 },
      charge: 55_000_000_000,
      measured: true,
    },
    {
      name: "ambiguous cache input",
      usage: { promptTokens: 5, promptCacheLayoutAmbiguous: true as const },
      charge: 120_000_000_000,
      measured: false,
    },
  ])("settles $name at the configured upper input rate", ({ usage, charge, measured }) => {
    const shared = budget();
    const held = shared.reserve(capability, request, "cache-inclusive");
    held.settle({ ...response.usage, ...usage });

    expect(events.find((event) => event.op === "gateway.spend.settled")?.extra).toMatchObject({
      chargedNanoUsd: charge,
      measured,
    });
    expect(() => shared.reserve(capability, request, "after-cache-settlement")).toThrow(
      "spend-budget-exceeded",
    );
  });

  it.each([{ prompt_tokens: 10 }, { completion_tokens: 7 }])(
    "retains the reservation for a successful reply reporting only %j",
    async (usage) => {
      const shared = budget();
      const gateway = new Gateway(config, {
        spendBudget: shared,
        fetchImpl: (): Promise<Response> =>
          Promise.resolve(
            Response.json({
              choices: [{ message: { content: "Provider answer" }, finish_reason: "stop" }],
              usage,
            }),
          ),
      });

      await expect(gateway.chat(request)).resolves.toMatchObject({ content: "Provider answer" });
      expect(events.find((event) => event.op === "gateway.spend.settled")?.extra).toMatchObject({
        chargedNanoUsd: 120_000_000_000,
        measured: false,
      });
      expect(() => shared.reserve(capability, request, "after-incomplete-usage")).toThrow(
        "spend-budget-exceeded",
      );
    },
  );

  it("records a violated provider cost bound and closes the ledger against further calls", () => {
    const hold = budget().reserve(capability, request, "bounded");
    expect(() => {
      hold.settle({ ...response.usage, promptTokens: 200 });
    }).toThrow("spend-bound-unavailable");
    const event = events.find((candidate) => candidate.op === "gateway.spend.settled");
    expect(event?.extra?.chargedNanoUsd).toBe(210_000_000_000);
    expect(event?.extra?.boundExceeded).toBe(true);
    expect(() => budget().reserve(capability, request, "after-bound-violation")).toThrow(
      "spend-budget-exceeded",
    );
  });

  // Epic #3384 — this pin used to read "does not enlarge an existing budget when configuration is
  // raised after restart", forbidding a raise outright. That was too strict to be correct: the
  // configured ceiling reaches the ledger only from the local operator's own environment, so an
  // operator raising their own limit is an authorization, and refusing it left them permanently at
  // "budget exceeded" with the only recovery in deleting an undocumented file. The invariant the
  // pin actually protects is that a ceiling never grows SILENTLY, and that a ledger which broke its
  // own bound is never re-armed. Both are pinned below, and the aggregate cap on the paid
  // qualification runs is enforced independently by the frozen lane constant
  // (`MAX_AUTHORIZED_BUDGET_NANO_USD`) plus the per-flow ledger envelope assertion.
  it("raises a healthy ledger to a newly configured ceiling and records that it did", () => {
    budget().reserve(capability, request, "before-restart");
    events.length = 0;

    budget("500").reserve(capability, request, "after-restart");

    const event = events.find((candidate) => candidate.op === "gateway.spend.ceiling");
    expect(event?.level).toBe("info");
    expect(event?.extra).toMatchObject({
      disposition: "raised",
      ceilingNanoUsd: 500_000_000_000,
      configuredNanoUsd: 500_000_000_000,
    });
    const persisted = expectActivityLogProof(
      "gateway.spend.ceiling.line",
      formatActivityLogProofLine(event ?? {}),
    );
    expect(persisted).toMatchObject({
      correlationId: "after-restart",
      disposition: "raised",
      ceilingNanoUsd: 500_000_000_000,
      configuredNanoUsd: 500_000_000_000,
    });
  });

  it("keeps a ledger that broke its own cost bound closed against any configured raise", () => {
    const hold = budget().reserve(capability, request, "bounded");
    expect(() => {
      hold.settle({ ...response.usage, promptTokens: 200 });
    }).toThrow("spend-bound-unavailable");
    events.length = 0;

    expect(() => budget("500").reserve(capability, request, "after-bound-violation")).toThrow(
      "spend-budget-exceeded",
    );
    const event = events.find((candidate) => candidate.op === "gateway.spend.ceiling");
    expect(event?.level).toBe("warn");
    expect(event?.extra).toMatchObject({ disposition: "raise-refused", ceilingNanoUsd: 0 });
  });

  it("still lowers a reused ledger to a smaller configured ceiling", () => {
    budget().reserve(capability, request, "before-restart");
    events.length = 0;

    expect(() => budget("1").reserve(capability, request, "after-restart")).toThrow(
      "spend-budget-exceeded",
    );
    expect(
      events.find((candidate) => candidate.op === "gateway.spend.ceiling")?.extra,
    ).toMatchObject({ disposition: "lowered", ceilingNanoUsd: 1_000_000_000 });
  });

  it.each(["", "-1", "NaN", "50oops", "0"])(
    "refuses invalid or exhausted configured limit %s",
    (limit) => {
      expect(() => budget(limit).reserve(capability, request, "invalid")).toThrow(
        /spend-budget-(invalid|exceeded)/u,
      );
    },
  );

  it("requires durable storage and declared upper pricing before any admission", () => {
    expect(() => budget("150", "relative.db").reserve(capability, request, "path")).toThrow(
      "spend-ledger-unavailable",
    );
    expect(() =>
      budget().reserve({ ...capability, pricing: undefined }, request, "pricing"),
    ).toThrow("spend-pricing-unavailable");
    expect(() =>
      budget().reserve(capability, { ...request, maxOutputTokens: 21 }, "output"),
    ).toThrow("spend-bound-unavailable");
  });
});

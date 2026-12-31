import { deferred } from "../_support.js";
import { armRunExpiry } from "../coding-runtime/codingRunActiveClock.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ASK_HUMAN_STATUS_TOOL_NAME,
  ASK_HUMAN_TOOL_NAME,
  ASK_HUMAN_WORKBENCH_SERVER_NAME,
} from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { invokeRunTool } from "../coding-runtime/test-support/runToolRelay.js";
import { openNodeUiDatabase } from "../store/db.js";
import { createProductAskHuman, type AskHumanTurn, type ProductAskHuman } from "./product.js";
import { createUiAskHumanStore } from "./store.js";
import { protectWorkbenchReceipt } from "./workbench-delivery.js";
import { workbenchAskHumanGateway } from "./workbench-gateway.js";
import type { CodingRunToolAuthority } from "../coding-runtime/codingRunToolRelay.js";
import { workbenchStatusCall, type WorkbenchGatewayMessage } from "./workbench-native.js";
import type { WorkbenchAskHumanCheckpoint } from "./workbench-state.js";
import {
  WORKBENCH_ASK_HUMAN_ACTION,
  createWorkbenchAskHumanRun,
  isolateWorkbenchAskHuman,
  workbenchWakePrompt,
  type WorkbenchAskHumanNativeRun,
} from "./workbench-run.js";

const turn: AskHumanTurn = {
  surface: "workbench",
  runId: "workbench-run",
  scopeId: "workbench-conversation",
  correlationId: "workbench-run",
};
const question = {
  kind: "needs_source",
  question: "What version did the contract specify?",
  why: "A version is needed for review.",
};
const callId = "call_fixture";
const messageId = "msg_fixture";
const sessionId = "ses_fixture";
const server = ASK_HUMAN_WORKBENCH_SERVER_NAME;
const authority: CodingRunToolAuthority = { runId: turn.runId, currentScopes: () => [] };

function native(): {
  readonly binding: WorkbenchAskHumanNativeRun;
  readonly setHistory: (messages: readonly Readonly<Record<string, unknown>>[]) => void;
} {
  let messages: readonly Readonly<Record<string, unknown>>[] = [assistant("running")];
  return {
    binding: {
      sessionId,
      current: () => true,
      client: {
        recentMessages: () => Promise.resolve({ messages, truncated: false }),
        active: () => Promise.resolve({}),
      },
    },
    setHistory: (next): void => {
      messages = next;
    },
  };
}

function assistant(
  status: "completed" | "running",
  input: Readonly<Record<string, unknown>> = question,
  output = "",
  call = { id: callId, name: WORKBENCH_ASK_HUMAN_ACTION },
): Readonly<Record<string, unknown>> {
  return {
    id: messageId,
    type: "assistant",
    content: [
      {
        type: "tool",
        name: call.name,
        id: call.id,
        state: { status, input, content: [{ type: "text", text: output }] },
      },
    ],
  };
}

function gatewayReceipt(
  output: string,
  call = { id: callId, name: WORKBENCH_ASK_HUMAN_ACTION },
): readonly WorkbenchGatewayMessage[] {
  return [
    { role: "assistant", content: "", toolCalls: [call] },
    { role: "tool", content: output, toolCallId: call.id },
  ] as const;
}

async function nativePending(
  product: ReturnType<typeof createProductAskHuman>,
  run: ReturnType<typeof createWorkbenchAskHumanRun>,
  runtime: ReturnType<typeof native>,
): Promise<WorkbenchAskHumanCheckpoint> {
  const result = await ask(run);
  const output = JSON.stringify(result.structuredContent);
  const checkpoint = await product.store.workbenchCheckpoint(turn.runId);
  if (checkpoint === undefined) throw new Error("Expected a request bound to a native tool.");
  runtime.setHistory([assistant("completed", question, `Native display\n${output}`)]);
  const echoed = gatewayReceipt(`Native display\n\n${output}`);
  const stopped = await workbenchAskHumanGateway(product, turn.runId, echoed);
  expect(stopped.kind).toBe("stop-step");
  if (stopped.kind === "stop-step") expect(stopped.current()).toBe(true);
  return checkpoint;
}

function disk(): {
  create: () => ReturnType<typeof createProductAskHuman>;
  close: () => void;
  log: ReturnType<typeof createBufferedServerLogSink>;
} {
  const directory = mkdtempSync(join(tmpdir(), "keiko-ask-human-workbench-"));
  const path = join(directory, "ui.sqlite");
  const log = createBufferedServerLogSink();
  let db: ReturnType<typeof openNodeUiDatabase> | undefined;
  return {
    log,
    create: (): ProductAskHuman => {
      db?.close();
      db = openNodeUiDatabase(path);
      return createProductAskHuman({ store: createUiAskHumanStore(db), log, secrets: () => [] });
    },
    close: (): void => {
      db?.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

async function ask(
  run: ReturnType<typeof createWorkbenchAskHumanRun>,
  input = question,
): ReturnType<typeof invokeRunTool> {
  return invokeRunTool(
    run.mcp.wrap(undefined),
    server,
    "tools/call",
    { name: ASK_HUMAN_TOOL_NAME, arguments: input },
    turn.runId,
  );
}

async function wakeWithChildReport(
  product: ProductAskHuman,
  runtime: ReturnType<typeof native>,
  point: WorkbenchAskHumanCheckpoint,
): Promise<{
  history: readonly Record<string, unknown>[];
  messages: readonly WorkbenchGatewayMessage[];
}> {
  const wake = workbenchWakePrompt(point);
  const report = {
    type: "synthetic",
    metadata: { source: "subagent", childID: "ses_fixture_child" },
    text: '<background-result kind="subagent" sessionID="ses_fixture_child">Done</background-result>',
  };
  const user = { type: "user", id: point.wakeMessageId, text: wake };
  const messages = [
    { role: "user", content: wake },
    { role: "user", content: report.text },
  ];
  const next = (): ReturnType<typeof workbenchAskHumanGateway> =>
    workbenchAskHumanGateway(product, turn.runId, messages);
  runtime.setHistory([user]);
  expect((await next()).kind).toBe("hold");
  runtime.setHistory([user, report, { ...user, id: "another" }]);
  expect((await next()).kind).toBe("hold");
  runtime.setHistory([user, { ...report, text: "different" }]);
  expect((await next()).kind).toBe("hold");
  const history = [user, report];
  runtime.setHistory(history);
  return { history, messages };
}

it.each(["decline", "answer"] as const)(
  "resumes a %s decision when OpenCode projects a native background report after the wake",
  async (action) => {
    const fixture = disk();
    const product = fixture.create();
    const run = createWorkbenchAskHumanRun(product, turn, authority);
    try {
      const runtime = native();
      run.bind(runtime.binding);
      const point = await nativePending(product, run, runtime);
      const response = action === "decline" ? { action } : { action, text: "Version 8." };
      expect(
        await product.respond({ ...turn, requestId: point.requestId }, response, () => true),
      ).toEqual({ accepted: true });
      expect(await run.wait(new AbortController().signal)).toMatchObject({ phase: "waking" });
      const { history, messages } = await wakeWithChildReport(product, runtime, point);
      const call = workbenchStatusCall(point);
      expect(await workbenchAskHumanGateway(product, turn.runId, messages)).toMatchObject({
        kind: "status-step",
        call,
      });
      runtime.setHistory([...history, assistant("running", call.arguments, "", call)]);
      const result = await status(run, point.requestId);
      expect(result.structuredContent).toMatchObject({
        resumed: true,
        result: { status: action === "decline" ? "declined" : "answered" },
      });
      const output = JSON.stringify(result.structuredContent);
      runtime.setHistory([...history, assistant("completed", call.arguments, output, call)]);
      const exact = [...messages, ...gatewayReceipt(output, call)];
      const admitted = await workbenchAskHumanGateway(product, turn.runId, exact);
      if (admitted.kind !== "accept-receipt") throw new Error("Missing status receipt.");
      await deliverNativeReceipt(product, admitted.delivery);
      expect((await workbenchAskHumanGateway(product, turn.runId, exact)).kind).toBe(
        "retired-step",
      );
    } finally {
      await run.close();
      fixture.close();
    }
  },
);

it("binds the request to the active native tool and withholds new gateway work while parked", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  try {
    const runtime = native();
    run.bind(runtime.binding);
    expect(await ask(run, { ...question, question: "Another question" })).toMatchObject({
      isError: true,
    });
    expect(await product.store.cards(turn)).toEqual([]);
    expect(
      isolateWorkbenchAskHuman(product, turn.runId, [
        { name: WORKBENCH_ASK_HUMAN_ACTION },
        { name: "read" },
      ]),
    ).toEqual([{ name: "read" }]);
    expect(await workbenchAskHumanGateway(product, turn.runId, [])).toEqual({ kind: "continue" });
    const checkpoint = await nativePending(product, run, runtime);
    expect(checkpoint).toMatchObject({ sessionId, messageId, callId, phase: "pending" });
    expect(await workbenchAskHumanGateway(product, turn.runId, [])).toEqual({ kind: "hold" });
    expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({
      phase: "stopping",
    });
  } finally {
    await run.close();
    fixture.close();
  }
});

function status(
  run: ReturnType<typeof createWorkbenchAskHumanRun>,
  requestId: string,
): ReturnType<typeof invokeRunTool> {
  return invokeRunTool(
    run.mcp.wrap(undefined),
    server,
    "tools/call",
    { name: ASK_HUMAN_STATUS_TOOL_NAME, arguments: { requestId } },
    turn.runId,
  );
}

async function settle(
  product: ReturnType<typeof createProductAskHuman>,
  requestId: string,
): Promise<void> {
  expect(
    await product.respond(
      { ...turn, requestId },
      { action: "answer", text: "Version 8." },
      () => true,
    ),
  ).toEqual({ accepted: true });
}

async function consumeNativeWake(
  product: ReturnType<typeof createProductAskHuman>,
  run: ReturnType<typeof createWorkbenchAskHumanRun>,
  runtime: ReturnType<typeof native>,
  checkpoint: WorkbenchAskHumanCheckpoint,
): Promise<void> {
  const wake = workbenchWakePrompt(checkpoint);
  const nativeWake = { type: "user", id: checkpoint.wakeMessageId, text: wake };
  const gatewayWake = { role: "user", content: wake };
  const call = workbenchStatusCall(checkpoint);
  expect(await workbenchAskHumanGateway(product, turn.runId, [gatewayWake])).toEqual({
    kind: "hold",
  });
  runtime.setHistory([nativeWake]);
  const offered = await workbenchAskHumanGateway(product, turn.runId, [gatewayWake]);
  expect(offered).toMatchObject({ kind: "status-step", call });
  if (offered.kind === "status-step") expect(offered.current()).toBe(true);
  expect(await status(run, checkpoint.requestId)).toMatchObject({ isError: true });
  runtime.setHistory([nativeWake, assistant("running", call.arguments, "", call)]);
  const result = await status(run, checkpoint.requestId);
  expect(result.structuredContent).toMatchObject({
    resumed: true,
    result: { status: "answered", authority: "none" },
  });
  expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({ phase: "waking" });
  const output = JSON.stringify(result.structuredContent);
  runtime.setHistory([nativeWake, assistant("completed", call.arguments, output, call)]);
  const forged = [gatewayWake, ...gatewayReceipt("different receipt", call)];
  expect(await workbenchAskHumanGateway(product, turn.runId, forged)).toEqual({ kind: "hold" });
  const exact = [gatewayWake, ...gatewayReceipt(output, call)];
  const admitted = await workbenchAskHumanGateway(product, turn.runId, exact);
  if (admitted.kind !== "accept-receipt") throw new Error("Expected the bound status receipt.");
  expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({ phase: "waking" });
  expect(admitted.receipt).toEqual({ callId: call.id, content: output });
  await deliverNativeReceipt(product, admitted.delivery);
  expect(await workbenchAskHumanGateway(product, turn.runId, exact)).toEqual({
    kind: "retired-step",
  });
  expect(await workbenchAskHumanGateway(product, turn.runId, [gatewayWake])).toEqual({
    kind: "retired-step",
  });
  expect(
    await workbenchAskHumanGateway(product, turn.runId, [
      ...exact,
      { role: "user", content: "Check the next document." },
    ]),
  ).toEqual({ kind: "continue" });
  expect(await workbenchAskHumanGateway(product, turn.runId, [])).toEqual({ kind: "continue" });
  expect(product.store.unfinishedWorkbenchCheckpoints()).toEqual([]);
  expect((await status(run, checkpoint.requestId)).structuredContent?.resumed).toBe(false);
}

async function deliverNativeReceipt(
  product: ReturnType<typeof createProductAskHuman>,
  delivery: Parameters<typeof protectWorkbenchReceipt>[1],
): Promise<void> {
  const input = { promptTokens: 10, maxOutputTokens: 100 };
  const prior = vi.fn(() => ({ settle: vi.fn() }));
  const request = protectWorkbenchReceipt(
    { modelId: "fixture", messages: [], attemptAdmission: prior },
    delivery,
  );
  const rejected = protectWorkbenchReceipt(
    { modelId: "fixture", messages: [], attemptAdmission: () => undefined },
    delivery,
  );
  expect(rejected.attemptAdmission?.(input)).toBeUndefined();
  expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({ phase: "waking" });
  const notDispatched = request.attemptAdmission?.(input);
  expect(notDispatched).toBeDefined();
  expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({ phase: "sending" });
  expect(delivery.begin()).toBe(false);
  notDispatched?.settle(undefined, false, "none");
  expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({ phase: "waking" });
  const dispatched = request.attemptAdmission?.(input);
  expect(dispatched).toBeDefined();
  dispatched?.settle({ promptTokens: 10, completionTokens: 1 }, true, "observed");
  expect(await product.store.workbenchCheckpoint(turn.runId)).toBeUndefined();
  expect(prior).toHaveBeenCalledTimes(2);
}

it("preserves a parked request and accepts delivery only after the actual native status receipt", async () => {
  const fixture = disk();
  const original = fixture.create();
  const producer = createWorkbenchAskHumanRun(original, turn, authority);
  try {
    const runtime = native();
    producer.bind(runtime.binding);
    const checkpoint = await nativePending(original, producer, runtime);
    await producer.close(true);
    const product = fixture.create();
    const onWait = vi.fn();
    const status = {
      begin: (id: string): void => {
        onWait(true, id);
      },
      finish: (id: string): void => {
        onWait(false, id);
      },
    };
    const resumed = createWorkbenchAskHumanRun(product, turn, authority, status);
    try {
      resumed.bind(runtime.binding);
      const waiting = resumed.wait(new AbortController().signal);
      await settle(product, checkpoint.requestId);
      expect(await waiting).toMatchObject({
        phase: "waking",
        wakeMessageId: checkpoint.wakeMessageId,
      });
      expect(onWait.mock.calls).toEqual([
        [true, checkpoint.requestId],
        [false, checkpoint.requestId],
      ]);
      await consumeNativeWake(product, resumed, runtime, checkpoint);
      const timeline = fixture.log.events.filter(({ op }) => op === "ask-human.workbench");
      expect(
        timeline.map(({ correlationId, extra }) => [correlationId, extra?.phase, extra?.requestId]),
      ).toEqual([
        [turn.runId, "parked", checkpoint.requestId],
        [turn.runId, "waking", checkpoint.requestId],
        [turn.runId, "delivered", checkpoint.requestId],
      ]);
      expect(JSON.stringify(timeline)).not.toContain("Version 8.");
      const rebooted = product;
      await rebooted.closeInterrupted();
      const last = await rebooted.store.cards(turn);
      expect(last.at(-1)?.restart).toBeUndefined();
    } finally {
      await resumed.close();
    }
  } finally {
    try {
      await producer.close();
    } finally {
      fixture.close();
    }
  }
});

it("stores neither a request nor its checkpoint when the run loses authority during the owner read", async () => {
  const fixture = disk();
  const product = fixture.create();
  let canAct = true;
  const run = createWorkbenchAskHumanRun(product, turn, {
    runId: turn.runId,
    currentScopes: (phase) => (phase === "discovery" || canAct ? [] : undefined),
  });
  try {
    run.bind(native().binding);
    const forRun = product.store.forRun;
    vi.spyOn(product.store, "forRun").mockImplementation((...scope) => {
      const state = forRun(...scope);
      return {
        ...state,
        readRun: async (key): ReturnType<typeof state.readRun> => {
          const existing = await state.readRun(key);
          canAct = false;
          return existing;
        },
      };
    });
    expect(await ask(run)).toMatchObject({ isError: true });
    expect(await product.store.cards(turn)).toEqual([]);
    expect(product.store.unfinishedWorkbenchCheckpoints()).toEqual([]);
  } finally {
    await run.close();
    fixture.close();
  }
});

it("retires an open request when the Workbench run actually ends", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  try {
    run.bind(native().binding);
    const pending = await ask(run);
    expect(pending.structuredContent).toMatchObject({ status: "pending" });
    await run.close();
    expect(await product.store.cards(turn)).toMatchObject([{ state: "ended" }]);
    expect(product.store.unfinishedWorkbenchCheckpoints()).toEqual([]);
  } finally {
    try {
      await run.close();
    } finally {
      fixture.close();
    }
  }
});

it("interrupts a waiting turn, retires its card and leaves the next turn able to ask", async () => {
  const fixture = disk();
  const product = fixture.create();
  let ready = (): void => undefined;
  const parked = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const run = createWorkbenchAskHumanRun(product, turn, authority, {
    begin: ready,
    finish: (): void => undefined,
  });
  const lifetime = new AbortController();
  try {
    const runtime = native();
    run.bind(runtime.binding);
    await nativePending(product, run, runtime);
    const waiting = run.wait(lifetime.signal);
    try {
      await Promise.race([
        parked,
        waiting.then(() => {
          throw new Error("The wait ended before parking.");
        }),
      ]);
      await run.interrupt();
      await expect(waiting).resolves.toBeUndefined();
      expect(lifetime.signal.aborted).toBe(false);
    } finally {
      lifetime.abort();
      await Promise.allSettled([waiting]);
    }
    expect(await product.store.cards(turn)).toMatchObject([{ state: "ended" }]);
    expect(product.store.unfinishedWorkbenchCheckpoints()).toEqual([]);
    runtime.setHistory([assistant("running")]);
    expect((await ask(run)).structuredContent).toMatchObject({ status: "pending" });
  } finally {
    lifetime.abort();
    await run.close();
    fixture.close();
  }
});

it("requires the bound native tool's completed pending receipt before stopping", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  try {
    const runtime = native();
    run.bind(runtime.binding);
    const pending = await ask(run);
    expect(pending.structuredContent).toMatchObject({ status: "pending" });
    expect(
      await workbenchAskHumanGateway(
        product,
        turn.runId,
        gatewayReceipt(JSON.stringify(pending.structuredContent)),
      ),
    ).toEqual({ kind: "hold" });
    expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({ phase: "pending" });
  } finally {
    await run.close();
    fixture.close();
  }
});

it("keeps a settled answer away from the relay until the native continuation is active", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  try {
    run.bind(native().binding);
    const pending = await ask(run);
    const requestId = pending.structuredContent?.requestId;
    if (typeof requestId !== "string") throw new Error("Expected a request id.");
    await product.respond(
      { ...turn, requestId },
      { action: "answer", text: "Version 8." },
      () => true,
    );
    const reply = await invokeRunTool(
      run.mcp.wrap(undefined),
      server,
      "tools/call",
      { name: ASK_HUMAN_STATUS_TOOL_NAME, arguments: { requestId } },
      turn.runId,
    );
    expect(reply.structuredContent?.resumed).toBe(false);
    expect(reply.structuredContent).toMatchObject({ result: { status: "pending", requestId } });
    expect(await product.store.readRequest(requestId)).toMatchObject({ resumeClaimed: false });
  } finally {
    await run.close();
    fixture.close();
  }
});

it("cannot persist a request from a dispatch that outlives its interrupted turn", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  let entered = (): void => undefined;
  let release = (): void => undefined;
  const reading = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    run.bind(native().binding);
    const forRun = product.store.forRun;
    vi.spyOn(product.store, "forRun").mockImplementation((...scope) => {
      const wrapped = forRun(...scope);
      return {
        ...wrapped,
        readRun: async (key): ReturnType<typeof wrapped.readRun> => {
          entered();
          await held;
          return wrapped.readRun(key);
        },
      };
    });
    const old = ask(run);
    await reading;
    await run.interrupt();
    release();
    expect(await old).toMatchObject({ isError: true });
    expect(await product.store.cards(turn)).toEqual([]);
  } finally {
    release();
    await run.close();
    fixture.close();
  }
});

it("applies a paired Settings change to a Workbench relay that is already bound", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  try {
    run.bind(native().binding);
    expect(product.setEnabled(false, turn.correlationId, () => true)).toBe(true);
    expect(await ask(run)).toMatchObject({ isError: true });
    expect(await product.store.cards(turn)).toEqual([]);
    expect(product.setEnabled(true, turn.correlationId, () => true)).toBe(true);
    expect((await ask(run)).structuredContent).toMatchObject({ status: "pending" });
  } finally {
    await run.close();
    fixture.close();
  }
});

it("checks the current setting at the Workbench request commit and keeps an earlier card answerable", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  const enabled = (value: boolean): boolean =>
    product.setEnabled(value, turn.correlationId, () => true);
  try {
    const runtime = native();
    run.bind(runtime.binding);
    const forRun = product.store.forRun;
    const pending = await ask(run);
    const requestId = pending.structuredContent?.requestId;
    if (typeof requestId !== "string") throw new Error("Expected a request id.");
    expect(enabled(false)).toBe(true);
    await settle(product, requestId);
    expect((await product.store.readRequest(requestId))?.settlement).toBeDefined();
    expect(enabled(true)).toBe(true);
    await run.interrupt();
    const other = { ...question, question: "What version did the addendum specify?" };
    runtime.setHistory([assistant("running", other)]);
    vi.spyOn(product.store, "forRun").mockImplementation((...scope) => {
      const wrapped = forRun(...scope);
      return {
        ...wrapped,
        readRun: async (key): ReturnType<typeof wrapped.readRun> => {
          const state = await wrapped.readRun(key);
          expect(enabled(false)).toBe(true);
          return state;
        },
      };
    });
    expect((await ask(run, other)).structuredContent).toMatchObject({ status: "run_ended" });
    expect(await product.store.cards(turn)).toHaveLength(1);
  } finally {
    await run.close();
    fixture.close();
  }
});

it("does not stop the native step when gateway admission expires during the history read", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  try {
    const runtime = native();
    let admitted = true;
    const original = runtime.binding.client.recentMessages;
    run.bind({
      ...runtime.binding,
      client: {
        ...runtime.binding.client,
        recentMessages: async (...args): ReturnType<typeof original> => {
          const history = await original(...args);
          if (history.messages.length === 2) admitted = false;
          return history;
        },
      },
    });
    const pending = await ask(run);
    const output = JSON.stringify(pending.structuredContent);
    runtime.setHistory([
      { id: "old-user", type: "user" },
      assistant("completed", question, output),
    ]);
    expect(
      await workbenchAskHumanGateway(product, turn.runId, gatewayReceipt(output), () => admitted),
    ).toEqual({ kind: "refused" });
    expect(await product.store.workbenchCheckpoint(turn.runId)).toMatchObject({ phase: "pending" });
  } finally {
    await run.close();
    fixture.close();
  }
});

it("finds the same prepared wake after reopening the database before native submission", async () => {
  const fixture = disk();
  const original = fixture.create();
  const producer = createWorkbenchAskHumanRun(original, turn, authority);
  const runtime = native();
  producer.bind(runtime.binding);
  const signal = new AbortController().signal;
  try {
    const checkpoint = await nativePending(original, producer, runtime);
    await settle(original, checkpoint.requestId);
    const first = await producer.wait(signal);
    expect(first).toMatchObject({ phase: "waking", wakeMessageId: checkpoint.wakeMessageId });
    await producer.close(true);
    const reopened = fixture.create();
    const checkedOut = createWorkbenchAskHumanRun(reopened, turn, authority);
    checkedOut.bind(runtime.binding);
    try {
      expect(await checkedOut.wait(signal)).toEqual(first);
    } finally {
      await checkedOut.close();
    }
  } finally {
    await producer.close(true);
    fixture.close();
  }
});

it.each(["before wake", "at transaction"] as const)(
  "revalidates Workbench authority %s and keeps the answer",
  async (edge) => {
    const fixture = disk();
    const product = fixture.create();
    let ready = (): void => undefined;
    const parked = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const expires = Date.now() + 480 * 60_000;
    const lifetime = new AbortController();
    const run = createWorkbenchAskHumanRun(
      product,
      turn,
      {
        runId: turn.runId,
        currentScopes: () => (Date.now() < expires ? [] : undefined),
      },
      { begin: ready, finish: (): void => undefined },
    );
    try {
      const runtime = native();
      run.bind(runtime.binding);
      const checkpoint = await nativePending(product, run, runtime);
      const waiting = run.wait(lifetime.signal);
      await Promise.race([
        parked,
        waiting.then(() => {
          throw new Error("Expected an idle receipt.");
        }),
      ]);
      vi.useFakeTimers({ toFake: ["Date"] });
      if (edge === "before wake") vi.setSystemTime(expires + 1);
      else {
        const wake = product.store.recordWorkbenchWaking;
        vi.spyOn(product.store, "recordWorkbenchWaking").mockImplementation((point, check) => {
          vi.setSystemTime(expires + 1);
          return wake(point, check);
        });
      }
      await settle(product, checkpoint.requestId);
      expect(await waiting).toBe("authority-ended");
      await run.close();
      expect(await product.store.cards(turn)).toMatchObject([
        { restart: "saved", information: "Version 8." },
      ]);
      expect(await product.store.workbenchCheckpoint(turn.runId)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      lifetime.abort();
      await run.close();
      fixture.close();
    }
  },
);

it("retains a never-submitted Workbench wake when its grant expires just before sending", async () => {
  const fixture = disk();
  const product = fixture.create();
  let ready = (): void => undefined;
  const parked = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const expires = Date.now() + 480 * 60_000;
  const lifetime = new AbortController();
  const run = createWorkbenchAskHumanRun(
    product,
    turn,
    {
      runId: turn.runId,
      currentScopes: () => (Date.now() < expires ? [] : undefined),
    },
    { begin: ready, finish: (): void => undefined },
  );
  try {
    const runtime = native();
    run.bind(runtime.binding);
    const checkpoint = await nativePending(product, run, runtime);
    const waiting = run.wait(lifetime.signal);
    await Promise.race([
      parked,
      waiting.then(() => {
        throw new Error("Expected an idle receipt.");
      }),
    ]);
    vi.useFakeTimers({ toFake: ["Date"] });
    await settle(product, checkpoint.requestId);
    const wake = await waiting;
    if (!wake || wake === "authority-ended") throw new Error("Missing eligible wake.");
    expect(wake.phase).toBe("waking");
    expect(run.beforeWake(wake)).toBe(true);
    vi.setSystemTime(expires + 1);
    expect(run.beforeWake(wake)).toBe(false);
    await run.close();
    expect(await product.store.cards(turn)).toMatchObject([
      { restart: "saved", information: "Version 8." },
    ]);
    expect(await product.store.workbenchCheckpoint(turn.runId)).toBeUndefined();
  } finally {
    vi.useRealTimers();
    lifetime.abort();
    await run.close();
    fixture.close();
  }
});
it("keeps a Workbench card for manual delivery only when the authority abort precedes the answer", async () => {
  const fixture = disk();
  const product = fixture.create();
  let ready = (): void => undefined;
  const parked = new Promise<void>((resolve) => {
    ready = resolve;
  });
  const expires = Date.now() + 480 * 60_000;
  const lifetime = new AbortController();
  const run = createWorkbenchAskHumanRun(
    product,
    turn,
    {
      signal: lifetime.signal,
      runId: turn.runId,
      currentScopes: () => (Date.now() < expires ? [] : undefined),
    },
    { begin: ready, finish: (): void => undefined },
  );
  try {
    const runtime = native();
    run.bind(runtime.binding);
    const checkpoint = await nativePending(product, run, runtime);
    const waiting = run.wait(lifetime.signal);
    await Promise.race([
      parked,
      waiting.then(() => {
        throw new Error("Expected an idle receipt.");
      }),
    ]);
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    armRunExpiry(
      lifetime,
      () => expires,
      Date.now,
      (): Promise<void> => Promise.resolve(),
    );
    await vi.advanceTimersByTimeAsync(expires - Date.now() + 1);
    await expect(waiting).resolves.toBeUndefined();
    await run.close();
    expect(await product.store.cards(turn)).toMatchObject([{ state: "ended", restart: "manual" }]);
    await settle(product, checkpoint.requestId);
    expect(await product.store.cards(turn)).toMatchObject([
      { restart: "saved", information: "Version 8." },
    ]);
    expect(await product.store.workbenchCheckpoint(turn.runId)).toBeUndefined();
  } finally {
    vi.useRealTimers();
    lifetime.abort();
    await run.close();
    fixture.close();
  }
});

it.each(["before parking", "on commit"] as const)(
  "retains only the editor when Workbench admission is lost %s",
  async (edge) => {
    const fixture = disk();
    const product = fixture.create();
    const expires = Date.now() + 480 * 60_000;
    const lifetime = new AbortController();
    const run = createWorkbenchAskHumanRun(product, turn, {
      runId: turn.runId,
      currentScopes: () => (Date.now() < expires ? [] : undefined),
    });
    try {
      const runtime = native();
      run.bind(runtime.binding);
      const checkpoint = await nativePending(product, run, runtime);
      vi.useFakeTimers({ toFake: ["Date"] });
      if (edge === "before parking") vi.setSystemTime(expires + 1);
      else {
        const park = product.store.recordWorkbenchParked;
        vi.spyOn(product.store, "recordWorkbenchParked").mockImplementation((point, check) => {
          vi.setSystemTime(expires + 1);
          return park(point, check);
        });
      }
      await expect(run.wait(lifetime.signal)).resolves.toBe("authority-ended");
      await run.close();
      expect(await product.store.cards(turn)).toMatchObject([
        { state: "ended", restart: "manual" },
      ]);
      await settle(product, checkpoint.requestId);
      expect(await product.store.cards(turn)).toMatchObject([
        { restart: "saved", information: "Version 8." },
      ]);
      expect(await product.store.workbenchCheckpoint(turn.runId)).toBeUndefined();
    } finally {
      vi.useRealTimers();
      lifetime.abort();
      await run.close();
      fixture.close();
    }
  },
);

it("never detaches a newer request when idle history returns after a person's Stop", async () => {
  const fixture = disk();
  const product = fixture.create();
  const run = createWorkbenchAskHumanRun(product, turn, authority);
  const lifetime = new AbortController();
  const enter = deferred<undefined>();
  const finish = deferred<undefined>();
  try {
    const runtime = native();
    run.bind(runtime.binding);
    await nativePending(product, run, runtime);
    const history = runtime.binding.client.recentMessages;
    const pending = vi
      .spyOn(runtime.binding.client, "recentMessages")
      .mockImplementationOnce(async (...args) => {
        const first = await history(...args);
        enter.resolve(undefined);
        await finish.promise;
        return first;
      });
    const waiting = run.wait(lifetime.signal);
    await Promise.race([
      enter.promise,
      waiting.then(() => {
        throw new Error("Missing history read.");
      }),
    ]);
    await run.interrupt();
    await expect(waiting).resolves.toBeUndefined();
    runtime.setHistory([assistant("running")]);
    expect((await ask(run)).structuredContent).toMatchObject({ status: "pending" });
    const latest = await product.store.workbenchCheckpoint(turn.runId);
    if (!latest) throw new Error("Second checkpoint missing.");
    finish.resolve(undefined);
    await pending.mock.results[0]?.value;
    await new Promise<void>((done) => {
      setImmediate(done);
    });
    expect(await product.store.workbenchCheckpoint(turn.runId)).toEqual(latest);
    expect((await product.store.cards(turn)).at(-1)).toMatchObject({
      state: "open",
      requestId: latest.requestId,
    });
  } finally {
    finish.resolve(undefined);
    lifetime.abort();
    await run.close();
    fixture.close();
  }
});

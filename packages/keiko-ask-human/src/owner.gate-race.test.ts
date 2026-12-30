import { expect, it } from "vitest";
import { GUIDE, RUN, ownerFixture, target } from "./_support.js";
import { createAskHumanOwner } from "./owner.js";
import { createInMemoryAskHumanStore, createRecordingAskHumanLogSink } from "./testing.js";

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

it("withdraws a late card when presentation rejects after its request settled", async () => {
  const entered = deferred<string>();
  const released = deferred<undefined>();
  const cards = new Set<string>();
  const log = createRecordingAskHumanLogSink();
  const owner = createAskHumanOwner({
    store: createInMemoryAskHumanStore(),
    log,
    channel: {
      async present({ requestId }): Promise<void> {
        entered.resolve(requestId);
        await released.promise;
        cards.add(requestId);
        throw new Error("No delivery acknowledgement.");
      },
      withdraw(requestId): Promise<void> {
        cards.delete(requestId);
        return Promise.resolve();
      },
    },
  });
  const ask = owner.ask(RUN, GUIDE);
  const requestId = await entered.promise;
  try {
    await expect(
      owner.respond(target(requestId), { action: "answer", text: "Release notes." }),
    ).resolves.toEqual({ accepted: true });
  } finally {
    released.resolve(undefined);
  }
  await expect(ask).resolves.toEqual({ status: "pending", requestId });
  expect(cards.size).toBe(0);
  const phases = log.lines.map(({ op, extra }) => ({
    op,
    failureKind: extra?.failureKind,
    requestId: extra?.requestId,
  }));
  expect(phases).toContainEqual({
    op: "ask-human.request.failed",
    failureKind: "channel-present",
    requestId,
  });
  await expect(owner.resume(target(requestId))).resolves.toMatchObject({ resumed: true });
  await expect(owner.resume(target(requestId))).resolves.toMatchObject({ resumed: false });
});

it.each([
  { operation: "endRun", status: "run_ended" },
  { operation: "stopAsking", status: "declined" },
] as const)(
  "keeps the original request resumable across a concurrent $operation",
  async ({ operation, status }) => {
    const store = createInMemoryAskHumanStore();
    const hooks: { beforeLookup?: () => Promise<void> } = {};
    const { owner } = ownerFixture({
      store: {
        ...store,
        findSettled: async (key, digest) => {
          await hooks.beforeLookup?.();
          return store.findSettled(key, digest);
        },
      },
    });
    const result = await owner.ask(RUN, GUIDE);
    if (result.status !== "pending") throw new Error("Expected an open question.");

    hooks.beforeLookup = (): Promise<void> => owner[operation](RUN);
    await expect(owner.ask(RUN, GUIDE)).resolves.toMatchObject({ status });
    expect((await store.readRequest(result.requestId))?.resumeClaimed).toBe(false);
    await expect(owner.resume(target(result.requestId))).resolves.toMatchObject({
      resumed: true,
      result: { status, requestId: result.requestId },
    });
  },
);

it("joins a failed repeat recheck to the settled request", async () => {
  const store = createInMemoryAskHumanStore();
  let failRecheck = false;
  const { owner, log } = ownerFixture({
    store: {
      ...store,
      readRun: (key) => {
        if (failRecheck) return Promise.reject(new Error("Cannot recheck the run."));
        return store.readRun(key);
      },
      findSettled: async (key, digest) => {
        const earlier = await store.findSettled(key, digest);
        failRecheck = earlier !== undefined;
        return earlier;
      },
    },
  });
  const result = await owner.ask(RUN, GUIDE);
  if (result.status !== "pending") throw new Error("Expected an open question.");
  await owner.respond(target(result.requestId), { action: "decline" });

  const correlationId = "corr-repeat-recheck";
  await expect(owner.ask({ ...RUN, correlationId }, GUIDE)).rejects.toThrow();
  expect(log.lines.at(-1)).toMatchObject({
    op: "ask-human.request.failed",
    correlationId,
    parentCorrelationId: RUN.correlationId,
    extra: { requestId: result.requestId, failureKind: "store-read" },
  });
});

import { describe, expect, it } from "vitest";
import type { AskHumanRequestRecord, AskHumanRunRecord } from "./ports.js";
import { createInMemoryAskHumanStore } from "./testing.js";

const KEY = { surface: "chat", runId: "run-a" } as const;
const RUN: AskHumanRunRecord = {
  ...KEY,
  revision: 1,
  state: "active",
  requestCount: 1,
  openRequestId: "r-1",
};

function request(
  requestId: string,
  overrides: Partial<AskHumanRequestRecord> = {},
): AskHumanRequestRecord {
  return {
    ...KEY,
    requestId,
    revision: 1,
    kind: "needs_source",
    question: "Q?",
    why: "W.",
    repeatDigest: "d".repeat(64),
    createdAt: 0,
    correlationId: "corr-store-0001",
    presentation: "pending",
    resumeClaimed: false,
    ...overrides,
  };
}

describe("createInMemoryAskHumanStore", () => {
  it("creates only what is absent and updates only the expected revision", async () => {
    const store = createInMemoryAskHumanStore();
    await expect(
      store.commit({ run: { next: RUN }, requests: [{ next: request("r-1") }] }),
    ).resolves.toBe("committed");
    await expect(store.commit({ run: { next: RUN }, requests: [] })).resolves.toBe("conflict");
    await expect(store.commit({ requests: [{ next: request("r-1") }] })).resolves.toBe("conflict");
    await expect(
      store.commit({ run: { expectedRevision: 7, next: { ...RUN, revision: 8 } }, requests: [] }),
    ).resolves.toBe("conflict");
    await expect(
      store.commit({
        run: { expectedRevision: 1, next: { ...RUN, revision: 2, requestCount: 2 } },
        requests: [],
      }),
    ).resolves.toBe("committed");
    expect(await store.readRun(KEY)).toMatchObject({ revision: 2, requestCount: 2 });
  });

  it("applies a commit all or nothing", async () => {
    const store = createInMemoryAskHumanStore();
    await store.commit({ requests: [{ next: request("r-1") }] });
    await expect(
      store.commit({
        run: { next: RUN },
        requests: [
          { next: request("r-2") },
          { expectedRevision: 9, next: request("r-1", { revision: 10 }) },
        ],
      }),
    ).resolves.toBe("conflict");
    expect(await store.readRun(KEY)).toBeUndefined();
    expect(await store.readRequest("r-2")).toBeUndefined();
  });

  it("hands out copies, so a caller cannot change stored records", async () => {
    const store = createInMemoryAskHumanStore();
    await store.commit({
      requests: [{ next: request("r-1", { asker: { clientLabel: "Original client" } }) }],
    });
    const read = await store.readRequest("r-1");
    const label = read?.asker as { clientLabel?: string } | undefined;
    if (label === undefined) throw new Error("Missing stored client label.");
    label.clientLabel = "Changed client";
    expect((await store.readRequest("r-1"))?.asker?.clientLabel).toBe("Original client");
  });

  it("finds the latest settled request of the same run and digest only", async () => {
    const store = createInMemoryAskHumanStore();
    const settled = { outcome: "dismissed", settledAt: 1 } as const;
    await store.commit({
      requests: [
        { next: request("r-1", { settlement: settled }) },
        { next: request("r-2", { settlement: settled }) },
        { next: request("r-3") },
        { next: request("r-4", { runId: "run-b", settlement: settled }) },
        { next: request("r-5", { repeatDigest: "e".repeat(64), settlement: settled }) },
      ],
    });
    expect((await store.findSettled(KEY, "d".repeat(64)))?.requestId).toBe("r-2");
    expect(
      await store.findSettled({ surface: "workbench", runId: "run-a" }, "d".repeat(64)),
    ).toBeUndefined();
    expect((await store.listOpen("chat")).map((record) => record.requestId)).toEqual(["r-3"]);
    expect(await store.listOpen("workbench")).toEqual([]);
  });

  it("restores everything from a snapshot, as after a restart", async () => {
    const first = createInMemoryAskHumanStore();
    await first.commit({ run: { next: RUN }, requests: [{ next: request("r-1") }] });
    const second = createInMemoryAskHumanStore(first.snapshot());
    expect(await second.readRun(KEY)).toEqual(RUN);
    expect(await second.readRequest("r-1")).toEqual(request("r-1"));
  });

  it("refuses a snapshot that is not runs and requests", () => {
    for (const text of ["null", "[]", "{}", '{"runs":[]}', '{"runs":{},"requests":[]}']) {
      expect(() => createInMemoryAskHumanStore(text)).toThrow(TypeError);
    }
    expect(() => createInMemoryAskHumanStore("not json")).toThrow(SyntaxError);
  });
});

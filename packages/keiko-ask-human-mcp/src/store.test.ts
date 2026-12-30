import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createAskHumanOwner } from "@oscharko-dev/keiko-ask-human";
import {
  ASK_HUMAN_SCENARIOS,
  ASK_HUMAN_STORE_CHECKS,
  runAskHumanScenario,
} from "@oscharko-dev/keiko-ask-human/scenarios";
import {
  createRecordingAskHumanLogSink,
  createRecordingHumanChannel,
} from "@oscharko-dev/keiko-ask-human/testing";
import { expect, it } from "vitest";
import { model, question, tempState } from "./_support.js";

it("refuses the earlier preview schema without rewriting the state file", () => {
  const temp = tempState();
  try {
    const { db } = temp.open();
    db.exec("PRAGMA user_version=1");
    db.close();
    const path = join(temp.directory, "ask-human.sqlite");
    const earlier = readFileSync(path);
    expect(() => temp.open()).toThrow("Use a new private state folder");
    expect(readFileSync(path)).toEqual(earlier);
  } finally {
    temp.close();
  }
});

it.each(ASK_HUMAN_STORE_CHECKS)("SQLite store contract: $name", async (check) => {
  const state = tempState();
  let active = state.open();
  try {
    await check.run({
      emptyStore: () => Promise.resolve(active.store),
      reopen: () => {
        active.db.close();
        active = state.open();
        return Promise.resolve(active.store);
      },
    });
  } finally {
    state.close();
  }
});

it.each(ASK_HUMAN_SCENARIOS)("SQLite owner scenario: $name", async (scenario) => {
  const state = tempState();
  let active = state.open();
  try {
    await runAskHumanScenario(
      {
        createOwner: (ports) =>
          Promise.resolve(createAskHumanOwner({ store: active.store, ...ports })),
        restart: () => {
          active.db.close();
          active = state.open();
          return Promise.resolve();
        },
      },
      scenario,
    );
  } finally {
    state.close();
  }
});

it("leaves a request open and records the owning failure when SQLite is full", async () => {
  const state = tempState();
  const { db, store } = state.open();
  try {
    const channel = createRecordingHumanChannel();
    const log = createRecordingAskHumanLogSink();
    const owner = createAskHumanOwner({ store, channel, log });
    const first = await owner.ask(model, question);
    if (first.status !== "pending") throw new Error("Expected an open question.");
    db.exec("PRAGMA max_page_count=1");
    await expect(
      owner.respond(
        { surface: "standalone", requestId: first.requestId, correlationId: "answer-write" },
        { action: "answer", text: "billing ".repeat(1 << 14) },
      ),
    ).rejects.toThrow();
    expect(await store.listOpen("standalone")).toHaveLength(1);
    expect(log.lines.at(-1)).toMatchObject({
      op: "ask-human.request.failed",
      correlationId: "answer-write",
      parentCorrelationId: model.correlationId,
      errorKind: "write-failed",
      extra: { failureKind: "store-write" },
    });
    expect(JSON.stringify(log.lines)).not.toContain(question.question);
  } finally {
    state.close();
  }
});

it("reports corrupt, valid-JSON data from the durable store as a read failure", async () => {
  const state = tempState();
  const { db, store } = state.open();
  try {
    const log = createRecordingAskHumanLogSink();
    const owner = createAskHumanOwner({ store, log, channel: createRecordingHumanChannel() });
    const first = await owner.ask(model, question);
    if (first.status !== "pending") throw new Error("Expected an open question.");
    db.prepare("UPDATE requests SET record = ? WHERE id = ?").run("null", first.requestId);
    await expect(
      owner.resume({
        surface: "standalone",
        requestId: first.requestId,
        correlationId: "corrupt-read",
      }),
    ).rejects.toThrow();
    expect(log.lines.at(-1)).toMatchObject({
      op: "ask-human.request.failed",
      correlationId: "corrupt-read",
      extra: { failureKind: "resume" },
    });
  } finally {
    state.close();
  }
});

it.each([
  { path: "$.settlement.answer.material[0].unexpected", value: "private metadata" },
  { path: "$.settlement.answer.unexpected", value: "private metadata" },
  { path: "$.createdAt", value: Number.MAX_SAFE_INTEGER },
  { path: "$.createdAt", value: 1.5 },
  { path: "$.unexpected", value: "private metadata" },
])("rejects a corrupt persisted value at $path", async ({ path, value }) => {
  const state = tempState();
  const { db, store } = state.open();
  try {
    const owner = createAskHumanOwner({
      store,
      log: createRecordingAskHumanLogSink(),
      channel: createRecordingHumanChannel(),
    });
    const first = await owner.ask(model, question);
    if (first.status !== "pending") throw new Error("Expected an open question.");
    const target = {
      surface: "standalone",
      requestId: first.requestId,
      correlationId: "corrupt-field",
    } as const;
    await expect(
      owner.respond(target, {
        action: "answer",
        material: [{ text: "A text source" }],
      }),
    ).resolves.toEqual({ accepted: true });
    db.prepare("UPDATE requests SET record = json_set(record, ?, ?) WHERE id = ?").run(
      path,
      value,
      first.requestId,
    );
    await expect(owner.resume(target)).rejects.toThrow();
  } finally {
    state.close();
  }
});

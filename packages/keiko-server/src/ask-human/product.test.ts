import { waitForAskHumanSettlement } from "./settlement.js";
import { TOOL_CATALOG_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { openNodeUiDatabase } from "../store/db.js";
import { createProductAskHuman, type AskHumanTurn } from "./product.js";
import { createUiAskHumanStore } from "./store.js";

const turn: AskHumanTurn = {
  surface: "chat",
  scopeId: "chat-fixture",
  runId: "turn-fixture",
  correlationId: "ask-fixture",
};
const question = {
  kind: "needs_source",
  question: "What version is recorded in the private guide?",
  why: "The workspace contains an earlier revision.",
  reference: "Internal version guide",
};

it("keeps the window and question through a reopen and resumes only in the originating run", async () => {
  const directory = mkdtempSync(join(tmpdir(), "keiko-ask-human-product-"));
  const path = join(directory, "ui.sqlite");
  const log = createBufferedServerLogSink();
  let secret = "";
  let db = openNodeUiDatabase(path);
  const service = (): ReturnType<typeof createProductAskHuman> =>
    createProductAskHuman({ store: createUiAskHumanStore(db), log, secrets: () => [secret] });
  const listener = vi.fn();
  try {
    const product = service();
    const unsubscribe = product.observe(listener);
    const pending = await product.ask(turn, question);
    if (pending.status !== "pending") throw new Error("Expected an open request.");
    const { requestId } = pending;
    expect(listener).toHaveBeenCalledExactlyOnceWith({ surface: "chat", scopeId: turn.scopeId });
    unsubscribe();
    db.close();
    db = openNodeUiDatabase(path);
    const recovered = service();
    expect(await recovered.store.cards(turn)).toMatchObject([
      { ...question, requestId, state: "open" },
    ]);
    secret = ["Private", "fixture", "credential"].join("-");
    expect(
      await recovered.respond(
        { ...turn, requestId },
        { action: "answer", text: `Yes. ${secret}` },
        () => true,
      ),
    ).toEqual({ accepted: true });
    const wrongTurns: readonly AskHumanTurn[] = [
      { ...turn, surface: "workbench" },
      { ...turn, scopeId: "other-window" },
      { ...turn, runId: "other-turn" },
    ];
    for (const wrong of wrongTurns) {
      expect(await recovered.status(wrong, requestId)).toMatchObject({
        resumed: false,
        result: { status: "unknown_request" },
      });
    }
    const replies = await Promise.all([
      recovered.status(turn, requestId),
      recovered.status(turn, requestId),
    ]);
    expect(replies.filter(({ resumed }) => resumed)).toHaveLength(1);
    const [{ result }] = replies;
    if (result.status !== "answered") throw new Error("Expected the person's information.");
    expect(result.authority).toBe("none");
    expect(result.answer.text).toContain("Yes.");
    for (const value of [replies, await recovered.store.readRequest(requestId), log.events]) {
      expect(JSON.stringify(value)).not.toContain(secret);
    }
    expect(listener).toHaveBeenCalledTimes(1);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it("updates the remaining windows when one Ask Human observer throws", async () => {
  const db = openNodeUiDatabase(":memory:");
  const log = createBufferedServerLogSink();
  const product = createProductAskHuman({
    store: createUiAskHumanStore(db),
    log,
    secrets: () => [],
  });
  try {
    const healthy = vi.fn();
    product.observe(() => {
      throw new Error("Synthetic observer failure");
    });
    product.observe(healthy);
    const pending = await product.ask(turn, question);
    if (pending.status !== "pending") throw new Error("Expected a pending request.");
    expect(
      await product.respond(
        { ...turn, requestId: pending.requestId },
        { action: "decline" },
        () => true,
      ),
    ).toEqual({ accepted: true });
    expect(healthy.mock.calls).toEqual([
      [{ surface: turn.surface, scopeId: turn.scopeId }],
      [{ surface: turn.surface, scopeId: turn.scopeId }],
    ]);
    expect(log.events.filter(({ op }) => op === "ask-human.request.failed")).toMatchObject([
      { extra: { failureKind: "channel-present" } },
      { extra: { failureKind: "channel-withdraw" } },
    ]);
  } finally {
    db.close();
  }
});

it("does not consume an earlier answer when repeat authority lapses during lookup", async () => {
  const db = openNodeUiDatabase(":memory:");
  const store = createUiAskHumanStore(db);
  const product = createProductAskHuman({
    store,
    log: createBufferedServerLogSink(),
    secrets: () => [],
  });
  try {
    const pending = await product.ask(turn, question);
    if (pending.status !== "pending") throw new Error("Expected a pending request.");
    const { requestId } = pending;
    await product.respond(
      { ...turn, requestId },
      { action: "answer", text: "Version 8." },
      () => true,
    );
    let authorized = true;
    const forRun = store.forRun;
    vi.spyOn(store, "forRun").mockImplementation((...scope) => {
      const inside = forRun(...scope);
      return {
        ...inside,
        findSettled: async (key, digest): ReturnType<typeof inside.findSettled> => {
          const match = await inside.findSettled(key, digest);
          authorized = false;
          return match;
        },
      };
    });
    expect(await product.ask(turn, question, () => authorized)).toMatchObject({
      status: "run_ended",
    });
    expect(await product.status(turn, requestId)).toMatchObject({ resumed: true });
  } finally {
    db.close();
  }
});

it("keeps a Chat request open when the floored information exceeds the existing tool string bound", async () => {
  const db = openNodeUiDatabase(":memory:");
  const product = createProductAskHuman({
    store: createUiAskHumanStore(db),
    log: createBufferedServerLogSink(),
    secrets: () => [],
  });
  const oversized = "a".repeat(TOOL_CATALOG_LIMITS.maxStringBytes + 1);
  try {
    const pending = await product.ask(turn, question);
    if (pending.status !== "pending") throw new Error("Expected an open request.");
    const target = { ...turn, requestId: pending.requestId };
    expect(
      await product.respond(target, { action: "answer", text: oversized }, () => true),
    ).toEqual({ accepted: false, reason: "material_rejected" });
    expect(await product.store.cards(turn)).toMatchObject([{ state: "open" }]);
    expect(
      await product.respond(target, { action: "answer", text: "Version 8." }, () => true),
    ).toEqual({ accepted: true });
    expect(await product.status(turn, pending.requestId)).toMatchObject({
      resumed: true,
      result: { status: "answered", authority: "none" },
    });

    const workbench = { ...turn, surface: "workbench" as const };
    const separate = await product.ask(workbench, question);
    if (separate.status !== "pending") throw new Error("Expected an open Workbench request.");
    expect(
      await product.respond(
        { ...workbench, requestId: separate.requestId },
        { action: "answer", text: oversized },
        () => true,
      ),
    ).toEqual({ accepted: true });
  } finally {
    db.close();
  }
});

it.each(["chat", "workbench"] as const)(
  "rejects an already settled %s card from another window or run",
  async (surface) => {
    const source = {
      ...turn,
      surface,
      scopeId: surface === "chat" ? "chat-first" : "workbench-first",
    };

    const db = openNodeUiDatabase(":memory:");
    const product = createProductAskHuman({
      store: createUiAskHumanStore(db),
      log: createBufferedServerLogSink(),
      secrets: () => [],
    });
    try {
      const pending = await product.ask(source, question);
      if (pending.status !== "pending") throw new Error("Missing open card.");
      const { requestId } = pending;
      await product.respond({ ...source, requestId }, { action: "decline" }, () => true);
      for (const other of [
        { ...source, scopeId: "other-conversation" },
        { ...source, runId: "other-run" },
      ])
        await expect(
          waitForAskHumanSettlement(product, other, requestId, new AbortController().signal),
        ).rejects.toThrow("The awaiting request was lost.");
    } finally {
      db.close();
    }
  },
);

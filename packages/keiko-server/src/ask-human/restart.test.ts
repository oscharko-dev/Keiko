import type { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { chatTurnDeadlineSignal, CHAT_TURN_STOPPED_BY_PERSON } from "../chat-tool-turn-deadline.js";
import { retireFinishedChatInformation } from "./chat-lifecycle.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { openNodeUiDatabase } from "../store/db.js";
import { createProductAskHuman, type AskHumanTurn, type ProductAskHuman } from "./product.js";
import { createUiAskHumanStore } from "./store.js";

function product(db: DatabaseSync): ProductAskHuman {
  return createProductAskHuman({
    store: createUiAskHumanStore(db),
    log: createBufferedServerLogSink(),
    secrets: () => [],
  });
}

const prompt = {
  kind: "needs_source",
  question: "Which edition is required?",
  why: "The private handbook is outside this project.",
};
const information = "Edition 8.\nUse the full note.";
const current = (): boolean => true;

async function start(
  db: DatabaseSync,
  turn: AskHumanTurn,
): Promise<{
  owner: ProductAskHuman;
  target: AskHumanTurn & { requestId: string; edition: string };
}> {
  const owner = product(db);
  const request = await owner.ask(turn, prompt);
  if (request.status !== "pending") throw new Error("Missing synthetic request");
  return { owner, target: { ...turn, requestId: request.requestId, edition: "control-a" } };
}

for (const surface of ["chat", "workbench"] as const) {
  const turn = { surface, scopeId: "source-window", runId: "source-run", correlationId: "source" };

  it(`denies a stale ${surface} status claim racing retirement at final admission`, async () => {
    const db = openNodeUiDatabase(":memory:");
    try {
      const { owner, target } = await start(db, turn);
      await owner.respond(target, { action: "answer", text: information }, current);
      const read = owner.store.readRun;
      vi.spyOn(owner.store, "readRun").mockImplementationOnce(async (input) => {
        const run = await read(input);
        owner.store.detachExpired(turn);
        return run;
      });
      const reply = await owner.status(turn, target.requestId, current);
      expect(reply.resumed).toBe(false);
      expect(JSON.stringify(reply)).not.toContain(information);
      expect(await owner.store.readRequest(target.requestId)).toMatchObject({
        resumeClaimed: false,
      });
      expect(await owner.store.cards(turn)).toMatchObject([{ restart: "saved", information }]);
    } finally {
      db.close();
    }
  });

  it(`keeps an expired ${surface} question for a private draft without the old worker`, async () => {
    const db = openNodeUiDatabase(":memory:");
    try {
      const { owner, target } = await start(db, turn);
      owner.store.detachExpired(turn);
      expect(await owner.store.cards(turn)).toMatchObject([{ state: "ended", restart: "manual" }]);
      expect(owner.store.recordDraft(target, "draft", current)).toBe(false);
      expect(await owner.respond(target, { action: "answer", text: information }, current)).toEqual(
        { accepted: true },
      );
      expect(await owner.status(turn, target.requestId)).toMatchObject({ resumed: false });
      expect(await owner.store.cards(turn)).toMatchObject([{ restart: "saved", information }]);
      expect(await owner.store.readRequest(target.requestId)).toMatchObject({
        resumeClaimed: false,
      });
      expect(owner.store.recordDraft(target, "draft", current)).toBe(true);
      expect(owner.store.recordDraft(target, "sent", current)).toBe(true);
      const next = product(db);
      await next.closeInterrupted();
      expect(await next.store.cards(turn)).toMatchObject([{ restart: "sent", information }]);
      expect(next.store.recordDraft({ ...target, edition: "second" }, "draft", current)).toBe(
        false,
      );
    } finally {
      db.close();
    }
  });

  it(`closes an expired but unanswered ${surface} question on restart`, async () => {
    const db = openNodeUiDatabase(":memory:");
    try {
      const { owner, target } = await start(db, turn);
      owner.store.detachExpired(turn);
      const next = product(db);
      await next.closeInterrupted();
      expect(await next.store.cards(turn)).toMatchObject([{ state: "ended", restart: "closed" }]);
      expect(
        await next.respond(target, { action: "answer", text: information }, current),
      ).toMatchObject({ accepted: false });
    } finally {
      db.close();
    }
  });

  it(`closes an unanswered ${surface} card only at product restart`, async () => {
    const db = openNodeUiDatabase(":memory:");
    try {
      const { owner, target } = await start(db, turn);
      expect(await owner.store.cards(turn)).toMatchObject([{ state: "open" }]);
      const next = product(db);
      await next.closeInterrupted();
      expect(await next.store.cards(turn)).toMatchObject([{ state: "ended", restart: "closed" }]);
      expect(
        await next.respond(target, { action: "answer", text: information }, current),
      ).toMatchObject({ accepted: false });
      expect(next.store.hasOpenRequest(turn)).toBe(false);
      expect((await next.store.readRun(turn))?.state).toBe("ended");
    } finally {
      db.close();
    }
  });

  it(`allows one paired person to prepare a ${surface} draft and records sending separately`, async () => {
    const db = openNodeUiDatabase(":memory:");
    try {
      const { owner, target } = await start(db, turn);
      await owner.respond(target, { action: "answer", text: information }, current);
      const next = product(db);
      await next.closeInterrupted();
      expect(await next.store.cards(turn)).toMatchObject([
        { state: "sent", restart: "saved", information },
      ]);
      expect(await next.store.cards({ ...turn, scopeId: "other" })).toEqual([]);
      expect(await next.status(turn, target.requestId)).toMatchObject({
        resumed: false,
        result: { status: "unknown_request" },
      });
      const apply = (action: "draft" | "sent"): boolean =>
        next.store.recordDraft(target, action, current);
      expect(apply("sent")).toBe(false);
      expect(next.store.recordDraft({ ...target, scopeId: "other" }, "draft", current)).toBe(false);
      expect(
        next.store.recordDraft(
          { ...target, surface: surface === "chat" ? "workbench" : "chat" },
          "draft",
          current,
        ),
      ).toBe(false);
      expect(next.store.recordDraft(target, "draft", () => false)).toBe(false);
      expect(apply("draft")).toBe(true);
      expect(apply("draft")).toBe(false);
      expect(await next.store.cards(turn)).toMatchObject([{ restart: "draft", information }]);
      expect(next.store.recordDraft(target, "release", current)).toBe(true);
      expect(next.store.recordDraft({ ...target, edition: "control-b" }, "draft", current)).toBe(
        true,
      );
      expect(next.store.recordDraft({ ...target, edition: "control-b" }, "sent", current)).toBe(
        true,
      );
      expect(next.store.recordDraft(target, "release", current)).toBe(false);
      const reopened = product(db);
      await reopened.closeInterrupted();
      expect(await reopened.store.cards(turn)).toMatchObject([{ restart: "sent", information }]);
      expect(reopened.store.recordDraft(target, "draft", current)).toBe(false);
    } finally {
      db.close();
    }
  });
}

it("never lets a lost release acknowledgement clear the later draft in another editor", async () => {
  const db = openNodeUiDatabase(":memory:");
  const turn = {
    surface: "chat",
    scopeId: "window-4",
    runId: "turn-5",
    correlationId: "source",
  } as const;
  try {
    const { owner, target } = await start(db, turn);
    await owner.respond(target, { action: "answer", text: information }, current);
    const reopened = product(db);
    await reopened.closeInterrupted();
    const first = { ...target, edition: "editor-a" };
    const second = { ...target, edition: "editor-b" };
    const state = reopened.store;
    expect(state.recordDraft(first, "draft", current)).toBe(true);
    expect(state.recordDraft(first, "release", current)).toBe(true);
    expect(state.recordDraft(second, "draft", current)).toBe(true);
    expect(state.recordDraft(first, "release", current)).toBe(false);
    expect(state.recordDraft(first, "sent", current)).toBe(false);
    expect(state.recordDraft(second, "sent", current)).toBe(true);
    expect(state.recordDraft(second, "sent", current)).toBe(true);
    expect(state.recordDraft(first, "release", current)).toBe(false);
  } finally {
    db.close();
  }
});

it.each(["deadline", "stop", "shutdown"] as const)(
  "releases the Chat worker on %s and keeps only a personal reply path on expiry",
  async (event) => {
    const db = openNodeUiDatabase(":memory:");
    const turn = {
      surface: "chat",
      scopeId: "window",
      runId: "time-guard",
      correlationId: "source",
    } as const;
    try {
      const { owner, target } = await start(db, turn);
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
        const controller = new AbortController();
        setTimeout(() => {
          controller.abort(new DOMException("Test authority ended", "TimeoutError"));
        }, ms);
        return controller.signal;
      });
      const deadline = chatTurnDeadlineSignal(480 * 60_000);
      const person = new AbortController();
      if (event === "stop") person.abort(CHAT_TURN_STOPPED_BY_PERSON);
      if (event === "shutdown") person.abort("shutdown");
      const signal = AbortSignal.any([person.signal, deadline]);
      await vi.advanceTimersByTimeAsync(480 * 60_000 + 1);
      await retireFinishedChatInformation(owner, turn, signal, current);
      expect(timer).toHaveBeenCalledWith(480 * 60_000);
      if (event === "shutdown") await product(db).closeInterrupted();
      const accepted = await owner.respond(
        target,
        { action: "answer", text: information },
        current,
      );
      expect(accepted.accepted).toBe(event === "deadline");
      if (event === "deadline") {
        expect(await owner.store.cards(turn)).toMatchObject([{ restart: "saved", information }]);
        expect(await owner.status(turn, target.requestId)).toMatchObject({ resumed: false });
      } else expect(await owner.store.cards(turn)).toMatchObject([{ state: "ended" }]);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
      db.close();
    }
  },
);

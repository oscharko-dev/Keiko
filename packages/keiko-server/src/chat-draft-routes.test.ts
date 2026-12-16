import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  handleReadChatDraft,
  handleReadCodingWorkbenchDraft,
  handleSaveChatDraft,
  handleSaveCodingWorkbenchDraft,
} from "./chat-draft-routes.js";
import { API_ROUTES, type RouteContext } from "./routes.js";
import { createInMemoryUiStore } from "./store/index.js";
import type { UiStore } from "./store/types.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";

const TEXT = "Synthetic private unsent draft";
const stores: UiStore[] = [];
function fixture(): {
  deps: Parameters<typeof handleReadChatDraft>[1];
  cookie: string;
  chatId: string;
} {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("Pairing fixture failed");
  const store = createInMemoryUiStore();
  stores.push(store);
  const project = store.createProject(process.cwd());
  return {
    deps: { store, codingAppSessionChannel: channel },
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
    chatId: store.createChat(project.path, "Draft", "model").id,
  };
}
function context(cookie: string, id: string, body: unknown = {}): RouteContext {
  const req = new IncomingMessage(new Socket());
  req.headers.cookie = cookie;
  req.headers["content-type"] = "application/json";
  req.push(JSON.stringify(body));
  req.push(null);
  return {
    req,
    res: new ServerResponse(req),
    params: { id },
    url: new URL(`http://localhost/api/chats/${id}/draft`),
    correlationId: "draft-test",
  };
}
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  resetServerLogger();
  vi.restoreAllMocks();
});

describe("private chat draft routes", () => {
  it("mounts authenticated reads and writes and retains the draft across requests", async () => {
    const { deps, cookie, chatId } = fixture();
    expect(API_ROUTES.some((route) => route.handler === handleReadChatDraft)).toBe(true);
    expect(API_ROUTES.some((route) => route.handler === handleSaveChatDraft)).toBe(true);
    expect((await handleReadChatDraft(context(cookie, chatId), deps)).body).toEqual({
      text: "",
      revision: 0,
    });
    const saved = await handleSaveChatDraft(
      context(cookie, chatId, { text: TEXT, expectedRevision: 0 }),
      deps,
    );
    expect(saved).toMatchObject({
      status: 200,
      body: { text: TEXT, revision: 1 },
      headers: { "Cache-Control": "no-store" },
    });
    expect((await handleReadChatDraft(context(cookie, chatId), deps)).body).toEqual(saved.body);
    expect(
      (
        await handleSaveChatDraft(
          context(cookie, chatId, { text: "stale", expectedRevision: 0 }),
          deps,
        )
      ).status,
    ).toBe(409);
    expect(deps.store.readChatDraft(chatId).text).toBe(TEXT);
  });

  it("refuses unpaired and revoked sessions before accessing draft content", async () => {
    const { deps, cookie, chatId } = fixture();
    const read = vi.spyOn(deps.store, "readChatDraft");
    const save = vi.spyOn(deps.store, "updateChatDraft");
    for (const handler of [handleReadChatDraft, handleSaveChatDraft])
      expect((await handler(context("", chatId), deps)).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
    const pending = handleSaveChatDraft(
      context(cookie, chatId, { text: TEXT, expectedRevision: 0 }),
      deps,
    );
    deps.codingAppSessionChannel?.signOut(cookie.split("=")[1]);
    expect((await pending).status).toBe(404);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { text: 42, expectedRevision: 0 },
    { text: "", expectedRevision: "0" },
    { text: "", expectedRevision: -1 },
    { text: "😀".repeat(64_001), expectedRevision: 0 },
  ])("rejects malformed or oversized content without a write", async (body) => {
    const { deps, cookie, chatId } = fixture();
    expect((await handleSaveChatDraft(context(cookie, chatId, body), deps)).status).toBe(400);
    expect(deps.store.readChatDraft(chatId)).toEqual({ text: "", revision: 0 });
  });

  it("bounds raw JSON while allowing escaped text within the canonical text limit", async () => {
    const { deps, cookie, chatId } = fixture();
    expect(
      (
        await handleSaveChatDraft(
          context(cookie, chatId, { text: "\u0000".repeat(256_000), expectedRevision: 0 }),
          deps,
        )
      ).status,
    ).toBe(200);
    expect(
      (await handleSaveChatDraft(context(cookie, chatId, { extra: "a".repeat(1_540_000) }), deps))
        .status,
    ).toBe(413);
    expect((await handleReadChatDraft(context(cookie, "missing"), deps)).status).toBe(404);
  });

  it("records body-free lifecycle evidence for success, rejection and storage failure", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie, chatId } = fixture();
    await handleSaveChatDraft(context(cookie, chatId, { text: TEXT, expectedRevision: 0 }), deps);
    await handleReadChatDraft(context("", chatId), deps);
    vi.spyOn(deps.store, "readChatDraft").mockImplementation(() => {
      throw new Error("private database detail");
    });
    await expect(handleReadChatDraft(context(cookie, chatId), deps)).rejects.toThrow(
      "private database detail",
    );
    const events = sink.events.filter((entry) => entry.op === "chat.draft.operation");
    expect(events.map((entry) => entry.extra?.phase)).toEqual([
      "started",
      "completed",
      "started",
      "rejected",
      "started",
      "failed",
    ]);
    for (const event of events)
      expectActivityLogProof("chat.draft.operation.lifecycle", formatActivityLogProofLine(event));
    expect(JSON.stringify(events)).not.toContain(TEXT);
    expect(JSON.stringify(events)).not.toContain(chatId);
    expect(JSON.stringify(events)).not.toContain("private database detail");
  });
});

describe("private Coding Workbench draft routes", () => {
  const WINDOW_ID = "coding";

  it("commits the composer and retires a handoff together, even after an acknowledgement is lost", async () => {
    const { deps, cookie } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const binding = "a".repeat(64);
    const receipt = `handoff-settled:${binding}`;
    const reviewText = `${binding}\nMy edited excerpt`;
    const baseline = { text: "My draft", expectedRevision: 0 };
    await handleSaveCodingWorkbenchDraft(context(cookie, composer, baseline), deps);
    await handleSaveCodingWorkbenchDraft(
      context(cookie, review, { text: binding, expectedRevision: 0 }),
      deps,
    );
    await handleSaveCodingWorkbenchDraft(
      context(cookie, review, { text: reviewText, expectedRevision: 1 }),
      deps,
    );
    const attempted = {
      text: "My draft\n\nMy edited excerpt",
      expectedRevision: 0,
      handoff: { binding, expectedReviewRevision: 2, action: "add" },
    };
    expect(
      (await handleSaveCodingWorkbenchDraft(context(cookie, composer, attempted), deps)).status,
    ).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: reviewText,
      revision: 2,
    });
    const admitted = { ...attempted, expectedRevision: 1 };
    const saved = await handleSaveCodingWorkbenchDraft(context(cookie, composer, admitted), deps);
    expect(saved).toMatchObject({ status: 200, body: { text: admitted.text, revision: 2 } });
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: receipt,
      revision: 3,
    });
    expect(
      (await handleSaveCodingWorkbenchDraft(context(cookie, composer, admitted), deps)).body,
    ).toEqual(saved.body);
  });

  it.each(["pending excerpt", "settled receipt"] as const)(
    "refuses stale Add even after the caller reads a newer handoff's %s",
    async (reviewState) => {
      const { deps, cookie } = fixture();
      const composer = "coding-slot-1";
      const review = "coding-handoff-slot-1";
      const newer = "b".repeat(64);
      const reviewText =
        reviewState === "pending excerpt" ? `${newer}\nNew excerpt` : `handoff-settled:${newer}`;
      await handleSaveCodingWorkbenchDraft(
        context(cookie, composer, {
          text: "The old excerpt was already added",
          expectedRevision: 0,
        }),
        deps,
      );
      await handleSaveCodingWorkbenchDraft(
        context(cookie, review, { text: newer, expectedRevision: 0 }),
        deps,
      );
      const latestReview =
        reviewState === "pending excerpt"
          ? await handleSaveCodingWorkbenchDraft(
              context(cookie, review, { text: reviewText, expectedRevision: 1 }),
              deps,
            )
          : await handleSaveCodingWorkbenchDraft(
              context(cookie, composer, {
                text: "",
                expectedRevision: 0,
                handoff: { binding: newer, expectedReviewRevision: 1, action: "dismiss" },
              }),
              deps,
            );
      expect(latestReview.status).toBe(200);
      const savedReview = await handleReadCodingWorkbenchDraft(context(cookie, review), deps);
      expect(savedReview.body).toEqual({ text: reviewText, revision: 2 });
      const request = {
        text: "The old excerpt was already added\n\nOld excerpt again",
        expectedRevision: 1,
        handoff: { binding: "a".repeat(64), expectedReviewRevision: 2, action: "add" },
      };
      expect(
        (await handleSaveCodingWorkbenchDraft(context(cookie, composer, request), deps)).status,
      ).toBe(409);
      if (reviewState === "pending excerpt") {
        const staleClaim = { text: request.handoff.binding, expectedRevision: 2 };
        expect(
          (await handleSaveCodingWorkbenchDraft(context(cookie, review, staleClaim), deps)).status,
        ).toBe(409);
      }
      const staleEdit = {
        text: `${request.handoff.binding}\nReplayed excerpt`,
        expectedRevision: 2,
      };
      expect(
        (await handleSaveCodingWorkbenchDraft(context(cookie, review, staleEdit), deps)).status,
      ).toBe(409);
      const dismissal = { ...request, handoff: { ...request.handoff, action: "dismiss" } };
      expect(
        (await handleSaveCodingWorkbenchDraft(context(cookie, composer, dismissal), deps)).status,
      ).toBe(200);
      expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual(
        savedReview.body,
      );
      expect((await handleReadCodingWorkbenchDraft(context(cookie, composer), deps)).body).toEqual({
        text: "The old excerpt was already added",
        revision: 1,
      });
    },
  );

  it("retains a settled handoff receipt after the slot accepts another handoff", async () => {
    const { deps, cookie } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const first = "a".repeat(64);
    const second = "b".repeat(64);
    const save = (key: string, value: unknown): ReturnType<typeof handleSaveCodingWorkbenchDraft> =>
      handleSaveCodingWorkbenchDraft(context(cookie, key, value), deps);
    const admitted = {
      text: "First excerpt",
      expectedRevision: 0,
      handoff: { binding: first, expectedReviewRevision: 1, action: "add" },
    };
    expect((await save(review, { text: first, expectedRevision: 0 })).status).toBe(200);
    expect((await save(composer, admitted)).status).toBe(200);
    expect((await save(review, { text: second, expectedRevision: 2 })).status).toBe(200);

    expect(await save(composer, admitted)).toMatchObject({
      status: 200,
      body: { text: admitted.text, revision: 1 },
    });
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: second,
      revision: 3,
    });
    const dismissed = {
      text: "",
      expectedRevision: 1,
      handoff: { binding: second, expectedReviewRevision: 3, action: "dismiss" },
    };
    expect((await save(composer, dismissed)).status).toBe(200);
    expect((await save(review, { text: first, expectedRevision: 4 })).status).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: `handoff-settled:${second}`,
      revision: 4,
    });
  });

  it("records an unclaimed Dismiss before a delayed claim can write the same handoff", async () => {
    const { deps, cookie } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const binding = "d".repeat(64);
    const dismissal = {
      text: "",
      expectedRevision: 0,
      handoff: { binding, expectedReviewRevision: 0, action: "dismiss" },
    };
    expect(
      (await handleSaveCodingWorkbenchDraft(context(cookie, composer, dismissal), deps)).status,
    ).toBe(200);
    expect(
      (
        await handleSaveCodingWorkbenchDraft(
          context(cookie, review, { text: binding, expectedRevision: 0 }),
          deps,
        )
      ).status,
    ).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: "",
      revision: 0,
    });
  });

  it("does not acknowledge Add after the exact handoff was dismissed", async () => {
    const { deps, cookie } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const binding = "e".repeat(64);
    const save = (key: string, value: unknown): ReturnType<typeof handleSaveCodingWorkbenchDraft> =>
      handleSaveCodingWorkbenchDraft(context(cookie, key, value), deps);
    const base = { expectedRevision: 0, handoff: { binding, expectedReviewRevision: 1 } };
    expect((await save(review, { text: binding, expectedRevision: 0 })).status).toBe(200);
    const dismissed = { ...base, text: "", handoff: { ...base.handoff, action: "dismiss" } };
    expect((await save(composer, dismissed)).status).toBe(200);
    const add = { ...base, text: "Stale addition", handoff: { ...base.handoff, action: "add" } };
    expect((await save(composer, add)).status).toBe(409);
    expect((await save(composer, dismissed)).status).toBe(200);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, composer), deps)).body).toEqual({
      text: "",
      revision: 0,
    });
  });

  it("keeps handoff edits separate from the composer and other slots", async () => {
    const { deps, cookie } = fixture();
    const reviewKey = "coding-handoff-slot-1";
    const binding = "c".repeat(64);
    const excerpt = `${binding}\n${TEXT}`;
    const claim = await handleSaveCodingWorkbenchDraft(
      context(cookie, reviewKey, { text: binding, expectedRevision: 0 }),
      deps,
    );
    expect(claim).toMatchObject({ status: 200, body: { text: binding, revision: 1 } });
    const edit = await handleSaveCodingWorkbenchDraft(
      context(cookie, reviewKey, { text: excerpt, expectedRevision: 1 }),
      deps,
    );
    expect(edit.status).toBe(200);
    expect(
      (await handleReadCodingWorkbenchDraft(context(cookie, reviewKey), deps)).body,
    ).toMatchObject({ text: excerpt, revision: 2 });
    for (const otherKey of ["coding-slot-1", "coding-handoff-slot-2"]) {
      expect((await handleReadCodingWorkbenchDraft(context(cookie, otherKey), deps)).body).toEqual({
        text: "",
        revision: 0,
      });
    }
    expect(
      (await handleReadCodingWorkbenchDraft(context(cookie, "coding-handoff-slot-16"), deps))
        .status,
    ).toBe(404);
    expect((await handleReadCodingWorkbenchDraft(context("", reviewKey), deps)).status).toBe(404);
  });

  it("mounts authenticated reads and writes and restores the composer text after a reload", async () => {
    const { deps, cookie } = fixture();
    expect(API_ROUTES.some((route) => route.handler === handleReadCodingWorkbenchDraft)).toBe(true);
    expect(API_ROUTES.some((route) => route.handler === handleSaveCodingWorkbenchDraft)).toBe(true);
    const saved = await handleSaveCodingWorkbenchDraft(
      context(cookie, WINDOW_ID, { text: TEXT, expectedRevision: 0 }),
      deps,
    );
    expect(saved).toMatchObject({
      status: 200,
      body: { text: TEXT, revision: 1 },
      headers: { "Cache-Control": "no-store" },
    });
    expect((await handleReadCodingWorkbenchDraft(context(cookie, WINDOW_ID), deps)).body).toEqual(
      saved.body,
    );
    expect(
      (
        await handleSaveCodingWorkbenchDraft(
          context(cookie, WINDOW_ID, { text: "stale", expectedRevision: 0 }),
          deps,
        )
      ).status,
    ).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, "chat-x"), deps)).status).toBe(
      404,
    );
  });

  it("refuses an unpaired session before reading and records the surface body-free", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie } = fixture();
    const read = vi.spyOn(deps.store, "readCodingWorkbenchDraft");
    expect((await handleReadCodingWorkbenchDraft(context("", WINDOW_ID), deps)).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    await handleSaveCodingWorkbenchDraft(
      context(cookie, WINDOW_ID, { text: TEXT, expectedRevision: 0 }),
      deps,
    );
    const events = sink.events.filter((entry) => entry.op === "chat.draft.operation");
    expect(events.map((entry) => [entry.extra?.surface, entry.extra?.phase])).toEqual([
      ["coding-workbench", "started"],
      ["coding-workbench", "rejected"],
      ["coding-workbench", "started"],
      ["coding-workbench", "completed"],
    ]);
    for (const event of events)
      expectActivityLogProof("chat.draft.operation.lifecycle", formatActivityLogProofLine(event));
    expect(JSON.stringify(events)).not.toContain(TEXT);
    // The singleton window id is also a word of the closed surface name: blank that one value and
    // the id must appear nowhere else in any field, message or op of the lifecycle.
    const withoutSurface = JSON.stringify(events).replaceAll('"coding-workbench"', '""');
    expect(withoutSurface).not.toContain(WINDOW_ID);
  });
});

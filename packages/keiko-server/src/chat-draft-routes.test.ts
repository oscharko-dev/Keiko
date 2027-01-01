import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultGitProcessRunner } from "@oscharko-dev/keiko-git";
import { createRunRegistry, buildRedactor, type UiHandlerDeps } from "./index.js";
import { handleGitStatus } from "./gitRoutes.js";
import { IncomingMessage, ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import { Socket } from "node:net";
import { DatabaseSync } from "node:sqlite";
import {
  codingWorkbenchRequestDraftId,
  codingWorkbenchReviewDraftId,
  type CodingWorkbenchHandoffSource,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  handleReadGitCommitDraft,
  handleSaveGitCommitDraft,
  handleReadChatDraft,
  handleReadCodingWorkbenchDraft,
  handleSaveChatDraft,
  handleSaveCodingWorkbenchDraft,
} from "./chat-draft-routes.js";
import { API_ROUTES, type RouteContext, type RouteResult } from "./routes.js";
import { buildUiStoreOverDatabase, runMigrations } from "./store/index.js";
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
  db: DatabaseSync;
} {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("Pairing fixture failed");
  const db = new DatabaseSync(":memory:");
  runMigrations(db);
  const store = buildUiStoreOverDatabase(db);
  stores.push(store);
  const project = store.createProject(process.cwd());
  return {
    deps: { store, codingAppSessionChannel: channel },
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
    chatId: store.createChat(project.path, "Draft", "model").id,
    db,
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

  it("records a late authenticated save settled by a canonical user row without its content", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie, chatId, db } = fixture();
    const writeId = "88809b7e-3c90-4ce8-9d8b-5ba58fbf78a1";
    const { store } = deps;
    store.admitChatTurn(
      "turn",
      {
        chatId,
        role: "user",
        content: TEXT,
        timestamp: 100,
        runId: undefined,
        workflowId: undefined,
        workflowStatus: undefined,
        shortResult: undefined,
        taskType: undefined,
      },
      { identityContent: TEXT, draftSubmission: { writeId } },
    );
    const saved = await handleSaveChatDraft(
      context(cookie, chatId, {
        text: TEXT,
        expectedRevision: 0,
        composerWrite: { id: writeId, retainedChars: 0 },
      }),
      deps,
    );
    expect(saved).toMatchObject({
      status: 200,
      body: { text: "", revision: 1, submissionSettled: true },
    });
    expect((await handleReadChatDraft(context(cookie, chatId), deps)).body).toEqual(saved.body);
    const evidence = sink.events.filter(
      (line) => line.op === "chat.draft.operation" && line.extra?.submission === "accepted-turn",
    );
    expect(evidence).toMatchObject([
      {
        correlationId: "draft-test",
        extra: { action: "save", phase: "completed", httpStatus: 200 },
      },
      {
        correlationId: "draft-test",
        extra: { action: "read", phase: "completed", httpStatus: 200 },
      },
    ]);
    expect(JSON.stringify(evidence)).not.toContain(TEXT);
    expect(JSON.stringify(evidence)).not.toContain(writeId);
    store.failChatTurn(chatId, "turn", "cancelled");
    expect(db.prepare("SELECT text FROM chat_drafts WHERE chat_id = ?").get(chatId)?.text).toBe("");
    expect(store.readChatDraft(chatId)).toEqual({ text: "", revision: 1 });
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

  it("records a draft request a full disk refused with the status the person gets", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie, chatId } = fixture();
    vi.spyOn(deps.store, "readChatDraft").mockImplementation(() => {
      throw Object.assign(new Error("full"), { errcode: 13 });
    });
    await expect(handleReadChatDraft(context(cookie, chatId), deps)).rejects.toThrow("full");
    const lines = sink.events.filter((entry) => entry.op === "chat.draft.operation");
    expect(lines.at(-1)?.extra).toMatchObject({ phase: "failed", httpStatus: 507 });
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

function handoffClaimFixture(
  chatId: string,
  id: string,
  expectedRevision: number,
): {
  readonly text: string;
  readonly expectedRevision: number;
  readonly handoffClaim: CodingWorkbenchHandoffSource;
} {
  const handoffClaim = {
    id,
    chatId,
    messageId: "source-1",
    projectPath: process.cwd(),
    version: 1,
  };
  return {
    text: createHash("sha256").update(JSON.stringify(handoffClaim)).digest("hex"),
    expectedRevision,
    handoffClaim,
  };
}

describe("private Coding Workbench draft routes", () => {
  const WINDOW_ID = "coding";

  it("commits the composer and retires a handoff together, even after an acknowledgement is lost", async () => {
    const { deps, cookie, chatId } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const claim = handoffClaimFixture(chatId, "first", 0);
    const binding = claim.text;
    const receipt = `handoff-settled:${binding}`;
    const reviewText = `${binding}\nMy edited excerpt`;
    const baseline = { text: "My draft", expectedRevision: 0 };
    await handleSaveCodingWorkbenchDraft(context(cookie, composer, baseline), deps);
    await handleSaveCodingWorkbenchDraft(context(cookie, review, claim), deps);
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
      handoffSource: claim.handoffClaim,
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
      const { deps, cookie, chatId } = fixture();
      const composer = "coding-slot-1";
      const review = "coding-handoff-slot-1";
      const claim = handoffClaimFixture(chatId, "newer", 0);
      const newer = claim.text;
      const reviewText =
        reviewState === "pending excerpt" ? `${newer}\nNew excerpt` : `handoff-settled:${newer}`;
      await handleSaveCodingWorkbenchDraft(
        context(cookie, composer, {
          text: "The old excerpt was already added",
          expectedRevision: 0,
        }),
        deps,
      );
      await handleSaveCodingWorkbenchDraft(context(cookie, review, claim), deps);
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
      expect(savedReview.body).toEqual({
        text: reviewText,
        revision: 2,
        ...(reviewState === "pending excerpt" ? { handoffSource: claim.handoffClaim } : {}),
      });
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

  it("refuses a stale Close after a claim commits before its layout acknowledgement", async () => {
    const { deps, cookie, chatId } = fixture();
    const review = "coding-handoff-slot-1";
    const read = (): Promise<RouteResult> =>
      handleReadCodingWorkbenchDraft(context(cookie, review), deps);
    const save = (update: unknown): Promise<RouteResult> =>
      handleSaveCodingWorkbenchDraft(context(cookie, review, update), deps);
    expect((await read()).body).toEqual({ text: "", revision: 0 });
    const winning = handoffClaimFixture(chatId, "winning-claim", 0);
    expect((await save(winning)).status).toBe(200);
    expect((await save({ text: "", expectedRevision: 0, closeHandoff: true })).status).toBe(409);
    expect((await save({ text: "", expectedRevision: 1, closeHandoff: true })).status).toBe(409);
    expect((await read()).body).toEqual({
      text: winning.text,
      revision: 1,
      handoffSource: winning.handoffClaim,
    });
  });

  it("advances an empty review on Close and refuses a claim sampled before it", async () => {
    const { deps, cookie, chatId } = fixture();
    const review = "coding-handoff-slot-1";
    const save = (update: unknown): Promise<RouteResult> =>
      handleSaveCodingWorkbenchDraft(context(cookie, review, update), deps);
    const earlier = handoffClaimFixture(chatId, "before-close", 0);
    const closing = { text: "", expectedRevision: 0, closeHandoff: true };
    expect(await save(closing)).toMatchObject({
      status: 200,
      body: { text: "", revision: 1 },
    });
    expect((await save(earlier)).status).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: "",
      revision: 1,
    });
    const later = handoffClaimFixture(chatId, "after-close", 1);
    expect(await save(later)).toMatchObject({
      status: 200,
      body: { text: later.text, revision: 2, handoffSource: later.handoffClaim },
    });
  });

  it("records the exact paired Close decision apart from an ordinary composer save", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie, chatId } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const save = (key: string, value: unknown, correlationId: string): Promise<RouteResult> =>
      handleSaveCodingWorkbenchDraft({ ...context(cookie, key, value), correlationId }, deps);
    const close = { text: "", expectedRevision: 0, closeHandoff: true };
    const claim = handoffClaimFixture(chatId, "private-competing-source", 1);

    expect(
      (await save(composer, { text: TEXT, expectedRevision: 0 }, "composer-save")).status,
    ).toBe(200);
    expect((await save(review, close, "close-acknowledged")).status).toBe(200);
    expect((await save(review, claim, "claim-save")).status).toBe(200);
    expect((await save(review, close, "close-stale")).status).toBe(409);
    expect((await save(review, { ...close, expectedRevision: 2 }, "close-pending")).status).toBe(
      409,
    );
    expect((await handleSaveCodingWorkbenchDraft(context("", review, close), deps)).status).toBe(
      404,
    );

    const events = sink.events.filter((entry) => entry.op === "chat.draft.operation");
    expect(
      events
        .filter((event) => event.extra?.phase !== "started")
        .map((event) => [
          event.correlationId,
          event.extra?.action,
          event.extra?.surface,
          event.extra?.httpStatus,
          event.extra?.saveOperation,
          event.extra?.closeDecision,
        ]),
    ).toEqual([
      ["composer-save", "save", "coding-workbench", 200, undefined, undefined],
      ["close-acknowledged", "save", "coding-workbench", 200, "close", "acknowledged"],
      ["claim-save", "save", "coding-workbench", 200, undefined, undefined],
      ["close-stale", "save", "coding-workbench", 409, "close", "stale-revision"],
      ["close-pending", "save", "coding-workbench", 409, "close", "pending-review"],
      ["draft-test", "save", "coding-workbench", 404, undefined, undefined],
    ]);
    for (const event of events)
      expectActivityLogProof("chat.draft.operation.lifecycle", formatActivityLogProofLine(event));
    const serialized = JSON.stringify(events);
    for (const privateValue of [
      TEXT,
      chatId,
      composer,
      review,
      claim.text,
      "private-competing-source",
      cookie,
    ])
      expect(serialized).not.toContain(privateValue);
  });

  it("keeps the settled receipt and composer when the paired review acknowledges Close", async () => {
    const { deps, cookie, chatId } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const save = (key: string, value: unknown): Promise<RouteResult> =>
      handleSaveCodingWorkbenchDraft(context(cookie, key, value), deps);
    const claim = handoffClaimFixture(chatId, "dismissed-before-close", 0);
    const marker = `handoff-settled:${claim.text}`;
    expect((await save(composer, { text: TEXT, expectedRevision: 0 })).status).toBe(200);
    expect((await save(review, claim)).status).toBe(200);
    const dismiss = {
      text: "",
      expectedRevision: 0,
      handoff: { binding: claim.text, expectedReviewRevision: 1, action: "dismiss" },
    };
    expect((await save(composer, dismiss)).status).toBe(200);
    const closing = { text: "", expectedRevision: 2, closeHandoff: true };
    expect((await save(composer, closing)).status).toBe(400);
    expect((await save(review, { ...closing, handoff: dismiss.handoff })).status).toBe(400);
    expect((await handleSaveCodingWorkbenchDraft(context("", review, closing), deps)).status).toBe(
      404,
    );
    expect(await save(review, closing)).toMatchObject({
      status: 200,
      body: { text: marker, revision: 3 },
    });
    expect((await save(review, { ...claim, expectedRevision: 3 })).status).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: marker,
      revision: 3,
    });
    expect((await handleReadCodingWorkbenchDraft(context(cookie, composer), deps)).body).toEqual({
      text: TEXT,
      revision: 1,
    });
  });

  it("requires bound source coordinates before claiming a previously empty slot", async () => {
    const { deps, cookie } = fixture();
    const review = "coding-handoff-slot-1";
    const claim = { text: "b".repeat(64), expectedRevision: 0 };
    expect(
      (await handleSaveCodingWorkbenchDraft(context(cookie, review, claim), deps)).status,
    ).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: "",
      revision: 0,
    });
  });

  it("retains edits on an already-owned review from before source coordinates were stored", async () => {
    const { deps, cookie, db } = fixture();
    const review = "coding-handoff-slot-1";
    const binding = "a".repeat(64);
    db.prepare(
      `INSERT INTO coding_workbench_drafts (window_id, text, revision) VALUES (?, ?, ?)`,
    ).run(review, binding, 3);
    const edited = `${binding}\nAn edited legacy handoff`;
    const saved = await handleSaveCodingWorkbenchDraft(
      context(cookie, review, { text: edited, expectedRevision: 3 }),
      deps,
    );
    expect(saved).toMatchObject({ status: 200, body: { text: edited, revision: 4 } });
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: edited,
      revision: 4,
    });
  });

  it("commits the reused slot's claim and immutable source together through the paired route", async () => {
    const { deps, cookie, chatId } = fixture();
    const original = handoffClaimFixture(chatId, "older-handoff", 0);
    const old = original.text;
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const claim = handoffClaimFixture(chatId, "new-handoff", 2);
    const { handoffClaim: source, text: binding } = claim;
    const put = (id: string, update: unknown): Promise<RouteResult> =>
      handleSaveCodingWorkbenchDraft(context(cookie, id, update), deps);
    const read = (id: string): Promise<RouteResult> =>
      handleReadCodingWorkbenchDraft(context(cookie, id), deps);
    expect((await put(review, original)).status).toBe(200);
    expect(
      (
        await put(composer, {
          text: "",
          expectedRevision: 0,
          handoff: {
            action: "dismiss",
            binding: old,
            expectedReviewRevision: 1,
          },
        })
      ).status,
    ).toBe(200);
    expect((await put(composer, claim)).status).toBe(400);
    expect((await put(review, { ...claim, text: old })).status).toBe(400);
    expect((await put(review, claim)).status).toBe(200);
    expect((await read(review)).body).toEqual({
      text: binding,
      revision: 3,
      handoffSource: source,
    });
    expect((await read("coding-handoff-slot-2")).body).toEqual({ text: "", revision: 0 });
    expect((await read(`coding-handoff-source-${review}`)).status).toBe(404);

    const other = handoffClaimFixture(chatId, "another-handoff", 3);
    const { handoffClaim: otherSource, text: otherBinding } = other;
    expect((await put(review, other)).status).toBe(409);
    expect((await put(review, { text: old, expectedRevision: 2 })).status).toBe(409);
    const edited = `${binding}\nA private edited excerpt`;
    expect((await put(review, { text: edited, expectedRevision: 3 })).status).toBe(200);
    expect((await read(review)).body).toEqual({ text: edited, revision: 4, handoffSource: source });
    expect(
      (
        await put(composer, {
          text: "",
          expectedRevision: 0,
          handoff: {
            action: "dismiss",
            binding,
            expectedReviewRevision: 4,
          },
        })
      ).status,
    ).toBe(200);
    expect((await read(review)).body).toEqual({ text: `handoff-settled:${binding}`, revision: 5 });
    expect((await put(review, { ...claim, expectedRevision: 5 })).status).toBe(409);
    expect((await put(review, { ...other, expectedRevision: 5 })).status).toBe(200);
    expect((await put(review, { ...claim, expectedRevision: 5 })).status).toBe(409);
    expect((await read(review)).body).toEqual({
      text: otherBinding,
      revision: 6,
      handoffSource: otherSource,
    });
  });

  it("retains a settled handoff receipt after the slot accepts another handoff", async () => {
    const { deps, cookie, chatId } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const firstClaim = handoffClaimFixture(chatId, "first", 0);
    const secondClaim = handoffClaimFixture(chatId, "second", 2);
    const first = firstClaim.text;
    const second = secondClaim.text;
    const save = (key: string, value: unknown): ReturnType<typeof handleSaveCodingWorkbenchDraft> =>
      handleSaveCodingWorkbenchDraft(context(cookie, key, value), deps);
    const admitted = {
      text: "First excerpt",
      expectedRevision: 0,
      handoff: { binding: first, expectedReviewRevision: 1, action: "add" },
    };
    expect((await save(review, firstClaim)).status).toBe(200);
    expect((await save(composer, admitted)).status).toBe(200);
    expect((await save(review, secondClaim)).status).toBe(200);

    expect(await save(composer, admitted)).toMatchObject({
      status: 200,
      body: { text: admitted.text, revision: 1 },
    });
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: second,
      revision: 3,
      handoffSource: secondClaim.handoffClaim,
    });
    const dismissed = {
      text: "",
      expectedRevision: 1,
      handoff: { binding: second, expectedReviewRevision: 3, action: "dismiss" },
    };
    expect((await save(composer, dismissed)).status).toBe(200);
    expect((await save(review, { ...firstClaim, expectedRevision: 4 })).status).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: `handoff-settled:${second}`,
      revision: 4,
    });
  });

  it("records an unclaimed Dismiss before a delayed claim can write the same handoff", async () => {
    const { deps, cookie, chatId } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const issued = handoffClaimFixture(chatId, "delayed", 0);
    const binding = issued.text;
    const dismissal = {
      text: "",
      expectedRevision: 0,
      handoff: { binding, expectedReviewRevision: 0, action: "dismiss" },
    };
    expect(
      (await handleSaveCodingWorkbenchDraft(context(cookie, composer, dismissal), deps)).status,
    ).toBe(200);
    expect(
      (await handleSaveCodingWorkbenchDraft(context(cookie, review, issued), deps)).status,
    ).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(context(cookie, review), deps)).body).toEqual({
      text: "",
      revision: 0,
    });
  });

  it("does not acknowledge Add after the exact handoff was dismissed", async () => {
    const { deps, cookie, chatId } = fixture();
    const composer = "coding-slot-1";
    const review = "coding-handoff-slot-1";
    const issued = handoffClaimFixture(chatId, "dismissed", 0);
    const binding = issued.text;
    const save = (key: string, value: unknown): ReturnType<typeof handleSaveCodingWorkbenchDraft> =>
      handleSaveCodingWorkbenchDraft(context(cookie, key, value), deps);
    const base = { expectedRevision: 0, handoff: { binding, expectedReviewRevision: 1 } };
    expect((await save(review, issued)).status).toBe(200);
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
    const { deps, cookie, chatId } = fixture();
    const reviewKey = "coding-handoff-slot-1";
    const issued = handoffClaimFixture(chatId, "edited", 0);
    const binding = issued.text;
    const excerpt = `${binding}\n${TEXT}`;
    const claim = await handleSaveCodingWorkbenchDraft(context(cookie, reviewKey, issued), deps);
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

  // FU-1222-04.12: a turn summary's edited request is kept with the task it was offered for.
  it("keeps a task's request apart from the composer and removes it with the task", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie, chatId, db } = fixture();
    const read = (key: string): Promise<RouteResult> =>
      handleReadCodingWorkbenchDraft(context(cookie, key), deps);
    const save = (key: string, value: unknown): Promise<RouteResult> =>
      handleSaveCodingWorkbenchDraft(context(cookie, key, value), deps);
    const draft = { text: TEXT, expectedRevision: 0 };
    const task = deps.store.codingHistory?.create({
      projectPath: process.cwd(),
      title: "Task",
      modelId: "coding",
      workspaceId: "ws_request",
      taskId: "task_request",
      branch: "keiko/task/request",
      operatorDigest: "a".repeat(64),
    });
    if (task === undefined) throw new Error("Coding History fixture failed");
    const request = codingWorkbenchRequestDraftId(task.id, "b".repeat(64));

    expect((await save(request, draft)).body).toEqual({ text: TEXT, revision: 1 });
    expect((await read(request)).body).toEqual({ text: TEXT, revision: 1 });
    expect((await save(request, draft)).status).toBe(409);
    for (const other of [WINDOW_ID, codingWorkbenchRequestDraftId(task.id, "c".repeat(64))])
      expect((await read(other)).body).toEqual({ text: "", revision: 0 });
    // Neither an unknown task nor an ordinary Chat owns a request.
    for (const owner of ["00000000-0000-4000-8000-000000000000", chatId]) {
      const foreign = codingWorkbenchRequestDraftId(owner, "b".repeat(64));
      expect((await save(foreign, draft)).status).toBe(404);
    }
    for (const malformed of [
      `coding-request-${task.id}`,
      `${request}0`,
      `${request}\n`,
      "coding-request--",
    ])
      expect((await read(malformed)).status).toBe(404);
    expect((await handleReadCodingWorkbenchDraft(context("", request), deps)).status).toBe(404);

    await save(WINDOW_ID, { text: "Composer text", expectedRevision: 0 });
    const events = sink.events.filter((entry) => entry.op === "chat.draft.operation");
    for (const event of events)
      expectActivityLogProof("chat.draft.operation.lifecycle", formatActivityLogProofLine(event));
    expect(
      events.slice(0, 2).map(({ extra }) => [extra?.phase, extra?.surface, extra?.workbenchDraft]),
    ).toEqual([
      ["started", "coding-workbench", "request"],
      ["completed", "coding-workbench", "request"],
    ]);
    expect(events.at(-1)?.extra?.workbenchDraft).toBeUndefined();
    for (const privateValue of [TEXT, task.id, request])
      expect(JSON.stringify(events)).not.toContain(privateValue);

    deps.store.deleteProject(process.cwd());
    expect((await read(request)).status).toBe(404);
    // A save already under way when the task went cannot bring its text back.
    expect((await save(request, { text: TEXT, expectedRevision: 1 })).status).toBe(404);
    expect(db.prepare("SELECT window_id FROM coding_workbench_drafts").all()).toEqual([
      { window_id: WINDOW_ID },
    ]);
  });

  it("keeps a task's review comments and removes them with the task", async () => {
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const { deps, cookie, chatId, db } = fixture();
    const read = (key: string): Promise<RouteResult> =>
      handleReadCodingWorkbenchDraft(context(cookie, key), deps);
    const save = (key: string): Promise<RouteResult> =>
      handleSaveCodingWorkbenchDraft(
        context(cookie, key, { text: TEXT, expectedRevision: 0 }),
        deps,
      );
    const task = deps.store.codingHistory?.create({
      projectPath: process.cwd(),
      title: "Task",
      modelId: "coding",
      workspaceId: "ws_review",
      taskId: "task_review",
      branch: "keiko/task/review",
      operatorDigest: "a".repeat(64),
    });
    if (task === undefined) throw new Error("Coding History fixture failed");
    const review = codingWorkbenchReviewDraftId(task.id);
    expect((await save(review)).body).toEqual({ text: TEXT, revision: 1 });
    expect((await read(review)).body).toEqual({ text: TEXT, revision: 1 });
    expect((await save(review)).status).toBe(409);
    for (const foreign of [codingWorkbenchReviewDraftId(chatId), "coding-review-", `${review}\n`])
      expect((await save(foreign)).status).toBe(404);
    const events = sink.events.filter((entry) => entry.op === "chat.draft.operation");
    for (const event of events)
      expectActivityLogProof("chat.draft.operation.lifecycle", formatActivityLogProofLine(event));
    expect(events[1]?.extra).toMatchObject({ phase: "completed", workbenchDraft: "review" });
    for (const privateValue of [TEXT, task.id])
      expect(JSON.stringify(events)).not.toContain(privateValue);
    deps.store.deleteProject(process.cwd());
    expect((await read(review)).status).toBe(404);
    expect(db.prepare("SELECT window_id FROM coding_workbench_drafts").all()).toEqual([]);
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

describe("Git commit drafts", () => {
  it("binds the private revision to a live checkout, including when a folder is reused", async ({
    onTestFinished,
  }) => {
    const { deps, cookie } = fixture();
    const root = await mkdtemp(join(tmpdir(), "keiko-draft-"));
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    deps.store.createProject(root);
    const app: UiHandlerDeps = {
      ...deps,
      config: undefined,
      configPresent: false,
      env: {},
      redactor: buildRedactor({}),
      registry: createRunRegistry(),
      modelPortFactory: () => undefined,
      evidenceStore: {
        put: () => "",
        list: () => [],
        get: () => undefined,
        delete: () => undefined,
      },
    };
    const init = await defaultGitProcessRunner(["init", "-q"], {
      cwd: root,
      maxBytes: 4096,
      timeoutMs: 60000,
    });
    expect(init.exitCode).toBe(0);
    const status = context(cookie, "");
    status.url.pathname = "/api/git/status";
    status.url.searchParams.set("root", root);
    const result = await handleGitStatus(status, app);
    const owner = (result.body as { commitDraftOwner?: string }).commitDraftOwner;
    expect(owner).toMatch(/^[a-f0-9]{64}$/u);
    const request = (token: string, text?: string, expectedRevision = 0): RouteContext => ({
      ...context(token, owner ?? "", { text, expectedRevision }),
      url: status.url,
    });
    expect((await handleReadGitCommitDraft(request(""), app)).status).toBe(404);
    const sink = createBufferedServerLogSink();
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    expect((await handleSaveGitCommitDraft(request(cookie, TEXT), app)).body).toEqual({
      text: TEXT,
      revision: 1,
    });
    expect((await handleReadGitCommitDraft(request(cookie), app)).body).toEqual({
      text: TEXT,
      revision: 1,
    });
    expect((await handleSaveGitCommitDraft(request(cookie, ""), app)).status).toBe(409);
    expect((await handleReadCodingWorkbenchDraft(request(cookie), deps)).status).toBe(404);
    await rename(join(root, ".git"), join(root, "previous"));
    const replaced = await defaultGitProcessRunner(["init", "-q"], {
      cwd: root,
      maxBytes: 4096,
      timeoutMs: 60000,
    });
    expect(replaced.exitCode).toBe(0);
    const fresh = await handleGitStatus(status, app);
    expect(fresh.body).toMatchObject({ available: true });
    expect(fresh.body).not.toMatchObject({ commitDraftOwner: owner });
    expect((await handleReadGitCommitDraft(request(cookie), app)).status).toBe(404);
    expect((await handleSaveGitCommitDraft(request(cookie, "", 1), app)).status).toBe(404);
    const events = sink.events.filter((entry) => entry.op === "chat.draft.operation");
    expect(events.map((event) => event.extra)).toContainEqual(
      expect.objectContaining({ surface: "git-commit", phase: "completed", action: "save" }),
    );
    expect(JSON.stringify(events)).not.toContain(TEXT);
    expect(JSON.stringify(events)).not.toContain(root);
  });
});

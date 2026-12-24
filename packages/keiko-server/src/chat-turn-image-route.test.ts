import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../tests/support/buffered-server-log.js";
import { handleChatTurnImage } from "./chat-turn-image-route.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "./coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "./coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME } from "./coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "./coding-app-session/sessionRegistry.js";
import {
  createConversationAttachmentStore,
  type ConversationAttachmentStore,
} from "./conversation-attachment-store.js";
import type { UiHandlerDeps } from "./deps.js";
import { buildRedactor } from "./index.js";
import { createServerLogger, setServerLogger } from "./observability/index.js";
import { STREAMING, type HandlerOutcome } from "./routes.js";
import { createRunRegistry } from "./runs.js";
import { bindRequestStreamAuthority } from "./sse-write.js";
import { createInMemoryUiStore } from "./store/index.js";

const BYTES = Buffer.from("synthetic picture bytes");
const SHA256 = createHash("sha256").update(BYTES).digest("hex");
const IMAGE_ID = "d9428888-122b-4b3e-a23f-123456789abc";
const LIFETIME_MS = 30 * 60 * 1_000;

let root: string;
let now: number;
let sink: ReturnType<typeof createBufferedServerLogSink>;
let deps: UiHandlerDeps;
let cookie: string;
let otherCookie: string;
let sessionNow: number;
let messageId: string;

function memoryVault(): LocalSecretVault {
  const records = new Map<string, string>();
  return {
    set: (ref, value): void => {
      records.set(ref, value);
    },
    get: (ref): string | undefined => records.get(ref),
    setMany: (batch): void => {
      for (const [ref, value] of batch) records.set(ref, value);
    },
    replaceAll: (replacement): void => {
      records.clear();
      for (const [ref, value] of replacement) records.set(ref, value);
    },
    delete: (ref): void => {
      records.delete(ref);
    },
    deleteMany: (refs): void => {
      for (const ref of refs) records.delete(ref);
    },
    has: (ref): boolean => records.has(ref),
    list: (): readonly string[] => [...records.keys()],
  };
}

function pairedCookie(channel: ReturnType<typeof createCodingAppSessionChannel>): string {
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("pairing fixture failed");
  return `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`;
}

function read(
  query: string,
  sessionCookie?: string,
  live: () => boolean = () => true,
): {
  readonly outcome: HandlerOutcome;
  readonly body: Buffer;
  readonly head: MockInstance<ServerResponse["writeHead"]>;
} {
  const req = new IncomingMessage(new Socket());
  if (sessionCookie !== undefined) req.headers.cookie = sessionCookie;
  bindRequestStreamAuthority(req, live);
  const res = new ServerResponse(req);
  const sent: Buffer[] = [];
  const head = vi.spyOn(res, "writeHead");
  vi.spyOn(res, "end").mockImplementation((chunk: unknown) => {
    sent.push(chunk as Buffer);
    return res;
  });
  const outcome = handleChatTurnImage(
    {
      req,
      res,
      params: {},
      url: new URL(`http://localhost/api/desktop/chat/images?${query}`),
      correlationId: "turn-image-test",
    },
    deps,
  );
  return { outcome, body: Buffer.concat(sent), head };
}

function lastLine(): Record<string, unknown> {
  const line = formatActivityLogProofLine(sink.events.at(-1) ?? {});
  return expectActivityLogProof("chat.turn.image.read.emitted-line", line);
}

beforeEach(() => {
  sink = createBufferedServerLogSink();
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-turn-image-route-")));
  now = 1_000;
  sessionNow = 1_000;
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry({
      now: () => sessionNow,
      idleTtlMs: 100,
      absoluteTtlMs: 1_000,
    }),
    pairingPort: createFakeSessionPairingPort(),
  });
  cookie = pairedCookie(channel);
  otherCookie = pairedCookie(channel);
  const store = createInMemoryUiStore();
  store.createProject(root, "Pictures");
  const chat = store.createChat(root, "Pictures", "vision");
  const attachments: ConversationAttachmentStore = createConversationAttachmentStore({
    runtimeStateDir: root,
    env: {},
    vault: memoryVault(),
    now: () => now,
  });
  deps = {
    config: undefined,
    configPresent: false,
    evidenceStore: {
      put: (): string => "",
      list: (): readonly string[] => [],
      get: (): undefined => undefined,
      delete: (): undefined => undefined,
    },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: (): undefined => undefined,
    store,
    codingAppSessionChannel: channel,
    conversationAttachmentStore: attachments,
  };
  const session = channel.verifySession(cookie.split("=")[1], {
    cookieState: "single",
    correlationId: "turn-image-test",
  } as never);
  if (session === undefined) throw new Error("session fixture failed");
  const { ref } = attachments.put({
    sessionId: session.sessionId,
    sessionRotationCount: session.rotationCount,
    projectPath: root,
    chatId: chat.id,
    mimeType: "image/png",
    sizeBytes: BYTES.byteLength,
    sha256: SHA256,
    bytes: BYTES,
  });
  messageId = store.createMessage({
    chatId: chat.id,
    role: "user",
    content: "Why does the curve dip?",
    timestamp: 1,
    runId: undefined,
    workflowId: undefined,
    workflowStatus: undefined,
    shortResult: undefined,
    taskType: undefined,
  }).id;
  store.recordTurnImages(messageId, [
    {
      id: IMAGE_ID,
      attachmentRef: ref,
      mimeType: "image/png",
      sizeBytes: BYTES.byteLength,
      sha256: SHA256,
      name: "Umsatz.png",
    },
  ]);
});

afterEach(() => {
  resetServerLogger();
  rmSync(root, { recursive: true, force: true });
});

it("serves the picture of a sent question to the browser that sent it", () => {
  const { outcome, body, head } = read(`message=${messageId}&image=${IMAGE_ID}`, cookie);
  expect(outcome).toBe(STREAMING);
  expect(body).toEqual(BYTES);
  expect(head).toHaveBeenCalledWith(200, {
    "Content-Type": "image/png",
    "Content-Length": String(BYTES.byteLength),
    "Cache-Control": "no-store",
  });
  expect(lastLine()).toMatchObject({
    outcome: "served",
    sizeBytes: BYTES.byteLength,
    correlationId: "turn-image-test",
  });
  expect(JSON.stringify(sink.events)).not.toContain("Umsatz");
});

it("says that the picture is gone once its sealed life is over", () => {
  now += LIFETIME_MS + 1;
  const { outcome, body } = read(`message=${messageId}&image=${IMAGE_ID}`, cookie);
  expect(outcome).toMatchObject({ status: 404, body: { error: { code: "NOT_FOUND" } } });
  expect(body.byteLength).toBe(0);
  expect(lastLine()).toMatchObject({ outcome: "gone" });
});

it("gives another browser session nothing", () => {
  const { outcome } = read(`message=${messageId}&image=${IMAGE_ID}`, otherCookie);
  expect(outcome).toMatchObject({ status: 404 });
  expect(lastLine()).toMatchObject({ outcome: "gone" });
});

it.each(["", `message=missing&image=${IMAGE_ID}`, "image=other"])(
  "answers an unknown picture alike: %s",
  (query) => {
    const known = query === "image=other" ? `message=${messageId}&${query}` : query;
    expect(read(known, cookie).outcome).toMatchObject({ status: 404 });
    expect(lastLine()).toMatchObject({ outcome: "unknown" });
  },
);

it("tells an unpaired request nothing, not even in the log", () => {
  const { outcome } = read(`message=${messageId}&image=${IMAGE_ID}`);
  expect(outcome).toMatchObject({ status: 404 });
  expect(sink.events.filter(({ op }) => op === "chat.turn.image.read")).toEqual([]);
});

// ADR-0141: a passive read never renews the session, or a conversation left open would keep it.
it("does not renew the session of the page that shows the picture", () => {
  const query = `message=${messageId}&image=${IMAGE_ID}`;
  sessionNow += 80;
  expect(read(query, cookie).outcome).toBe(STREAMING);
  sessionNow += 21;
  expect(read(query, cookie).outcome).toMatchObject({ status: 404 });
});

it("sends no byte once the session that asked has ended", () => {
  const { body, head } = read(`message=${messageId}&image=${IMAGE_ID}`, cookie, () => false);
  expect(body.byteLength).toBe(0);
  expect(head).not.toHaveBeenCalledWith(200, expect.anything());
});

it("never takes a defect of its own for a picture that is gone", () => {
  const store = deps.conversationAttachmentStore;
  if (store === undefined) throw new Error("store fixture failed");
  vi.spyOn(store, "resolve").mockImplementation(() => {
    throw new TypeError("defect");
  });
  expect(() => read(`message=${messageId}&image=${IMAGE_ID}`, cookie)).toThrow("defect");
});

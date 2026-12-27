import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import { resetServerLogger } from "../../../tests/support/activity-log-test-support.js";
import {
  createBufferedServerLogSink,
  type BufferedServerLogSink,
} from "../../../tests/support/buffered-server-log.js";
import {
  createExpiringConversationAttachmentStore,
  type ExpiringAttachmentStoreOptions,
  STARTUP_EXPIRY_DELAY_MS,
} from "./conversation-attachment-expiry.js";
import {
  conversationAttachmentStoreDir,
  ConversationAttachmentStoreError,
  type ConversationAttachmentPut,
  type ConversationAttachmentStore,
} from "./conversation-attachment-store.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import { createServerLogger, setServerLogger, type ServerLogEvent } from "./observability/index.js";

const TTL_MS = 30 * 60_000;
const BYTES = Buffer.from("sealed-image", "utf8");
const ENV = { KEIKO_CONVERSATION_ATTACHMENT_KEY: Buffer.alloc(32, 7).toString("base64") };

const IMAGE: ConversationAttachmentPut = {
  sessionId: "session-1",
  sessionRotationCount: 0,
  projectPath: "/workspace/project",
  chatId: "chat-1",
  mimeType: "image/png",
  sizeBytes: BYTES.length,
  sha256: createHash("sha256").update(BYTES).digest("hex"),
  bytes: BYTES,
};

let runtimeStateDir: string;
let sink: BufferedServerLogSink;
let diagnostics: ServerDiagnosticRecord[];

function open(options: Partial<ExpiringAttachmentStoreOptions> = {}): ConversationAttachmentStore {
  return createExpiringConversationAttachmentStore({
    ...options,
    runtimeStateDir,
    env: ENV,
    diagnostics: { record: (entry) => diagnostics.push(entry) },
  });
}

function removals(): readonly ServerLogEvent[] {
  return sink.events.filter(({ op }) => op === "chat.attachments.removed");
}

function sealedFiles(): number {
  return readdirSync(conversationAttachmentStoreDir(runtimeStateDir)).filter((name) =>
    name.endsWith(".sealed"),
  ).length;
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.UTC(2026, 11, 22) });
  runtimeStateDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-attachment-expiry-")));
  sink = createBufferedServerLogSink();
  diagnostics = [];
  setServerLogger(createServerLogger({ sink, level: "info" }));
});

afterEach(() => {
  vi.useRealTimers();
  resetServerLogger();
  rmSync(runtimeStateDir, { recursive: true, force: true });
});

describe("the lifetime of a sealed chat image", () => {
  it("ends on disk without another upload, each image at its own time", () => {
    const store = open();
    const first = store.put(IMAGE);
    store.markDelivered(first.ref, IMAGE);
    vi.advanceTimersByTime(TTL_MS / 2);
    store.put(IMAGE);
    expect(sealedFiles()).toBe(2);
    vi.advanceTimersByTime(TTL_MS / 2 + 1_000);
    expect(sealedFiles()).toBe(1);
    vi.advanceTimersByTime(TTL_MS / 2);
    expect(sealedFiles()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    const lines = removals();
    expect(lines.map(({ extra }) => extra)).toMatchObject([
      { reason: "expired", deletedCount: 1 },
      { reason: "expired", deletedCount: 1 },
    ]);
    const [line] = lines;
    if (line === undefined) throw new Error("the deletion was not recorded");
    expect(
      expectActivityLogProof("chat.attachments.removed.line", formatActivityLogProofLine(line)),
    ).toMatchObject({ deletedCount: 1, reason: "expired" });
  });

  it("records an image given up for a new one on the timeline of that upload", () => {
    const store = open({ totalContentBytes: BYTES.length });
    store.markDelivered(store.put(IMAGE).ref, IMAGE);
    store.put({ ...IMAGE, correlationId: "upload-request-2" });
    expect(sealedFiles()).toBe(1);
    expect(removals()).toMatchObject([
      { correlationId: "upload-request-2", extra: { reason: "made-room", deletedCount: 1 } },
    ]);
  });

  it("records an image a turn found expired on the timeline of that turn", () => {
    let now = Date.now();
    const store = open({ now: () => now });
    const { ref } = store.put(IMAGE);
    now += TTL_MS;
    expect(() => store.resolve(ref, IMAGE, "turn-request-7")).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(removals()).toMatchObject([
      { correlationId: "turn-request-7", extra: { reason: "expired", deletedCount: 1 } },
    ]);
  });

  it("counts the images that went when another one could not be deleted", () => {
    const secrets = new Map<string, string>();
    const locked = new Set<string>();
    const unused = (): never => {
      throw new Error("not used by this store");
    };
    const vault: LocalSecretVault = {
      get: (name) => secrets.get(name),
      set: (name, value) => void secrets.set(name, value),
      // The real vault also answers false for a file that is there but cannot be read.
      has: (name) => secrets.has(name) && !locked.has(name),
      list: () => [...secrets.keys()],
      delete: (name) => {
        if (locked.has(name)) throw new Error("permission denied");
        secrets.delete(name);
      },
      setMany: unused,
      replaceAll: unused,
      deleteMany: unused,
    };
    let now = Date.now();
    const store = open({ vault, now: () => now });
    const refs = [store.put(IMAGE).ref, store.put(IMAGE).ref, store.put(IMAGE).ref];
    locked.add(refs[1] ?? "");
    now += TTL_MS;
    expect(() => store.put({ ...IMAGE, correlationId: "upload-9" })).toThrow("permission denied");
    expect([...secrets.keys()]).toEqual([refs[1]]);
    expect(removals()).toMatchObject([
      { correlationId: "upload-9", extra: { reason: "expired", deletedCount: 2 } },
    ]);
  });

  it("looks again within its window after the clock was set back, and never in a tight loop", () => {
    const start = Date.now();
    const store = open();
    store.put(IMAGE);
    vi.setSystemTime(start - 24 * 60 * TTL_MS);
    vi.advanceTimersByTime(TTL_MS + 1_000);
    // Not expired by this clock: it is asked again after one more window at most.
    expect(sealedFiles()).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    vi.setSystemTime(start + TTL_MS);
    vi.advanceTimersByTime(TTL_MS + 1_000);
    expect(sealedFiles()).toBe(0);

    // A record that ends at once is still given a second, so a short life cannot spin the timer.
    rmSync(runtimeStateDir, { recursive: true, force: true });
    open({ ttlMs: 1 }).put(IMAGE);
    vi.advanceTimersByTime(999);
    expect(sealedFiles()).toBe(1);
    vi.advanceTimersByTime(1);
    expect(sealedFiles()).toBe(0);
  });

  it("ends for the images an earlier process left behind", () => {
    open().put(IMAGE);
    vi.clearAllTimers();
    vi.setSystemTime(Date.now() + 24 * TTL_MS);
    open();
    vi.advanceTimersByTime(STARTUP_EXPIRY_DELAY_MS);
    expect(sealedFiles()).toBe(0);
  });

  it("opens no vault where none was used", () => {
    open();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a vault it cannot read and tries again", () => {
    open().put(IMAGE);
    vi.clearAllTimers();
    const failing = createExpiringConversationAttachmentStore({
      runtimeStateDir,
      env: ENV,
      diagnostics: { record: (entry) => diagnostics.push(entry) },
      vault: {
        list: () => {
          throw new Error("private path");
        },
      } as never,
    });
    expect(failing).toBeDefined();
    vi.advanceTimersByTime(STARTUP_EXPIRY_DELAY_MS);
    expect(diagnostics).toMatchObject([{ operation: "chat.attachments.expire" }]);
    expect(JSON.stringify(diagnostics)).not.toContain("private path");
    expect(vi.getTimerCount()).toBe(1);
  });
});

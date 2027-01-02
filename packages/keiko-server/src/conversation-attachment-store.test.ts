import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { MAX_ATTACHMENT_MIME_BYTES } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { SecretboxError } from "@oscharko-dev/keiko-security/errors";
import type { LocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import type { SecurityLogEvent, SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  ConversationAttachmentStoreError,
  createConversationAttachmentStore,
  type ConversationAttachmentBinding,
  type ConversationAttachmentStore,
} from "./conversation-attachment-store.js";

const BYTES = Buffer.from("image-body-that-must-stay-sealed", "utf8");
const SHA256 = createHash("sha256").update(BYTES).digest("hex");
const CORRUPT_REF = `chat-attachment:${"c".repeat(64)}`;

class InjectedVaultError extends Error {}

function memoryVault(): {
  readonly vault: LocalSecretVault;
  readonly entries: Map<string, string>;
} {
  const entries = new Map<string, string>();
  const vault: LocalSecretVault = {
    get: (reference): string | undefined => entries.get(reference),
    set: (reference, secret): void => {
      entries.set(reference, secret);
    },
    setMany: (batch: ReadonlyMap<string, string>): void => {
      for (const [reference, secret] of batch) entries.set(reference, secret);
    },
    replaceAll: (replacement): void => {
      entries.clear();
      for (const [reference, secret] of replacement) entries.set(reference, secret);
    },
    delete: (reference): void => {
      entries.delete(reference);
    },
    deleteMany: (references): void => {
      for (const reference of references) entries.delete(reference);
    },
    has: (reference): boolean => entries.has(reference),
    list: (): readonly string[] => [...entries.keys()],
  };
  return { vault, entries };
}

function binding(): ConversationAttachmentBinding {
  return {
    sessionId: "session-1",
    sessionRotationCount: 0,
    projectPath: "/workspace/project",
    chatId: "chat-1",
    mimeType: "image/png",
    sizeBytes: BYTES.length,
    sha256: SHA256,
  };
}

function attachmentRef(index: number): string {
  return `chat-attachment:${index.toString(16).padStart(64, "0")}`;
}

function mutateStoredRecord(
  vault: LocalSecretVault,
  ref: string,
  mutate: (record: Record<string, unknown>) => void,
): void {
  const raw = vault.get(ref);
  if (raw === undefined) throw new Error("stored attachment fixture missing");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("stored attachment fixture is not an object");
  }
  const record = parsed as Record<string, unknown>;
  mutate(record);
  vault.set(ref, JSON.stringify(record));
}

function expectRecordRemovedDuringValidUpload(
  mutate: (record: Record<string, unknown>) => void,
): void {
  const { vault } = memoryVault();
  const seedStore = createConversationAttachmentStore({
    runtimeStateDir: "/unused",
    env: {},
    vault,
    now: () => 1_000,
    mintRef: () => `chat-attachment:${"a".repeat(64)}`,
  });
  const corrupt = seedStore.put({ ...binding(), bytes: BYTES });
  mutateStoredRecord(vault, corrupt.ref, mutate);
  const store = createConversationAttachmentStore({
    runtimeStateDir: "/unused",
    env: {},
    vault,
    now: () => 1_000,
    totalContentBytes: BYTES.length,
    mintRef: () => `chat-attachment:${"b".repeat(64)}`,
  });

  const uploaded = store.put({ ...binding(), bytes: BYTES });

  expect(vault.has(corrupt.ref)).toBe(false);
  expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);
}

describe("conversation attachment store", () => {
  it("seals bytes locally and validates every opaque-reference binding", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-chat-attachments-")));
    const store = createConversationAttachmentStore({
      runtimeStateDir: root,
      env: { KEIKO_CONVERSATION_ATTACHMENT_KEY: Buffer.alloc(32, 7).toString("base64") },
      now: () => 1_000,
      mintRef: () => "chat-attachment:" + "b".repeat(64),
    });

    const uploaded = store.put({ ...binding(), bytes: BYTES });
    expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);
    expect(() => store.resolve(uploaded.ref, { ...binding(), chatId: "another-chat" })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(() => {
      store.deleteBound(uploaded.ref, { ...binding(), sessionId: "another-session" });
    }).toThrow(ConversationAttachmentStoreError);
    expect(() => store.resolve(uploaded.ref, { ...binding(), sessionRotationCount: 1 })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);

    const sealed = readdirSync(join(root, "conversation-attachments"))
      .map((name) => readFileSync(join(root, "conversation-attachments", name)))
      .map((contents) => contents.toString("utf8"))
      .join("\n");
    expect(sealed).not.toContain(BYTES.toString("utf8"));
    expect(sealed).not.toContain(BYTES.toString("base64"));
  });

  it("fails closed for expired refs and removes every blob bound to a purged chat", () => {
    let now = 1_000;
    const store = createConversationAttachmentStore({
      runtimeStateDir: realpathSync(mkdtempSync(join(tmpdir(), "keiko-chat-attachments-"))),
      env: { KEIKO_CONVERSATION_ATTACHMENT_KEY: Buffer.alloc(32, 8).toString("base64") },
      now: () => now,
      ttlMs: 25,
    });
    const first = store.put({ ...binding(), bytes: BYTES });
    const second = store.put({ ...binding(), bytes: BYTES });
    store.deleteForChat(binding().projectPath, binding().chatId);
    expect(() => store.resolve(first.ref, binding())).toThrow(ConversationAttachmentStoreError);
    expect(() => store.resolve(second.ref, binding())).toThrow(ConversationAttachmentStoreError);

    const expired = store.put({ ...binding(), bytes: BYTES });
    now = 1_026;
    expect(() => store.resolve(expired.ref, binding())).toThrow(ConversationAttachmentStoreError);
  });

  it("stages one enumeration for many chats, deletes nothing until run, and keeps other chats", () => {
    const store = createConversationAttachmentStore({
      runtimeStateDir: realpathSync(mkdtempSync(join(tmpdir(), "keiko-chat-attachments-"))),
      env: { KEIKO_CONVERSATION_ATTACHMENT_KEY: Buffer.alloc(32, 8).toString("base64") },
    });
    const mine = store.put({ ...binding(), chatId: "chat-1", bytes: BYTES });
    const sibling = store.put({ ...binding(), chatId: "chat-2", bytes: BYTES });
    const other = store.put({ ...binding(), chatId: "chat-3", bytes: BYTES });
    const elsewhere = store.put({
      ...binding(),
      projectPath: "/workspace/other",
      chatId: "chat-1",
      bytes: BYTES,
    });
    const run = store.stageDeleteForChats(binding().projectPath, ["chat-1", "chat-2"]);
    expect(store.resolve(mine.ref, { ...binding(), chatId: "chat-1" })).toEqual(BYTES);
    run();
    expect(() => store.resolve(mine.ref, { ...binding(), chatId: "chat-1" })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(() => store.resolve(sibling.ref, { ...binding(), chatId: "chat-2" })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(store.resolve(other.ref, { ...binding(), chatId: "chat-3" })).toEqual(BYTES);
    expect(store.resolve(elsewhere.ref, { ...binding(), projectPath: "/workspace/other" })).toEqual(
      BYTES,
    );
  });

  it("attempts every image of a removal when one deletion fails, and raises that failure after", () => {
    // The rows are already gone when the images go, so an image skipped here could not be found
    // again by retrying the removal (#4667).
    const { vault, entries } = memoryVault();
    const refs = [attachmentRef(1), attachmentRef(2), attachmentRef(3)];
    const seed = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => refs.shift() ?? "missing-ref",
    });
    const first = seed.put({ ...binding(), chatId: "chat-1", bytes: BYTES });
    const second = seed.put({ ...binding(), chatId: "chat-1", bytes: BYTES });
    const third = seed.put({ ...binding(), chatId: "chat-2", bytes: BYTES });
    const refused = new InjectedVaultError("delete refused");
    const failing: LocalSecretVault = {
      ...vault,
      delete: (reference): void => {
        if (reference === first.ref) throw refused;
        vault.delete(reference);
      },
    };
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault: failing,
      now: () => 1_000,
    });
    const run = store.stageDeleteForChats(binding().projectPath, ["chat-1", "chat-2"]);
    expect(run).toThrow(refused);
    expect(entries.has(first.ref)).toBe(true);
    expect(entries.has(second.ref)).toBe(false);
    expect(entries.has(third.ref)).toBe(false);
  });

  it("raises the first failure when several deletions of a removal fail, after trying the rest", () => {
    const { vault, entries } = memoryVault();
    const refs = [attachmentRef(1), attachmentRef(2), attachmentRef(3)];
    const seed = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => refs.shift() ?? "missing-ref",
    });
    const first = seed.put({ ...binding(), chatId: "chat-1", bytes: BYTES });
    const second = seed.put({ ...binding(), chatId: "chat-1", bytes: BYTES });
    const third = seed.put({ ...binding(), chatId: "chat-2", bytes: BYTES });
    const firstRefusal = new InjectedVaultError("first delete refused");
    const laterRefusal = new InjectedVaultError("later delete refused");
    const attempted: string[] = [];
    const failing: LocalSecretVault = {
      ...vault,
      delete: (reference): void => {
        attempted.push(reference);
        if (reference === first.ref) throw firstRefusal;
        if (reference === third.ref) throw laterRefusal;
        vault.delete(reference);
      },
    };
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault: failing,
      now: () => 1_000,
    });
    const run = store.stageDeleteForChats(binding().projectPath, ["chat-1", "chat-2"]);
    expect(run).toThrow(firstRefusal);
    expect(new Set(attempted)).toEqual(new Set([first.ref, second.ref, third.ref]));
    expect(entries.has(second.ref)).toBe(false);
    expect(entries.has(first.ref)).toBe(true);
    expect(entries.has(third.ref)).toBe(true);
  });

  describe("staging a repository removal over records the vault cannot read", () => {
    const UNREADABLE_REF = attachmentRef(0x77);
    function seeded(
      readFault: (ref: string) => "decrypt" | "unavailable" | undefined,
      listFault?: Error,
    ): {
      readonly store: ReturnType<typeof createConversationAttachmentStore>;
      readonly entries: Map<string, string>;
      readonly mine: string;
      readonly other: string;
    } {
      const { vault, entries } = memoryVault();
      const refs = [attachmentRef(1), attachmentRef(2)];
      const seed = createConversationAttachmentStore({
        runtimeStateDir: "/unused",
        env: {},
        vault,
        now: () => 1_000,
        mintRef: () => refs.shift() ?? "missing-ref",
      });
      const mine = seed.put({ ...binding(), bytes: BYTES });
      const other = seed.put({ ...binding(), chatId: "chat-2", bytes: BYTES });
      entries.set(UNREADABLE_REF, "sealed-under-another-key");
      const faulting: LocalSecretVault = {
        ...vault,
        list: (): readonly string[] => {
          if (listFault !== undefined) throw listFault;
          return vault.list();
        },
        get: (reference): string | undefined => {
          const fault = readFault(reference);
          if (fault === "decrypt") throw new SecretboxError("secretbox: authentication failed");
          return fault === "unavailable" ? undefined : vault.get(reference);
        },
      };
      const store = createConversationAttachmentStore({
        runtimeStateDir: "/unused",
        env: {},
        vault: faulting,
        now: () => 1_000,
      });
      return { store, entries, mine: mine.ref, other: other.ref };
    }

    it("does not let a record that no longer decrypts block the removal", () => {
      const { store, entries, mine, other } = seeded((ref) =>
        ref === UNREADABLE_REF ? "decrypt" : undefined,
      );
      const reported: number[] = [];
      const run = store.stageDeleteForChats(binding().projectPath, ["chat-1"], (count): void => {
        reported.push(count);
      });
      run();
      expect(entries.has(mine)).toBe(false);
      expect(entries.has(other)).toBe(true);
      expect(entries.has(UNREADABLE_REF)).toBe(true);
      expect(reported).toEqual([1]);
    });

    it("deletes a single chat's records past one that does not decrypt, and counts it", () => {
      const { store, entries, mine } = seeded((ref) =>
        ref === UNREADABLE_REF ? "decrypt" : undefined,
      );
      // The record names no chat it can be proven to belong to: it stays, and blocks nothing.
      expect(store.deleteForChat(binding().projectPath, binding().chatId)).toEqual({
        unreadable: 1,
      });
      expect(entries.has(mine)).toBe(false);
      expect(entries.has(UNREADABLE_REF)).toBe(true);
    });

    it("uploads past a record that does not decrypt and keeps that record", () => {
      const { store, entries } = seeded((ref) => (ref === UNREADABLE_REF ? "decrypt" : undefined));
      expect(() => store.put({ ...binding(), chatId: "chat-3", bytes: BYTES })).not.toThrow();
      expect(entries.has(UNREADABLE_REF)).toBe(true);
    });

    it("never deletes another chat's record the vault cannot return right now on upload", () => {
      const { store, entries, other } = seeded((ref) =>
        ref === attachmentRef(2) ? "unavailable" : undefined,
      );
      expect(() => store.put({ ...binding(), chatId: "chat-3", bytes: BYTES })).not.toThrow();
      expect(entries.has(other)).toBe(true);
    });

    it("never deletes a record of another chat that the vault cannot return right now", () => {
      const { store, entries, mine, other } = seeded((ref) =>
        ref === attachmentRef(2) ? "unavailable" : undefined,
      );
      store.stageDeleteForChats(binding().projectPath, ["chat-1"])();
      expect(entries.has(mine)).toBe(false);
      expect(entries.has(other)).toBe(true);
    });

    it("does not touch the vault when the repository has no chats", () => {
      const { store } = seeded(() => undefined, new InjectedVaultError("vault unavailable"));
      expect(() => {
        store.stageDeleteForChats(binding().projectPath, [])();
      }).not.toThrow();
    });

    it("still fails closed on a listing fault when chats are being purged", () => {
      const { store } = seeded(() => undefined, new InjectedVaultError("vault unavailable"));
      expect(() => store.stageDeleteForChats(binding().projectPath, ["chat-1"])).toThrow(
        InjectedVaultError,
      );
    });
  });

  describe("an image a committed turn gave the model", () => {
    interface ImageStore {
      readonly store: ConversationAttachmentStore;
      readonly vault: LocalSecretVault;
      readonly clock: { now: number };
      readonly upload: () => string;
      readonly deliver: (ref: string) => void;
    }
    const imageStore = (capacity: number): ImageStore => {
      const { vault } = memoryVault();
      const clock = { now: 1_000 };
      let minted = 0;
      const store = createConversationAttachmentStore({
        runtimeStateDir: "/unused",
        env: {},
        vault,
        now: () => clock.now,
        totalContentBytes: BYTES.length * capacity,
        mintRef: () => attachmentRef((minted += 1)),
      });
      const upload = (): string => store.put({ ...binding(), bytes: BYTES }).ref;
      const deliver = (ref: string): void => {
        clock.now += 1;
        store.markDelivered(ref, binding());
      };
      return { store, vault, clock, upload, deliver };
    };

    it("outlives the composer's release, but never its original window", () => {
      const { store, clock, upload, deliver } = imageStore(2);
      const delivered = upload();
      const staged = upload();
      deliver(delivered);
      store.deleteBound(delivered, binding());
      store.deleteBound(staged, binding());
      expect(store.resolve(delivered, binding())).toEqual(BYTES);
      expect(() => store.resolve(staged, binding())).toThrow(ConversationAttachmentStoreError);
      clock.now = 1_000 + 30 * 60_000;
      expect(() => store.resolve(delivered, binding())).toThrow(ConversationAttachmentStoreError);
    });

    it("keeps a delivered image when writing the next image fails", () => {
      const { store, vault, upload, deliver } = imageStore(1);
      const first = upload();
      deliver(first);
      const failure = new InjectedVaultError("write refused");
      vi.spyOn(vault, "set").mockImplementationOnce(() => {
        throw failure;
      });
      expect(upload).toThrow(failure);
      expect(store.resolve(first, binding())).toEqual(BYTES);
    });

    it("rolls back the new image when the old one cannot be released", () => {
      const { store, vault, upload, deliver } = imageStore(1);
      const first = upload();
      deliver(first);
      const failure = new InjectedVaultError("delete refused");
      vi.spyOn(vault, "delete").mockImplementationOnce(() => {
        throw failure;
      });
      expect(upload).toThrow(failure);
      expect(vault.list()).toEqual([first]);
      expect(store.resolve(first, binding())).toEqual(BYTES);
    });

    it.each([
      [1, false],
      [2, false],
      [3, false],
      [3, true],
    ] as const)("handles eviction failure %i with restore failure %s", (position, restoreFails) => {
      const { vault, entries } = memoryVault();
      const removed = vi.fn();
      const store = createConversationAttachmentStore({
        runtimeStateDir: "/unused",
        env: {},
        vault,
        totalContentBytes: BYTES.length * 3,
        onRemoved: removed,
      });
      const refs = [1, 2, 3].map(() => {
        const { ref } = store.put({ ...binding(), bytes: BYTES });
        store.markDelivered(ref, binding());
        return ref;
      });
      const previous = new Map(entries);
      const failure = new InjectedVaultError("cannot remove image");
      const remove = vault.delete;
      let attempt = 0;
      vi.spyOn(vault, "delete").mockImplementation((ref): void => {
        attempt += 1;
        if (attempt === position) throw failure;
        remove(ref);
      });
      const restoreError = new InjectedVaultError("restore failed");
      if (restoreFails)
        vi.spyOn(vault, "setMany").mockImplementationOnce(() => {
          throw restoreError;
        });
      const bytes = Buffer.concat([BYTES, BYTES, BYTES]);
      expect(() =>
        store.put({
          ...binding(),
          bytes,
          sizeBytes: bytes.length,
          sha256: createHash("sha256").update(bytes).digest("hex"),
        }),
      ).toThrow(restoreFails ? restoreError : failure);
      if (restoreFails) {
        expect(removed).toHaveBeenCalledWith("made-room", 2);
        expect(entries.size).toBe(1);
        return;
      }
      expect(entries).toEqual(previous);
      expect(removed).not.toHaveBeenCalled();
      for (const ref of refs) expect(store.resolve(ref, binding())).toEqual(BYTES);
    });

    it("makes room for a new image, the longest delivered one first", () => {
      const { store, upload, deliver } = imageStore(3);
      const [first, second, staged] = [upload(), upload(), upload()];
      deliver(second);
      deliver(first);
      const fresh = upload();
      expect(() => store.resolve(second, binding())).toThrow(ConversationAttachmentStoreError);
      for (const kept of [first, staged, fresh])
        expect(store.resolve(kept, binding())).toEqual(BYTES);
    });

    it("counts its age from the first turn that used it", () => {
      const { store, upload, deliver } = imageStore(3);
      const [first, second] = [upload(), upload()];
      upload();
      deliver(first);
      deliver(second);
      // The question is answered again: the image was given to the model once more.
      deliver(first);
      upload();
      expect(() => store.resolve(first, binding())).toThrow(ConversationAttachmentStoreError);
      expect(store.resolve(second, binding())).toEqual(BYTES);
    });

    it("may be gone by the time its turn is saved, which is no failure", () => {
      const { store, clock, upload, deliver } = imageStore(2);
      const [expired, released] = [upload(), upload()];
      store.deleteBound(released, binding());
      expect(() => {
        deliver(released);
      }).not.toThrow();
      clock.now = 1_000 + 30 * 60_000;
      expect(() => {
        deliver(expired);
      }).not.toThrow();
      expect(() => store.resolve(expired, binding())).toThrow(ConversationAttachmentStoreError);
    });

    it("gives nothing up for an upload that would still not fit", () => {
      const { store, upload, deliver } = imageStore(2);
      const [delivered, staged] = [upload(), upload()];
      deliver(delivered);
      const large = Buffer.alloc(BYTES.length * 2, 1);
      expect(() =>
        store.put({
          ...binding(),
          sizeBytes: large.length,
          sha256: createHash("sha256").update(large).digest("hex"),
          bytes: large,
        }),
      ).toThrow(ConversationAttachmentStoreError);
      for (const kept of [delivered, staged]) expect(store.resolve(kept, binding())).toEqual(BYTES);
    });

    it("is handed over only under its own binding and is removed with its chat", () => {
      const { store, vault, upload, deliver } = imageStore(1);
      const ref = upload();
      expect(() => {
        store.markDelivered(ref, { ...binding(), sessionId: "another-session" });
      }).toThrow(ConversationAttachmentStoreError);
      deliver(ref);
      store.deleteForChat("/workspace/project", "chat-1");
      expect(vault.has(ref)).toBe(false);
    });

    it("is refused as corrupt when its delivery mark is not a time", () => {
      expectRecordRemovedDuringValidUpload((record) => {
        record.deliveredAt = "yesterday";
      });
    });
  });

  it("removes expired entries during an upload scan before applying live quotas", () => {
    let now = 1_000;
    const { vault } = memoryVault();
    const refs = [attachmentRef(20), attachmentRef(21)];
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => now,
      ttlMs: 25,
      totalContentBytes: BYTES.length,
      mintRef: () => refs.shift() ?? "missing-ref",
    });
    const expired = store.put({ ...binding(), bytes: BYTES });

    now = 1_026;
    const live = store.put({ ...binding(), bytes: BYTES });

    expect(vault.has(expired.ref)).toBe(false);
    expect(store.resolve(live.ref, binding())).toEqual(BYTES);
  });

  it("allows shorter TTL configuration but refuses extending attachment authority past 30 minutes", () => {
    const { vault } = memoryVault();
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      ttlMs: 30 * 60 * 1_000 + 1,
      mintRef: () => `chat-attachment:${"0".repeat(64)}`,
    });

    expect(() => store.put({ ...binding(), bytes: BYTES })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(vault.list()).toEqual([]);
  });

  it.each([
    { label: "NaN", totalContentBytes: Number.NaN },
    { label: "positive infinity", totalContentBytes: Number.POSITIVE_INFINITY },
    { label: "negative infinity", totalContentBytes: Number.NEGATIVE_INFINITY },
    { label: "zero", totalContentBytes: 0 },
    { label: "a negative value", totalContentBytes: -1 },
    { label: "a fractional byte count", totalContentBytes: 1.5 },
    { label: "an unsafe integer", totalContentBytes: Number.MAX_SAFE_INTEGER + 1 },
  ])("refuses a $label content-byte quota at construction", ({ totalContentBytes }): void => {
    expect(() =>
      createConversationAttachmentStore({
        runtimeStateDir: "/unused",
        env: {},
        vault: memoryVault().vault,
        totalContentBytes,
      }),
    ).toThrow(ConversationAttachmentStoreError);
  });

  it("accepts an exact positive content-byte quota boundary", (): void => {
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault: memoryVault().vault,
      now: () => 1_000,
      totalContentBytes: BYTES.length,
      mintRef: () => attachmentRef(30),
    });

    const uploaded = store.put({ ...binding(), bytes: BYTES });

    expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);
  });

  it("stores safe image MIME canonically and refuses parameterized SVG", () => {
    const { vault } = memoryVault();
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => `chat-attachment:${"f".repeat(64)}`,
    });
    const parameterized = { ...binding(), mimeType: "IMAGE/PNG; profile=safe" };

    const uploaded = store.put({ ...parameterized, bytes: BYTES });

    expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);
    expect(() =>
      store.put({ ...binding(), mimeType: "IMAGE/SVG+XML; charset=UTF-8", bytes: BYTES }),
    ).toThrow(ConversationAttachmentStoreError);
    const oversizedMime = `image/${"a".repeat(MAX_ATTACHMENT_MIME_BYTES - "image/".length + 1)}`;
    expect(() => store.put({ ...binding(), mimeType: oversizedMime, bytes: BYTES })).toThrow(
      ConversationAttachmentStoreError,
    );
  });

  it("removes corrupt records without losing live-byte quota accounting", () => {
    const { vault } = memoryVault();
    vault.set(CORRUPT_REF, "{not-json");
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      totalContentBytes: BYTES.length * 2 - 1,
      mintRef: () => `chat-attachment:${"d".repeat(64)}`,
    });

    const uploaded = store.put({ ...binding(), bytes: BYTES });
    expect(vault.has(CORRUPT_REF)).toBe(false);
    expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);

    vault.set(CORRUPT_REF, JSON.stringify({ schemaVersion: 999 }));
    expect(() => store.put({ ...binding(), bytes: BYTES })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(vault.has(CORRUPT_REF)).toBe(false);
    expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);
  });

  it("removes an oversized shape-valid record instead of blocking a valid upload", () => {
    expectRecordRemovedDuringValidUpload((record): void => {
      record.sizeBytes = Number.MAX_SAFE_INTEGER;
    });
  });

  it("removes a negative-size record without letting it underflow live-byte quota", () => {
    const { vault } = memoryVault();
    const refs = [`chat-attachment:${"1".repeat(64)}`, `chat-attachment:${"2".repeat(64)}`];
    const seedStore = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => refs.shift() ?? "missing-ref",
    });
    const live = seedStore.put({ ...binding(), bytes: BYTES });
    const corrupt = seedStore.put({ ...binding(), chatId: "chat-corrupt", bytes: BYTES });
    mutateStoredRecord(vault, corrupt.ref, (record): void => {
      record.sizeBytes = -BYTES.length;
    });
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      totalContentBytes: BYTES.length * 2 - 1,
      mintRef: () => `chat-attachment:${"3".repeat(64)}`,
    });

    expect(() => store.put({ ...binding(), bytes: BYTES })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(vault.has(corrupt.ref)).toBe(false);
    expect(store.resolve(live.ref, binding())).toEqual(BYTES);
  });

  it.each([
    {
      label: "decoded length",
      mutate: (record: Record<string, unknown>): void => {
        record.contentBase64 = Buffer.from("short", "utf8").toString("base64");
      },
    },
    {
      label: "content hash",
      mutate: (record: Record<string, unknown>): void => {
        record.sha256 = "a".repeat(64);
      },
    },
    {
      label: "non-canonical Base64 alphabet",
      mutate: (record: Record<string, unknown>): void => {
        const content = record.contentBase64;
        if (typeof content !== "string") throw new Error("attachment content fixture missing");
        record.contentBase64 = `!${content.slice(1)}`;
      },
    },
  ])("removes a record with inconsistent $label during quota scan", ({ mutate }) => {
    expectRecordRemovedDuringValidUpload(mutate);
  });

  it.each([
    {
      label: "fractional byte count",
      mutate: (record: Record<string, unknown>): void => {
        record.sizeBytes = 1.5;
      },
    },
    {
      label: "non-canonical image MIME",
      mutate: (record: Record<string, unknown>): void => {
        record.mimeType = "IMAGE/PNG";
      },
    },
    {
      label: "negative session rotation",
      mutate: (record: Record<string, unknown>): void => {
        record.sessionRotationCount = -1;
      },
    },
    {
      label: "unordered timestamps",
      mutate: (record: Record<string, unknown>): void => {
        record.expiresAt = record.createdAt;
      },
    },
    {
      label: "implausibly distant expiry",
      mutate: (record: Record<string, unknown>): void => {
        record.expiresAt = Number.MAX_SAFE_INTEGER;
      },
    },
  ])("removes a record with invalid $label metadata", ({ mutate }) => {
    expectRecordRemovedDuringValidUpload(mutate);
  });

  it("keeps a valid future-created record live and quota-binding", () => {
    const { vault } = memoryVault();
    const seedStore = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => attachmentRef(10),
    });
    const future = seedStore.put({ ...binding(), bytes: BYTES });
    mutateStoredRecord(vault, future.ref, (record): void => {
      record.createdAt = Number.MAX_SAFE_INTEGER - 1_000;
      record.expiresAt = Number.MAX_SAFE_INTEGER;
    });
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      totalContentBytes: BYTES.length * 2 - 1,
      mintRef: () => attachmentRef(11),
    });

    expect(() => store.put({ ...binding(), chatId: "chat-2", bytes: BYTES })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(() => store.resolve(future.ref, binding())).toThrow(ConversationAttachmentStoreError);
    expect(vault.has(future.ref)).toBe(true);
    expect(() => {
      store.deleteBound(future.ref, { ...binding(), chatId: "chat-2" });
    }).toThrow(ConversationAttachmentStoreError);
    expect(vault.has(future.ref)).toBe(true);
    expect(() => {
      store.deleteBound(future.ref, binding());
    }).not.toThrow();
    expect(vault.has(future.ref)).toBe(false);
  });

  it("temporally refuses without deleting another chat attachment after clock rollback", () => {
    let now = 1_000;
    const { vault } = memoryVault();
    const refs = [attachmentRef(12), attachmentRef(13)];
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => now,
      mintRef: () => refs.shift() ?? "missing-ref",
    });
    const original = store.put({ ...binding(), bytes: BYTES });

    now = 900;
    const otherBinding = { ...binding(), chatId: "chat-2" };
    const other = store.put({ ...otherBinding, bytes: BYTES });

    expect(() => store.resolve(original.ref, binding())).toThrow(ConversationAttachmentStoreError);
    expect(vault.has(original.ref)).toBe(true);
    expect(store.resolve(other.ref, otherBinding)).toEqual(BYTES);
    expect(() => store.resolve(other.ref, binding())).toThrow(ConversationAttachmentStoreError);

    now = 1_000;
    expect(store.resolve(original.ref, binding())).toEqual(BYTES);
    expect(() => store.resolve(original.ref, otherBinding)).toThrow(
      ConversationAttachmentStoreError,
    );
  });

  it("allows the 256th live entry and refuses a 257th", () => {
    const { vault } = memoryVault();
    const seedStore = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => attachmentRef(0),
    });
    const seed = seedStore.put({ ...binding(), bytes: BYTES });
    const raw = vault.get(seed.ref);
    if (raw === undefined) throw new Error("stored attachment fixture missing");
    for (let index = 1; index < 255; index += 1) vault.set(attachmentRef(index), raw);
    const refs = [attachmentRef(255), attachmentRef(256)];
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => refs.shift() ?? "missing-ref",
    });

    const boundary = store.put({ ...binding(), bytes: BYTES });

    expect(vault.list()).toHaveLength(256);
    expect(store.resolve(boundary.ref, binding())).toEqual(BYTES);
    expect(() => store.put({ ...binding(), bytes: BYTES })).toThrow(
      ConversationAttachmentStoreError,
    );
    expect(vault.list()).toHaveLength(256);
  });

  it("removes a record whose vault reference violates the attachment-ref contract", () => {
    const { vault } = memoryVault();
    const seedStore = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => `chat-attachment:${"8".repeat(64)}`,
    });
    const seeded = seedStore.put({ ...binding(), bytes: BYTES });
    const raw = vault.get(seeded.ref);
    if (raw === undefined) throw new Error("stored attachment fixture missing");
    vault.delete(seeded.ref);
    vault.set("invalid-attachment-ref", raw);
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      totalContentBytes: BYTES.length,
      mintRef: () => `chat-attachment:${"9".repeat(64)}`,
    });

    const uploaded = store.put({ ...binding(), bytes: BYTES });

    expect(vault.has("invalid-attachment-ref")).toBe(false);
    expect(store.resolve(uploaded.ref, binding())).toEqual(BYTES);
  });

  it("purges corrupt custody with the target chat without deleting another valid chat", () => {
    const { vault } = memoryVault();
    const refs = [`chat-attachment:${"d".repeat(64)}`, `chat-attachment:${"e".repeat(64)}`];
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => refs.shift() ?? "missing-ref",
    });
    const selected = store.put({ ...binding(), bytes: BYTES });
    const otherBinding = { ...binding(), chatId: "chat-2" };
    const other = store.put({ ...otherBinding, bytes: BYTES });
    vault.set(CORRUPT_REF, "null");

    expect(() => {
      store.deleteForChat(binding().projectPath, binding().chatId);
    }).not.toThrow();

    expect(() => store.resolve(selected.ref, binding())).toThrow(ConversationAttachmentStoreError);
    expect(store.resolve(other.ref, otherBinding)).toEqual(BYTES);
    expect(vault.has(CORRUPT_REF)).toBe(false);
  });

  it("propagates non-domain vault failures before chat deletion mutates custody", () => {
    const { vault } = memoryVault();
    const refs = [`chat-attachment:${"f".repeat(64)}`, `chat-attachment:${"1".repeat(64)}`];
    const seedStore = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault,
      now: () => 1_000,
      mintRef: () => refs.shift() ?? "missing-ref",
    });
    const selected = seedStore.put({ ...binding(), bytes: BYTES });
    const otherBinding = { ...binding(), chatId: "chat-2" };
    const other = seedStore.put({ ...otherBinding, bytes: BYTES });
    vault.set(CORRUPT_REF, "opaque");
    const failingVault: LocalSecretVault = {
      ...vault,
      get: (reference): string | undefined => {
        if (reference === CORRUPT_REF) throw new InjectedVaultError("vault unavailable");
        return vault.get(reference);
      },
    };
    const store = createConversationAttachmentStore({
      runtimeStateDir: "/unused",
      env: {},
      vault: failingVault,
      now: () => 1_000,
    });

    expect(() => store.resolve(CORRUPT_REF, binding())).toThrow(InjectedVaultError);
    expect(() => store.put({ ...binding(), bytes: BYTES })).toThrow(InjectedVaultError);
    expect(() => {
      store.deleteForChat(binding().projectPath, binding().chatId);
    }).toThrow(InjectedVaultError);
    expect(seedStore.resolve(selected.ref, binding())).toEqual(BYTES);
    expect(seedStore.resolve(other.ref, otherBinding)).toEqual(BYTES);
    expect(vault.has(CORRUPT_REF)).toBe(true);
  });
});

// Wiring test for `securityLogSink` (Wave 4a, epic #3233 §8): every test above that exercises the
// REAL sharded vault supplies `KEIKO_CONVERSATION_ATTACHMENT_KEY` (env tier) so it never touches
// the keychain, and none supplies `securityLogSink` — this is the one test that forces the
// sharded vault's OWN failure mode, `security.vault.shard-unreadable`, and proves it reaches the
// caller's sink. `options.vault` is deliberately NOT injected: that seam bypasses
// `createShardedLocalSecretVault` entirely, so it cannot exercise this wiring.
//
// THE FAILURE THIS PINS: dropping `sink: options.securityLogSink` from the `createShardedLocalSecretVault`
// call in `createConversationAttachmentStore` (`conversation-attachment-store.ts`) makes `events`
// stay empty below.
describe("createConversationAttachmentStore — securityLogSink wiring to the sharded vault", () => {
  it("records shard-unreadable when a shard file cannot be read for a reason other than absent", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-chat-attachments-secloG-")));
    const events: SecurityLogEvent[] = [];
    const sink: SecurityLogSink = { write: (event): void => void events.push(event) };
    const store = createConversationAttachmentStore({
      runtimeStateDir: root,
      env: { KEIKO_CONVERSATION_ATTACHMENT_KEY: Buffer.alloc(32, 9).toString("base64") },
      securityLogSink: sink,
    });

    const uploaded = store.put({ ...binding(), bytes: BYTES });

    // Replace the just-written shard FILE with a DIRECTORY of the same name: the next read fails
    // with EISDIR, a reason other than "absent" (ENOENT), which is exactly what the sharded vault's
    // own `readShardEnvelope` treats as "one unreadable entry" and reports on the sink.
    const shardName = `entry-${Buffer.from(uploaded.ref, "utf8").toString("hex")}.sealed`;
    const shardPath = join(root, "conversation-attachments", shardName);
    rmSync(shardPath, { force: true });
    mkdirSync(shardPath);

    expect(() => store.resolve(uploaded.ref, binding())).toThrow(ConversationAttachmentStoreError);
    expect(events).toContainEqual(
      expect.objectContaining({ category: "security", op: "security.vault.shard-unreadable" }),
    );
  });
});

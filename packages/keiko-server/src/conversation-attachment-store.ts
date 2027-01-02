import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  classifyAttachmentMime,
  MAX_ATTACHMENT_BYTES,
  normalizeAttachmentMime,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  createShardedLocalSecretVault,
  resolveLocalVaultKey,
  type LocalSecretVault,
} from "@oscharko-dev/keiko-security/secret-vault";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import { SecretboxError } from "@oscharko-dev/keiko-security/errors";

const STORE_DIR = "conversation-attachments";
const KEY_ENV = "KEIKO_CONVERSATION_ATTACHMENT_KEY";
const KEY_SERVICE = "keiko-conversation-attachment-vault";
const KEY_FILE = "conversation-attachment-vault.key";
const REF_PATTERN = /^chat-attachment:[0-9a-f]{64}$/u;
const SHA_PATTERN = /^[0-9a-f]{64}$/u;
const DEFAULT_TTL_MS = 30 * 60 * 1_000;
// Attachment refs are transient authority artifacts. Callers may shorten this window (the test
// seam does), but neither configuration changes nor persisted data may extend it beyond 30 minutes.
const MAX_ATTACHMENT_TTL_MS = DEFAULT_TTL_MS;
const DEFAULT_TOTAL_CONTENT_BYTES = 32 * 1024 * 1024;
// The content-byte quota counts decoded attachment bodies, not Base64, JSON, encryption-envelope, or
// filesystem bytes. This independent cap bounds per-entry envelope/decryption work even when every
// attachment is tiny. A normal conversation cannot approach 256 live images.
const MAX_LIVE_ENTRIES = 256;
const MAX_CONTENT_BASE64_LENGTH = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3);

export interface ConversationAttachmentBinding {
  readonly sessionId: string;
  readonly sessionRotationCount: number;
  readonly projectPath: string;
  readonly chatId: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

export interface ConversationAttachmentPut extends ConversationAttachmentBinding {
  readonly bytes: Buffer;
  /** Joins what the upload removed to the upload's own request; never stored. */
  readonly correlationId?: string | undefined;
}

interface StoredAttachment extends ConversationAttachmentBinding {
  readonly schemaVersion: 1;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** Set once a committed turn gave the image to the model: that turn, not the composer, owns it. */
  readonly deliveredAt?: number;
  readonly contentBase64: string;
}

export interface ConversationAttachmentStore {
  readonly put: (input: ConversationAttachmentPut) => {
    readonly ref: string;
    readonly expiresAt: number;
  };
  /** `correlationId` is the reading turn's: an image found expired is recorded on its timeline. */
  readonly resolve: (
    ref: string,
    binding: ConversationAttachmentBinding,
    correlationId?: string,
  ) => Buffer;
  /**
   * Hands a staged image to the committed turn that gave it to the model. It stays sealed for the
   * rest of its unchanged window, so the same question can be answered again with it. An answer that
   * took longer than that window finds nothing left to keep, which is no failure.
   */
  readonly markDelivered: (ref: string, binding: ConversationAttachmentBinding) => void;
  /** Deletes every expired (and corrupt) record; `nextExpiryAt` is when the next live one expires. */
  readonly purgeExpired: () => { readonly nextExpiryAt?: number | undefined };
  /** The composer lets go of a staged image. One that a committed turn owns stays with that turn. */
  readonly deleteBound: (ref: string, binding: ConversationAttachmentBinding) => void;
  /**
   * Deletes every record bound to one chat (and corrupt custody) and returns how many records could
   * not be read. Such a record names no chat it can be proven to belong to: it stays on disk, never
   * deleted and never blocking, as in a repository removal (#4667). A vault that cannot be listed
   * throws, so the chat stays for a retry.
   */
  readonly deleteForChat: (projectPath: string, chatId: string) => { readonly unreadable: number };
  /**
   * Enumerates the vault once and returns the deletion of every record bound to one of these chats
   * (and of corrupt custody), without deleting anything yet. A listing failure throws here, so a
   * caller can keep its own state intact and run the returned deletion only after that state moved.
   * A record that cannot be read (it does not decrypt, or the vault cannot return it right now) has
   * no binding that can be trusted: it is never deleted, because it may belong to another chat, and
   * it never blocks the staging. `onUnreadable` receives how many such records were left in place.
   */
  readonly stageDeleteForChats: (
    projectPath: string,
    chatIds: readonly string[],
    onUnreadable?: (count: number) => void,
  ) => () => void;
}

export interface CreateConversationAttachmentStoreOptions {
  readonly runtimeStateDir: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly vault?: LocalSecretVault | undefined;
  readonly now?: (() => number) | undefined;
  readonly mintRef?: (() => string) | undefined;
  readonly ttlMs?: number | undefined;
  /** Maximum aggregate decoded attachment-content bytes retained as live records. */
  readonly totalContentBytes?: number | undefined;
  /**
   * Optional activity-log seam (ADR-0019, Wave 4a epic #3233 §8; see
   * `@oscharko-dev/keiko-security/log-port.ts`). When wired, a shard file this vault cannot read
   * for a reason other than "absent" emits one `security.vault.shard-unreadable` event instead of
   * failing silently. Ignored when `vault` is injected directly (tests). Omitted or `undefined`
   * keeps the vault exactly as silent as before this change.
   */
  readonly securityLogSink?: SecurityLogSink | undefined;
  /** Hears of images this store gave up on its own, never of those a person or a chat removed. */
  readonly onRemoved?: ((reason: AttachmentRemovalReason, count: number) => void) | undefined;
}

/** `expired` counts records past their lifetime and corrupt ones, `made-room` those a new one replaced. */
export type AttachmentRemovalReason = "expired" | "made-room";

export class ConversationAttachmentStoreError extends Error {
  public constructor() {
    super("Conversation attachment is unavailable or no longer authorized.");
    this.name = "ConversationAttachmentStoreError";
  }
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function isCanonicalStoredImageMime(value: unknown): value is string {
  return (
    typeof value === "string" &&
    normalizeAttachmentMime(value) === value &&
    classifyAttachmentMime(value) === "image"
  );
}

function isStoredSha256(value: unknown): value is string {
  return typeof value === "string" && SHA_PATTERN.test(value);
}

function isBoundedStoredBase64(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_CONTENT_BASE64_LENGTH;
}

function hasStoredAttachmentStrings(record: Record<string, unknown>): boolean {
  return (
    typeof record.sessionId === "string" &&
    typeof record.projectPath === "string" &&
    typeof record.chatId === "string" &&
    isCanonicalStoredImageMime(record.mimeType) &&
    isStoredSha256(record.sha256) &&
    isBoundedStoredBase64(record.contentBase64)
  );
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function hasValidStoredTimeline(createdAt: unknown, expiresAt: unknown): boolean {
  return (
    isNonNegativeSafeInteger(createdAt) &&
    isPositiveSafeInteger(expiresAt) &&
    expiresAt > createdAt &&
    expiresAt - createdAt <= MAX_ATTACHMENT_TTL_MS
  );
}

function hasStoredAttachmentNumbers(record: Record<string, unknown>): boolean {
  return (
    isNonNegativeSafeInteger(record.sessionRotationCount) &&
    isPositiveSafeInteger(record.sizeBytes) &&
    record.sizeBytes <= MAX_ATTACHMENT_BYTES &&
    (record.deliveredAt === undefined || isNonNegativeSafeInteger(record.deliveredAt)) &&
    hasValidStoredTimeline(record.createdAt, record.expiresAt)
  );
}

function isStoredAttachment(value: unknown, ref: string): value is StoredAttachment {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    REF_PATTERN.test(ref) &&
    record.schemaVersion === 1 &&
    hasStoredAttachmentStrings(record) &&
    hasStoredAttachmentNumbers(record)
  );
}

function encodedBase64Length(sizeBytes: number): number {
  return 4 * Math.ceil(sizeBytes / 3);
}

function decodeVerified(stored: StoredAttachment): Buffer {
  if (stored.contentBase64.length !== encodedBase64Length(stored.sizeBytes)) {
    throw new ConversationAttachmentStoreError();
  }
  const bytes = Buffer.from(stored.contentBase64, "base64");
  if (
    bytes.length !== stored.sizeBytes ||
    bytes.toString("base64") !== stored.contentBase64 ||
    sha256(bytes) !== stored.sha256
  ) {
    throw new ConversationAttachmentStoreError();
  }
  return bytes;
}

interface VerifiedStoredAttachment {
  readonly stored: StoredAttachment;
  readonly bytes: Buffer;
}

function readStored(vault: LocalSecretVault, ref: string): VerifiedStoredAttachment {
  return readStoredFromRaw(vault.get(ref), ref);
}

function readStoredFromRaw(raw: string | undefined, ref: string): VerifiedStoredAttachment {
  let parsed: unknown;
  try {
    parsed = raw === undefined ? undefined : JSON.parse(raw);
  } catch (error) {
    if (error instanceof SyntaxError) throw new ConversationAttachmentStoreError();
    throw error;
  }
  if (!isStoredAttachment(parsed, ref)) throw new ConversationAttachmentStoreError();
  return { stored: parsed, bytes: decodeVerified(parsed) };
}

function sameBinding(stored: StoredAttachment, binding: ConversationAttachmentBinding): boolean {
  const storedMimeType = normalizeAttachmentMime(stored.mimeType);
  return (
    storedMimeType !== undefined &&
    stored.sessionId === binding.sessionId &&
    stored.sessionRotationCount === binding.sessionRotationCount &&
    stored.projectPath === binding.projectPath &&
    stored.chatId === binding.chatId &&
    storedMimeType === normalizeAttachmentMime(binding.mimeType) &&
    stored.sizeBytes === binding.sizeBytes &&
    stored.sha256 === binding.sha256
  );
}

function validatePut(input: ConversationAttachmentPut): string {
  const mimeType = normalizeAttachmentMime(input.mimeType);
  if (
    mimeType === undefined ||
    classifyAttachmentMime(input.mimeType) !== "image" ||
    input.bytes.length === 0 ||
    input.bytes.length > MAX_ATTACHMENT_BYTES ||
    !isNonNegativeSafeInteger(input.sessionRotationCount) ||
    input.sizeBytes !== input.bytes.length ||
    !SHA_PATTERN.test(input.sha256) ||
    sha256(input.bytes) !== input.sha256
  ) {
    throw new ConversationAttachmentStoreError();
  }
  return mimeType;
}

type PurgeScanOutcome =
  | { readonly kind: "unreadable" }
  | { readonly kind: "corrupt" }
  | { readonly kind: "valid"; readonly stored: StoredAttachment };

// Only a record that was read and then failed validation is corrupt custody. A record that does not
// decrypt (another key, a damaged file) or that the vault cannot return right now (permission, I/O)
// is unreadable: nothing proves whose it is, so it is never purged and never blocks (#4667).
function classifyForPurge(vault: LocalSecretVault, ref: string): PurgeScanOutcome {
  let raw: string | undefined;
  try {
    raw = vault.get(ref);
  } catch (error) {
    if (error instanceof SecretboxError) return { kind: "unreadable" };
    throw error;
  }
  if (raw === undefined) return { kind: "unreadable" };
  try {
    return { kind: "valid", stored: readStoredFromRaw(raw, ref).stored };
  } catch (error) {
    if (error instanceof ConversationAttachmentStoreError) return { kind: "corrupt" };
    throw error;
  }
}

interface DeliveredAttachment {
  readonly ref: string;
  readonly sizeBytes: number;
  readonly deliveredAt: number;
}

interface LiveAttachmentUsage {
  readonly contentBytes: number;
  readonly entries: number;
  readonly delivered: readonly DeliveredAttachment[];
  readonly nextExpiryAt?: number | undefined;
}

function currentLiveUsage(runtime: AttachmentStoreRuntime, now: number): LiveAttachmentUsage {
  const vault = runtime.getVault();
  let contentBytes = 0;
  let entries = 0;
  const gone: string[] = [];
  let nextExpiryAt: number | undefined;
  const delivered: DeliveredAttachment[] = [];
  for (const ref of vault.list()) {
    const outcome = classifyForPurge(vault, ref);
    // A record that cannot be read right now proves nothing about whose it is: an upload neither
    // deletes it nor fails over it (#4667). It counts toward no quota until it can be read again.
    if (outcome.kind === "unreadable") continue;
    if (outcome.kind === "corrupt") {
      // This dedicated vault cannot safely resolve a malformed record. Remove it without logging
      // body-bearing parse context so it can neither consume quota nor block later valid uploads.
      gone.push(ref);
      continue;
    }
    const { stored } = outcome;
    if (stored.expiresAt <= now) {
      gone.push(ref);
    } else {
      nextExpiryAt = Math.min(nextExpiryAt ?? stored.expiresAt, stored.expiresAt);
      // A wall-clock rollback can make a valid record appear future-created. It remains live and
      // authority-bound; the content-byte and cardinality caps bound its quota impact until expiry.
      contentBytes += stored.sizeBytes;
      entries += 1;
      if (stored.deliveredAt !== undefined)
        delivered.push({ ref, sizeBytes: stored.sizeBytes, deliveredAt: stored.deliveredAt });
    }
  }
  giveUp(runtime, "expired", gone);
  return { contentBytes, entries, delivered, nextExpiryAt };
}

// An image kept only so its question can be asked again never blocks a new one: the oldest of them
// make room. Without enough of them the quota refuses the upload and nothing is given up.
function planEvictions(
  runtime: AttachmentStoreRuntime,
  usage: LiveAttachmentUsage,
  sizeBytes: number,
): readonly string[] {
  let entries = usage.entries;
  let contentBytes = usage.contentBytes;
  const evicted: string[] = [];
  const oldestFirst = [...usage.delivered].sort((a, b) => a.deliveredAt - b.deliveredAt);
  while (entries >= MAX_LIVE_ENTRIES || contentBytes + sizeBytes > runtime.totalContentBytes) {
    const next = oldestFirst.shift();
    if (next === undefined) throw new ConversationAttachmentStoreError();
    evicted.push(next.ref);
    entries -= 1;
    contentBytes -= next.sizeBytes;
  }
  return evicted;
}

interface AttachmentStoreRuntime {
  readonly getVault: () => LocalSecretVault;
  readonly now: () => number;
  readonly ttlMs: number;
  readonly totalContentBytes: number;
  readonly mintRef: () => string;
  readonly onRemoved: (reason: AttachmentRemovalReason, count: number) => void;
}

// Keep the first deletion failure separate from a second storage fault during recovery.
// The existing removal event counts only records left retired after the operation.
function restoreRetired(
  runtime: AttachmentStoreRuntime,
  retired: ReadonlyMap<string, string>,
): void {
  if (retired.size === 0) return;
  try {
    runtime.getVault().setMany(retired);
  } catch (error) {
    runtime.onRemoved("made-room", retired.size);
    throw error;
  }
}

// Unlike expiry, stop at the first refusal. Restore the exact delivered records,
// including binding and original expiry.
function publishAttachment(
  runtime: AttachmentStoreRuntime,
  ref: string,
  stored: StoredAttachment,
  evicted: readonly string[],
): void {
  const vault = runtime.getVault();
  const retired = new Map<string, string>();
  vault.set(ref, JSON.stringify(stored));
  try {
    for (const previous of evicted) {
      const raw = vault.get(previous);
      if (raw === undefined) throw new ConversationAttachmentStoreError();
      vault.delete(previous);
      retired.set(previous, raw);
    }
  } catch (error) {
    try {
      vault.delete(ref);
    } finally {
      restoreRetired(runtime, retired);
    }
    throw error;
  }
  if (retired.size > 0) runtime.onRemoved("made-room", retired.size);
}

function putAttachment(
  runtime: AttachmentStoreRuntime,
  input: ConversationAttachmentPut,
): { readonly ref: string; readonly expiresAt: number } {
  const vault = runtime.getVault();
  const mimeType = validatePut(input);
  const createdAt = runtime.now();
  const expiresAt = createdAt + runtime.ttlMs;
  if (!hasValidStoredTimeline(createdAt, expiresAt)) {
    throw new ConversationAttachmentStoreError();
  }
  const usage = currentLiveUsage(runtime, createdAt);
  const evicted = planEvictions(runtime, usage, input.sizeBytes);
  const ref = runtime.mintRef();
  if (!REF_PATTERN.test(ref) || vault.has(ref)) throw new ConversationAttachmentStoreError();
  const stored: StoredAttachment = {
    schemaVersion: 1,
    sessionId: input.sessionId,
    sessionRotationCount: input.sessionRotationCount,
    projectPath: input.projectPath,
    chatId: input.chatId,
    mimeType,
    sizeBytes: input.sizeBytes,
    sha256: input.sha256,
    createdAt,
    expiresAt,
    contentBase64: input.bytes.toString("base64"),
  };
  publishAttachment(runtime, ref, stored, evicted);
  return { ref, expiresAt: stored.expiresAt };
}

function resolveAttachment(
  runtime: AttachmentStoreRuntime,
  ref: string,
  binding: ConversationAttachmentBinding,
): Buffer {
  const vault = runtime.getVault();
  if (!REF_PATTERN.test(ref)) throw new ConversationAttachmentStoreError();
  const { stored, bytes } = readStored(vault, ref);
  const now = runtime.now();
  if (stored.expiresAt <= now) {
    giveUp(runtime, "expired", [ref]);
    throw new ConversationAttachmentStoreError();
  }
  // A clock rollback makes a valid record appear future-created. Keep it quota-bound and sealed,
  // but do not release its bytes until the clock again reaches the original authority start.
  if (stored.createdAt > now) throw new ConversationAttachmentStoreError();
  if (!sameBinding(stored, binding)) throw new ConversationAttachmentStoreError();
  return bytes;
}

function boundLiveRecord(
  runtime: AttachmentStoreRuntime,
  ref: string,
  binding: ConversationAttachmentBinding,
): StoredAttachment {
  if (!REF_PATTERN.test(ref)) throw new ConversationAttachmentStoreError();
  const { stored } = readStored(runtime.getVault(), ref);
  if (stored.expiresAt <= runtime.now() || !sameBinding(stored, binding)) {
    throw new ConversationAttachmentStoreError();
  }
  return stored;
}

function deleteBoundAttachment(
  runtime: AttachmentStoreRuntime,
  ref: string,
  binding: ConversationAttachmentBinding,
): void {
  if (boundLiveRecord(runtime, ref, binding).deliveredAt !== undefined) return;
  runtime.getVault().delete(ref);
}

function markAttachmentDelivered(
  runtime: AttachmentStoreRuntime,
  ref: string,
  binding: ConversationAttachmentBinding,
): void {
  const vault = runtime.getVault();
  if (!REF_PATTERN.test(ref)) throw new ConversationAttachmentStoreError();
  if (!vault.has(ref)) return;
  const { stored } = readStored(vault, ref);
  if (stored.expiresAt <= runtime.now()) return;
  if (!sameBinding(stored, binding)) throw new ConversationAttachmentStoreError();
  if (stored.deliveredAt !== undefined) return;
  vault.set(ref, JSON.stringify({ ...stored, deliveredAt: runtime.now() }));
}

interface PurgeScope {
  readonly projectPath: string;
  readonly chatIds: readonly string[];
  /** Receives how many records could not be read; they are kept, never blocking. */
  readonly onUnreadable?: ((count: number) => void) | undefined;
}

function stageChatsAttachmentDeletion(
  runtime: AttachmentStoreRuntime,
  { projectPath, chatIds, onUnreadable }: PurgeScope,
): () => void {
  if (chatIds.length === 0) return (): void => undefined;
  const vault = runtime.getVault();
  const chats = new Set(chatIds);
  const refsToDelete: string[] = [];
  let unreadable = 0;
  for (const ref of vault.list()) {
    const outcome = classifyForPurge(vault, ref);
    if (outcome.kind === "unreadable") {
      unreadable += 1;
    } else if (outcome.kind === "corrupt") {
      // This dedicated vault contains only attachment custody. A record that was read but is not a
      // valid attachment has no binding that can be recovered, so it joins the same two-phase purge
      // as the selected chats. Collection finishes before deletion, preserving fail-closed behavior
      // for genuine vault failures.
      refsToDelete.push(ref);
    } else if (outcome.stored.projectPath === projectPath && chats.has(outcome.stored.chatId)) {
      refsToDelete.push(ref);
    }
  }
  if (unreadable > 0) onUnreadable?.(unreadable);
  return (): void => {
    deleteEvery(vault, refsToDelete);
  };
}

// A removal deletes its images after its rows, so an image skipped here could not be found again
// by retrying it: every image is attempted, and the first failure is raised once all were (#4667).
function deleteEvery(
  vault: LocalSecretVault,
  refs: readonly string[],
  onDeleted?: () => void,
): void {
  for (const [index, ref] of refs.entries()) {
    try {
      vault.delete(ref);
      onDeleted?.();
    } catch (error) {
      deleteRestKeepingFirst(vault, refs.slice(index + 1), error, onDeleted);
      throw error;
    }
  }
}

// Every image that went is counted, also when another one could not be deleted.
function giveUp(
  runtime: AttachmentStoreRuntime,
  reason: AttachmentRemovalReason,
  refs: readonly string[],
): void {
  let count = 0;
  try {
    deleteEvery(runtime.getVault(), refs, () => {
      count += 1;
    });
  } finally {
    if (count > 0) runtime.onRemoved(reason, count);
  }
}

// The images after a failed one are still deleted; a later failure gives way to the first.
function deleteRestKeepingFirst(
  vault: LocalSecretVault,
  refs: readonly string[],
  first: unknown,
  onDeleted?: () => void,
): void {
  try {
    deleteEvery(vault, refs, onDeleted);
  } catch {
    throw first;
  }
}

export function conversationAttachmentStoreDir(runtimeStateDir: string): string {
  return join(runtimeStateDir, STORE_DIR);
}

function openAttachmentVault(options: CreateConversationAttachmentStoreOptions): LocalSecretVault {
  const storeDir = conversationAttachmentStoreDir(options.runtimeStateDir);
  return createShardedLocalSecretVault({
    key: resolveLocalVaultKey({
      env: options.env,
      vaultDir: storeDir,
      envVarName: KEY_ENV,
      keychainService: KEY_SERVICE,
      keyfileName: KEY_FILE,
      sink: options.securityLogSink,
    }).key,
    storeDir,
    sink: options.securityLogSink,
  });
}

export function createConversationAttachmentStore(
  options: CreateConversationAttachmentStoreOptions,
): ConversationAttachmentStore {
  let cachedVault = options.vault;
  const getVault = (): LocalSecretVault => (cachedVault ??= openAttachmentVault(options));
  const now = options.now ?? Date.now;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const totalContentBytes = options.totalContentBytes ?? DEFAULT_TOTAL_CONTENT_BYTES;
  if (!isPositiveSafeInteger(totalContentBytes)) {
    throw new ConversationAttachmentStoreError();
  }
  const mintRef =
    options.mintRef ?? ((): string => `chat-attachment:${randomBytes(32).toString("hex")}`);
  const runtime: AttachmentStoreRuntime = {
    getVault,
    now,
    ttlMs,
    totalContentBytes,
    mintRef,
    onRemoved: options.onRemoved ?? ((): void => undefined),
  };

  return {
    put: (input): { readonly ref: string; readonly expiresAt: number } =>
      putAttachment(runtime, input),
    resolve: (ref, binding): Buffer => resolveAttachment(runtime, ref, binding),
    markDelivered: (ref, binding): void => {
      markAttachmentDelivered(runtime, ref, binding);
    },
    purgeExpired: (): ReturnType<ConversationAttachmentStore["purgeExpired"]> => {
      const { nextExpiryAt } = currentLiveUsage(runtime, now());
      return { nextExpiryAt };
    },
    deleteBound: (ref, binding): void => {
      deleteBoundAttachment(runtime, ref, binding);
    },
    deleteForChat: (projectPath, chatId): { readonly unreadable: number } => {
      let unreadable = 0;
      const onUnreadable = (count: number): void => {
        unreadable = count;
      };
      stageChatsAttachmentDeletion(runtime, { projectPath, chatIds: [chatId], onUnreadable })();
      return { unreadable };
    },
    stageDeleteForChats: (projectPath, chatIds, onUnreadable): (() => void) =>
      stageChatsAttachmentDeletion(runtime, { projectPath, chatIds, onUnreadable }),
  };
}

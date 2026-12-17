import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  MAX_DESKTOP_CHAT_INPUT_CHARS,
  type ChatDraft,
  type ChatDraftUpdate,
  type CodingWorkbenchDraftUpdate,
  type CodingWorkbenchHandoffResolution,
  type CodingWorkbenchHandoffSource,
  codingWorkbenchHandoffDraftIdForWindow,
  codingWorkbenchHandoffReceipt,
  codingWorkbenchHandoffReviewAllowsClose,
  codingWorkbenchHandoffReviewBinding,
  decodeCodingWorkbenchHandoffSource,
  isCodingWorkbenchDraftWindowId,
  isCodingWorkbenchHandoffDraftId,
  parseCodingWorkbenchHandoffSource,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { CODING_WORKBENCH_TASK_INTENT_MAX_CHARS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime";
import { invalidRequest, notFound, UiStoreError } from "./errors.js";
import { withImmediateTransaction } from "./transaction.js";

function storedDraft(row: Record<string, unknown> | undefined, label: string): ChatDraft {
  if (row === undefined) return { text: "", revision: 0 };
  if (typeof row.text !== "string" || typeof row.revision !== "number")
    throw new UiStoreError("INTERNAL", `Stored ${label} is invalid.`, 500);
  return { text: row.text, revision: row.revision };
}

function assertDraftUpdate(update: ChatDraftUpdate): void {
  if (
    !Number.isSafeInteger(update.expectedRevision) ||
    update.expectedRevision < 0 ||
    update.expectedRevision >= Number.MAX_SAFE_INTEGER
  )
    throw invalidRequest("Invalid draft revision.");
  if (
    update.text.length > MAX_DESKTOP_CHAT_INPUT_CHARS ||
    Buffer.byteLength(update.text, "utf8") > MAX_DESKTOP_CHAT_INPUT_BYTES
  )
    throw invalidRequest("The draft exceeds the message size limit.");
}

function assertDraftRevision(draft: ChatDraft, expected: number): void {
  if (draft.revision !== expected)
    throw new UiStoreError("INVALID_REQUEST", "The draft revision is stale.", 409, {
      reason: "stale-revision",
    });
}

/** One revision-checked write for every private draft owner (ADR-0114 D1). */
function compareAndSwapDraft(
  db: DatabaseSync,
  update: ChatDraftUpdate,
  read: () => ChatDraft,
  write: (text: string, revision: number) => void,
): ChatDraft {
  assertDraftUpdate(update);
  return withImmediateTransaction(db, () => {
    const current = read();
    assertDraftRevision(current, update.expectedRevision);
    // Keep an empty row as a revision tombstone, so stale tabs cannot resurrect sent text.
    const revision = current.revision + 1;
    write(update.text, revision);
    return { text: update.text, revision };
  });
}

/** Reuses the private UiStore database; drafts never enter chat lists, messages or evidence. */
export function readChatDraft(db: DatabaseSync, chatId: string): ChatDraft {
  if (db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId) === undefined)
    throw notFound("Chat");
  return storedDraft(
    db.prepare("SELECT text, revision FROM chat_drafts WHERE chat_id = ?").get(chatId),
    "chat draft",
  );
}

export function updateChatDraft(
  db: DatabaseSync,
  chatId: string,
  update: ChatDraftUpdate,
): ChatDraft {
  return compareAndSwapDraft(
    db,
    update,
    () => readChatDraft(db, chatId),
    (text, revision) => {
      db.prepare(
        `INSERT INTO chat_drafts (chat_id, text, revision) VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET text = excluded.text, revision = excluded.revision`,
      ).run(chatId, text, revision);
    },
  );
}

function assertCodingWorkbenchWindowId(windowId: string): void {
  if (!isCodingWorkbenchDraftWindowId(windowId) && !isCodingWorkbenchHandoffDraftId(windowId)) {
    throw notFound("Coding Workbench draft");
  }
}

/**
 * The unsent Coding Workbench composer text of one Workbench window, so a reload during a start
 * or before a follow-up restores it. Keyed by the window id the persisted workspace layout keeps.
 */
export function readCodingWorkbenchDraft(db: DatabaseSync, windowId: string): ChatDraft {
  assertCodingWorkbenchWindowId(windowId);
  if (isCodingWorkbenchHandoffDraftId(windowId)) return readHandoffReview(db, windowId);
  return storedDraft(
    db
      .prepare("SELECT text, revision FROM coding_workbench_drafts WHERE window_id = ?")
      .get(windowId),
    "Coding Workbench draft",
  );
}

// This private row is only visible with the exact current review. It contains source coordinates
// and is written or removed in the same transaction as the corresponding owner marker.
function handoffSourceKey(reviewId: string): string {
  return `coding-handoff-source-${reviewId}`;
}

function sourceBinding(source: CodingWorkbenchHandoffSource): string {
  return createHash("sha256").update(JSON.stringify(source)).digest("hex");
}

function readHandoffReview(db: DatabaseSync, reviewId: string): ChatDraft {
  const row = db
    .prepare(
      `SELECT review.text, review.revision, source.text AS source
       FROM coding_workbench_drafts AS review
       LEFT JOIN coding_workbench_drafts AS source ON source.window_id = ?
       WHERE review.window_id = ?`,
    )
    .get(handoffSourceKey(reviewId), reviewId);
  const review = storedDraft(row, "Coding Workbench draft");
  const source = decodeCodingWorkbenchHandoffSource(row?.source);
  return source !== undefined &&
    sourceBinding(source) === codingWorkbenchHandoffReviewBinding(review.text)
    ? { ...review, handoffSource: source }
    : review;
}

function sourceForClaim(
  update: CodingWorkbenchDraftUpdate,
): CodingWorkbenchHandoffSource | undefined {
  if (update.handoffClaim === undefined) return undefined;
  const source = parseCodingWorkbenchHandoffSource(update.handoffClaim);
  if (source === undefined || sourceBinding(source) !== update.text)
    throw invalidRequest("Invalid Chat handoff claim.");
  return source;
}

function writeWorkbenchDraft(db: DatabaseSync, id: string, text: string, revision: number): void {
  db.prepare(
    `INSERT INTO coding_workbench_drafts (window_id, text, revision) VALUES (?, ?, ?)
    ON CONFLICT(window_id) DO UPDATE SET text = excluded.text, revision = excluded.revision`,
  ).run(id, text, revision);
}

function assertHandoffResolution(handoff: CodingWorkbenchHandoffResolution): void {
  if (
    !/^[0-9a-f]{64}$/u.test(handoff.binding) ||
    !Number.isSafeInteger(handoff.expectedReviewRevision) ||
    handoff.expectedReviewRevision < 0 ||
    handoff.expectedReviewRevision >= Number.MAX_SAFE_INTEGER
  )
    throw invalidRequest("Invalid Chat handoff revision or binding.");
}

function staleHandoffReview(reason?: "pending-review"): UiStoreError {
  return new UiStoreError(
    "INVALID_REQUEST",
    "The Chat handoff review is no longer current.",
    409,
    reason === undefined ? undefined : { reason },
  );
}

// This identity-only row is private to the draft transaction. Its key is outside the public
// window/draft namespaces, and the slot can move to another review without erasing the receipt.
function handoffReceiptKey(reviewId: string, binding: string): string {
  const identity = createHash("sha256")
    .update(JSON.stringify([reviewId, binding]))
    .digest("base64url");
  return `coding-receipt-${identity}`;
}

function handoffReceipt(
  db: DatabaseSync,
  key: string,
): CodingWorkbenchHandoffResolution["action"] | undefined {
  const row = db.prepare("SELECT text FROM coding_workbench_drafts WHERE window_id = ?").get(key);
  if (row === undefined) return undefined;
  if (row.text !== "add" && row.text !== "dismiss")
    throw new UiStoreError("INTERNAL", "Stored Chat handoff receipt is invalid.", 500);
  return row.text;
}

/** One SQLite transaction owns both the composer text and the exact completion receipt. */
function resolveWorkbenchHandoff(
  db: DatabaseSync,
  windowId: string,
  update: ChatDraftUpdate,
  handoff: CodingWorkbenchHandoffResolution,
): ChatDraft {
  assertHandoffResolution(handoff);
  const reviewId = codingWorkbenchHandoffDraftIdForWindow(windowId);
  if (reviewId === undefined) throw notFound("Coding Workbench draft");
  if (handoff.action === "add" && update.text.length > CODING_WORKBENCH_TASK_INTENT_MAX_CHARS)
    throw invalidRequest("The Chat handoff exceeds the task size limit.");
  return withImmediateTransaction(db, () => {
    const composer = readCodingWorkbenchDraft(db, windowId);
    const review = readCodingWorkbenchDraft(db, reviewId);
    const receipt = codingWorkbenchHandoffReceipt(handoff.binding);
    const receiptKey = handoffReceiptKey(reviewId, handoff.binding);
    const settled = handoffReceipt(db, receiptKey);
    if (settled === "dismiss" && handoff.action === "add") throw staleHandoffReview();
    if (settled !== undefined) return composer;
    if (codingWorkbenchHandoffReviewBinding(review.text) !== handoff.binding) {
      if (handoff.action !== "dismiss") throw staleHandoffReview();
      // Retire this exact attempt even when its claim has not reached the store.
      writeWorkbenchDraft(db, receiptKey, handoff.action, 1);
      return composer;
    }
    assertDraftRevision(review, handoff.expectedReviewRevision);
    const next =
      handoff.action === "dismiss"
        ? composer
        : writeHandoffComposer(db, windowId, composer, update);
    writeWorkbenchDraft(db, reviewId, receipt, review.revision + 1);
    db.prepare("DELETE FROM coding_workbench_drafts WHERE window_id = ?").run(
      handoffSourceKey(reviewId),
    );
    writeWorkbenchDraft(db, receiptKey, handoff.action, 1);
    return next;
  });
}

/** New owners commit bound source coordinates. Existing owners can revise their own excerpt. */
function updateHandoffReview(
  db: DatabaseSync,
  windowId: string,
  update: CodingWorkbenchDraftUpdate,
): ChatDraft {
  assertDraftUpdate(update);
  const source = sourceForClaim(update);
  const binding = codingWorkbenchHandoffReviewBinding(update.text);
  if (binding === undefined) throw invalidRequest("Invalid Chat handoff review.");
  return withImmediateTransaction(db, () => {
    const current = readCodingWorkbenchDraft(db, windowId);
    assertDraftRevision(current, update.expectedRevision);
    const owner = codingWorkbenchHandoffReviewBinding(current.text);
    if (owner !== undefined && owner !== binding) throw staleHandoffReview();
    if (owner === binding && update.text === binding) return current;
    if (
      (owner === undefined && source === undefined) ||
      current.text === codingWorkbenchHandoffReceipt(binding) ||
      handoffReceipt(db, handoffReceiptKey(windowId, binding)) !== undefined
    )
      throw staleHandoffReview();
    return writeHandoffReview(db, windowId, { ...current, text: update.text }, source);
  });
}

function writeHandoffReview(
  db: DatabaseSync,
  windowId: string,
  current: ChatDraft,
  source: CodingWorkbenchHandoffSource | undefined,
): ChatDraft {
  const next = { ...current, revision: current.revision + 1 };
  writeWorkbenchDraft(db, windowId, next.text, next.revision);
  if (source === undefined) return next;
  writeWorkbenchDraft(db, handoffSourceKey(windowId), JSON.stringify(source), next.revision);
  return { ...next, handoffSource: source };
}

function writeHandoffComposer(
  db: DatabaseSync,
  windowId: string,
  current: ChatDraft,
  update: ChatDraftUpdate,
): ChatDraft {
  assertDraftRevision(current, update.expectedRevision);
  const next = { text: update.text, revision: current.revision + 1 };
  writeWorkbenchDraft(db, windowId, next.text, next.revision);
  return next;
}

function closeHandoffReview(
  db: DatabaseSync,
  windowId: string,
  update: CodingWorkbenchDraftUpdate,
): ChatDraft {
  if (
    !isCodingWorkbenchHandoffDraftId(windowId) ||
    update.text !== "" ||
    update.handoff !== undefined ||
    update.handoffClaim !== undefined
  )
    throw invalidRequest("Invalid Chat handoff close.");
  assertDraftUpdate(update);
  return withImmediateTransaction(db, () => {
    const current = readHandoffReview(db, windowId);
    assertDraftRevision(current, update.expectedRevision);
    if (!codingWorkbenchHandoffReviewAllowsClose(current.text))
      throw staleHandoffReview("pending-review");
    // A claimant that observed the previous revision now loses its compare-and-set. Preserve
    // both the settled review marker and the separate private receipts.
    return writeHandoffReview(db, windowId, current, undefined);
  });
}

export function updateCodingWorkbenchDraft(
  db: DatabaseSync,
  windowId: string,
  update: CodingWorkbenchDraftUpdate,
): ChatDraft {
  assertCodingWorkbenchWindowId(windowId);
  if (update.closeHandoff === true) return closeHandoffReview(db, windowId, update);
  const review = isCodingWorkbenchHandoffDraftId(windowId);
  if (update.handoffClaim !== undefined && (!review || update.handoff !== undefined))
    throw invalidRequest("Invalid Chat handoff claim.");
  if (update.handoff !== undefined) {
    assertDraftUpdate(update);
    return resolveWorkbenchHandoff(db, windowId, update, update.handoff);
  }
  if (review) return updateHandoffReview(db, windowId, update);
  return compareAndSwapDraft(
    db,
    update,
    () => readCodingWorkbenchDraft(db, windowId),
    (text, revision) => {
      writeWorkbenchDraft(db, windowId, text, revision);
    },
  );
}

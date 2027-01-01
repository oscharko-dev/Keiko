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
  codingWorkbenchRequestDraftTask,
  codingWorkbenchReviewDraftTask,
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
  write: (text: string, revision: number, current: ChatDraft) => ChatDraft,
): ChatDraft {
  assertDraftUpdate(update);
  return withImmediateTransaction(db, () => {
    const current = read();
    assertDraftRevision(current, update.expectedRevision);
    // Keep an empty row as a revision tombstone, so stale tabs cannot resurrect sent text.
    const revision = current.revision + 1;
    return write(update.text, revision, current);
  });
}

/** Reuses the private UiStore database; drafts never enter chat lists, messages or evidence. */
export function readChatDraft(db: DatabaseSync, chatId: string): ChatDraft {
  if (db.prepare("SELECT 1 FROM chats WHERE id = ?").get(chatId) === undefined)
    throw notFound("Chat");
  return reconcileChatDraft(db, chatId, "read");
}

interface DraftProjection {
  readonly draft: ChatDraft;
  readonly raw: string;
  readonly retained: number;
  readonly owner?: {
    readonly id: string;
    readonly turnId: unknown;
    readonly state: string;
    readonly writeId: unknown;
  };
}

function projectChatDraft(db: DatabaseSync, chatId: string): DraftProjection {
  const row = db
    .prepare(
      `SELECT text, revision, composer_write_id, retained_chars
    FROM chat_drafts WHERE chat_id = ?`,
    )
    .get(chatId);
  const draft = storedDraft(row, "chat draft");
  if (row === undefined) return { draft, raw: draft.text, retained: 0 };
  // Separate equality reads let SQLite use the two draft indexes independently of chat length.
  const turn = db
    .prepare(
      `
    SELECT id, client_turn_id, client_turn_state, composer_write_id, 0 AS retained FROM chat_messages
    WHERE chat_id = ? AND role = 'user' AND composer_revision = ?
      AND client_turn_state IN ('pending', 'completed', 'cancelled')
    UNION ALL
    SELECT id, client_turn_id, client_turn_state, composer_write_id, ? AS retained FROM chat_messages
    WHERE chat_id = ? AND role = 'user' AND composer_write_id = ?
      AND client_turn_state IN ('pending', 'completed', 'cancelled')
  `,
    )
    .all(chatId, draft.revision, row.retained_chars ?? null, chatId, row.composer_write_id ?? null);
  const settled = turn.find((item) => item.client_turn_state !== "pending") ?? turn[0];
  // A send can name both the saved revision and the write. Both reads then find the same message,
  // and only the write says how much older text the composer still holds.
  const matched =
    turn.find((item) => item.id === settled?.id && Number(item.retained) > 0) ?? settled;
  if (
    typeof matched?.retained !== "number" ||
    typeof matched.id !== "string" ||
    typeof matched.client_turn_state !== "string"
  )
    return { draft, raw: draft.text, retained: 0 };
  return {
    raw: draft.text,
    retained: matched.retained,
    draft: { ...draft, text: draft.text.slice(0, matched.retained), submissionSettled: true },
    owner: {
      id: matched.id,
      turnId: matched.client_turn_id,
      state: matched.client_turn_state,
      writeId: matched.composer_write_id,
    },
  };
}

/** Retire accepted text or version text that is about to become visible again after failure. */
export function reconcileChatDraft(
  db: DatabaseSync,
  chatId: string,
  operation: "read" | "write" | { readonly recover: string | null },
): ChatDraft {
  const { draft, raw, owner } = projectChatDraft(db, chatId);
  if (owner === undefined || operation === "read") return draft;
  if (operation === "write") {
    if (owner.state === "pending") return draft;
    db.prepare(
      `UPDATE chat_drafts SET text = ?, composer_write_id = NULL, retained_chars = NULL
      WHERE chat_id = ? AND revision = ?`,
    ).run(draft.text, chatId, draft.revision);
    db.prepare(`UPDATE chat_messages SET composer_revision = NULL WHERE id = ?`).run(owner.id);
    return draft;
  }
  if (
    owner.state !== "pending" ||
    raw === draft.text ||
    (operation.recover !== null && operation.recover !== owner.turnId)
  )
    return draft;
  // A tab may still be editing the projected prefix at this revision. Preserve the turn's own
  // revision binding for a canonical retry, while making such an outside edit compare stale.
  const revision = Math.min(draft.revision + 1, Number.MAX_SAFE_INTEGER);
  db.prepare("UPDATE chat_drafts SET revision = ? WHERE chat_id = ? AND revision = ?").run(
    revision,
    chatId,
    draft.revision,
  );
  db.prepare(
    "UPDATE chat_messages SET composer_revision = ? WHERE id = ? AND composer_revision = ?",
  ).run(revision, owner.id, draft.revision);
  return { ...draft, revision };
}

/** An independent write can replace the visible draft, while an in-flight turn keeps its fallback. */
export function preservePendingDraft(
  db: DatabaseSync,
  chatId: string,
  revision: number,
  writeId?: string,
): void {
  const { draft, raw, retained, owner } = projectChatDraft(db, chatId);
  if (
    draft.revision !== revision ||
    owner?.state !== "pending" ||
    (writeId !== undefined && writeId === owner.writeId)
  )
    return;
  const fallback = raw.slice(retained === 0 ? 0 : retained + 2);
  db.prepare(
    `INSERT INTO chat_draft_fallbacks (chat_id, message_id, text) VALUES (?, ?, ?)
    ON CONFLICT(chat_id, message_id) DO UPDATE SET text = excluded.text`,
  ).run(chatId, owner.id, fallback);
  db.prepare(
    `UPDATE chat_drafts SET text = ?, composer_write_id = NULL, retained_chars = NULL
    WHERE chat_id = ? AND revision = ?`,
  ).run(draft.text, chatId, revision);
  db.prepare(`UPDATE chat_messages SET composer_revision = NULL WHERE id = ?`).run(owner.id);
}

/** A newer unsent draft wins the slot. A displaced failed question is available once it is empty. */
export function restoreDisplacedChatDraft(db: DatabaseSync, chatId: string): ChatDraft | undefined {
  const fallback = db
    .prepare(
      `
    SELECT fallback.message_id, fallback.text FROM chat_draft_fallbacks AS fallback
      JOIN chat_messages AS turn ON turn.id = fallback.message_id
    WHERE fallback.chat_id = ? AND turn.client_turn_state = 'failed'
    ORDER BY turn.rowid DESC LIMIT 1
  `,
    )
    .get(chatId);
  if (typeof fallback?.message_id !== "string" || typeof fallback.text !== "string")
    return undefined;
  const restored = db
    .prepare(
      `UPDATE chat_drafts SET text = ?, revision = revision + 1,
    composer_write_id = NULL, retained_chars = NULL WHERE chat_id = ? AND text = '' AND revision < ?
    RETURNING text, revision`,
    )
    .get(fallback.text, chatId, Number.MAX_SAFE_INTEGER);
  if (restored === undefined) return undefined;
  db.prepare("DELETE FROM chat_draft_fallbacks WHERE chat_id = ? AND message_id = ?").run(
    chatId,
    fallback.message_id,
  );
  return storedDraft(restored, "chat draft");
}

function composerPrefixRetired(current: ChatDraft, prefix: string, retained: number): boolean {
  // Older composers supplied a trimmed prefix. Current composers keep it verbatim.
  return (
    retained > 0 &&
    current.text !== prefix &&
    current.text.trimEnd() !== prefix &&
    !current.text.startsWith(`${prefix}\n\n`)
  );
}

export function updateChatDraft(
  db: DatabaseSync,
  chatId: string,
  update: ChatDraftUpdate,
): ChatDraft {
  const write = update.composerWrite;
  if (
    write !== undefined &&
    (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(write.id) ||
      !Number.isSafeInteger(write.retainedChars) ||
      write.retainedChars < 0 ||
      (write.retainedChars !== 0 &&
        update.text.slice(write.retainedChars, write.retainedChars + 2) !== "\n\n"))
  )
    throw invalidRequest("Invalid composer draft write.");
  return compareAndSwapDraft(
    db,
    update,
    () => readChatDraft(db, chatId),
    (text, revision, current) => {
      const writeId = write?.id;
      const retained = write?.retainedChars;
      const prefixLength = retained ?? 0;
      const prefix = text.slice(0, prefixLength);
      // The exact CAS revision may have been projected or retired since the held prefix was
      // observed. A delayed combined write can still save its independently owned suffix.
      const prefixRetired = composerPrefixRetired(current, prefix, prefixLength);
      const nextText = prefixRetired ? text.slice(prefixLength + 2) : text;
      preservePendingDraft(db, chatId, update.expectedRevision, writeId);
      db.prepare(
        `INSERT INTO chat_drafts (chat_id, text, revision, composer_write_id, retained_chars)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET text = excluded.text, revision = excluded.revision,
          composer_write_id = excluded.composer_write_id, retained_chars = excluded.retained_chars`,
      ).run(chatId, nextText, revision, writeId ?? null, prefixRetired ? 0 : (retained ?? null));
      const saved = reconcileChatDraft(db, chatId, "write");
      return restoreDisplacedChatDraft(db, chatId) ?? saved;
    },
  );
}

function isStoredTaskDraft(db: DatabaseSync, draftId: string): boolean {
  const task = codingWorkbenchRequestDraftTask(draftId) ?? codingWorkbenchReviewDraftTask(draftId);
  return (
    task !== undefined &&
    db.prepare("SELECT 1 FROM coding_history_tasks WHERE chat_id = ?").get(task) !== undefined
  );
}

function assertCodingWorkbenchDraftId(db: DatabaseSync, draftId: string): void {
  if (
    !isCodingWorkbenchDraftWindowId(draftId) &&
    !isCodingWorkbenchHandoffDraftId(draftId) &&
    !isStoredTaskDraft(db, draftId)
  ) {
    throw notFound("Coding Workbench draft");
  }
}

/**
 * Removes the request and review drafts whose saved task is gone. A task leaves with its repository, through a
 * cascade this table takes no part in, so the owner of that deletion calls this in the same write.
 */
export function deleteOrphanedTaskDrafts(db: DatabaseSync): void {
  const rows = db
    .prepare(
      "SELECT window_id FROM coding_workbench_drafts WHERE window_id GLOB 'coding-request-*' OR window_id GLOB 'coding-review-*'",
    )
    .all() as { readonly window_id: string }[];
  const remove = db.prepare("DELETE FROM coding_workbench_drafts WHERE window_id = ?");
  for (const { window_id: id } of rows) if (!isStoredTaskDraft(db, id)) remove.run(id);
}

/**
 * The unsent Coding Workbench composer text of one Workbench window, so a reload during a start
 * or before a follow-up restores it. Keyed by the window id the persisted workspace layout keeps.
 * A request a turn summary offered has a draft of its own, keyed by its task and checkout, and so
 * have the comments on a task's changed lines, keyed by the task.
 */
export function readCodingWorkbenchDraft(db: DatabaseSync, windowId: string): ChatDraft {
  assertCodingWorkbenchDraftId(db, windowId);
  if (isCodingWorkbenchHandoffDraftId(windowId)) return readHandoffReview(db, windowId);
  return readPrivateWindowDraft(db, windowId);
}

function readPrivateWindowDraft(db: DatabaseSync, windowId: string): ChatDraft {
  return storedDraft(
    db
      .prepare("SELECT text, revision FROM coding_workbench_drafts WHERE window_id = ?")
      .get(windowId),
    "private window draft",
  );
}

// These slots are outside every Workbench window, request and handoff namespace.
function commitSlot(owner: string): string {
  if (!/^[a-f0-9]{64}$/u.test(owner)) throw notFound("Git commit draft");
  return "git-commit:" + Buffer.from(owner, "hex").toString("base64url");
}

export function readGitCommitDraft(db: DatabaseSync, owner: string): ChatDraft {
  return readPrivateWindowDraft(db, commitSlot(owner));
}

export function updateGitCommitDraft(
  db: DatabaseSync,
  owner: string,
  update: ChatDraftUpdate,
): ChatDraft {
  const slot = commitSlot(owner);
  return compareAndSwapDraft(
    db,
    update,
    () => readPrivateWindowDraft(db, slot),
    (text, revision) => {
      writeWorkbenchDraft(db, slot, text, revision);
      return { text, revision };
    },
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
  assertCodingWorkbenchDraftId(db, windowId);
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
      return { text, revision };
    },
  );
}

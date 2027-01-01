import { retireWorkbenchRequest } from "./workbench-state.js";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { AskHumanWindowCard } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { readRequestRecord, type AskHumanRequestRecord } from "@oscharko-dev/keiko-ask-human";
import { withImmediateTransaction } from "../store/transaction.js";
import type { AskHumanWindow } from "./store.js";

export type DraftStep = "draft" | "sent" | "release";
type Receipt = Pick<AskHumanWindowCard, "restart" | "information">;
type Claim = AskHumanWindow & { readonly requestId: string; readonly edition: string };

export interface RestartCards {
  readonly recordDraft: (target: Claim, step: DraftStep, current: () => boolean) => boolean;
  readonly preserveUndelivered: (
    surface: AskHumanWindow["surface"],
    runId: string,
    requestId: string,
    deniedBeforeChatReturn?: boolean,
  ) => void;
  readonly detachExpired: (
    turn: Pick<AskHumanRequestRecord, "surface" | "runId"> & {
      readonly requestId?: string;
      readonly manual?: boolean;
    },
  ) => boolean;
  readonly detached: (id: string) => boolean;
  readonly interrupted: () => readonly AskHumanRequestRecord[];
}

// Only the card owns this receipt. Neither a model result nor the admission of a new run reads it.
export function restartCards(db: DatabaseSync): RestartCards {
  // Admission, generation and phase are compared by the same write. Repeating a terminal
  // receipt is safe only while it still names the preparation that took that decision.
  const update = db.prepare(`UPDATE ask_human_restart SET state = :next, edition = :edition
    WHERE request_id = :requestId AND (
      (:step = 'draft' AND state = 'saved' AND edition IS NOT :edition) OR
      (:step <> 'draft' AND state IN ('draft', :next) AND edition = :edition)
    ) AND EXISTS (
      SELECT 1 FROM ask_human_context c JOIN ask_human_requests r ON c.request_id = r.id
      WHERE c.request_id = :requestId AND r.surface = :surface AND c.scope_id = :scopeId)`);
  return {
    interrupted: () => captureInterrupted(db),
    detachExpired: (turn) =>
      captureInterrupted(db, {
        surface: turn.surface,
        runId: turn.runId,
        requestId: turn.requestId,
        manual: turn.manual ?? true,
      }).length === 1,
    detached: (id) =>
      db.prepare("SELECT 1 FROM ask_human_restart WHERE request_id = ?").get(id) !== undefined,
    preserveUndelivered: (surface, runId, requestId, deniedBeforeChatReturn): void => {
      captureInterrupted(db, { surface, runId, requestId, deniedBeforeChatReturn });
    },
    recordDraft: ({ requestId, surface, scopeId, edition }, step, current) =>
      withImmediateTransaction(db, () => {
        if (!current()) return false;
        const next = step === "release" ? "saved" : step;
        return update.run({ step, next, edition, requestId, surface, scopeId }).changes === 1;
      }),
  };
}

type InterruptedTarget = Pick<AskHumanRequestRecord, "surface" | "runId"> & {
  readonly requestId?: string | undefined;
  readonly manual?: boolean;
  readonly deniedBeforeChatReturn?: boolean | undefined;
};

function interruptedRows(
  db: DatabaseSync,
  target: InterruptedTarget | undefined,
): Record<string, SQLOutputValue>[] {
  return db
    .prepare(
      `SELECT r.*, w.phase AS dispatch FROM ask_human_runs a
      JOIN ask_human_requests r ON r.surface=a.surface AND r.run_id=a.run_id
      JOIN ask_human_context c ON c.request_id=r.id
      LEFT JOIN ask_human_workbench w ON w.request_id=r.id
      WHERE json_extract(a.record,'$.state')='active'
        AND (:surface IS NULL OR (r.surface=:surface AND r.run_id=:runId AND (:requestId IS NULL OR r.id=:requestId)))
        AND r.sequence=(SELECT MAX(sequence) FROM ask_human_requests
          WHERE surface=a.surface AND run_id=a.run_id)`,
    )
    .all({
      surface: target?.surface ?? null,
      runId: target?.runId ?? null,
      requestId: target?.requestId ?? null,
    });
}

function captureInterrupted(
  db: DatabaseSync,
  target?: InterruptedTarget,
): readonly AskHumanRequestRecord[] {
  return withImmediateTransaction(db, () => {
    const rows = interruptedRows(db, target);
    const save = db.prepare(
      "INSERT OR IGNORE INTO ask_human_restart(request_id,state) VALUES (?,?)",
    );
    const runs: AskHumanRequestRecord[] = [];
    for (const row of rows) {
      const request = readRequestRecord(row);
      if (request === undefined) throw new Error("Missing interrupted information request.");
      if (request.settlement === undefined && (target === undefined || target.manual === true))
        save.run(request.requestId, target === undefined ? "closed" : "manual");
      if (eligibleAnswer(request, row.dispatch, target?.deniedBeforeChatReturn))
        save.run(request.requestId, "saved");
      if (target !== undefined) retireUndelivered(db, request, row.dispatch);
      runs.push(request);
    }
    return runs;
  });
}

function retireUndelivered(
  db: DatabaseSync,
  request: AskHumanRequestRecord,
  phase: SQLOutputValue | undefined,
): void {
  if (request.surface === "workbench" && phase !== "sending" && phase !== "delivered")
    retireWorkbenchRequest(db, request.requestId);
}

export function restartDetails(
  request: AskHumanRequestRecord,
  state: SQLOutputValue | undefined,
): Receipt {
  if (state === "manual" && request.settlement === undefined) return { restart: "manual" };
  if (state === "closed") return { restart: "closed" };
  if (state !== "saved" && state !== "draft" && state !== "sent") return {};
  const decision = request.settlement;
  if (decision?.outcome !== "answered" || !decision.answer.text) return {};
  return { restart: state, information: decision.answer.text };
}

// A dispatch with no acknowledgement is uncertain. Only a definitely interrupted wait
// can offer the saved text as a draft. The owner claim alone precedes the native dispatch.
function eligibleAnswer(
  request: AskHumanRequestRecord,
  phase: SQLOutputValue | undefined,
  deniedBeforeChatReturn: boolean | undefined,
): boolean {
  if (request.settlement?.outcome !== "answered" || !request.settlement.answer.text) return false;
  if (request.surface === "chat") return !request.resumeClaimed || deniedBeforeChatReturn === true;
  if (phase === null) return !request.resumeClaimed;
  return phase === "pending" || phase === "stopping" || phase === "parked" || phase === "waking";
}

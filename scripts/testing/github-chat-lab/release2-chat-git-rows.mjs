import { chatGitWriteEffect } from "../../../packages/keiko-server/dist/gitDelivery/chatGitWriteApproval.js";
import { gitChatTurn } from "./release2-git-chat.mjs";
import { walkLog } from "./release2-walk-support.mjs";

/**
 * The mode matrix says "approval-required" where the Chat asks the person first. A pull that names
 * a strategy merges or rebases, so it asks in every mode, Full access included (ADR-0098).
 */
function expectedDecisions(mode, operation, options) {
  if (options?.strategy === true) return 1;
  return chatGitWriteEffect(mode, operation) === "approval-required" ? 1 : 0;
}

async function independentRead(readback, before, observed) {
  try {
    return (await readback.after(before, observed)) === true;
  } catch {
    return false;
  }
}

function writeRowFields(spec, mode, options, observed) {
  const { id, operation } = spec;
  const matching = observed.writes.filter((data) => data.operation === operation);
  const last = matching.at(-1);
  const expected = options?.decline ? 1 : expectedDecisions(mode, operation, options);
  const decisionsMatch = options?.refusalMayPrecedeDecision
    ? observed.decisions <= expected
    : observed.decisions === expected;
  return {
    matching,
    decisionsMatch,
    row: {
      row: id,
      operation,
      turnState: observed.turnState,
      outcome: last?.outcome ?? "missing",
      ...(last?.reason === undefined ? {} : { reason: last.reason }),
      writeCount: matching.length,
      otherWrites: observed.writes.length - matching.length,
      decisions: observed.decisions,
      expectedDecisions: expected,
      cardTitles: [...new Set(observed.cards.map((card) => card.title))],
    },
  };
}

/** One write row: the right Git write ran once, with the mode's decision count, and Git agrees. */
async function writeRow(run, mode, rows, spec, options) {
  const { id, prompt, readback } = spec;
  run.tracker.phase = id;
  const before = readback.before?.();
  const observed = await gitChatTurn(run, prompt, options);
  const { row, matching, decisionsMatch } = writeRowFields(spec, mode, options, observed);
  row.independent = await independentRead(readback, before, observed);
  // A card is only shown, and so only checked, in a mode that asks the person first.
  const carded = readback.card !== undefined && row.expectedDecisions > 0;
  if (carded) row.cardShows = observed.cards.some((card) => readback.card(card));
  row.passed =
    row.independent && decisionsMatch && matching.length >= 1 && (carded ? row.cardShows : true);
  rows.push(row);
  walkLog({ phase: "row", mode, ...row });
  return observed;
}

/** A shorter spelling of one write row: the id, the operation, the prompt and the read-back. */
export function writeSpec(id, operation, prompt, readback) {
  return { id, operation, prompt, readback };
}

function answerHolds(check, reply) {
  try {
    return check(reply) === true;
  } catch {
    return false;
  }
}

async function readRow(run, rows, spec) {
  const { id, view, prompt, check } = spec;
  run.tracker.phase = id;
  const observed = await gitChatTurn(run, prompt);
  const views = observed.reads.map((read) => read.view);
  const row = {
    row: id,
    view,
    turnState: observed.turnState,
    views: [...new Set(views)],
    viewUsed: views.includes(view),
    writes: observed.writes.length,
    decisions: observed.decisions,
    independent: answerHolds(check, observed.reply),
  };
  row.passed = row.independent && row.writes === 0 && row.decisions === 0;
  rows.push(row);
  walkLog({ phase: "row", ...row });
}

/** `write(spec, options)` for one chat, mode and row list. */
export const rowWriter = (run, mode, rows) => (spec, options) =>
  writeRow(run, mode, rows, spec, options);

/** `read(spec)` for one chat and row list. */
export const rowReader = (run, rows) => (spec) => readRow(run, rows, spec);

export const readSpec = (id, view, prompt, check) => ({ id, view, prompt, check });

export const has = (text, ...tokens) => tokens.every((token) => text.includes(token));

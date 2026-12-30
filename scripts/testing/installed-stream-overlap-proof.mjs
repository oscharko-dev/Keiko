// Same admission rule for the installed driver and its controls. An offline calculation cannot
// issue an installed-product pass. Only the driver observes the ten real sessions and their histories.
import assert from "node:assert/strict";
import { check } from "./release-lab/desktop/proof.mjs";

export function recordDelta(lane, text, at) {
  check(typeof text === "string", "window-unreadable");
  if (text === "") {
    check(lane.progress.length === 0, "vanished-answer");
    return;
  }
  const count = lane.prefixes.get(text);
  check(Number.isInteger(count) && count <= lane.sent, "wrong-reply");
  const previous = lane.progress.at(-1)?.[1] ?? 0;
  check(count >= previous, "reversed-reply");
  if (count > previous) lane.progress.push([at, count]);
}

function identities(rows) {
  for (const { operation, session, response, model } of rows) {
    for (const digest of [operation, session, response, model]) {
      check(typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest), "missing-identity");
    }
  }
  check(new Set(rows.map(({ operation }) => operation)).size === 10, "duplicate-operation");
  check(new Set(rows.map(({ session }) => session)).size === 10, "duplicate-session");
  check(new Set(rows.map(({ response }) => response)).size === 10, "duplicate-answer");
}

function validateProgress(row) {
  check(Number.isSafeInteger(row.openMs) && row.openMs >= 0, "invalid-start");
  check(Number.isSafeInteger(row.endMs) && row.endMs - row.openMs >= 120_000, "invalid-end");
  check(row.deltas === 480, "incomplete-fixture");
  let previous = -1;
  let received = 0;
  for (const [time, count] of row.progress) {
    check(Number.isSafeInteger(time) && time >= row.openMs && time < row.endMs, "receipt-time");
    check(time > previous, "non-monotone-time");
    check(Number.isSafeInteger(count) && count > received && count <= row.deltas, "receipt-growth");
    previous = time;
    received = count;
  }
}

function overlap(rows) {
  check(rows.length === 10, "missing-window");
  identities(rows);
  for (const [index, row] of rows.entries()) {
    check(row.kind === (index < 5 ? "chat" : "workbench") && row.slot === index % 5, "slot-map");
    check(
      row.answer === true && row.terminal === true && row.history === true && row.provider === true,
      "incomplete-operation",
    );
    check(row.progress.length >= 2, "missing-progress");
    validateProgress(row);
  }
  const start = Math.max(...rows.map((row) => row.progress[0][0]));
  const end = Math.min(...rows.map((row) => row.progress.at(-1)[0]));
  check(end > start, "no-overlap");
  // Even a long start/finish bracket can hide a parked connection. Demand growth from
  // every window strictly inside the same interval, before the first provider finishes.
  for (const row of rows) {
    const inside = row.progress.filter(([time]) => time > start && time < end);
    check(inside.length >= 2 && inside.at(-1)[1] > inside[0][1], "parked-window");
  }
  return end - start;
}

export function verifyProgress(rows) {
  const overlapMs = overlap(rows);
  const late = structuredClone(rows);
  const shift = Math.max(...rows.map((row) => row.progress.at(-1)[0])) + 1;
  late[9].openMs += shift;
  late[9].endMs += shift;
  for (const point of late[9].progress) point[0] += shift;
  assert.throws(() => overlap(late), { message: "no-overlap" });
  const parked = structuredClone(rows);
  parked[0].progress = [rows[0].progress[0], rows[0].progress.at(-1)];
  assert.throws(() => overlap(parked), { message: "parked-window" });
  return { overlapMs, rows, rejectedLate: true, rejectedParked: true };
}

import {
  orderActivityLogFileNames,
  readableActivityLogFileNames,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { check } from "../desktop/proof.mjs";

export function assertDraft(expected, actual) {
  check(
    actual.revision === expected.revision && actual.text === expected.text,
    "wrong-draft-revision",
  );
}

export function evidence(rows, markers, surface = "chat") {
  check(markers.length > 0 && markers.every((value) => value.length > 0), "missing-canary");
  const events = rows.filter(
    (event) => event.op === "chat.draft.operation" && event.surface === surface,
  );
  check(
    !rows.some((event) => markers.some((marker) => JSON.stringify(event).includes(marker))),
    "draft-body-in-log",
  );
  check(
    events.every((event) => event.loss === "none" && event.completeness === "complete"),
    "incomplete-draft-log",
  );
  for (const [action, phase, status] of [
    ["read", "completed", 200],
    ["save", "completed", 200],
    ["save", "rejected", 409],
  ]) {
    check(
      events.some(
        (event, index) =>
          event.phase === phase &&
          event.action === action &&
          event.httpStatus === status &&
          event.correlationId &&
          events
            .slice(0, index)
            .some(
              (start) =>
                start.correlationId === event.correlationId &&
                start.phase === "started" &&
                start.action === action,
            ),
      ),
      "missing-draft-lifecycle",
    );
  }
}

export function logRows(state) {
  const root = join(state, "logs");
  return readableActivityLogFileNames(orderActivityLogFileNames(readdirSync(root))).flatMap(
    ({ name: file }) => {
      return readFileSync(join(root, file), "utf8")
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((row) => JSON.parse(row));
    },
  );
}

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { listActivityLogFiles } from "@oscharko-dev/keiko-activity-log";

/**
 * Every Release 3 operation has its own typed Activity Log event, so a terminal is a complete,
 * lossless line of that `op` with the expected outcome. Nothing else is counted.
 */
export function countTypedTerminals(lines, operation, outcome) {
  let count = 0;
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (
      event?.op === operation &&
      event.outcome === outcome &&
      event.completeness === "complete" &&
      event.loss === "none"
    )
      count += 1;
  }
  return count;
}

export function persistedTypedTerminals(state, scenario) {
  const outcome = scenario.refusal || scenario.decline ? "refused" : "completed";
  return listActivityLogFiles(state).reduce(
    (count, { path }) =>
      count + countTypedTerminals(readFileSync(path, "utf8"), scenario.operation, outcome),
    0,
  );
}

/** A digest of what was walked and whether it passed; the receipt's fixed-length summary. */
export function receiptDigest(cases) {
  const lines = cases.map((c) => `${c.fixture}|${c.tool}|${String(c.passed)}|${c.state ?? ""}`);
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

import { readFileSync } from "node:fs";
import { listActivityLogFiles } from "@oscharko-dev/keiko-activity-log";
import { isEverydayGitHubRead } from "@oscharko-dev/keiko-connector-runtime";
import { isGitHubEverydayWriteOperation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

function completeTerminal(event, outcome) {
  return event?.outcome === outcome && event.completeness === "complete" && event.loss === "none";
}

/** A new tool must have its own typed event. Release 1 reads use their registered read event. */
export function countGitHubTerminals(lines, operation, outcome) {
  const typed = isEverydayGitHubRead(operation) || isGitHubEverydayWriteOperation(operation);
  let count = 0;
  for (const line of lines.split("\n")) {
    if (!line.trim()) continue;
    const event = JSON.parse(line);
    if (!completeTerminal(event, outcome)) continue;
    const match = typed
      ? event.op === operation
      : event.op === "github.operation.read" && event.operation === operation;
    if (match) count += 1;
  }
  return count;
}

export function persistedTerminals(state, scenario) {
  const outcome = scenario.refusal || scenario.decline ? "refused" : "completed";
  return listActivityLogFiles(state).reduce(
    (count, { path }) =>
      count + countGitHubTerminals(readFileSync(path, "utf8"), scenario.operation, outcome),
    0,
  );
}

const INSTALLED_PHASES = new Set(["handoff-pending", "restart-required", "succeeded"]);

/** One closed word per measured update, so no table has to be read to see that something was lost. */
export function updateVerdict(way, { update, after, keptBefore, taskBefore }, to) {
  // A machine whose tasks fail before the update says nothing about tasks after it.
  if (taskBefore !== "succeeded") return "lab-not-ready";
  if (way === "in-app" && !INSTALLED_PHASES.has(update.sessionPhase)) return "update-refused";
  if (missedInterruption(update.interruption)) return "not-interrupted";
  if (update.installed !== to) return "update-lost";
  if (after.runsNewVersion !== true) return "restart-failed";
  if (after.brokenAfterStart !== undefined) return "broken-after-update";
  if (lostState(keptBefore, after, way)) return "updated-with-loss";
  return updatedHow(update);
}

function missedInterruption(interruption) {
  return interruption !== undefined && (!interruption.interrupted || interruption.exit === 0);
}

function updatedHow({ interruption, asPublished }) {
  if (interruption !== undefined && interruption.keikoStarts !== "ok")
    return "broken-until-repeated";
  // The published release refused; only the entry the lab added let its update run.
  return asPublished === undefined ? "updated" : "updated-with-added-entry";
}

function lostState(before, { kept, newTask }, way) {
  const expectedTasks = before.tasks + (way === "running-task" ? 1 : 0);
  return (
    [kept?.chat, kept?.message, kept?.setting].includes(false) ||
    !(kept?.tasks >= expectedTasks) ||
    newTask !== "succeeded"
  );
}

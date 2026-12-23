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

/**
 * One closed word for a window that an older version saved and the next one opens again. The person's
 * own folder comes first: nothing else about the update makes up for a change in it.
 */
export function windowVerdict({ place: chosen, gone, mayContinue }, facts) {
  if (!facts.ready) return "lab-not-ready";
  if (!facts.updated) return "update-lost";
  if (facts.own?.changed.length > 0) return "own-folder-changed";
  // A person who chose a worktree themselves may get a new one without another question.
  if (gone && !(mayContinue && continuedInWorktree(facts))) return askedFirst(facts);
  return keptPlace(chosen, facts);
}

const continuedInWorktree = ({ asked, place }) => !asked && place === "worktree";

/** A window that broke before any run started proves neither a question nor a silent start. */
function askedFirst({ asked, state, place, task, toldWhy }) {
  if (asked) return "asked";
  // Where no answer could help, a reason the person can act on takes the place of the question.
  if (state === undefined && toldWhy) return "told-why";
  return state === undefined ? (task ?? "broke") : `not-asked-${place}`;
}

function keptPlace(chosen, { asked, place, task }) {
  if (asked) return "asked-needlessly";
  if (place !== chosen) return `moved-to-${place}`;
  return task === "task-completed" ? "kept-working" : task;
}

/** Where Keiko works now, from its own answer about the workspace in use. */
export function placeOf({ active }) {
  if (!active) return "none";
  return active.instance.executionLocation === "local" ? "local" : "worktree";
}

/** What the older release saved about the window: the words, never the folder. */
export function savedWindow({ origins }) {
  for (const { name, value } of origins.flatMap(({ localStorage }) => localStorage)) {
    if (!name.startsWith("keiko.workspace.")) continue;
    const saved = JSON.parse(value);
    const windows = Array.isArray(saved) ? saved : (saved.windows ?? []);
    const cfg = windows.find(({ type }) => type === "coding")?.cfg;
    if (cfg === undefined) continue;
    return { pinned: cfg.repositoryPinned === true, place: cfg.executionLocation ?? "not-saved" };
  }
  return undefined;
}

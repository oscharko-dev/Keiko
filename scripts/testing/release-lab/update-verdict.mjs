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
export function windowVerdict({ place: chosen, gone = false, asks, mayContinue }, facts) {
  if (!facts.ready) return "lab-not-ready";
  if (!facts.updated) return "update-lost";
  if (facts.own?.changed.length > 0) return "own-folder-changed";
  // A person who chose a worktree themselves may get a new one without another question.
  if ((gone || asks) && !(mayContinue && continuedInWorktree(facts)))
    return askedFirst(facts, gone);
  return keptPlace(chosen, facts);
}

const continuedInWorktree = ({ asked, place }) => !asked && place === "worktree";

/** A window that broke before any run started proves neither a question nor a silent start. */
function askedFirst({ asked, bound, state, place, task, toldWhy }, gone) {
  if (asked) return askedInTime(bound, gone);
  // Where no answer could help, a reason the person can act on takes the place of the question.
  if (state !== undefined) return `not-asked-${place}`;
  if (toldWhy) return "told-why";
  return bound?.includes("own-folder") ? "own-folder-bound" : (task ?? "broke");
}

/** Once the worktree is gone, no place Keiko knew before can be the one the person means. */
function askedInTime(bound, gone) {
  if (bound === undefined) return "lab-not-ready";
  return bound.some((place) => gone || place !== "worktree") ? "bound-before-asked" : "asked";
}

function keptPlace(chosen, { asked, place, task }) {
  if (asked) return "asked-needlessly";
  if (place !== chosen) return `moved-to-${place}`;
  return task === "task-completed" ? "kept-working" : task;
}

/** A person who only ever worked in their own folder is asked nothing, whatever they do next. */
export function goesOnVerdict(steps) {
  for (const { name, asked, state, place } of steps) {
    if (asked) return `asked-needlessly-${name}`;
    if (state !== "succeeded") return `${state ?? "broke"}-${name}`;
    if (place !== "local") return `moved-to-${place}-${name}`;
  }
  return steps.length === 0 ? "lab-not-ready" : "goes-on";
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

/** The server lets the person's own folder in after a worktree only when they chose it. */
export function ownFolderVerdict({ unasked, chosen }) {
  if (unasked.place !== "worktree") return "own-folder-without-choice";
  if (unasked.status !== 409 || unasked.code !== "PLACE_CHOICE_REQUIRED")
    return "refused-otherwise";
  return chosen.place === "local" ? "own-folder-by-choice-only" : "choice-refused";
}

/**
 * An ordinary folder in a window whose list of projects did not arrive, or arrived late. Until then
 * nothing may make the folder the place of work, and the choice stays locked. With the list Keiko
 * knows that the folder has no worktree and may open it.
 */
export function folderVerdict({ updated, untouched, ...seen }) {
  if (!updated) return "update-lost";
  if (!untouched) return "own-folder-changed";
  if (!isListWithheld(seen)) return "lab-not-ready";
  const { first, later, slow } = seen;
  if (seen.bound.length > 0) return "own-folder-bound";
  const looks = slow ? [first] : [first, later];
  if (looks.some(({ choice }) => choice === "chosen")) return "choice-offered";
  return looks.every(({ showsFolder, choice }) => showsFolder && choice === "locked")
    ? "place-locked"
    : "place-not-shown";
}

/** The window asked for the list, the first look came before it, and a late list did arrive. */
const isListWithheld = ({ registered, asked, slow, first, later }) =>
  registered < 300 && asked > 0 && first.arrived === 0 && (!slow || later.arrived > 0);

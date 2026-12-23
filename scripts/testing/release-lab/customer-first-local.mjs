// A person's first task in the folder Keiko preselects (#4964): a new window, their own project and
// "Local" as it stands there. It has to work in every kind of folder a project lies in.
import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { CUSTOMER_SHAPE_MODEL } from "../../lib/customer-shape-litellm-twin.mjs";
import {
  addCodingProject,
  CHANGED_FILES,
  reportAnswer,
  runTests,
  severalChanges,
  SOURCE,
  toolCall,
} from "./customer-coding-task.mjs";
import { createProject } from "./customer-replaced-programs.mjs";
import { startAsNewcomer } from "./customer-window.mjs";
import {
  activateCustomerModel,
  FULL_ACCESS,
  pairCustomerProduct,
  SUPERVISED,
} from "./customer-workbench.mjs";

const TASK = "Repair the sum in src/sum.js, add its test and a report, then run the tests.";
const RUN_MS = 240_000;
const OWN = "A line the person has not committed.\n";
const README = "README.md";
const git = (root, ...args) => execFileSync("git", args, { cwd: root, stdio: "pipe" });

/** Each prepares the person's project and answers the path under which Keiko gets to know it. */
const PLACES = {
  "main-branch": (root) => root,
  "other-branch": (root) => {
    git(root, "switch", "-c", "feature/sum");
    return root;
  },
  "uncommitted-change": (root) => {
    writeFileSync(join(root, README), OWN);
    return root;
  },
  "ordinary-folder": (root) => {
    rmSync(join(root, ".git"), { recursive: true });
    return root;
  },
  "through-a-link": (root) => {
    const link = join(dirname(root), "linked-project");
    symlinkSync(root, link, "junction");
    return link;
  },
};

export const LOCAL_WAYS = Object.freeze(
  [FULL_ACCESS, SUPERVISED].flatMap((mode) =>
    Object.keys(PLACES).map((place) => ({ name: `${place}-${mode.id}`, local: { place, mode } })),
  ),
);

/** Why the person's first task did not work where they work, or `undefined`. */
export function firstLocalDefect(facts) {
  const { place, refused, shownRefused, state, failureCode, changed, ownKept, branchKept } = facts;
  if (!ownKept) return "own-change-lost";
  if (!branchKept) return "branch-changed";
  if (place !== "Local") return "local-not-preselected";
  // A start that only the lab did not find is no refusal by Keiko.
  if (refused !== undefined) return shownRefused ? "start-refused" : "not-measured";
  if (!changed) return "files-not-changed";
  if (facts.check !== "completed") return "check-not-run";
  return state === "succeeded" ? undefined : `run-${failureCode ?? state}`;
}

function textOf(root, file) {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch {
    return undefined;
  }
}

const branchOf = (root) => {
  try {
    return String(git(root, "branch", "--show-current"));
  } catch {
    return undefined; // An ordinary folder has none.
  }
};

/** The changes, then the tests; `check` is how the project's tests were answered. */
function firstTask(root) {
  const plan = { check: undefined };
  const steps = [() => toolCall(severalChanges(root)), () => toolCall(runTests())];
  let asked = 0;
  plan.next = (result) => {
    if (asked > 0) reportAnswer(result, asked === 1 ? "first change" : "first check");
    if (asked === steps.length) plan.check = result?.status ?? "unanswered";
    return steps[asked++]?.();
  };
  return plan;
}

/** One new installation, one project and the person's first task in it. */
export async function runFirstLocal(context, { name, local }) {
  // Only the model is set up: a person who comes for the first time has no place of work yet.
  const session = await pairCustomerProduct(context);
  await activateCustomerModel(session);
  const root = createProject(context, "first-project", addCodingProject);
  const folder = PLACES[local.place](root);
  // As the window asks for it once a person chose the folder.
  const project = { path: folder, selectionIntent: "explicit-folder-selection" };
  const registered = await session.request("POST", "/api/projects", project);
  if (registered.status >= 300) throw new Error(`not registered: ${String(registered.status)}`);
  const plan = firstTask(root);
  context.twin.planToolSequence(plan);
  const before = [textOf(root, SOURCE), textOf(root, README), branchOf(root)];
  const task = { text: TASK, model: CUSTOMER_SHAPE_MODEL, mode: local.mode };
  const { text, ...facts } = await startAsNewcomer(context, {
    ...{ name, folder, task, budgetMs: RUN_MS },
  });
  process.stdout.write(`window ${name}: ${text.replaceAll("\n", " | ").slice(-2_000)}\n`);
  const after = CHANGED_FILES.map((file) => textOf(root, file));
  return {
    ...facts,
    check: plan.check,
    changed: after.every((content) => content !== undefined) && after[0] !== before[0],
    ownKept: textOf(root, README) === before[1],
    branchKept: branchOf(root) === before[2],
  };
}

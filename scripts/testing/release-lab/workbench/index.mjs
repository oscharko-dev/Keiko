import { bump } from "./bump.mjs";
import { chaos } from "./chaos.mjs";
import { customer } from "./customer.mjs";
import { directory, requireProof } from "./evidence.mjs";
import { check as assertLab } from "../desktop/proof.mjs";

export {
  approval,
  assertWorkbenchModelRefusal,
  assertWorkbenchPreemption,
  assertWorkbenchStartWait,
  assertWorkbenchTimeout,
  explanation,
  holdOriginalWorkbenchStart,
  nativeRefusal,
} from "./actions.mjs";
export { assertWorkbenchMcpWait, outcome } from "./chaos.mjs";
export { receipts } from "./customer.mjs";
export {
  branch,
  publishedTestArguments,
  requireIsolatedResult,
  requirePublishedTests,
} from "./published.mjs";
export { wake, scheduleAnswer } from "./schedule.mjs";
export { rendersAnswer } from "./evidence.mjs";
export { windows } from "./windows.mjs";

const CASES = new Map([
  ["LAB-0003", chaos],
  ["LAB-0007", (root) => bump(root, ["T17"])],
  ["LAB-0180", (root) => bump(root, ["T29"])],
  ["LAB-0181", (root) => bump(root, ["T40"])],
  ["LAB-0183", (root) => bump(root, ["T33"])],
  ["LAB-0184", (root) => bump(root, ["T4", "T30"])],
  ["LAB-0384", customer],
]);

export async function run({ id, root }) {
  assertLab(id !== "LAB-0388", "windows-project-recorder-skip");
  const check = CASES.get(id);
  requireProof(check !== undefined, "unknown Workbench case");
  requireProof(typeof root === "string" && root.trim().length > 0, "private capture root required");
  try {
    await check(directory(root, id));
  } catch (error) {
    // Do not surface filesystem locations, private driver text or child process output.
    throw new Error("Workbench proof unavailable or rejected for " + id, { cause: error });
  }
  return { status: "passed", negativeControl: "passed" };
}

import { existsSync } from "node:fs";
import { join } from "node:path";
import { withExclusiveProcessLock } from "../jira-chat-lab/requirements/work-project-lock.mjs";
import { LabError } from "./lab-session.mjs";

async function observeRun(run) {
  try {
    return { result: await run() };
  } catch (error) {
    return { error };
  }
}

/** One seed, preflight or model journey can use a session at a time. */
export async function withLabLock(directory, run) {
  if (existsSync(join(directory, "lab.lock"))) throw new LabError("lab-already-running");
  let outcome;
  try {
    await withExclusiveProcessLock(directory, "github-lab", async () => {
      outcome = await observeRun(run);
    });
  } catch (error) {
    if (outcome === undefined) {
      throw new LabError(
        error?.message === "another lab process owns the output directory"
          ? "lab-already-running"
          : "lab-lock-unavailable",
      );
    }
    process.stderr.write("GitHub lab lock cleanup failed.\n");
  }
  if ("error" in outcome) throw outcome.error;
  return outcome.result;
}

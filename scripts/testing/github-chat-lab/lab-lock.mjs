import { closeSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { LabError } from "./lab-session.mjs";

/** One seed, preflight or model journey can use a session at a time. */
export async function withLabLock(directory, run) {
  const path = join(directory, "lab.lock");
  let descriptor;
  try {
    descriptor = openSync(path, "wx", 0o600);
  } catch (error) {
    throw new LabError(error?.code === "EEXIST" ? "lab-already-running" : "lab-lock-unavailable");
  }
  try {
    return await run();
  } finally {
    closeSync(descriptor);
    unlinkSync(path);
  }
}

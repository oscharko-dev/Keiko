// Diagnosis only: records every git process this Node process starts, and how it ended.
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";

const directory = process.env.KEIKO_DIAG_DIR;
const record = (data) => {
  try {
    appendFileSync(`${directory}/spawns.jsonl`, `${JSON.stringify({ ts: new Date().toISOString(), parent: process.pid, ...data })}\n`);
  } catch {
    // The diagnosis must never change how the product runs.
  }
};
const original = childProcess.spawn;
childProcess.spawn = function traced(command, args, options) {
  const base = { command: String(command), args: Array.isArray(args) ? args.slice(0, 4).map((a) => String(a).slice(0, 80)) : [], cwd: options?.cwd };
  let child;
  try {
    child = original.apply(this, arguments);
  } catch (error) {
    record({ ...base, event: "throw", code: error?.code, syscall: error?.syscall });
    throw error;
  }
  if (directory !== undefined) {
    record({ ...base, event: "spawn", child: child.pid });
    child.on("error", (error) => record({ ...base, event: "error", code: error?.code, syscall: error?.syscall }));
    child.on("close", (code, signal) => record({ event: "close", child: child.pid, code, signal }));
  }
  return child;
};
syncBuiltinESMExports();

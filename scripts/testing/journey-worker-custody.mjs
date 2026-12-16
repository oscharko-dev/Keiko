// Preloaded into the forked Vitest worker of a native journey. The worker owns the BFF and the
// Activity Log writer, so it is a process with its own main thread. It registers itself with the
// runner and ends with it: the channel closes when the runner exits, crashes or is killed.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

export const JOURNEY_WORKER_REGISTRY_ENV = "KEIKO_JOURNEY_WORKER_REGISTRY";

const registry = process.env[JOURNEY_WORKER_REGISTRY_ENV];
if (registry !== undefined && process.send !== undefined) {
  process.once("disconnect", () => process.exit(1));
  writeFileSync(join(registry, String(process.pid)), "", { mode: 0o600 });
  if (!process.connected) process.exit(1);
}

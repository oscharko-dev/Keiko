import { realpathSync } from "node:fs";

import { isMainModule } from "./is-main-module.mjs";

function matchesEntryPath(moduleUrl, argv1) {
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  if (isMainModule(moduleUrl, argv1)) return true;
  try {
    return isMainModule(moduleUrl, realpathSync(argv1));
  } catch {
    return false;
  }
}

/**
 * Node knows which module it started even when the path contains a link or an eval has arguments.
 * The path comparison supports explicit path callers and test VMs without Node's entry flag.
 */
export function startedDirectly(module, argv1 = process.argv[1]) {
  if (typeof module === "string") return matchesEntryPath(module, argv1);
  if (typeof module.main === "boolean") return module.main;
  return matchesEntryPath(module.url, argv1);
}

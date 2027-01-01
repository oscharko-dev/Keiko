// Whether this module is the program that was started, also when it was started through a link: Node
// names the module by its real path, the command line by the path that was typed. Without the real
// path such a start does nothing at all and exits 0, which a check must never do.

import { realpathSync } from "node:fs";

import { isMainModule } from "./is-main-module.mjs";

// Keep URL callers working. For a module, Node's own decision also distinguishes
// an imported script from an argument supplied to node --eval.
export function startedDirectly(entry, argv1 = process.argv[1]) {
  if (typeof entry.main === "boolean") return entry.main;
  const moduleUrl = typeof entry === "string" ? entry : entry.url;
  if (typeof argv1 !== "string" || argv1.length === 0) return false;
  // Node keeps the link's path in the module's name when it is told to preserve links.
  if (isMainModule(moduleUrl, argv1)) return true;
  try {
    return isMainModule(moduleUrl, realpathSync(argv1));
  } catch {
    // An eval argument may name a missing file. Importing the script must still be safe.
    return false;
  }
}

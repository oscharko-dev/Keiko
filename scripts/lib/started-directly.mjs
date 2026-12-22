// Whether this module is the program that was started, also when it was started through a link: Node
// names the module by its real path, the command line by the path that was typed. Without the real
// path such a start does nothing at all and exits 0, which a check must never do.

import { realpathSync } from "node:fs";

import { isMainModule } from "./is-main-module.mjs";

export function startedDirectly(moduleUrl, argv1 = process.argv[1]) {
  return argv1 !== undefined && isMainModule(moduleUrl, realpathSync(argv1));
}

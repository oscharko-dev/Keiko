// The one way a script test builds a native fixture. The C compiler is not the behaviour under
// test, so no wall clock judges it: how long it takes depends on the load of the machine. A compiler
// that hangs is ended by the time limit of the CI job.
import { spawnSync } from "node:child_process";

import { expect } from "vitest";

export const C_COMPILER = process.platform === "darwin" ? "/usr/bin/clang" : "cc";

/** For the hook or test that compiles: Vitest reads 0 as "no time limit". */
export const NO_WALL_CLOCK = 0;

export function compileC(args, { compiler = C_COMPILER } = {}) {
  const result = spawnSync(compiler, args, { encoding: "utf8", maxBuffer: 1_048_576 });
  expect(result.error).toBeUndefined();
  expect(result.status, result.stderr).toBe(0);
}

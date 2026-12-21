import type { ChildProcess } from "node:child_process";

// Keep OS process creation distinct from admission, packet encoding and later pipe errors.
// Only a process that never obtained a pid is eligible for a second launch.
export class HelperNotCreated extends Error {
  public constructor(public readonly creationError: Promise<Error>) {
    super("native-runtime-helper-not-created");
  }
}

/** Node may provide no stdio and defer the creation failure until its next tick. */
export function requireCreatedChild(child: ChildProcess): void {
  if (child.pid !== undefined) return;
  throw new HelperNotCreated(
    new Promise((resolve) => {
      child.once("error", resolve);
    }),
  );
}

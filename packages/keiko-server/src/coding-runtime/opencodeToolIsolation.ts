/**
 * How one native run is isolated on Windows (step 1 of OpenCode's own tools): "sandbox" runs inside
 * Keiko's helper and has no shell; "standalone" runs as OpenCode alone does. Absent on every other
 * system, whose confinement keeps the shell.
 */
export type OpenCodeToolIsolation = "sandbox" | "standalone";

/** The one fact every reader of "has this run a shell" derives from. */
export function isolationWithholdsShell(isolation: OpenCodeToolIsolation | undefined): boolean {
  return isolation === "sandbox";
}

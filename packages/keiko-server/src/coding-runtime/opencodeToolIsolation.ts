/**
 * How one native run is isolated on Windows (step 1 of OpenCode's own tools): "sandbox" runs inside
 * Keiko's helper and has no shell; "standalone" runs as OpenCode alone does. Absent on every other
 * system, whose confinement keeps the shell.
 */
export type OpenCodeToolIsolation = "sandbox" | "standalone";

/** Workspace binding retained by the run admission contract. */
export interface OpenCodeRunProject {
  readonly runId?: string | undefined;
  readonly projectId: string;
  readonly workspaceRoot: string;
}

/** The one fact every reader of "has this run a shell" derives from. */
export function isolationWithholdsShell(isolation: OpenCodeToolIsolation | undefined): boolean {
  return isolation === "sandbox";
}

/**
 * A run with an isolation is a Windows run. It searches with Keiko's own search: OpenCode's grep
 * and glob start rg.exe, which application control may refuse and which fails inside the sandbox.
 */
export function searchesWithKeiko(isolation: OpenCodeToolIsolation | undefined): boolean {
  return isolation !== undefined;
}

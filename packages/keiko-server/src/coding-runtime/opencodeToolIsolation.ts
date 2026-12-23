import type { UpdatePortableTarget } from "@oscharko-dev/keiko-contracts";
import type { OpenCodeToolProfile } from "./opencodeToolSchemas.js";

/**
 * How one native run is isolated on Windows (step 1 of OpenCode's own tools): "sandbox" runs inside
 * Keiko's helper and has no shell; "standalone" runs as OpenCode alone does. Absent on every other
 * system, whose confinement keeps the shell.
 */
export type OpenCodeToolIsolation = "sandbox" | "standalone";

/** A managed worktree has a root of its own, so a choice for a project is found by its id. */
export interface OpenCodeRunProject {
  /** Names the run in a report about its choice. */
  readonly runId?: string | undefined;
  readonly projectId: string;
  readonly workspaceRoot: string;
}

/**
 * Whether a person may choose "standalone" for a project. Off until that way is qualified on Windows:
 * then nothing is offered, nothing can be stored, and a stored choice has no effect.
 */
export const WINDOWS_RUN_CHOICE_RELEASED = false;

/** Only a runtime with OpenCode's own tools on Windows has two ways to run. */
export function windowsRunChoiceOffered(
  runtime: {
    readonly toolProfile?: OpenCodeToolProfile | undefined;
    readonly portableTarget?: UpdatePortableTarget | undefined;
  },
  released: boolean = WINDOWS_RUN_CHOICE_RELEASED,
): boolean {
  return released && runtime.toolProfile === "native" && runtime.portableTarget === "windows-x64";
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

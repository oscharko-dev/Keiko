// The hand-over of a start to a prepared npm update (ADR-0099, npm updates). The in-app update installs the
// new version beside the running one; the next start that launches Keiko switches the two. The
// switch runs in a process of its own that lies outside the folder it renames, so this command only
// finds it, starts it and reports its exit code.

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { basename, dirname, join } from "node:path";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import { loadPackageActivator } from "./lazy-modules.js";

/** The activator's `ACTIVATION_ENV`, readable without loading that module. */
export const PACKAGE_ACTIVATION_ENV = "KEIKO_UPDATE_ACTIVATION";

/**
 * The activator's `NOTHING_LAUNCHED_CODE`: this start launched nothing for a reason that says
 * nothing about the version, so the update must not be taken back.
 */
export const NOTHING_LAUNCHED_EXIT_CODE = 75;

/**
 * The activator's `LEFT_RUNNING_CODE`: a UI process lives that this start could not confirm, so the
 * update must neither stop it nor take it back.
 */
export const LEFT_RUNNING_EXIT_CODE = 76;

/** A start that ends here because a prepared update has to be switched in first. */
export interface PreparedUpdateStart {
  readonly activator: string;
}

export type LifecycleResult = number | PreparedUpdateStart;

/**
 * The activator of an update prepared for the installation this command belongs to. The command file
 * names the installation, so several installations on one machine never see each other's update.
 */
export async function preparedUpdateFor(env: EnvSource): Promise<PreparedUpdateStart | undefined> {
  const cli = env.KEIKO_CLI_BIN_PATH;
  if (cli === undefined || cli === "") return undefined;
  const nodeModules = dirname(dirname(dirname(dirname(dirname(cli)))));
  if (basename(nodeModules) !== "node_modules") return undefined;
  // The activator itself starts Keiko with this mark.
  if (env[PACKAGE_ACTIVATION_ENV] !== undefined) return undefined;
  const { ACTIVATOR_FILE, UPDATE_WORK_FOLDER, readPendingActivation } =
    await loadPackageActivator();
  const work = join(nodeModules, UPDATE_WORK_FOLDER);
  return readPendingActivation(work) === undefined
    ? undefined
    : { activator: join(work, ACTIVATOR_FILE) };
}

export interface PreparedUpdateRun {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly stateDir: string;
  readonly cwd: string;
  readonly err: (text: string) => void;
  readonly spawnFn?:
    ((command: string, args: readonly string[], options: SpawnOptions) => ChildProcess) | undefined;
}

/** A command's own exit code, or that of the start through the prepared update it ended for. */
export function finishedOrSwitched(
  result: LifecycleResult,
  run: PreparedUpdateRun,
): Promise<number> {
  return typeof result === "number"
    ? Promise.resolve(result)
    : startWithPreparedUpdate(result, run);
}

/** Switches the version and starts Keiko with the same arguments; its exit code is the start's. */
async function startWithPreparedUpdate(
  prepared: PreparedUpdateStart,
  run: PreparedUpdateRun,
): Promise<number> {
  const { ACTIVATION_STATE_DIR_ENV } = await loadPackageActivator();
  const child = (run.spawnFn ?? spawn)(
    process.execPath,
    [prepared.activator, "start", ...run.args],
    {
      cwd: run.cwd,
      env: { ...run.env, [ACTIVATION_STATE_DIR_ENV]: run.stateDir },
      stdio: "inherit",
      windowsHide: true,
    },
  );
  // The terminal sends Ctrl-C to the activator too, which finishes the step it is in. Ending here
  // first would give the prompt back while folders are still being moved.
  const waitForActivator = (): void => undefined;
  process.on("SIGINT", waitForActivator);
  try {
    return await exitCodeOf(child, run.err);
  } finally {
    process.removeListener("SIGINT", waitForActivator);
  }
}

function exitCodeOf(child: ChildProcess, err: PreparedUpdateRun["err"]): Promise<number> {
  return new Promise((resolveExit) => {
    child.once("error", (error: NodeJS.ErrnoException) => {
      // The code only: the message carries the person's paths.
      err(
        `keiko start: the prepared update could not be started (${error.code ?? "unexpected"}). Try again.\n`,
      );
      resolveExit(1);
    });
    child.once("exit", (code) => {
      resolveExit(code ?? 1);
    });
  });
}

import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { KEIKO_UI_LAUNCH_ID_ENV } from "@oscharko-dev/keiko-contracts/runtime/ui-launch";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";

/**
 * Restarts Keiko from inside Keiko: runs `keiko restart …` as a process that outlives this server.
 * Returns whether the command could be handed over.
 */
export type KeikoRestarter = (args: readonly string[], correlationId: string) => boolean;

// `keiko restart` ends this server and, when it does not end in time on Windows, its whole process
// tree. The tree is found by parent process, so a direct child would be ended with it and nobody
// would start Keiko again. This short-lived process starts the command and ends at once; the
// command then has no living parent and belongs to no tree.
const RELAY = [
  'import { spawn } from "node:child_process";',
  "const child = spawn(process.execPath, process.argv.slice(1), {",
  '  detached: true, stdio: "ignore", windowsHide: true,',
  "});",
  "child.unref();",
].join("\n");

// Facts of the running launch that must not be reused: a launch identity and a pairing secret are
// valid once.
const LAUNCH_ONLY = [
  KEIKO_UI_LAUNCH_ID_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
] as const;

export interface KeikoRestarterOptions {
  readonly env: NodeJS.ProcessEnv;
  readonly packageRoot: () => string | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly spawnFn?: typeof spawn | undefined;
  readonly cwd?: (() => string) | undefined;
}

export function createKeikoRestarter(options: KeikoRestarterOptions): KeikoRestarter {
  const run = options.spawnFn ?? spawn;
  return (args, correlationId) => {
    const root = options.packageRoot();
    if (root === undefined) return false;
    const env = { ...options.env };
    for (const name of LAUNCH_ONLY) Reflect.deleteProperty(env, name);
    const cli = join(root, "dist", "cli", "index.js");
    const reportFailure = (error: unknown): void => {
      emitServerDiagnostic(
        options.diagnostics,
        serverDiagnosticFromError({
          correlationId: correlationId === "" ? UNKNOWN_CORRELATION_ID : correlationId,
          operation: "update.session.restart",
          source: "update-package-restart",
          error,
          redact: (): string => "Keiko could not hand over its own restart.",
        }),
      );
    };
    let relay: ChildProcess;
    try {
      // `--open` opens the restarted Keiko signed in: a restart ends the browser's session.
      relay = run(process.execPath, ["--input-type=module", "-e", RELAY, cli, ...args, "--open"], {
        cwd: options.cwd?.() ?? process.cwd(),
        detached: true,
        env,
        stdio: "ignore",
        windowsHide: true,
      });
    } catch (error) {
      reportFailure(error);
      return false;
    }
    relay.once("error", reportFailure);
    relay.unref();
    return relay.pid !== undefined;
  };
}

import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { emitSecurityLogEvent, type SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  INSTALL_LAYOUT_OVERRIDES_ENV,
} from "./install-layout.js";
import { canRelayInstalledLauncherNote, LAUNCH_FAILURE_NOTE_ENV } from "./launch-failure-note.js";
import { sameRealPath } from "./portable-install.js";
import { PROGRAM_FOLDER_LAUNCH_ENV } from "./portable-management.js";
import { PortableLaunchRefusal } from "./portable-launch-failure.js";
import {
  defaultManagedRoot,
  type PortableLayout,
  type PortableTarget,
  type SpawnFn,
} from "./portable-shared.js";

export const PORTABLE_RECOVERED_LAUNCH_ENV = "KEIKO_PORTABLE_RECOVERED_LAUNCH";
const FOREGROUND_HANDOFF_ENV = "KEIKO_PORTABLE_FOREGROUND_HANDOFF";
const PARENT_FEEDBACK_ENV = "KEIKO_PORTABLE_PARENT_FEEDBACK";
const SUPPORTS_HANDOFF = "--supports-managed-launch-handoff";
const POSIX_BOOTSTRAP_REFUSED = 126;

const PACKAGE_LAUNCH_ENV: ReadonlySet<string> = new Set([
  "KEIKO_CLI_BIN_PATH",
  "KEIKO_UI_STATIC_ROOT",
  "KEIKO_LOCAL_STATE_AUDITOR",
  "KEIKO_PORTABLE_ROOT",
  "KEIKO_PORTABLE_UI_LAUNCH",
  "KEIKO_UI_LAUNCH_ID",
  "KEIKO_UI_WORKING_DIRECTORY",
  "KEIKO_UPDATE_ACTIVATION",
  INSTALL_LAYOUT_OVERRIDES_ENV,
  INSTALL_LAYOUT_CORRELATION_ID_ENV,
  LAUNCH_FAILURE_NOTE_ENV,
  PROGRAM_FOLDER_LAUNCH_ENV,
  PORTABLE_RECOVERED_LAUNCH_ENV,
  FOREGROUND_HANDOFF_ENV,
  PARENT_FEEDBACK_ENV,
  "KEIKO_STATE_DIR",
]);

const HANDOFF_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "portable.launch.handoff",
  category: "diagnostic",
  owner: "keiko-cli",
  emitter: "portable-launch-handoff.emitHandoff",
  fields: {
    outcome: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: [
        "returned-success",
        "launcher-reported-failure",
        "launcher-unavailable",
        "handoff-unavailable",
        "feedback-unavailable",
      ],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["portable-launch-failure"],
  proofIds: ["portable.launch.handoff.outcome"],
  releaseImpact: "patch",
});

type HandoffOutcome =
  | "returned-success"
  | "launcher-reported-failure"
  | "launcher-unavailable"
  | "handoff-unavailable"
  | "feedback-unavailable";

function emitHandoff(sink: SecurityLogSink | undefined, outcome: HandoffOutcome): void {
  emitSecurityLogEvent(sink, activityLogEvent(HANDOFF_OPERATION, { level: "info" }, { outcome }));
}

export interface ManagedLauncherHandoff {
  readonly layout: PortableLayout;
  readonly target: PortableTarget;
  readonly stateDir: string;
  readonly home: string;
  readonly env: EnvSource;
  readonly recovered?: string | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
}

function installedLauncherEnv(
  input: ManagedLauncherHandoff,
  relayFeedback: boolean,
): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(input.env).filter(([name]) => !PACKAGE_LAUNCH_ENV.has(name.toUpperCase())),
  );
  const desktop = input.env.KEIKO_PORTABLE_UI_LAUNCH === "1";
  return {
    ...env,
    KEIKO_STATE_DIR: input.stateDir,
    [FOREGROUND_HANDOFF_ENV]: desktop ? "desktop" : "terminal",
    ...(relayFeedback ? { [PARENT_FEEDBACK_ENV]: "1" } : {}),
    ...(input.recovered === undefined ? {} : { [PORTABLE_RECOVERED_LAUNCH_ENV]: input.recovered }),
  };
}

export function isForegroundPortableHandoff(env: EnvSource): boolean {
  const presentation = env[FOREGROUND_HANDOFF_ENV];
  return presentation === "desktop" || presentation === "terminal";
}

function awaitLauncher(
  spawnFn: SpawnFn,
  input: ManagedLauncherHandoff,
  args: readonly string[],
  stdio: "inherit" | "ignore",
  relayFeedback = false,
): Promise<{ readonly code: number; readonly pid: number | undefined }> {
  const child = spawnFn(input.layout.primaryLauncherPath, args, {
    cwd: input.layout.installRoot,
    env: installedLauncherEnv(input, relayFeedback),
    stdio,
  });
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === null) reject(new Error("installed launcher ended without an exit code"));
      else resolve({ code, pid: child.pid });
    });
  });
}

export interface InstalledLauncherResult {
  readonly installedExitCode: number;
  readonly launcherPid: number | undefined;
  readonly bootstrapRefused: boolean;
  readonly expectsRelay: boolean;
}

function launcherNeedsSupport(input: ManagedLauncherHandoff): boolean {
  return (
    input.recovered !== undefined ||
    !sameRealPath(input.layout.installRoot, defaultManagedRoot(input.target, input.env, input.home))
  );
}

async function launcherRelaysFeedback(
  input: ManagedLauncherHandoff,
  spawnFn: SpawnFn,
): Promise<boolean> {
  const required = launcherNeedsSupport(input);
  const desktop =
    input.target === "windows-x64" &&
    canRelayInstalledLauncherNote(input.env, (): void => {
      emitHandoff(input.securityLogSink, "feedback-unavailable");
    });
  if (!required && !desktop) return false;
  const { code } = await awaitLauncher(
    spawnFn,
    { ...input, recovered: undefined },
    [SUPPORTS_HANDOFF],
    "ignore",
  );
  if (code === 0) return desktop;
  if (required) {
    emitHandoff(input.securityLogSink, "handoff-unavailable");
    throw new PortableLaunchRefusal(
      "The installed Keiko launcher cannot open this installation from a downloaded package. Reinstall Keiko from the current package.",
      "installed-launcher-unavailable",
    );
  }
  return false;
}

// Published launchers accept the plain no-argument entry. Ask about the newer contract when a
// start needs custom-root support, recovery or feedback relay.
export async function handoffToInstalledLauncher(
  input: ManagedLauncherHandoff,
  spawnFn: SpawnFn,
): Promise<InstalledLauncherResult> {
  let exit: Awaited<ReturnType<typeof awaitLauncher>>;
  let relayFeedback: boolean;
  try {
    relayFeedback = await launcherRelaysFeedback(input, spawnFn);
    exit = await awaitLauncher(spawnFn, input, [], "inherit", relayFeedback);
  } catch (error) {
    if (error instanceof PortableLaunchRefusal) throw error;
    emitHandoff(input.securityLogSink, "launcher-unavailable");
    throw new PortableLaunchRefusal(
      "The installed Keiko launcher could not be started. Reinstall Keiko from the current package.",
      "installed-launcher-unavailable",
    );
  }
  const { code, pid } = exit;
  // The POSIX exec replacement cannot report an application failure when Node never starts.
  const bootstrapRefused = input.target !== "windows-x64" && code === POSIX_BOOTSTRAP_REFUSED;
  const outcome = code === 0 ? "returned-success" : "launcher-reported-failure";
  emitHandoff(input.securityLogSink, bootstrapRefused ? "launcher-unavailable" : outcome);
  return {
    installedExitCode: code,
    launcherPid: relayFeedback ? pid : undefined,
    bootstrapRefused,
    expectsRelay: relayFeedback,
  };
}

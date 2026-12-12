// How a launched BFF receives its pairing secret (ADR-0141 D2). macOS answers
// `sysctl(KERN_PROCARGS2)` for any process of the same account, reading the exec environment from
// the target's stack, and no Seatbelt rule gates that call (ADR-0137 D10). A native Coding run's
// shell could therefore read a secret the BFF was started with and mint its own pairing
// attestation. Production launchers hand the secret over on standard input or, where the launcher
// cannot (the native UI supervisor), in an owner-only file in Keiko's state directory, which the
// native profile denies to a run. This process keeps the secret out of `process.env`, so no process
// it starts inherits it either.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_MAX_CHARS,
  CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS,
  CODING_APP_SESSION_LAUNCHER_SECRET_STDIN_CHANNEL,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import {
  DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "../diagnostics-log.js";
import type { ServerLogSink } from "../observability/index.js";
import { processServerLogSink } from "../process-log-sink.js";

const SECRET_CHANNELS = ["stdin", "file", "environment", "self", "none"] as const;
const SECRET_OUTCOMES = ["provisioned", "absent", "rejected"] as const;
type SecretChannel = (typeof SECRET_CHANNELS)[number];
type SecretOutcome = (typeof SECRET_OUTCOMES)[number];

const LAUNCHER_SECRET_RESOLVED = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "coding-app-session.launcher-secret.resolved",
  category: "security",
  owner: "keiko-server",
  emitter: "coding-app-session.launcherSecretChannel.resolveLauncherSecretEnv",
  fields: {
    channel: { type: "string", dataClass: "closed-enum", values: SECRET_CHANNELS, required: true },
    outcome: { type: "string", dataClass: "closed-enum", values: SECRET_OUTCOMES, required: true },
  },
  causal: "correlation",
  lifecycle: "end",
  analyzerProjection: "timeline",
  failureClasses: ["coding-app-session-pairing"],
  proofIds: ["coding-app-session.launcher-secret.resolved.line"],
  releaseImpact: "patch",
});

/** The seams a test replaces: where the secret is read from and where the line is written. */
export interface LauncherSecretChannelPorts {
  /**
   * The one launch artifact the file channel may read and remove: `<state>/launcher-secret-<id>`,
   * derived by the caller from its trusted state directory and launch id. Without it, or for any
   * other path the environment names, the file channel is refused and nothing is touched.
   */
  readonly expectedSecretFile?: string | undefined;
  /**
   * A foreground `keiko ui` is its own trusted launcher: with no handoff at all, it draws its own
   * secret in memory, so its browser can still be connected through the launcher browser.
   */
  readonly selfProvisionWhenAbsent?: boolean | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly processEnv?: NodeJS.ProcessEnv;
  readonly readStandardInput?: () => string;
  readonly readSecretFile?: (path: string) => string | undefined;
  readonly sink?: ServerLogSink;
  readonly diagnostics?: ServerDiagnosticSink;
}

const STANDARD_INPUT_FD = 0;
const LAUNCHER_NAMES = [
  CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_ENV,
  CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV,
] as const;
const SECRET_FILE_MAX_BYTES = CODING_APP_SESSION_LAUNCHER_SECRET_MAX_CHARS;

function readStandardInput(): string {
  return readFileSync(STANDARD_INPUT_FD, "utf8");
}

function ownedByThisAccount(uid: number): boolean {
  return process.getuid === undefined || uid === process.getuid();
}

function readOpenSecretFile(fd: number): string | undefined {
  const stat = fstatSync(fd);
  const ownerOnly = process.platform === "win32" || (stat.mode & 0o077) === 0;
  if (!stat.isFile() || stat.size > SECRET_FILE_MAX_BYTES || !ownedByThisAccount(stat.uid)) {
    return undefined;
  }
  return ownerOnly ? readFileSync(fd, "utf8") : undefined;
}

/**
 * Reads the launcher's one-time secret file and deletes it whatever it held. A link, a file another
 * account owns, a file others may read or an oversized file is refused, never followed.
 */
function readSecretFile(path: string): string | undefined {
  if (!isAbsolute(path)) return undefined;
  // Non-blocking, so a FIFO or device planted under the name is refused by its type, never waited on.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    return readOpenSecretFile(fd);
  } finally {
    closeSync(fd);
    rmSync(path, { force: true });
  }
}

function boundedSecret(text: string | undefined): string | undefined {
  const secret = text?.trim();
  if (secret === undefined) return undefined;
  return secret.length >= CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS &&
    secret.length <= CODING_APP_SESSION_LAUNCHER_SECRET_MAX_CHARS
    ? secret
    : undefined;
}

/** What the launcher handed over, read before any launcher name leaves the environment (#4673). */
interface LauncherHandoff {
  readonly stdin: boolean;
  readonly file: string | undefined;
  readonly environment: string | undefined;
}

function launcherHandoff(env: EnvSource): LauncherHandoff {
  return {
    stdin:
      env[CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL_ENV] ===
      CODING_APP_SESSION_LAUNCHER_SECRET_STDIN_CHANNEL,
    file: env[CODING_APP_SESSION_LAUNCHER_SECRET_FILE_ENV],
    environment: env[CODING_APP_SESSION_LAUNCHER_SECRET_ENV],
  };
}

function channelOf(handoff: LauncherHandoff, ports: LauncherSecretChannelPorts): SecretChannel {
  if (handoff.file !== undefined) return "file";
  if (handoff.stdin) return "stdin";
  if (handoff.environment !== undefined) return "environment";
  return ports.selfProvisionWhenAbsent === true ? "self" : "none";
}

/**
 * The file channel reads exactly the launch artifact its caller derived, and only where the
 * launcher uses it: macOS and Linux. Windows keeps standard input, because Node opens a file there
 * without refusing a reparse point and the mode bits say nothing about its ACL.
 */
function fileSecret(path: string, ports: LauncherSecretChannelPorts): string | undefined {
  if ((ports.platform ?? process.platform) === "win32") return undefined;
  if (ports.expectedSecretFile === undefined || path !== ports.expectedSecretFile) return undefined;
  return (ports.readSecretFile ?? readSecretFile)(path);
}

function providedSecret(
  channel: SecretChannel,
  handoff: LauncherHandoff,
  ports: LauncherSecretChannelPorts,
): string | undefined {
  switch (channel) {
    case "stdin":
      return (ports.readStandardInput ?? readStandardInput)();
    case "file":
      return fileSecret(handoff.file ?? "", ports);
    case "environment":
      return handoff.environment;
    case "self":
      return randomBytes(32).toString("hex");
    case "none":
      return undefined;
  }
}

function writeResolved(sink: ServerLogSink, channel: SecretChannel, outcome: SecretOutcome): void {
  sink.write(
    activityLogEvent(
      LAUNCHER_SECRET_RESOLVED,
      { correlationId: UNKNOWN_CORRELATION_ID, level: outcome === "rejected" ? "warn" : "info" },
      { channel, outcome },
    ),
  );
}

function withoutLauncherNames(env: EnvSource): Record<string, string | undefined> {
  const view: Record<string, string | undefined> = { ...env };
  for (const name of LAUNCHER_NAMES) Reflect.deleteProperty(view, name);
  return view;
}

/**
 * The environment view this process composes its pairing port and browser launcher from. The
 * secret arrives once, on the channel the launcher named; a secret still provisioned through the
 * environment (test and lab launchers) is honoured. The launcher names leave `processEnv`, so a
 * child spawned from it inherits none of them, and only the returned view holds the secret. A
 * missing, unreadable, short or oversized secret leaves the view without one: no session can be
 * issued (fail closed). One body-free line records which channel answered and how.
 */
export function resolveLauncherSecretEnv(
  env: EnvSource,
  ports: LauncherSecretChannelPorts = {},
): EnvSource {
  const processEnv = ports.processEnv ?? process.env;
  // Read first: `env` may be `processEnv` itself, whose launcher names are removed below.
  const handoff = launcherHandoff(env);
  const channel = channelOf(handoff, ports);
  const view = withoutLauncherNames(env);
  for (const name of LAUNCHER_NAMES) Reflect.deleteProperty(processEnv, name);
  let secret: string | undefined;
  let outcome: SecretOutcome = "absent";
  try {
    secret = boundedSecret(providedSecret(channel, handoff, ports));
    if (channel !== "none") outcome = secret === undefined ? "rejected" : "provisioned";
  } catch (error) {
    // An unreadable channel (a missing or linked file, a closed input) is a refused launch secret;
    // the diagnostic names the error class and frames, never the path or any read content.
    outcome = "rejected";
    emitServerDiagnostic(
      ports.diagnostics,
      serverDiagnosticFromError({
        correlationId: UNKNOWN_CORRELATION_ID,
        operation: LAUNCHER_SECRET_RESOLVED.op,
        source: "coding-app-session.launcher-secret",
        error,
        redact: () => DEFAULT_SERVER_DIAGNOSTIC_SUMMARY,
      }),
    );
  }
  writeResolved(ports.sink ?? processServerLogSink(), channel, outcome);
  if (secret !== undefined) view[CODING_APP_SESSION_LAUNCHER_SECRET_ENV] = secret;
  return view;
}

import { makeTempDirectory } from "@oscharko-dev/keiko-security";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";
import type { OutboundHttpEgressConfig } from "@oscharko-dev/keiko-model-gateway";
import type { CommandResult, SandboxPolicy } from "@oscharko-dev/keiko-tools";
import { DEFAULT_SANDBOX_POLICY, runCommand } from "@oscharko-dev/keiko-tools";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { correlationIdOrUnknown } from "./correlation.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import { updateCommandEnvironment } from "./package-source-resolution.js";
import { npmConfigEntries } from "./repository-relay/npmConfigText.js";
import {
  packageSourceEnvValue,
  readNpmConfigFiles,
  type NpmConfigFiles,
  type PackageSourceEnv,
  type PackageSourceFileReader,
} from "./repository-relay/packageSourceFiles.js";
import { UPDATE_COMMAND_RULES } from "./update-install-mode.js";
import type { PackageInstallation } from "./update-package-layout.js";
import { workspaceFor, type UpdateRunCommandImpl } from "./update-session-support.js";

/** Why npm could not deliver a package, read from its own error code. */
export type NpmFailure =
  | "sign-in"
  | "not-found"
  | "checksum"
  | "network"
  | "disk-full"
  | "permission"
  | "unavailable"
  | "timed-out"
  | "cancelled"
  | "other";

const NPM_ERROR_CODE = /^npm (?:error|ERR!) code (\S+)$/mu;

const NPM_FAILURES: Readonly<Record<string, NpmFailure>> = {
  E401: "sign-in",
  E403: "sign-in",
  ENEEDAUTH: "sign-in",
  E404: "not-found",
  ETARGET: "not-found",
  EINTEGRITY: "checksum",
  ENOSPC: "disk-full",
  EACCES: "permission",
  EPERM: "permission",
  EROFS: "permission",
};

const NETWORK_CODES: ReadonlySet<string> = new Set([
  "E407",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ERR_SOCKET_TIMEOUT",
  "EPROTO",
]);
/** Failures of the registry or proxy itself, of the connection, and of its certificate. */
const NETWORK_CODE = /^(?:E5\d\d|ECONN\w*|UNABLE_TO_\w+)$|CERT|SSL|TLS/u;

export function npmFailureOf(result: Pick<CommandResult, "stderr" | "stdout">): NpmFailure {
  const code = NPM_ERROR_CODE.exec(result.stderr)?.[1] ?? NPM_ERROR_CODE.exec(result.stdout)?.[1];
  if (code === undefined) return "other";
  const network = NETWORK_CODES.has(code) || NETWORK_CODE.test(code);
  return NPM_FAILURES[code] ?? (network ? "network" : "other");
}

const FILE_SETTING = /^[ \t\uFEFF]*((?:\/\/\S+:)?(?:cafile|certfile|keyfile))[ \t]*=(.*)$/gmu;
const BELOW_HOME = /^(?:~|\$\{(?:HOME|USERPROFILE)\})[\\/](.*)$/u;

function unquoted(value: string): string {
  const start = value.startsWith('"') ? 1 : 0;
  return value.slice(start, value.length > start && value.endsWith('"') ? -1 : undefined);
}

/**
 * The certificate files the person's npm configuration names below their home folder. npm runs with
 * an empty home folder of its own, so it would look for them there and refuse the registry. Of two
 * texts that name the same setting the later one wins, whether its file lies below home or not.
 */
export function homeCertificateFiles(
  realHome: string,
  api: Pick<typeof posix, "join">,
  texts: readonly (string | undefined)[],
): Readonly<Record<string, string>> {
  const files = new Map<string, string>();
  for (const text of texts)
    for (const [, setting = "", value = ""] of (text ?? "").matchAll(FILE_SETTING)) {
      const path = unquoted(value.trim());
      if (!path.includes('"')) files.set(setting, path);
    }
  const out: Record<string, string> = {};
  for (const [setting, path] of files) {
    const belowHome = BELOW_HOME.exec(path)?.[1];
    if (belowHome !== undefined) out[`npm_config_${setting}`] = api.join(realHome, belowHome);
  }
  return out;
}

function namesGlobalConfig(env: PackageSourceEnv, user: string | undefined): boolean {
  return (
    packageSourceEnvValue(env, "npm_config_globalconfig") !== undefined ||
    npmConfigEntries(user ?? "").some(([key, value]) => key === "globalconfig" && value !== "")
  );
}

export interface PackageNpmEnvironmentOptions {
  readonly realHome?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly execPath?: string | undefined;
  readonly read?: PackageSourceFileReader | undefined;
}

/**
 * What npm runs with for this one installation: the person's own registry, sign-in (never the value
 * of a variable their configuration names, see `updateCommandEnvironment`), proxy and
 * certificate authority, the global configuration of the installation that is running, and a cache
 * of Keiko's own that is removed after the update. The prefix is always named: npm's own default on
 * Windows is `${APPDATA}\npm`, which Keiko's command runner leaves unresolved, so npm installed into
 * a folder of that literal name and reported success. The staged installation names its own.
 */
export function packageNpmEnvironment(
  installation: PackageInstallation,
  env: PackageSourceEnv,
  egress: OutboundHttpEgressConfig | undefined,
  options: PackageNpmEnvironmentOptions = {},
): Readonly<Record<string, string>> {
  const platform = options.platform ?? process.platform;
  const api = platform === "win32" ? win32 : posix;
  const realHome = options.realHome ?? homedir();
  const filesFor = (source: PackageSourceEnv): NpmConfigFiles =>
    readNpmConfigFiles(
      { realHome, env: source, platform, execPath: options.execPath ?? process.execPath },
      options.read,
    );
  // The one global configuration of this installation, for every reading below: the one the person
  // names, as npm does, or else the installation's own.
  const own = { ...env, npm_config_globalconfig: api.join(installation.prefix, "etc", "npmrc") };
  const located = namesGlobalConfig(env, filesFor(own).user) ? env : own;
  const files = filesFor(located);
  return {
    // The person's own file wins over the installation's, as it does in npm.
    ...homeCertificateFiles(realHome, api, [files.global, files.user]),
    ...updateCommandEnvironment(located, egress, options),
    npm_config_prefix: installation.prefix,
    npm_config_cache: api.join(installation.work, "cache"),
    // The reason of a failure is read from npm's error lines, whatever the person's own setting is.
    npm_config_loglevel: "notice",
    npm_config_color: "false",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_update_notifier: "false",
  };
}

export interface NpmRunInput {
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
}

export type NpmRunner = (input: NpmRunInput) => Promise<CommandResult>;

/** What npm answered stands, also when Windows still holds its empty folder. */
function removeRunFolder(root: string, diagnostics: ServerDiagnosticSink | undefined): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    emitServerDiagnostic(
      diagnostics,
      serverDiagnosticFromError({
        correlationId: correlationIdOrUnknown(undefined),
        operation: "update.package.working-directory",
        source: "update-package-npm",
        error,
        redact: (): string => "The temporary working folder of npm could not be removed.",
      }),
    );
  }
}

/** The temporary folder npm would run in could not be made: npm itself was never started. */
export class NpmRunFolderError extends Error {
  readonly full: boolean;

  constructor(cause: unknown) {
    super("The temporary working folder of npm could not be made.", { cause });
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    this.full = code === "ENOSPC" || code === "EDQUOT";
  }
}

function newRunFolder(): string {
  try {
    return makeTempDirectory("keiko-update-");
  } catch (error) {
    throw new NpmRunFolderError(error);
  }
}

/** Runs npm in a fresh, empty folder, so no project configuration reaches it. */
export function createNpmRunner(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly runCommandImpl?: UpdateRunCommandImpl | undefined;
  readonly policy?: SandboxPolicy | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
}): NpmRunner {
  const run = options.runCommandImpl ?? runCommand;
  const policy = options.policy ?? DEFAULT_SANDBOX_POLICY;
  return async (input) => {
    const root = newRunFolder();
    try {
      return await run(
        {
          command: "npm",
          args: input.args,
          cwd: undefined,
          timeoutMs: input.timeoutMs,
          signal: input.signal,
        },
        {
          workspace: workspaceFor(root),
          policy: { ...policy, pinnedEnv: { ...policy.pinnedEnv, ...input.environment } },
          commandRules: UPDATE_COMMAND_RULES,
          spawn: nodeSpawnFn,
          processEnv: options.env,
          now: Date.now,
          fs: nodeWorkspaceFs,
        },
      );
    } finally {
      removeRunFolder(root, options.diagnostics);
    }
  };
}

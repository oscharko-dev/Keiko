import { randomUUID } from "node:crypto";
import process from "node:process";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { SafeArtifactFileError } from "@oscharko-dev/keiko-security/fs-hardening";
import {
  ConnectorDrainDeadlineError,
  serveConnectorStdio,
  type ConnectorMcpInvocation,
  type ConnectorTemplates,
  type ManagedMcpProvider,
} from "@oscharko-dev/keiko-mcp";
import { parseInvocation, usageText, type Invocation } from "./cli.js";
import { InputError, loadConfiguration, type CredentialReference } from "./config.js";
import { checkLocalFiles } from "./check.js";
import { connectorCredential } from "./credential.js";
import {
  connectorCauseChain,
  recordStandalone,
  reportStandaloneCleanupFailure,
  type StartupReason,
} from "./activity.js";
import { openConnectorState, type ConnectorState } from "./state.js";

export interface ConnectorApplication {
  readonly provider: ManagedMcpProvider<ConnectorMcpInvocation>;
  readonly instructions: string;
  readonly templates: ConnectorTemplates;
}

interface Configuration {
  readonly stateDirectory: string;
  readonly credential: CredentialReference;
  readonly writesEnabled: boolean;
  readonly unconfirmedWrites?: boolean;
  readonly caBundle?: string;
  readonly templateDirectory?: string;
}

export interface ApplicationPorts {
  readonly state: ConnectorState;
  readonly credential: ReturnType<typeof connectorCredential>;
  /** Set by `--check`: the composition verifies the whole connection instead of only building it. */
  readonly check?: true;
}

function diagnostics(message: string): void {
  process.stderr.write(`Keiko connector: ${message}\n`);
}

type StartupPhase = "config" | "state" | "credential" | "compose" | "stdio";
const STARTUP_GUIDANCE: Readonly<Record<StartupReason, string>> = {
  "config-unreadable": "Choose a readable configuration file.",
  "config-permission": "Limit the configuration and credential files to their owner and try again.",
  "config-invalid": "Correct the connector configuration and try again.",
  "credential-unusable": "Check the credential reference and its permissions.",
  "state-unavailable": "Check the owner-private state directory and its availability.",
  "target-verification": "Check the provider URL, credential scope and TLS trust.",
  internal: "Startup failed. Check the configuration and access to its local files.",
};

function classifyStartupFailure(phase: StartupPhase, error: unknown): StartupReason {
  if (phase === "state") return "state-unavailable";
  if (phase === "credential") return "credential-unusable";
  if (phase === "compose" && error instanceof InputError) return "target-verification";
  if (phase !== "config") return "internal";
  if (error instanceof InputError)
    return error.kind === "permission" ? "config-permission" : "config-invalid";
  if (error instanceof SafeArtifactFileError)
    return error.kind === "permission-unsafe" ? "config-permission" : "config-unreadable";
  return "internal";
}

export function reportStartupFailure(
  error: unknown,
  report: (message: string) => void = diagnostics,
  phase: StartupPhase = "config",
): StartupReason {
  const reason = classifyStartupFailure(phase, error);
  const guidance = error instanceof InputError ? error.guidance : STARTUP_GUIDANCE[reason];
  report(`${reason}. ${guidance}`);
  return reason;
}

function reportShutdownFailure(
  connector: "jira" | "github",
  state: ConnectorState,
  correlationId: string,
  error: unknown,
): void {
  const unsettled =
    error instanceof ConnectorDrainDeadlineError ? error.unsettledInvocations : undefined;
  const guidance = "Check the standalone state directory.";
  recordStandalone(state.log, connector, correlationId, "stdio", "failed", {
    causeChain: connectorCauseChain(error),
    ...(unsettled === undefined
      ? {}
      : { shutdownReason: "drain-deadline", unsettledInvocations: unsettled }),
  });
  diagnostics(
    unsettled === undefined
      ? `Shutdown was incomplete. ${guidance}`
      : `Shutdown drain deadline elapsed. Unsettled invocations ${String(unsettled)}. Correlation ${correlationId}. ${guidance}`,
  );
  process.exitCode = 1;
}

async function closeConnector(
  server: ReturnType<typeof serveConnectorStdio>,
  state: ConnectorState,
  connector: "jira" | "github",
): Promise<void> {
  let exceeded = false;
  const correlationId = randomUUID();
  try {
    await server.close();
  } catch (error) {
    exceeded = error instanceof ConnectorDrainDeadlineError;
    reportShutdownFailure(connector, state, correlationId, error);
  } finally {
    try {
      state.close();
    } catch (error) {
      reportStandaloneCleanupFailure(correlationId, error);
      diagnostics(
        `State cleanup was incomplete. Correlation ${correlationId}. Check the standalone state directory.`,
      );
      process.exitCode = 1;
    } finally {
      if (exceeded) process.exit(1);
    }
  }
}

function closeWhenDone(
  server: ReturnType<typeof serveConnectorStdio>,
  state: ConnectorState,
  connector: "jira" | "github",
): void {
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void closeConnector(server, state, connector).catch(() => {
      diagnostics("Shutdown was incomplete. Check the standalone state directory.");
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}

function startStdio(
  connector: "jira" | "github",
  config: Configuration,
  { state: { log }, credential }: ApplicationPorts,
  app: ConnectorApplication,
): ReturnType<typeof serveConnectorStdio> {
  return serveConnectorStdio({
    ...app,
    log,
    server: { name: `keiko-${connector}`, version: KEIKO_PRODUCT_VERSION },
    writesEnabled: config.writesEnabled,
    assertNoCredential: credential.assertNoCredential,
    onProtocolError: () => {
      recordStandalone(log, connector, randomUUID(), "stdio", "failed");
      diagnostics("A protocol exchange failed. Check the client revision and the Activity Log.");
    },
    onTemplateFailure: (id, failure, error) => {
      recordStandalone(
        log,
        connector,
        id,
        "template",
        failure === "credential-floor" ? "refused" : "failed",
        { templateFailure: failure, causeChain: connectorCauseChain(error) },
      );
    },
  });
}

function recordStartupFailure(
  connector: "jira" | "github",
  mode: "check" | "serve",
  failure: {
    readonly error: unknown;
    readonly phase: StartupPhase;
    readonly state: ConnectorState | undefined;
    readonly startup: string;
  },
): void {
  const { error, phase, state, startup } = failure;
  // A failed check is one line: the verdict and its reason together.
  const startupReason = reportStartupFailure(
    error,
    mode === "check"
      ? (message): void => {
          diagnostics(`Check failed. The connector is not ready. ${message}`);
        }
      : diagnostics,
    phase,
  );
  if (state === undefined) return;
  recordStandalone(state.log, connector, startup, "startup", "failed", {
    mode,
    startupReason,
    causeChain: connectorCauseChain(error),
  });
  state.close();
}

function stdout(message: string): void {
  process.stdout.write(message);
}

export async function runConnector<Config extends Configuration>(
  connector: "jira" | "github",
  parse: (value: unknown, base: string) => Config,
  compose: (
    config: Config,
    ports: ApplicationPorts,
  ) => ConnectorApplication | Promise<ConnectorApplication>,
): Promise<void> {
  const invocation = parseInvocation(process.argv.slice(2));
  if (invocation.kind === "help") stdout(usageText(`keiko-${connector}-mcp`));
  else if (invocation.kind === "version") stdout(`${KEIKO_PRODUCT_VERSION}\n`);
  else await startConnector(connector, invocation, parse, compose);
}

function finishCheck(connector: "jira" | "github", state: ConnectorState, startup: string): void {
  recordStandalone(state.log, connector, startup, "startup", "ready", { mode: "check" });
  state.close();
  stdout(`Keiko ${connector} connector check passed. The connection is ready.\n`);
}

async function startConnector<Config extends Configuration>(
  connector: "jira" | "github",
  invocation: Extract<Invocation, { kind: "check" | "serve" }>,
  parse: (value: unknown, base: string) => Config,
  compose: (
    config: Config,
    ports: ApplicationPorts,
  ) => ConnectorApplication | Promise<ConnectorApplication>,
): Promise<void> {
  let state: ConnectorState | undefined;
  const startup = randomUUID();
  let phase: StartupPhase = "config";
  try {
    const config = loadConfiguration(invocation.args, parse);
    phase = "state";
    state =
      invocation.kind === "check"
        ? openConnectorState(config.stateDirectory, connector, "check")
        : openConnectorState(config.stateDirectory, connector);
    const { log } = state;
    phase = "credential";
    const credential = connectorCredential(config.credential, log);
    credential.assertNoCredential(JSON.stringify(config));
    const checking = invocation.kind === "check";
    const ports: ApplicationPorts = { state, credential, ...(checking ? { check: true } : {}) };
    if (checking) {
      phase = "config";
      checkLocalFiles(config, credential.assertNoCredential);
    }
    phase = "compose";
    const app = await compose(config, ports);
    if (checking) {
      finishCheck(connector, state, startup);
      return;
    }
    phase = "stdio";
    const server = startStdio(connector, config, ports, app);
    const { unconfirmedWrites } = config;
    recordStandalone(log, connector, startup, "startup", "ready", {
      mode: "serve",
      ...(unconfirmedWrites === undefined ? {} : { unconfirmedWrites }),
    });
    closeWhenDone(server, state, connector);
  } catch (error) {
    recordStartupFailure(connector, invocation.kind, { error, phase, state, startup });
    process.exitCode = 1;
  }
}

import { randomUUID } from "node:crypto";
import process from "node:process";
import { KEIKO_PRODUCT_VERSION } from "@oscharko-dev/keiko-contracts/runtime/version";
import { SafeArtifactFileError } from "@oscharko-dev/keiko-security/fs-hardening";
import {
  serveConnectorStdio,
  type ConnectorMcpInvocation,
  type ConnectorTemplates,
  type ManagedMcpProvider,
} from "@oscharko-dev/keiko-mcp";
import { InputError, loadConfiguration, type CredentialReference } from "./config.js";
import { connectorCredential } from "./credential.js";
import { recordStandalone } from "./activity.js";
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
}

export interface ApplicationPorts {
  readonly state: ConnectorState;
  readonly credential: ReturnType<typeof connectorCredential>;
}

function diagnostics(message: string): void {
  process.stderr.write(`Keiko connector: ${message}\n`);
}

function startupGuidance(error: unknown): string {
  if (error instanceof InputError) return error.guidance;
  if (error instanceof SafeArtifactFileError && error.kind === "permission-unsafe")
    return "Limit the configuration and credential files to their owner and try again.";
  return "Startup failed. Check the configuration and access to its local files.";
}

export function reportStartupFailure(
  error: unknown,
  report: (message: string) => void = diagnostics,
): void {
  report(startupGuidance(error));
}

function closeWhenDone(
  server: ReturnType<typeof serveConnectorStdio>,
  state: ConnectorState,
): void {
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void server
      .close()
      .then(() => {
        state.close();
      })
      .catch(() => {
        diagnostics("Shutdown was incomplete. Check the standalone state directory.");
        process.exitCode = 1;
      });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  process.stdin.once("end", stop);
  process.stdin.once("close", stop);
}

export async function runConnector<Config extends Configuration>(
  connector: "jira" | "github",
  parse: (value: unknown, base: string) => Config,
  compose: (
    config: Config,
    ports: ApplicationPorts,
  ) => ConnectorApplication | Promise<ConnectorApplication>,
): Promise<void> {
  let state: ConnectorState | undefined;
  const startup = randomUUID();
  try {
    const config = loadConfiguration(process.argv.slice(2), parse);
    state = openConnectorState(config.stateDirectory, connector);
    const log = state.log;
    const credential = connectorCredential(config.credential, log);
    credential.assertNoCredential(JSON.stringify(config));
    const app = await compose(config, { state, credential });
    const server = serveConnectorStdio({
      ...app,
      log,
      server: { name: `keiko-${connector}`, version: KEIKO_PRODUCT_VERSION },
      writesEnabled: config.writesEnabled,
      assertNoCredential: credential.assertNoCredential,
      onProtocolError: () => {
        recordStandalone(log, connector, randomUUID(), "stdio", "failed");
        diagnostics("A protocol exchange failed. Check the client revision and the Activity Log.");
      },
    });
    const { unconfirmedWrites } = config;
    recordStandalone(
      log,
      connector,
      startup,
      "startup",
      "ready",
      unconfirmedWrites === undefined ? undefined : { unconfirmedWrites },
    );
    closeWhenDone(server, state);
  } catch (error) {
    if (state !== undefined) {
      recordStandalone(state.log, connector, startup, "startup", "failed");
      state.close();
    }
    reportStartupFailure(error);
    process.exitCode = 1;
  }
}

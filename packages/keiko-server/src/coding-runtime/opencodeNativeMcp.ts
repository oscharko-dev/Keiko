import type { McpServerDefinition } from "@oscharko-dev/keiko-contracts";
import {
  mcpToolAction,
  type McpRemoteOAuth,
  type McpRemoteSecretHeader,
  type McpRemoteTransport,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security";

import type { McpOAuthIssuerValidation } from "../mcp/mcpOAuthIssuer.js";

import type { OpenCodeNativeMcpGrants } from "./opencodeNativePolicy.js";

/**
 * The MCP servers a native run admits (#3903, parity row C04), as the pinned runtime reads
 * them: `mcp.servers.<name>` on the server-owned binding, which no lower configuration layer can
 * add to or replace. Proven against the original executable:
 *
 *  - A local server is a direct child of the runtime and inherits its whole environment, Keiko's
 *    gateway capability and the service password included. It therefore starts through
 *    `/usr/bin/env -i` with a fixed `PATH`, the run's private `HOME` and only the literal variables
 *    the registry names. It runs inside the run's native sandbox like every other descendant. A
 *    platform without that launcher (Windows today, #4068 W10) admits no local server the runtime
 *    would start itself.
 *  - A local server the host runs behind Keiko's relay is a process outside the run's sandbox. On
 *    Windows it stays available to a sandboxed run (ADR-0043 D21); elsewhere such a run drops it.
 *  - A remote server is internet use: it is written only for a Full access run. Without an
 *    operator-named issuer its OAuth stays off, so the runtime never starts an authorization flow
 *    of its own. With one (#3903 AC3) it is admitted only once that issuer validated
 *    (`mcpOAuthIssuer.ts`), and the runtime reads exactly the validated metadata document
 *    (`oauth.auth_server_metadata_url`) instead of following the MCP server's own
 *    protected-resource metadata; the operator's public client id and scope go with it.
 *  - A remote server with credential headers (#3903 AC3) is reached through Keiko's MCP relay
 *    (`mcpCredentialRelay.ts`): its binding names the relay's address with a capability for this
 *    run and this server, and Keiko adds the credential, which the run never holds. A server whose
 *    relay could not be bound (its secret unset or invalid) is left out with its tools.
 *  - By default tools reach the model through Code Mode. The built-in Ask Human relay needs a
 *    direct tool call so its native receipt identifies one question. Every call reaches the
 *    native policy as `<server>_<tool>`, which classifies exactly the tools the registry names.
 */
export const OPENCODE_NATIVE_MCP_PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
const ENV_EXECUTABLE = "/usr/bin/env";

/**
 * The platforms with an environment-scrubbing launcher for a local server (`/usr/bin/env -i`).
 * Any other platform has none, so a local server there would inherit Keiko's gateway capability and
 * service password: it is refused, with its tools and grants (#4068 W10). This is a static refusal,
 * not a Windows launcher.
 */
const ENV_SCRUBBING_LAUNCHER_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["darwin", "linux"]);

/** Where a relayed server is reached: Keiko's relay address and the run's capability for it. */
export interface OpenCodeNativeMcpRelayEndpoint {
  readonly url: string;
  readonly capability: string;
}

/** The headers the relay authenticates; neither carries a credential of the server. */
export const OPENCODE_NATIVE_MCP_RELAY_HEADERS = {
  csrf: "X-Keiko-CSRF",
  capability: "X-Keiko-Mcp-Relay",
} as const;

/** A remote server admitted with OAuth: what its authorization and its credential are bound to. */
export interface AdmittedMcpOAuthServer {
  readonly url: string;
  readonly oauth: McpRemoteOAuth;
  readonly metadataUrl: string;
  readonly authorizationEndpoint: string;
}

export interface OpenCodeNativeMcpAdmission {
  /** The `mcp` value of the server-owned binding: always present, so no other layer adds a server. */
  readonly config: { readonly servers: Readonly<Record<string, unknown>> };
  readonly grants: OpenCodeNativeMcpGrants;
  /** The admitted servers that authorize through OAuth, by name. */
  readonly oauth: ReadonlyMap<string, AdmittedMcpOAuthServer>;
  /** Enabled local servers left out: no env-scrubbing launcher, or a sandboxed run. */
  readonly refusedLocalServerCount: number;
  /** Relayed local servers a sandboxed Windows run uses although they run outside its sandbox. */
  readonly unsandboxedLocalServerCount: number;
}

/** The registry's remote servers a run launched in `mode` would reach through the relay. */
export function mcpServersNeedingRelay(
  servers: readonly McpServerDefinition[],
  mode: string | undefined,
): readonly (McpServerDefinition & {
  readonly transport: McpRemoteTransport & {
    readonly headers: Readonly<Record<string, McpRemoteSecretHeader>>;
  };
})[] {
  return admittedServers(servers, mode, undefined, undefined).flatMap((server) =>
    server.transport.kind === "remote" && server.transport.headers !== undefined
      ? [{ ...server, transport: { ...server.transport, headers: server.transport.headers } }]
      : [],
  );
}

/** The registry's remote servers a run launched in `mode` would use with OAuth. */
export function mcpServersNeedingIssuerValidation(
  servers: readonly McpServerDefinition[],
  mode: string | undefined,
): readonly (McpServerDefinition & { readonly transport: { readonly oauth: McpRemoteOAuth } })[] {
  return admittedServers(servers, mode, undefined, undefined).flatMap((server) =>
    server.transport.kind === "remote" && server.transport.oauth !== undefined
      ? [{ ...server, transport: { ...server.transport, oauth: server.transport.oauth } }]
      : [],
  );
}

// A remote server with an operator-named issuer is admitted only once that issuer validated, and
// one with credential headers only once its relay is bound; absent maps select the servers to check.
function remoteAdmitted(
  server: McpServerDefinition,
  validations: ReadonlyMap<string, McpOAuthIssuerValidation> | undefined,
  relays: ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint> | undefined,
): boolean {
  const transport = server.transport;
  if (transport.kind !== "remote") return false;
  if (transport.headers !== undefined) return relays === undefined || relays.has(server.name);
  return (
    validations === undefined ||
    transport.oauth === undefined ||
    validations.get(server.name)?.ok === true
  );
}
function admittedServers(
  servers: readonly McpServerDefinition[],
  mode: string | undefined,
  validations: ReadonlyMap<string, McpOAuthIssuerValidation> | undefined,
  relays: ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint> | undefined,
  managed = false,
): readonly McpServerDefinition[] {
  return servers.filter((server) => {
    if (!server.enabled) return false;
    if (server.transport.kind === "local") return true;
    if (managed && relays?.has(server.name)) return true;
    return mode === "autonomous-delivery" && remoteAdmitted(server, validations, relays);
  });
}

function oauthServer(
  server: McpServerDefinition,
  validations: ReadonlyMap<string, McpOAuthIssuerValidation>,
): AdmittedMcpOAuthServer | undefined {
  const transport = server.transport;
  const validation = validations.get(server.name);
  if (transport.kind !== "remote" || transport.oauth === undefined || validation?.ok !== true)
    return undefined;
  return {
    url: transport.url,
    oauth: transport.oauth,
    metadataUrl: validation.metadataUrl,
    authorizationEndpoint: validation.authorizationEndpoint,
  };
}

function remoteOAuthConfig(admitted: AdmittedMcpOAuthServer | undefined): unknown {
  if (admitted === undefined) return false;
  const { oauth, metadataUrl } = admitted;
  return {
    auth_server_metadata_url: metadataUrl,
    ...(oauth.clientId === undefined ? {} : { client_id: oauth.clientId }),
    ...(oauth.scope === undefined ? {} : { scope: oauth.scope }),
  };
}

/**
 * 2.2.6 can share one connection to a server across every project of the runtime (`pool`). A run is
 * one workspace with its own server process or relay capability, so Keiko states the switch off
 * on every server: no connection, credential or tool list is shared (#4546).
 */
const MCP_SERVER_POOL = false;

function relayedConfig(
  relay: OpenCodeNativeMcpRelayEndpoint,
  direct: boolean,
): Readonly<Record<string, unknown>> {
  return {
    type: "remote",
    pool: MCP_SERVER_POOL,
    url: relay.url,
    ...(direct ? { codemode: false } : {}),
    oauth: false,
    headers: {
      [OPENCODE_NATIVE_MCP_RELAY_HEADERS.csrf]: "1",
      [OPENCODE_NATIVE_MCP_RELAY_HEADERS.capability]: relay.capability,
    },
  };
}

function serverConfig(
  server: McpServerDefinition,
  home: string,
  admitted: AdmittedMcpOAuthServer | undefined,
  relay: OpenCodeNativeMcpRelayEndpoint | undefined,
  direct: boolean,
): Readonly<Record<string, unknown>> {
  const transport = server.transport;
  if (relay !== undefined) return relayedConfig(relay, direct);
  if (transport.kind === "remote")
    return {
      type: "remote",
      pool: MCP_SERVER_POOL,
      url: transport.url,
      oauth: remoteOAuthConfig(admitted),
    };
  const environment = Object.entries(transport.environment).map(
    ([name, value]) => `${name}=${value}`,
  );
  return {
    type: "local",
    pool: MCP_SERVER_POOL,
    command: [
      ENV_EXECUTABLE,
      "-i",
      `PATH=${OPENCODE_NATIVE_MCP_PATH}`,
      `HOME=${home}`,
      ...environment,
      ...transport.command,
    ],
  };
}

/**
 * The configured servers whose process runs inside the native sidecar (#4698 review): local
 * servers, enabled, on a platform with the environment-scrubbing launcher, and only when the host
 * does not run them itself behind Keiko's relay. Only these lend the sidecar an executable root.
 */
export function sidecarExecutedMcpServers(input: {
  readonly hostManaged: boolean;
  readonly servers: readonly McpServerDefinition[];
  readonly platform?: NodeJS.Platform | undefined;
}): readonly McpServerDefinition[] {
  if (input.hostManaged) return [];
  if (!ENV_SCRUBBING_LAUNCHER_PLATFORMS.has(input.platform ?? process.platform)) return [];
  return input.servers.filter((server) => server.enabled && server.transport.kind === "local");
}

function localServerCount(servers: readonly McpServerDefinition[]): number {
  return servers.filter((server) => server.transport.kind === "local").length;
}

/** Which local servers a run leaves out, with their tools and grants. */
function localServerRefusal(
  input: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly sandboxed?: boolean | undefined;
  },
  relays: ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint>,
): (server: McpServerDefinition) => boolean {
  const platform = input.platform ?? process.platform;
  const launcher = ENV_SCRUBBING_LAUNCHER_PLATFORMS.has(platform);
  return (server) => {
    if (server.transport.kind !== "local") return false;
    const relayed = relays.has(server.name);
    if (input.sandboxed === true) return !(platform === "win32" && relayed);
    return !launcher && !relayed;
  };
}

function grantedOAuthServers(
  admitted: readonly McpServerDefinition[],
  relays: ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint>,
  validations: ReadonlyMap<string, McpOAuthIssuerValidation>,
): ReadonlyMap<string, AdmittedMcpOAuthServer> {
  return new Map(
    admitted.flatMap((server) => {
      const entry = relays.has(server.name) ? undefined : oauthServer(server, validations);
      return entry === undefined ? [] : [[server.name, entry] as const];
    }),
  );
}

/** The binding and the policy grants for one native run, from the operator's registry. */
export function openCodeNativeMcpAdmission(input: {
  readonly managed?: boolean | undefined;
  readonly servers: readonly McpServerDefinition[];
  readonly mode: string | undefined;
  readonly home: string;
  /** The issuer validations of the remote servers with OAuth (#3903 AC3); absent, none validated. */
  readonly validations?: ReadonlyMap<string, McpOAuthIssuerValidation> | undefined;
  /** The relays bound for the remote servers with credential headers; absent, none is bound. */
  readonly relays?: ReadonlyMap<string, OpenCodeNativeMcpRelayEndpoint> | undefined;
  /**
   * Managed servers the human chose for this run (a Jira Pod, owner decision 2026-10-30): the
   * choice is the grant of their read tools. Absent, no server is granted anything.
   */
  readonly grantedServers?: ReadonlySet<string> | undefined;
  /** Only the definition bound by this run's owner can use direct Ask Human receipts. */
  readonly askHumanServer?: McpServerDefinition | undefined;
  /** The platform the runtime is launched on; absent, this process's. */
  readonly platform?: NodeJS.Platform | undefined;
  /**
   * A sandboxed run: a local server is a process outside the sandbox, so none is admitted, except on
   * Windows one behind Keiko's relay (ADR-0043 D21).
   */
  readonly sandboxed?: boolean | undefined;
}): OpenCodeNativeMcpAdmission {
  const validations = input.validations ?? new Map<string, McpOAuthIssuerValidation>();
  const relays = input.relays ?? new Map<string, OpenCodeNativeMcpRelayEndpoint>();
  const refusesLocal = localServerRefusal(input, relays);
  const base =
    input.managed === true
      ? input.servers.filter((server) => relays.has(server.name))
      : input.servers;
  const refusedLocalServerCount = base.filter(
    (server) => server.enabled && refusesLocal(server),
  ).length;
  const candidates = base.filter((server) => !refusesLocal(server));
  const admitted = admittedServers(candidates, input.mode, validations, relays, input.managed);
  const oauth = grantedOAuthServers(admitted, relays, validations);
  return {
    config: {
      servers: Object.fromEntries(
        admitted.map((server) => [
          server.name,
          serverConfig(
            server,
            input.home,
            oauth.get(server.name),
            relays.get(server.name),
            input.managed === true && server === input.askHumanServer,
          ),
        ]),
      ),
    },
    oauth,
    refusedLocalServerCount,
    unsandboxedLocalServerCount: input.sandboxed === true ? localServerCount(admitted) : 0,
    grants: nativeGrants(
      admitted,
      input.managed === true ? new Set(relays.keys()) : new Set(),
      input.grantedServers ?? new Set(),
    ),
  };
}

function nativeGrants(
  servers: readonly McpServerDefinition[],
  managedNames: ReadonlySet<string>,
  grantedNames: ReadonlySet<string>,
): OpenCodeNativeMcpGrants {
  const actions = new Map<
    string,
    OpenCodeNativeMcpGrants["actions"] extends ReadonlyMap<string, infer Grant> ? Grant : never
  >();
  for (const server of servers) {
    const managed = managedNames.has(server.name);
    for (const [toolName, risk] of Object.entries(server.tools)) {
      const grant = { risk, remote: server.transport.kind === "remote" };
      actions.set(
        mcpToolAction(server.name, toolName),
        managed
          ? {
              ...grant,
              remote: true,
              managed: true,
              ...(risk === "read" && grantedNames.has(server.name) ? { runGrantedRead: true } : {}),
              ...(risk === "write"
                ? {
                    mutation: {
                      serverName: server.name,
                      toolName,
                      configurationDigest: sha256Hex(canonicalise(server)),
                    },
                  }
                : {}),
            }
          : grant,
      );
    }
  }
  return { actions, servers: nativeServers(servers, managedNames, grantedNames) };
}

function nativeServers(
  servers: readonly McpServerDefinition[],
  managedNames: ReadonlySet<string>,
  grantedNames: ReadonlySet<string>,
): OpenCodeNativeMcpGrants["servers"] {
  return new Map(
    servers.map((server) => [
      server.name,
      managedNames.has(server.name)
        ? {
            remote: true,
            managed: true,
            // The same grant that lets the run read through this server's read tools (#4359).
            ...(grantedNames.has(server.name) ? { runGrantedRead: true } : {}),
          }
        : { remote: server.transport.kind === "remote" },
    ]),
  );
}

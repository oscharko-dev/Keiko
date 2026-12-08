import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, renameSync, statSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { resolveRuntimeStateDir } from "@oscharko-dev/keiko-activity-log";
import {
  gatewayTrustedCaCertificates,
  gatewayTrustsAddedCaCertificates,
} from "@oscharko-dev/keiko-model-gateway/internal/http";
import {
  classifyWorkspaceRemoteHost,
  createGitConnectorCheckoutRunner,
  createGitConnectorCloneRunner,
  isHostedGitHubHostname,
  type GitConnectorTransport,
  type GitProcessOptions,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { UNKNOWN_CORRELATION_ID } from "./correlation.js";
import type { UiHandlerDeps } from "./deps.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "./diagnostics-log.js";
import { inspectGitHubWorkspaceRemote } from "./github/workspaceBinding.js";
import { currentGatewayEgressConfig } from "./redaction-secrets.js";

/**
 * How one clone authenticates. A repository inside a verified GitHub Pod is cloned with that
 * connection's credential through the one-use channel (never argv, URL or environment). Any other
 * address keeps the machine's Git credentials, except that github.com, *.ghe.com and the origins of
 * the person's GitHub connections never fall back to the machine's helpers (the same rule as sync).
 * This is deliberate, also when the person has no GitHub connection at all: Pods are the one place
 * a GitHub connection is configured, so a private GitHub repository without a connection needs a
 * GitHub Pod, and the clone ends with GIT_CLONE_PRIVATE_NEEDS_POD naming Knowledge Pods.
 */
export type CloneCredentialPlan =
  | {
      readonly kind: "connection";
      /** The exact address the credential is bound to; the clone must use it. */
      readonly repositoryUrl: string;
      /** The isolated transfer: it carries the credential and checks nothing out. */
      readonly runner: (
        observe: (runner: GitProcessRunner) => GitProcessRunner,
      ) => GitProcessRunner;
      /** The checkout of the transferred files: the person's configuration, no credential. */
      readonly checkoutRunner: (
        observe: (runner: GitProcessRunner) => GitProcessRunner,
      ) => GitProcessRunner;
    }
  | {
      readonly kind: "machine";
      readonly githubCredentialWebUrls: GitProcessOptions["githubCredentialWebUrls"];
      /** The host is GitHub or one of the person's connection hosts: a private repository needs a Pod. */
      readonly connectionHost: boolean;
      /** More than one Pod holds the repository, so no connection was chosen (never a guess). */
      readonly podAmbiguous?: true;
      /** A Pod holds the repository but is no longer current (its connection or generation moved). */
      readonly podOutdated?: true;
    }
  | { readonly kind: "unavailable" };

export interface CloneCredentialScope {
  readonly signal: AbortSignal;
  readonly correlationId: string;
}

function connectionHost(repositoryUrl: string, webUrls: readonly string[]): boolean {
  const host = classifyWorkspaceRemoteHost(repositoryUrl);
  if (host.kind !== "host") return false;
  if (isHostedGitHubHostname(host.hostname)) return true;
  return webUrls.some((webUrl) => {
    const known = classifyWorkspaceRemoteHost(webUrl);
    return known.kind === "host" && known.hostname === host.hostname;
  });
}

function unboundState(inspection: {
  readonly reason: string;
  readonly outdated?: true;
}): "ambiguous" | "outdated" | "none" {
  if (inspection.reason === "ambiguous") return "ambiguous";
  return inspection.outdated === true ? "outdated" : "none";
}

function machinePlan(
  deps: UiHandlerDeps,
  repositoryUrl: string,
  scope: CloneCredentialScope,
  podState: "ambiguous" | "outdated" | "none",
): CloneCredentialPlan {
  const read = deps.githubConnections?.listNativeSyncWebUrls;
  const webUrls = read === undefined ? [] : read(scope.correlationId);
  // Unreadable connection metadata fails the run closed inside the runner (null), never open.
  return {
    kind: "machine",
    githubCredentialWebUrls: webUrls ?? null,
    connectionHost: connectionHost(repositoryUrl, webUrls ?? []),
    ...(podState === "ambiguous" ? { podAmbiguous: true as const } : {}),
    ...(podState === "outdated" ? { podOutdated: true as const } : {}),
  };
}

const GIT_TRUST_DIRECTORY = "git-trust";

/**
 * Git's `http.sslCAInfo` REPLACES Git's own roots, while Keiko's gateway ADDS its bundle to Node's.
 * So the file handed to Git holds the same combined list the gateway trusts, named by the SHA-256
 * of its content (concurrent clones write the same bytes to the same name), written atomically
 * with owner-only access and reused when present. Returns undefined when it cannot be written.
 */
function writeCombinedCaFile(
  stateDir: string,
  caBundlePath: string | undefined,
  report: TransportReport,
): string | undefined {
  try {
    const pem = gatewayTrustedCaCertificates(caBundlePath).join("\n");
    const digest = createHash("sha256").update(pem).digest("hex");
    const directory = join(stateDir, GIT_TRUST_DIRECTORY);
    const target = join(directory, `ca-${digest}.pem`);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (statSync(target, { throwIfNoEntry: false })?.isFile() === true) return target;
    const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      writeFileSync(temporary, `${pem}\n`, { mode: 0o600, flag: "wx" });
      renameSync(temporary, target);
    } catch (error) {
      rmSync(temporary, { force: true });
      throw error;
    }
    return target;
  } catch (error) {
    // Recorded, never silent: the transfer then refuses closed (an unusable CA path), and this line
    // names why under the transfer's correlation id.
    emitServerDiagnostic(
      report.diagnostics,
      serverDiagnosticFromError({
        correlationId: report.correlationId,
        operation: "git.transport.ca-bundle",
        source: "git-clone-credential",
        error,
        summary: "server-operation-failed",
        redact: () => "server-operation-failed",
      }),
    );
    return undefined;
  }
}

/** Where a transport that cannot be prepared is recorded: the server's diagnostics, correlated. */
interface TransportReport {
  readonly diagnostics: UiHandlerDeps["diagnostics"];
  readonly correlationId: string;
}

/**
 * The governed proxy and CA for a connected transfer (ADR-0038, ADR-0128), read from the same
 * egress configuration Keiko's GitHub API calls use. Returns undefined when none is configured. A
 * CA bundle that cannot be turned into a Git-readable file yields an empty (unusable) path, which
 * the Git runner refuses closed: the transfer never runs bare past a configured trust root.
 */
export function gitConnectorTransport(
  deps: Partial<Pick<UiHandlerDeps, "config" | "gatewayConfig" | "egress" | "env" | "diagnostics">>,
  correlationId: string = UNKNOWN_CORRELATION_ID,
  target?: string,
): GitConnectorTransport | undefined {
  const { env } = deps;
  // Every production caller knows its environment; a narrow test seam that does not has none.
  if (env === undefined) return undefined;
  const egress = currentGatewayEgressConfig({
    config: deps.config,
    gatewayConfig: deps.gatewayConfig,
    egress: deps.egress,
    env,
  });
  if (egress === undefined) return undefined;
  return transportOf(
    egress,
    resolveRuntimeStateDir(env),
    { diagnostics: deps.diagnostics, correlationId },
    target,
  );
}

function transportOf(
  egress: NonNullable<ReturnType<typeof currentGatewayEgressConfig>>,
  stateDir: string,
  report: TransportReport,
  target: string | undefined,
): GitConnectorTransport | undefined {
  const { noProxy, caBundlePath } = egress;
  // Git's target is always HTTPS, and the gateway sends an HTTPS target through the HTTPS proxy, or
  // through the HTTP proxy when only that one is configured.
  const httpsProxy = egress.httpsProxy ?? egress.httpProxy;
  // Git trusts what the gateway trusts: a configured bundle, and the authorities
  // `NODE_EXTRA_CA_CERTS` added, which Git would not read by itself.
  const ca = gatewayTrustsAddedCaCertificates(caBundlePath)
    ? (writeCombinedCaFile(stateDir, caBundlePath, report) ?? "")
    : undefined;
  if (httpsProxy === undefined && ca === undefined) return undefined;
  return {
    ...(httpsProxy === undefined ? {} : { httpsProxy }),
    ...(ca === undefined ? {} : { caBundlePath: ca }),
    ...bypassFields(noProxy, target),
  };
}

// The bypass list and the address the transfer talks to: a `host:port` NO_PROXY rule survives only
// for this target.
function bypassFields(
  noProxy: readonly string[] | undefined,
  target: string | undefined,
): Pick<GitConnectorTransport, "noProxy" | "target"> {
  return {
    ...(noProxy === undefined || noProxy.length === 0 ? {} : { noProxy }),
    ...(target === undefined ? {} : { target }),
  };
}

export function planCloneCredential(
  deps: UiHandlerDeps,
  repositoryUrl: string,
  scope: CloneCredentialScope,
): CloneCredentialPlan {
  const inspection = inspectGitHubWorkspaceRemote(deps, repositoryUrl);
  if (inspection.kind !== "bound")
    return machinePlan(deps, repositoryUrl, scope, unboundState(inspection));
  const { binding } = inspection;
  const current = (): boolean => !scope.signal.aborted && binding.current();
  const credential = deps.githubConnections?.prepareFetchCredential?.(binding, {
    signal: scope.signal,
    current,
    correlationId: scope.correlationId,
  });
  if (credential === undefined) return { kind: "unavailable" };
  const { owner, name } = binding.repository;
  const spawn = credential.wrapSpawn(nodeSpawnFn);
  const transport = gitConnectorTransport(deps, scope.correlationId, binding.endpoints.webUrl);
  return {
    kind: "connection",
    repositoryUrl: `${binding.endpoints.webUrl}/${owner}/${name}.git`,
    checkoutRunner: (observe) => observe(createGitConnectorCheckoutRunner()),
    runner: (observe) =>
      observe(
        createGitConnectorCloneRunner(
          credential.configArgs,
          (command, args, cwd, environment) => {
            const env: Record<string, string> = {};
            for (const [key, value] of Object.entries(environment)) {
              if (value !== undefined) env[key] = value;
            }
            return spawn(command, args, {
              cwd,
              env,
              shell: false,
              windowsHide: true,
              detached: false,
            });
          },
          transport,
        ),
      ),
  };
}

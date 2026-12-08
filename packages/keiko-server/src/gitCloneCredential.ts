import {
  classifyWorkspaceRemoteHost,
  createGitConnectorCheckoutRunner,
  createGitConnectorCloneRunner,
  isHostedGitHubHostname,
  type GitProcessOptions,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import type { UiHandlerDeps } from "./deps.js";
import { inspectGitHubWorkspaceRemote } from "./github/workspaceBinding.js";

/**
 * How one clone authenticates. A repository inside a verified GitHub Pod is cloned with that
 * connection's credential through the one-use channel (never argv, URL or environment). Any other
 * address keeps the machine's Git credentials, except that the origins of the person's GitHub
 * connections never fall back to the machine's helpers (the same rule as sync).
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
  return {
    kind: "connection",
    repositoryUrl: `${binding.endpoints.webUrl}/${owner}/${name}.git`,
    checkoutRunner: (observe) => observe(createGitConnectorCheckoutRunner()),
    runner: (observe) =>
      observe(
        createGitConnectorCloneRunner(credential.configArgs, (command, args, cwd, environment) => {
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
        }),
      ),
  };
}

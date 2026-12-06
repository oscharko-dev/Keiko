import { githubRepositorySlug } from "@oscharko-dev/keiko-connectors/github-provider";
import {
  readGitPushRemoteUrls,
  type GitConnectedPushPreparation,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import {
  inspectGitHubWorkspaceRemote,
  type GitHubWorkspaceBinding,
} from "../github/workspaceBinding.js";
import { githubWorkspaceRepository } from "../github/workspaceRemote.js";
import { logCommandTermination, processServerLogSink } from "../process-log-sink.js";

type Deps = Parameters<typeof inspectGitHubWorkspaceRemote>[0] & {
  readonly env?: UiHandlerDeps["env"];
  readonly activityLog?: UiHandlerDeps["activityLog"];
  readonly githubConnections?:
    Pick<NonNullable<UiHandlerDeps["githubConnections"]>, "preparePushCredential"> | undefined;
};

interface Options {
  readonly workspace: WorkspaceInfo;
  readonly correlationId?: string | undefined;
  readonly expectedRemoteUrl?: string | undefined;
  readonly current?: (() => boolean) | undefined;
}

type Preparation = Awaited<ReturnType<GitConnectedPushPreparation>>;
const REFUSED = { kind: "refused" } as const;
const UNCONNECTED = { kind: "unconnected" } as const;

function isHostedGitHub(remote: string): boolean {
  if (!URL.canParse(remote)) return remote.startsWith("git@github.com:");
  const { hostname } = new URL(remote);
  return hostname === "github.com" || hostname.endsWith(".ghe.com");
}

function sameExpectedTarget(
  binding: GitHubWorkspaceBinding,
  expected: string | undefined,
): boolean {
  if (expected === undefined) return true;
  const { owner, name } = binding.repository;
  const expectedRepo = githubWorkspaceRepository(expected, binding.endpoints.webUrl);
  return githubRepositorySlug(expectedRepo) === githubRepositorySlug(`${owner}/${name}`);
}

function prepareCredential(
  deps: Deps,
  options: Options,
  binding: GitHubWorkspaceBinding,
  remote: string,
  signal: AbortSignal,
): Preparation {
  if (!sameExpectedTarget(binding, options.expectedRemoteUrl)) return REFUSED;
  const current = (): boolean =>
    !signal.aborted && binding.current() && options.current?.() !== false;
  if (!current()) return REFUSED;
  if (!/^https:\/\//iu.test(remote)) {
    return {
      kind: "connected",
      remoteUrl: remote,
      credential: { configArgs: [], pinnedEnv: {} },
      current,
    };
  }
  const credential = deps.githubConnections?.preparePushCredential?.(binding, {
    signal,
    current,
    correlationId: options.correlationId ?? UNKNOWN_CORRELATION_ID,
  });
  if (credential === undefined) return REFUSED;
  const { owner, name } = binding.repository;
  return {
    kind: "connected",
    remoteUrl: `${binding.endpoints.webUrl}/${owner}/${name}.git`,
    credential: { ...credential, pinnedEnv: {} },
    current,
  };
}

/** Match the exact configured push destination without exposing a credential to local Git callers. */
export function createGitHubPushPreparation(
  deps: Deps,
  options: Options,
): GitConnectedPushPreparation {
  return async (remoteAlias, signal): Promise<Preparation> => {
    const remotes = await readGitPushRemoteUrls(
      {
        workspace: options.workspace,
        processEnv: deps.env,
        signal,
        onTerminated: (evidence): void => {
          logCommandTermination(
            deps.activityLog ?? processServerLogSink(),
            options.correlationId ?? UNKNOWN_CORRELATION_ID,
            evidence,
          );
        },
      },
      remoteAlias,
    );
    const remote = remotes[0];
    if (remote === undefined) return REFUSED;
    const targets = remotes.map((url) => ({ url, ...inspectGitHubWorkspaceRemote(deps, url) }));
    if (!targets.some(({ url, connectedHost }) => connectedHost || isHostedGitHub(url)))
      return options.expectedRemoteUrl === undefined ? UNCONNECTED : REFUSED;
    const binding = targets[0]?.binding;
    if (remotes.length !== 1 || binding === undefined) return REFUSED;
    return prepareCredential(deps, options, binding, remote, signal);
  };
}

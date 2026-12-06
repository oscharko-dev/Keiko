import { githubRepositorySlug } from "@oscharko-dev/keiko-connectors/github-provider";

const WEB_REMOTE = /^(https|git):\/\/([^/?#@\s\\]+)(\/[^?#\s\\]+)$/iu;
const SSH_REMOTE = /^ssh:\/\/git@([^/?#@\s\\]+)(\/[^?#\s\\]+)$/iu;
const SCP_REMOTE = /^git@([a-z0-9.-]+):([^/][^?#\s\\]*)$/iu;
const SCP_HOST = /^(?:[^@/:\s]+@)?([a-z0-9.-]+):/iu;

interface RemoteTarget {
  readonly transport: "https" | "git" | "ssh";
  readonly authority: string;
  readonly path: string;
}

function sshTarget(remote: string): RemoteTarget | undefined {
  const [, sshHost, sshPath] = SSH_REMOTE.exec(remote) ?? [];
  if (sshHost && sshPath) return { transport: "ssh", authority: sshHost, path: sshPath };
  const [, scpHost, scpPath] = SCP_REMOTE.exec(remote) ?? [];
  if (scpHost && scpPath) {
    return { transport: "ssh", authority: scpHost, path: `/${scpPath}` };
  }
  return undefined;
}

function remoteTarget(remote: string): RemoteTarget | undefined {
  const [, scheme, authority, path] = WEB_REMOTE.exec(remote) ?? [];
  const transport = scheme?.toLowerCase();
  if ((transport === "https" || transport === "git") && authority && path) {
    return { transport, authority, path };
  }
  return sshTarget(remote);
}

/** Host classification also covers malformed operands so they cannot fall back to generic Git. */
export function githubRemoteHostname(remote: string): string | undefined {
  const parsed = URL.parse(remote);
  if (parsed?.hostname) return parsed.hostname.toLowerCase();
  return SCP_HOST.exec(remote)?.[1]?.toLowerCase();
}

function matchesInstance(target: RemoteTarget, instance: URL): boolean {
  const authority = target.authority.toLowerCase();
  if (target.transport === "https") {
    return (
      authority === instance.host || (instance.port === "" && authority === `${instance.host}:443`)
    );
  }
  const defaultPort = target.transport === "ssh" ? 22 : 9418;
  return (
    authority === instance.hostname || authority === `${instance.hostname}:${String(defaultPort)}`
  );
}

/** Match the local clone's remote to an already verified GitHub web root. */
export function githubWorkspaceRepository(
  remote: string,
  instanceWebUrl: string,
): string | undefined {
  const target = remoteTarget(remote);
  if (target === undefined) return undefined;
  const instance = new URL(instanceWebUrl);
  if (!matchesInstance(target, instance)) return undefined;
  const prefix = instance.pathname === "/" ? "/" : `${instance.pathname}/`;
  if (!target.path.startsWith(prefix)) return undefined;
  const slug = target.path
    .slice(prefix.length)
    .replace(/\/$/u, "")
    .replace(/\.git$/u, "");
  return githubRepositorySlug(slug) === undefined ? undefined : slug;
}

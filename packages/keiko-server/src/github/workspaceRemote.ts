import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { githubRepositorySlug } from "@oscharko-dev/keiko-connectors/github-provider";

const WEB_REMOTE = /^(https|git):\/\/([^/?#@\s\\]+)(\/[^?#\s\\]+)$/iu;
const SSH_REMOTE = /^ssh:\/\/git@([^/?#@\s\\]+)(\/[^?#\s\\]+)$/iu;
const SCP_REMOTE = /^git@([a-z0-9_.-]+):([^/][^?#\s\\]*)$/iu;
const SCP_HOST = /^(?:[^@/:?\s\\]+@)?(\[[^\]\s]+\]|[^/:@?#\s\\]+):/u;
const WINDOWS_PATH = /^[a-z]:[\\/]/iu;
const EXTERNAL_TRANSPORT = /^[a-z][a-z0-9+.-]*::/iu;
const DNS_LABEL = /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/u;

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

export type WorkspaceRemoteHost =
  | { readonly kind: "host"; readonly hostname: string }
  | { readonly kind: "local" | "unrecognized" };

function classifyHostname(value: string): WorkspaceRemoteHost {
  const ascii = domainToASCII(value);
  let end = ascii.length;
  while (end > 0 && ascii[end - 1] === ".") end -= 1;
  const hostname = ascii.slice(0, end).toLowerCase();
  const valid = hostname.startsWith("[")
    ? hostname.endsWith("]") && isIP(hostname.slice(1, -1)) === 6
    : hostname.length <= 253 && hostname.split(".").every((label) => DNS_LABEL.test(label));
  return valid ? { kind: "host", hostname } : { kind: "unrecognized" };
}

/** Resolve DNS aliases for fallback classification. Repository admission uses the raw remote. */
export function classifyWorkspaceRemoteHost(remote: string): WorkspaceRemoteHost {
  if (WINDOWS_PATH.test(remote)) return { kind: "local" };
  const parsed = URL.parse(remote);
  if (parsed?.protocol === "file:") return { kind: "local" };
  if (parsed?.hostname) return classifyHostname(parsed.hostname);
  return classifyScpOrLocalRemote(remote);
}

function classifyScpOrLocalRemote(remote: string): WorkspaceRemoteHost {
  if (remote.includes("://") || EXTERNAL_TRANSPORT.test(remote) || remote.trim() === "")
    return { kind: "unrecognized" };
  const scp = SCP_HOST.exec(remote)?.[1];
  if (scp !== undefined) return classifyHostname(scp);
  return remote.includes(":") ? { kind: "unrecognized" } : { kind: "local" };
}

export function isHostedGitHubHostname(hostname: string): boolean {
  return (
    hostname === "github.com" ||
    hostname.endsWith(".github.com") ||
    hostname === "ghe.com" ||
    hostname.endsWith(".ghe.com")
  );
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

// ADR-0043 D17: the dependency install is the one verification command that keeps host network,
// and npm offers no destination allowlist of its own. This module is that allowlist. The install is
// pointed at a loopback proxy that tunnels a CONNECT to the approved registry's own host and port
// and refuses every other destination: another host or port, an IP literal, a plain-HTTP request.
// Some sources never reach it: git would not use npm's proxy, and a tarball file or a folder needs
// no network at all. npm is told to refuse those itself (`registryEgressEnv`). What flows through
// a tunnel is npm's TLS session with the registry, verified by npm against the registry's
// certificate; the proxy only decides where a connection may go.
//
// #4673 M-5: the proxy listens on loopback, which a native run's shell reaches too, so a CONNECT
// must carry this install's random credential. npm reads it from an owner-only user configuration
// (`writeRegistryEgressUserconfig`), never from its environment or arguments, which every process
// of the same OS user can read; a native run is denied every `.npmrc` by name.
import { randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { unwiredSecurityLogSink, type SecurityLogSink } from "@oscharko-dev/keiko-security";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";

// npm opens at most `maxsockets` (15) connections per origin; the ceiling leaves room for that and
// refuses a flood rather than queueing it.
const MAX_PROXY_CONNECTIONS = 64;
// An upstream that does not answer, or a tunnel that falls silent, is closed instead of held for
// the rest of the install's wall time.
const UPSTREAM_CONNECT_TIMEOUT_MS = 30_000;
const TUNNEL_IDLE_TIMEOUT_MS = 60_000;
const REFUSED_RESPONSE = "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const UPSTREAM_FAILED_RESPONSE =
  "HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
const ESTABLISHED_RESPONSE = "HTTP/1.1 200 Connection Established\r\n\r\n";

/** How the install used the proxy: tunnels opened to the registry, requests refused. */
export interface RegistryEgressCounts {
  readonly allowed: number;
  readonly refused: number;
}

export interface RegistryEgressProxy {
  // `http://127.0.0.1:<port>`, credential-free; npm's `proxy` adds the credential to it.
  readonly url: string;
  // The install's proxy credential, required on every CONNECT.
  readonly credential: string;
  readonly counts: () => RegistryEgressCounts;
  /**
   * Requests refused because they carried no credential of this install: another local process,
   * not the install. They never count as the install's refused egress (#4673).
   */
  readonly unauthenticated: () => number;
  // The code of a server-level fault (for example EMFILE on accept) that closed the proxy while the
  // install ran, or undefined. The install then fails: its egress was cut, not confined.
  readonly fault: () => string | undefined;
  // Closes the listener and every live tunnel.
  readonly close: () => Promise<void>;
}

export interface RegistryEgressOptions {
  // The approved registry, a credential-free https URL; its host and port are the one destination.
  readonly registry: string;
  // Opens the upstream connection of an approved tunnel. Tests inject it so no test ever reaches
  // the real registry.
  readonly connectUpstream?: ((host: string, port: number) => Socket) | undefined;
  // Tests only: observe the listening server, for instance to inject a server-level fault.
  readonly inspectServer?: ((server: Server) => void) | undefined;
}

/**
 * The npm configuration that routes every fetch of the install through the proxy and has npm
 * refuse what the proxy cannot see: an empty `noproxy` lets no destination bypass the proxy, and
 * the registry is pinned to the approved one. `allow-git=none` refuses a Git dependency before git
 * runs, `allow-remote=none` a URL before it is fetched, and `allow-file=none` a tarball file.
 * `allow-directory=root` refuses a folder that any package but the root and the workspace's
 * members names: `none` would refuse the links npm makes for the members themselves, and the
 * folders the root and member manifests name are refused before npm runs (dependencies.ts). npm
 * 11.14.0 added the file, folder and URL gates and 11.15.0 stopped `allow-remote=none` blocking
 * registry tarballs (npm/cli#9347); Keiko requires npm 11.16.0 or later.
 */
export function registryEgressEnv(
  userconfig: string,
  registry: string,
): Readonly<Record<string, string>> {
  return {
    // The proxy, with its credential, comes from this file only (`writeRegistryEgressUserconfig`).
    npm_config_userconfig: userconfig,
    npm_config_noproxy: "",
    npm_config_allow_git: "none",
    npm_config_allow_remote: "none",
    npm_config_allow_file: "none",
    npm_config_allow_directory: "root",
    npm_config_registry: registry,
  };
}

const PROXY_USER = "keiko";

/** The proxy URL with this install's credential, as npm's `proxy` and `https-proxy` name it. */
export function authenticatedProxyUrl(
  proxy: Pick<RegistryEgressProxy, "url" | "credential">,
): string {
  const url = new URL(proxy.url);
  url.username = PROXY_USER;
  url.password = proxy.credential;
  return url.href;
}

/** Where the user configuration's owner-only custody is established. */
export interface RegistryEgressUserconfigOptions {
  /** The host platform; Windows ignores POSIX modes, so its folder gets an owner-private DACL. */
  readonly platform?: NodeJS.Platform | undefined;
  /** Where Windows' DACL tool reports a refusal. */
  readonly securityLogSink?: SecurityLogSink | undefined;
  /** Test seam: Keiko's owner-private DACL primitive. */
  readonly protectDirectory?: typeof protectWindowsOwnerPrivateFile | undefined;
  /** Test seam: removes the folder of a user configuration that could not be written. */
  readonly removeDirectory?: ((directory: string) => void) | undefined;
}

/**
 * Writes the install's npm user configuration, owner-only, in a fresh owner-only folder under
 * `parent` (the install's execution root, the only place its step may read), and returns its path.
 * On Windows the folder gets Keiko's owner-private DACL, inherited by the file, before the
 * credential is written; a folder whose protection or write fails is removed and the failure kept.
 */
export function writeRegistryEgressUserconfig(
  parent: string,
  proxy: Pick<RegistryEgressProxy, "url" | "credential">,
  options: RegistryEgressUserconfigOptions = {},
): string {
  const directory = mkdtempSync(join(parent, ".keiko-npm-"));
  const userconfig = join(directory, ".npmrc");
  try {
    if ((options.platform ?? process.platform) === "win32") {
      (options.protectDirectory ?? protectWindowsOwnerPrivateFile)(directory, {
        inheritToChildren: true,
        securityLogSink: options.securityLogSink ?? unwiredSecurityLogSink(),
      });
    }
    assertPlainDirectory(directory);
    const url = authenticatedProxyUrl(proxy);
    writeFileSync(userconfig, `proxy=${url}\nhttps-proxy=${url}\n`, { mode: 0o600, flag: "wx" });
    // Checked again after the write: a swap between the check and the write fails closed, so npm
    // never runs on a credential that went elsewhere. A process of the same OS user can still race
    // both checks; the folder's owner-private DACL keeps every other account out of it.
    assertPlainDirectory(directory);
  } catch (error) {
    removeUnwrittenUserconfig(directory, error, options.removeDirectory ?? removeFolder);
    throw error;
  }
  return userconfig;
}

function removeFolder(directory: string): void {
  rmSync(directory, { recursive: true, force: true });
}

// The folder the credential goes into must still be the one `mkdtemp` made: a link or junction put
// in its place would carry the credential (and, on Windows, the DACL change) somewhere else.
function assertPlainDirectory(directory: string): void {
  const entry = lstatSync(directory);
  if (entry.isSymbolicLink() || !entry.isDirectory()) {
    throw new Error("registry-egress-userconfig-folder-replaced");
  }
}

// Removes the folder of a user configuration that could not be written; a removal that fails too is
// thrown beside the write's failure, never in its place.
function removeUnwrittenUserconfig(
  directory: string,
  error: unknown,
  remove: (directory: string) => void,
): void {
  try {
    remove(directory);
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], "registry-egress-userconfig-cleanup-failed", {
      cause: cleanupError,
    });
  }
}

function proxyAuthorized(request: IncomingMessage, expected: Buffer): boolean {
  const presented = Buffer.from(request.headers["proxy-authorization"] ?? "", "utf8");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

interface Destination {
  readonly host: string;
  readonly port: number;
  readonly authority: string;
}

function approvedDestination(registry: string): Destination {
  const url = new URL(registry);
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") {
    throw new TypeError("the approved registry must be a credential-free https URL");
  }
  const port = url.port === "" ? 443 : Number(url.port);
  const host = url.hostname.toLowerCase();
  return { host, port, authority: `${host}:${String(port)}` };
}

interface ProxyState {
  allowed: number;
  refused: number;
  unauthenticated: number;
  fault?: string;
  readonly sockets: Set<Socket>;
}

// Every socket the proxy holds is closed with it, and none can raise an unhandled 'error': a peer
// that resets mid-response must end its own connection, never the server that hosts the proxy.
function track(state: ProxyState, socket: Socket): void {
  state.sockets.add(socket);
  socket.on("error", () => {
    socket.destroy();
  });
  socket.once("close", () => {
    state.sockets.delete(socket);
  });
}

function refuse(state: ProxyState, client: Socket, authenticated: boolean): void {
  if (authenticated) state.refused += 1;
  else state.unauthenticated += 1;
  client.end(REFUSED_RESPONSE, () => {
    client.destroy();
  });
}

// Relays both directions once the upstream answers. Either side closing, failing or falling silent
// tears the tunnel down; a failure before the upstream answered is reported to npm as a 502.
function tunnel(state: ProxyState, client: Socket, head: Buffer, upstream: Socket): void {
  let established = false;
  let closed = false;
  const teardown = (): void => {
    if (closed) return;
    closed = true;
    upstream.destroy();
    if (established || client.destroyed) {
      client.destroy();
      return;
    }
    client.end(UPSTREAM_FAILED_RESPONSE, () => {
      client.destroy();
    });
  };
  track(state, upstream);
  upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS);
  upstream.once("connect", () => {
    established = true;
    upstream.setTimeout(TUNNEL_IDLE_TIMEOUT_MS);
    client.setTimeout(TUNNEL_IDLE_TIMEOUT_MS);
    client.write(ESTABLISHED_RESPONSE);
    if (head.length > 0) upstream.write(head);
    upstream.pipe(client);
    client.pipe(upstream);
  });
  for (const socket of [client, upstream]) {
    socket.on("error", teardown);
    socket.once("close", teardown);
    socket.once("timeout", teardown);
  }
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("the registry egress proxy has no TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeProxy(server: Server, state: ProxyState): Promise<void> {
  return new Promise((resolve) => {
    for (const socket of state.sockets) socket.destroy();
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

export async function startRegistryEgressProxy(
  options: RegistryEgressOptions,
): Promise<RegistryEgressProxy> {
  const destination = approvedDestination(options.registry);
  const connectUpstream =
    options.connectUpstream ?? ((host: string, port: number): Socket => connect({ host, port }));
  const state: ProxyState = { allowed: 0, refused: 0, unauthenticated: 0, sockets: new Set() };
  const credential = randomBytes(32).toString("hex");
  const basic = Buffer.from(`${PROXY_USER}:${credential}`).toString("base64");
  const expected = Buffer.from(`Basic ${basic}`, "utf8");
  const server = createServer((request, response) => {
    // A plain-HTTP request names its destination in the request line; none is approved. Only the
    // install's own request is the install's refused egress.
    if (proxyAuthorized(request, expected)) state.refused += 1;
    else state.unauthenticated += 1;
    response.writeHead(403, { connection: "close" }).end();
  });
  server.maxConnections = MAX_PROXY_CONNECTIONS;
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    track(state, client);
    const authenticated = proxyAuthorized(request, expected);
    if (!authenticated || (request.url ?? "").toLowerCase() !== destination.authority) {
      refuse(state, client, authenticated);
      return;
    }
    state.allowed += 1;
    tunnel(state, client, head, connectUpstream(destination.host, destination.port));
  });
  const port = await listen(server);
  // For the whole listening life, not only while listen() is pending: a server-level 'error' with no
  // listener is an uncaught exception, and one failed accept() must end this install, never the
  // process hosting it (PR #3452 review).
  server.on("error", (error: unknown) => {
    state.fault = faultCode(error);
    void closeProxy(server, state);
  });
  options.inspectServer?.(server);
  return {
    url: `http://127.0.0.1:${String(port)}`,
    credential,
    counts: () => ({ allowed: state.allowed, refused: state.refused }),
    unauthenticated: () => state.unauthenticated,
    fault: () => state.fault,
    close: () => closeProxy(server, state),
  };
}

// A body-free name for a server fault: the system error code when there is one.
function faultCode(error: unknown): string {
  const code = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
  return typeof code === "string" && code.length > 0 ? code : "server-error";
}

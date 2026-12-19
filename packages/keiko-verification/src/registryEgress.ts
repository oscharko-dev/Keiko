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
// (`writeRegistryEgressUserconfig` in registryEgressUserconfig.ts), never from its environment or
// arguments, which every process of the same OS user can read; a native run is denied every
// `.npmrc` by name.
import { randomBytes, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect, type Socket } from "node:net";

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

/**
 * The registry the install reads from (#4877): the one the person's or administrator's own npm
 * configuration names, which the composing server resolves host-side, or npm's public registry.
 * It is the install's one destination: the egress proxy tunnels only to its host and port, and a
 * lockfile entry is fetched only from its host.
 */
export interface DependencyRegistry {
  /** A credential-free http or https URL with a trailing slash. */
  readonly url: string;
  /** The credential the registry expects, resolved host-side; never from the workspace. */
  readonly credential?:
    | { readonly kind: "bearer"; readonly token: string }
    | { readonly kind: "basic"; readonly username: string; readonly password: string }
    | undefined;
  /**
   * The forward proxy (an `http://host:port` URL) Keiko reaches the registry's host through, when
   * Keiko's egress names one for it; the install's tunnels then open through it.
   */
  readonly upstreamProxy?: string | undefined;
}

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
  // The approved registry, a credential-free http or https URL; its origin is the one destination.
  readonly registry: string;
  // Opens the upstream connection of an approved tunnel. Tests inject it so no test ever reaches
  // the real registry.
  readonly connectUpstream?: ((host: string, port: number) => Socket) | undefined;
  // Forwards a plain read of an approved `http` registry: through Keiko's forward proxy when one
  // applies to the registry's host (`proxiedPlainForwarder`), directly otherwise.
  readonly forwardUpstream?: PlainForwarder | undefined;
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

function proxyAuthorized(request: IncomingMessage, expected: Buffer): boolean {
  const presented = Buffer.from(request.headers["proxy-authorization"] ?? "", "utf8");
  return presented.length === expected.length && timingSafeEqual(presented, expected);
}

interface Destination {
  readonly host: string;
  readonly port: number;
  readonly authority: string;
  /** An `https` registry is reached through a CONNECT tunnel, an `http` one by forwarded reads. */
  readonly secure: boolean;
  readonly origin: string;
}

function approvedDestination(registry: string): Destination {
  const url = new URL(registry);
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username !== "" ||
    url.password !== ""
  ) {
    throw new TypeError("the approved registry must be a credential-free http or https URL");
  }
  const secure = url.protocol === "https:";
  const defaultPort = secure ? 443 : 80;
  const port = url.port === "" ? defaultPort : Number(url.port);
  const host = url.hostname.toLowerCase();
  return { host, port, authority: `${host}:${String(port)}`, secure, origin: url.origin };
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
  upstream.once(PROXIED_UPSTREAMS.has(upstream) ? UPSTREAM_READY_EVENT : "connect", () => {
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

// A plain-HTTP request names its destination in the request line. Only a read of an approved `http`
// registry (an internal gateway without TLS) is forwarded; anything else is refused, and only the
// install's own request is the install's refused egress.
function handlePlainRequest(
  state: ProxyState,
  expected: Buffer,
  destination: Destination,
  forward: PlainForwarder | undefined,
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const authenticated = proxyAuthorized(request, expected);
  if (authenticated && isApprovedPlainRead(request, destination)) {
    state.allowed += 1;
    forwardPlainRead(state, request, response, destination, forward);
    return;
  }
  if (authenticated) state.refused += 1;
  else state.unauthenticated += 1;
  response.writeHead(403, { connection: "close" }).end();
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
    handlePlainRequest(state, expected, destination, options.forwardUpstream, request, response);
  });
  server.maxConnections = MAX_PROXY_CONNECTIONS;
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    track(state, client);
    const authenticated = proxyAuthorized(request, expected);
    if (
      !authenticated ||
      !destination.secure ||
      (request.url ?? "").toLowerCase() !== destination.authority
    ) {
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

/**
 * A direct upstream socket is ready on its own `connect`. One opened through Keiko's forward proxy
 * is ready only once the proxy answered the tunnel's CONNECT with `200`, which it announces with
 * this event; the tunnel waits for it on the sockets this set names.
 */
const UPSTREAM_READY_EVENT = "keiko-upstream-ready";
const PROXIED_UPSTREAMS = new WeakSet<Socket>();

const PROXY_ANSWER_MAX_BYTES = 16_384;

function proxyPort(proxy: URL): number {
  if (proxy.port !== "") return Number(proxy.port);
  return proxy.protocol === "https:" ? 443 : 80;
}

/**
 * The registry reached through Keiko's own forward proxy (#4877): a network that reaches packages
 * only through a corporate proxy has no direct route to the registry's host. The tunnel opens with a
 * CONNECT to the registry's host and port and is ready once the proxy answers `200`; any other
 * answer, or one larger than a header block can be, fails the tunnel, which npm sees as a `502`.
 * Only an `http://` proxy is spoken to, and never with a credential (Keiko's egress refuses one in a
 * proxy URL). What flows through is still npm's own TLS session with the registry.
 */
export function proxiedUpstreamConnector(proxyUrl: string): (host: string, port: number) => Socket {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol !== "http:" || proxy.username !== "" || proxy.password !== "")
    throw new TypeError("the upstream proxy must be a credential-free http URL");
  return (host, port) => {
    const bracketed = host.includes(":") ? `[${host}]` : host;
    const authority = `${bracketed}:${String(port)}`;
    const socket = connect({
      host: proxy.hostname.replace(/^\[|\]$/gu, ""),
      port: proxyPort(proxy),
    });
    socket.once("connect", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
    });
    let answer = Buffer.alloc(0);
    const onData = (chunk: Buffer): void => {
      answer = Buffer.concat([answer, chunk]);
      const end = answer.indexOf("\r\n\r\n");
      if (end < 0) {
        if (answer.length > PROXY_ANSWER_MAX_BYTES)
          socket.destroy(new Error("proxy-answer-too-large"));
        return;
      }
      socket.off("data", onData);
      socket.pause();
      if (!/^HTTP\/1\.[01] 200\b/u.test(answer.subarray(0, end).toString("latin1"))) {
        socket.destroy(new Error("proxy-connect-refused"));
        return;
      }
      const rest = answer.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      socket.emit(UPSTREAM_READY_EVENT);
    };
    socket.on("data", onData);
    PROXIED_UPSTREAMS.add(socket);
    return socket;
  };
}

/** The request a forwarded plain read sends upstream. */
export interface PlainReadOptions {
  readonly method: string | undefined;
  readonly headers: OutgoingHttpHeaders;
  readonly timeout: number;
}

/** Opens the upstream request of a forwarded plain read; `target` is the absolute URL. */
export type PlainForwarder = (target: URL, options: PlainReadOptions) => ClientRequest;

const PLAIN_READ_METHODS = new Set(["GET", "HEAD"]);
// Hop-by-hop and proxy headers never travel past the egress proxy.
const PLAIN_READ_DROPPED_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "connection",
  "keep-alive",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
]);

/** A read of the approved `http` registry's own origin, in absolute form, as npm sends it. */
function isApprovedPlainRead(request: IncomingMessage, destination: Destination): boolean {
  if (destination.secure || !PLAIN_READ_METHODS.has(request.method ?? "")) return false;
  const raw = request.url ?? "";
  if (!URL.canParse(raw)) return false;
  const target = new URL(raw);
  return target.origin === destination.origin && target.username === "" && target.password === "";
}

function plainReadHeaders(request: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value !== undefined && !PLAIN_READ_DROPPED_HEADERS.has(name)) headers[name] = value;
  }
  return headers;
}

const directPlainForwarder: PlainForwarder = (target, options) =>
  httpRequest({
    method: options.method,
    headers: options.headers,
    timeout: options.timeout,
    host: target.hostname.replace(/^\[|\]$/gu, ""),
    port: target.port === "" ? 80 : Number(target.port),
    path: `${target.pathname}${target.search}`,
  });

/**
 * A plain read sent through Keiko's `http://` forward proxy in absolute form (#4877), never with a
 * credential, neither the proxy's nor the registry's: a network that reaches its gateway only
 * through that proxy.
 */
export function proxiedPlainForwarder(proxyUrl: string): PlainForwarder {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol !== "http:" || proxy.username !== "" || proxy.password !== "")
    throw new TypeError("the upstream proxy must be a credential-free http URL");
  return (target, options) =>
    httpRequest({
      method: options.method,
      timeout: options.timeout,
      host: proxy.hostname.replace(/^\[|\]$/gu, ""),
      port: proxy.port === "" ? 80 : Number(proxy.port),
      path: target.href,
      headers: { ...withoutRegistryCredential(options.headers), host: target.host },
    });
}

// The registry's own credential never crosses a forward proxy in clear text: the dependency
// registry resolution already refuses that pairing, and the forwarder drops it as well.
function withoutRegistryCredential(headers: OutgoingHttpHeaders | undefined): OutgoingHttpHeaders {
  const kept: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (lower !== "authorization" && lower !== "cookie") kept[name] = value;
  }
  return kept;
}

function forwardPlainRead(
  state: ProxyState,
  request: IncomingMessage,
  response: ServerResponse,
  destination: Destination,
  forward: PlainForwarder | undefined,
): void {
  track(state, request.socket);
  const target = new URL(request.url ?? "", destination.origin);
  const upstream = (forward ?? directPlainForwarder)(target, {
    method: request.method,
    headers: { ...plainReadHeaders(request), host: target.host },
    timeout: UPSTREAM_CONNECT_TIMEOUT_MS,
  });
  const fail = (): void => {
    upstream.destroy();
    if (response.headersSent) response.destroy();
    else response.writeHead(502, { connection: "close" }).end();
  };
  upstream.once("timeout", fail);
  upstream.once("error", fail);
  upstream.once("response", (answer) => {
    upstream.setTimeout(TUNNEL_IDLE_TIMEOUT_MS);
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(response);
    answer.once("error", fail);
  });
  request.once("aborted", () => upstream.destroy());
  upstream.end();
}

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
import {
  RegistryLoginRefusal,
  checkRegistryLogin,
  registryLoginTransport,
  type RegistryLoginObserver,
} from "@oscharko-dev/keiko-security";
import { lookup } from "node:dns";
import type { LookupFunction } from "node:net";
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
import { request as httpsRequest } from "node:https";
import { connect, isIP, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { reachRegistry, UpstreamProxyError, type RegistryReachVerdict } from "./registryReach.js";
import { npmTrustedCertificates, npmTrustEnvironment } from "./npmTrust.js";

// npm opens at most `maxsockets` (15) connections per origin; the ceiling leaves room for that, for
// each approved registry, and refuses a flood rather than queueing it.
const MAX_PROXY_CONNECTIONS_PER_REGISTRY = 64;
const MAX_REQUEST_HEADER_BYTES = 16_384;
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
 * With the registries of its scopes it is all the install reaches: the egress proxy leads only to
 * their hosts and ports, and a lockfile entry is fetched only from there.
 */
export interface DependencyRegistry {
  /** A credential-free http or https URL with a trailing slash. */
  readonly url: string;
  readonly onLogin?: RegistryLoginObserver | undefined;
  /** The credential the registry expects, resolved host-side; never from the workspace. */
  readonly credential?:
    | { readonly kind: "bearer"; readonly token: string }
    | { readonly kind: "basic"; readonly username: string; readonly password: string }
    | undefined;
  /**
   * The forward proxy (an `http://` or `https://` URL without a credential) Keiko reaches the
   * registry's host through, when Keiko's egress names one for it; the install's tunnels then open
   * through it.
   */
  readonly upstreamProxy?: string | undefined;
  /**
   * An absolute path to a PEM file of certificate authorities trusted beside Node's own and the
   * operating system's: a company's TLS-inspecting proxy or internal registry (#4885).
   */
  readonly extraCaFile?: string | undefined;
  /** The scopes that read from a registry of their own; each is a destination of its own. */
  readonly scopes?: readonly ScopedDependencyRegistry[] | undefined;
}

/** The registry one npm scope reads from (`@corp:registry`), beside the default registry (#4885). */
export type ScopedDependencyRegistry = Pick<
  DependencyRegistry,
  "url" | "credential" | "upstreamProxy" | "onLogin"
> & {
  /** The scope with its `@`, in lower case. */
  readonly scope: string;
  /** Other spellings of the scope in the person's configuration; npm tells upper from lower case. */
  readonly spellings?: readonly string[];
};

/**
 * Where a scope is pointed whose configured registry cannot be used. The egress proxy refuses it, so
 * a package of that scope refuses the install instead of being looked up on another registry, where
 * someone else may own the name.
 */
export const UNUSABLE_SCOPE_REGISTRY = "https://unusable-scope-registry.invalid/";
export const HTTPS_REQUIRED_SCOPE_REGISTRY = "https://https-required-scope-registry.invalid/";
const HTTPS_REQUIRED_SCOPE_AUTHORITY = `${new URL(HTTPS_REQUIRED_SCOPE_REGISTRY).host}:443`;

const UNUSABLE_SCOPE_AUTHORITY = `${new URL(UNUSABLE_SCOPE_REGISTRY).host}:443`;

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
  /** Whether a package of a scope whose registry cannot be used was among the refused requests. */
  readonly refusedUnusableScope: () => boolean;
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

/** One approved registry and the way to it. */
export interface RegistryRoute {
  // The approved registry, a credential-free http or https URL; its origin is the destination.
  readonly registry: string;
  readonly onLogin?: RegistryLoginObserver | undefined;
  // Opens the upstream connection of an approved tunnel. Tests inject it so no test ever reaches
  // the real registry.
  readonly connectUpstream?: ((host: string, port: number) => Socket) | undefined;
  // Forwards a plain read of an approved `http` registry: through Keiko's forward proxy when one
  // applies to the registry's host (`proxiedPlainForwarder`), directly otherwise.
  readonly forwardUpstream?: PlainForwarder | undefined;
}

export interface UnreachableRegistry extends RegistryReachVerdict {
  /** Whether it is the registry of an npm scope, not the default one. */
  readonly scoped: boolean;
}

/** What the proxy tells the install that runs behind it, while it runs (#4885). */
export interface RegistryEgressWatch {
  /**
   * Told when a registry certainly cannot be reached: with npm's first request for it the proxy opens
   * one connection of its own over the same route and with the same trust (registryReach.ts). npm
   * would answer the same failure with minutes of silent retries.
   */
  readonly onUnreachable: (failure: UnreachableRegistry) => void;
  /** Told when a request of the install was refused: whatever npm does next, the install is. */
  readonly onRefused: () => void;
}

export interface RegistryEgressOptions extends RegistryRoute, Partial<RegistryEgressWatch> {
  // The registries of npm scopes, each approved like the default one and reached its own way.
  readonly scopedRoutes?: readonly RegistryRoute[] | undefined;
  readonly onUnusableLogin?: RegistryLoginObserver | undefined;
  // The PEM file of extra certificate authorities npm is given (`DependencyRegistry.extraCaFile`).
  readonly extraCaFile?: string | undefined;
  // Tests only: observe the listening server, for instance to inject a server-level fault.
  readonly inspectServer?: ((server: Server) => void) | undefined;
}

/**
 * The npm configuration that routes every fetch of the install through the proxy and has npm
 * refuse what the proxy cannot see: an empty `noproxy` lets no destination bypass the proxy (a
 * global npm configuration's is overridden in the user configuration file), and the registry is pinned to the approved one. `allow-git=none` refuses a Git dependency before git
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
  extraCaFile?: string,
  publicScope = false,
): Readonly<Record<string, string>> {
  return {
    ...npmTrustEnvironment(extraCaFile),
    // npm's look for a newer npm is no part of the install.
    npm_config_update_notifier: "false",
    // The proxy, with its credential, comes from this file only (`writeRegistryEgressUserconfig`).
    npm_config_userconfig: userconfig,
    npm_config_noproxy: "",
    npm_config_allow_git: "none",
    npm_config_allow_remote: "none",
    npm_config_allow_file: "none",
    npm_config_allow_directory: "root",
    npm_config_registry: registry,
    // By default npm moves every tarball address on its public registry to the default one, a
    // scope's too that reads from the public one; `allow-remote=none` then refuses it.
    ...(publicScope ? { npm_config_replace_registry_host: "never" } : {}),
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

/** An approved destination while the proxy listens. */
interface OpenRoute extends Destination {
  readonly connectUpstream: (host: string, port: number) => Socket;
  readonly forwardUpstream: PlainForwarder | undefined;
  readonly registry: URL;
  readonly onLogin: RegistryLoginObserver | undefined;
  /** Checks the way to this registry once, with npm's first request for it. */
  readonly check: () => void;
  /** Notes that a connection to this registry was answered, so that it is known to be reachable. */
  readonly answered: () => void;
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
  refusedUnusableScope: boolean;
  readonly onUnusableLogin?: RegistryLoginObserver | undefined;
  fault?: string;
  readonly sockets: Set<Socket>;
  /** Ends the proxy's own check of the registry when the proxy closes. */
  readonly closing: AbortController;
  readonly onRefused: (() => void) | undefined;
}

// Every socket the proxy holds is closed with it, and none can raise an unhandled 'error': a peer
// that resets mid-response must end its own connection, never the server that hosts the proxy.
// A socket that carries several requests is held once.
function track(state: ProxyState, socket: Socket): void {
  if (state.sockets.has(socket)) return;
  state.sockets.add(socket);
  socket.on("error", () => {
    socket.destroy();
  });
  socket.once("close", () => {
    state.sockets.delete(socket);
  });
}

function countRefusal(state: ProxyState, authenticated: boolean): void {
  if (!authenticated) {
    state.unauthenticated += 1;
    return;
  }
  state.refused += 1;
  state.onRefused?.();
}

function refuse(state: ProxyState, client: Socket, authenticated: boolean): void {
  countRefusal(state, authenticated);
  client.end(REFUSED_RESPONSE, () => {
    client.destroy();
  });
}

// Relays both directions once the upstream answers. Either side closing, failing or falling silent
// tears the tunnel down; a failure before the upstream answered is reported to npm as a 502.
function tunnel(state: ProxyState, client: Socket, head: Buffer, route: OpenRoute): void {
  const upstream = route.connectUpstream(route.host, route.port);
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
  upstream.once(upstreamReadyEvent(upstream), () => {
    established = true;
    route.answered();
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
  state.closing.abort();
  return new Promise((resolve) => {
    for (const socket of state.sockets) socket.destroy();
    server.close(() => {
      resolve();
    });
    server.closeAllConnections();
  });
}

// Registries can share an origin. Attribute a login to npm's most specific matching base.
function loginRoute(routes: readonly OpenRoute[], raw: string | undefined): OpenRoute | undefined {
  const first = routes[0];
  if (first === undefined || routes.length === 1) return first;
  if (raw === undefined || !URL.canParse(raw)) return first;
  const path = new URL(raw).pathname;
  return (
    routes
      .filter(({ registry }) => path.startsWith(registry.pathname))
      .sort((a, b) => b.registry.pathname.length - a.registry.pathname.length)[0] ?? first
  );
}

// A plain-HTTP request names its destination in the request line. Only a read of an approved `http`
// registry (an internal gateway without TLS) is forwarded; anything else is refused, and only the
// install's own request is the install's refused egress.
function handlePlainRequest(
  state: ProxyState,
  expected: Buffer,
  routes: readonly OpenRoute[],
  request: IncomingMessage,
  response: ServerResponse,
): void {
  const authenticated = proxyAuthorized(request, expected);
  const route = loginRoute(
    routes.filter((candidate) => isApprovedPlainRead(request, candidate)),
    request.url,
  );
  if (authenticated && route !== undefined && boundedPlainRead(request)) {
    forwardPlainRead(state, request, response, route);
    return;
  }
  countRefusal(state, authenticated);
  response.writeHead(403, { connection: "close" }).end();
}

// The proxy's own look at the registry, over the route and with the trust npm's requests get. It is
// neither counted nor given a credential, and it runs once, beside npm, so it never delays an install.
export function checkRegistryRoute(
  options: RegistryRoute & Pick<RegistryEgressOptions, "extraCaFile">,
  signal?: AbortSignal,
): Promise<RegistryReachVerdict | undefined> {
  const destination = approvedDestination(options.registry);
  return reachRegistry({
    registry: new URL(options.registry),
    openTunnel: () => {
      const upstream = (options.connectUpstream ?? directConnector)(
        destination.host,
        destination.port,
      );
      return { upstream, readyEvent: upstreamReadyEvent(upstream) };
    },
    openPlain: options.forwardUpstream ?? directPlainForwarder,
    plainProxied: options.forwardUpstream !== undefined,
    ca: () => npmTrustedCertificates(options.extraCaFile),
    timeoutMs: UPSTREAM_CONNECT_TIMEOUT_MS,
    signal,
  });
}

// What a connection of npm's own disproves; a certificate is judged inside it, by npm alone.
const DISPROVED_BY_ANSWER: ReadonlySet<string> = new Set([
  "registry-proxy-refused",
  "registry-proxy-unreachable",
  "registry-unreachable",
]);

function openRoute(
  route: RegistryRoute,
  options: RegistryEgressOptions,
  signal: AbortSignal,
): OpenRoute {
  const { onUnreachable, extraCaFile } = options;
  let due = onUnreachable !== undefined;
  let answered = false;
  return {
    ...approvedDestination(route.registry),
    connectUpstream: route.connectUpstream ?? directConnector,
    forwardUpstream: route.forwardUpstream,
    registry: new URL(route.registry),
    onLogin: route.onLogin,
    answered: (): void => {
      answered = true;
    },
    check: (): void => {
      if (!due) return;
      due = false;
      void checkRegistryRoute({ ...route, extraCaFile }, signal).then((verdict) => {
        if (verdict === undefined || (answered && DISPROVED_BY_ANSWER.has(verdict.reason))) return;
        onUnreachable?.({ ...verdict, scoped: route !== options });
      });
    },
  };
}

function directConnector(host: string, port: number): Socket {
  return connect({ host: host.replace(/^\[|\]$/gu, ""), port });
}

function handleConnect(
  state: ProxyState,
  expected: Buffer,
  routes: readonly OpenRoute[],
  request: IncomingMessage,
  client: Socket,
  head: Buffer,
): void {
  const authority = (request.url ?? "").toLowerCase();
  const named = routes.filter((route) => route.authority === authority);
  const secure = named.find((route) => route.secure);
  const authenticated = proxyAuthorized(request, expected);
  // CONNECT names only an authority. An opaque tunnel here could also carry npm's plaintext
  // reads for the other scheme, bypassing the header check entirely.
  if (!authenticated || (secure !== undefined && named.some((route) => !route.secure))) {
    refuse(state, client, authenticated);
    return;
  }
  if (secure !== undefined) {
    state.allowed += 1;
    secure.check();
    tunnel(state, client, head, secure);
    return;
  }
  // Only beside another registry: one npm process that talks to an https and an http registry keeps
  // the proxy agent of the first (npm 11 and 12, @npmcli/agent) and asks for a tunnel to both.
  if (named[0] !== undefined && routes.length > 1) {
    serveTunnelledReads(state, named, client, head);
    return;
  }
  markUnusableScope(state, authority);
  refuse(state, client, authenticated);
}

function markUnusableScope(state: ProxyState, authority: string): void {
  if (authority === UNUSABLE_SCOPE_AUTHORITY) state.refusedUnusableScope = true;
  if (authority === HTTPS_REQUIRED_SCOPE_AUTHORITY) {
    state.refusedUnusableScope = true;
    state.onUnusableLogin?.("https-required");
  }
}

// The tunnel to an `http` registry ends here: what npm sends through it is read as HTTP and only the
// reads are forwarded, exactly as npm's untunnelled reads of such a registry are.
function serveTunnelledReads(
  state: ProxyState,
  routes: readonly OpenRoute[],
  client: Socket,
  head: Buffer,
): void {
  const reads = createServer({ maxHeaderSize: MAX_REQUEST_HEADER_BYTES }, (request, response) => {
    const path = request.url ?? "";
    if (!boundedPlainRead(request) || !path.startsWith("/")) {
      countRefusal(state, true);
      response.writeHead(403, { connection: "close" }).end();
      return;
    }
    // Joined, never resolved: `//host/path` stays a path of the approved origin.
    request.url = `${routes[0]?.origin ?? ""}${path}`;
    const route = loginRoute(routes, request.url);
    if (route === undefined) {
      countRefusal(state, true);
      response.writeHead(403, { connection: "close" }).end();
      return;
    }
    forwardPlainRead(state, request, response, route);
  });
  reads.maxHeadersCount = MAX_HEADER_FIELDS;
  reads.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  client.write(ESTABLISHED_RESPONSE);
  if (head.length > 0) client.unshift(head);
  reads.emit("connection", client);
}

function openingState(onRefused: (() => void) | undefined): ProxyState {
  return {
    allowed: 0,
    refused: 0,
    unauthenticated: 0,
    refusedUnusableScope: false,
    sockets: new Set(),
    closing: new AbortController(),
    onRefused,
  };
}

export async function startRegistryEgressProxy(
  options: RegistryEgressOptions,
): Promise<RegistryEgressProxy> {
  const state = { ...openingState(options.onRefused), onUnusableLogin: options.onUnusableLogin };
  const routes = [options, ...(options.scopedRoutes ?? [])].map((route) =>
    openRoute(route, options, state.closing.signal),
  );
  const credential = randomBytes(32).toString("hex");
  const basic = Buffer.from(`${PROXY_USER}:${credential}`).toString("base64");
  const expected = Buffer.from(`Basic ${basic}`, "utf8");
  const server = createServer({ maxHeaderSize: MAX_REQUEST_HEADER_BYTES }, (request, response) => {
    handlePlainRequest(state, expected, routes, request, response);
  });
  server.maxHeadersCount = MAX_HEADER_FIELDS;
  server.maxConnections = MAX_PROXY_CONNECTIONS_PER_REGISTRY * routes.length;
  server.on("clientError", (_error, socket) => {
    socket.destroy();
  });
  server.on("connect", (request: IncomingMessage, client: Socket, head: Buffer) => {
    track(state, client);
    handleConnect(state, expected, routes, request, client, head);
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
    refusedUnusableScope: () => state.refusedUnusableScope,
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

function upstreamReadyEvent(upstream: Socket): string {
  return PROXIED_UPSTREAMS.has(upstream) ? UPSTREAM_READY_EVENT : "connect";
}

const PROXY_ANSWER_MAX_BYTES = 16_384;

function proxyPort(proxy: URL): number {
  if (proxy.port !== "") return Number(proxy.port);
  return proxy.protocol === "https:" ? 443 : 80;
}

function hostOf(url: URL): string {
  return url.hostname.replace(/^\[|\]$/gu, "");
}

function upstreamProxyUrl(proxyUrl: string): URL {
  const proxy = new URL(proxyUrl);
  const spoken = proxy.protocol === "http:" || proxy.protocol === "https:";
  if (!spoken || proxy.username !== "" || proxy.password !== "")
    throw new TypeError("the upstream proxy must be a credential-free http or https URL");
  return proxy;
}

// TLS names the server it expects; an IP literal is never sent as a server name. The empty name says
// so: left out, an https request takes the name of its `Host` header, which is the registry's, and
// the proxy's certificate would be held against that.
function tlsServerName(host: string): string {
  return isIP(host) === 0 ? host : "";
}

function connectProxy(proxy: URL, extraCaFile: string | undefined): Socket {
  const target = { host: hostOf(proxy), port: proxyPort(proxy) };
  if (proxy.protocol === "http:") return connect(target);
  const ca = [...npmTrustedCertificates(extraCaFile)];
  const servername = tlsServerName(target.host);
  return tlsConnect({ ...target, servername, ca, rejectUnauthorized: true });
}

/**
 * The registry reached through Keiko's own forward proxy (#4877): a network that reaches packages
 * only through a corporate proxy has no direct route to the registry's host. The tunnel opens with a
 * CONNECT to the registry's host and port and is ready once the proxy answers `200`; any other
 * answer, or one larger than a header block can be, fails the tunnel, which npm sees as a `502`.
 * An `https://` proxy is spoken to over TLS with the trust npm gets (#4885). Neither is ever given a
 * credential (Keiko's egress refuses one in a proxy URL). What flows through is still npm's own TLS
 * session with the registry.
 */
export function proxiedUpstreamConnector(
  proxyUrl: string,
  extraCaFile?: string,
): (host: string, port: number) => Socket {
  const proxy = upstreamProxyUrl(proxyUrl);
  return (host, port) => {
    const bracketed = isIP(host) === 6 ? `[${host}]` : host;
    const authority = `${bracketed}:${String(port)}`;
    const socket = connectProxy(proxy, extraCaFile);
    socket.once(proxy.protocol === "https:" ? "secureConnect" : "connect", () => {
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
      const status = /^HTTP\/1\.[01] (\d{3})\b/u.exec(answer.subarray(0, end).toString("latin1"));
      if (status?.[1] !== "200") {
        socket.destroy(new UpstreamProxyError(Number(status?.[1] ?? 0)));
        return;
      }
      const rest = answer.subarray(end + 4);
      if (rest.length > 0) socket.unshift(rest);
      socket.emit(UPSTREAM_READY_EVENT);
    };
    socket.on("data", onData);
    socket.once("end", () => {
      socket.destroy();
    });
    PROXIED_UPSTREAMS.add(socket);
    return socket;
  };
}

/** The request a forwarded plain read sends upstream. */
export interface PlainReadOptions {
  readonly method: string | undefined;
  readonly headers: OutgoingHttpHeaders;
  readonly timeout: number;
  readonly lookup?: LookupFunction | undefined;
}

/** Opens the upstream request of a forwarded plain read; `target` is the absolute URL. */
export type PlainForwarder = (target: URL, options: PlainReadOptions) => ClientRequest;

const PLAIN_READ_METHODS = new Set(["GET", "HEAD"]);
// Hop-by-hop and proxy headers never travel past the egress proxy.
const PLAIN_READ_DROPPED_HEADERS = new Set([
  "proxy-authorization",
  "proxy-connection",
  "via",
  "forwarded",
  "proxy-authenticate",
  "expect",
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
  if (destination.secure) return false;
  const raw = request.url ?? "";
  if (!URL.canParse(raw)) return false;
  const target = new URL(raw);
  return target.origin === destination.origin && target.username === "" && target.password === "";
}

// Both absolute reads and reads inside CONNECT are bodyless. Count the target and every
// raw header (including duplicates) before forwarding. Package downloads flow the other way.
const MAX_PLAIN_READ_BYTES = 8192;
// At the parser limit Node can omit later fields. Reject that boundary as incomplete.
const MAX_HEADER_FIELDS = 1000;

function boundedPlainRead(request: IncomingMessage): boolean {
  const size = request.rawHeaders.reduce(
    (bytes, field) => bytes + field.length + 2,
    request.url?.length ?? 0,
  );
  return (
    PLAIN_READ_METHODS.has(request.method ?? "") &&
    request.rawHeaders.length < 2 * MAX_HEADER_FIELDS &&
    size <= MAX_PLAIN_READ_BYTES &&
    request.headers["transfer-encoding"] === undefined &&
    (request.headers["content-length"] ?? "0") === "0"
  );
}

function plainReadHeaders(request: IncomingMessage): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  const nominated = new Set(
    request.headers.connection
      ?.toLowerCase()
      .split(",")
      .map((name) => name.trim()),
  );
  for (const [name, value] of Object.entries(request.headers)) {
    if (
      value !== undefined &&
      !PLAIN_READ_DROPPED_HEADERS.has(name) &&
      !name.startsWith("x-forwarded-") &&
      !nominated.has(name)
    ) {
      headers[name] = value;
    }
  }
  return headers;
}

const directPlainForwarder: PlainForwarder = (target, options) =>
  httpRequest({
    method: options.method,
    headers: options.headers,
    timeout: options.timeout,
    host: hostOf(target),
    ...(options.lookup === undefined ? {} : { lookup: options.lookup, agent: false }),
    port: target.port === "" ? 80 : Number(target.port),
    path: `${target.pathname}${target.search}`,
  });

/**
 * A plain read sent through Keiko's forward proxy in absolute form (#4877), never with a
 * credential, neither the proxy's nor the registry's: a network that reaches its gateway only
 * through that proxy.
 */
export function proxiedPlainForwarder(proxyUrl: string, extraCaFile?: string): PlainForwarder {
  const proxy = upstreamProxyUrl(proxyUrl);
  const host = hostOf(proxy);
  return (target, options) => {
    const request = {
      method: options.method,
      timeout: options.timeout,
      host,
      port: proxyPort(proxy),
      path: target.href,
      headers: { ...withoutRegistryCredential(options.headers), host: target.host },
    };
    if (proxy.protocol === "http:") return httpRequest(request);
    const ca = [...npmTrustedCertificates(extraCaFile)];
    return httpsRequest({
      ...request,
      servername: tlsServerName(host),
      ca,
      rejectUnauthorized: true,
    });
  };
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

// Node skips lookup for literals. For a name, validate every answer in the socket's own
// lookup and give precisely that set back to net.connect. No pooled socket or second lookup.
function loginLookup(route: OpenRoute): LookupFunction {
  return (hostname, options, done) => {
    lookup(hostname, { all: true, order: "verbatim" }, (error, answers) => {
      if (error !== null) {
        done(error, "", 0);
        return;
      }
      try {
        checkRegistryLogin(
          route.registry,
          false,
          answers.map(({ address }) => address),
          route.onLogin,
        );
      } catch (reason) {
        done(reason instanceof Error ? reason : new RegistryLoginRefusal(), "", 0);
        return;
      }
      route.check();
      const first = answers[0];
      if (first === undefined) done(new RegistryLoginRefusal(), "", 0);
      else if (options.all === true) done(null, answers);
      else done(null, first.address, first.family);
    });
  };
}

function refuseLogin(state: ProxyState, response: ServerResponse): void {
  countRefusal(state, true);
  response.writeHead(403, "Registry sign-in requires HTTPS", { connection: "close" }).end();
}

function plainLogin(
  route: OpenRoute,
  request: IncomingMessage,
): LookupFunction | "refused" | undefined {
  if (request.headers.authorization === undefined && request.headers.cookie === undefined)
    return undefined;
  const decision = registryLoginTransport(route.registry, route.forwardUpstream !== undefined);
  if (decision === "resolve") return loginLookup(route);
  if (decision === "https") return "refused";
  route.onLogin?.(decision);
  if (decision !== "internal-http") return "refused";
  route.check();
  return loginLookup(route);
}

function forwardPlainRead(
  state: ProxyState,
  request: IncomingMessage,
  response: ServerResponse,
  route: OpenRoute,
): void {
  const guarded = plainLogin(route, request);
  if (guarded === "refused") {
    refuseLogin(state, response);
    return;
  }
  if (guarded === undefined) {
    state.allowed += 1;
    route.check();
  }
  track(state, request.socket);
  const target = new URL(request.url ?? "", route.origin);
  const upstream = (route.forwardUpstream ?? directPlainForwarder)(target, {
    method: request.method,
    lookup: guarded,
    headers: { ...plainReadHeaders(request), host: target.host },
    timeout: UPSTREAM_CONNECT_TIMEOUT_MS,
  });
  const fail = (): void => {
    upstream.destroy();
    if (response.headersSent) response.destroy();
    else response.writeHead(502, { connection: "close" }).end();
  };
  upstream.once("timeout", fail);
  upstream.once("error", (error) => {
    if (error instanceof RegistryLoginRefusal) {
      refuseLogin(state, response);
      return;
    }
    fail();
  });
  upstream.once("response", (answer) => {
    route.answered();
    if (guarded !== undefined) state.allowed += 1;
    upstream.setTimeout(TUNNEL_IDLE_TIMEOUT_MS);
    response.writeHead(answer.statusCode ?? 502, answer.headers);
    answer.pipe(response);
    answer.once("error", fail);
  });
  request.once("aborted", () => upstream.destroy());
  upstream.end();
}

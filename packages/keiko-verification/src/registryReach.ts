// #4885: npm answers a registry it cannot reach with silent retries that last minutes. The install's
// egress proxy therefore opens one connection of its own over npm's route and with npm's trust. What
// is certain ends the install with its reason; anything else is left to npm, whose retries are right
// for a connection that merely broke.
import type { ClientRequest, IncomingMessage, OutgoingHttpHeaders } from "node:http";
import { isIP, type Socket } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import type { VerificationDependencyRefusalReason } from "@oscharko-dev/keiko-contracts";

export type RegistryReachFailure = Extract<
  VerificationDependencyRefusalReason,
  | "registry-certificate-untrusted"
  | "registry-certificate-invalid"
  | "registry-tls-mismatch"
  | "registry-proxy-refused"
  | "registry-proxy-unreachable"
  | "registry-unreachable"
>;

/** What the check is certain of, with the failure it saw, for the log. */
export interface RegistryReachVerdict {
  readonly reason: RegistryReachFailure;
  readonly error: Error;
}

/** A forward proxy's own answer to the request for a tunnel, when it is not a tunnel. */
export class UpstreamProxyError extends Error {
  public constructor(public readonly status: number) {
    super(`upstream-proxy-status-${String(status)}`);
    this.name = "UpstreamProxyError";
  }
}

export interface RegistryReachRoute {
  readonly registry: URL;
  /** Opens the way to an `https` registry; `readyEvent` announces that the registry is on it. */
  readonly openTunnel: () => { readonly upstream: Socket; readonly readyEvent: string };
  /** Opens a request to an `http` registry, directly or through the forward proxy. */
  readonly openPlain: (
    target: URL,
    options: {
      readonly method: string;
      readonly headers: OutgoingHttpHeaders;
      readonly timeout: number;
    },
  ) => ClientRequest;
  /** Whether `openPlain` goes through the forward proxy, which is then what does not answer. */
  readonly plainProxied: boolean;
  readonly ca: () => readonly string[];
  readonly timeoutMs: number;
  readonly signal?: AbortSignal | undefined;
}

// OpenSSL's verification results and Node's own name check, as Node names them on an error: first the
// ones a missing certificate authority causes, then the ones no added authority cures.
const UNTRUSTED_CERTIFICATE_ERRORS: ReadonlySet<string> = new Set([
  "CERT_REJECTED",
  "CERT_SIGNATURE_FAILURE",
  "CERT_UNTRUSTED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);
const INVALID_CERTIFICATE_ERRORS: ReadonlySet<string> = new Set([
  "CERT_CHAIN_TOO_LONG",
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "CERT_REVOKED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "INVALID_CA",
  "INVALID_PURPOSE",
  "PATH_LENGTH_EXCEEDED",
  // Node's code for a verification result it has no name for, such as a key that is too weak.
  "UNSPECIFIED",
]);
// The other side does not speak TLS at all: an `https` address of a server that answers in `http`.
const NOT_TLS_ERRORS: ReadonlySet<string> = new Set([
  "ERR_SSL_HTTP_REQUEST",
  "ERR_SSL_PACKET_LENGTH_TOO_LONG",
  "ERR_SSL_WRONG_VERSION_NUMBER",
]);
// No such address, or nobody listening there. A reset connection, a name service that is busy or a
// network that dropped a packet are not among them: npm may try again.
const UNREACHABLE_ERRORS: ReadonlySet<string> = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);
const PROXY_AUTHENTICATION_REQUIRED = 407;
// A proxy says so when it will not serve this client or address. Any other answer (502, 503, 504)
// can be over a moment later, so npm's retries stay right for it.
const PROXY_REFUSALS: ReadonlySet<number> = new Set([403, PROXY_AUTHENTICATION_REQUIRED]);

type Verdict = RegistryReachVerdict | undefined;
type Unanswered = "registry-proxy-unreachable" | "registry-unreachable";

function reasonOf(error: Error, unanswered: Unanswered): RegistryReachFailure | undefined {
  if (error instanceof UpstreamProxyError)
    return PROXY_REFUSALS.has(error.status) ? "registry-proxy-refused" : undefined;
  const code = (error as NodeJS.ErrnoException).code ?? "";
  if (UNTRUSTED_CERTIFICATE_ERRORS.has(code)) return "registry-certificate-untrusted";
  if (INVALID_CERTIFICATE_ERRORS.has(code)) return "registry-certificate-invalid";
  if (NOT_TLS_ERRORS.has(code)) return "registry-tls-mismatch";
  return UNREACHABLE_ERRORS.has(code) ? unanswered : undefined;
}

function failureOf(error: Error, unanswered: Unanswered): Verdict {
  const reason = reasonOf(error, unanswered);
  return reason === undefined ? undefined : { reason, error };
}

// Nobody took the connection. One that was taken and is silent is slowness, which npm waits for.
function notTaken(unanswered: Unanswered): Verdict {
  return { reason: unanswered, error: new Error("registry-connection-timed-out") };
}

export function reachRegistry(route: RegistryReachRoute): Promise<Verdict> {
  if (route.signal?.aborted === true) return Promise.resolve(undefined);
  return route.registry.protocol === "https:" ? reachSecure(route) : reachPlain(route);
}

/**
 * Settles once, then runs what `open` returned to close its connection. A stopped run settles
 * without a verdict.
 */
function attempt(
  signal: AbortSignal | undefined,
  open: (settle: (verdict: Verdict) => void) => () => void,
): Promise<Verdict> {
  const { promise, resolve } = settlement();
  const stopped = (): void => {
    resolve(undefined);
  };
  signal?.addEventListener("abort", stopped, { once: true });
  const close = open(resolve);
  return promise.finally(() => {
    signal?.removeEventListener("abort", stopped);
    close();
  });
}

function settlement(): {
  readonly promise: Promise<Verdict>;
  readonly resolve: (verdict: Verdict) => void;
} {
  let resolve: (verdict: Verdict) => void = () => undefined;
  const promise = new Promise<Verdict>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function reachSecure(route: RegistryReachRoute): Promise<Verdict> {
  return attempt(route.signal, (settle) => {
    const { upstream, readyEvent } = route.openTunnel();
    const unanswered: Unanswered =
      readyEvent === "connect" ? "registry-unreachable" : "registry-proxy-unreachable";
    let session: TLSSocket | undefined;
    const fail = (error: Error): void => {
      settle(failureOf(error, unanswered));
    };
    upstream.setTimeout(route.timeoutMs, () => {
      settle(upstream.connecting ? notTaken(unanswered) : undefined);
    });
    upstream.on("error", fail);
    upstream.once("close", () => {
      settle(undefined);
    });
    upstream.once(readyEvent, () => {
      session = tlsSession(route, upstream);
      session.on("error", fail);
      session.once("secureConnect", () => {
        settle(undefined);
      });
    });
    return () => {
      session?.destroy();
      upstream.destroy();
    };
  });
}

function tlsSession(route: RegistryReachRoute, socket: Socket): TLSSocket {
  const host = route.registry.hostname.replace(/^\[|\]$/gu, "");
  return tlsConnect({
    socket,
    host,
    ...(isIP(host) === 0 ? { servername: host } : {}),
    ca: [...route.ca()],
    rejectUnauthorized: true,
  });
}

function reachPlain(route: RegistryReachRoute): Promise<Verdict> {
  const unanswered: Unanswered = route.plainProxied
    ? "registry-proxy-unreachable"
    : "registry-unreachable";
  return attempt(route.signal, (settle) => {
    const request = route.openPlain(route.registry, {
      method: "HEAD",
      headers: { host: route.registry.host },
      timeout: route.timeoutMs,
    });
    request.on("error", (error) => {
      settle(failureOf(error, unanswered));
    });
    request.once("timeout", () => {
      settle(request.socket?.connecting !== false ? notTaken(unanswered) : undefined);
    });
    request.once("response", (answer: IncomingMessage) => {
      answer.resume();
      settle(
        answer.statusCode === PROXY_AUTHENTICATION_REQUIRED
          ? failureOf(new UpstreamProxyError(PROXY_AUTHENTICATION_REQUIRED), unanswered)
          : undefined,
      );
    });
    request.end();
    return () => {
      request.destroy();
    };
  });
}

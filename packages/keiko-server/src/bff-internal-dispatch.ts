// The BFF's own server-side callers of its Editor agent routes — the Editor producer turn and the
// OpenCode Editor bridge — reach those human routes over loopback without a browser. They carry a
// per-process dispatch credential instead of an app session. The credential is drawn at module load,
// lives only in this process's memory (never an environment, file, argument or log), and opens
// exactly the routes listed here; any other human route still requires a paired browser.
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";

/** The request header that carries the in-memory dispatch credential. */
export const BFF_INTERNAL_DISPATCH_HEADER = "x-keiko-bff-internal-dispatch";

/**
 * The human routes the BFF's own Editor agent client calls, each with the one method it uses
 * (#4673); no other method or route accepts the credential.
 */
export const BFF_INTERNAL_DISPATCH_ROUTES: ReadonlySet<string> = new Set([
  "GET /api/editor/agent/sessions",
  "POST /api/editor/agent/sessions",
  "POST /api/editor/agent/snapshot",
  "POST /api/editor/agent/actions",
  "POST /api/editor/verification/agent-runs",
]);

const credential = randomBytes(32).toString("base64url");
const credentialBytes = Buffer.from(credential);

/** True when `req` targets an allowed method and route and presents this process's credential. */
export function isBffInternalDispatch(req: IncomingMessage, routePattern: string): boolean {
  const method = (req.method ?? "GET").toUpperCase();
  if (!BFF_INTERNAL_DISPATCH_ROUTES.has(`${method} ${routePattern}`)) return false;
  const presented = req.headers[BFF_INTERNAL_DISPATCH_HEADER];
  if (typeof presented !== "string") return false;
  const presentedBytes = Buffer.from(presented);
  return (
    presentedBytes.length === credentialBytes.length &&
    timingSafeEqual(presentedBytes, credentialBytes)
  );
}

const LOOPBACK_HOSTNAMES: ReadonlySet<string> = new Set(["127.0.0.1", "[::1]", "localhost"]);

function requestMethod(input: RequestInfo | URL, init: RequestInit | undefined): string {
  if (init?.method !== undefined) return init.method.toUpperCase();
  return input instanceof Request ? input.method.toUpperCase() : "GET";
}

function requestUrl(input: RequestInfo | URL): URL {
  if (input instanceof URL) return input;
  return new URL(typeof input === "string" ? input : input.url);
}

/**
 * True only for an allowed method and route on the BFF's own loopback origin. The credential never
 * leaves for any other listener, path or method, whatever URL a caller builds.
 */
export function isBffInternalDispatchTarget(origin: string, method: string, url: URL): boolean {
  return (
    url.protocol === "http:" &&
    LOOPBACK_HOSTNAMES.has(url.hostname) &&
    url.origin === new URL(origin).origin &&
    url.username === "" &&
    url.password === "" &&
    BFF_INTERNAL_DISPATCH_ROUTES.has(`${method} ${url.pathname}`)
  );
}

/**
 * A `fetch` for the BFF's own Editor agent client, bound to the BFF's loopback `origin`. It attaches
 * the dispatch credential only to an allowed method and route on that exact origin, never follows a
 * redirect, and refuses every other request before anything is sent.
 */
export function bffInternalDispatchFetch(
  origin: string,
  fetchFn: typeof fetch = fetch,
): typeof fetch {
  return (input, init) => {
    const method = requestMethod(input, init);
    if (!isBffInternalDispatchTarget(origin, method, requestUrl(input))) {
      return Promise.reject(new TypeError("bff-internal-dispatch-target-refused"));
    }
    const headers = new Headers(init?.headers);
    headers.set(BFF_INTERNAL_DISPATCH_HEADER, credential);
    return fetchFn(input, { ...init, method, headers, redirect: "manual" });
  };
}

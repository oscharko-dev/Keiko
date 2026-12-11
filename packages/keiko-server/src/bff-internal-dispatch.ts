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

function withDispatchHeader(headers: HeadersInit | undefined): Headers {
  const merged = new Headers(headers);
  merged.set(BFF_INTERNAL_DISPATCH_HEADER, credential);
  return merged;
}

/**
 * A `fetch` for the BFF's own Editor agent client: every request carries the dispatch credential.
 * Only a loopback client built on the BFF's own origin may use it; the Editor agent client already
 * refuses any non-loopback origin and never follows a redirect.
 */
export function bffInternalDispatchFetch(fetchFn: typeof fetch = fetch): typeof fetch {
  return (input, init) => fetchFn(input, { ...init, headers: withDispatchHeader(init?.headers) });
}

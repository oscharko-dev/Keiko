// The installed smokes reach the browser API the way a person does (ADR-0141): the smoke hands the
// launched `keiko ui` a one-process pairing secret on standard input, redeems one launcher
// attestation, and presents a session cookie only where its Path covers the request, as a browser
// does (RFC 6265 5.1.4); a request no issued cookie covers fails the smoke. Public
// health and HTML probes stay unpaired, and each smoke proves that an unpaired request is refused.
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL, URL } from "node:url";

const APP_SESSION_COOKIE = /^keiko_coding_app_session=.+/u;

/**
 * Loads the launcher attestation minter from the built server. Load it before the UI starts:
 * evaluating the server bundle blocks this smoke process's event loop for seconds on a slow runner,
 * and a keep-alive socket the launched server closed meanwhile is then reused for the next request,
 * which fails with ECONNRESET before it reaches the server (#4673).
 */
async function loadLauncherAttestation(repoRoot) {
  const { mintLauncherPairingAttestation } = await import(
    pathToFileURL(join(repoRoot, "packages", "keiko-server", "dist", "index.js")).href
  );
  return mintLauncherPairingAttestation;
}

/**
 * Reserves a free loopback TCP port for `keiko ui`: it resolves only after the reserving listener's
 * own close callback, so the port is free when the UI binds it.
 */
export async function reserveLoopbackPort({ createListener = createServer } = {}) {
  return await new Promise((resolvePort, reject) => {
    const server = createListener();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("could not reserve a loopback TCP port for keiko ui")));
        return;
      }
      server.close((error) => (error ? reject(error) : resolvePort(address.port)));
    });
  });
}

/**
 * Prepares one installed UI launch: the minter loads first, so a failed load leaves no reserved
 * listener behind, and only then is the port reserved and released (#4673).
 */
export async function prepareSmokeUiLaunch(
  repoRoot,
  { loadMinter = loadLauncherAttestation, reservePort = reserveLoopbackPort } = {},
) {
  const mintAttestation = await loadMinter(repoRoot);
  const port = await reservePort();
  return { mintAttestation, port };
}

/** Redeems one launcher attestation and returns a fetch that presents the paired session. */
export async function pairSmokeBrowser(baseUrl, secret, mintLauncherPairingAttestation) {
  const paired = await globalThis
    .fetch(`${baseUrl}/api/coding-workbench/app-session/pair`, {
      method: "POST",
      redirect: "error",
      headers: { Origin: baseUrl, "X-Keiko-CSRF": "1", "Content-Type": "application/json" },
      body: JSON.stringify(
        mintLauncherPairingAttestation({
          secret,
          requestId: `installable-smoke-${randomBytes(8).toString("hex")}`,
          issuedAtMs: Date.now(),
        }),
      ),
    })
    .catch((cause) => {
      throw new Error(
        `keiko ui pairing request failed (phase: pair, transport ${transportFailureCode(cause)})`,
        { cause },
      );
    });
  const scoped = liveSessionCookies(paired.headers.getSetCookie());
  if (!paired.ok || scoped.length === 0) {
    throw new Error(
      `keiko ui did not pair the smoke browser (phase: pair, HTTP ${String(paired.status)})`,
    );
  }
  return pairedSmokeFetch(scoped, baseUrl);
}

// The Node socket and undici transport codes a failed loopback request can carry: a closed
// vocabulary, so a report never echoes free text.
const TRANSPORT_CODES = new Set([
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CLOSED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_DESTROYED",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
]);

/**
 * The closed code of a failed request's transport cause (`ECONNRESET`, `UND_ERR_SOCKET`, ...), read
 * through at most three causes past an unrecognised one, so a report names what broke without its
 * message.
 */
export function transportFailureCode(error) {
  let current = error;
  for (let depth = 0; depth < 4 && current !== null && typeof current === "object"; depth += 1) {
    if (TRANSPORT_CODES.has(current.code)) return current.code;
    current = current.cause;
  }
  return "unknown";
}

/**
 * A fetch that presents the paired session only to the exact origin it was paired with, only where
 * an issued cookie's Path covers the request, and never across a redirect.
 */
export function pairedSmokeFetch(scoped, baseUrl) {
  const pairedOrigin = new URL(baseUrl).origin;
  return (input, init = {}) => {
    const url = new URL(String(input), baseUrl);
    if (url.origin !== pairedOrigin) {
      return Promise.reject(
        new Error(`smoke session is bound to ${pairedOrigin}, not ${url.origin}`),
      );
    }
    const cookie = cookieForPath(scoped, url.pathname);
    if (cookie === undefined) {
      return Promise.reject(
        new Error(`keiko ui issued no session cookie covering ${url.pathname}`),
      );
    }
    return globalThis.fetch(url, {
      ...init,
      redirect: "error",
      headers: { ...init.headers, Cookie: cookie },
    });
  };
}

/** The live session projections a browser keeps: name=value with its Path, Max-Age > 0. */
export function liveSessionCookies(setCookies) {
  return setCookies.flatMap((header) => {
    const [pair = "", ...attributes] = header.split(";").map((part) => part.trim());
    if (!APP_SESSION_COOKIE.test(pair)) return [];
    const attribute = (name) =>
      attributes
        .find((entry) => entry.toLowerCase().startsWith(`${name.toLowerCase()}=`))
        ?.slice(name.length + 1);
    const path = attribute("Path");
    const maxAge = attribute("Max-Age");
    if (path === undefined || !path.startsWith("/")) return [];
    // RFC 6265 5.2.2: a non-numeric Max-Age is ignored; zero or less expires the cookie.
    if (maxAge !== undefined && Number.isFinite(Number(maxAge)) && Number(maxAge) <= 0) return [];
    return [{ pair, path }];
  });
}

/** RFC 6265 section 5.1.4: the cookie whose Path matches, the most specific one first. */
export function cookieForPath(cookies, requestPath) {
  const matching = cookies
    .filter(({ path }) => pathMatches(requestPath, path))
    .sort((left, right) => right.path.length - left.path.length);
  return matching[0]?.pair;
}

function pathMatches(requestPath, cookiePath) {
  if (requestPath === cookiePath) return true;
  if (!requestPath.startsWith(cookiePath)) return false;
  return cookiePath.endsWith("/") || requestPath.charAt(cookiePath.length) === "/";
}

/** Proves that `path` refuses a request without a paired session; returns a problem or undefined. */
export async function unpairedRefusalProblem(baseUrl, path) {
  const res = await globalThis.fetch(`${baseUrl}${path}`, {
    headers: { Accept: "application/json" },
  });
  const body = await res.json().catch(() => undefined);
  if (res.status === 401 && body?.error?.code === "BROWSER_SESSION_REQUIRED") return undefined;
  return `unpaired GET ${path} answered HTTP ${String(res.status)} instead of BROWSER_SESSION_REQUIRED`;
}

// The installed smokes reach the browser API the way a person does (ADR-0141): the smoke hands the
// launched `keiko ui` a one-process pairing secret on standard input, redeems one launcher
// attestation, and presents a session cookie only where its Path covers the request, as a browser
// does (RFC 6265 5.1.4); a request no issued cookie covers fails the smoke. Public
// health and HTML probes stay unpaired, and each smoke proves that an unpaired request is refused.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL, URL } from "node:url";

const APP_SESSION_COOKIE = /^keiko_coding_app_session=.+/u;

/** Redeems one launcher attestation and returns a fetch that presents the paired session. */
export async function pairSmokeBrowser(baseUrl, secret, repoRoot) {
  const { mintLauncherPairingAttestation } = await import(
    pathToFileURL(join(repoRoot, "packages", "keiko-server", "dist", "index.js")).href
  );
  const paired = await globalThis.fetch(`${baseUrl}/api/coding-workbench/app-session/pair`, {
    method: "POST",
    headers: { Origin: baseUrl, "X-Keiko-CSRF": "1", "Content-Type": "application/json" },
    body: JSON.stringify(
      mintLauncherPairingAttestation({
        secret,
        requestId: `installable-smoke-${randomBytes(8).toString("hex")}`,
        issuedAtMs: Date.now(),
      }),
    ),
  });
  const scoped = liveSessionCookies(paired.headers.getSetCookie());
  if (!paired.ok || scoped.length === 0) {
    throw new Error(`keiko ui did not pair the smoke browser (HTTP ${String(paired.status)})`);
  }
  return (input, init = {}) => {
    const { pathname } = new URL(String(input), baseUrl);
    const cookie = cookieForPath(scoped, pathname);
    if (cookie === undefined) {
      return Promise.reject(new Error(`keiko ui issued no session cookie covering ${pathname}`));
    }
    return globalThis.fetch(input, { ...init, headers: { ...init.headers, Cookie: cookie } });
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

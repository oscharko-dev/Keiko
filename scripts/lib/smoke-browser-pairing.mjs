// The installed smokes reach the browser API the way a person does (ADR-0141): the smoke hands the
// launched `keiko ui` a one-process pairing secret on standard input, redeems one launcher
// attestation, and presents the resulting app-session cookie on every product request. Public
// health and HTML probes stay unpaired, and each smoke proves that an unpaired request is refused.
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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
  const cookie = paired.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .find((value) => APP_SESSION_COOKIE.test(value));
  if (!paired.ok || cookie === undefined) {
    throw new Error(`keiko ui did not pair the smoke browser (HTTP ${String(paired.status)})`);
  }
  return (input, init = {}) =>
    globalThis.fetch(input, { ...init, headers: { ...init.headers, Cookie: cookie } });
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

// Upgrade lab (#4956), shared session helpers: a real Chromium on one persistent profile, paired the
// way the launcher hands a browser over (ADR-0141): the bench mints one launcher attestation with
// the checkout's built `mintLauncherPairingAttestation` and opens the page with the pairing
// fragment, which the page redeems itself. Every request that does not go to loopback is aborted.
//
// The profile folder stays the same for every version a scenario starts, and so does the port:
// theme, layout and some preferences live in the browser's storage, which belongs to the address
// including its port.
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL, URL } from "node:url";
import { BenchError } from "./bench-error.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const APP_SESSION_COOKIE = "keiko_coding_app_session";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
const PAIRING_TIMEOUT_MS = 30_000;
const POLL_MS = 200;

/** True for a request the sandbox lets through: loopback http(s), data and blob URLs. */
export function allowedRequestUrl(raw) {
  if (!URL.canParse(raw)) return false;
  const url = new URL(raw);
  if (url.protocol === "data:" || url.protocol === "blob:") return true;
  if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "ws:") return false;
  return LOOPBACK_HOSTS.has(url.hostname);
}

let pairingModules;
/** The checkout's pairing helpers; the checkout must be built (`npm run build:packages`). */
async function loadPairingModules() {
  pairingModules ??= Promise.all([
    import(pathToFileURL(join(REPO_ROOT, "packages", "keiko-server", "dist", "index.js")).href),
    import(
      pathToFileURL(
        join(REPO_ROOT, "packages", "keiko-contracts", "dist", "coding-app-session-pairing.js"),
      ).href
    ),
  ]).then(([server, contracts]) => ({
    mint: server.mintLauncherPairingAttestation,
    fragment: contracts.encodeCodingAppSessionPairingFragment,
  }));
  return pairingModules;
}

/** The address that pairs a page: the origin plus one freshly minted attestation fragment. */
export function pairingUrl({ origin, secret, issuedAtMs, modules }) {
  const attestation = modules.mint({
    secret,
    requestId: `upgrade-lab-${randomUUID()}`,
    issuedAtMs,
  });
  return `${origin}/${modules.fragment(attestation)}`;
}

// The server scopes its session cookie to the API paths that need it, so the page's own address
// carries none: read every cookie of the host instead.
async function sessionCookie(context, origin) {
  const host = new URL(origin).hostname;
  const cookies = await context.cookies();
  return cookies.find((cookie) => cookie.name === APP_SESSION_COOKIE && cookie.domain === host)
    ?.value;
}

async function waitForNewCookie(context, origin, previous, timeoutMs) {
  for (let waited = 0; waited < timeoutMs; waited += POLL_MS) {
    const value = await sessionCookie(context, origin); // NOSONAR typescript:S9382 -- a poll
    if (value !== undefined && value !== previous) return value;
    await delay(POLL_MS); // NOSONAR typescript:S9382 -- a poll is sequential
  }
  return undefined;
}

async function pair(session, { origin, required }) {
  const modules = await session.loadModules();
  const previous = await sessionCookie(session.context, origin);
  const url = pairingUrl({ origin, secret: session.secret, issuedAtMs: session.now(), modules });
  try {
    await session.page.goto(url, { waitUntil: "domcontentloaded" });
  } catch (error) {
    // The server answered its health probe, so a page that does not load is the version's own start.
    throw new BenchError("pairing", "the page did not load", { cause: error });
  }
  const cookie = await waitForNewCookie(
    session.context,
    origin,
    previous,
    session.pairingTimeoutMs,
  );
  if (cookie !== undefined) return "launcher-attestation";
  if (required)
    throw new BenchError("pairing", "the page was not paired by the launcher attestation");
  return "not-paired";
}

// The route filter sees the page's own requests, not those of a service worker or a WebSocket:
// with a proxy every request that leaves loopback reaches the sandbox's closed proxy instead.
const LOOPBACK_BYPASS = "127.0.0.1,localhost,[::1]";

async function launchContext(chromium, profileDir, proxyUrl) {
  try {
    return await chromium.launchPersistentContext(profileDir, {
      ...(proxyUrl === undefined ? {} : { proxy: { server: proxyUrl, bypass: LOOPBACK_BYPASS } }),
      headless: true,
      locale: "en-US",
      timezoneId: "Europe/Berlin",
      viewport: { width: 1440, height: 960 },
      acceptDownloads: false,
      // The lab's own handlers (run.mjs INTERRUPT_SIGNALS) end an interrupted run with exit 2;
      // Playwright's exit handler still closes the browser then.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
  } catch (error) {
    throw new BenchError("browser", "Chromium did not start", { cause: error });
  }
}

/**
 * Opens Chromium on `profileDir` and pairs it with the server at `origin`. Returns `{ browser,
 * context, page, pairedVia, pairAgain({ origin }), close() }`. `now` supplies the attestation's
 * `issuedAtMs` (default `Date.now`); `beforeFirstNavigation(page, context)` runs before the page
 * loads anything; `pairingRequired: false` accepts a version that serves the page unpaired.
 */
export async function openPairedBrowser({
  origin,
  launcherSecret,
  profileDir,
  now = () => Date.now(),
  beforeFirstNavigation,
  pairingRequired = true,
  proxyUrl,
  pairingTimeoutMs = PAIRING_TIMEOUT_MS,
  loadModules = loadPairingModules,
  chromium,
}) {
  const engine = chromium ?? (await import("@playwright/test")).chromium;
  const context = await launchContext(engine, profileDir, proxyUrl);
  let blocked = 0;
  let session;
  let pairedVia;
  try {
    await context.route("**/*", (route) => {
      if (allowedRequestUrl(route.request().url())) return route.continue();
      blocked += 1;
      return route.abort("blockedbyclient");
    });
    const page = context.pages()[0] ?? (await context.newPage());
    session = { context, page, secret: launcherSecret, now, pairingTimeoutMs, loadModules };
    if (beforeFirstNavigation !== undefined) await beforeFirstNavigation(page, context);
    pairedVia = await pair(session, { origin, required: pairingRequired });
  } catch (error) {
    // A browser that could not be set up or pair is closed here, so its profile is free for the
    // next start.
    await context.close();
    throw error;
  }
  const { page } = session;
  return {
    browser: context.browser(),
    context,
    page,
    pairedVia,
    blockedRequests: () => blocked,
    pairAgain: ({ origin: next = origin, required = pairingRequired } = {}) =>
      pair(session, { origin: next, required }),
    close: () => context.close(),
  };
}

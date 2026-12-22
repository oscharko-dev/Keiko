// The browser handoff (ADR-0141). A pairing URL carries a single-use attestation in its fragment.
// `browserHandoffUrl` is the one rule for what a browser opener receives instead of that URL:
//
// - macOS and Linux: a process's argument list is readable by every process of the same OS user
//   (`KERN_PROCARGS2` on macOS), a confined native run included. So the opener gets the `file:` URL
//   of an owner-only page in Keiko's own state, which forwards the browser to the pairing URL.
//   Native runs cannot read that directory.
// - Windows: the pairing URL itself, which the shared opener reads from its standard input, never
//   from its arguments (`resolveWindowsUrlOpener`). A Coding run there is confined in an AppContainer
//   without a network capability (ADR-0043 D21), which can neither open another process of the user
//   to read its command line nor reach the BFF's human port. A process of the user that runs outside
//   an AppContainer can read the browser's command line for the moment it lives, but it could read an
//   owner-private page just as well: the page protected nothing more there, and managed browsers that
//   refuse `file:` pages by policy could not open Keiko at all. What such a process can take is the
//   one attestation: single-use and fresh for `CODING_APP_SESSION_PAIRING_MAX_AGE_MS`, and a stolen
//   redemption leaves the person's
//   window visibly unpaired (ADR-0141 F3).
//
// keiko-security owns it because the CLI and the server both open browsers and both import it.

import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  unlink,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CODING_APP_SESSION_PAIRING_MAX_AGE_MS } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { emitSecurityLogEvent, securityErrorKind, type SecurityLogSink } from "./log-port.js";

/**
 * How long a page waits for its browser before it is removed: exactly as long as the pairing
 * attestation it carries stays redeemable, so a slow cold browser start finds the page as long as it
 * could still pair (#4801).
 */
export const BROWSER_HANDOFF_PAGE_TTL_MS = CODING_APP_SESSION_PAIRING_MAX_AGE_MS;

const PAGE_NAME = /^handoff-[0-9a-f]{32}\.html$/u;

/** The handoff directory's name below each Keiko state root that writes pages (ADR-0141). */
export const BROWSER_HANDOFF_DIRECTORY_NAME = "browser-handoff";

/**
 * The writer's exact page name rule. Repair, uninstall and the sweeper recognize Keiko's own pages
 * by it and leave every other name in the directory alone.
 */
export function isBrowserHandoffPageName(name: string): boolean {
  return PAGE_NAME.test(name);
}
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost"]);

function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function pageFor(target: string): string {
  const href = escapeAttribute(target);
  return (
    '<!doctype html><html><head><meta charset="utf-8">' +
    '<meta name="referrer" content="no-referrer">' +
    `<meta http-equiv="refresh" content="0;url=${href}">` +
    `<title>Keiko</title></head><body><a href="${href}">Open Keiko</a></body></html>\n`
  );
}

/**
 * How often the long-lived owner sweeps. A page a short-lived writer left behind is therefore gone
 * no later than its lifetime plus one sweep interval.
 */
export const BROWSER_HANDOFF_SWEEP_INTERVAL_MS = 5_000;

const BROWSER_HANDOFF_CLEANUP_FAILED_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.browser-handoff.cleanup-failed",
  category: "security",
  owner: "keiko-security",
  emitter: "browser-handoff-page.sweepBrowserHandoffPages",
  fields: {
    failureKind: { type: "string", dataClass: "error-kind", required: true, maxLength: 64 },
    phase: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["directory", "entry"],
    },
  },
  causal: "none",
  lifecycle: "failure",
  analyzerProjection: "failure-cluster",
  failureClasses: ["windows-owner-private"],
  proofIds: ["security.browser-handoff.cleanup-failed.phase"],
  releaseImpact: "patch",
});

/**
 * How one pairing URL reached a browser opener, named by the single rule that decides it: never the
 * URL, the page or the directory.
 */
const BROWSER_HANDOFF_DELIVERY_OPERATION = defineActivityLogOperation({
  contractKind: "activity-log-operation",
  schemaVersion: 1,
  op: "security.browser-handoff.delivery",
  category: "security",
  owner: "keiko-security",
  emitter: "browser-handoff-page.browserHandoffUrl",
  fields: {
    delivery: {
      type: "string",
      dataClass: "closed-enum",
      required: true,
      values: ["handoff-page", "opener-stdin"],
    },
  },
  causal: "none",
  lifecycle: "state",
  analyzerProjection: "timeline",
  failureClasses: ["browser-handoff"],
  proofIds: ["security.browser-handoff.delivery.line"],
  releaseImpact: "patch",
});

function isMissing(error: unknown): boolean {
  return securityErrorKind(error) === "ENOENT";
}

function reportCleanupFailure(
  sink: SecurityLogSink | undefined,
  phase: "directory" | "entry",
  error: unknown,
): void {
  emitSecurityLogEvent(
    sink,
    activityLogEvent(
      BROWSER_HANDOFF_CLEANUP_FAILED_OPERATION,
      { level: "warn", errorKind: "unavailable" },
      { failureKind: securityErrorKind(error), phase },
    ),
  );
}

/** The page names of a real, non-linked handoff directory; a missing directory is empty. */
function handoffPageNames(directory: string, sink: SecurityLogSink | undefined): readonly string[] {
  try {
    const stat = lstatSync(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new TypeError("browser-handoff-directory-invalid");
    }
    return readdirSync(directory).filter(isBrowserHandoffPageName);
  } catch (error) {
    if (!isMissing(error)) reportCleanupFailure(sink, "directory", error);
    return [];
  }
}

/**
 * Removes the pages a browser never needed again, whoever wrote them. It stays inside the same
 * verified, non-linked directory the writer uses, removes only expired regular files, and reports
 * any failure but a vanished entry as a body-free cleanup outcome instead of throwing.
 */
export function sweepBrowserHandoffPages(
  directory: string,
  now = Date.now(),
  sink?: SecurityLogSink,
): void {
  for (const name of handoffPageNames(directory, sink)) {
    try {
      const stat = lstatSync(join(directory, name));
      if (stat.isFile() && now - stat.mtimeMs >= BROWSER_HANDOFF_PAGE_TTL_MS) {
        rmSync(join(directory, name), { force: true });
      }
    } catch (error) {
      if (!isMissing(error)) reportCleanupFailure(sink, "entry", error);
    }
  }
}

export interface BrowserHandoffPageOptions {
  readonly now?: number | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** Where a sweep reports a cleanup failure. */
  readonly securityLogSink?: SecurityLogSink | undefined;
}

/** The pairing URL a browser may receive: exact HTTP to a loopback host, nothing else. */
function loopbackTarget(url: string): URL {
  const target = new URL(url);
  if (target.protocol !== "http:" || !LOOPBACK_HOSTS.has(target.hostname)) {
    throw new TypeError("browser-handoff-url-invalid");
  }
  return target;
}

/** Makes the handoff directory, a real directory and no link, owner-only before a page is written. */
function privateHandoffDirectory(directory: string): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new TypeError("browser-handoff-directory-invalid");
  }
  chmodSync(directory, 0o700);
}

/**
 * Writes a one-shot page that forwards to `url`, an exact loopback HTTP URL, and returns its
 * `file:` URL. The directory is made owner-only first; the page never overwrites a file, and is
 * removed once its browser has had its time: by this process's timer, or, where the writer exits
 * first, by the BFF's sweeper ({@link startBrowserHandoffSweeper}) or the next handoff's sweep.
 * Windows never writes one ({@link browserHandoffUrl}).
 */
export function writeBrowserHandoffPage(
  directory: string,
  url: string,
  options: BrowserHandoffPageOptions = {},
): string {
  const target = loopbackTarget(url);
  if ((options.platform ?? process.platform) === "win32") {
    throw new TypeError("browser-handoff-page-unsupported");
  }
  privateHandoffDirectory(directory);
  sweepBrowserHandoffPages(directory, options.now ?? Date.now(), options.securityLogSink);
  const page = join(directory, `handoff-${randomBytes(16).toString("hex")}.html`);
  writeFileSync(page, pageFor(target.href), { mode: 0o600, flag: "wx" });
  setTimeout(() => {
    unlink(page, () => undefined);
  }, BROWSER_HANDOFF_PAGE_TTL_MS).unref();
  return pathToFileURL(page).href;
}

/**
 * What a browser opener receives for the pairing URL `url` on `platform` (see the top of this file):
 * on Windows the exact loopback URL, which the shared opener takes on its standard input; elsewhere
 * the `file:` URL of a one-shot page in `directory`. Every opener that hands a pairing URL to a
 * browser goes through here.
 */
export function browserHandoffUrl(
  directory: string,
  url: string,
  options: BrowserHandoffPageOptions = {},
): string {
  const windows = (options.platform ?? process.platform) === "win32";
  const opened = windows
    ? loopbackTarget(url).href
    : writeBrowserHandoffPage(directory, url, options);
  emitSecurityLogEvent(
    options.securityLogSink,
    activityLogEvent(
      BROWSER_HANDOFF_DELIVERY_OPERATION,
      { level: "info" },
      { delivery: windows ? "opener-stdin" : "handoff-page" },
    ),
  );
  return opened;
}

/**
 * The long-lived owner's cleanup: sweeps each directory now and every
 * {@link BROWSER_HANDOFF_SWEEP_INTERVAL_MS}, so a page a short-lived launcher wrote does not outlive
 * its lifetime by more than one interval. The timer never holds the process open; the returned
 * function stops it at shutdown.
 */
export function startBrowserHandoffSweeper(
  directories: readonly string[],
  sink?: SecurityLogSink,
): () => void {
  const unique = [...new Set(directories)];
  const sweep = (): void => {
    for (const directory of unique) sweepBrowserHandoffPages(directory, Date.now(), sink);
  };
  sweep();
  const timer = setInterval(sweep, BROWSER_HANDOFF_SWEEP_INTERVAL_MS);
  timer.unref();
  return (): void => {
    clearInterval(timer);
  };
}

// The one-shot browser handoff page (ADR-0141). A pairing URL carries a single-use attestation in
// its fragment, and a process's argument list is readable by every process of the same OS user
// (`KERN_PROCARGS2` on macOS, the PEB on Windows), a confined run included. So no opener ever gets
// the pairing URL as an argument: it gets the `file:` URL of an owner-only page in Keiko's own
// state, which forwards the browser to the pairing URL. Native runs cannot read that directory.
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
import {
  activityLogEvent,
  defineActivityLogOperation,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { emitSecurityLogEvent, securityErrorKind, type SecurityLogSink } from "./log-port.js";
import { protectWindowsOwnerPrivateFile } from "./windows-owner-private.js";

/** How long a page waits for its browser before it is removed. */
export const BROWSER_HANDOFF_PAGE_TTL_MS = 60_000;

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
  /** Where Windows' DACL tool reports a refusal. Required on Windows. */
  readonly securityLogSink?: SecurityLogSink | undefined;
  /** Test seam: Keiko's owner-private DACL primitive. */
  readonly protectDirectory?: typeof protectWindowsOwnerPrivateFile | undefined;
}

/**
 * Makes the handoff directory owner-only before a page is written into it. POSIX modes do that
 * where they apply; on Windows they mean nothing, so the directory, a real local directory and no
 * reparse point, gets Keiko's owner-private DACL, which every page below it inherits.
 */
function privateHandoffDirectory(directory: string, options: BrowserHandoffPageOptions): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = lstatSync(directory);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new TypeError("browser-handoff-directory-invalid");
  }
  if ((options.platform ?? process.platform) !== "win32") {
    chmodSync(directory, 0o700);
    return;
  }
  if (options.securityLogSink === undefined) throw new TypeError("browser-handoff-sink-required");
  (options.protectDirectory ?? protectWindowsOwnerPrivateFile)(directory, {
    inheritToChildren: true,
    securityLogSink: options.securityLogSink,
  });
}

/**
 * Writes a one-shot page that forwards to `url`, an exact loopback HTTP URL, and returns its
 * `file:` URL. The directory is made owner-only first; the page never overwrites a file, and is
 * removed once its browser has had its time: by this process's timer, or, where the writer exits
 * first, by the BFF's sweeper ({@link startBrowserHandoffSweeper}) or the next handoff's sweep.
 */
export function writeBrowserHandoffPage(
  directory: string,
  url: string,
  options: BrowserHandoffPageOptions = {},
): string {
  const target = new URL(url);
  if (target.protocol !== "http:" || !LOOPBACK_HOSTS.has(target.hostname)) {
    throw new TypeError("browser-handoff-url-invalid");
  }
  privateHandoffDirectory(directory, options);
  sweepBrowserHandoffPages(directory, options.now ?? Date.now(), options.securityLogSink);
  const page = join(directory, `handoff-${randomBytes(16).toString("hex")}.html`);
  writeFileSync(page, pageFor(target.href), { mode: 0o600, flag: "wx" });
  setTimeout(() => {
    unlink(page, () => undefined);
  }, BROWSER_HANDOFF_PAGE_TTL_MS).unref();
  return pathToFileURL(page).href;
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

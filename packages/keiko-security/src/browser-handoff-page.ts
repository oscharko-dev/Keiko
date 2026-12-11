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
  statSync,
  unlink,
  writeFileSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { SecurityLogSink } from "./log-port.js";
import { protectWindowsOwnerPrivateFile } from "./windows-owner-private.js";

/** How long a page waits for its browser before it is removed. */
export const BROWSER_HANDOFF_PAGE_TTL_MS = 60_000;

const PAGE_NAME = /^handoff-[0-9a-f]{32}\.html$/u;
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

/** Removes the pages a browser never needed again, whoever wrote them; a missing directory is empty. */
export function sweepBrowserHandoffPages(directory: string, now = Date.now()): void {
  let names: readonly string[];
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    if (!PAGE_NAME.test(name)) continue;
    const path = join(directory, name);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat !== undefined && now - stat.mtimeMs >= BROWSER_HANDOFF_PAGE_TTL_MS) {
      rmSync(path, { force: true });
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
  sweepBrowserHandoffPages(directory, options.now ?? Date.now());
  const page = join(directory, `handoff-${randomBytes(16).toString("hex")}.html`);
  writeFileSync(page, pageFor(target.href), { mode: 0o600, flag: "wx" });
  setTimeout(() => {
    unlink(page, () => undefined);
  }, BROWSER_HANDOFF_PAGE_TTL_MS).unref();
  return pathToFileURL(page).href;
}

/**
 * The long-lived owner's cleanup: sweeps each directory now and once per page lifetime, so a page
 * a short-lived launcher wrote does not outlive its time. The timer never holds the process open.
 */
export function startBrowserHandoffSweeper(directories: readonly string[]): () => void {
  const unique = [...new Set(directories)];
  const sweep = (): void => {
    for (const directory of unique) sweepBrowserHandoffPages(directory);
  };
  sweep();
  const timer = setInterval(sweep, BROWSER_HANDOFF_PAGE_TTL_MS);
  timer.unref();
  return (): void => {
    clearInterval(timer);
  };
}

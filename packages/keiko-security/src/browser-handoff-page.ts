// The one-shot browser handoff page (ADR-0141). A pairing URL carries a single-use attestation in
// its fragment, and a process's argument list is readable by every process of the same OS user
// (`KERN_PROCARGS2` on macOS, the PEB on Windows), a confined run included. So no opener ever gets
// the pairing URL as an argument: it gets the `file:` URL of an owner-only page in Keiko's own
// state, which forwards the browser to the pairing URL. Native runs cannot read that directory.
//
// keiko-security owns it because the CLI and the server both open browsers and both import it.

import {
  chmodSync,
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

/** Removes the pages a browser never needed again, whoever wrote them. */
function sweepExpiredPages(directory: string, now: number): void {
  for (const name of readdirSync(directory)) {
    if (!PAGE_NAME.test(name)) continue;
    const path = join(directory, name);
    const stat = statSync(path, { throwIfNoEntry: false });
    if (stat !== undefined && now - stat.mtimeMs >= BROWSER_HANDOFF_PAGE_TTL_MS) {
      rmSync(path, { force: true });
    }
  }
}

/**
 * Writes a one-shot page that forwards to `url`, an exact loopback HTTP URL, and returns its
 * `file:` URL. The directory is created owner-only; the page is owner-only, never overwrites a
 * file, and is removed once its browser has had its time.
 */
export function writeBrowserHandoffPage(directory: string, url: string, now = Date.now()): string {
  const target = new URL(url);
  if (target.protocol !== "http:" || !LOOPBACK_HOSTS.has(target.hostname)) {
    throw new TypeError("browser-handoff-url-invalid");
  }
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  chmodSync(directory, 0o700);
  sweepExpiredPages(directory, now);
  const page = join(directory, `handoff-${randomBytes(16).toString("hex")}.html`);
  writeFileSync(page, pageFor(target.href), { mode: 0o600, flag: "wx" });
  // A page this timer cannot remove is removed by the next handoff's sweep; its attestation is
  // single-use and expires on its own.
  setTimeout(() => {
    unlink(page, () => undefined);
  }, BROWSER_HANDOFF_PAGE_TTL_MS).unref();
  return pathToFileURL(page).href;
}

// Document corpus lab (#4836): the download step, separate from the run.
//
// Fetches every entry of the validated list into the cache, named by its SHA-256. HTTPS only, at
// most three redirects (each again HTTPS), a hard byte cap at the declared size while streaming, and
// the digest is checked before an atomic rename into the cache. A verified cached file is not
// fetched again. Downloads are untrusted data: nothing here opens or parses them.
import { clearTimeout, setTimeout } from "node:timers";
import { URL } from "node:url";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

export const MAX_REDIRECTS = 3;
// A transfer that delivers no byte for this long is given up as not available.
const DEFAULT_STALL_MS = 120_000;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** A refusal the lab names by a closed status; the message never carries document bytes. */
class DownloadRefusal extends Error {
  constructor(status, detail) {
    super(detail);
    this.name = "DownloadRefusal";
    this.status = status;
  }
}

export async function sha256OfFile(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export function cachePathFor(cacheDir, entry) {
  return join(cacheDir, entry.sha256);
}

/** True when the cached copy exists and still has the pinned digest. */
export async function isCachedAndVerified(cacheDir, entry) {
  const path = cachePathFor(cacheDir, entry);
  if (!existsSync(path)) return false;
  return (await sha256OfFile(path)) === entry.sha256;
}

/**
 * Discards a body the lab will not read. A body the remote side already broke rejects the discard;
 * that is the address's failure, named by the refusal that follows, never a lab failure.
 */
async function discardBody(response) {
  await response.body?.cancel().catch(() => undefined);
}

function nextAddress(response, current) {
  const location = response.headers.get("location");
  if (location === null) throw new DownloadRefusal("not-available", "redirect without a target");
  let target;
  try {
    target = new URL(location, current);
  } catch {
    // The address comes from the remote server: a malformed one refuses this entry, not the lab.
    throw new DownloadRefusal("redirect-refused", "redirect to a malformed address");
  }
  if (target.protocol !== "https:") {
    throw new DownloadRefusal("redirect-refused", "redirect to a non-https address");
  }
  // The list refuses credentials in an address; a redirect may not bring them in either.
  if (target.username !== "" || target.password !== "") {
    throw new DownloadRefusal("redirect-refused", "redirect to an address with credentials");
  }
  return target;
}

/** Fetches the address, following at most MAX_REDIRECTS redirects that stay on HTTPS. */
export async function fetchFollowing(address, fetchImpl, signal) {
  let current = new URL(address);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    let response;
    try {
      // The bytes as stored: no transfer encoding, so a size the server announces is the file's own.
      const headers = { "accept-encoding": "identity" };
      response = await fetchImpl(current, { redirect: "manual", signal, headers }); // NOSONAR typescript:S9382 -- each hop depends on the previous answer.
    } catch {
      throw new DownloadRefusal("not-available", "the address did not answer");
    }
    if (!REDIRECT_STATUSES.has(response.status)) return response;
    await discardBody(response);
    current = nextAddress(response, current);
  }
  throw new DownloadRefusal("redirect-refused", `more than ${String(MAX_REDIRECTS)} redirects`);
}

function declaredLengthProblem(response, entry) {
  const header = response.headers.get("content-length");
  // A server that encodes anyway announces the encoded length: only the streamed cap on the decoded
  // bytes can judge the size then.
  const encoding = response.headers.get("content-encoding");
  if (header === null || (encoding !== null && encoding !== "identity")) return undefined;
  const length = Number(header);
  return Number.isFinite(length) && length > entry.sizeBytes ? length : undefined;
}

/**
 * The response body, with a broken or stalled stream named `not-available`. Errors of the local
 * file stay as they are: a full disk is a lab failure, never a gone address.
 */
async function* guardedBody(body) {
  const iterator = body[Symbol.asyncIterator]();
  for (;;) {
    let step;
    try {
      step = await iterator.next(); // NOSONAR typescript:S9382 -- the stream yields one chunk at a time.
    } catch {
      throw new DownloadRefusal("not-available", "the transfer stopped before the end");
    }
    if (step.done === true) return;
    yield step.value;
  }
}

async function writeCapped(body, file, entry, stall) {
  const hash = createHash("sha256");
  let written = 0;
  for await (const chunk of guardedBody(body)) {
    stall.touch();
    written += chunk.byteLength;
    if (written > entry.sizeBytes) {
      throw new DownloadRefusal("size-exceeded", "the transfer passed the declared size");
    }
    hash.update(chunk);
    // `writeFile` on the open handle appends until every byte is stored; `write` may store fewer.
    await file.writeFile(chunk); // NOSONAR typescript:S9382 -- chunks are written in order, one at a time.
  }
  return { written, digest: hash.digest("hex") };
}

const SYSTEM_TIMERS = { setTimeout, clearTimeout };

function stallGuard(controller, stallMs, timers) {
  let timer;
  const touch = () => {
    timers.clearTimeout(timer);
    timer = timers.setTimeout(() => controller.abort(), stallMs);
  };
  touch();
  return { touch, stop: () => timers.clearTimeout(timer) };
}

function checkTransfer({ written, digest }, entry) {
  if (written !== entry.sizeBytes) {
    throw new DownloadRefusal("size-mismatch", "the transfer ended at another size");
  }
  if (digest !== entry.sha256) {
    throw new DownloadRefusal("checksum-mismatch", "the digest differs from the pinned one");
  }
}

async function streamIntoPart(response, partPath, entry, stall) {
  const file = await open(partPath, "wx");
  try {
    return await writeCapped(response.body, file, entry, stall);
  } finally {
    await file.close();
  }
}

async function transfer(entry, partPath, { fetchImpl, stallMs, timers }) {
  const controller = new globalThis.AbortController();
  const stall = stallGuard(controller, stallMs, timers);
  try {
    const response = await fetchFollowing(entry.url, fetchImpl, controller.signal);
    if (response.status !== 200 || response.body === null) {
      await discardBody(response);
      throw new DownloadRefusal("not-available", `the address answered ${String(response.status)}`);
    }
    if (declaredLengthProblem(response, entry) !== undefined) {
      await discardBody(response);
      throw new DownloadRefusal("size-exceeded", "the announced size is over the declared size");
    }
    checkTransfer(await streamIntoPart(response, partPath, entry, stall), entry);
  } finally {
    stall.stop();
    // Ends a body left half read, for example after the size cap refused it.
    controller.abort();
  }
}

/** Downloads one entry into the cache; returns its closed status. */
export async function downloadEntry(
  entry,
  { cacheDir, fetchImpl = globalThis.fetch, stallMs = DEFAULT_STALL_MS, timers = SYSTEM_TIMERS },
) {
  if (await isCachedAndVerified(cacheDir, entry)) return { id: entry.id, status: "cached" };
  rmSync(cachePathFor(cacheDir, entry), { force: true });
  const partPath = join(cacheDir, `${entry.sha256}.part-${randomUUID()}`);
  try {
    await transfer(entry, partPath, { fetchImpl, stallMs, timers });
    renameSync(partPath, cachePathFor(cacheDir, entry));
    return { id: entry.id, status: "downloaded" };
  } catch (error) {
    // Only the lab's own refusals are an entry's status; any other error (the local disk, a file
    // held by another program) ends the download as a lab failure with exit code 2.
    if (!(error instanceof DownloadRefusal)) throw error;
    return { id: entry.id, status: error.status, detail: error.message };
  } finally {
    rmSync(partPath, { force: true });
  }
}

/** Downloads every entry, one after the other, and reports each with a PASS or FAIL line. */
export async function downloadCorpus(corpus, { cacheDir, fetchImpl, stallMs, log = console.log }) {
  mkdirSync(cacheDir, { recursive: true });
  const report = [];
  for (const entry of corpus.documents) {
    const outcome = await downloadEntry(entry, { cacheDir, fetchImpl, stallMs }); // NOSONAR typescript:S9382 -- one transfer at a time keeps the byte caps meaningful.
    const ok = outcome.status === "cached" || outcome.status === "downloaded";
    log(
      `${ok ? "PASS" : "FAIL"} ${entry.id}: ${outcome.status}${outcome.detail ? ` (${outcome.detail})` : ""}`,
    );
    report.push(outcome);
  }
  return report;
}

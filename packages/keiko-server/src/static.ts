// Path-traversal-safe static file serving of the exported UI (ADR-0011 D5/D6). The BFF serves only
// files contained within `dist/ui/static/`. The request path is decoded, normalized, and resolved
// against the static root; the resolved path must remain inside the root or the request is refused.
// There is no shell and no user-controlled path beyond the contained root.

import { createReadStream } from "node:fs";
import { lstat } from "node:fs/promises";
import { join, normalize, resolve, sep, extname } from "node:path";
import type { ServerResponse } from "node:http";
import { createGzip } from "node:zlib";

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  // Browsers refuse a module script or worker under any other type; the PDF preview's worker is one.
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  // `.webmanifest` is the W3C Web App Manifest media type; browsers refuse to treat a JSON
  // payload as a manifest under any other Content-Type, so this mapping is load-bearing for
  // PWA installability (ADR-0024 D4, issue #123).
  ".webmanifest": "application/manifest+json",
};

export function contentTypeFor(filePath: string): string {
  return CONTENT_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function isImmutableAsset(filePath: string): boolean {
  return filePath.includes(`${sep}_next${sep}static${sep}`);
}

function isCompressible(filePath: string): boolean {
  return [".html", ".js", ".mjs", ".css", ".json", ".txt", ".svg", ".webmanifest"].includes(
    extname(filePath).toLowerCase(),
  );
}

function acceptsGzip(acceptEncoding: string | readonly string[] | undefined): boolean {
  let value = "";
  if (typeof acceptEncoding === "string") {
    value = acceptEncoding;
  } else if (acceptEncoding !== undefined) {
    value = acceptEncoding.join(",");
  }
  return value
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .some((item) => item === "gzip" || item.startsWith("gzip;"));
}

// Resolves a URL pathname to an absolute path strictly contained within `root`, or `undefined` when
// the request escapes the root (traversal) or cannot be decoded. Containment is enforced on the
// resolved, normalized path: it must equal `root` or start with `root + sep`.
export function resolveContainedPath(root: string, pathname: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) {
    return undefined;
  }
  // Containment is enforced below on the resolved path, so traversal segments cannot escape the
  // root regardless of their position; `normalize` only collapses redundant separators here.
  const candidate = resolve(join(root, normalize(decoded)));
  const containedRoot = resolve(root);
  if (candidate !== containedRoot && !candidate.startsWith(containedRoot + sep)) {
    return undefined;
  }
  return candidate;
}

// Streams the file at `filePath` with the correct content type. Returns false when the path is not
// a regular file (caller then falls back to the SPA index or a 404). Uses `lstat` (not `stat`) so a
// symlink planted in the static root is NOT followed: a regular file is served, a symlink is refused
// even when it points back inside the root — matching the audit store's never-follow-a-symlink rule
// (defense in depth; the export pipeline emits only regular files).
export async function serveFile(
  res: ServerResponse,
  filePath: string,
  acceptEncoding?: string | readonly string[],
): Promise<boolean> {
  let info;
  try {
    info = await lstat(filePath);
  } catch {
    return false;
  }
  if (info.isSymbolicLink() || !info.isFile()) {
    return false;
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", contentTypeFor(filePath));
  res.setHeader(
    "Cache-Control",
    isImmutableAsset(filePath) ? "public, max-age=31536000, immutable" : "no-cache",
  );
  if (acceptsGzip(acceptEncoding) && info.size >= 1024 && isCompressible(filePath)) {
    res.setHeader("Content-Encoding", "gzip");
    res.setHeader("Vary", "Accept-Encoding");
    createReadStream(filePath).pipe(createGzip()).pipe(res);
    return true;
  }
  res.setHeader("Content-Length", info.size);
  createReadStream(filePath).pipe(res);
  return true;
}

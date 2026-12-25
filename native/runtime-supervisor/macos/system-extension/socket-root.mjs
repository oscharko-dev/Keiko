// Where the qualification of the runtime monitor puts its private sockets. A unix socket path on
// macOS holds 103 bytes, and TMPDIR may be any length, so the folder lies directly under /tmp.
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";

export const SOCKET_PATH_LIMIT = 103;

export function socketRoot() {
  return mkdtemp("/tmp/keiko-monitor-");
}

/** The socket `name` in `root`; a path the system would refuse is named as the reason. */
export function socketPath(root, name) {
  const path = join(root, name);
  const bytes = Buffer.byteLength(path);
  assert.ok(
    bytes <= SOCKET_PATH_LIMIT,
    `the socket path has ${String(bytes)} bytes, a unix socket takes ${String(SOCKET_PATH_LIMIT)}: ${path}`,
  );
  return path;
}

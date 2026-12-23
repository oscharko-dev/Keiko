// Reads and packs one uploaded file in a thread of its own; see pack.mjs.

import { constants, openSync, readFileSync, closeSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

import { pack, sha256 } from "./pack.mjs";

// The jobs wrote these files. A link among them could name any file of this account.
const file = openSync(workerData.path, constants.O_RDONLY | constants.O_NOFOLLOW);
try {
  const bytes = readFileSync(file);
  const { kind, bytes: packed, shared } = pack(bytes);
  parentPort.postMessage({
    kind,
    packed,
    shared,
    sha256: sha256(bytes),
    size: bytes.length,
  });
} finally {
  closeSync(file);
}

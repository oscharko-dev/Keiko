import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBytes, streamReader } from "../../protocol-harness.mjs";

const [monitorFixture, otherFixture] = process.argv.slice(2);
assert.ok(monitorFixture && otherFixture, "two fixture binaries are required");
const root = await mkdtemp(join(tmpdir(), "keiko-monitor-proof-"));

async function signFixture(fixture, name) {
  const image = join(root, name);
  await copyFile(fixture, image);
  execFileSync(
    "/usr/bin/codesign",
    [
      "--force",
      "--sign",
      "-",
      "--timestamp=none",
      "--identifier",
      "com.oscharko.keiko.qualification-fixture",
      image,
    ],
    { timeout: 10_000, stdio: "inherit" },
  );
  return image;
}

async function probe(monitor, name, candidate, status, expectedRefusal) {
  // A unix socket path takes 103 bytes and TMPDIR may be any length, so both sides start in the
  // private folder and name the socket alone.
  const listener = spawn(monitor, ["--listener", name, status], {
    cwd: root,
    stdio: ["pipe", "pipe", "pipe"],
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  const exited = once(listener, "close");
  const diagnostics = [];
  listener.stderr.on("data", (chunk) => diagnostics.push(chunk));
  try {
    const identity = await Promise.race([
      readBytes(streamReader(listener.stdout), 17),
      exited.then(() => {
        throw new Error("monitor fixture exited before its socket was ready");
      }),
    ]);
    assert.match(identity.toString("ascii"), /^[0-9a-f]{16}\n$/u);
    assert.equal(Number.parseInt(identity.subarray(0, 8).toString("ascii"), 16), listener.pid);
    const result = spawnSync(monitor, [candidate, name], {
      cwd: root,
      encoding: "utf8",
      timeout: 5_000,
      maxBuffer: 4096,
    });
    assert.ifError(result.error);
    if (expectedRefusal === undefined) {
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, identity.toString("ascii"));
      assert.equal(result.stderr, "");
    } else {
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.equal(
        result.stderr,
        `keiko-system-extension-manager: qualification failed: ${expectedRefusal}\n`,
      );
    }
    listener.stdin.end();
    assert.deepEqual(await exited, [0, null], "monitor fixture did not close cleanly");
    assert.equal(Buffer.concat(diagnostics).length, 0);
  } finally {
    // After a failure the listener only has to end; its own exit must not replace the reason.
    listener.stdin.end();
    await exited;
  }
}

try {
  const monitor = await signFixture(monitorFixture, "monitor-proof-0");
  const otherCandidate = await signFixture(otherFixture, "monitor-proof-1");
  await probe(monitor, "same", monitor, "active");
  await probe(
    monitor,
    "other",
    otherCandidate,
    "active",
    "monitor peer does not prove the candidate signature",
  );
  await probe(monitor, "starting", monitor, "starting", "candidate monitor is not active");
} finally {
  await rm(root, { force: true, recursive: true });
}

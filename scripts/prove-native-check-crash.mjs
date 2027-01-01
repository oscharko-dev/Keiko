import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout, clearTimeout, setInterval, clearInterval } from "node:timers";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, resolve, dirname } from "node:path";
import assert from "node:assert/strict";
// From the checkout after a targeted server build. Only the server this fixture forks
// receives SIGKILL. Its producer ends itself on a private file handshake or the fail-safe timer.
// The parent starts the server inside its own temporary folder, and that folder is inherited, so
// every child names these files itself and none takes a path from the command line.
const self = fileURLToPath(import.meta.url);
const base = resolve(dirname(self), "../packages/keiko-server/dist");
const LEDGER = "ledger.sqlite";
const END = "ledger.sqlite.end";
const EXIT = "ledger.sqlite.end.exit";
async function loadStore() {
  const load = (module) => import(pathToFileURL(join(base, module)));
  const { createCodingRuntimeRunStore } = await load(
    "coding-runtime/codingRuntimeSnapshotStore.js",
  );
  const { runMigrations } = await load("store/schema.js");
  return (file) => {
    const db = new DatabaseSync(file);
    runMigrations(db);
    return [db, createCodingRuntimeRunStore(db).nativeVerification];
  };
}
function waitForMarker(file) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      clearInterval(timer);
      reject(new Error("Fixture handshake stalled"));
    }, 90000);
    const timer = setInterval(() => {
      if (!existsSync(file)) return;
      clearTimeout(timeout);
      clearInterval(timer);
      resolve();
    }, 30);
  });
}

if (process.argv[2] === "producer") {
  process.stdout.write("ready");
  await waitForMarker(END);
  process.stdout.write("done");
} else if (process.argv[2] === "supervisor") {
  const child = spawn(process.execPath, [self, "producer"], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  await once(child, "spawn");
  child.unref();
  await waitForMarker(EXIT);
} else if (process.argv[2] === "server") {
  const open = await loadStore();
  const [, ledger] = open(LEDGER);
  const nested = process.env.PROOF_TREE === "1";
  const runtime = spawn(process.execPath, [self, nested ? "supervisor" : "producer"], {
    stdio: ["ignore", "inherit", "inherit"],
  });
  await once(runtime, "spawn");
  ledger.track("fixture-run", runtime.pid);
  assert.equal(typeof ledger.acquire("folder", "fixture-run"), "function");
  const exited = once(runtime, "exit");
  process.send("committed");
  if (nested) {
    writeFileSync(EXIT, "");
    await exited;
    process.send("gone");
  }
  await once(process, "message");
  throw new Error("unexpected graceful exit");
} else {
  const dir = mkdtempSync(
    join(resolve(process.env.KEIKO_CRASH_PROOF_DIR ?? dirname(self)), "crash-"),
  );
  const file = join(dir, LEDGER);
  const open = await loadStore();
  const server = fork(self, ["server"], {
    cwd: dir,
    stdio: ["pipe", "pipe", "inherit", "ipc"],
  });
  const serverExit = once(server, "exit");
  const deadline = setTimeout(() => {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    writeFileSync(join(dir, END), "");
    throw new Error("producer or server failed to acknowledge");
  }, 60000);
  const rootGone = new Promise((resolve) =>
    server.on("message", (m) => {
      if (m === "gone") resolve();
    }),
  );
  const treeEnd = once(server.stdout, "end");
  let observed = "";
  server.stdout.on("data", (chunk) => {
    observed += chunk.toString();
  });
  try {
    const [[committed], [ready]] = await Promise.all([
      once(server, "message"),
      once(server.stdout, "data"),
    ]);
    assert.equal(committed, "committed");
    assert.equal(ready.toString(), "ready");
    {
      using ledger = new DatabaseSync(file);
      const proof = ledger
        .prepare("SELECT owner_pid, owner_started FROM coding_native_checks")
        .get();
      assert.ok(proof.owner_pid > 0 && /^(>=)?[1-9]\d{0,19}$/.test(proof.owner_started));
      console.log("process instance durable before kill");
    }
    if (process.env.PROOF_TREE === "1") await rootGone;
    assert(server.kill("SIGKILL"));
    const [code, signal] = await serverExit;
    assert(signal === "SIGKILL" || (process.platform === "win32" && code !== 0));
    function probe(expected) {
      const [db, gate] = open(file);
      try {
        const rows = db.prepare("SELECT count(*) AS held FROM coding_native_checks").get();
        assert.equal(rows.held, Number(expected));
        const busy = gate.busy("folder");
        // On Windows no process list is read before the crash, so the survivor has no exact identity.
        const heldReason =
          process.env.PROOF_TREE === "1" || process.platform === "win32"
            ? "verification-unconfirmed"
            : "verification-running";
        assert.equal(gate.blockReason("folder"), expected ? heldReason : undefined);
        console.log({
          busy,
          other: gate.busy("other"),
          reason: gate.blockReason("folder"),
        });
        assert.equal(gate.busy("other"), false);
        assert.equal(busy, expected);
      } finally {
        db.close();
      }
    }
    assert.equal(observed, "ready");
    probe(true);
    writeFileSync(join(dir, END), "", { flag: "wx" });
    await treeEnd;
    assert.equal(observed, "readydone");
    probe(false);
    console.log(process.platform, "hard crash, live producer, same-boot release passed");
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGKILL");
    writeFileSync(join(dir, END), "");
    await treeEnd;
    clearTimeout(deadline);
    // Windows keeps a folder while a process that ran in it is still ending.
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

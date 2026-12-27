// Loaded only in the lab's disposable support process. The OS or Node permission
// model denies networking independently of these counters, even if a call is swallowed.
import children from "node:child_process";
import { Socket as Datagram } from "node:dgram";
import { realpathSync, writeSync } from "node:fs";
import { createServer, Socket } from "node:net";
import { syncBuiltinESMExports } from "node:module";
import dns from "node:dns";
import { isMainThread } from "node:worker_threads";

function attempted() {
  writeSync(3, "attempt\n");
  throw new Error("desktop-network-attempt");
}

// Keiko publishes an export with its installed directory-mutation helper. Its
// child gets the same network denial, observer and pipe, with no spawn permission.
function watchPublication() {
  const { spawnSync } = children;
  children.spawnSync = (command, args, options) => {
    if (
      command !== process.execPath ||
      args.length !== 1 ||
      realpathSync(args[0]) !== process.env.KEIKO_RELEASE_LAB_HELPER ||
      options.shell
    )
      return attempted();
    const flags = [
      "--permission",
      "--allow-fs-read=*",
      "--allow-fs-write=" + process.env.KEIKO_RELEASE_LAB_ROOT,
      "--import",
      import.meta.url,
    ];
    return spawnSync(command, [...flags, ...args], {
      ...options,
      env: { ...process.env, KEIKO_RELEASE_LAB_OFFLINE: "helper" },
      stdio: [...options.stdio, 3],
    });
  };
  for (const name of ["spawn", "exec", "execSync", "execFile", "execFileSync", "fork"])
    children[name] = attempted;
}

// Before installing any observer, require the macOS export process to be
// unable even to bind an ephemeral loopback listener. No external traffic.
function deniedByKernel() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error) => {
      if (error.code === "EPERM" || error.code === "EACCES") resolve();
      else reject(new Error("desktop-sandbox-probe"));
    });
    server.listen(0, "127.0.0.1", () => {
      server.close();
      reject(new Error("desktop-not-offline"));
    });
  });
}

async function observe() {
  if (process.platform === "darwin" && process.env.KEIKO_RELEASE_LAB_OFFLINE === "export")
    await deniedByKernel();
  else if (process.permission?.has("net") !== false) throw new Error("desktop-not-offline");
  Socket.prototype.connect = attempted;
  Datagram.prototype.connect = attempted;
  Datagram.prototype.send = attempted;
  dns.lookup = attempted;
  dns.promises.lookup = attempted;
  globalThis.fetch = attempted;
  if (process.env.KEIKO_RELEASE_LAB_OFFLINE === "export") watchPublication();
  syncBuiltinESMExports();
  if (process.env.KEIKO_RELEASE_LAB_OFFLINE !== "helper") writeSync(3, "offline\n");
  if (process.env.KEIKO_RELEASE_LAB_OFFLINE === "control")
    void globalThis.fetch("http://127.0.0.1/");
}

if (isMainThread && process.env.KEIKO_RELEASE_LAB_OFFLINE) await observe();

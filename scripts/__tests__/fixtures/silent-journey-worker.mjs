// A journey runner whose worker connects to custody and never registers. Started without an argument
// it is the runner: it starts the silent worker, waits until that one is connected and then fails.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";
import { clearInterval, setInterval } from "node:timers";
import { fileURLToPath } from "node:url";

const SILENT_WORKER = "silent-worker";

if (process.argv[2] === SILENT_WORKER) {
  const { port } = JSON.parse(process.env.KEIKO_JOURNEY_WORKER_CUSTODY);
  const link = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
  link.resume();
  await once(link, "connect");
  // It ignores the runner's half-close. Only the full end of custody closes this connection.
  const custodyEnded = setInterval(() => link.write("-"), 20);
  link.once("error", () => {
    clearInterval(custodyEnded);
    process.exit(0);
  });
  process.send("connected");
  process.disconnect();
} else {
  const worker = spawn(process.execPath, [fileURLToPath(import.meta.url), SILENT_WORKER], {
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    windowsHide: true,
  });
  await once(worker, "message");
  process.exit(1);
}

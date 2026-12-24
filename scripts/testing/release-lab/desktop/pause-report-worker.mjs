// Preloaded only by the disposable LAB-0151 server and its workers. The held
// worker reads the installed report selection and pauses before requesting
// preparation. Only the application's normal cancellation can retire it.
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { URL } from "node:url";
import threads, { isMainThread, parentPort, threadId, workerData } from "node:worker_threads";

const root = process.env.KEIKO_RELEASE_LAB_REPORT_GATE;
const workerUrl = process.env.KEIKO_RELEASE_LAB_REPORT_WORKER;
const gateField = "keikoReleaseLabReportGate";

function armed(filename, work) {
  if (
    !(filename instanceof URL) ||
    filename.href !== workerUrl ||
    work?.stateDir !== process.env.KEIKO_STATE_DIR ||
    typeof work?.correlationId !== "string"
  )
    return false;
  const file = join(root, "armed");
  let selected;
  try {
    selected = readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (selected !== work.correlationId) return false;
  unlinkSync(file);
  return true;
}

function mark(name, id) {
  const marker = join(root, name);
  if (existsSync(marker)) throw new Error("desktop-duplicate-report-worker-marker");
  const stage = marker + ".stage";
  writeFileSync(stage, String(id), { flag: "wx", mode: 0o600 });
  renameSync(stage, marker);
}

function observeThreadExit() {
  const NativeWorker = threads.Worker;
  threads.Worker = class ReportWorker extends NativeWorker {
    constructor(filename, options) {
      const hold = armed(filename, options?.workerData);
      super(
        filename,
        hold ? { ...options, workerData: { ...options.workerData, [gateField]: root } } : options,
      );
      if (hold) {
        const id = this.threadId;
        this.once("exit", () => mark("exited", id));
      }
    }
  };
  syncBuiltinESMExports();
}

function holdPreparation() {
  const post = parentPort.postMessage.bind(parentPort);
  parentPort.postMessage = (message, ...rest) => {
    if (message?.kind === "prepare" && message.correlationId === workerData.correlationId) {
      mark("held", threadId);
      return;
    }
    return post(message, ...rest);
  };
}

if (root && workerUrl) {
  if (isMainThread) observeThreadExit();
  else if (parentPort && workerData?.[gateField] === root) holdPreparation();
}

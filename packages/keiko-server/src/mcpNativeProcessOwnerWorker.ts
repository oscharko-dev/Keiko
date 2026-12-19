import { parentPort, workerData } from "node:worker_threads";
import {
  discoverMcpNativeOwnerArtifact,
  type NativeOwnerDiscoveryMessage,
} from "./mcpNativeProcessOwner.js";
import { createServerLogger, setServerLogger, type ServerLogSink } from "./observability/index.js";

const port = parentPort;
if (port === null) throw new TypeError("MCP native owner discovery requires a parent port");

const env = workerData as NodeJS.ProcessEnv;
const log: ServerLogSink = {
  write: (event): void => {
    port.postMessage({ kind: "activity", event } satisfies NativeOwnerDiscoveryMessage);
  },
};
// Lower-level Windows volume checks use the process logger. Forward those registered lines as well.
setServerLogger(createServerLogger({ sink: log, level: "debug" }));
const artifact = discoverMcpNativeOwnerArtifact(
  env,
  {
    record: (record): void => {
      port.postMessage({ kind: "diagnostic", record } satisfies NativeOwnerDiscoveryMessage);
    },
  },
  log,
);
port.postMessage({ kind: "settled", artifact } satisfies NativeOwnerDiscoveryMessage);

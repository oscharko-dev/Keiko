// The fixed worker program of the custody tests. It reports that its own code runs, which custody
// permits only after the runner holds the worker, and then follows one closed mode.
import { setInterval } from "node:timers";

const MODES = {
  idle: () => setInterval(() => undefined, 1_000),
  busy: () => {
    for (;;);
  },
  exit: () => process.exit(0),
  "report-environment": () => process.exit("KEIKO_JOURNEY_WORKER_CUSTODY" in process.env ? 3 : 0),
};

const mode = MODES[process.argv[2]];
if (mode === undefined) throw new Error("unknown journey worker mode");
process.send("ready", mode);

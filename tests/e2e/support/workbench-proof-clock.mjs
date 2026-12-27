// Only the dedicated uf-4630 BFF loads this preloader. The app, its listeners and the rest of the
// smoke suite have no clock-control route. Leave timers and network deadlines on elapsed time.
import { mock } from "node:test";

if (process.send === undefined) throw new Error("The time-advance fixture requires private IPC");
// Some owners capture Date.now at composition time, including the pairing freshness check.
let previous = Date.now();
mock.timers.enable({ apis: ["Date"], now: previous });
process.on("message", (now) => {
  if (!Number.isSafeInteger(now) || now <= previous) {
    throw new Error("Expected an advancing BFF wall clock");
  }
  mock.timers.setTime(now);
  previous = now;
  process.send(Date.now());
});
// If the owning worker disappears during a run, the isolated child must not outlive the test.
process.once("disconnect", () => process.exit(1));
// A successful CLI shutdown must be able to exit while the parent awaits its close event.
process.channel.unref();

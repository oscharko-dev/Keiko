import { spawn } from "node:child_process";
import { once } from "node:events";
import { connect } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { openJourneyWorkerCustody } from "../testing/journey-worker-custody.mjs";

const PRELOAD = import.meta.resolve("../testing/journey-worker-custody.mjs");
const children = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill("SIGKILL");
});

// The worker reports that its own code runs, which custody permits only after the runner holds it.
async function startWorker(environment, body) {
  const child = spawn(
    process.execPath,
    ["--import", PRELOAD, "--input-type=module", "-e", `process.send("ready", () => {${body}});`],
    { env: { ...process.env, ...environment }, stdio: ["ignore", "ignore", "ignore", "ipc"] },
  );
  children.push(child);
  await once(child, "message");
  return { child, exited: once(child, "exit") };
}

describe("journey worker custody", () => {
  it("ends a worker with its runner", async () => {
    const custody = await openJourneyWorkerCustody();
    const worker = await startWorker(custody.environment, "setInterval(() => {}, 1_000);");
    worker.child.disconnect();
    await custody.settle();
    expect(await worker.exited).toEqual([1, null]);
  });

  it("terminates a worker that can no longer react", async () => {
    const custody = await openJourneyWorkerCustody({ exitMs: 500 });
    const worker = await startWorker(custody.environment, "for (;;);");
    worker.child.disconnect();
    await custody.settle();
    await worker.exited;
    expect(worker.child.exitCode === null ? worker.child.signalCode : "exited").toBe("SIGKILL");
  });

  it("forgets a worker that ended before the runner did", async () => {
    const custody = await openJourneyWorkerCustody();
    const worker = await startWorker(custody.environment, "process.exit(0);");
    expect(await worker.exited).toEqual([0, null]);
    await custody.settle();
  });

  it("never holds or signals a process that cannot present the journey's token", async () => {
    const custody = await openJourneyWorkerCustody({ exitMs: 100 });
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 1_000)"]);
    children.push(bystander);
    await once(bystander, "spawn");
    const { port } = JSON.parse(Object.values(custody.environment)[0]);
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", () => socket.destroy());
    await once(socket, "connect");
    socket.write(`forged ${String(bystander.pid)}\n`);
    await once(socket, "close");
    await custody.settle();
    expect(bystander.signalCode).toBeNull();
    expect(() => process.kill(bystander.pid, 0)).not.toThrow();
  });
});

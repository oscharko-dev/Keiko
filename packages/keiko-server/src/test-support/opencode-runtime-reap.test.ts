import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { expect, it, vi } from "vitest";
import { stopChild, trackPendingResponse, withRuntimeCleanup } from "./opencode-runtime-reap.js";

it("keeps the original assertion and a separate failed shutdown with its outstanding work", async () => {
  const assertion = new Error("fixture-body-failed");
  const child = spawn(process.execPath, [
    "-e",
    "process.stdin.resume(); process.stdin.on('end', () => process.exit(7))",
  ]);
  await once(child, "spawn");
  const stop = (): Promise<void> =>
    stopChild(child, () => ({ gatewayPending: 1, facadePending: 0 }));
  const outcome: unknown = await withRuntimeCleanup(() => Promise.reject(assertion), stop).catch(
    (failure: unknown) => failure,
  );
  if (!(outcome instanceof AggregateError)) throw new Error("expected-body-and-reap-failures");
  expect(outcome.cause).toBe(assertion);
  expect(outcome.errors).toHaveLength(2);
  expect(outcome.errors[0]).toBe(assertion);
  expect(outcome.errors[1]).toHaveProperty(
    "message",
    expect.stringMatching(/fixture-runtime-reap-failed.*code=7.*signal=none.*gatewayPending=1/u),
  );
});

it("reports an unexpected signal even when the child already exited before cleanup", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
  await expect(stopChild(child, () => ({ gatewayPending: 0, facadePending: 1 }))).rejects.toThrow(
    /code=none signal=SIGKILL reason=already-exited.*facadePending=1/u,
  );
});

it("refuses a premature exit even when the child returned success", async () => {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"]);
  await once(child, "exit");
  await expect(stopChild(child, () => ({ gatewayPending: 0, facadePending: 0 }))).rejects.toThrow(
    /code=0 signal=none reason=already-exited/u,
  );
});

it("propagates the identical assertion after successful cleanup", async () => {
  const assertion = new Error("primary");
  const result = withRuntimeCleanup(
    () => Promise.reject(assertion),
    () => Promise.resolve(),
  );
  await expect(result).rejects.toBe(assertion);
});

it("rejects a failed cleanup even after a successful assertion", async () => {
  const reap = new Error("cleanup");
  const result = withRuntimeCleanup(
    () => Promise.resolve(),
    () => Promise.reject(reap),
  );
  await expect(result).rejects.toBe(reap);
});

it("accepts a clean EOF and waits for the exit event", async () => {
  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"]);
  await once(child, "spawn");
  await stopChild(child, () => ({ gatewayPending: 0, facadePending: 0 }));
  expect(child.exitCode).toBe(0);
  expect(child.signalCode).toBeNull();
});

it("records outstanding work before enforcing the five-second deadline", async () => {
  const script =
    "process.stdin.resume(); setInterval(() => {}, 1_000); process.stdout.write('ready')";
  const child = spawn(process.execPath, ["-e", script]);
  await once(child.stdout, "data");
  let pending = 1;
  child.once("exit", () => {
    pending = 0;
  });
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const finished = once(child.stdin, "finish");
    const result = stopChild(child, () => ({ gatewayPending: pending, facadePending: 0 }));
    const proof = expect(result).rejects.toThrow(
      /code=none signal=SIGKILL reason=deadline stdinFinished=true.*gatewayPending=1/u,
    );
    await finished;
    vi.advanceTimersByTime(4_999);
    expect(child.killed).toBe(false);
    vi.advanceTimersByTime(1);
    await proof;
    expect(pending).toBe(0);
  } finally {
    vi.useRealTimers();
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
});

it("distinguishes the gateway and facade on the same listener until each response closes", () => {
  const pending = { gatewayPending: 0, facadePending: 0 };
  const gateway = new EventEmitter();
  const facade = new EventEmitter();
  trackPendingResponse(pending, "/v1/chat/completions", gateway);
  trackPendingResponse(pending, "/facade/native-policy", facade);
  expect(pending).toEqual({ gatewayPending: 1, facadePending: 1 });
  facade.emit("close");
  facade.emit("close");
  expect(pending).toEqual({ gatewayPending: 1, facadePending: 0 });
  gateway.emit("close");
  expect(pending).toEqual({ gatewayPending: 0, facadePending: 0 });
});

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { fstatSync } from "node:fs";
import { access } from "node:fs/promises";
import { createConnection, createServer, type Server, Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LINUX_GATEWAY_DIAGNOSTIC_FD,
  LINUX_GATEWAY_DIAGNOSTIC_FD_ENV,
  LINUX_GATEWAY_NAMESPACE_DIAGNOSTIC_FD,
  runLinuxGatewayLauncher,
} from "./runtime.js";

const spawnMock = vi.hoisted(() => vi.fn<typeof spawn>());
const accessMock = vi.hoisted(() => vi.fn<typeof access>());
const readNamespace = vi.hoisted(() => vi.fn(() => "pid:[2]"));
const fstatSyncMock = vi.hoisted(() => vi.fn<typeof fstatSync>());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: spawnMock };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, access: accessMock };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, fstatSync: fstatSyncMock, readlinkSync: readNamespace };
});

interface FakeChild {
  readonly child: ChildProcess;
  readonly exit: (code: number | null) => void;
  readonly kill: ReturnType<typeof vi.fn>;
  readonly send: ReturnType<typeof vi.fn>;
}

type SendCallback = (error: Error | null) => void;

const privateEnvironment = new Map(
  [
    LINUX_GATEWAY_DIAGNOSTIC_FD_ENV,
    "KEIKO_LINUX_GATEWAY_HOST_PID_NAMESPACE",
    "NODE_CHANNEL_FD",
    "NODE_CHANNEL_SERIALIZATION_MODE",
  ].map((name) => [name, process.env[name]] as const),
);

function callbackFrom(args: readonly unknown[]): SendCallback | undefined {
  const candidate = args.at(-1);
  return typeof candidate === "function" ? (candidate as SendCallback) : undefined;
}

function fakeChild(): FakeChild {
  const child = new EventEmitter() as ChildProcess;
  const exit = (code: number | null): void => {
    child.emit("exit", code, null);
  };
  const kill = vi.fn((_signal?: string | number): boolean => {
    queueMicrotask(() => {
      exit(null);
    });
    return true;
  });
  const send = vi.fn((...args: unknown[]): boolean => {
    callbackFrom(args)?.(null);
    return true;
  });
  Object.assign(child, { kill, send });
  return { child, exit, kill, send };
}

function exitingChild(code: number): FakeChild {
  const control = fakeChild();
  queueMicrotask(() => {
    control.exit(code);
  });
  return control;
}

function setProcessProperty(name: string, value: unknown): void {
  Object.defineProperty(process, name, { configurable: true, writable: true, value });
}

function installIpcSend(send: (...args: unknown[]) => boolean, connected = false): void {
  setProcessProperty("send", send);
  setProcessProperty("connected", connected);
  setProcessProperty("disconnect", vi.fn());
}

// The launcher reads and listens on the global process, and so does the Vitest worker: faking its
// channel state in place makes the worker's own reports fail and end the worker. Each test therefore
// gets a process of its own that falls back to the real one and has its own events.
function isolateProcess(): void {
  const isolated: unknown = Object.create(process);
  if (typeof isolated !== "object" || isolated === null) throw new Error("process-unavailable");
  const events = new EventEmitter();
  for (const name of ["on", "once", "off", "emit"] as const) {
    Object.defineProperty(isolated, name, { value: events[name].bind(events) });
  }
  vi.stubGlobal("process", isolated);
}

function hostArgs(port: number): readonly string[] {
  return ["host", "bubblewrap", "127.0.0.1", String(port), process.cwd(), process.execPath];
}

function namespaceArgs(backend: "bubblewrap" | "unshare", port: number): readonly string[] {
  return ["namespace", backend, "127.0.0.1", String(port), process.cwd(), process.execPath];
}

function requireSpawnOptions(value: unknown): SpawnOptions {
  if (typeof value !== "object" || value === null) throw new Error("spawn-options-unavailable");
  return value;
}

function clearPrivateEnvironment(): void {
  for (const name of privateEnvironment.keys()) Reflect.deleteProperty(process.env, name);
}

function restorePrivateEnvironment(): void {
  for (const [name, value] of privateEnvironment) {
    if (value === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = value;
  }
}

function listen(server: Server, port = 0): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") reject(new Error("listen-failed"));
      else resolve(address.port);
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) resolve();
      else reject(error);
    });
  });
}

async function reservePort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await close(server);
  return port;
}

describe("Linux gateway launcher in-process orchestration", () => {
  beforeEach(() => {
    spawnMock.mockReset();
    accessMock.mockReset();
    fstatSyncMock.mockReset();
    readNamespace.mockReset();
    isolateProcess();
    setProcessProperty("platform", "linux");
    clearPrivateEnvironment();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    restorePrivateEnvironment();
  });

  it("keeps ordinary gateway commands outside service forwarding", async () => {
    const control = fakeChild();
    spawnMock.mockReturnValue(control.child);
    const run = runLinuxGatewayLauncher(hostArgs(19_983));
    expect(spawnMock.mock.calls[0]?.[2]?.stdio).toEqual([
      "inherit",
      "inherit",
      "inherit",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ipc",
    ]);
    control.child.emit("message", { kind: "ready" });
    control.exit(0);
    await expect(run).resolves.toBe(0);
    expect(control.send).not.toHaveBeenCalled();
  });

  it("transfers only a host-connected gateway socket after the ready handshake", async () => {
    const gateway = createServer();
    const port = await listen(gateway);
    const control = fakeChild();
    control.send.mockImplementation((...args: unknown[]): boolean => {
      const handle = args[1];
      expect(handle).toBeInstanceOf(Socket);
      callbackFrom(args)?.(null);
      if (handle instanceof Socket) handle.destroy();
      queueMicrotask(() => {
        control.exit(0);
      });
      return true;
    });
    spawnMock.mockReturnValue(control.child);
    try {
      const run = runLinuxGatewayLauncher(hostArgs(port));
      control.child.emit("message", { kind: "ready" });
      control.child.emit("message", { kind: "open", connectionId: 1 });
      await expect(run).resolves.toBe(0);
      expect(control.send).toHaveBeenCalledWith(
        { kind: "socket", connectionId: 1 },
        expect.any(Socket),
        expect.any(Function),
      );
    } finally {
      await close(gateway);
    }
  });

  it("fails closed for malformed, premature, duplicated, or handle-bearing IPC messages", async () => {
    const cases: readonly (readonly [unknown, unknown?, boolean?])[] = [
      [{ kind: "open", connectionId: 1 }],
      [{ kind: "ready", extra: true }],
      [{ kind: "ready" }, new Socket()],
      [{ kind: "ready" }, undefined, true],
    ];
    for (const [message, handle, repeated] of cases) {
      const control = fakeChild();
      spawnMock.mockReturnValueOnce(control.child);
      const run = runLinuxGatewayLauncher(hostArgs(19_983));
      if (repeated === true) {
        control.child.emit("message", message);
        control.child.emit("message", message);
      } else {
        control.child.emit("message", message, handle);
      }
      await expect(run).rejects.toThrow("host-relay-failed");
      expect(control.kill).toHaveBeenCalledWith("SIGKILL");
      if (handle instanceof Socket) handle.destroy();
    }
  });

  it("classifies an unavailable upstream and a failed descriptor transfer", async () => {
    const unavailablePort = await reservePort();
    const unavailable = fakeChild();
    spawnMock.mockReturnValueOnce(unavailable.child);
    const failedConnection = runLinuxGatewayLauncher(hostArgs(unavailablePort));
    unavailable.child.emit("message", { kind: "ready" });
    unavailable.child.emit("message", { kind: "open", connectionId: 1 });
    await expect(failedConnection).rejects.toThrow("host-relay-failed");

    const gateway = createServer();
    const port = await listen(gateway);
    const failedTransfer = fakeChild();
    failedTransfer.send.mockImplementation((...args: unknown[]): boolean => {
      callbackFrom(args)?.(new Error("descriptor-transfer-failed"));
      return false;
    });
    spawnMock.mockReturnValueOnce(failedTransfer.child);
    try {
      const run = runLinuxGatewayLauncher(hostArgs(port));
      failedTransfer.child.emit("message", { kind: "ready" });
      failedTransfer.child.emit("message", { kind: "open", connectionId: 1 });
      await expect(run).rejects.toThrow("host-relay-failed");
    } finally {
      await close(gateway);
    }
  });

  it("closes the namespace channel once the outer process ended, whatever the outcome", async () => {
    for (const outcome of ["completed", "relay-failed"] as const) {
      const control = fakeChild();
      const disconnect = vi.fn();
      Object.assign(control.child, { connected: true, disconnect });
      spawnMock.mockReturnValueOnce(control.child);
      const run = runLinuxGatewayLauncher(hostArgs(19_983));
      expect(disconnect).not.toHaveBeenCalled();
      if (outcome === "completed") {
        control.exit(0);
        await expect(run).resolves.toBe(0);
      } else {
        control.child.emit("message", { kind: "unexpected" });
        await expect(run).rejects.toThrow("host-relay-failed");
      }
      expect(disconnect).toHaveBeenCalledOnce();
      expect(control.send).toHaveBeenLastCalledWith({ kind: "stop" }, expect.any(Function));
    }
  });

  it("never starts a target when the channel to the host closed first", async () => {
    installIpcSend((...args: unknown[]): boolean => {
      process.emit("disconnect");
      callbackFrom(args)?.(null);
      return true;
    }, true);
    await expect(
      runLinuxGatewayLauncher(namespaceArgs("bubblewrap", await reservePort())),
    ).rejects.toThrow("namespace-relay-failed");
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("starts nothing and reports no failure when the host stops a starting run", async () => {
    installIpcSend((...args: unknown[]): boolean => {
      process.emit("message", { kind: "stop" }, undefined);
      process.emit("disconnect");
      callbackFrom(args)?.(new Error("channel-closed"));
      return true;
    }, true);
    await expect(
      runLinuxGatewayLauncher(namespaceArgs("bubblewrap", await reservePort())),
    ).resolves.toBe(1);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("ends a running target without a failure of its own when the host stops the run", async () => {
    installIpcSend((...args: unknown[]): boolean => {
      callbackFrom(args)?.(null);
      return true;
    }, true);
    const control = fakeChild();
    spawnMock.mockImplementation(() => {
      setImmediate(() => {
        process.emit("message", { kind: "stop" }, undefined);
        process.emit("disconnect");
      });
      return control.child;
    });
    await expect(
      runLinuxGatewayLauncher(namespaceArgs("bubblewrap", await reservePort())),
    ).resolves.toBe(1);
    expect(control.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  });

  it("reports nothing when the host left before the namespace could hear it", async () => {
    installIpcSend((...args: unknown[]): boolean => {
      callbackFrom(args)?.(
        Object.assign(new Error("channel-closed"), { code: "ERR_IPC_CHANNEL_CLOSED" }),
      );
      return false;
    });
    await expect(
      runLinuxGatewayLauncher(namespaceArgs("bubblewrap", await reservePort())),
    ).resolves.toBe(1);
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it.each([
    ["another namespace", "pid:[1]", "ESRCH"],
    ["another namespace", "pid:[1]", "EPERM"],
    ["its own namespace", "pid:[2]", undefined],
    ["an unknown namespace", undefined, undefined],
    ["an unreadable namespace", "pid:[1]", "EACCES"],
  ] as const)(
    "ends what the target left behind only when the host runs in %s",
    async (_name, host, code) => {
      const port = await reservePort();
      if (code === "EACCES") {
        readNamespace.mockImplementationOnce(() => {
          throw Object.assign(new Error(code), { code });
        });
      }
      installIpcSend((...args: unknown[]): boolean => {
        callbackFrom(args)?.(null);
        return true;
      });
      spawnMock.mockImplementation(() => exitingChild(0).child);
      // The real call would reach every process of this machine.
      const kill = vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(new Error(code), { code });
      });
      vi.stubEnv("KEIKO_LINUX_GATEWAY_HOST_PID_NAMESPACE", host);
      try {
        const run = runLinuxGatewayLauncher(namespaceArgs("bubblewrap", port));
        if (code === "EPERM" || code === "EACCES") await expect(run).rejects.toThrow(code);
        else await expect(run).resolves.toBe(0);
        const shouldKill = code === "EPERM" || code === "ESRCH";
        expect(kill.mock.calls).toEqual(shouldKill ? [[-1, "SIGKILL"]] : []);
      } finally {
        kill.mockRestore();
        vi.unstubAllEnvs();
      }
    },
  );

  it.each(["SIGTERM", "SIGINT", "SIGHUP", "relay failure"])(
    "stops the private Bubblewrap setup group before readiness on %s",
    async (ending) => {
      const control = fakeChild();
      const kill = vi.fn(() => {
        queueMicrotask(() => {
          control.exit(null);
        });
        return true;
      });
      setProcessProperty("kill", kill);
      Object.assign(control.child, { pid: 34921, exitCode: null, signalCode: null });
      spawnMock.mockReturnValueOnce(control.child);
      const run = runLinuxGatewayLauncher(hostArgs(19_983));
      if (ending === "relay failure") {
        control.child.emit("message", { kind: "unexpected" });
        await expect(run).rejects.toThrow("host-relay-failed");
      } else {
        process.emit(ending);
        await expect(run).resolves.toBe(1);
      }
      expect(spawnMock.mock.calls[0]?.[2]?.detached).toBe(true);
      expect(kill).toHaveBeenCalledExactlyOnceWith(-34921, "SIGKILL");
      expect(control.kill).not.toHaveBeenCalled();
    },
  );

  it.each([0, 1])("never signals a privileged or broadcast group number (%i)", async (pid) => {
    const control = fakeChild();
    const kill = vi.fn();
    setProcessProperty("kill", kill);
    Object.assign(control.child, { pid, exitCode: null, signalCode: null });
    spawnMock.mockReturnValueOnce(control.child);
    const run = runLinuxGatewayLauncher(hostArgs(19_983));
    process.emit("SIGTERM");
    control.exit(null);
    await expect(run).resolves.toBe(1);
    expect(kill).not.toHaveBeenCalled();
    expect(control.kill).not.toHaveBeenCalled();
  });

  it("accepts an already vanished setup group without signalling a replacement", async () => {
    const control = fakeChild();
    const kill = vi.fn(() => {
      throw Object.assign(new Error("Group exited"), { code: "ESRCH" });
    });
    setProcessProperty("kill", kill);
    Object.assign(control.child, { pid: 34922, exitCode: null, signalCode: null });
    spawnMock.mockReturnValueOnce(control.child);
    const run = runLinuxGatewayLauncher(hostArgs(19_983));
    process.emit("SIGTERM");
    process.emit("SIGTERM");
    control.exit(null);
    await expect(run).resolves.toBe(1);
    expect(kill).toHaveBeenCalledExactlyOnceWith(-34922, "SIGKILL");
    expect(control.kill).not.toHaveBeenCalled();
  });

  it.each([
    { exitCode: 0, signalCode: null },
    { exitCode: null, signalCode: "SIGTERM" },
  ])("leaves an exited group leader alone (%j)", async (status) => {
    const control = fakeChild();
    const kill = vi.fn();
    setProcessProperty("kill", kill);
    Object.assign(control.child, { pid: 34923, ...status });
    spawnMock.mockReturnValueOnce(control.child);
    const run = runLinuxGatewayLauncher(hostArgs(19_983));
    process.emit("SIGTERM");
    control.exit(status.exitCode);
    await expect(run).resolves.toBe(status.exitCode ?? 1);
    expect(kill).not.toHaveBeenCalled();
    expect(control.kill).not.toHaveBeenCalled();
  });

  it("exposes a group signalling failure without retrying a numeric identity", async () => {
    const control = fakeChild();
    const failure = Object.assign(new Error("Signal refused"), { code: "EPERM" });
    setProcessProperty(
      "kill",
      vi.fn(() => {
        throw failure;
      }),
    );
    Object.assign(control.child, { pid: 34924, exitCode: null, signalCode: null });
    spawnMock.mockReturnValueOnce(control.child);
    const run = runLinuxGatewayLauncher(hostArgs(19_983));
    process.emit("SIGTERM");
    control.exit(1);
    await expect(run).rejects.toThrow("host-relay-failed");
  });

  it("treats what breaks after a signal to the host as part of the stop", async () => {
    const control = fakeChild();
    const kill = vi.fn();
    setProcessProperty("kill", kill);
    Object.assign(control.child, { pid: 34921, exitCode: null, signalCode: null });
    const disconnect = vi.fn(() => Object.assign(control.child, { connected: false }));
    Object.assign(control.child, { connected: true, disconnect });
    control.kill.mockReturnValue(true);
    spawnMock.mockReturnValueOnce(control.child);
    const run = runLinuxGatewayLauncher(hostArgs(19_983));
    control.child.emit("message", { kind: "ready" });
    process.emit("SIGTERM");
    expect(kill).not.toHaveBeenCalled();
    expect(control.kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
    expect(disconnect).toHaveBeenCalledOnce();
    control.child.emit("message", { kind: "unexpected" });
    control.exit(null);
    await expect(run).resolves.toBe(1);
  });

  it("keeps the private diagnostic descriptor for the nested launcher only", async () => {
    process.env[LINUX_GATEWAY_DIAGNOSTIC_FD_ENV] = String(LINUX_GATEWAY_DIAGNOSTIC_FD);
    fstatSyncMock.mockReturnValue({} as ReturnType<typeof fstatSync>);
    const control = exitingChild(0);
    spawnMock.mockReturnValue(control.child);
    await expect(runLinuxGatewayLauncher(hostArgs(19_983))).resolves.toBe(0);
    const options = requireSpawnOptions(spawnMock.mock.calls[0]?.[2]);
    expect(options.env?.[LINUX_GATEWAY_DIAGNOSTIC_FD_ENV]).toBe(
      String(LINUX_GATEWAY_NAMESPACE_DIAGNOSTIC_FD),
    );
    expect(options.stdio).toEqual(expect.arrayContaining([LINUX_GATEWAY_DIAGNOSTIC_FD, "ipc"]));
  });

  it("runs the namespace target and strips every private bridge marker", async () => {
    const port = await reservePort();
    const disconnect = vi.fn();
    installIpcSend((...args: unknown[]): boolean => {
      callbackFrom(args)?.(null);
      return true;
    }, true);
    setProcessProperty("disconnect", disconnect);
    process.env[LINUX_GATEWAY_DIAGNOSTIC_FD_ENV] = "3";
    process.env.NODE_CHANNEL_FD = "10";
    process.env.NODE_CHANNEL_SERIALIZATION_MODE = "advanced";
    spawnMock.mockImplementation(() => exitingChild(7).child);
    await expect(runLinuxGatewayLauncher(namespaceArgs("bubblewrap", port))).resolves.toBe(7);
    const options = requireSpawnOptions(spawnMock.mock.calls[0]?.[2]);
    expect(options.env).not.toHaveProperty(LINUX_GATEWAY_DIAGNOSTIC_FD_ENV);
    expect(options.env).not.toHaveProperty("NODE_CHANNEL_FD");
    expect(options.env).not.toHaveProperty("NODE_CHANNEL_SERIALIZATION_MODE");
    expect(options.stdio).toEqual([
      "inherit",
      "inherit",
      "inherit",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
      "ignore",
    ]);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("fails closed when namespace IPC is unavailable or rejects readiness", async () => {
    for (const send of [
      undefined,
      (...args: unknown[]): boolean => {
        callbackFrom(args)?.(new Error("ipc-rejected"));
        return false;
      },
      (): never => {
        throw new Error("ipc-threw");
      },
    ]) {
      const port = await reservePort();
      installIpcSend(send ?? undefinedSend);
      if (send === undefined) setProcessProperty("send", undefined);
      await expect(runLinuxGatewayLauncher(namespaceArgs("bubblewrap", port))).rejects.toThrow(
        "namespace-relay-failed",
      );
      expect(spawnMock).not.toHaveBeenCalled();
    }
  });

  it("terminates the namespace when its descriptor request is rejected", async () => {
    const port = await reservePort();
    const control = fakeChild();
    let client: Socket | undefined;
    installIpcSend((...args: unknown[]): boolean => {
      const message = args[0];
      if (isReadyMessage(message)) {
        callbackFrom(args)?.(null);
        setImmediate(() => {
          client = createConnection({ host: "127.0.0.1", port });
          client.on("error", () => {
            // The fail-closed relay teardown may reset this test-owned client.
          });
        });
      } else {
        callbackFrom(args)?.(new Error("descriptor-request-rejected"));
      }
      return true;
    });
    spawnMock.mockReturnValue(control.child);
    try {
      await expect(runLinuxGatewayLauncher(namespaceArgs("bubblewrap", port))).rejects.toThrow(
        "namespace-relay-failed",
      );
      expect(control.kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      client?.destroy();
    }
  });

  it("enables loopback for unshare and fails closed when setup is unavailable", async () => {
    const port = await reservePort();
    installIpcSend(successfulSend);
    accessMock.mockResolvedValueOnce();
    spawnMock
      .mockImplementationOnce(() => exitingChild(0).child)
      .mockImplementationOnce(() => exitingChild(0).child);
    await expect(runLinuxGatewayLauncher(namespaceArgs("unshare", port))).resolves.toBe(0);
    expect(spawnMock).toHaveBeenNthCalledWith(1, "/usr/sbin/ip", ["link", "set", "lo", "up"], {
      stdio: "ignore",
    });

    accessMock.mockRejectedValue(new Error("not-installed"));
    await expect(
      runLinuxGatewayLauncher(namespaceArgs("unshare", await reservePort())),
    ).rejects.toThrow("loopback-tool-unavailable");
  });
});

function successfulSend(...args: unknown[]): boolean {
  callbackFrom(args)?.(null);
  return true;
}

function undefinedSend(): boolean {
  return false;
}

function isReadyMessage(value: unknown): boolean {
  return typeof value === "object" && value !== null && "kind" in value && value.kind === "ready";
}

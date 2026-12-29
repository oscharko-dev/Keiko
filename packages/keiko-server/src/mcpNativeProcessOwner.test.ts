import { beforeEach, expect, it, vi } from "vitest";
import { execFile, type ChildProcess, type ExecException } from "node:child_process";
import { EventEmitter } from "node:events";
import { Worker } from "node:worker_threads";
import {
  activityLogOperationSchema,
  attachActivityLogEventRegistration,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import { formatActivityLogProofLine } from "../../../tests/support/activity-log-proof.js";
import { WindowsUnguardedRuntimeTree } from "./coding-runtime/windowsUnguardedRuntime.js";
import { processServerLogSink } from "./process-log-sink.js";
import {
  assertMcpNativeStdioOwner,
  MCP_NATIVE_STDIO_OWNER_MAX_BYTES,
} from "@oscharko-dev/keiko-mcp";
import {
  discoverPortableOpenCode,
  portableInstallLayoutPresent,
  type QualifiedPortableOpenCodeRuntime,
} from "./coding-runtime/productionPortableCodingRuntime.js";
import {
  discoverDevLaneOpenCode,
  discoverNpmLaneOpenCode,
} from "./coding-runtime/devLanePortableCodingRuntime.js";
import { emitServerDiagnostic } from "./diagnostics-log.js";
import {
  discardVerifiedHelperCopy,
  prepareVerifiedHelperExecutionCopy,
} from "./coding-runtime/nativeRuntimeProcessBackend.js";
import {
  deferMcpNativeProcessOwner,
  discoverMcpNativeOwnerArtifact,
  discoverMcpNativeProcessOwner,
  type NativeOwnerDiscoveryMessage,
} from "./mcpNativeProcessOwner.js";
import type { ServerDiagnosticSink } from "./diagnostics-log.js";

vi.mock("node:child_process", () => ({ execFile: vi.fn() }));
vi.mock("node:worker_threads", async (original) => ({
  ...(await original<typeof import("node:worker_threads")>()),
  Worker: vi.fn(),
}));
vi.mock("@oscharko-dev/keiko-mcp", async (original) => ({
  ...(await original<typeof import("@oscharko-dev/keiko-mcp")>()),
  assertMcpNativeStdioOwner: vi.fn(),
}));
vi.mock("./coding-runtime/productionPortableCodingRuntime.js", () => ({
  discoverPortableOpenCode: vi.fn(),
  portableInstallLayoutPresent: vi.fn(),
}));
vi.mock("./coding-runtime/devLanePortableCodingRuntime.js", async (original) => ({
  ...(await original<typeof import("./coding-runtime/devLanePortableCodingRuntime.js")>()),
  discoverDevLaneOpenCode: vi.fn(),
  discoverNpmLaneOpenCode: vi.fn(),
}));
vi.mock("./coding-runtime/nativeRuntimeProcessBackend.js", () => ({
  discardVerifiedHelperCopy: vi.fn(),
  prepareVerifiedHelperExecutionCopy: vi.fn(),
}));
vi.mock("./diagnostics-log.js", () => ({
  emitServerDiagnostic: vi.fn(),
  contentFreeErrorClass: (): string => "Error",
}));
const binding = {
  target: "windows-x64" as const,
  nativeHelperPath: "C:\\Keiko\\owner.exe",
  nativeHelperSha256: "a".repeat(64),
};
const probeCopy = {
  path: "C:\\WindowsTemp\\probe\\owner.exe",
  source: { path: binding.nativeHelperPath, identity: "owner-identity" },
  cleanup: (): Promise<void> => Promise.resolve(),
};
const npmRuntime = {
  outcome: "activated",
  runtime: { ...binding, lane: "npm-runtime-package" },
} as ReturnType<typeof discoverNpmLaneOpenCode>;

function portableRuntime(
  runtime: Pick<
    QualifiedPortableOpenCodeRuntime,
    "target" | "nativeHelperPath" | "nativeHelperSha256"
  > = binding,
): void {
  vi.mocked(discoverPortableOpenCode).mockReturnValue({
    runtime: runtime as QualifiedPortableOpenCodeRuntime,
  });
}

const OWNER_PROOF = '{"schemaVersion":1,"ownedStdio":"windows-job"}';

function childProbe(
  stdout = OWNER_PROOF,
  error: Error | null = null,
  beforeClose?: () => void,
): typeof execFile {
  return ((...args: readonly unknown[]): ChildProcess => {
    const child = new EventEmitter();
    const callback = args[3] as (
      error: ExecException | null,
      stdout: string,
      stderr: string,
    ) => void;
    queueMicrotask(() => {
      beforeClose?.();
      callback(error === null ? null : Object.assign(error, { cmd: probeCopy.path }), stdout, "");
      child.emit("close");
    });
    return child as unknown as ChildProcess;
  }) as typeof execFile;
}

function discover(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  diagnostics?: ServerDiagnosticSink,
): ReturnType<typeof discoverMcpNativeProcessOwner> {
  return discoverMcpNativeProcessOwner(env, platform, diagnostics, {
    discover: (input, _signal, sink) =>
      Promise.resolve(discoverMcpNativeOwnerArtifact(input, sink)),
  });
}

function recordingWorker(): {
  readonly messages: EventEmitter;
  readonly terminate: ReturnType<typeof vi.fn<() => Promise<number>>>;
  readonly unref: ReturnType<typeof vi.fn>;
} {
  const messages = new EventEmitter();
  const terminate = vi.fn(() => Promise.resolve(0));
  const unref = vi.fn();
  vi.mocked(Worker).mockImplementation(function DiscoveryWorker(): Worker {
    return Object.assign(messages, { terminate, unref }) as unknown as Worker;
  });
  return { messages, terminate, unref };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertMcpNativeStdioOwner).mockReset();
  vi.mocked(prepareVerifiedHelperExecutionCopy).mockResolvedValue(probeCopy);
  vi.mocked(discardVerifiedHelperCopy).mockResolvedValue(undefined);
  vi.mocked(discoverPortableOpenCode).mockReturnValue(undefined);
  vi.mocked(portableInstallLayoutPresent).mockReturnValue(false);
  vi.mocked(discoverDevLaneOpenCode).mockReturnValue({ outcome: "inactive" });
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue({ outcome: "inactive" });
  vi.mocked(execFile).mockImplementation(childProbe());
});

it("defers and shares one worker attestation between concurrent local attachments", async () => {
  const { messages, terminate } = recordingWorker();
  const entry = "C:\\Keiko\\bin\\keiko.js";
  const source = deferMcpNativeProcessOwner(
    {
      KEIKO_CLI_BIN_PATH: entry,
      KEIKO_CODING_RUNTIME_DEV_LANE: "1",
      SYNTHETIC_SECRET: "not-for-discovery",
    },
    "win32",
  );
  if (source === undefined) throw new Error("Missing Windows owner source");
  expect(source.unsupported()).toBe(false);
  expect(Worker).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
  const first = source.resolve();
  const second = source.resolve();
  expect(second).toBe(first);
  await Promise.resolve();
  expect(Worker).toHaveBeenCalledTimes(1);
  const workerOptions = vi.mocked(Worker).mock.calls[0]?.[1];
  expect(vi.mocked(Worker).mock.calls[0]?.[0]).toBeInstanceOf(URL);
  expect(workerOptions?.workerData).toEqual({
    KEIKO_CLI_BIN_PATH: entry,
    KEIKO_CODING_RUNTIME_DEV_LANE: "1",
  });
  expect(workerOptions?.env).toBeTypeOf("object");
  expect(JSON.stringify(vi.mocked(Worker).mock.calls)).not.toContain("not-for-discovery");
  expect(execFile).not.toHaveBeenCalled();

  messages.emit("message", {
    kind: "settled",
    artifact: { executable: binding.nativeHelperPath, sha256: binding.nativeHelperSha256 },
  } satisfies NativeOwnerDiscoveryMessage);
  expect(await first).toHaveProperty("acquire", expect.any(Function));
  expect(await second).toBe(await first);
  expect(execFile).toHaveBeenCalledTimes(1);
  expect(terminate).toHaveBeenCalledTimes(1);
  await source.close();
});

it("preserves registered Windows attestation evidence across the worker boundary", async () => {
  const { messages } = recordingWorker();
  const source = deferMcpNativeProcessOwner({}, "win32");
  if (source === undefined) throw new Error("Missing Windows owner source");
  const registration = activityLogOperationSchema("security.windows-program.run");
  if (registration === undefined) throw new Error("Missing Windows program operation");
  const event = structuredClone(
    attachActivityLogEventRegistration(
      {
        op: registration.op,
        category: "diagnostic" as const,
        level: "warn" as const,
        errorKind: "unavailable" as const,
        durationMs: 1,
        extra: {
          completeness: "complete",
          loss: "none",
          program: "local-volume",
          outcome: "unavailable",
          languageMode: "unknown",
        },
      },
      registration,
    ),
  );
  expect(() => formatActivityLogProofLine(event)).toThrow();
  const write = vi.spyOn(processServerLogSink(), "write").mockImplementation(() => undefined);
  try {
    const pending = source.resolve();
    await Promise.resolve();
    messages.emit("message", { kind: "activity", event } satisfies NativeOwnerDiscoveryMessage);
    messages.emit("message", {
      kind: "settled",
      artifact: undefined,
    } satisfies NativeOwnerDiscoveryMessage);
    expect(await pending).toBeUndefined();
    expect(source.unsupported()).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(formatActivityLogProofLine(write.mock.calls[0]?.[0] ?? {})).toContain(
      '"outcome":"unavailable"',
    );
  } finally {
    write.mockRestore();
    await source.close();
  }
});

it("retires discovery on shutdown and never probes or grants a late artifact", async () => {
  const { messages, terminate } = recordingWorker();
  const source = deferMcpNativeProcessOwner({}, "win32");
  if (source === undefined) throw new Error("Missing Windows owner source");
  const pending = source.resolve();
  await Promise.resolve();
  const closed = source.close();
  messages.emit("message", {
    kind: "settled",
    artifact: { executable: binding.nativeHelperPath, sha256: binding.nativeHelperSha256 },
  } satisfies NativeOwnerDiscoveryMessage);

  await closed;
  expect(await pending).toBeUndefined();
  expect(await source.resolve()).toBeUndefined();
  expect(execFile).not.toHaveBeenCalled();
  expect(prepareVerifiedHelperExecutionCopy).not.toHaveBeenCalled();
  expect(terminate).toHaveBeenCalledTimes(1);
});

it("settles a stalled discovery and does not retry or admit its late artifact", async () => {
  vi.useFakeTimers({ toFake: ["clearTimeout", "performance", "setTimeout"] });
  const { messages, terminate, unref } = recordingWorker();
  terminate.mockReturnValue(new Promise(() => undefined));
  const diagnostics = { record: vi.fn() };
  const source = deferMcpNativeProcessOwner({}, "win32", diagnostics);
  if (source === undefined) throw new Error("Missing Windows owner source");
  try {
    const result = vi.fn();
    const pending = source.resolve().then(result);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(result).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(4 * 60_000);
    expect(result).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(source.unsupported()).toBe(true);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledBefore(unref);
    expect(emitServerDiagnostic).toHaveBeenCalledWith(
      diagnostics,
      expect.objectContaining({ code: "stage=mcp-native-owner:reason=admission-timeout" }),
    );
    messages.emit("message", {
      kind: "settled",
      artifact: { executable: binding.nativeHelperPath, sha256: binding.nativeHelperSha256 },
    } satisfies NativeOwnerDiscoveryMessage);
    await pending;
    await source.close();
    expect(await source.resolve()).toBeUndefined();
    expect(Worker).toHaveBeenCalledTimes(1);
    expect(execFile).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("closes the graph even when Windows has not finished terminating discovery", async () => {
  vi.useFakeTimers({ toFake: ["clearTimeout", "performance", "setTimeout"] });
  const { terminate, unref } = recordingWorker();
  terminate.mockReturnValue(new Promise(() => undefined));
  const source = deferMcpNativeProcessOwner({}, "win32");
  if (source === undefined) throw new Error("Missing Windows owner source");
  try {
    const pending = source.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(Worker).toHaveBeenCalledTimes(1);
    const afterClose = vi.fn();
    const closed = source.close().then(afterClose);
    await vi.advanceTimersByTimeAsync(0);
    expect(afterClose).toHaveBeenCalledTimes(1);
    await closed;
    expect(await pending).toBeUndefined();
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(unref).toHaveBeenCalledTimes(1);
    expect(emitServerDiagnostic).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("does not execute a private copy delivered after the owner admission deadline", async () => {
  vi.useFakeTimers({ toFake: ["clearTimeout", "performance", "setTimeout"] });
  let deliverCopy = (_copy: typeof probeCopy): void => {
    throw new Error("Missing deferred helper copy fixture");
  };
  const pendingCopy = new Promise<typeof probeCopy>((resolve) => {
    deliverCopy = resolve;
  });
  vi.mocked(prepareVerifiedHelperExecutionCopy).mockReturnValueOnce(pendingCopy);
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
  try {
    const result = vi.fn();
    const pending = discover({}, "win32").then(result);
    await vi.advanceTimersByTimeAsync(0);
    expect(prepareVerifiedHelperExecutionCopy).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(result).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(vi.mocked(prepareVerifiedHelperExecutionCopy).mock.calls[0]?.[2]?.signal.aborted).toBe(
      true,
    );
    deliverCopy(probeCopy);
    await pending;
    await vi.advanceTimersByTimeAsync(0);
    expect(execFile).not.toHaveBeenCalled();
    expect(discardVerifiedHelperCopy).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it("does not probe irrelevant platforms or missing native assets", async () => {
  expect(await discover({}, "darwin")).toBeUndefined();
  expect(await discover({}, "win32")).toBeUndefined();
  expect(execFile).not.toHaveBeenCalled();
  expect(emitServerDiagnostic).not.toHaveBeenCalled();
});

it.each([
  [{ systemroot: "D:\\Windows" }, "D:\\Windows"],
  [{ SystemRoot: "D:\\Windows", SYSTEMROOT: undefined }, ""],
] as const)(
  "projects only the selected Windows SystemRoot alias (#4408): %j",
  async (env, expected) => {
    portableRuntime();
    expect(await discover(env, "win32")).toBeDefined();
    expect(execFile).toHaveBeenCalledWith(
      probeCopy.path,
      ["--probe-stdio-owner"],
      expect.objectContaining({ env: { SYSTEMROOT: expected } }),
      expect.any(Function),
    );
  },
);
it("still requires a verified Windows MCP owner when the optional reader is missing", async () => {
  vi.mocked(discoverNpmLaneOpenCode).mockImplementationOnce((host) =>
    host.workbench === true && host.requireWindowsSupervisor === true
      ? npmRuntime
      : { outcome: "inactive" },
  );
  expect(await discover({}, "win32")).toHaveProperty("acquire", expect.any(Function));
  expect(assertMcpNativeStdioOwner).toHaveBeenCalledWith({
    executable: binding.nativeHelperPath,
    sha256: binding.nativeHelperSha256,
  });
  portableRuntime({ target: "windows-x64" });
  expect(discoverMcpNativeOwnerArtifact({}, undefined)).toBeUndefined();
});

it.each(["portable", "development", "npm"])(
  "admits only a verified %s owner with the current capability",
  async (lane) => {
    if (lane === "portable") portableRuntime();
    else if (lane === "npm") vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
    else
      vi.mocked(discoverDevLaneOpenCode).mockReturnValue({
        outcome: "activated",
        runtime: binding,
      } as ReturnType<typeof discoverDevLaneOpenCode>);
    const result = await discover(
      { SYSTEMROOT: "C:\\Windows", SYNTHETIC_SECRET: "not-for-probe" },
      "win32",
    );
    expect(result).toHaveProperty("acquire", expect.any(Function));
    expect(assertMcpNativeStdioOwner).toHaveBeenCalledWith({
      executable: binding.nativeHelperPath,
      sha256: binding.nativeHelperSha256,
    });
    const correlationId = vi.mocked(prepareVerifiedHelperExecutionCopy).mock.calls[0]?.[2]
      ?.correlationId;
    expect(correlationId).toMatch(/^[a-f0-9-]+$/u);
    const copyOptions = vi.mocked(prepareVerifiedHelperExecutionCopy).mock.calls[0]?.[2];
    expect(copyOptions?.signal).toBeInstanceOf(AbortSignal);
    expect(prepareVerifiedHelperExecutionCopy).toHaveBeenCalledWith(
      binding.nativeHelperPath,
      binding.nativeHelperSha256,
      {
        correlationId,
        signal: copyOptions?.signal,
        maxSourceBytes: MCP_NATIVE_STDIO_OWNER_MAX_BYTES,
      },
    );
    expect(discardVerifiedHelperCopy).toHaveBeenCalledExactlyOnceWith(
      probeCopy,
      expect.objectContaining({ source: "mcp.native-owner", correlationId }),
    );
    expect(execFile).toHaveBeenCalledWith(
      probeCopy.path,
      ["--probe-stdio-owner"],
      expect.objectContaining({ env: { SYSTEMROOT: "C:\\Windows" } }),
      expect.any(Function),
    );
  },
);

it("bounds the asynchronous capability probe by the Windows cold-start allowance", async () => {
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
  const deadline = vi.spyOn(AbortSignal, "timeout");
  try {
    expect(await discover({ SYSTEMROOT: "C:\\Windows" }, "win32")).toHaveProperty(
      "acquire",
      expect.any(Function),
    );
    expect(deadline).toHaveBeenCalledExactlyOnceWith(15_000);
    expect(execFile).toHaveBeenCalledTimes(1);
    const probe = vi.mocked(execFile).mock.calls[0];
    expect(probe?.[0]).toBe(probeCopy.path);
    expect(probe?.[1]).toEqual(["--probe-stdio-owner"]);
    expect(probe?.[2]).toMatchObject({ env: { SYSTEMROOT: "C:\\Windows" } });
    expect(probe?.[2]).toHaveProperty("signal", expect.any(AbortSignal));
  } finally {
    deadline.mockRestore();
  }
});

it("admits a tracked worker for a timed-out owner probe with its own body-free diagnostic", async () => {
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  const detail = "synthetic private supervisor path";
  vi.mocked(execFile).mockImplementationOnce(
    childProbe("", new Error(detail), () => {
      deadline.abort();
    }),
  );
  const diagnostics = { record: vi.fn() };
  try {
    expect(await discover({}, "win32", diagnostics)).toBeDefined();
  } finally {
    timeout.mockRestore();
  }
  expect(emitServerDiagnostic).toHaveBeenCalledExactlyOnceWith(
    diagnostics,
    expect.objectContaining({
      source: "mcp.native-owner",
      code: "stage=mcp-native-owner:reason=probe-timeout",
      errorClass: "McpNativeOwnerProbeTimeout",
    }),
  );
  expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(detail);
  expect(discardVerifiedHelperCopy).toHaveBeenCalledExactlyOnceWith(
    probeCopy,
    expect.objectContaining({ source: "mcp.native-owner" }),
  );
});

it("acquires a fresh private copy for each connection and releases it only once", async () => {
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
  const owner = await discover({}, "win32");
  if (owner === undefined) throw new Error("expected a verified MCP owner");
  const connectionCopy = {
    ...probeCopy,
    path: "C:\\WindowsTemp\\connection\\owner.exe",
  };
  const signal = new AbortController().signal;
  vi.mocked(prepareVerifiedHelperExecutionCopy).mockResolvedValueOnce(connectionCopy);
  const execution = await owner.acquire("fixture-connection", signal);
  expect(execution.path).toBe(connectionCopy.path);
  expect(prepareVerifiedHelperExecutionCopy).toHaveBeenCalledTimes(2);
  expect(prepareVerifiedHelperExecutionCopy).toHaveBeenLastCalledWith(
    binding.nativeHelperPath,
    binding.nativeHelperSha256,
    {
      correlationId: "fixture-connection",
      signal,
      maxSourceBytes: MCP_NATIVE_STDIO_OWNER_MAX_BYTES,
    },
  );
  expect(discardVerifiedHelperCopy).toHaveBeenCalledTimes(1);
  await Promise.all([execution.release(), execution.release()]);
  expect(discardVerifiedHelperCopy).toHaveBeenCalledTimes(2);
  expect(discardVerifiedHelperCopy).toHaveBeenLastCalledWith(
    connectionCopy,
    expect.objectContaining({
      source: "mcp.native-owner",
      correlationId: "fixture-connection",
    }),
  );
});

it.each(["portable", "development"])(
  "keeps a refused %s runtime closed even with a valid npm candidate",
  async (lane) => {
    vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
    if (lane === "portable") vi.mocked(portableInstallLayoutPresent).mockReturnValue(true);
    else
      vi.mocked(discoverDevLaneOpenCode).mockReturnValue({
        outcome: "refused",
        reason: "payload-tampered",
      });
    expect(await discover({}, "win32")).toBeUndefined();
    expect(discoverNpmLaneOpenCode).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  },
);

it.each(["invalid", "incompatible"])("keeps the %s npm candidate closed", async (failure) => {
  if (failure === "invalid") {
    vi.mocked(discoverNpmLaneOpenCode).mockReturnValue({
      outcome: "refused",
      reason: "payload-tampered",
    });
  } else {
    vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
    vi.mocked(execFile).mockImplementationOnce(childProbe("", new Error("probe failed")));
  }
  const diagnostics = { record: vi.fn() };
  expect(await discover({}, "win32", diagnostics)).toBeUndefined();
  if (failure === "invalid") {
    expect(assertMcpNativeStdioOwner).not.toHaveBeenCalled();
    expect(execFile).not.toHaveBeenCalled();
  } else {
    expect(emitServerDiagnostic).toHaveBeenCalledWith(
      diagnostics,
      expect.objectContaining({
        source: "mcp.native-owner",
        code: "stage=mcp-native-owner:reason=probe-failed",
      }),
    );
  }
});

it("keeps an unreadable install layout from interrupting server startup", async () => {
  vi.mocked(portableInstallLayoutPresent).mockImplementationOnce(() => {
    throw new Error("synthetic private manifest path");
  });
  const diagnostics = { record: vi.fn() };
  expect(await discover({}, "win32", diagnostics)).toBeUndefined();
  expect(discoverNpmLaneOpenCode).not.toHaveBeenCalled();
  expect(execFile).not.toHaveBeenCalled();
  expect(emitServerDiagnostic).toHaveBeenCalledWith(
    diagnostics,
    expect.objectContaining({ source: "mcp.native-owner", code: "stage=mcp-native-owner" }),
  );
  expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(
    "synthetic private manifest path",
  );
});

it.each(["stale", "tampered", "missing-digest"])("refuses a %s owner", async (failure) => {
  if (failure === "missing-digest")
    portableRuntime({ target: binding.target, nativeHelperPath: binding.nativeHelperPath });
  else portableRuntime();
  if (failure === "stale")
    vi.mocked(execFile).mockImplementationOnce(childProbe("", new Error("outdated owner")));
  if (failure === "tampered")
    vi.mocked(assertMcpNativeStdioOwner).mockImplementation(() => {
      throw new Error("synthetic private path");
    });
  expect(await discover({}, "win32")).toBeUndefined();
  if (failure === "tampered") {
    expect(execFile).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(
      "synthetic private path",
    );
  }
});

it.each(["failed", "mismatched", "throwing"])(
  "records a body-free %s probe refusal through the supplied diagnostic sink",
  async (failure) => {
    portableRuntime();
    if (failure === "throwing")
      vi.mocked(execFile).mockImplementationOnce(() => {
        throw new Error("synthetic private probe data");
      });
    else
      vi.mocked(execFile).mockImplementationOnce(
        childProbe(
          "synthetic private probe data",
          failure === "failed" ? new Error("synthetic private probe data") : null,
        ),
      );
    const diagnostics = { record: vi.fn() };
    expect(Boolean(await discover({}, "win32", diagnostics))).toBe(failure === "mismatched");
    expect(emitServerDiagnostic).toHaveBeenCalledWith(
      diagnostics,
      expect.objectContaining({ operation: "mcp.connection", source: "mcp.native-owner" }),
    );
    expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(
      "synthetic private probe data",
    );
    expect(discardVerifiedHelperCopy).toHaveBeenCalledExactlyOnceWith(
      probeCopy,
      expect.objectContaining({ source: "mcp.native-owner" }),
    );
  },
);

it.each(["UNKNOWN", "EACCES", "EPERM"])("admits a tracked worker after spawn %s", async (code) => {
  portableRuntime();
  const refused = Object.assign(new Error("private path"), { code, syscall: "spawn private" });
  vi.mocked(execFile).mockImplementationOnce(childProbe("", refused));
  const owner = await discover({}, "win32");
  expect(owner).toBeDefined();
  const lease = await owner?.acquire("fixture-connection", new AbortController().signal);
  expect(lease).toHaveProperty("startTree", expect.any(Function));
  expect(lease?.path).toBeUndefined();
  expect(emitServerDiagnostic).toHaveBeenCalledWith(
    undefined,
    expect.objectContaining({ code: "stage=mcp-native-owner:reason=spawn-refused" }),
  );
});

it("records the refusal on the connection before starting only the admitted worker", async () => {
  portableRuntime();
  vi.mocked(execFile).mockImplementationOnce(childProbe("bad reply"));
  const owner = await discover({}, "win32");
  const lease = await owner?.acquire("fixture-connection", new AbortController().signal);
  const write = vi.spyOn(processServerLogSink(), "write").mockImplementation(() => undefined);
  const start = vi.spyOn(WindowsUnguardedRuntimeTree, "start").mockImplementationOnce(() => {
    throw new Error("synthetic start failure");
  });
  const worker = {
    executable: process.execPath,
    args: ["private-worker"],
    cwd: "private-folder",
    env: {},
  };
  try {
    expect(() => lease?.startTree?.(worker)).toThrow("synthetic start failure");
    expect(start.mock.calls[0]?.[0]).toEqual({ ...worker, runId: "fixture-connection" });
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        op: "runtime.process-guard.unavailable",
        correlationId: "fixture-connection",
      }),
    );
    expect(write.mock.calls[0]?.[0].extra).toMatchObject({ reason: "probe-mismatch" });
    expect(JSON.stringify(write.mock.calls)).not.toContain("private-");
  } finally {
    start.mockRestore();
    write.mockRestore();
    await lease?.release();
  }
});

it.each(["ENOMEM", "EMFILE", "EAGAIN", "ENFILE", "ENOENT", "ABORT_ERR", "EBUSY"])(
  "never admits a tree for %s",
  async (code) => {
    portableRuntime();
    vi.mocked(execFile).mockImplementationOnce(
      childProbe("", Object.assign(new Error(), { code, syscall: "spawn private" })),
    );
    expect(await discover({}, "win32")).toBeUndefined();
  },
);

it.each([
  ["", "probe-silent-exit"],
  ["wrong", "probe-mismatch"],
])("names the closed verdict for %s", async (output, reason) => {
  portableRuntime();
  vi.mocked(execFile).mockImplementationOnce(childProbe(output));
  expect(await discover({}, "win32")).toBeDefined();
  expect(emitServerDiagnostic).toHaveBeenCalledWith(
    undefined,
    expect.objectContaining({ code: `stage=mcp-native-owner:reason=${reason}` }),
  );
});

it("checks a refused private copy before admitting the worker", async () => {
  portableRuntime();
  vi.mocked(execFile).mockImplementationOnce(childProbe(""));
  vi.mocked(assertMcpNativeStdioOwner)
    .mockImplementationOnce(() => undefined)
    .mockImplementationOnce(() => {
      throw new Error("changed");
    });
  expect(await discover({}, "win32")).toBeUndefined();
});

it("allows only policy refusals at creation of the fresh job owner", async () => {
  portableRuntime();
  const controller = new AbortController();
  const owner = await discover({}, "win32");
  const lease = await owner?.acquire("fixture-connection", controller.signal);
  const failure = (code: string): Error =>
    Object.assign(new Error(), { code, syscall: "spawn private" });
  expect(lease?.refused?.(failure("ENOMEM"))).toBe(false);
  expect(lease?.refused?.(failure("ENOENT"))).toBe(false);
  expect(lease?.refused?.(failure("UNKNOWN"))).toBe(true);
  await lease?.release();
  controller.abort();
  await expect(owner?.acquire("fixture-connection", controller.signal)).rejects.toThrow();
});

it.each([0xc0000017, 0xc000009a, 0xc000012d, 0xc0000017 - 2 ** 32])(
  "rejects a host resource exit %d before a silent verdict",
  async (code) => {
    portableRuntime();
    vi.mocked(execFile).mockImplementationOnce(
      childProbe("", Object.assign(new Error(), { code })),
    );
    expect(await discover({}, "win32")).toBeUndefined();
  },
);

it("classifies a synchronous resource refusal without launching a worker", async () => {
  portableRuntime();
  vi.mocked(execFile).mockImplementationOnce(() => {
    throw Object.assign(new Error("private"), { syscall: "spawn private", code: "ENOMEM" });
  });
  expect(await discover({}, "win32")).toBeUndefined();
  expect(emitServerDiagnostic).toHaveBeenCalledWith(
    undefined,
    expect.objectContaining({ code: "stage=mcp-native-owner:reason=probe-failed" }),
  );
});

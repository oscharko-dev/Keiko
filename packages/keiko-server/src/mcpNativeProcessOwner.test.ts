import { beforeEach, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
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
  verifiedHelperExecutionCopy,
} from "./coding-runtime/nativeRuntimeProcessBackend.js";
import { discoverMcpNativeProcessOwner } from "./mcpNativeProcessOwner.js";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));
vi.mock("@oscharko-dev/keiko-mcp", async (original) => ({
  ...(await original<typeof import("@oscharko-dev/keiko-mcp")>()),
  assertMcpNativeStdioOwner: vi.fn(),
}));
vi.mock("./coding-runtime/productionPortableCodingRuntime.js", () => ({
  discoverPortableOpenCode: vi.fn(),
  portableInstallLayoutPresent: vi.fn(),
}));
vi.mock("./coding-runtime/devLanePortableCodingRuntime.js", () => ({
  discoverDevLaneOpenCode: vi.fn(),
  discoverNpmLaneOpenCode: vi.fn(),
}));
vi.mock("./coding-runtime/nativeRuntimeProcessBackend.js", () => ({
  discardVerifiedHelperCopy: vi.fn(),
  prepareVerifiedHelperExecutionCopy: vi.fn(),
  verifiedHelperExecutionCopy: vi.fn(),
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

function timedOutProbe(): ReturnType<typeof spawnSync> {
  return {
    pid: 123,
    status: null,
    signal: "SIGTERM",
    output: [null, "", ""],
    stdout: "",
    stderr: "",
    error: Object.assign(new Error("synthetic private supervisor path"), { code: "ETIMEDOUT" }),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(assertMcpNativeStdioOwner).mockReset();
  vi.mocked(verifiedHelperExecutionCopy).mockReturnValue(probeCopy);
  vi.mocked(discardVerifiedHelperCopy).mockResolvedValue(undefined);
  vi.mocked(discoverPortableOpenCode).mockReturnValue(undefined);
  vi.mocked(portableInstallLayoutPresent).mockReturnValue(false);
  vi.mocked(discoverDevLaneOpenCode).mockReturnValue({ outcome: "inactive" });
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue({ outcome: "inactive" });
  vi.mocked(spawnSync).mockReturnValue({
    status: 0,
    stdout: '{"schemaVersion":1,"ownedStdio":"windows-job"}',
  } as ReturnType<typeof spawnSync>);
});

it("does not probe irrelevant platforms or missing native assets", () => {
  expect(discoverMcpNativeProcessOwner({}, "darwin")).toBeUndefined();
  expect(discoverMcpNativeProcessOwner({}, "win32")).toBeUndefined();
  expect(spawnSync).not.toHaveBeenCalled();
  expect(emitServerDiagnostic).not.toHaveBeenCalled();
});

it.each([
  [{ systemroot: "D:\\Windows" }, "D:\\Windows"],
  [{ SystemRoot: "D:\\Windows", SYSTEMROOT: undefined }, ""],
] as const)("projects only the selected Windows SystemRoot alias (#4408): %j", (env, expected) => {
  portableRuntime();
  expect(discoverMcpNativeProcessOwner(env, "win32")).toBeDefined();
  expect(spawnSync).toHaveBeenCalledWith(
    probeCopy.path,
    ["--probe-stdio-owner"],
    expect.objectContaining({ env: { SYSTEMROOT: expected } }),
  );
});
it.each(["portable", "development", "npm"])(
  "admits only a verified %s owner with the current capability",
  (lane) => {
    if (lane === "portable") portableRuntime();
    else if (lane === "npm") vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
    else
      vi.mocked(discoverDevLaneOpenCode).mockReturnValue({
        outcome: "activated",
        runtime: binding,
      } as ReturnType<typeof discoverDevLaneOpenCode>);
    const result = discoverMcpNativeProcessOwner(
      { SYSTEMROOT: "C:\\Windows", SYNTHETIC_SECRET: "not-for-probe" },
      "win32",
    );
    expect(result).toHaveProperty("acquire", expect.any(Function));
    expect(assertMcpNativeStdioOwner).toHaveBeenCalledWith({
      executable: binding.nativeHelperPath,
      sha256: binding.nativeHelperSha256,
    });
    const correlationId = vi.mocked(verifiedHelperExecutionCopy).mock.calls[0]?.[2]?.correlationId;
    expect(correlationId).toMatch(/^[a-f0-9-]+$/u);
    expect(verifiedHelperExecutionCopy).toHaveBeenCalledWith(
      binding.nativeHelperPath,
      binding.nativeHelperSha256,
      { correlationId },
    );
    expect(discardVerifiedHelperCopy).toHaveBeenCalledExactlyOnceWith(
      probeCopy,
      expect.objectContaining({ source: "mcp.native-owner", correlationId }),
    );
    expect(spawnSync).toHaveBeenCalledWith(
      probeCopy.path,
      ["--probe-stdio-owner"],
      expect.objectContaining({ env: { SYSTEMROOT: "C:\\Windows" } }),
    );
  },
);

it("admits the verified private owner within the observed cold Windows probe window", () => {
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
  // The timed-out private executable probe held the Windows ARM64 guest for 8,905 ms.
  const observedColdWindowMs = 8_905;
  vi.mocked(spawnSync).mockImplementationOnce((_, _args, options): ReturnType<typeof spawnSync> => {
    if ((options?.timeout ?? 0) < observedColdWindowMs) return timedOutProbe();
    return {
      pid: 123,
      status: 0,
      signal: null,
      output: [null, '{"schemaVersion":1,"ownedStdio":"windows-job"}', ""],
      stdout: '{"schemaVersion":1,"ownedStdio":"windows-job"}',
      stderr: "",
    };
  });
  const owner = discoverMcpNativeProcessOwner({ SYSTEMROOT: "C:\\Windows" }, "win32");
  expect(typeof owner?.acquire).toBe("function");
  expect(spawnSync).toHaveBeenCalledExactlyOnceWith(
    probeCopy.path,
    ["--probe-stdio-owner"],
    expect.objectContaining({ timeout: 15_000, env: { SYSTEMROOT: "C:\\Windows" } }),
  );
});

it("refuses a timed-out owner probe with its own body-free diagnostic", () => {
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
  vi.mocked(spawnSync).mockReturnValueOnce(timedOutProbe());
  const diagnostics = { record: vi.fn() };
  expect(discoverMcpNativeProcessOwner({}, "win32", diagnostics)).toBeUndefined();
  expect(emitServerDiagnostic).toHaveBeenCalledExactlyOnceWith(
    diagnostics,
    expect.objectContaining({
      source: "mcp.native-owner",
      code: "stage=mcp-native-owner:reason=probe-timeout",
      errorClass: "McpNativeOwnerProbeTimeout",
    }),
  );
  expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(
    "synthetic private supervisor path",
  );
  expect(discardVerifiedHelperCopy).toHaveBeenCalledExactlyOnceWith(
    probeCopy,
    expect.objectContaining({ source: "mcp.native-owner" }),
  );
});

it("acquires a fresh private copy for each connection and releases it only once", async () => {
  vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
  const owner = discoverMcpNativeProcessOwner({}, "win32");
  if (owner === undefined) throw new Error("expected a verified MCP owner");
  const connectionCopy = {
    ...probeCopy,
    path: "C:\\WindowsTemp\\connection\\owner.exe",
  };
  const signal = new AbortController().signal;
  vi.mocked(prepareVerifiedHelperExecutionCopy).mockResolvedValueOnce(connectionCopy);
  const execution = await owner.acquire("fixture-connection", signal);
  expect(execution.path).toBe(connectionCopy.path);
  expect(verifiedHelperExecutionCopy).toHaveBeenCalledTimes(1);
  expect(prepareVerifiedHelperExecutionCopy).toHaveBeenCalledExactlyOnceWith(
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
  (lane) => {
    vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
    if (lane === "portable") vi.mocked(portableInstallLayoutPresent).mockReturnValue(true);
    else
      vi.mocked(discoverDevLaneOpenCode).mockReturnValue({
        outcome: "refused",
        reason: "payload-tampered",
      });
    expect(discoverMcpNativeProcessOwner({}, "win32")).toBeUndefined();
    expect(discoverNpmLaneOpenCode).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
  },
);

it.each(["invalid", "incompatible"])("keeps the %s npm candidate closed", (failure) => {
  if (failure === "invalid") {
    vi.mocked(discoverNpmLaneOpenCode).mockReturnValue({
      outcome: "refused",
      reason: "payload-tampered",
    });
  } else {
    vi.mocked(discoverNpmLaneOpenCode).mockReturnValue(npmRuntime);
    vi.mocked(spawnSync).mockReturnValueOnce({ status: 1, stdout: "" } as ReturnType<
      typeof spawnSync
    >);
  }
  const diagnostics = { record: vi.fn() };
  expect(discoverMcpNativeProcessOwner({}, "win32", diagnostics)).toBeUndefined();
  if (failure === "invalid") {
    expect(assertMcpNativeStdioOwner).not.toHaveBeenCalled();
    expect(spawnSync).not.toHaveBeenCalled();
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

it("keeps an unreadable install layout from interrupting server startup", () => {
  vi.mocked(portableInstallLayoutPresent).mockImplementationOnce(() => {
    throw new Error("synthetic private manifest path");
  });
  const diagnostics = { record: vi.fn() };
  expect(discoverMcpNativeProcessOwner({}, "win32", diagnostics)).toBeUndefined();
  expect(discoverNpmLaneOpenCode).not.toHaveBeenCalled();
  expect(spawnSync).not.toHaveBeenCalled();
  expect(emitServerDiagnostic).toHaveBeenCalledWith(
    diagnostics,
    expect.objectContaining({ source: "mcp.native-owner", code: "stage=mcp-native-owner" }),
  );
  expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(
    "synthetic private manifest path",
  );
});

it.each(["stale", "mismatched-output", "tampered", "missing-digest"])(
  "refuses a %s owner",
  (failure) => {
    if (failure === "missing-digest")
      portableRuntime({ target: binding.target, nativeHelperPath: binding.nativeHelperPath });
    else portableRuntime();
    if (failure === "stale")
      vi.mocked(spawnSync).mockReturnValue({ status: 1, stdout: "" } as ReturnType<
        typeof spawnSync
      >);
    if (failure === "mismatched-output")
      vi.mocked(spawnSync).mockReturnValue({
        status: 0,
        stdout: '{"schemaVersion":2,"ownedStdio":"windows-job"}',
      } as ReturnType<typeof spawnSync>);
    if (failure === "tampered")
      vi.mocked(assertMcpNativeStdioOwner).mockImplementation(() => {
        throw new Error("synthetic private path");
      });
    expect(discoverMcpNativeProcessOwner({}, "win32")).toBeUndefined();
    if (failure === "tampered") {
      expect(spawnSync).not.toHaveBeenCalled();
      expect(JSON.stringify(vi.mocked(emitServerDiagnostic).mock.calls)).not.toContain(
        "synthetic private path",
      );
    }
  },
);

it.each(["failed", "mismatched", "throwing"])(
  "records a body-free %s probe refusal through the supplied diagnostic sink",
  (failure) => {
    portableRuntime();
    if (failure === "throwing")
      vi.mocked(spawnSync).mockImplementationOnce(() => {
        throw new Error("synthetic private probe data");
      });
    else
      vi.mocked(spawnSync).mockReturnValueOnce({
        status: failure === "failed" ? null : 0,
        stdout: "synthetic private probe data",
      } as ReturnType<typeof spawnSync>);
    const diagnostics = { record: vi.fn() };
    expect(discoverMcpNativeProcessOwner({}, "win32", diagnostics)).toBeUndefined();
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

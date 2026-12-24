/* eslint-disable @typescript-eslint/explicit-function-return-type, @typescript-eslint/unbound-method */
import { spawn as spawnChild, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createNodeSecureWorkspaceReadProcessFactory,
  type SecureWorkspaceReadNodeChild,
} from "./secureWorkspaceTextReadNodeProcess.js";
import {
  decodeSecureWorkspaceReadRequest,
  encodeSecureWorkspaceNativeRequest,
  encodeSecureWorkspaceReadRequest,
  encodeSecureWorkspaceReadResponse,
  SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
} from "./secureWorkspaceTextReadProtocol.js";
import type { PortableSecureWorkspaceReadBinding } from "./secureWorkspaceTextReadPortable.js";
import * as diagnostics from "../diagnostics-log.js";

const artifact = {
  target: "darwin-arm64",
  installRelativePath: "runtime/native/keiko-secure-workspace-read",
  sha256: "a".repeat(64),
  protocol: "KSR1/KSS1",
  sourceCommit: "b".repeat(40),
  sourceTreeSha256: "c".repeat(64),
  signed: true,
} as const;

const binding: PortableSecureWorkspaceReadBinding = {
  artifact,
  executable:
    "/Applications/Keiko.app/Contents/Resources/runtime/native/keiko-secure-workspace-read",
  helperSizeBytes: 1024,
  resourceRoot: "/Applications/Keiko.app/Contents/Resources",
};

function fakeChild() {
  const events = new EventEmitter();
  const stdout = new PassThrough();
  const child: SecureWorkspaceReadNodeChild = {
    stdin: new PassThrough(),
    stdout,
    stderr: new PassThrough(),
    kill: vi.fn(() => true),
    on: events.on.bind(events),
    once: events.once.bind(events),
  };
  return {
    child,
    close: (code: number | null): void => {
      events.emit("close", code);
    },
    stdout,
  };
}

describe("Node secure workspace-read process adapter", () => {
  it("observes process creation errors even when Node cannot allocate pipes", async () => {
    const fake = fakeChild();
    const listen = vi.spyOn(fake.child, "on");
    Reflect.deleteProperty(fake.child, "stdin");
    Reflect.deleteProperty(fake.child, "stdout");
    Reflect.deleteProperty(fake.child, "stderr");
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding,
      safeCwd: "/Applications/Keiko.app/Contents/Resources/runtime",
      spawn: () => fake.child,
    });
    const run = factory.create(artifact).run({
      stdin: Buffer.from("KSR1"),
      signal: new AbortController().signal,
    });
    await expect(run).rejects.toThrow("secure-workspace-read-spawn-failed");
    expect(listen.mock.calls.some(([event]) => event === "error")).toBe(true);
  });

  it("settles a read transport failure on stderr even when the child closes with zero", async () => {
    const fake = fakeChild();
    const stderr = new PassThrough();
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding,
      safeCwd: "/Applications/Keiko.app/Contents/Resources/runtime",
      spawn: () => ({ ...fake.child, stderr }),
    });
    const run = factory.create(artifact).run({
      stdin: Buffer.from("KSR1"),
      signal: new AbortController().signal,
    });
    if (stderr.listenerCount("error")) stderr.emit("error", new Error("read ENOTCONN"));
    fake.close(0);
    await expect(run).rejects.toMatchObject({ reason: "process-failed" });
  });

  it("spawns the closed executable with fixed empty launch authority", async () => {
    const fake = fakeChild();
    const spawn = vi.fn(() => fake.child);
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding,
      safeCwd: "/Applications/Keiko.app/Contents/Resources/runtime",
      spawn,
    });
    const process = factory.create(artifact);
    const run = process.run({
      stdin: Buffer.from("KSR1"),
      signal: new AbortController().signal,
    });

    expect(spawn).toHaveBeenCalledExactlyOnceWith(
      binding.executable,
      [],
      expect.objectContaining({
        cwd: "/Applications/Keiko.app/Contents/Resources/runtime",
        env: {},
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      }),
    );
    fake.stdout.write("KSS1");
    fake.close(0);
    await expect(run).resolves.toEqual(Buffer.from("KSS1"));
  });

  it("sends a Windows reader only the bound read request and no launch environment", async () => {
    const fake = fakeChild();
    const write = vi.spyOn(fake.child.stdin, "end");
    const windowsArtifact = {
      ...artifact,
      target: "win32-x64",
      installRelativePath: "runtime/native/keiko-secure-workspace-read.exe",
    } as const;
    const spawn = vi.fn(() => fake.child);
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding: {
        ...binding,
        artifact: windowsArtifact,
        executable: "C:\\Keiko\\runtime\\native\\keiko-secure-workspace-read.exe",
        resourceRoot: "C:\\Keiko",
      },
      safeCwd: "C:\\Keiko\\runtime",
      spawn,
    });
    const read = {
      root: "C:\\workspace",
      relativePath: "src/source.txt",
      byteCap: SECURE_WORKSPACE_TEXT_READ_MAX_BYTES,
    };
    const run = factory.create(windowsArtifact).run({
      stdin: encodeSecureWorkspaceReadRequest(read),
      signal: new AbortController().signal,
    });
    expect(spawn.mock.calls).toEqual([
      [
        "C:\\Keiko\\runtime\\native\\keiko-secure-workspace-read.exe",
        [],
        {
          cwd: "C:\\Keiko\\runtime",
          env: {},
          shell: false,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        },
      ],
    ]);
    const frame = write.mock.calls[0]?.[0];
    if (frame === undefined) throw new Error("expected reader frame");
    expect(write).toHaveBeenCalledOnce();
    expect(decodeSecureWorkspaceReadRequest(frame)).toEqual(read);
    expect(frame.byteLength).toBe(20 + Buffer.byteLength(read.root + read.relativePath));
    fake.stdout.write("KSS1");
    fake.close(0);
    await expect(run).resolves.toEqual(Buffer.from("KSS1"));
  });

  it("kills and waits for close before settling cancellation", async () => {
    const fake = fakeChild();
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding,
      safeCwd: "/Applications/Keiko.app/Contents/Resources/runtime",
      spawn: () => fake.child,
    });
    const controller = new AbortController();
    const run = factory
      .create(artifact)
      .run({ stdin: Buffer.from("KSR1"), signal: controller.signal });
    controller.abort();

    expect(fake.child.kill).toHaveBeenCalledWith("SIGKILL");
    let settled = false;
    void run.catch(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    fake.close(null);
    await expect(run).rejects.toThrow("secure-workspace-read-aborted");
  });

  // #2475 regression (Linux-deterministic, macOS pipe buffering masks it): a helper that exits
  // before reading its request surfaces EPIPE on the stdin stream; without the adapter's error
  // listener that asynchronous stream error is an uncaught exception in the server process. The
  // run itself must settle through the close path.
  it("registers a stdin error listener so an early helper exit cannot crash the process", async () => {
    const stdinEvents: string[] = [];
    const fake = fakeChild();
    const stdin = fake.child.stdin;
    const observed: SecureWorkspaceReadNodeChild = {
      ...fake.child,
      stdin: {
        end: (data?: Uint8Array): unknown => stdin.end(data),
        on: (event, listener): unknown => {
          stdinEvents.push(event);
          return stdin.on(event, listener);
        },
      },
    };
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding,
      safeCwd: "/Applications/Keiko.app/Contents/Resources/runtime",
      spawn: () => observed,
    });
    const run = factory.create(artifact).run({
      stdin: Buffer.from("KSR1"),
      signal: new AbortController().signal,
    });
    expect(stdinEvents).toContain("error");
    fake.close(1);
    await expect(run).rejects.toThrow("secure-workspace-read-process-failed");
  });

  it("rejects any artifact other than the closed portable binding", () => {
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding,
      safeCwd: "/Applications/Keiko.app/Contents/Resources/runtime",
      spawn: () => fakeChild().child,
    });
    expect(() => factory.create({ ...artifact, sha256: "d".repeat(64) })).toThrow(
      "secure-workspace-read-artifact-mismatch",
    );
  });
});

describe("secure helper snapshot identity", () => {
  it("refuses a richer protocol substituted after binding a legacy helper", () => {
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding,
      safeCwd: "/verified/runtime",
      spawn: vi.fn(),
    });
    expect(() => factory.create({ ...artifact, snapshotProtocol: "KSR2/KSS2" })).toThrow(
      "secure-workspace-read-artifact-mismatch",
    );
  });

  it("refuses a larger read cap substituted after binding a legacy helper", () => {
    const factory = createNodeSecureWorkspaceReadProcessFactory({
      binding: { ...binding, artifact: { ...artifact, byteCap: 65_536 } },
      safeCwd: "/verified/runtime",
      spawn: vi.fn(),
    });
    expect(() => factory.create(artifact)).toThrow("secure-workspace-read-artifact-mismatch");
  });
});

it("refuses native capability substitution after binding a legacy helper", () => {
  const factory = createNodeSecureWorkspaceReadProcessFactory({
    binding,
    safeCwd: "/verified/runtime",
    spawn: vi.fn(),
  });
  const upgraded = { ...artifact };
  Reflect.set(upgraded, "nativeProtocol", "KSR3/KSS3");
  expect(() => factory.create(upgraded)).toThrow("secure-workspace-read-artifact-mismatch");
});

it.skipIf(process.platform !== "darwin" && process.platform !== "linux")(
  "reaps the actual paused native helper before settling cancellation",
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "native-io-reap-")));
    try {
      const workspace = join(root, "workspace");
      mkdirSync(workspace);
      writeFileSync(join(workspace, "a.bin"), Buffer.from([0, 255]));
      const executable = join(root, "paused-read");
      execFileSync("cc", [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        process.platform === "linux" ? "-D_GNU_SOURCE" : "-D_DARWIN_C_SOURCE",
        "-O2",
        "-DKSR_TEST_PAUSE_AFTER_FINAL_OPEN",
        fileURLToPath(
          new URL(
            "../../../../native/secure-workspace-read/secure_workspace_read.c",
            import.meta.url,
          ),
        ),
        "-o",
        executable,
      ]);
      const candidate = { ...artifact, nativeProtocol: "KSR3/KSS3" as const };
      let ready: (() => void) | undefined;
      const opened = new Promise<void>((resolve) => {
        ready = resolve;
      });
      let closed = false;
      let pid: number | undefined;
      const factory = createNodeSecureWorkspaceReadProcessFactory({
        binding: { ...binding, artifact: candidate, executable },
        safeCwd: root,
        spawn: (command, args, options) => {
          const child = spawnChild(command, [...args], {
            ...options,
            stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
          });
          pid = child.pid;
          child.stdio[3]?.on("data", () => ready?.());
          child.once("close", () => {
            closed = true;
          });
          return {
            stdin: child.stdin,
            stdout: child.stdout,
            stderr: child.stderr,
            kill: child.kill.bind(child),
            on: child.on.bind(child),
            once: child.once.bind(child),
          };
        },
      });
      const controller = new AbortController();
      const running = factory.create(candidate).run({
        signal: controller.signal,
        stdin: encodeSecureWorkspaceNativeRequest({
          root: workspace,
          relativePath: "a.bin",
          operation: "read",
        }),
      });
      const rejected = expect(running).rejects.toThrow("secure-workspace-read-aborted");
      await opened;
      expect(closed).toBe(false);
      controller.abort();
      await rejected;
      expect(closed).toBe(true);
      const ownedPid = pid;
      if (ownedPid === undefined) throw new Error("helper-test-pid-missing");
      expect(() => process.kill(ownedPid, 0)).toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

// #4931: application control moves the change time of a program while it decides about its start. The
// first read after that ended as failed, although the program was the very same.
describe("the start check of the Windows reader", () => {
  const BYTES = "the shipped reader";
  const REPLY = Buffer.from(
    encodeSecureWorkspaceReadResponse({ status: "malformed-request" }),
  ).toString("base64");

  // What the Activity Log says, always under the run that asked.
  function recordedCodes() {
    const emit = vi.spyOn(diagnostics, "emitServerDiagnostic").mockImplementation(() => undefined);
    return () => {
      const events = emit.mock.calls.map(([, event]) => event);
      expect(events.every((event) => event.correlationId === "run-reader-1")).toBe(true);
      return events.map((event) => event.code);
    };
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function installedReader(content = BYTES) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-reader-start-")));
    const executable = join(root, "reader.exe");
    writeFileSync(executable, content);
    const reader = {
      ...artifact,
      target: "win32-x64",
      sha256: createHash("sha256").update(BYTES).digest("hex"),
    } as const;
    // Stands in for the reader: it answers the empty request, once the file was touched.
    const starts = vi.fn();
    const probe = (whileStarting: (path: string) => void) => {
      const factory = createNodeSecureWorkspaceReadProcessFactory({
        binding: {
          artifact: reader,
          executable,
          helperSizeBytes: BYTES.length,
          resourceRoot: root,
        },
        safeCwd: root,
        probeSpawn: () => {
          starts();
          whileStarting(executable);
          return spawnChild(process.execPath, [
            "-e",
            `process.stdin.resume().on("end", () => process.stdout.write(Buffer.from("${REPLY}", "base64")))`,
          ]);
        },
      });
      return factory.probeWindowsStart?.(reader, new AbortController().signal, "run-reader-1");
    };
    return {
      executable,
      probe,
      starts,
      remove: () => {
        rmSync(root, { recursive: true });
      },
    };
  }

  it("stands when only the program's change time moved, and is asked once", async () => {
    const reader = installedReader();
    const codes = recordedCodes();
    try {
      const before = statSync(reader.executable, { bigint: true }).mtimeNs;
      const touch = (path: string): void => {
        const later = new Date(statSync(path).mtimeMs + 2_000);
        utimesSync(path, later, later);
      };
      await expect(reader.probe(touch)).resolves.toBe("started");
      expect(statSync(reader.executable, { bigint: true }).mtimeNs).not.toBe(before);
      touch(reader.executable);
      await expect(reader.probe(touch)).resolves.toBe("started");
      expect(reader.starts).toHaveBeenCalledOnce();
      expect(codes()).toContain("SAME_PROGRAM_NEW_TIME");
    } finally {
      reader.remove();
    }
  });

  it.each([
    [
      "other bytes of the same size",
      "PROGRAM_OTHER_BYTES",
      (path: string): void => {
        writeFileSync(path, "the swapped reader".slice(0, BYTES.length).padEnd(BYTES.length));
      },
    ],
    [
      "another file with the same bytes",
      "PROGRAM_EXCHANGED",
      (path: string): void => {
        writeFileSync(`${path}.new`, BYTES);
        renameSync(`${path}.new`, path);
      },
    ],
    [
      "a file of another size",
      "PROGRAM_OTHER_FILE",
      (path: string): void => {
        writeFileSync(path, "short");
      },
    ],
  ])("is no answer when the program was exchanged for %s", async (_what, code, exchange) => {
    const reader = installedReader();
    const codes = recordedCodes();
    try {
      await expect(reader.probe(exchange)).resolves.toBe("probe-failed");
      expect(codes()).toContain(code);
      // Never an observation at the edge: the file in place is not the program Keiko shipped.
      const refusal = vi
        .mocked(diagnostics.emitServerDiagnostic)
        .mock.calls.find(([, event]) => event.code === code);
      expect(refusal?.[1]).not.toHaveProperty("diagnosticOutcome");
    } finally {
      reader.remove();
    }
  });

  // The answer came from the time in which another program lay there: it says nothing about ours.
  it.each([
    ["other bytes lay there", "the swapped reader", undefined],
    ["the same bytes lay there as another file", BYTES, undefined],
    ["the program was gone", undefined, "ENOENT"],
  ])("asks again once the shipped program is back: %s", async (_what, meanwhile, code) => {
    const reader = installedReader();
    recordedCodes();
    const kept = `${reader.executable}.kept`;
    try {
      const exchanged = reader.probe((path) => {
        renameSync(path, kept);
        if (meanwhile !== undefined) writeFileSync(path, meanwhile);
      });
      if (code === undefined) await expect(exchanged).resolves.toBe("probe-failed");
      else await expect(exchanged).rejects.toMatchObject({ code });
      renameSync(kept, reader.executable);
      await expect(reader.probe(() => undefined)).resolves.toBe("started");
      expect(reader.starts).toHaveBeenCalledTimes(2);
    } finally {
      reader.remove();
    }
  });

  it("names the system error when the program cannot be read", async () => {
    const reader = installedReader();
    const codes = recordedCodes();
    reader.remove();
    await expect(reader.probe(() => undefined)).rejects.toMatchObject({ code: "ENOENT" });
    expect(codes()).toEqual(["PROGRAM_UNREADABLE_ENOENT"]);
    const [refusal] = vi.mocked(diagnostics.emitServerDiagnostic).mock.calls;
    expect(refusal?.[1]).not.toHaveProperty("diagnosticOutcome");
  });

  it("never starts a file that is not the shipped program", async () => {
    const reader = installedReader("not that reader...");
    try {
      await expect(reader.probe(() => undefined)).resolves.toBe("probe-failed");
      expect(reader.starts).not.toHaveBeenCalled();
    } finally {
      reader.remove();
    }
  });
});

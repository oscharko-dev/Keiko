import { runInNewContext } from "node:vm";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import {
  createMacosNativeFileDialogAdapter,
  createNativeFileDialogAdapter,
  createWindowsNativeFileDialogAdapter,
  NativeFileDialogAdapterError,
  runNativeDialogProcess,
  type NativeDialogProcessResult,
  type NativeDialogProcessRunner,
} from "./adapter.js";
import { MACOS_NATIVE_FILE_DIALOG_SCRIPT, WINDOWS_NATIVE_FILE_DIALOG_SCRIPT } from "./scripts.js";

interface CapturedInvocation {
  command: string;
  args: readonly string[];
  stdin: string;
  timeoutMs: number;
  processOptions?: Parameters<NativeDialogProcessRunner>[5];
}

function captureRunner(
  result: Partial<NativeDialogProcessResult>,
  captured: CapturedInvocation[],
): NativeDialogProcessRunner {
  return (command, args, stdin, timeoutMs, _signal, processOptions) => {
    captured.push({ command, args, stdin, timeoutMs, processOptions });
    return Promise.resolve({
      exitCode: 0,
      stdout: JSON.stringify({ cancelled: false, paths: ["/tmp/x"] }),
      stderr: "",
      timedOut: false,
      outputExceeded: false,
      windowsTreeKill: "not-attempted",
      ...result,
    });
  };
}

function hasCanonicalWindowsRootAliases(invocation: CapturedInvocation | undefined): boolean {
  const childEnv = invocation?.processOptions?.childEnv;
  return childEnv?.SystemRoot !== undefined && childEnv.SystemRoot === childEnv.WINDIR;
}

async function adapterFailure(
  runner: NativeDialogProcessRunner,
): Promise<NativeFileDialogAdapterError> {
  try {
    await createMacosNativeFileDialogAdapter(runner).open({ mode: "open-file" });
  } catch (error) {
    if (error instanceof NativeFileDialogAdapterError) return error;
    throw error;
  }
  throw new Error("expected the adapter to fail");
}

describe("macOS native dialog adapter", () => {
  it("invokes the fixed osascript binary with the static JXA program and stdin JSON", async () => {
    const captured: CapturedInvocation[] = [];
    const runner = captureRunner(
      { stdout: JSON.stringify({ cancelled: false, paths: ["/Users/x/Projekte"] }) },
      captured,
    );

    const result = await createMacosNativeFileDialogAdapter(runner).open({
      mode: "open-directory",
      title: "Ordner wählen",
      defaultPath: "/Users/x",
      filters: [{ name: "Docs", extensions: ["md", "txt"] }],
    });

    expect(result).toEqual({ cancelled: false, paths: ["/Users/x/Projekte"] });
    const invocation = captured[0];
    expect(invocation?.command).toBe("/usr/bin/osascript");
    expect(invocation?.args).toEqual(["-l", "JavaScript", "-e", MACOS_NATIVE_FILE_DIALOG_SCRIPT]);
    expect(JSON.parse(invocation?.stdin ?? "{}")).toEqual({
      mode: "open-directory",
      title: "Ordner wählen",
      defaultPath: "/Users/x",
      extensions: ["md", "txt"],
      filters: [{ name: "Docs", extensions: ["md", "txt"] }],
    });
  });

  it("passes user cancellation through as a typed success", async () => {
    const runner = captureRunner({ stdout: JSON.stringify({ cancelled: true, paths: [] }) }, []);
    await expect(
      createMacosNativeFileDialogAdapter(runner).open({ mode: "open-file" }),
    ).resolves.toEqual({
      cancelled: true,
      paths: [],
    });
  });
});

describe("Windows native dialog adapter", () => {
  it("invokes powershell.exe by absolute path with -NoProfile -STA -EncodedCommand", async () => {
    const captured: CapturedInvocation[] = [];
    const runner = captureRunner(
      { stdout: JSON.stringify({ cancelled: false, paths: ["C:\\repo"] }) },
      captured,
    );

    const result = await createWindowsNativeFileDialogAdapter(runner).open({
      mode: "open-directory",
      title: "Select folder",
      defaultPath: "C:\\repo",
    });

    expect(result).toEqual({ cancelled: false, paths: ["C:\\repo"] });
    const invocation = captured[0];
    expect(invocation?.command.endsWith("powershell.exe")).toBe(true);
    expect(invocation?.command).toContain("WindowsPowerShell");
    expect(invocation?.args.slice(0, 2)).toEqual(["-NoProfile", "-STA"]);
    expect(invocation?.args[2]).toBe("-EncodedCommand");
    expect(hasCanonicalWindowsRootAliases(invocation)).toBe(true);
    const encoded = invocation?.args[3] ?? "";
    expect(Buffer.from(encoded, "base64").toString("utf16le")).toBe(
      WINDOWS_NATIVE_FILE_DIALOG_SCRIPT,
    );
  });

  it("wraps the stdin config as base64 so the bytes stay codepage-independent", async () => {
    const captured: CapturedInvocation[] = [];
    const runner = captureRunner({}, captured);

    await createWindowsNativeFileDialogAdapter(runner).open({
      mode: "open-files",
      title: "Dateien wählen — Süß",
      filters: [{ name: "Images", extensions: ["png", "jpg"] }],
    });

    const decoded = Buffer.from(captured[0]?.stdin ?? "", "base64").toString("utf8");
    expect(JSON.parse(decoded)).toEqual({
      mode: "open-files",
      title: "Dateien wählen — Süß",
      defaultPath: "",
      extensions: ["png", "jpg"],
      filters: [{ name: "Images", extensions: ["png", "jpg"] }],
    });
  });

  it("rejects a hostile system root asynchronously before spawning", async () => {
    const captured: CapturedInvocation[] = [];
    const adapter = createWindowsNativeFileDialogAdapter(captureRunner({}, captured), {
      processEnv: { SystemRoot: String.raw`\\attacker\share` },
      existsAsFile: () => true,
      identityCheck: () => true,
    });

    const opened = adapter.open({ mode: "open-file" });

    await expect(opened).rejects.toMatchObject({
      name: "NativeFileDialogAdapterError",
      reason: "failed",
    });
    expect(captured).toEqual([]);
    expect(() => {
      adapter.cancel();
    }).not.toThrow();
  });

  it("maps a missing system helper to unsupported and clears the failed open", async () => {
    const captured: CapturedInvocation[] = [];
    let binaryChecks = 0;
    const adapter = createWindowsNativeFileDialogAdapter(captureRunner({}, captured), {
      processEnv: { SystemRoot: String.raw`C:\Windows` },
      existsAsFile: () => {
        binaryChecks += 1;
        return binaryChecks > 1;
      },
      identityCheck: () => true,
    });

    await expect(adapter.open({ mode: "open-file" })).rejects.toMatchObject({
      name: "NativeFileDialogAdapterError",
      reason: "unsupported",
    });
    expect(captured).toEqual([]);

    await expect(adapter.open({ mode: "open-file" })).resolves.toEqual({
      cancelled: false,
      paths: ["/tmp/x"],
    });
    expect(captured).toHaveLength(1);
  });
});

describe("macOS native dialog focus (#4596)", () => {
  // osascript is a background-only process. On current macOS its `activate()` no longer brings it
  // to the front, so the dialog was drawn above the browser but never became the key window: its
  // default button stayed grey and clicks in it selected nothing. Real WindowServer focus is not
  // CI-verifiable (ADR-0118); this pins the script invariant the fix relies on, as the Windows
  // foreground-owner pins below do.
  it("makes the helper an accessory application and activates it before the dialog opens", () => {
    const script = MACOS_NATIVE_FILE_DIALOG_SCRIPT;
    const policy = script.indexOf("setActivationPolicy($.NSApplicationActivationPolicyAccessory)");
    const activate = script.indexOf("activateIgnoringOtherApps(true)");
    const firstDialog = Math.min(script.indexOf("chooseFolder("), script.indexOf("chooseFile("));
    expect(script).toContain('ObjC.import("AppKit")');
    expect(policy).toBeGreaterThan(-1);
    expect(activate).toBeGreaterThan(policy);
    expect(firstDialog).toBeGreaterThan(activate);
  });

  it("reports a post-close activity sample for a selection and a cancellation", () => {
    // Both returns sample after the dialog call: the selection and the cancellation.
    const compact = MACOS_NATIVE_FILE_DIALOG_SCRIPT.replace(/\s+/gu, " ");
    expect(compact).toContain(
      "JSON.stringify({ cancelled: false, paths: paths, activeAtClose: activeAtClose(),",
    );
    expect(compact).toContain(
      "JSON.stringify({ cancelled: true, paths: [], activeAtClose: activeAtClose(),",
    );
  });

  it("omits the sample instead of reporting inactive when sampling fails", () => {
    const sampler = MACOS_NATIVE_FILE_DIALOG_SCRIPT.slice(
      MACOS_NATIVE_FILE_DIALOG_SCRIPT.indexOf("function activeAtClose()"),
      MACOS_NATIVE_FILE_DIALOG_SCRIPT.indexOf("function run()"),
    );
    expect(sampler).toContain("return undefined;");
    expect(sampler).not.toContain("return false;");
  });

  it("passes the reported activity sample through, and its absence as no sample", async () => {
    for (const activeAtClose of [true, false]) {
      const runner = captureRunner(
        { stdout: JSON.stringify({ cancelled: true, paths: [], activeAtClose }) },
        [],
      );
      await expect(
        createMacosNativeFileDialogAdapter(runner).open({ mode: "open-file" }),
      ).resolves.toEqual({ cancelled: true, paths: [], activeAtClose });
    }
    const unsampled = captureRunner({ stdout: JSON.stringify({ cancelled: true, paths: [] }) }, []);
    await expect(
      createMacosNativeFileDialogAdapter(unsampled).open({ mode: "open-file" }),
    ).resolves.toEqual({ cancelled: true, paths: [] });
  });

  // Runs the shipped JXA in a sandbox whose AppKit and Standard Additions are fakes, so the
  // activation calls it makes and reports are observed from the script itself, not restated here.
  function runScript(appKit: {
    readonly policy?: () => boolean;
    readonly activate?: () => void;
    readonly legacyActivate?: () => void;
    readonly cancel?: boolean;
  }): { readonly output: Record<string, unknown>; readonly calls: readonly string[] } {
    const calls: string[] = [];
    const app = {
      includeStandardAdditions: false,
      activate: (): void => {
        calls.push("legacy-activate");
        appKit.legacyActivate?.();
      },
      chooseFile: (): { toString: () => string } => {
        calls.push("dialog");
        if (appKit.cancel === true) throw Object.assign(new Error("cancel"), { errorNumber: -128 });
        return { toString: () => "/tmp/picked.txt" };
      },
    };
    const sandbox = {
      ObjC: { import: (): void => undefined },
      Application: { currentApplication: (): typeof app => app },
      Path: (path: string): string => path,
      $: {
        NSApplication: {
          sharedApplication: {
            setActivationPolicy: (): boolean => {
              calls.push("policy");
              return appKit.policy?.() ?? true;
            },
            activateIgnoringOtherApps: (): void => {
              calls.push("appkit-activate");
              appKit.activate?.();
            },
          },
        },
        NSApplicationActivationPolicyAccessory: 1,
        NSFileHandle: { fileHandleWithStandardInput: { readDataToEndOfFile: "stdin" } },
        NSString: {
          alloc: {
            initWithDataEncoding: (): { js: string } => ({
              js: JSON.stringify({ mode: "open-file" }),
            }),
          },
        },
        NSUTF8StringEncoding: 4,
        NSRunningApplication: { currentApplication: { active: true } },
      },
    };
    const output = runInNewContext(`${MACOS_NATIVE_FILE_DIALOG_SCRIPT}\nrun();`, sandbox) as string;
    return { output: JSON.parse(output) as Record<string, unknown>, calls };
  }

  const thrower = (): never => {
    throw new Error("appkit");
  };

  // The foreground measurement on macOS 27.0.1 brought the helper to the front with exactly this
  // sequence (AppKit request, then the legacy call), while the legacy call alone stayed behind.
  it("keeps the measured activation sequence before the dialog, whatever a call returns", () => {
    const measured = ["policy", "appkit-activate", "legacy-activate", "dialog"];
    expect(runScript({}).calls).toEqual(measured);
    expect(runScript({ policy: () => false }).calls).toEqual(measured);
    expect(runScript({ activate: thrower }).calls).toEqual(measured);
    expect(runScript({ legacyActivate: thrower }).calls).toEqual(measured);
    expect(runScript({ policy: thrower }).calls).toEqual(["policy", "legacy-activate", "dialog"]);
  });

  it("reports each activation call on its own, from the shipped script", () => {
    const report = (appKit: Parameters<typeof runScript>[0]): readonly unknown[] => {
      const { output } = runScript(appKit);
      return [output.activationRequest, output.legacyActivation];
    };
    expect(report({})).toEqual(["requested", "returned"]);
    expect(report({ policy: () => false })).toEqual(["policy-refused", "returned"]);
    expect(report({ policy: thrower })).toEqual(["failed", "returned"]);
    expect(report({ activate: thrower })).toEqual(["failed", "returned"]);
    expect(report({ legacyActivate: thrower })).toEqual(["requested", "failed"]);
    expect(report({ policy: () => false, legacyActivate: thrower })).toEqual([
      "policy-refused",
      "failed",
    ]);
    expect(report({ policy: thrower, legacyActivate: thrower })).toEqual(["failed", "failed"]);
    expect(runScript({ policy: () => false, cancel: true }).output).toEqual({
      cancelled: true,
      paths: [],
      activeAtClose: true,
      timing: [expect.any(Number), expect.any(Number)],
      activationRequest: "policy-refused",
      legacyActivation: "returned",
    });
  });

  it("passes the reported activation calls through and rejects unknown values", async () => {
    const opened = (extra: Record<string, unknown>): Promise<unknown> =>
      createMacosNativeFileDialogAdapter(
        captureRunner({ stdout: JSON.stringify({ cancelled: true, paths: [], ...extra }) }, []),
      ).open({ mode: "open-file" });
    for (const activationRequest of ["requested", "policy-refused", "failed"]) {
      await expect(opened({ activationRequest })).resolves.toEqual({
        cancelled: true,
        paths: [],
        activationRequest,
      });
    }
    for (const legacyActivation of ["returned", "failed"]) {
      await expect(opened({ legacyActivation })).resolves.toEqual({
        cancelled: true,
        paths: [],
        legacyActivation,
      });
    }
    for (const extra of [
      { activationRequest: "activated" },
      { activationRequest: "fallback" },
      { activationRequest: true },
      { legacyActivation: "activated" },
      { legacyActivation: true },
    ]) {
      const error = await adapterFailure(
        captureRunner({ stdout: JSON.stringify({ cancelled: true, paths: [], ...extra }) }, []),
      );
      expect(error.reason).toBe("failed");
    }
  });

  it("rejects an activity sample that is not a boolean", async () => {
    const error = await adapterFailure(
      captureRunner(
        { stdout: JSON.stringify({ cancelled: false, paths: ["/tmp/x"], activeAtClose: "yes" }) },
        [],
      ),
    );
    expect(error.reason).toBe("failed");
  });
});

describe("contradictory cancellation output (#4596)", () => {
  // Both shipped helpers report a cancellation with an empty path list. A cancellation that still
  // names paths is malformed helper output, not a clean cancel to record as complete.
  it("rejects a cancellation that names paths as a failed result", async () => {
    const error = await adapterFailure(
      captureRunner({ stdout: JSON.stringify({ cancelled: true, paths: ["/tmp/x"] }) }, []),
    );
    expect(error.reason).toBe("failed");
  });

  it("still accepts a cancellation with an empty path list", async () => {
    const runner = captureRunner({ stdout: JSON.stringify({ cancelled: true, paths: [] }) }, []);
    await expect(
      createMacosNativeFileDialogAdapter(runner).open({ mode: "open-file" }),
    ).resolves.toEqual({ cancelled: true, paths: [] });
  });
});

describe("native dialog launch sampling", () => {
  async function measured(timing: readonly unknown[]): Promise<unknown> {
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000);
    try {
      const stdout = JSON.stringify({ cancelled: false, paths: ["/tmp/pick"], timing });
      const runner = captureRunner({ stdout }, []);
      return await createMacosNativeFileDialogAdapter(runner).open({ mode: "open-file" }, 1900);
    } finally {
      clock.mockRestore();
    }
  }

  it("keeps a zero launch interval and never fabricates a visibility sample", async () => {
    const timing = { dialogBeforeSpawnMs: 100, dialogHostMs: 0, dialogShowCallMs: 100 };
    await expect(measured([2000, 2000])).resolves.toMatchObject({ timing });
    const unseen = await measured([2000, 2000, 2000, 2000, 2000, 0]);
    expect(unseen).toMatchObject({ timing });
    expect(unseen).not.toHaveProperty("timing.dialogVisibleMs");
  });

  it("discards samples outside the call or out of order while preserving a pick", async () => {
    for (const marks of [
      [1999, 2000],
      [2000, 2001],
      [2000, 1999],
      [2000, 2000, 2000, 2000, 2000, 1999],
    ]) {
      await expect(measured(marks)).resolves.toEqual({ cancelled: false, paths: ["/tmp/pick"] });
    }
  });

  it("refuses extra fields, content and non-integers in the fixed timing sample", async () => {
    for (const marks of [[], [2000, 2000, 2000], [2000, "private"], [2000, 1.5], [null, 2000]]) {
      await expect(measured(marks)).rejects.toMatchObject({ reason: "failed" });
    }
  });

  it("observes first visibility even while the shell thread cannot service WM_TIMER (#5051)", () => {
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toContain("new System.Threading.Timer(");
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toContain("lock (gate)");
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toContain("if (closed || VisibleAt != 0) return;");
  });

  it("samples an owned visible popup inside both modal calls and stops the timer", () => {
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toContain("popup != owner && IsWindowVisible(popup)");
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toMatch(
      /using .DialogTiming.Observe\(owner\)\) \{\s+hr = dialog.Show\(owner\)/u,
    );
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toMatch(
      /::Observe\(\$owner.Handle\)[^]*?ShowDialog\(\$owner\)[^]*?\$timer.Dispose\(\)/u,
    );
    expect(
      Buffer.from(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT, "utf16le").toString("base64").length,
    ).toBeLessThan(32000);
  });
});

describe("Windows native dialog host start", () => {
  // PowerShell's own search for the module of ConvertFrom-Json took 21 to 28 s on a native x64 host
  // (2026-12-22), and the person saw no dialog meanwhile.
  it("loads its one module by path before it uses a command, and never searches for one", () => {
    const [, search, load] = WINDOWS_NATIVE_FILE_DIALOG_SCRIPT.split("\n");
    expect(search).toBe("$PSModuleAutoLoadingPreference = 'None'");
    expect(load).toBe(
      String.raw`Import-Module "$PSHOME\Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1" -ErrorAction Stop`,
    );
    // Beside PowerShell's core and the script's own functions, all are of that module; a command of any
    // other module would not be found.
    const commands = WINDOWS_NATIVE_FILE_DIALOG_SCRIPT.match(/\b[A-Z][A-Za-z]+-[A-Z]\w+/gu) ?? [];
    expect([...new Set(commands)].sort()).toEqual([
      "Add-Type",
      "ConvertFrom-Json",
      "ConvertTo-Json",
      "ForEach-Object",
      "Import-Module",
      "New-DialogOwner",
      "New-Object",
      "Show-KeikoFileDialog",
      "Show-KeikoFolderDialog",
      "Write-Output",
    ]);
  });
});

describe("Windows native folder picker foreground owner (issue #2151)", () => {
  // The BFF's PowerShell helper is a background process, so a modal dialog it opens WITHOUT an
  // owner window lands behind the browser that triggered it (Windows foreground lock) and the
  // user never sees it — they fall back to typing the path, i.e. "the previous version of the
  // folder search". The Windows FILE dialog already anchors to an invisible top-most owner form
  // (New-DialogOwner + ShowDialog($owner)); the FOLDER Common Item Dialog must do the same or it
  // opens behind the browser. Real Explorer behavior is not CI-verifiable (ADR-0118), so this
  // pins the script invariant the fix relies on — mirroring the picker-deletion characterization
  // test's approach for platform code CI cannot exercise.
  it("anchors the folder Common Item Dialog to a foreground owner, not IntPtr.Zero", () => {
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).not.toContain("dialog.Show(IntPtr.Zero)");
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toContain("dialog.Show(owner)");
  });

  it("passes the invisible top-most owner window handle into the folder helper", () => {
    expect(WINDOWS_NATIVE_FILE_DIALOG_SCRIPT).toContain("$owner.Handle");
  });
});

describe("adapter failure mapping", () => {
  it("maps a timed-out helper to a typed timeout", async () => {
    const error = await adapterFailure(captureRunner({ timedOut: true }, []));
    expect(error.reason).toBe("timeout");
  });

  it("maps an exceeded output cap to a typed failure", async () => {
    const error = await adapterFailure(captureRunner({ outputExceeded: true }, []));
    expect(error.reason).toBe("failed");
  });

  it("maps a non-zero exit to a typed failure without leaking stderr", async () => {
    const error = await adapterFailure(
      captureRunner({ exitCode: 1, stderr: "SECRET /Users/private/path" }, []),
    );
    expect(error.reason).toBe("failed");
    expect(error.message).not.toContain("SECRET");
    expect(error.message).not.toContain("/Users/private");
  });

  it.each([
    ["not json at all"],
    ["[]"],
    ['{"cancelled":"yes","paths":[]}'],
    ['{"cancelled":false}'],
    ['{"cancelled":false,"paths":[42]}'],
    ['{"cancelled":false,"paths":[],"unexpected":"value"}'],
    ['{"cancelled":false,"paths":["/tmp/x"],"__proto__":{}}'],
  ])("maps malformed helper stdout %# to a typed failure", async (stdout) => {
    const error = await adapterFailure(captureRunner({ stdout }, []));
    expect(error.reason).toBe("failed");
  });

  it("rejects a helper that returns more paths than the selection cap", async () => {
    const paths = Array.from({ length: 201 }, (_, index) => `/tmp/file-${String(index)}`);
    const error = await adapterFailure(
      captureRunner({ stdout: JSON.stringify({ cancelled: false, paths }) }, []),
    );
    expect(error.reason).toBe("failed");
  });

  it("fails typed-unsupported on platforms without an adapter", async () => {
    await expect(
      createNativeFileDialogAdapter("linux").open({ mode: "open-file" }),
    ).rejects.toMatchObject({ name: "NativeFileDialogAdapterError", reason: "unsupported" });
  });

  it("dispatches darwin and win32 to their platform adapters", async () => {
    const captured: CapturedInvocation[] = [];
    const runner = captureRunner({}, captured);
    await createNativeFileDialogAdapter("darwin", runner).open({ mode: "open-file" });
    await createNativeFileDialogAdapter("win32", runner).open({ mode: "open-file" });
    expect(captured[0]?.command).toBe("/usr/bin/osascript");
    expect(captured[1]?.command.endsWith("powershell.exe")).toBe(true);
  });
});

// The real bounded runner, exercised with the Node binary itself so the tests stay hermetic and
// platform-neutral (no /bin/*, no shell, no network).
describe("runNativeDialogProcess", () => {
  it("does not tree-kill a raw pid after the child handle reports exit but before close", async () => {
    vi.useFakeTimers();
    try {
      const processEvents = new EventEmitter();
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const kill = vi.fn(() => true);
      const child = Object.assign(processEvents, {
        pid: 4242,
        exitCode: null as number | null,
        signalCode: null as NodeJS.Signals | null,
        stdin,
        stdout,
        stderr,
        kill,
      }) as unknown as ChildProcessWithoutNullStreams;
      const killWindowsTree = vi.fn(() => "succeeded" as const);
      const resultPromise = runNativeDialogProcess("fixed-helper", [], "", 100, undefined, {
        platform: "win32",
        processEnv: { SystemRoot: String.raw`C:\Windows` },
        killWindowsTree,
        spawnProcess: () => child,
      });

      Object.defineProperty(child, "exitCode", { value: 0, configurable: true });
      await vi.advanceTimersByTimeAsync(100);

      expect(killWindowsTree).not.toHaveBeenCalled();
      expect(kill).not.toHaveBeenCalled();
      processEvents.emit("close", 0);
      await expect(resultPromise).resolves.toMatchObject({
        exitCode: 0,
        windowsTreeKill: "not-attempted",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("delivers stdin to the child and captures stdout", async () => {
    const result = await runNativeDialogProcess(
      process.execPath,
      ["-e", "process.stdin.pipe(process.stdout)"],
      '{"echo":"süß"}',
      10_000,
    );
    expect(result.exitCode).toBe(0);
    expect(result.timedOut).toBe(false);
    expect(result.stdout).toBe('{"echo":"süß"}');
  });

  it("terminates a hung child at the timeout", async () => {
    const result = await runNativeDialogProcess(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      "",
      150,
    );
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
  });

  it("bounds a Windows helper tree before signalling the immediate child", async () => {
    const treeKills: number[] = [];
    const result = await runNativeDialogProcess(
      process.execPath,
      ["-e", "setTimeout(() => {}, 60000)"],
      "",
      150,
      undefined,
      {
        platform: "win32",
        processEnv: { SystemRoot: String.raw`C:\Windows` },
        killWindowsTree: (pid) => {
          treeKills.push(pid);
          return "succeeded";
        },
      },
    );

    expect(treeKills).toHaveLength(1);
    expect(result.windowsTreeKill).toBe("succeeded");
    expect(result.windowsTreeKillEscalation).toBeUndefined();
    expect(result.timedOut).toBe(true);
  });

  it("caps runaway stdout and reports the overflow", async () => {
    const result = await runNativeDialogProcess(
      process.execPath,
      ["-e", "process.stdout.write('x'.repeat(400 * 1024))"],
      "",
      10_000,
    );
    expect(result.outputExceeded).toBe(true);
  });

  it("truncates overflowing stdout to the byte cap, not the character cap, for non-ASCII content", async () => {
    // 100,000 copies of a 3-byte-UTF-8 BMP character: 100,000 UTF-16 code units but 300,000
    // bytes, comfortably past the 256 KiB cap while staying well under it in code-unit count.
    const result = await runNativeDialogProcess(
      process.execPath,
      ["-e", "process.stdout.write('日'.repeat(100000))"],
      "",
      10_000,
    );
    expect(result.outputExceeded).toBe(true);
    expect(Buffer.byteLength(result.stdout, "utf8")).toBeLessThanOrEqual(256 * 1024);
  });

  it("escalates to SIGKILL when the output cap is exceeded, without waiting for the interaction timeout", async () => {
    const startedAt = Date.now();
    const result = await runNativeDialogProcess(
      process.execPath,
      [
        "-e",
        "process.on('SIGTERM', () => {}); " +
          "process.stdout.write('x'.repeat(400 * 1024)); " +
          "setInterval(() => {}, 1000);",
      ],
      "",
      30_000,
    );
    expect(result.outputExceeded).toBe(true);
    // The interaction timeout (30s) never fired — the output-cap kill escalated on its own.
    expect(result.timedOut).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(8_000);
  }, 10_000);

  // Regression: #2906 round 2. Passing `signal` to child_process.spawn made Node send SIGTERM and
  // emit an AbortError before the child had exited. Cancellation is now owned by the same explicit
  // escalation path as timeout/output overflow (and, on Windows, tree-kills before child.kill).
  // This pins that abort keeps the promise pending until the child actually exits.
  it("keeps the promise pending through an aborted signal until the child actually exits (SIGKILL escalation)", async () => {
    // #2906 round 3: runNativeDialogProcess only resolves once, at real exit, so the test cannot
    // observe the child's stdout while it is still running through the function's own return
    // value. A fixed sleep guessing when the child has installed its SIGTERM handler is flaky on a
    // slow/loaded runner (abort fires before the handler exists, killing the child via the default
    // disposition instead of exercising the ignore-then-escalate path this test pins) and wastes
    // time on a fast one. Instead, the child writes a marker file right after installing its
    // handler -- an out-of-band readiness channel independent of runNativeDialogProcess's own
    // stdio pipes -- and the test polls for that file (a condition, not a guessed duration).
    const readyDir = mkdtempSync(join(tmpdir(), "keiko-native-dialog-ready-"));
    const readyPath = join(readyDir, `${randomUUID()}.ready`);
    try {
      const controller = new AbortController();
      const startedAt = Date.now();
      const resultPromise = runNativeDialogProcess(
        process.execPath,
        [
          "-e",
          "process.on('SIGTERM', () => {}); " +
            `require('node:fs').writeFileSync(${JSON.stringify(readyPath)}, 'ready'); ` +
            "setInterval(() => {}, 1000);",
        ],
        "",
        30_000,
        controller.signal,
      );
      await vi.waitFor(
        () => {
          expect(existsSync(readyPath)).toBe(true);
        },
        { timeout: 5_000, interval: 10 },
      );
      controller.abort();

      const result = await resultPromise;

      // Before the fix this resolved almost immediately (~300ms, exitCode 127) from the
      // abort-driven 'error' event alone, while the child was still alive. Now it can only settle
      // once the SIGKILL escalation (armed by the abort) has actually terminated the child via
      // 'close'.
      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(2_000);
      expect(result.exitCode).toBeNull();
      expect(result.timedOut).toBe(false);
    } finally {
      rmSync(readyDir, { recursive: true, force: true });
    }
  }, 15_000);

  it("spawns the helper with a minimal, allowlisted environment instead of full inheritance", async () => {
    const sentinelName = "KEIKO_TEST_NATIVE_DIALOG_SECRET";
    vi.stubEnv(sentinelName, "super-secret-value");
    try {
      const result = await runNativeDialogProcess(
        process.execPath,
        ["-e", "process.stdout.write(JSON.stringify(process.env))"],
        "",
        10_000,
      );
      const childEnv = JSON.parse(result.stdout) as Record<string, string | undefined>;
      expect(childEnv[sentinelName]).toBeUndefined();
      expect(childEnv.PATH).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reports a missing binary as exit 127 instead of throwing", async () => {
    const result = await runNativeDialogProcess(
      "/nonexistent/keiko-native-dialog-binary",
      [],
      "config that nobody reads",
      1_000,
    );
    expect(result.exitCode).toBe(127);
  });

  it("keeps stderr separate from stdout", async () => {
    const result = await runNativeDialogProcess(
      process.execPath,
      ["-e", "process.stderr.write('diagnostic'); process.stdout.write('payload')"],
      "",
      10_000,
    );
    expect(result.stdout).toBe("payload");
    expect(result.stderr).toBe("diagnostic");
  });
});

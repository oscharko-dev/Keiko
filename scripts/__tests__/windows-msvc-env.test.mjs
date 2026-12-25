// Hermetic coverage for the script-owned MSVC toolchain resolution (#3072/#3075): the real
// chain only ever executes on a Windows host with Visual Studio, so vswhere and the vcvars
// import are exercised here through module-level mocks of spawnSync/existsSync — no process
// is spawned and no Windows host is required.
import { tmpdir } from "node:os";
import { join } from "node:path";
import { URL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

const spawnSyncMock = vi.fn();
const existsSyncMock = vi.fn();

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, spawnSync: (...args) => spawnSyncMock(...args) };
});
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, existsSync: (...args) => existsSyncMock(...args) };
});

const realFs = await vi.importActual("node:fs");
existsSyncMock.mockImplementation((path) => realFs.existsSync(path));

const { buildWindowsGenerationLauncher } = await import("../stage-portable-runtime.mjs");
const {
  assertWindowsRuntimeResourceCompiler,
  resolveWindowsMsvcEnv,
  resolveWindowsRuntimeMsvcEnv,
  windowsToolFromPath,
} = await import("../lib/windows-msvc.mjs");
const { compileSetupBootstrap, WindowsPortableSetupError } =
  await import("../build-windows-portable-setup.mjs");

const VSWHERE_SUFFIX = ["Microsoft Visual Studio", "Installer", "vswhere.exe"].join(
  process.platform === "win32" ? "\\" : "/",
);

function vcvarsDump(lines) {
  return { status: 0, stdout: `${lines.join("\r\n")}\r\n` };
}

describe("resolveWindowsMsvcEnv", () => {
  afterEach(() => {
    spawnSyncMock.mockReset();
    existsSyncMock.mockImplementation((path) => realFs.existsSync(path));
  });

  it("uses a Developer Command Prompt environment as-is without spawning anything", () => {
    const baseEnv = { INCLUDE: String.raw`C:\inc`, LIB: String.raw`C:\lib` };
    expect(resolveWindowsMsvcEnv(baseEnv)).toBe(baseEnv);
    expect(spawnSyncMock).not.toHaveBeenCalled();
  });

  it("imports vcvars when only one of INCLUDE and LIB is present", () => {
    // A half-initialized environment is NOT a Developer Command Prompt: both partial shapes
    // must take the full import path and come back complete.
    for (const partial of [{ INCLUDE: String.raw`C:\inc` }, { LIB: String.raw`C:\lib` }]) {
      spawnSyncMock.mockReset();
      existsSyncMock.mockImplementation((path) => String(path).endsWith("vswhere.exe"));
      spawnSyncMock
        .mockReturnValueOnce({ status: 0, stdout: "C:\\VS\\2022\n" })
        .mockReturnValueOnce(
          vcvarsDump(["Path=C:\\VS\\bin", "INCLUDE=C:\\VS\\include", "LIB=C:\\VS\\lib"]),
        );
      const resolved = resolveWindowsMsvcEnv(partial);
      expect(spawnSyncMock).toHaveBeenCalledTimes(2);
      expect(resolved.INCLUDE).toBe("C:\\VS\\include");
      expect(resolved.LIB).toBe("C:\\VS\\lib");
    }
  });

  it("imports the vcvars64 environment and merges every PATH case variant onto one key", () => {
    existsSyncMock.mockImplementation((path) => String(path).endsWith("vswhere.exe"));
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "C:\\VS\\2022\n" })
      .mockReturnValueOnce(
        vcvarsDump([
          "Path=C:\\VS\\bin;C:\\Windows\\system32",
          "INCLUDE=C:\\VS\\include",
          "LIB=C:\\VS\\lib",
        ]),
      );

    const resolved = resolveWindowsMsvcEnv({
      SystemRoot: String.raw`C:\Windows`,
      PATH: String.raw`C:\old`,
      "ProgramFiles(x86)": String.raw`C:\Program Files (x86)`,
    });

    expect(resolved.INCLUDE).toBe("C:\\VS\\include");
    expect(resolved.LIB).toBe("C:\\VS\\lib");
    // cmd emits `Path=`, the parent carried `PATH=`: exactly one canonical key must survive.
    const pathKeys = Object.keys(resolved).filter((key) => key.toUpperCase() === "PATH");
    expect(pathKeys).toEqual(["PATH"]);
    expect(resolved.PATH).toBe("C:\\VS\\bin;C:\\Windows\\system32");

    expect(String(spawnSyncMock.mock.calls[0]?.[0])).toContain(VSWHERE_SUFFIX);
    // Both discovery outputs must be forced to UTF-8, or a non-ASCII installation path is
    // corrupted by the console code page before the toolchain lookup ever runs.
    expect(spawnSyncMock.mock.calls[0]?.[1]).toContain("-utf8");
    expect(String(spawnSyncMock.mock.calls[1]?.[0])).toContain("cmd.exe");
    expect(String(spawnSyncMock.mock.calls[1]?.[1]?.[3])).toContain("vcvars64.bat");
    expect(String(spawnSyncMock.mock.calls[1]?.[1]?.[3])).toContain("chcp 65001");
    // The dump extends exactly the caller's environment, never the implicit process.env.
    expect(spawnSyncMock.mock.calls[1]?.[2]?.env).toEqual({
      SystemRoot: String.raw`C:\Windows`,
      PATH: String.raw`C:\old`,
      "ProgramFiles(x86)": String.raw`C:\Program Files (x86)`,
    });
  });

  it("resolves vswhere under the canonical Program Files (x86) when the variable is relative", () => {
    const probed = [];
    existsSyncMock.mockImplementation((path) => {
      probed.push(String(path));
      return false;
    });
    expect(() => resolveWindowsMsvcEnv({ "ProgramFiles(x86)": "relative\\pf" })).toThrow(
      /vswhere missing/u,
    );
    expect(probed.at(-1)?.startsWith("C:\\Program Files (x86)")).toBe(true);
  });

  it("fails closed when vswhere finds no C++ build tools installation", () => {
    existsSyncMock.mockImplementation((path) => String(path).endsWith("vswhere.exe"));
    spawnSyncMock.mockReturnValueOnce({ status: 0, stdout: "\n" });
    expect(() => resolveWindowsMsvcEnv({})).toThrow(/are not installed/u);
  });

  it("fails closed when the vcvars64 import itself fails", () => {
    existsSyncMock.mockImplementation((path) => String(path).endsWith("vswhere.exe"));
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "C:\\VS\\2022\n" })
      .mockReturnValueOnce({ status: 1, stdout: "" });
    expect(() => resolveWindowsMsvcEnv({})).toThrow(/vcvars64\.bat/u);
  });

  it("fails closed when the imported environment still lacks INCLUDE and LIB", () => {
    existsSyncMock.mockImplementation((path) => String(path).endsWith("vswhere.exe"));
    spawnSyncMock
      .mockReturnValueOnce({ status: 0, stdout: "C:\\VS\\2022\n" })
      .mockReturnValueOnce(vcvarsDump(["Path=C:\\VS\\bin"]));
    expect(() => resolveWindowsMsvcEnv({})).toThrow(/did not define INCLUDE and LIB/u);
  });
});

describe("resolveWindowsRuntimeMsvcEnv", () => {
  const pinned = String.raw`C:\VS\BuildTools`;
  const tools = `${pinned}\\VC\\Tools\\MSVC\\14.52.37025`;
  const bin = `${tools}\\bin\\Hostx64\\x64`;
  const sdkRoot = String.raw`C:\Windows Kits\10`;
  const sdkBin = `${sdkRoot}\\bin\\10.0.26100.0\\x64`;
  const sdkInclude = ["um", "shared", "ucrt"]
    .map((kind) => `${sdkRoot}\\Include\\10.0.26100.0\\${kind}`)
    .join(";");
  const sdkLib = ["um", "ucrt"]
    .map((kind) => `${sdkRoot}\\Lib\\10.0.26100.0\\${kind}\\x64`)
    .join(";");
  const ambient = { INCLUDE: "wrong include", LIB: "wrong lib", VSCMD_VER: "18.13", _CL_: "/DOLD" };

  function mockCandidate(
    installation,
    {
      compiler = "19.52.37029.0",
      sdk = "10.0.26100.0",
      include = sdkInclude,
      probeLinker = true,
      resourcePath,
    } = {},
  ) {
    const root = `${installation}\\VC\\Tools\\MSVC\\14.52.37025`;
    spawnSyncMock
      .mockReturnValueOnce(
        vcvarsDump([
          `Path=${root}\\bin\\Hostx64\\x64${resourcePath === undefined ? "" : `;${resourcePath}`}`,
          `VCToolsInstallDir=${root}\\`,
          "VCToolsVersion=14.52.37025",
          `WindowsSdkDir=${sdkRoot}\\`,
          `WindowsSDKVersion=${sdk}\\`,
          `UniversalCRTSdkDir=${sdkRoot}\\`,
          `UCRTVersion=${sdk}`,
          `INCLUDE=${include}`,
          `LIB=${sdkLib}`,
        ]),
      )
      .mockReturnValueOnce({ status: 2, stdout: `Compiler Version ${compiler} for x64\n` });
    if (probeLinker) {
      spawnSyncMock.mockReturnValueOnce({
        status: 0,
        stdout: "Incremental Linker Version 14.52.37029.0\n",
      });
    }
  }

  function mockInstallation(options) {
    existsSyncMock.mockImplementation((path) => /(?:vswhere|cl|link)\.exe$/u.test(String(path)));
    spawnSyncMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify([
        { installationPath: String.raw`C:\VS\Enterprise`, installationVersion: "18.13.12503.80" },
        { installationPath: pinned, installationVersion: "18.12.12412.261" },
      ]),
    });
    mockCandidate(pinned, options);
  }

  afterEach(() => {
    spawnSyncMock.mockReset();
    existsSyncMock.mockImplementation((path) => realFs.existsSync(path));
  });

  it("locates a tool by absolute path on the resolved PATH and throws when absent", () => {
    existsSyncMock.mockImplementation((path) => String(path).endsWith("cl.exe"));
    const sep = process.platform === "win32" ? "\\" : "/";
    expect(windowsToolFromPath("C:\\VS\\bin;C:\\other", "cl.exe")).toBe(`C:\\VS\\bin${sep}cl.exe`);
    existsSyncMock.mockImplementation(() => false);
    expect(() => windowsToolFromPath("C:\\VS\\bin", "rc.exe")).toThrow(
      "MSVC tool rc.exe was not found",
    );
    expect(() => windowsToolFromPath(undefined, "cl.exe")).toThrow("was not found");
  });

  it("isolates the pinned tool and SDK from an ambient developer prompt", () => {
    mockInstallation();
    const resolved = resolveWindowsRuntimeMsvcEnv(ambient);
    expect(resolved).toMatchObject({
      PATH: bin,
      INCLUDE: sdkInclude,
      VCToolsVersion: "14.52.37025",
      WindowsSDKVersion: "10.0.26100.0",
    });
    const [discovery, discoveryArgs] = spawnSyncMock.mock.calls[0];
    expect(discovery).toContain(VSWHERE_SUFFIX);
    expect(discoveryArgs).toContain("-utf8");
    const [, args, options] = spawnSyncMock.mock.calls[1];
    expect(args.at(-1)).toContain("vcvarsall.bat");
    expect(args.at(-1)).toContain("chcp 65001");
    expect(args.at(-1)).toContain("x64 10.0.26100.0 -vcvars_ver=14.52.37025");
    expect(options.env).not.toHaveProperty("VSCMD_VER");
    expect(options.env).not.toHaveProperty("INCLUDE");
    expect(options.env).not.toHaveProperty("_CL_");
  });

  it("refuses a newer default installation when the pinned one is absent", () => {
    existsSyncMock.mockImplementation((path) => String(path).endsWith("vswhere.exe"));
    spawnSyncMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify([{ installationVersion: "18.13.12503.80" }]),
    });
    expect(() => resolveWindowsRuntimeMsvcEnv(ambient)).toThrow("18.12.12412.261");
    expect(spawnSyncMock).toHaveBeenCalledOnce();
  });

  it("refuses a wrong SDK even inside the pinned Visual Studio installation", () => {
    mockInstallation({ sdk: "10.0.26200.0" });
    expect(() => resolveWindowsRuntimeMsvcEnv(ambient)).toThrow("SDK 10.0.26100.0");
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
  });

  it("refuses include directories outside the selected SDK even when its version is correct", () => {
    mockInstallation({ include: String.raw`C:\unapproved\include` });
    expect(() => resolveWindowsRuntimeMsvcEnv(ambient)).toThrow("SDK 10.0.26100.0");
    expect(spawnSyncMock).toHaveBeenCalledTimes(2);
  });

  it("refuses changed compiler bytes identified as another build of the same toolset", () => {
    mockInstallation({ compiler: "19.52.37030.1" });
    expect(() => resolveWindowsRuntimeMsvcEnv(ambient)).toThrow("19.52.37029");
  });

  it("chooses a matching compiler when a same-version IDE has another servicing build", () => {
    const stale = String.raw`C:\VS\Enterprise`;
    existsSyncMock.mockImplementation((path) => /(?:vswhere|cl|link)\.exe$/u.test(String(path)));
    spawnSyncMock.mockReturnValueOnce({
      status: 0,
      stdout: JSON.stringify([
        { installationPath: stale, installationVersion: "18.12.12412.261" },
        { installationPath: pinned, installationVersion: "18.12.12412.261" },
      ]),
    });
    mockCandidate(stale, { compiler: "19.52.37032.0", probeLinker: false });
    mockCandidate(pinned);
    expect(resolveWindowsRuntimeMsvcEnv(ambient).PATH).toBe(bin);
  });

  function mockNativeCompile(resourcePath) {
    mockInstallation({ resourcePath });
    existsSyncMock.mockImplementation(
      (path) =>
        /(?:vswhere|cl|link)\.exe$/u.test(String(path)) ||
        path === join(resourcePath, "rc.exe") ||
        realFs.existsSync(path),
    );
    spawnSyncMock.mockImplementation((_command, args) => {
      const output = args.find((arg) => arg.startsWith("/Fe:"));
      if (output !== undefined) realFs.writeFileSync(output.slice(4), "launcher fixture");
      return { status: 0 };
    });
  }

  const producers = [
    [
      "protected generation launcher",
      (path) => buildWindowsGenerationLauncher(path, "a".repeat(64)),
      "reports and exits",
    ],
    [
      "setup bootstrap",
      (path) =>
        compileSetupBootstrap({
          payloadSha256Hex: "b".repeat(64),
          payloadSizeBytes: 1,
          outputPath: path,
        }),
      "throws its own error",
    ],
  ];
  const foreignCompilers = [
    String.raw`C:\Outside\bin`,
    sdkBin.replace("10.0.26100.0", "10.0.19041.0"),
    sdkBin.replace(/x64$/u, "x86"),
  ];
  const rejections = producers.flatMap(([name, build, kind]) =>
    foreignCompilers.map((folder) => [folder, name, build, kind]),
  );

  it.each(producers)("uses the admitted compiler and resource tools for the %s", (_name, build) => {
    const root = realFs.mkdtempSync(join(tmpdir(), "keiko-admitted-msvc-"));
    mockNativeCompile(sdkBin);
    try {
      build(join(root, "Keiko.exe"));
      const [resource, compile] = spawnSyncMock.mock.calls.slice(4);
      expect(resource[0]).toBe(join(sdkBin, "rc.exe"));
      expect(compile[0]).toBe(join(bin, "cl.exe"));
      expect(resource[2].env).toBe(compile[2].env);
      expect(compile[2].env.WindowsSDKVersion).toBe("10.0.26100.0");
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects a resource compiler under an SDK root that is not absolute", () => {
    const compiler = String.raw`sdk\bin\10.0.26100.0\x64\rc.exe`;
    expect(() => assertWindowsRuntimeResourceCompiler({ WindowsSdkDir: "sdk" }, compiler)).toThrow(
      "approved Windows SDK",
    );
  });

  it.each(rejections)(
    "rejects the resource compiler in %s for the %s",
    (folder, _name, build, kind) => {
      const root = realFs.mkdtempSync(join(tmpdir(), "keiko-admitted-msvc-"));
      mockNativeCompile(folder);
      const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
      const exitSpy = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("process.exit");
      });
      try {
        let failure;
        try {
          build(join(root, "Keiko.exe"));
        } catch (error) {
          failure = error;
        }
        const shown = `${failure?.message} ${errorSpy.mock.calls.flat().join(" ")}`;
        expect(shown).toMatch(/approved Windows SDK/u);
        const exits = kind === "reports and exits" ? [[1]] : [];
        expect(exitSpy.mock.calls).toEqual(exits);
        expect(failure instanceof WindowsPortableSetupError).toBe(kind === "throws its own error");
        expect(spawnSyncMock).toHaveBeenCalledTimes(4);
        expect(realFs.readdirSync(root)).toEqual([]);
      } finally {
        errorSpy.mockRestore();
        exitSpy.mockRestore();
        realFs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe("buildWindowsGenerationLauncher", () => {
  const generationId = "a".repeat(64);

  it("uses the same launcher compiler for portable staging and protected generation closure", () => {
    const stage = realFs.readFileSync(
      new URL("../stage-portable-runtime.mjs", import.meta.url),
      "utf8",
    );
    const signing = realFs.readFileSync(
      new URL("../windows-portable-signing.mjs", import.meta.url),
      "utf8",
    );
    expect(stage).toContain("compileWindowsLauncher(target, destination);");
    expect(stage).toContain("{ compile = compileWindowsLauncher }");
    expect(signing).toContain(
      'buildWindowsGenerationLauncher(join(stageRoot, "payload", "Keiko", "Keiko.exe"), generationId);',
    );
  });

  it("binds the exact generation ID to the injected Windows launcher compiler", () => {
    const root = realFs.mkdtempSync(join(tmpdir(), "keiko-generation-launcher-"));
    const destination = join(root, "nested", "Keiko.exe");
    const compile = vi.fn((_target, output) => realFs.writeFileSync(output, "launcher fixture"));

    try {
      expect(buildWindowsGenerationLauncher(destination, generationId, { compile })).toBe(
        destination,
      );
      expect(compile).toHaveBeenCalledOnce();
      expect(compile.mock.calls[0]?.[0]?.platformTarget).toBe("windows-x64");
      expect(compile.mock.calls[0]?.slice(1)).toEqual([destination, generationId]);
      expect(realFs.statSync(destination).isFile()).toBe(true);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects malformed bindings and compiler output that is not a fixed executable", () => {
    const root = realFs.mkdtempSync(join(tmpdir(), "keiko-generation-launcher-"));
    const destination = join(root, "Keiko.exe");
    const compile = vi.fn();
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`process.exit(${String(code)})`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      expect(() =>
        buildWindowsGenerationLauncher(destination, "not-a-generation", { compile }),
      ).toThrow("process.exit(1)");
      expect(compile).not.toHaveBeenCalled();
      expect(() => buildWindowsGenerationLauncher(destination, generationId, { compile })).toThrow(
        "process.exit(1)",
      );
      expect(String(errorSpy.mock.calls.at(-1)?.[0])).toContain(
        "generation launcher build did not produce the fixed executable",
      );
    } finally {
      errorSpy.mockRestore();
      exitSpy.mockRestore();
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });
});

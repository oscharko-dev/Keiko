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
const { resolveWindowsRuntimeMsvcEnv, windowsToolFromPath } =
  await import("../lib/windows-msvc.mjs");
const { compileSetupBootstrap } = await import("../build-windows-portable-setup.mjs");

const VSWHERE_SUFFIX = ["Microsoft Visual Studio", "Installer", "vswhere.exe"].join(
  process.platform === "win32" ? "\\" : "/",
);

function vcvarsDump(lines) {
  return { status: 0, stdout: `${lines.join("\r\n")}\r\n` };
}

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
    ],
    [
      "setup bootstrap",
      (path) =>
        compileSetupBootstrap({
          payloadSha256Hex: "b".repeat(64),
          payloadSizeBytes: 1,
          outputPath: path,
        }),
    ],
  ];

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

  it.each(producers)("rejects an outside resource compiler for the %s", (_name, build) => {
    const root = realFs.mkdtempSync(join(tmpdir(), "keiko-admitted-msvc-"));
    mockNativeCompile(String.raw`C:\Outside\bin`);
    try {
      expect(() => build(join(root, "Keiko.exe"))).toThrow(/approved Windows SDK/u);
      expect(spawnSyncMock).toHaveBeenCalledTimes(4);
      expect(realFs.readdirSync(root)).toEqual([]);
    } finally {
      realFs.rmSync(root, { recursive: true, force: true });
    }
  });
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

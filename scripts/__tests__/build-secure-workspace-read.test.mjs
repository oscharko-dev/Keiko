import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  buildCompilerEnvironment,
  runSecureWorkspaceReadBuild,
} from "../build-secure-workspace-read.mjs";

const temporaryDirectories = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

describe("Windows runtime helper source custody", () => {
  it.each([
    [
      "build-secure-workspace-read.mjs",
      "runSecureWorkspaceReadBuild",
      "secure-workspace-read/secure_workspace_read.c",
    ],
    [
      "build-runtime-supervisor.mjs",
      "runRuntimeSupervisorBuild",
      "runtime-supervisor/windows/keiko_runtime_supervisor.c",
    ],
  ])(
    "compiles %s from its checkout when the caller uses a different directory",
    async (file, name, source) => {
      const cwd = await mkdtemp(join(tmpdir(), "keiko-runtime-builder-cwd-"));
      temporaryDirectories.push(cwd);
      const moduleUrl = new URL(`../${file}`, import.meta.url);
      const expected = fileURLToPath(new URL(`../../native/${source}`, import.meta.url));
      const code = [
        "const [moduleUrl, buildName, output] = process.argv.slice(1);",
        "const build = (await import(moduleUrl))[buildName];",
        "const result = await build({",
        "  argv: [process.execPath, moduleUrl, 'windows-x64', output],",
        "  resolveMsvcEnvImpl: () => ({}),",
        "  resolveCompilerImpl: () => 'cl.exe',",
        "  spawnSyncImpl: (_compiler, args) => { process.stdout.write(JSON.stringify(args)); return { status: 0 }; },",
        "});",
        "process.exitCode = result;",
      ].join("\n");
      const output = execFileSync(
        process.execPath,
        ["--input-type=module", "-e", code, moduleUrl.href, name, join(cwd, "helper.exe")],
        {
          cwd,
          encoding: "utf8",
        },
      );
      expect(JSON.parse(output)).toContain(expected);
    },
  );
});

describe("secure workspace read compiler environment", () => {
  it("imports the MSVC environment itself when INCLUDE and LIB are absent (#3084)", () => {
    // The workflow persists no MSVC environment: outside a Developer Command Prompt the
    // builder must resolve the toolchain via the shared lib instead of shipping a bare PATH.
    let resolved = 0;
    const environment = buildCompilerEnvironment("windows-x64", { PATH: "C:\\old" }, (base) => {
      resolved += 1;
      return {
        ...base,
        PATH: "C:\\VS\\bin;C:\\old",
        INCLUDE: "C:\\VS\\include",
        LIB: "C:\\VS\\lib",
        LIBPATH: "C:\\VS\\libpath",
      };
    });
    expect(resolved).toBe(1);
    expect(environment).toEqual({
      PATH: "C:\\VS\\bin;C:\\old",
      INCLUDE: "C:\\VS\\include",
      LIB: "C:\\VS\\lib",
      LIBPATH: "C:\\VS\\libpath",
    });
  });

  it("resolves the approved toolchain even in a Developer Command Prompt (#3084, #4713)", () => {
    let resolved = 0;
    const environment = buildCompilerEnvironment(
      "windows-x64",
      { PATH: "C:\\MSVC\\bin", INCLUDE: "C:\\inc", LIB: "C:\\lib" },
      (base) => {
        resolved += 1;
        return { ...base, PATH: "C:\\pinned\\bin" };
      },
    );
    expect(resolved).toBe(1);
    expect(environment).toEqual({
      PATH: "C:\\pinned\\bin",
      INCLUDE: "C:\\inc",
      LIB: "C:\\lib",
    });
  });

  it("keeps the macOS compiler environment minimal", () => {
    expect(
      buildCompilerEnvironment("macos-arm64", {
        PATH: "/trusted/bin",
        INCLUDE: "ignored",
        HOME: "ignored",
      }),
    ).toEqual({ PATH: "/trusted/bin" });
  });

  it("keeps the Linux compiler environment minimal", () => {
    expect(
      buildCompilerEnvironment("linux-x64", {
        PATH: "/trusted/bin",
        INCLUDE: "ignored",
        HOME: "ignored",
      }),
    ).toEqual({ PATH: "/trusted/bin" });
  });

  it("forwards exact Windows toolchain paths and excludes injection variables", () => {
    const raw = {
      PATH: "C:\\MSVC\\bin;C:\\Windows\\System32",
      INCLUDE: "C:\\SDK\\include;C:\\MSVC\\include",
      LIB: "C:\\SDK\\lib;C:\\MSVC\\lib",
      LIBPATH: "C:\\MSVC\\libpath;C:\\SDK\\references",
      CL: "/DUNTRUSTED",
      _CL_: "/link untrusted.lib",
      LINK: "/INCREMENTAL",
      HOME: "C:\\Users\\ignored",
      TMP: "C:\\ignored",
      UNDEFINED_VALUE: undefined,
    };
    const environment = buildCompilerEnvironment("windows-x64", raw, (resolved) => resolved);

    expect(environment).toEqual({
      PATH: "C:\\MSVC\\bin;C:\\Windows\\System32",
      INCLUDE: "C:\\SDK\\include;C:\\MSVC\\include",
      LIB: "C:\\SDK\\lib;C:\\MSVC\\lib",
      LIBPATH: "C:\\MSVC\\libpath;C:\\SDK\\references",
    });
  });

  it("omits undefined allowlisted values", () => {
    expect(
      buildCompilerEnvironment(
        "windows-x64",
        {
          PATH: "C:\\MSVC\\bin",
          INCLUDE: undefined,
          LIB: undefined,
          LIBPATH: undefined,
        },
        (environment) => environment,
      ),
    ).toEqual({ PATH: "C:\\MSVC\\bin" });
  });

  it.each(["bad\rvalue", "bad\nvalue", "bad\0value"])(
    "fails closed on a forwarded control character in %j",
    (value) => {
      expect(() =>
        buildCompilerEnvironment(
          "windows-x64",
          { PATH: "C:\\trusted", INCLUDE: value },
          (environment) => environment,
        ),
      ).toThrow("invalid compiler environment variable: INCLUDE");
    },
  );

  it("rejects an invalid environment before invoking the compiler", async () => {
    let compilerInvoked = false;
    await expect(
      runSecureWorkspaceReadBuild({
        argv: [
          "node",
          "build-secure-workspace-read.mjs",
          "windows-x64",
          join(tmpdir(), "secure-read.exe"),
        ],
        environment: { PATH: "C:\\MSVC\\bin", LIB: "bad\nvalue" },
        spawnSyncImpl: () => {
          compilerInvoked = true;
          return { status: 0 };
        },
        resolveMsvcEnvImpl: (environment) => environment,
        resolveCompilerImpl: () => "C:\\MSVC\\bin\\cl.exe",
      }),
    ).rejects.toThrow("invalid compiler environment variable: LIB");
    expect(compilerInvoked).toBe(false);
  });

  it("passes only the filtered environment to the Windows compiler invocation", async () => {
    const root = await mkdtemp(join(tmpdir(), "keiko-secure-read-build-"));
    temporaryDirectories.push(root);
    const destination = join(root, "nested", "secure-read.exe");
    let invocation;

    const status = await runSecureWorkspaceReadBuild({
      argv: ["node", "build-secure-workspace-read.mjs", "windows-x64", destination],
      environment: {
        PATH: "C:\\MSVC\\bin",
        INCLUDE: "C:\\SDK\\include;C:\\MSVC\\include",
        LIB: "C:\\SDK\\lib;C:\\MSVC\\lib",
        LIBPATH: "C:\\MSVC\\libpath",
        CL: "/DUNTRUSTED",
        LINK: "/INCREMENTAL",
        SECRET: "not-for-the-compiler",
      },
      spawnSyncImpl: (command, args, options) => {
        invocation = { args, command, options };
        return { status: 0 };
      },
      resolveMsvcEnvImpl: (environment) => environment,
      resolveCompilerImpl: (_envPath, tool) => `C:\\MSVC\\bin\\${tool}`,
    });

    expect(status).toBe(0);
    // Absolute path, never a bare name: options.env.PATH is not reliably searched on Windows.
    expect(invocation.command).toBe("C:\\MSVC\\bin\\cl.exe");
    expect(invocation.args).toEqual(
      expect.arrayContaining(["/MT", "/link", "/DEPENDENTLOADFLAG:0x800"]),
    );
    expect(invocation.args).toContain("ntdll.lib");
    // The npm runtime lane compiles this helper's digest into the server (#4068): identical sources
    // must yield identical bytes, so both the compiler and the linker drop their timestamps.
    const linkIndex = invocation.args.indexOf("/link");
    expect(invocation.args.slice(0, linkIndex)).toContain("/Brepro");
    expect(invocation.args.slice(linkIndex)).toContain("/Brepro");
    expect(invocation.options).toEqual({
      env: {
        PATH: "C:\\MSVC\\bin",
        INCLUDE: "C:\\SDK\\include;C:\\MSVC\\include",
        LIB: "C:\\SDK\\lib;C:\\MSVC\\lib",
        LIBPATH: "C:\\MSVC\\libpath",
      },
      stdio: "inherit",
    });
  });

  it("writes Windows object files to a private directory it removes afterwards (#4068)", async () => {
    const root = await mkdtemp(join(tmpdir(), "keiko-secure-read-build-"));
    temporaryDirectories.push(root);
    let objectDirectory;

    const status = await runSecureWorkspaceReadBuild({
      argv: ["node", "build-secure-workspace-read.mjs", "windows-x64", join(root, "read.exe")],
      environment: { PATH: "C:\\MSVC\\bin", INCLUDE: "C:\\MSVC\\include", LIB: "C:\\MSVC\\lib" },
      spawnSyncImpl: (_command, args) => {
        const objectFlag = args.find((arg) => arg.startsWith("/Fo:"));
        objectDirectory = objectFlag?.slice("/Fo:".length, -1);
        expect(objectFlag?.endsWith("\\")).toBe(true);
        expect(existsSync(objectDirectory)).toBe(true);
        return { status: 0 };
      },
      resolveMsvcEnvImpl: (environment) => environment,
      resolveCompilerImpl: (_envPath, tool) => `C:\\MSVC\\bin\\${tool}`,
    });

    expect(status).toBe(0);
    expect(dirname(objectDirectory)).not.toBe(root);
    expect(existsSync(objectDirectory)).toBe(false);
  });

  it("builds the Linux helper with a hardened C11 compiler invocation", async () => {
    const root = await mkdtemp(join(tmpdir(), "keiko-secure-read-build-"));
    temporaryDirectories.push(root);
    const destination = join(root, "nested", "secure-read");
    let invocation;

    const status = await runSecureWorkspaceReadBuild({
      argv: ["node", "build-secure-workspace-read.mjs", "linux-x64", destination],
      environment: { PATH: "/trusted/bin", SECRET: "not-for-the-compiler" },
      spawnSyncImpl: (command, args, options) => {
        invocation = { args, command, options };
        return { status: 0 };
      },
    });

    expect(status).toBe(0);
    expect(invocation.command).toBe("cc");
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        "-D_GNU_SOURCE",
        "-o",
        destination,
      ]),
    );
    expect(invocation.options).toEqual({
      env: { PATH: "/trusted/bin" },
      stdio: "inherit",
    });
  });

  it.each([
    { target: "macos-arm64", architecture: "arm64" },
    { target: "macos-x64", architecture: "x86_64" },
  ])("builds $target for the approved engine's macOS minimum", async ({ target, architecture }) => {
    const root = await mkdtemp(join(tmpdir(), "keiko-secure-read-build-"));
    temporaryDirectories.push(root);
    const destination = join(root, "native", "keiko-secure-workspace-read");
    let invocation;

    const status = await runSecureWorkspaceReadBuild({
      argv: ["node", "build-secure-workspace-read.mjs", target, destination],
      environment: {
        PATH: "/trusted/bin",
        MACOSX_DEPLOYMENT_TARGET: "27.0",
        SDKROOT: "/untrusted/sdk",
        CFLAGS: "-mmacosx-version-min=27.0",
        SECRET: "not-for-the-compiler",
      },
      spawnSyncImpl: (command, args, options) => {
        invocation = { args, command, options };
        return { status: 0 };
      },
    });

    expect(status).toBe(0);
    expect(invocation.command).toBe("xcrun");
    expect(invocation.args).toEqual(
      expect.arrayContaining([
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        "-D_DARWIN_C_SOURCE",
        "-mmacosx-version-min=13.0",
        "-arch",
        architecture,
        "-o",
        destination,
      ]),
    );
    expect(invocation.options).toEqual({ env: { PATH: "/trusted/bin" }, stdio: "inherit" });
  });
});

import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runRuntimeSupervisorBuild } from "../build-runtime-supervisor.mjs";

const rootPackageVersion = JSON.parse(
  readFileSync(resolve(import.meta.dirname, "..", "..", "package.json"), "utf8"),
).version;

const temporaryRoots = [];

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "keiko-runtime-supervisor-build-"));
  temporaryRoots.push(root);
  return root;
}

afterEach(async () => {
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe("runtime supervisor build", () => {
  it("rejects malformed and unsupported invocations before spawning", async () => {
    const spawnSyncImpl = vi.fn();
    await expect(
      runRuntimeSupervisorBuild({ argv: ["node", "script"], spawnSyncImpl }),
    ).resolves.toBe(2);
    await expect(
      runRuntimeSupervisorBuild({
        argv: ["node", "script", "linux-arm64", "/tmp/helper"],
        spawnSyncImpl,
      }),
    ).resolves.toBe(2);
    expect(spawnSyncImpl).not.toHaveBeenCalled();
  });

  it("builds the Linux x64 native owner with its bounded environment and hardened ELF flags", async () => {
    const root = await temporaryRoot();
    const output = join(root, "keiko-runtime-supervisor");
    const spawnSyncImpl = vi.fn(() => ({ status: 0 }));
    await expect(
      runRuntimeSupervisorBuild({
        argv: ["node", "script", "linux-x64", output],
        environment: { PATH: "/usr/bin", CC: "/untrusted/compiler", CFLAGS: "-include /untrusted" },
        spawnSyncImpl,
      }),
    ).resolves.toBe(0);
    expect(spawnSyncImpl).toHaveBeenCalledExactlyOnceWith(
      "cc",
      expect.arrayContaining([
        "-std=c11",
        "-m64",
        "-Wall",
        "-Wextra",
        "-Werror",
        "-fPIE",
        "-pie",
        "-fstack-protector-strong",
        "-D_FORTIFY_SOURCE=3",
        "-Wl,-z,relro,-z,now,-z,noexecstack",
        "-o",
        output,
        resolve("native/runtime-supervisor/linux/keiko_runtime_supervisor.c"),
      ]),
      { env: { PATH: "/usr/bin" }, stdio: "inherit" },
    );
  });

  it.each([7, null])(
    "retains Linux compiler failure %s without building macOS components",
    async (status) => {
      const root = await temporaryRoot();
      const spawnSyncImpl = vi.fn(() => ({ status }));
      await expect(
        runRuntimeSupervisorBuild({
          argv: ["node", "script", "linux-x64", join(root, "supervisor")],
          environment: { PATH: "/usr/bin" },
          spawnSyncImpl,
        }),
      ).resolves.toBe(status ?? 1);
      expect(spawnSyncImpl).toHaveBeenCalledOnce();
    },
  );

  it("builds Windows with the bounded compiler environment and hardened loader flags", async () => {
    const root = await temporaryRoot();
    const output = join(root, "keiko-runtime-supervisor.exe");
    const environment = {
      PATH: String.raw`C:\Program Files\MSVC\bin`,
      INCLUDE: String.raw`C:\Program Files\MSVC\include`,
      LIB: String.raw`C:\Program Files\MSVC\lib`,
      LIBPATH: String.raw`C:\Program Files\MSVC\libpath`,
      CL: "/DUNTRUSTED",
    };
    const success = vi.fn(() => ({ status: 0 }));
    await expect(
      runRuntimeSupervisorBuild({
        argv: ["node", "script", "windows-x64", output],
        environment,
        spawnSyncImpl: success,
        resolveMsvcEnvImpl: (environment) => environment,
        resolveCompilerImpl: (_envPath, tool) => "C:\\Program Files\\MSVC\\bin\\" + tool,
      }),
    ).resolves.toBe(0);
    // Absolute path, never a bare name: options.env.PATH is not reliably searched on Windows.
    expect(success).toHaveBeenCalledWith(
      "C:\\Program Files\\MSVC\\bin\\cl.exe",
      expect.arrayContaining([
        "/std:c11",
        "/MT",
        `/Fe:${output}`,
        "/link",
        "/DEPENDENTLOADFLAG:0x800",
      ]),
      {
        env: {
          PATH: environment.PATH,
          INCLUDE: environment.INCLUDE,
          LIB: environment.LIB,
          LIBPATH: environment.LIBPATH,
        },
        stdio: "inherit",
      },
    );

    await expect(
      runRuntimeSupervisorBuild({
        argv: ["node", "script", "windows-x64", output],
        environment,
        spawnSyncImpl: () => ({ status: null }),
        resolveMsvcEnvImpl: (environment) => environment,
        resolveCompilerImpl: (_envPath, tool) => "C:\\Program Files\\MSVC\\bin\\" + tool,
      }),
    ).resolves.toBe(1);
  });

  it("keeps Windows object files out of the staged native helper directory", async () => {
    const root = await temporaryRoot();
    const output = join(root, "native", "keiko-runtime-supervisor.exe");
    let objectDirectory;
    const spawnSyncImpl = vi.fn((_compiler, args) => {
      const objectFlag = args.find((arg) => arg.startsWith("/Fo:"));
      objectDirectory = objectFlag?.slice("/Fo:".length, -1);
      expect(objectFlag?.endsWith("\\")).toBe(true);
      expect(existsSync(objectDirectory)).toBe(true);
      return { status: 0 };
    });
    await expect(
      runRuntimeSupervisorBuild({
        argv: ["node", "script", "windows-x64", output],
        environment: {
          PATH: String.raw`C:\Program Files\MSVC\bin`,
          INCLUDE: String.raw`C:\Program Files\MSVC\include`,
          LIB: String.raw`C:\Program Files\MSVC\lib`,
          LIBPATH: String.raw`C:\Program Files\MSVC\libpath`,
        },
        spawnSyncImpl,
        resolveMsvcEnvImpl: (environment) => environment,
        resolveCompilerImpl: () => "cl.exe",
      }),
    ).resolves.toBe(0);
    expect(spawnSyncImpl).toHaveBeenCalledOnce();
    expect(dirname(objectDirectory)).not.toBe(dirname(output));
    expect(existsSync(objectDirectory)).toBe(false);
  });

  it.each([
    ["macos-arm64", "arm64"],
    ["macos-x64", "x86_64"],
  ])("builds all %s components and materializes the extension plist", async (target, arch) => {
    const root = await temporaryRoot();
    const appRoot = join(root, "Keiko.app");
    const output = join(
      appRoot,
      "Contents",
      "Resources",
      "runtime",
      "native",
      "keiko-runtime-supervisor",
    );
    const invocations = [];
    const spawnSyncImpl = vi.fn((compiler, args, options) => {
      invocations.push({ args, compiler, options });
      return { status: 0 };
    });
    await expect(
      runRuntimeSupervisorBuild({
        argv: ["node", "script", target, output],
        environment: { PATH: "/usr/bin", HOME: "/ignored" },
        spawnSyncImpl,
      }),
    ).resolves.toBe(0);
    expect(invocations).toHaveLength(3);
    expect(invocations.every((invocation) => invocation.compiler === "xcrun")).toBe(true);
    expect(invocations.every((invocation) => invocation.args.includes(arch))).toBe(true);
    expect(invocations[1].args).toContain("-lEndpointSecurity");
    expect(invocations[2].args).toContain("SystemExtensions");
    expect(invocations[0].options.env).toEqual({ PATH: "/usr/bin" });
    const plist = await readFile(
      join(
        appRoot,
        "Contents",
        "Library",
        "SystemExtensions",
        "com.oscharko.keiko.runtime-monitor.systemextension",
        "Contents",
        "Info.plist",
      ),
      "utf8",
    );
    // The version comes from the root manifest the builder substitutes into the template. A
    // literal here would have to be edited by hand at every release bump, and a bump that
    // forgot it would fail a green suite for a reason that has nothing to do with the
    // substitution this test exists to prove (AGENTS.md: derive from the producer's input).
    expect(plist).toContain(`<string>${rootPackageVersion}</string>`);
    expect(plist).not.toContain("__KEIKO_VERSION__");
  });

  it("stops the macOS component sequence on the first failed compiler", async () => {
    const root = await temporaryRoot();
    const output = join(
      root,
      "Keiko.app",
      "Contents",
      "Resources",
      "runtime",
      "native",
      "keiko-runtime-supervisor",
    );
    const statuses = [0, 9];
    const spawnSyncImpl = vi.fn(() => ({ status: statuses.shift() }));
    await expect(
      runRuntimeSupervisorBuild({
        argv: ["node", "script", "macos-arm64", output],
        environment: { PATH: "/usr/bin" },
        spawnSyncImpl,
      }),
    ).resolves.toBe(9);
    expect(spawnSyncImpl).toHaveBeenCalledTimes(2);
  });
});

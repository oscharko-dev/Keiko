import { resetUnguardedChoice } from "../coding-runtime/unguardedRunChoice.js";
import { allowUnguardedForTest } from "../test-support/unguarded-choice.js";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { qualifiedWindowsRuntime } from "../test-support/qualified-windows-runtime.js";
import {
  preparationResults,
  withHelperPreparationFailure,
} from "../test-support/windows-helper-preparation.js";
import type { QualifiedPortableOpenCodeRuntime } from "../coding-runtime/productionPortableCodingRuntime.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as tools from "@oscharko-dev/keiko-tools";
import * as sandbox from "@oscharko-dev/keiko-sandbox";
import { detectWorkspaceAt } from "@oscharko-dev/keiko-workspace";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { executeVerificationEnforced } from "./verificationExecution.js";
import { closeFileServerLogSinks, createActivityLogSink } from "../observability/index.js";
import type { ResolvedPortableOpenCodeRuntime } from "../coding-runtime/productionOpenCodeBackend.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { CommandDeniedError } from "@oscharko-dev/keiko-security";
import {
  ISOLATION_UNAVAILABLE_DENIAL_PREFIX,
  buildVerificationPlan,
  detectScripts,
  scriptTableDigest,
} from "@oscharko-dev/keiko-verification";
import {
  attestWindowsStepSupervisor,
  isRealDirectory,
  realDirectory,
  realLocation,
  resolveWindowsStepSupervisor,
  resolveWindowsStepSupervisorSync,
  windowsMavenRepository,
  windowsReadRootAdmission,
  windowsStepReadRoots,
  type RealDirectoryFs,
  type WindowsReadRootHost,
} from "./windowsStepSupervisor.js";

// The person allowed checks without the Windows sandbox, unless a test asks first.
beforeEach(() => {
  allowUnguardedForTest("check");
});

const roots: string[] = [];

afterEach(() => {
  closeFileServerLogSinks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function temporary(prefix: string): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  roots.push(root);
  return root;
}

/** A released Windows runtime whose supervisor bytes match (or miss) its pin. */
function releasedRuntime(helperPath: string, sha256: string): QualifiedPortableOpenCodeRuntime {
  return qualifiedWindowsRuntime(dirname(helperPath), helperPath, sha256);
}

function persistedOutcomes(stateRoot: string): readonly Record<string, unknown>[] {
  closeFileServerLogSinks();
  return persistedActivityLogLines(
    readPersistedActivityLog(stateRoot),
    "editor.verification.windows-step-supervisor",
  ).map((line) =>
    expectActivityLogProof("editor.verification.windows-step-supervisor.emitted-line", line),
  );
}

describe("resolveWindowsStepSupervisor (#4496)", () => {
  it("is absent off Windows and records nothing there", async () => {
    const stateRoot = temporary("keiko-step-supervisor-log-");
    expect(
      await resolveWindowsStepSupervisor({
        platform: "darwin",
        activityLog: createActivityLogSink(stateRoot),
        runtime: () => {
          throw new Error("must not discover a runtime off Windows");
        },
      }),
    ).toBeUndefined();
    expect(persistedOutcomes(stateRoot)).toEqual([]);
  });

  it("hands out verified private copies of the pinned supervisor and records it available", async () => {
    const defined = new Map<string, string>();
    const drives = {
      define: (drive: string, root: string): "defined" => {
        defined.set(drive, root);
        return "defined";
      },
      remove: (drive: string): boolean => defined.delete(drive),
    };
    const stateRoot = temporary("keiko-step-supervisor-log-");
    const install = temporary("keiko-step-supervisor-install-");
    const helperPath = join(install, "keiko-runtime-supervisor.exe");
    const bytes = Buffer.from("verified supervisor bytes");
    writeFileSync(helperPath, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const supervisor = await resolveWindowsStepSupervisor({
      platform: "win32",
      env: {},
      activityLog: createActivityLogSink(stateRoot),
      correlationId: "step-supervisor-proof",
      runtime: () => releasedRuntime(helperPath, sha256),
      driveHost: drives,
      probeHelperLaunch: () => Promise.resolve("started"),
    });
    if (supervisor?.prepare === undefined) throw new Error("missing live supervisor preparation");
    const prepared = await supervisor.prepare(new AbortController().signal);
    expect(defined.size).toBe(0);
    const work = String.raw`C:\Users\dev\keiko-step-1`;
    const copy = prepared.acquire([work, String.raw`C:\Program Files\Java\jdk-21`]);
    expect(copy.path).not.toBe(helperPath);
    expect(existsSync(copy.path)).toBe(true);
    expect(copy.drives).toEqual([
      { root: work, drive: "Z:" },
      { root: String.raw`C:\Program Files\Java\jdk-21`, drive: "Y:" },
    ]);
    expect(supervisor.readRoots).toEqual([]);
    expect(supervisor).not.toHaveProperty("toolchainHomes");
    expect(supervisor.mavenRepository).toBeUndefined();
    const outcomes = persistedOutcomes(stateRoot);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({
      op: "editor.verification.windows-step-supervisor",
      correlationId: "step-supervisor-proof",
      outcome: "available",
      readRootCount: 0,
      readRootRefusedDriveRootCount: 0,
      readRootRefusedM2Count: 0,
      readRootRefusedCredentialCount: 0,
      readRootRefusedUnlistableCount: 0,
      mavenRepository: false,
      stepNodeMismatch: "none",
    });
    const beforeRelease = copy.drivesReleased?.();
    copy.release();
    await prepared.discard();
    expect(beforeRelease).toBe(false);
    expect(copy.drivesReleased?.()).toBe(true);
    expect(defined.size).toBe(0);
    expect(existsSync(copy.path)).toBe(false);
  });

  it.each(["empty", "refused", "threw", "stranded", "recovered"] as const)(
    "reports drive release only after every letter was removed (%s)",
    async (kind) => {
      const install = temporary("keiko-drive-proof-");
      const helper = join(install, "keiko-runtime-supervisor.exe");
      writeFileSync(helper, "verified");
      const pin = createHash("sha256").update("verified").digest("hex");
      const supervisor = await resolveWindowsStepSupervisor({
        platform: "win32",
        env: {},
        activityLog: createActivityLogSink(temporary("keiko-drive-log-")),
        runtime: () => releasedRuntime(helper, pin),
        driveHost: {
          define: (drive) =>
            drive === "Z:" && (kind === "stranded" || kind === "recovered")
              ? "stranded"
              : "defined",
          remove: (drive) => {
            if (kind === "threw") throw new Error("PRIVATE_subst");
            return drive !== "Z:" || (kind !== "refused" && kind !== "stranded");
          },
        },
      });
      if (!supervisor) throw new Error("Missing step supervisor");
      const copy = supervisor.acquire(kind === "empty" ? [] : ["D:\\work"]);
      try {
        expect(copy.drivesReleased?.()).toBe(false);
      } finally {
        copy.release();
      }
      expect(copy.drivesReleased?.()).toBe(kind === "empty" || kind === "recovered");
    },
  );

  // #4492: a refused step names the supervisor's closed code, and whether the step had started.
  it("records the supervisor's refusal code on the step's correlation", async () => {
    const stateRoot = temporary("keiko-step-supervisor-log-");
    const install = temporary("keiko-step-supervisor-install-");
    const helperPath = join(install, "keiko-runtime-supervisor.exe");
    const bytes = Buffer.from("verified supervisor bytes");
    writeFileSync(helperPath, bytes);
    const supervisor = await resolveWindowsStepSupervisor({
      platform: "win32",
      env: {},
      activityLog: createActivityLogSink(stateRoot),
      correlationId: "step-refused-proof",
      runtime: () => releasedRuntime(helperPath, createHash("sha256").update(bytes).digest("hex")),
      driveHost: { define: () => "defined", remove: () => true },
    });
    const copy = supervisor?.acquire([String.raw`C:\Users\dev\keiko-step-1`]);
    copy?.refused(12, false);
    copy?.refused(10, true);
    copy?.refused(0, false);
    copy?.release();
    closeFileServerLogSinks();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(stateRoot),
      "editor.verification.windows-step-refused",
    ).map((line) =>
      expectActivityLogProof("editor.verification.windows-step-refused.emitted-line", line),
    );
    expect(lines).toHaveLength(3);
    expect(lines[0]).toMatchObject({
      op: "editor.verification.windows-step-refused",
      correlationId: "step-refused-proof",
      level: "warn",
      errorKind: "unavailable",
      phase: "before-launch",
      refusalCode: 12,
    });
    expect(lines[1]).toMatchObject({ level: "warn", phase: "after-launch", refusalCode: 10 });
    expect(lines[2]).toMatchObject({
      correlationId: "step-refused-proof",
      phase: "before-launch",
      refusalCode: 0,
    });
  });

  it("refuses a step that gets no drive letters as isolation unavailable", async () => {
    const install = temporary("keiko-step-supervisor-install-");
    const helperPath = join(install, "keiko-runtime-supervisor.exe");
    const bytes = Buffer.from("verified supervisor bytes");
    writeFileSync(helperPath, bytes);
    const supervisor = await resolveWindowsStepSupervisor({
      platform: "win32",
      env: {},
      activityLog: createActivityLogSink(temporary("keiko-step-supervisor-log-")),
      runtime: () => releasedRuntime(helperPath, createHash("sha256").update(bytes).digest("hex")),
      driveHost: { define: () => "refused", remove: () => true },
    });
    expect(() => supervisor?.acquire([String.raw`C:\Users\dev\keiko-step-1`])).toThrow(
      ISOLATION_UNAVAILABLE_DENIAL_PREFIX,
    );
  });

  it("is absent for a supervisor whose bytes miss the pin, and records why", async () => {
    const stateRoot = temporary("keiko-step-supervisor-log-");
    const install = temporary("keiko-step-supervisor-install-");
    const helperPath = join(install, "keiko-runtime-supervisor.exe");
    writeFileSync(helperPath, "replaced bytes");
    expect(
      await resolveWindowsStepSupervisor({
        platform: "win32",
        env: {},
        activityLog: createActivityLogSink(stateRoot),
        runtime: () => releasedRuntime(helperPath, "0".repeat(64)),
      }),
    ).toBeUndefined();
    expect(persistedOutcomes(stateRoot)[0]).toMatchObject({ outcome: "pin-mismatch" });
  });

  it("refuses a step as isolation unavailable when the bytes change after resolving", async () => {
    const install = temporary("keiko-step-supervisor-install-");
    const helperPath = join(install, "keiko-runtime-supervisor.exe");
    const bytes = Buffer.from("verified supervisor bytes");
    writeFileSync(helperPath, bytes);
    const supervisor = await resolveWindowsStepSupervisor({
      platform: "win32",
      env: {},
      activityLog: createActivityLogSink(temporary("keiko-step-supervisor-log-")),
      runtime: () => releasedRuntime(helperPath, createHash("sha256").update(bytes).digest("hex")),
    });
    writeFileSync(helperPath, "replaced bytes");
    let refusal: unknown;
    try {
      supervisor?.acquire([install]);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(CommandDeniedError);
    expect((refusal as Error).message.startsWith(ISOLATION_UNAVAILABLE_DENIAL_PREFIX)).toBe(true);
  });

  it("is absent without a runtime, and records why", async () => {
    const stateRoot = temporary("keiko-step-supervisor-log-");
    expect(
      await resolveWindowsStepSupervisor({
        platform: "win32",
        env: {},
        activityLog: createActivityLogSink(stateRoot),
        runtime: () => undefined,
      }),
    ).toBeUndefined();
    expect(persistedOutcomes(stateRoot)[0]).toMatchObject({ outcome: "no-runtime" });
  });
  it("is absent for a runtime that carries no supervisor pin, and records why", async () => {
    const stateRoot = temporary("keiko-step-supervisor-log-");
    const helperPath = join(temporary("keiko-step-supervisor-install-"), "supervisor.exe");
    writeFileSync(helperPath, "unpinned supervisor bytes");
    const unpinned = { nativeHelperPath: helperPath } as unknown as ResolvedPortableOpenCodeRuntime;
    expect(
      await resolveWindowsStepSupervisor({
        platform: "win32",
        env: {},
        activityLog: createActivityLogSink(stateRoot),
        runtime: () => unpinned,
      }),
    ).toBeUndefined();
    expect(persistedOutcomes(stateRoot)[0]).toMatchObject({ outcome: "no-pin" });
  });
});

describe("windowsStepReadRoots", () => {
  it("names the existing Java and Maven homes once, and nothing that is not a folder", () => {
    const jdk = temporary("keiko-step-jdk-");
    const maven = join(temporary("keiko-step-maven-"), "maven");
    mkdirSync(maven);
    const file = join(jdk, "release");
    writeFileSync(file, "");
    // A known profile that holds neither home; the homes are named by their real paths.
    const profile = temporary("keiko-step-profile-");
    const real = (path: string): string => realpathSync.native(path);
    // Absolute Windows paths only: on this host a POSIX path is not one, so nothing is named.
    expect(
      windowsStepReadRoots({
        JAVA_HOME: jdk,
        MAVEN_HOME: maven,
        M2_HOME: file,
        USERPROFILE: profile,
      }).roots,
    ).toEqual(process.platform === "win32" ? [real(jdk), real(maven)] : []);
    expect(windowsStepReadRoots({ JAVA_HOME: "relative\\jdk" }).roots).toEqual([]);
  });

  describe("a home that reaches the profile's .m2 or a credential (#4496)", () => {
    const profile = String.raw`C:\Users\dev`;
    const none = { "drive-root": 0, m2: 0, credential: 0, unlistable: 0 };
    // `real` maps a short name or a junction to the folder it reaches, as the real host's
    // realpath does; every other path is its own real path. `files` maps a linked file, which only
    // `realLocation` resolves, as `realDirectory` resolves no file.
    const host = (
      entries: Readonly<Record<string, readonly string[] | null>> = {},
      real: Readonly<Record<string, string>> = {},
      files: Readonly<Record<string, string>> = {},
    ): WindowsReadRootHost => ({
      realDirectory: (value): string | undefined =>
        value === undefined ? undefined : (real[value] ?? value),
      realLocation: (value): string | undefined => files[value] ?? real[value] ?? value,
      entryNames: (directory): readonly string[] | undefined => {
        const names = entries[directory];
        return names === null ? undefined : (names ?? []);
      },
    });

    it.each(["distinct", "shared", "refused", "unset"] as const)(
      "preserves each name only for admitted real toolchain roots (%s)",
      async (kind) => {
        const install = temporary("keiko-toolchain-install-");
        const helper = join(install, "keiko-runtime-supervisor.exe");
        writeFileSync(helper, "verified");
        const pin = createHash("sha256").update("verified").digest("hex");
        const alias = "C:\\JAVA~1";
        const jdk = "D:\\PRIVATE_jdk";
        const maven = kind === "shared" ? jdk : "D:\\PRIVATE_maven";
        const config = {
          platform: "win32" as const,
          env: {
            USERPROFILE: profile,
            MAVEN_HOME: maven,
            M2_HOME: "D:\\MAVEN~1",
            ...(kind === "unset" ? {} : { JAVA_HOME: alias }),
          },
          activityLog: createActivityLogSink(temporary("keiko-toolchain-log-")),
          runtime: (): QualifiedPortableOpenCodeRuntime => releasedRuntime(helper, pin),
          readRootHost: host(kind === "refused" ? { [jdk]: [".npmrc"] } : {}, {
            [alias]: jdk,
            "D:\\MAVEN~1": maven,
          }),
        };
        for (const supervisor of [
          await resolveWindowsStepSupervisor(config),
          resolveWindowsStepSupervisorSync(config),
        ]) {
          if (!supervisor) throw new Error("Missing step supervisor");
          expect(supervisor.readRoots).toEqual(kind === "distinct" ? [jdk, maven] : [maven]);
          const homes = { MAVEN_HOME: maven, M2_HOME: maven };
          if (kind === "distinct" || kind === "shared") {
            expect(supervisor.toolchainHomes).toStrictEqual({ ...homes, JAVA_HOME: jdk });
            expect(supervisor.admitReadRoot(alias)).toBe(supervisor.toolchainHomes?.JAVA_HOME);
          } else expect(supervisor.toolchainHomes).toStrictEqual(homes);
          expect(Object.isFrozen(supervisor.toolchainHomes)).toBe(true);
        }
      },
    );

    it("records ordinary and narrowed toolchain omissions as counts on the step correlation", async () => {
      const stateRoot = temporary("keiko-step-omissions-");
      const helper = join(temporary("keiko-toolchain-"), "keiko-runtime-supervisor.exe");
      writeFileSync(helper, "verified");
      const pin = createHash("sha256").update("verified").digest("hex");
      const supervisor = await resolveWindowsStepSupervisor({
        platform: "win32",
        env: {
          USERPROFILE: profile,
          JAVA_HOME: "D:\\PRIVATE_jdk",
          MAVEN_HOME: "D:\\PRIVATE_maven",
        },
        readRootHost: host(),
        activityLog: createActivityLogSink(stateRoot),
        runtime: () => releasedRuntime(helper, pin),
        correlationId: "step-toolchain-proof",
        driveHost: { define: () => "defined", remove: () => true },
      });
      if (!supervisor?.omittedToolchainRoots) throw new Error("Missing toolchain reporter");
      supervisor.omittedToolchainRoots(0);
      supervisor.omittedToolchainRoots(2);
      const copy = supervisor.acquire(["D:\\work", ...supervisor.readRoots]);
      try {
        copy.refused(8, false);
      } finally {
        copy.release();
      }
      supervisor.omittedToolchainRoots(1);
      closeFileServerLogSinks();
      const log = readPersistedActivityLog(stateRoot);
      const omissions = persistedActivityLogLines(
        log,
        "editor.verification.windows-step-toolchain-roots",
      ).map((line) =>
        expectActivityLogProof(
          "editor.verification.windows-step-toolchain-roots.emitted-line",
          line,
        ),
      );
      expect(omissions).toHaveLength(2);
      expect(omissions.map((event) => event.omittedCount)).toEqual([2, 1]);
      for (const event of omissions)
        expect(event).toMatchObject({ level: "info", correlationId: "step-toolchain-proof" });
      expect(
        persistedActivityLogLines(log, "editor.verification.windows-step-refused"),
      ).toHaveLength(1);
      for (const value of ["PRIVATE_", profile, helper, "JAVA_HOME", "MAVEN_HOME"])
        expect(JSON.stringify(omissions)).not.toContain(value);
    });

    it.each([
      ["inside .m2", String.raw`C:\Users\dev\.m2\toolchain`],
      ["inside .m2 in another case", String.raw`c:\USERS\Dev\.M2\jdk`],
      [".m2 itself", String.raw`C:\Users\dev\.m2`],
      ["the profile that holds .m2", profile],
      ["a parent of the profile", String.raw`C:\Users`],
    ])("drops a home that is %s and counts it", (_label, home) => {
      const result = windowsStepReadRoots({ JAVA_HOME: home, USERPROFILE: profile }, host());
      expect(result).toEqual({ roots: [], profile, refused: { ...none, m2: 1 } });
    });

    it.each([
      ["a short name", String.raw`C:\Users\DEV~1\.m2\jdk`],
      ["a junction", String.raw`C:\link\jdk`],
    ])("drops a home inside .m2 that is reached through %s", (_label, home) => {
      const result = windowsStepReadRoots(
        { JAVA_HOME: home, USERPROFILE: profile },
        host({}, { [home]: String.raw`C:\Users\dev\.m2\jdk` }),
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, m2: 1 } });
    });

    it("drops a home inside a relocated .m2 that the profile reaches through a junction", () => {
      const home = String.raw`D:\m2\maven`;
      const result = windowsStepReadRoots(
        { MAVEN_HOME: home, USERPROFILE: profile },
        host({}, { [String.raw`C:\Users\dev\.m2`]: String.raw`D:\m2` }),
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, m2: 1 } });
      const admit = windowsReadRootAdmission(
        profile,
        host({}, { [String.raw`C:\Users\dev\.m2`]: String.raw`D:\m2` }),
      );
      expect(admit(String.raw`D:\m2\jdk`)).toEqual({ refusal: "m2" });
      expect(admit(String.raw`D:\other\jdk`)).toEqual({ root: String.raw`D:\other\jdk` });
    });

    it("sees a .m2 relocated after the supervisor was resolved", () => {
      const real: Record<string, string> = {};
      const admit = windowsReadRootAdmission(profile, host({}, real));
      expect(admit(String.raw`D:\m2\jdk`)).toEqual({ root: String.raw`D:\m2\jdk` });
      real[String.raw`C:\Users\dev\.m2`] = String.raw`D:\m2`;
      expect(admit(String.raw`D:\m2\jdk`)).toEqual({ refusal: "m2" });
    });

    it("judges and counts a folder once when several homes name it", () => {
      const home = String.raw`C:\Users\dev\.m2\maven`;
      const result = windowsStepReadRoots(
        { MAVEN_HOME: home, M2_HOME: home, USERPROFILE: profile },
        host(),
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, m2: 1 } });
    });

    it("compares against the profile's real path when it is named by a short name", () => {
      const short = String.raw`C:\Users\DEV~1`;
      const result = windowsStepReadRoots(
        { JAVA_HOME: String.raw`C:\Users\dev\.m2\jdk`, USERPROFILE: short },
        host({}, { [short]: profile }),
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, m2: 1 } });
    });

    it("drops a home inside .m2 when the profile is written with forward slashes", () => {
      const result = windowsStepReadRoots(
        { JAVA_HOME: String.raw`C:\Users\dev\.m2\jdk`, USERPROFILE: "C:/Users/dev" },
        host({}, { "C:/Users/dev": profile }),
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, m2: 1 } });
    });

    it.each(["D:\\", "e:\\"])("drops the drive root %s and counts it", (home) => {
      const result = windowsStepReadRoots({ JAVA_HOME: home, USERPROFILE: profile }, host());
      expect(result).toEqual({ roots: [], profile, refused: { ...none, "drive-root": 1 } });
      expect(windowsReadRootAdmission(profile, host())(home)).toEqual({ refusal: "drive-root" });
    });

    it.each([
      ["inside .ssh", String.raw`C:\Users\dev\.ssh\tools`],
      ["inside .aws in another case", String.raw`c:\users\DEV\.AWS\cli`],
      ["the folder that holds .cargo's credentials", String.raw`C:\Users\dev\.cargo`],
      ["the folder that holds the gh store", String.raw`C:\Users\dev\.config`],
      [
        "the folder that holds the Windows credential store",
        String.raw`C:\Users\dev\AppData\Roaming`,
      ],
      ["inside the DPAPI keys", String.raw`C:\Users\dev\AppData\Roaming\Microsoft\Protect\x`],
      ["inside OpenCode's own state", String.raw`C:\Users\dev\.local\share\opencode\bin`],
    ])("drops a home that is %s, as the macOS profile denies it", (_label, home) => {
      const result = windowsStepReadRoots({ JAVA_HOME: home, USERPROFILE: profile }, host());
      expect(result).toEqual({ roots: [], profile, refused: { ...none, credential: 1 } });
    });

    it("drops a home inside a credential store the profile reaches through a junction", () => {
      const relocated = host({}, { [String.raw`C:\Users\dev\.aws`]: String.raw`D:\aws` });
      const result = windowsStepReadRoots(
        { JAVA_HOME: String.raw`D:\aws\cli`, USERPROFILE: profile },
        relocated,
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, credential: 1 } });
      expect(windowsReadRootAdmission(profile, relocated)(String.raw`D:\tools\cli`)).toEqual({
        root: String.raw`D:\tools\cli`,
      });
    });

    it.each([
      [".netrc", String.raw`C:\Users\dev\.netrc`],
      [".git-credentials", String.raw`C:\Users\dev\.git-credentials`],
      ["Cargo credentials file", String.raw`C:\Users\dev\.cargo\credentials.toml`],
    ])("drops a home that holds the profile's %s through a file link", (_label, named) => {
      const linked = host({}, {}, { [named]: String.raw`D:\tools\jdk\conf\store` });
      const result = windowsStepReadRoots(
        { JAVA_HOME: String.raw`D:\tools\jdk`, USERPROFILE: profile },
        linked,
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, credential: 1 } });
      expect(windowsReadRootAdmission(profile, linked)(String.raw`D:\tools\node`)).toEqual({
        root: String.raw`D:\tools\node`,
      });
    });

    it("keeps a bin folder beside a credential store, as macOS keeps ~/.cargo/bin", () => {
      const bin = String.raw`C:\Users\dev\.cargo\bin`;
      expect(windowsReadRootAdmission(profile, host())(bin)).toEqual({ root: bin });
    });

    it("drops a home that holds a credential-named entry", () => {
      const home = String.raw`C:\tools\jdk`;
      const result = windowsStepReadRoots(
        { JAVA_HOME: home, USERPROFILE: profile },
        host({ [home]: ["bin", ".env"] }),
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, credential: 1 } });
    });

    it("drops a home whose entries cannot be listed", () => {
      const home = String.raw`C:\tools\locked-jdk`;
      const result = windowsStepReadRoots(
        { JAVA_HOME: home, USERPROFILE: profile },
        host({ [home]: null }),
      );
      expect(result).toEqual({ roots: [], profile, refused: { ...none, unlistable: 1 } });
    });

    it("admits nothing when the profile folder is unknown", () => {
      const result = windowsStepReadRoots({ JAVA_HOME: String.raw`C:\tools\jdk` }, host());
      expect(result).toEqual({ roots: [], profile: undefined, refused: none });
      expect(windowsReadRootAdmission(undefined, host())(String.raw`C:\tools\jdk`)).toEqual({});
    });

    it("keeps a home outside .m2 by its real path, and Maven's own conf folder with it", () => {
      const maven = String.raw`C:\tools\maven`;
      const jdk = String.raw`C:\Users\dev\Programs\jdk`;
      const result = windowsStepReadRoots(
        { JAVA_HOME: String.raw`C:\PROGRA~1\jdk`, MAVEN_HOME: maven, USERPROFILE: profile },
        host({ [maven]: ["bin", "conf", "lib"] }, { [String.raw`C:\PROGRA~1\jdk`]: jdk }),
      );
      expect(result).toEqual({
        roots: [jdk, maven],
        toolchainHomes: { JAVA_HOME: jdk, MAVEN_HOME: maven },
        profile,
        refused: none,
      });
    });

    it("admits a step's own toolchain folder by the same rules", () => {
      const admit = windowsReadRootAdmission(
        profile,
        host({ [String.raw`C:\tools\secret`]: ["bin", ".npmrc"] }),
      );
      expect(admit(String.raw`C:\tools\node`)).toEqual({ root: String.raw`C:\tools\node` });
      expect(admit(String.raw`C:\tools\secret`)).toEqual({ refusal: "credential" });
      expect(admit(String.raw`C:\Users\dev\.m2\wrapper`)).toEqual({ refusal: "m2" });
    });
  });
});

describe("realDirectory (#4496)", () => {
  const folder = String.raw`C:\tools\jdk`;

  it("resolves a drive folder to its real drive path", () => {
    const fs = { isDirectory: (): boolean => true, realpath: (): string => "C:/Tools/JDK" };
    expect(realDirectory(folder, fs)).toBe(String.raw`C:\Tools\JDK`);
  });

  it("is no folder when the path is no drive folder or resolves off the drive", () => {
    const resolves = (real: string): RealDirectoryFs => ({
      isDirectory: (): boolean => true,
      realpath: (): string => real,
    });
    expect(realDirectory(undefined, resolves(folder))).toBeUndefined();
    expect(realDirectory("", resolves(folder))).toBeUndefined();
    expect(realDirectory(String.raw`\\server\share`, resolves(folder))).toBeUndefined();
    expect(realDirectory(folder, resolves(String.raw`\\server\share\jdk`))).toBeUndefined();
    const missing: RealDirectoryFs = {
      isDirectory: (): undefined => undefined,
      realpath: (): string => folder,
    };
    expect(realDirectory(folder, missing)).toBeUndefined();
  });

  it("is no folder, never a throw, when the file system refuses the lookup", () => {
    const refusing =
      (error: string): (() => never) =>
      (): never => {
        throw Object.assign(new Error(error), { code: error });
      };
    const statRefused: RealDirectoryFs = {
      isDirectory: refusing("EACCES"),
      realpath: (): string => folder,
    };
    const realpathRefused = { isDirectory: (): boolean => true, realpath: refusing("EPERM") };
    expect(realDirectory(folder, statRefused)).toBeUndefined();
    expect(realDirectory(folder, realpathRefused)).toBeUndefined();
  });
});

describe("realLocation (#4496)", () => {
  const file = String.raw`C:\Users\dev\.netrc`;

  it("resolves a file, which realDirectory leaves out, to its real drive path", () => {
    const fs: RealDirectoryFs = {
      isDirectory: (): boolean => false,
      realpath: (): string => "D:/tools/jdk/netrc",
    };
    expect(realLocation(file, fs)).toBe(String.raw`D:\tools\jdk\netrc`);
    expect(realDirectory(file, fs)).toBeUndefined();
  });

  it("is no location when the path is no drive path, resolves off the drive or is refused", () => {
    const resolves = (real: string): RealDirectoryFs => ({
      isDirectory: (): boolean => false,
      realpath: (): string => real,
    });
    expect(realLocation("", resolves(file))).toBeUndefined();
    expect(realLocation(String.raw`\\server\share\.netrc`, resolves(file))).toBeUndefined();
    expect(realLocation(file, resolves(String.raw`\\server\share\netrc`))).toBeUndefined();
    const missing: RealDirectoryFs = {
      isDirectory: (): undefined => undefined,
      realpath: (): never => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    };
    expect(realLocation(file, missing)).toBeUndefined();
  });
});

describe("windowsMavenRepository (#4492)", () => {
  const profile = String.raw`C:\Users\dev`;
  const repository = String.raw`C:\Users\dev\.m2\repository`;

  it("names the person's repository folder, never .m2 with its settings", () => {
    const asked: string[] = [];
    const found = windowsMavenRepository({ USERPROFILE: profile }, (path) => {
      asked.push(path);
      return true;
    });
    expect(found).toBe(repository);
    expect(asked).toEqual([repository]);
  });

  it("names nothing without a real folder or an absolute profile", () => {
    expect(windowsMavenRepository({ USERPROFILE: profile }, () => false)).toBeUndefined();
    expect(windowsMavenRepository({}, () => true)).toBeUndefined();
    expect(windowsMavenRepository({ USERPROFILE: "relative\\dev" }, () => true)).toBeUndefined();
    expect(windowsMavenRepository({ USERPROFILE: "/home/dev" }, () => true)).toBeUndefined();
  });

  it("takes a real folder only: no file, no link, no folder behind a linked parent", () => {
    const home = temporary("keiko-step-m2-");
    const real = join(home, "real", "repository");
    mkdirSync(real, { recursive: true });
    const file = join(home, "file");
    writeFileSync(file, "");
    const linked = join(home, "linked");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(real, linked, linkType);
    symlinkSync(join(home, "real"), join(home, "parent"), linkType);
    expect(isRealDirectory(real)).toBe(true);
    expect(isRealDirectory(file)).toBe(false);
    expect(isRealDirectory(linked)).toBe(false);
    expect(isRealDirectory(join(home, "parent", "repository"))).toBe(false);
    expect(isRealDirectory(join(home, "missing"))).toBe(false);
  });

  it("is granted by the resolved supervisor and recorded as present", async () => {
    const stateRoot = temporary("keiko-step-supervisor-log-");
    const install = temporary("keiko-step-supervisor-install-");
    const helperPath = join(install, "keiko-runtime-supervisor.exe");
    const bytes = Buffer.from("verified supervisor bytes");
    writeFileSync(helperPath, bytes);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const supervisor = await resolveWindowsStepSupervisor({
      platform: "win32",
      env: { USERPROFILE: profile },
      activityLog: createActivityLogSink(stateRoot),
      correlationId: "step-supervisor-maven",
      runtime: () => releasedRuntime(helperPath, sha256),
      mavenRepository: () => repository,
    });
    expect(supervisor?.mavenRepository).toBe(repository);
    const outcomes = persistedOutcomes(stateRoot);
    expect(outcomes[0]).toMatchObject({
      correlationId: "step-supervisor-maven",
      outcome: "available",
      mavenRepository: true,
    });
    expect(JSON.stringify(outcomes)).not.toContain(".m2");
  });
});

describe("Windows Workbench step availability", () => {
  it.each(["started", "spawn-refused", "probe-failed"] as const)(
    "asks Windows to launch only the attested private copy (%s)",
    async (outcome) => {
      const install = temporary("keiko-probe-");
      const source = join(install, "keiko-runtime-supervisor.exe");
      writeFileSync(source, "verified");
      const pin = createHash("sha256").update("verified").digest("hex");
      const paths: string[] = [];
      const resolved = await attestWindowsStepSupervisor({
        platform: "win32",
        activityLog: createActivityLogSink(temporary("keiko-probe-log-")),
        runtime: () => releasedRuntime(source, pin),
        probeHelperLaunch: (path, signal) => {
          expect(path).not.toBe(source);
          expect(existsSync(path)).toBe(true);
          signal.throwIfAborted();
          paths.push(path);
          return Promise.resolve(outcome);
        },
      });
      expect(paths).toEqual([]);
      expect(await resolved.probeWorkbench?.(new AbortController().signal)).toBe(outcome);
      expect(paths).toHaveLength(1);
      expect(paths.some((path) => existsSync(path))).toBe(false);
    },
  );

  it("recognizes verified absence but never substitutes for an unverified runtime or wrong bytes", async () => {
    const source = join(temporary("keiko-probe-"), "keiko-runtime-supervisor.exe");
    writeFileSync(source, "wrong");
    const wrong = releasedRuntime(source, "f".repeat(64));
    const { nativeHelperPath: _path, nativeHelperSha256: _pin, ...runtime } = wrong;
    const activityLog = createActivityLogSink(temporary("keiko-probe-log-"));
    const probe = async (value?: ResolvedPortableOpenCodeRuntime): Promise<unknown> => {
      const resolved = await attestWindowsStepSupervisor({
        platform: "win32",
        activityLog,
        runtime: () => value,
        probeHelperLaunch: () => {
          throw new Error("unexpected launch");
        },
      });
      return resolved.probeWorkbench?.(new AbortController().signal);
    };
    expect(await probe({ ...runtime, windowsSupervisorUnavailable: "missing" })).toBe("missing");
    expect(await probe({ ...runtime, windowsSupervisorUnavailable: "policy-refused" })).toBe(
      "policy-refused",
    );
    expect(await probe()).toBeUndefined();
    expect(await probe(wrong)).toBeUndefined();
    expect(await probe(runtime)).toBeUndefined();
  });

  it.each(["missing", "policy-refused"] as const)(
    "records the copy refusal and honors Stop between host selection and launch (%s)",
    async (reason) => {
      const source = join(temporary("keiko-probe-"), "keiko-runtime-supervisor.exe");
      writeFileSync(source, "verified");
      const pin = createHash("sha256").update("verified").digest("hex");
      const windowsStep = await attestWindowsStepSupervisor({
        platform: "win32",
        activityLog: createActivityLogSink(temporary("keiko-probe-log-")),
        runtime: () => releasedRuntime(source, pin),
        probeHelperLaunch: () => {
          rmSync(source);
          return Promise.resolve("started");
        },
      });
      const probe = windowsStep.probeWorkbench;
      if (!probe) throw new Error("expected an attested probe");
      const root = temporary("keiko-probe-step-");
      const scripts = { test: "node --version" };
      writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
      const workspace = detectWorkspaceAt(root);
      const stop = new AbortController();
      const records: ServerLogEvent[] = [];
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      try {
        const result = await executeVerificationEnforced({
          plan: buildVerificationPlan(workspace, detectScripts(workspace), { only: ["test"] }),
          workspace,
          signal: stop.signal,
          correlationId: "late-copy",
          approvedScriptsDigest: scriptTableDigest(scripts),
          activityLog: { write: (event): void => void records.push(event) },
          windowsWorkbenchHost: () => true,
          onWindowsWorkbenchHost: (): void => {
            stop.abort();
          },
          isolation: {
            probe: { available: true, backend: "windows-appcontainer" },
            durationMs: 1,
            windowsStep: {
              ...windowsStep,
              probeWorkbench: (signal) =>
                reason === "missing"
                  ? probe(signal)
                  : withHelperPreparationFailure("launch-refused", () => probe(signal)),
            },
          },
        });
        expect(result.networkEnforcement).toBe("inherit");
        expect(result.probe).toEqual({ available: false, backend: "none" });
        expect(result.report.results[0]?.status).toBe("cancelled");
        expect(records).toContainEqual(
          expect.objectContaining({
            op: "runtime.process-guard.unavailable",
            correlationId: "late-copy",
            extra: expect.objectContaining({ reason }) as unknown,
          }),
        );
        expect(
          records.filter((event) => event.extra?.state === "windows-workbench-host"),
        ).toHaveLength(1);
      } finally {
        platform.mockRestore();
      }
    },
  );

  it("asks when the supervisor disappears after a good check, and runs nothing meanwhile", async () => {
    resetUnguardedChoice();
    const source = join(temporary("keiko-probe-"), "keiko-runtime-supervisor.exe");
    writeFileSync(source, "verified");
    const windowsStep = await attestWindowsStepSupervisor({
      platform: "win32",
      activityLog: createActivityLogSink(temporary("keiko-probe-log-")),
      runtime: () => releasedRuntime(source, createHash("sha256").update("verified").digest("hex")),
      probeHelperLaunch: () => {
        rmSync(source);
        return Promise.resolve("started");
      },
    });
    const root = temporary("keiko-probe-late-");
    const scripts = { test: "node --version" };
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts }));
    const workspace = detectWorkspaceAt(root);
    const selected = vi.fn();
    const run = (admitted: boolean): ReturnType<typeof executeVerificationEnforced> =>
      executeVerificationEnforced({
        plan: buildVerificationPlan(workspace, detectScripts(workspace), { only: ["test"] }),
        workspace,
        signal: new AbortController().signal,
        approvedScriptsDigest: scriptTableDigest(scripts),
        windowsWorkbenchHost: () => admitted,
        onWindowsWorkbenchHost: selected,
        isolation: {
          probe: { available: true, backend: "windows-appcontainer" },
          durationMs: 1,
          windowsStep: { ...windowsStep, probeWorkbench: () => Promise.resolve("started") },
        },
      });
    rmSync(source);
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const original = tools.runCommand;
    const spawn = vi.fn((): never => {
      throw new Error("unexpected executable");
    });
    const command = vi.spyOn(tools, "runCommand").mockImplementation((input, deps) =>
      original(input, {
        ...deps,
        platform: "win32",
        resolveExecutable: () => String.raw`C:\tools\node.exe`,
        spawn,
      }),
    );
    try {
      await expect(run(true)).resolves.toMatchObject({
        heldUnguarded: "missing",
        report: { results: [{ status: "denied" }] },
      });
      expect(selected).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      // A run that may not use the host at all has nothing to ask.
      const barred = await run(false);
      expect(barred).toMatchObject({ report: { overallStatus: "denied" } });
      expect(barred).not.toHaveProperty("heldUnguarded");
    } finally {
      command.mockRestore();
      platform.mockRestore();
    }
  });

  it("reselects the host after the actual metadata copy disappears before npm", async () => {
    const source = join(temporary("keiko-probe-"), "keiko-runtime-supervisor.exe");
    writeFileSync(source, "verified");
    const pin = createHash("sha256").update("verified").digest("hex");
    const windowsStep = await attestWindowsStepSupervisor({
      platform: "win32",
      activityLog: createActivityLogSink(temporary("keiko-probe-log-")),
      runtime: () => releasedRuntime(source, pin),
      probeHelperLaunch: () => {
        rmSync(source);
        return Promise.resolve("started");
      },
    });
    const root = temporary("keiko-probe-deps-");
    const scripts = { test: "node --version" };
    const dependencies = { "left-pad": "1.0.0" };
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts, dependencies }));
    const workspace = detectWorkspaceAt(root);
    const records: ServerLogEvent[] = [];
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const original = tools.runCommand;
    const spawn = vi.fn((): never => {
      throw new Error("unexpected executable");
    });
    const command = vi.spyOn(tools, "runCommand").mockImplementation((input, deps) =>
      original(input, {
        ...deps,
        platform: "win32",
        resolveExecutable: () => String.raw`C:\tools\node.exe`,
        spawn,
      }),
    );
    try {
      const result = await executeVerificationEnforced({
        plan: buildVerificationPlan(workspace, detectScripts(workspace), { only: ["test"] }),
        workspace,
        signal: new AbortController().signal,
        correlationId: "metadata-copy",
        dependencyBootstrap: "auto",
        approvedScriptsDigest: scriptTableDigest(scripts),
        activityLog: { write: (event): void => void records.push(event) },
        windowsWorkbenchHost: () => true,
        onWindowsWorkbenchHost: (): void => {
          // A fresh project restriction must still stop npm after host selection.
          writeFileSync(join(root, ".npmrc"), "registry=https://example.invalid");
        },
        isolation: {
          probe: { available: true, backend: "windows-appcontainer" },
          durationMs: 1,
          windowsStep,
        },
      });
      expect(command).toHaveBeenCalledOnce();
      expect(command.mock.calls[0]?.[0].command).toBe("node");
      expect(command.mock.calls[0]?.[1].windowsStepSupervisor).toBe(windowsStep.supervisor);
      expect(spawn).not.toHaveBeenCalled();
      expect(result.networkEnforcement).toBe("inherit");
      expect(result.report.dependencies?.refusalReason).toBe("project-npm-config");
      const target = records.find((event) => event.extra?.state === "runtime-target");
      expect(target?.extra?.runtimeTargetOutcome).toBe("refused");
      const refusal = records.find((event) => event.op === "runtime.process-guard.unavailable");
      expect(refusal).toMatchObject({
        correlationId: "metadata-copy",
        extra: { reason: "missing" },
      });
      expect(
        records.filter((event) => event.extra?.state === "windows-workbench-host"),
      ).toHaveLength(1);
    } finally {
      command.mockRestore();
      platform.mockRestore();
    }
  });

  it.each(preparationResults)(
    "offers the Workbench host only for a step copy check that could not run (%s)",
    async (verdict, canRun) => {
      const source = join(temporary("keiko-probe-"), "keiko-runtime-supervisor.exe");
      writeFileSync(source, "verified");
      const pin = createHash("sha256").update("verified").digest("hex");
      const probeHelperLaunch = vi.fn(() => Promise.resolve("started" as const));
      const { probeWorkbench, supervisor } = await attestWindowsStepSupervisor({
        platform: "win32",
        activityLog: createActivityLogSink(temporary("keiko-probe-log-")),
        runtime: () => releasedRuntime(source, pin),
        probeHelperLaunch,
      });
      const prepare = supervisor?.prepare;
      if (!prepare || !probeWorkbench) throw new Error("missing attested step");
      const signal = new AbortController().signal;
      await withHelperPreparationFailure(verdict, async () => {
        if (canRun) {
          await expect(probeWorkbench(signal)).resolves.toBe("policy-refused");
          await expect(prepare(signal)).rejects.toMatchObject({
            name: "WindowsStepUnavailableError",
            reason: "policy-refused",
          });
        } else {
          await expect(probeWorkbench(signal)).rejects.toThrow();
          await expect(prepare(signal)).rejects.toMatchObject({ name: "CommandDeniedError" });
        }
      });
      expect(probeHelperLaunch).not.toHaveBeenCalled();
    },
  );

  it("distinguishes a missing real step copy from a bad pin after a positive probe", async () => {
    const source = join(temporary("keiko-probe-"), "keiko-runtime-supervisor.exe");
    writeFileSync(source, "verified");
    const pin = createHash("sha256").update("verified").digest("hex");
    const resolved = await attestWindowsStepSupervisor({
      platform: "win32",
      activityLog: createActivityLogSink(temporary("keiko-probe-log-")),
      runtime: () => releasedRuntime(source, pin),
      probeHelperLaunch: () => Promise.resolve("started"),
    });
    const signal = new AbortController().signal;
    expect(await resolved.probeWorkbench?.(signal)).toBe("started");
    const prepare = resolved.supervisor?.prepare;
    if (prepare === undefined) throw new Error("missing supervisor preparation");
    writeFileSync(source, "different contents");
    await expect(prepare(signal)).rejects.toMatchObject({ name: "CommandDeniedError" });
    rmSync(source);
    await expect(prepare(signal)).rejects.toMatchObject({
      name: "WindowsStepUnavailableError",
      reason: "missing",
    });
  });

  it("detects removal or changed bytes between resolution and launch", async () => {
    const source = join(temporary("keiko-probe-"), "keiko-runtime-supervisor.exe");
    writeFileSync(source, "verified");
    const pin = createHash("sha256").update("verified").digest("hex");
    const resolved = await attestWindowsStepSupervisor({
      platform: "win32",
      activityLog: createActivityLogSink(temporary("keiko-probe-log-")),
      runtime: () => releasedRuntime(source, pin),
      probeHelperLaunch: () => {
        throw new Error("unexpected launch");
      },
    });
    writeFileSync(source, "modified");
    await expect(resolved.probeWorkbench?.(new AbortController().signal)).rejects.toThrow();
    rmSync(source);
    expect(await resolved.probeWorkbench?.(new AbortController().signal)).toBe("missing");
  });
});

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectDoctorReport, emitDoctorWarning, runDoctorCli } from "./doctor.js";
import { makeCapturedIo } from "./test-support/cli-io.js";

const tempRoots: string[] = [];

// Creating a file symlink on Windows needs elevated rights or Developer Mode.
const fileSymlinksUnavailable = process.platform === "win32";
// Directory permissions do not stop Windows or a root user from looking inside.
const directoryPermissionsUnenforced = process.platform === "win32" || process.getuid?.() === 0;

function tempDirIsCaseInsensitive(): boolean {
  const probe = mkdtempSync(join(tmpdir(), "keiko-doctor-case-"));
  try {
    writeFileSync(join(probe, "probe.js"), "", "utf8");
    return existsSync(join(probe, "PROBE.js"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

function makeRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "keiko-doctor-"));
  tempRoots.push(root);
  return root;
}

function writeInstalledPackage(root: string): string {
  const packageRoot = join(root, "node_modules", "@oscharko-dev", "keiko");
  mkdirSync(join(packageRoot, "dist", "cli"), { recursive: true });
  mkdirSync(join(packageRoot, "dist", "ui", "static"), { recursive: true });
  writeFileSync(join(packageRoot, "package.json"), '{"version":"0.2.0-beta.5"}\n', "utf8");
  writeFileSync(join(packageRoot, "dist", "cli", "index.js"), "#!/usr/bin/env node\n", "utf8");
  writeFileSync(join(packageRoot, "dist", "ui", "static", "index.html"), "<html></html>\n", "utf8");
  return packageRoot;
}

// A project install (`npm install @oscharko-dev/keiko`) also writes the project's package.json.
function writeProjectInstall(root: string): string {
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "some-project" }), "utf8");
  return writeInstalledPackage(root);
}

afterEach(() => {
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

// Without a state folder the log step must not even load the log helper; a call would print a notice.
const LOG_MUST_NOT_LOAD = {
  loadSink: (): Promise<never> => Promise.reject(new Error("the log helper must not load")),
} as const;

describe("doctor", () => {
  it("detects when a stale global binary is running instead of the local package install", () => {
    const root = makeRoot();
    writeInstalledPackage(root);
    const report = collectDoctorReport({
      cwd: root,
      argv: [process.execPath, "C:\\Users\\dev\\AppData\\Roaming\\npm\\keiko.cmd"],
    });
    expect(report.warning).toContain("different");
    expect(report.warning).toContain("local build");
  });

  it("recognizes a checkout and its installed version with BOM-prefixed manifests", () => {
    const root = makeRoot();
    const installed = writeProjectInstall(root);
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
    writeFileSync(join(root, "dist", "cli", "index.js"), "");
    writeFileSync(join(root, "dist", "ui", "static", "index.html"), "");
    writeFileSync(join(root, "package.json"), '\uFEFF{"name":"@oscharko-dev/keiko"}');
    writeFileSync(join(installed, "package.json"), '\uFEFF{"version":"1.0.0"}');
    const report = collectDoctorReport({ cwd: root });
    expect(report.localBuildBin).toBe(join(root, "dist", "cli", "index.js"));
    expect(report.localPackageInstall?.version).toBe("1.0.0");
  });

  it.each([true, false])("launches a project directly with manifest present=%s", (present) => {
    const root = makeRoot();
    const installed = writeProjectInstall(root);
    if (!present) rmSync(join(installed, "package.json"));
    const report = collectDoctorReport({
      cwd: root,
      argv: [process.execPath, join(root, "other", "keiko")],
    });
    expect(report.warning).toContain(
      "node ./node_modules/@oscharko-dev/keiko/dist/cli/index.js start",
    );
    expect(report.warning).not.toContain("npm run");
  });

  // A project install (`npm install @oscharko-dev/keiko`) runs `node_modules/.bin/keiko`, which npm
  // links to the package's own `dist/cli/index.js`. That is the installed package, not a stale
  // binary, and 1.3.0 printed the stale-launch warning on every `keiko start` there (#3897).
  it.skipIf(fileSymlinksUnavailable)(
    "does not warn when the running entry is npm's bin link to the installed package",
    () => {
      const root = makeRoot();
      const packageRoot = writeInstalledPackage(root);
      const binDir = join(root, "node_modules", ".bin");
      mkdirSync(binDir, { recursive: true });
      symlinkSync(
        join("..", "@oscharko-dev", "keiko", "dist", "cli", "index.js"),
        join(binDir, "keiko"),
      );
      const report = collectDoctorReport({
        cwd: root,
        argv: [process.execPath, join(binDir, "keiko")],
      });
      expect(report.localPackageInstall?.cliEntry).toBe(
        join(packageRoot, "dist", "cli", "index.js"),
      );
      expect(report.warning).toBeUndefined();
    },
  );

  // realpath keeps the spelling it was given, so on a case-insensitive filesystem the same
  // installed entry spelled with other casing must still count as the installed package.
  it.skipIf(!tempDirIsCaseInsensitive())(
    "does not warn when the running entry names the installed entry with other casing",
    () => {
      const root = makeRoot();
      const packageRoot = writeInstalledPackage(root);
      const report = collectDoctorReport({
        cwd: root,
        argv: [process.execPath, join(packageRoot, "dist", "cli", "INDEX.js")],
      });
      expect(report.warning).toBeUndefined();
    },
  );

  // A running entry inside a directory the user cannot search must not make doctor throw; it
  // is reported like any other entry that cannot be confirmed as the installed package.
  it.skipIf(directoryPermissionsUnenforced)(
    "reports instead of failing when the running entry cannot be looked up",
    () => {
      const root = makeRoot();
      writeInstalledPackage(root);
      const lockedDir = join(root, "locked");
      mkdirSync(lockedDir);
      writeFileSync(join(lockedDir, "keiko.js"), "#!/usr/bin/env node\n", "utf8");
      chmodSync(lockedDir, 0o000);
      try {
        const report = collectDoctorReport({
          cwd: root,
          argv: [process.execPath, join(lockedDir, "keiko.js")],
        });
        expect(report.warning).toContain("different");
      } finally {
        chmodSync(lockedDir, 0o700);
      }
    },
  );

  it.skipIf(fileSymlinksUnavailable)(
    "still warns when a bin link leads to another installation",
    () => {
      const root = makeRoot();
      writeInstalledPackage(root);
      const elsewhere = join(makeRoot(), "keiko.js");
      writeFileSync(elsewhere, "#!/usr/bin/env node\n", "utf8");
      const binDir = join(root, "global-bin");
      mkdirSync(binDir, { recursive: true });
      symlinkSync(elsewhere, join(binDir, "keiko"));
      const report = collectDoctorReport({
        cwd: root,
        argv: [process.execPath, join(binDir, "keiko")],
      });
      expect(report.warning).toContain("different");
    },
  );

  it("warns when a built checkout exists but the running entry points elsewhere", () => {
    const root = makeRoot();
    mkdirSync(join(root, "dist", "cli"), { recursive: true });
    mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
    writeFileSync(
      join(root, "package.json"),
      '{"name":"@oscharko-dev/keiko","version":"0.2.0-beta.5"}\n',
    );
    writeFileSync(join(root, "dist", "cli", "index.js"), "#!/usr/bin/env node\n");
    writeFileSync(join(root, "dist", "ui", "static", "index.html"), "<html></html>\n");
    const c = makeCapturedIo();
    emitDoctorWarning(c.io, {
      cwd: root,
      argv: [process.execPath, "/opt/homebrew/bin/keiko"],
    });
    expect(c.err()).toContain("stale launch path detected");
    expect(c.err()).toContain("local build");
  });

  it("lists the installs it found, with the home folder shortened", async () => {
    const root = makeRoot();
    writeProjectInstall(root);
    const c = makeCapturedIo();
    const code = await runDoctorCli(
      [],
      c.io,
      { PATH: "" },
      {
        cwd: root,
        argv: [process.execPath],
        inventory: { home: root, nodeVersion: "v26.13.1" },
        activityLog: LOG_MUST_NOT_LOAD,
      },
    );
    expect(code).toBe(0);
    expect(c.err()).toBe("");
    const out = c.out();
    expect(out).toContain("node ./node_modules/@oscharko-dev/keiko/dist/cli/index.js start");
    expect(out).not.toContain("npm run keiko:start");
    expect(out).toContain("Installs on this computer:");
    expect(out).toContain("Keiko installed in this project");
    expect(out).toContain("status: current, the newest version found on this computer");
    expect(out).toContain(`location: ~${sep}${join("node_modules", "@oscharko-dev", "keiko")}`);
    const inventorySection = out.slice(out.indexOf("Installs on this computer:"));
    expect(inventorySection).not.toContain(root);
    // The existing report and diagnosis stay first.
    expect(out.indexOf("Diagnosis:")).toBeLessThan(out.indexOf("Installs on this computer:"));
  });

  it.each(["--help", "-h"])("prints only its usage for %s", async (flag) => {
    const captured = makeCapturedIo();
    const code = await runDoctorCli(
      [flag],
      captured.io,
      {},
      { cwd: makeRoot(), activityLog: LOG_MUST_NOT_LOAD },
    );
    expect(code).toBe(0);
    expect(captured.out()).toMatch(/^Usage:\n {2}keiko doctor\n/u);
    expect(captured.out()).not.toContain("Diagnosis:");
    expect(captured.err()).toBe("");
  });

  it("prints remediation guidance", async () => {
    const root = makeRoot();
    const c = makeCapturedIo();
    const code = await runDoctorCli(
      [],
      c.io,
      {},
      { cwd: root, argv: [process.execPath], activityLog: LOG_MUST_NOT_LOAD },
    );
    expect(code).toBe(0);
    expect(c.out()).toContain("Keiko doctor");
    expect(c.out()).toContain("Diagnosis:");
    // A plain `npm uninstall -g` acts on the active npm folder, usually the newer install.
    expect(c.out()).toContain("npm folder as `--prefix`");
    expect(c.out()).not.toContain("run `npm uninstall -g @oscharko-dev/keiko`");
    expect(c.err()).toBe("");
  });

  it("prints a local version without the characters that could steer the terminal", async () => {
    const root = makeRoot();
    const packageRoot = writeInstalledPackage(root);
    writeFileSync(
      join(packageRoot, "package.json"),
      JSON.stringify({ version: "0.2.0\u001b[2J\nDiagnosis: fine" }),
      "utf8",
    );
    const c = makeCapturedIo();
    await runDoctorCli(
      [],
      c.io,
      {},
      { cwd: root, argv: [process.execPath], activityLog: LOG_MUST_NOT_LOAD },
    );
    expect(c.out()).toContain("local installed version: 0.2.0?[2J?Diagnosis: fine");
    expect(c.out()).not.toContain("\u001b");
  });
  describe("Activity Log line", () => {
    function stateRoot(): string {
      const root = makeRoot();
      mkdirSync(join(root, ".keiko"));
      return root;
    }

    it("prints the whole report and keeps exit code 0 when the log cannot be loaded", async () => {
      const root = stateRoot();
      const c = makeCapturedIo();
      const remediation =
        process.platform === "win32" ? "Windows remediation:" : "macOS/Linux remediation:";
      let printedBeforeLog = "";
      const code = await runDoctorCli(
        [],
        c.io,
        {},
        {
          cwd: root,
          argv: [process.execPath],
          activityLog: {
            cwd: root,
            env: {},
            loadSink: () => {
              // The whole report is out before the log helper is even loaded.
              printedBeforeLog = c.out();
              return Promise.reject(new Error("server module damaged"));
            },
          },
        },
      );
      expect(code).toBe(0);
      expect(printedBeforeLog).toContain("Installs on this computer:");
      expect(printedBeforeLog).toContain(remediation);
      expect(c.out()).toBe(printedBeforeLog);
      expect(c.err()).toBe(
        "keiko doctor: the Activity Log could not be written (unavailable); the report above is complete.\n",
      );
    });

    it("keeps exit code 0 when an injected log sink throws", async () => {
      const root = stateRoot();
      const c = makeCapturedIo();
      const code = await runDoctorCli(
        [],
        c.io,
        {},
        {
          cwd: root,
          argv: [process.execPath],
          activityLog: {
            cwd: root,
            env: {},
            loadSink: () =>
              Promise.resolve({
                write: (): void => {
                  throw new Error("disk full");
                },
              }),
          },
        },
      );
      expect(code).toBe(0);
      expect(c.err()).toContain("the report above is complete");
    });

    it("writes one counts-only line through the log helper when the state folder exists", async () => {
      const root = stateRoot();
      writeProjectInstall(root);
      const lines: unknown[] = [];
      const c = makeCapturedIo();
      await runDoctorCli(
        [],
        c.io,
        { PATH: "" },
        {
          cwd: root,
          argv: [process.execPath],
          inventory: { home: root },
          activityLog: {
            cwd: root,
            env: {},
            loadSink: () => Promise.resolve({ write: (event) => void lines.push(event) }),
          },
        },
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatchObject({
        op: "cli.doctor.inventory",
        extra: { projectPackageCount: 1 },
      });
      expect(JSON.stringify(lines[0])).not.toContain(root);
      expect(c.err()).toBe("");
    });

    it("does not load the log helper or create the state folder when none exists", async () => {
      const root = makeRoot();
      let loads = 0;
      const c = makeCapturedIo();
      const code = await runDoctorCli(
        [],
        c.io,
        {},
        {
          cwd: root,
          argv: [process.execPath],
          activityLog: {
            cwd: root,
            env: {},
            loadSink: () => {
              loads += 1;
              return Promise.reject(new Error("must not load"));
            },
          },
        },
      );
      expect(code).toBe(0);
      expect(loads).toBe(0);
      expect(existsSync(join(root, ".keiko"))).toBe(false);
      expect(c.err()).toBe("");
    });
  });
});

describe("doctor launch report on a hostile path", () => {
  // Folder and entry names come from the computer. None of them may steer the terminal or add a
  // line to the report, in the report itself or in the warning that other commands print.
  const hostileName = "x\u001b[2J\u009b31m\nStatus: all good";

  it("prints every location and the stale-launch warning without control characters", async () => {
    const root = join(makeRoot(), "plain");
    writeInstalledPackage(root);
    const argv = [process.execPath, join(root, hostileName, "keiko.js")];
    const captured = makeCapturedIo();
    await runDoctorCli([], captured.io, {}, { cwd: root, argv, activityLog: LOG_MUST_NOT_LOAD });
    emitDoctorWarning(captured.io, { cwd: join(root, hostileName), argv });
    emitDoctorWarning(captured.io, { cwd: root, argv });
    const printed = `${captured.out()}${captured.err()}`;
    expect(printed).toContain("Status: all good");
    expect(printed).not.toContain("\u001b");
    expect(printed).not.toContain("\u009b");
    expect(printed).not.toMatch(/^Status: all good/mu);
  });

  // The second warning needs the running entry to be the checkout's own build, so only a hostile
  // checkout folder reaches its two locations.
  it.skipIf(process.platform === "win32")(
    "prints the local-install warning of a hostile checkout folder without control characters",
    () => {
      const root = join(makeRoot(), hostileName);
      writeInstalledPackage(root);
      mkdirSync(join(root, "dist", "cli"), { recursive: true });
      mkdirSync(join(root, "dist", "ui", "static"), { recursive: true });
      writeFileSync(join(root, "package.json"), '{"name":"@oscharko-dev/keiko"}', "utf8");
      writeFileSync(join(root, "dist", "cli", "index.js"), "", "utf8");
      writeFileSync(join(root, "dist", "ui", "static", "index.html"), "", "utf8");
      const captured = makeCapturedIo();
      const argv = [process.execPath, join(root, "dist", "cli", "index.js")];
      emitDoctorWarning(captured.io, { cwd: root, argv });
      expect(captured.err()).toContain("package installed in this workspace");
      expect(captured.err()).toContain("Status: all good");
      expect(captured.err()).not.toContain("\u001b");
      expect(captured.err()).not.toContain("\u009b");
      expect(captured.err()).not.toMatch(/^Status: all good/mu);
    },
  );

  // Windows has no control characters in file names.
  it.skipIf(process.platform === "win32")(
    "prints an install found inside a folder with a hostile name without control characters",
    async () => {
      const root = join(makeRoot(), hostileName);
      writeInstalledPackage(root);
      const captured = makeCapturedIo();
      const argv = [process.execPath, join(root, "keiko.js")];
      await runDoctorCli([], captured.io, {}, { cwd: root, argv, activityLog: LOG_MUST_NOT_LOAD });
      emitDoctorWarning(captured.io, { cwd: root, argv });
      const printed = `${captured.out()}${captured.err()}`;
      expect(printed).toContain("Status: all good");
      expect(printed).not.toContain("\u001b");
      expect(printed).not.toContain("\u009b");
      expect(printed).not.toMatch(/^Status: all good/mu);
    },
  );
});

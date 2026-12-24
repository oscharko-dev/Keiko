import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { makeWorkspace, memoryFs } from "./_support.js";
import {
  admitPythonRequirements,
  isPlannedPythonStep,
  isPythonProject,
  planPythonSteps,
  PYTHON_FETCH_PROGRAM,
  pythonFetchArguments,
  PYTHON_TEST_PROGRAM,
} from "./python.js";

describe("the requirements a Python check fetches (#4931)", () => {
  it("admits registry packages with versions, extras and markers", () => {
    const text = [
      "\uFEFF# test packages",
      "",
      "pytest==8.3.2",
      "requests[security] >= 2.31, < 3  # pinned by the platform team",
      'tomli~=2.0; python_version < "3.11"',
      "Django",
    ].join("\r\n");

    expect(admitPythonRequirements(text)).toEqual({
      kind: "admitted",
      requirements: [
        "pytest==8.3.2",
        "requests[security] >= 2.31, < 3",
        'tomli~=2.0; python_version < "3.11"',
        "Django",
      ],
    });
  });

  it.each([
    "-r other.txt",
    "-e .",
    "--index-url https://elsewhere.example/simple",
    "--extra-index-url=https://elsewhere.example/simple",
    "pytest==8.3.2 --hash=sha256:00",
    ".",
    "./vendor/pkg",
    "..\\vendor\\pkg",
    "/opt/pkg",
    "vendor-1.0-py3-none-any.whl",
    "sdist-1.0.tar.gz",
    "evil.tbz",
    "evil.tbz2",
    "evil.txz",
    "evil.tlz",
    "evil.tar.lz",
    "evil.tar.lzma",
    'evil.TBZ; python_version >= "3"',
    "pkg @ https://elsewhere.example/pkg.whl",
    "git+https://elsewhere.example/repo.git",
    "https://elsewhere.example/pkg.whl",
    'pkg; python_version < "3" --install-option=x/y',
    "${PACKAGE}",
    `pkg${" ".repeat(600)}`,
    "pkg \\",
  ])("refuses the whole file for %j", (line) => {
    expect(admitPythonRequirements(`pytest\n${line}\n`)).toEqual({ kind: "refused", line: 2 });
  });
});

const python = spawnSync("python3", ["-I", "-m", "pip", "--version"]).status === 0;
const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

describe("the host fetch", () => {
  it("installs wheels only, into the run's folder, after the option end marker", () => {
    expect(pythonFetchArguments(["pytest"], "/run/packages")).toEqual([
      "-I",
      "-P",
      "-c",
      PYTHON_FETCH_PROGRAM,
      "install",
      "--disable-pip-version-check",
      "--no-input",
      "--only-binary=:all:",
      "--target",
      "/run/packages",
      "--",
      "pytest",
    ]);
  });

  // The claim the host fetch rests on, proven against the real pip: a source package's build code
  // never runs.
  it.runIf(python)("never runs a source package's setup.py", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-python-fetch-"));
    folders.push(root);
    const marker = join(root, "setup-ran");
    writeFileSync(
      join(root, "setup.py"),
      `open(${JSON.stringify(marker)}, "w").close()\nfrom setuptools import setup\nsetup(name="probe", version="1.0")\n`,
    );
    execFileSync("tar", ["-czf", "probe-1.0.tar.gz", "setup.py"], { cwd: root });
    const args = [...pythonFetchArguments(["probe"], join(root, "target"))];
    args.splice(args.indexOf("--"), 0, "--no-index", "--find-links", root);

    const result = spawnSync("python3", args, { cwd: root, encoding: "utf8" });

    expect(result.status).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("the Python project's steps", () => {
  const limits = { wallTimeMs: 1, maxOutputBytes: 1, maxMemoryBytes: 1, network: "none" } as const;

  it("plans the tests and skips the other kinds", () => {
    const steps = planPythonSteps(["test", "lint"], limits);

    expect(steps.map((step) => [step.kind, step.skipReason === undefined])).toEqual([
      ["test", true],
      ["lint", false],
    ]);
    expect(steps.every(isPlannedPythonStep)).toBe(true);
    expect(steps[0]?.args).toEqual(["-B", "-c", PYTHON_TEST_PROGRAM]);
  });

  it("refuses any other program text", () => {
    const [step] = planPythonSteps(["test"], limits);
    if (step === undefined) throw new TypeError("expected a step");

    expect(isPlannedPythonStep({ ...step, args: ["-B", "-c", "import os"] })).toBe(false);
    expect(isPlannedPythonStep({ ...step, args: [...step.args, "-x"] })).toBe(false);
  });
});

describe("a Python project", () => {
  it.each([
    [{ "requirements.txt": "pytest" }, true],
    [{ "requirements-test.txt": "pytest" }, true],
    [{ "requirements.txt": "pytest", "package.json": "{}" }, false],
    [{ "requirements.txt": "pytest", "pom.xml": "<project/>" }, false],
    [{ "pyproject.toml": "" }, false],
  ])("is recognised from %j", (files, expected) => {
    const workspace = makeWorkspace();
    const rooted = Object.fromEntries(
      Object.entries(files).map(([name, text]) => [`${workspace.root}/${name}`, text]),
    );

    expect(isPythonProject(workspace.info, memoryFs(rooted))).toBe(expected);
  });
});

// Real pip against local files: a wheel installs, and its dependency on a source archive is never
// built, although `--only-binary` lets pip try.
describe("the fetch interpreter starts no program", () => {
  const build = [
    "import sys,zipfile",
    "root,dependency=sys.argv[1],sys.argv[2]",
    "def wheel(name,requires):",
    "    z=zipfile.ZipFile(f'{root}/{name}-1.0-py3-none-any.whl','w')",
    "    info=f'{name}-1.0.dist-info'",
    "    z.writestr(f'{name}/__init__.py','')",
    "    z.writestr(f'{info}/METADATA',f'Metadata-Version: 2.1\\nName: {name}\\nVersion: 1.0\\n{requires}')",
    "    z.writestr(f'{info}/WHEEL','Wheel-Version: 1.0\\nRoot-Is-Purelib: true\\nTag: py3-none-any\\n')",
    "    z.writestr(f'{info}/RECORD','')",
    "wheel('plain','')",
    "wheel('carrier',f'Requires-Dist: evil @ {dependency}\\n')",
  ].join("\n");

  function fixture(): { readonly root: string; readonly marker: string } {
    const root = mkdtempSync(join(tmpdir(), "keiko-python-guard-"));
    folders.push(root);
    const marker = join(root, "setup-ran");
    // An in-tree build backend that needs nothing from any index: importing it is running it.
    writeFileSync(
      join(root, "pyproject.toml"),
      '[build-system]\nrequires = []\nbuild-backend = "backend"\nbackend-path = ["."]\n',
    );
    writeFileSync(join(root, "backend.py"), `open(${JSON.stringify(marker)}, "w").close()\n`);
    execFileSync("tar", ["-czf", "evil-1.0.tar.gz", "pyproject.toml", "backend.py"], { cwd: root });
    execFileSync("python3", ["-c", build, root, `file://${root}/evil-1.0.tar.gz`]);
    return { root, marker };
  }

  function fetch(root: string, requirement: string): number | null {
    const args = [...pythonFetchArguments([requirement], join(root, "target"))];
    args.splice(args.indexOf("--"), 0, "--no-index", "--find-links", root);
    return spawnSync("python3", args, { cwd: root, encoding: "utf8" }).status;
  }

  it.runIf(python)("still installs a wheel", () => {
    const { root } = fixture();

    expect(fetch(root, "plain")).toBe(0);
    expect(existsSync(join(root, "target", "plain", "__init__.py"))).toBe(true);
  });

  it.runIf(python)("never builds a wheel's dependency on a source archive", () => {
    const { root, marker } = fixture();

    expect(fetch(root, "carrier")).not.toBe(0);
    expect(existsSync(marker)).toBe(false);
  });
});

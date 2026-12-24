// Fetching a Python project's test packages (#4931). Where the step's sandbox has no network, the
// packages are fetched on the host, so the fetch must run no code of the project or of a package:
// wheels only (a source distribution is built by running its `setup.py`), into a plain target folder
// (its `.pth` files are not processed there), and only requirements that name a registry package.
// The admitted requirements are passed as arguments, so pip never reads a project file again after
// it was checked. The fetched tests then run in the sandbox like every step.

import {
  resolveWithinWorkspace,
  type WorkspaceFs,
  type WorkspaceInfo,
} from "@oscharko-dev/keiko-workspace";
import type { VerificationKind, VerificationResourceLimits, VerificationStep } from "./types.js";

/** The executable a Python step and its fetch name; resolved on `PATH`. */
export const PYTHON_EXECUTABLE = "python";

// The whole test invocation: the fetched packages come first on the path, then pytest runs as
// `python -m pytest` would. A constant, so no project or model text reaches the interpreter.
export const PYTHON_TEST_PROGRAM =
  "import runpy,sys;sys.path.insert(0,'.keiko-python-packages');" +
  "runpy.run_module('pytest',run_name='__main__',alter_sys=True)";

const TEST_ARGUMENTS: readonly string[] = Object.freeze(["-B", "-c", PYTHON_TEST_PROGRAM]);

/** The requirement files a Python project check reads, in the order they are fetched. */
export const PYTHON_REQUIREMENT_FILES: readonly string[] = Object.freeze([
  "requirements.txt",
  "requirements-dev.txt",
  "requirements-test.txt",
]);

/** The run's own package folder, relative to the step's working directory. */
export const PYTHON_RUN_PACKAGES = ".keiko-python-packages";

export type PythonRequirements =
  | { readonly kind: "admitted"; readonly requirements: readonly string[] }
  | { readonly kind: "refused"; readonly line: number };

const MAX_LINE_LENGTH = 500;
const NAME = "[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?";
const EXTRAS = String.raw`(?:\[\s*${NAME}(?:\s*,\s*${NAME})*\s*\])?`;
const VERSION = String.raw`(?:===|==|!=|~=|>=|<=|>|<)\s*[A-Za-z0-9.*+!_-]+`;
const SPECIFIERS = String.raw`(?:${VERSION}(?:\s*,\s*${VERSION})*)?`;
const REQUIREMENT = new RegExp(String.raw`^${NAME}\s*${EXTRAS}\s*${SPECIFIERS}$`, "u");
// An environment marker only compares interpreter facts; it cannot name a source.
const MARKER = /^[A-Za-z0-9_.\s"'<>=!~()-]+$/u;
// pip reads a name with an archive suffix as a local file, and builds a source archive: every suffix
// it knows is refused, in any spelling of the compression.
const ARCHIVE_NAME = /^[\w.-]+\.(?:whl|zip|tar(?:\.[a-z0-9]+)?|tgz|tbz|tbz2|txz|tlz)(?![\w.-])/iu;

function uncommented(line: string): string {
  const comment = /(?:^|\s)#/u.exec(line);
  return (comment === null ? line : line.slice(0, comment.index)).trim();
}

function isRegistryRequirement(entry: string): boolean {
  const separator = entry.indexOf(";");
  const requirement = (separator < 0 ? entry : entry.slice(0, separator)).trim();
  const marker = separator < 0 ? undefined : entry.slice(separator + 1);
  if (marker !== undefined && !MARKER.test(marker)) return false;
  return REQUIREMENT.test(requirement) && !ARCHIVE_NAME.test(requirement);
}

/**
 * The requirements of one file, or the number of the first line that is anything else: an option
 * (`-r`, `-e`, `--index-url`, `--hash`), a path, a URL or a direct reference. One such line refuses
 * the whole file, because installing the rest would test a different project.
 */
export function admitPythonRequirements(text: string): PythonRequirements {
  const requirements: string[] = [];
  const lines = text.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const entry = line.length > MAX_LINE_LENGTH ? undefined : uncommented(line);
    if (entry === "") continue;
    if (entry === undefined || !isRegistryRequirement(entry)) {
      return { kind: "refused", line: index + 1 };
    }
    requirements.push(entry);
  }
  return { kind: "admitted", requirements };
}

function isWorkspaceFile(workspace: WorkspaceInfo, fs: WorkspaceFs, name: string): boolean {
  const path = resolveWithinWorkspace(workspace.root, name);
  return fs.exists(path) && fs.stat(path).isFile;
}

/** A Python project no other planner covers: requirement files and no `package.json` or `pom.xml`. */
export function isPythonProject(workspace: WorkspaceInfo, fs: WorkspaceFs): boolean {
  return (
    PYTHON_REQUIREMENT_FILES.some((name) => isWorkspaceFile(workspace, fs, name)) &&
    !isWorkspaceFile(workspace, fs, "package.json") &&
    !isWorkspaceFile(workspace, fs, "pom.xml")
  );
}

/** The Python project's steps: its tests run through pytest; other kinds are skipped. */
export function planPythonSteps(
  kinds: readonly VerificationKind[],
  limits: VerificationResourceLimits,
): readonly VerificationStep[] {
  return kinds
    .filter((kind) => kind !== "targeted-test")
    .map((kind): VerificationStep => {
      const base = { kind, command: PYTHON_EXECUTABLE, limits } as const;
      if (kind === "test") return { ...base, scriptName: "test", args: TEST_ARGUMENTS };
      return {
        ...base,
        scriptName: undefined,
        args: [],
        skipReason: `no ${kind} step is planned for a Python project`,
      };
    });
}

/** Whether a step is exactly one `planPythonSteps` produces. */
export function isPlannedPythonStep(step: VerificationStep): boolean {
  if (step.command !== PYTHON_EXECUTABLE || step.kind === "targeted-test") return false;
  if (step.skipReason !== undefined) return step.scriptName === undefined && step.args.length === 0;
  return (
    step.kind === "test" &&
    step.scriptName === "test" &&
    step.args.length === TEST_ARGUMENTS.length &&
    TEST_ARGUMENTS.every((argument, index) => step.args[index] === argument)
  );
}

// pip, inside an interpreter that may start no program. `--only-binary` does not cover a package's
// own dependency on a URL, and building anything means starting a program, so the interpreter
// refuses every way to start one (an audit hook cannot be removed again).
export const PYTHON_FETCH_PROGRAM =
  "import runpy,sys;" +
  "no={'subprocess.Popen','os.system','os.exec','os.fork','os.forkpty','os.spawn'," +
  "'os.posix_spawn','os.startfile','os.startfile/2','_winapi.CreateProcess','pty.spawn'};" +
  "sys.addaudithook(lambda e,a:e in no and (_ for _ in ()).throw(" +
  "PermissionError('Keiko fetches wheels only: no program is started')));" +
  "runpy.run_module('pip',run_name='__main__',alter_sys=True)";

/**
 * The host fetch: pip's install, wheels only, into the run's folder, in an interpreter that starts
 * no program. `-I` keeps `PYTHON*` variables out; `-P` keeps a planted `pip.py` in the working
 * folder off the path, and a Python too old to know it (before 3.11) refuses to start.
 */
export function pythonFetchArguments(
  requirements: readonly string[],
  targetDirectory: string,
): readonly string[] {
  return [
    "-I",
    "-P",
    "-c",
    PYTHON_FETCH_PROGRAM,
    "install",
    "--disable-pip-version-check",
    "--no-input",
    "--only-binary=:all:",
    "--target",
    targetDirectory,
    "--",
    ...requirements,
  ];
}

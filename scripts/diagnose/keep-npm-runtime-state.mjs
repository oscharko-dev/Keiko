// Diagnosis only, never for dev: keeps the test state of the npm runtime qualification before its
// own cleanup removes it. The qualification's flow and limits stay as they are.
import { readFileSync, writeFileSync } from "node:fs";

const file = "scripts/testing/qualify-coding-workbench-customer-shape.mjs";
const original = 'deferCleanup("scratch-cleanup", () => rmSync(scratch, { recursive: true, force: true }));';
const source = readFileSync(file, "utf8");
if (source.split(original).length !== 2) throw new Error("the cleanup line was not found once");
const patched = source.replace(
  original,
  'deferCleanup("scratch-cleanup", () => { keepDiagnosisState(stateDir); rmSync(scratch, { recursive: true, force: true }); });',
);
const keeper = `
import { copyFileSync as diagCopy, mkdirSync as diagMkdir, readdirSync as diagList, statSync as diagStat, writeFileSync as diagWrite } from "node:fs";
import { dirname as diagDir, join as diagJoin, relative as diagRel } from "node:path";
function keepDiagnosisState(stateDir) {
  const target = process.env.KEIKO_DIAG_DIR;
  const listing = [];
  const walk = (directory) => {
    for (const entry of diagList(directory, { withFileTypes: true })) {
      const path = diagJoin(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) {
        const name = diagRel(stateDir, path).replaceAll("\\\\", "/");
        const size = diagStat(path).size;
        listing.push(name + " " + size);
        const log = /(^|\\/)(activity|logs?)[^/]*\\/|\\.(log|jsonl|ndjson|out)$/iu.test(name);
        if (!log || /key|secret|vault|credential|token/iu.test(name) || size > 20_000_000) continue;
        diagMkdir(diagDir(diagJoin(target, "state", name)), { recursive: true });
        diagCopy(path, diagJoin(target, "state", name));
      }
    }
  };
  try {
    diagMkdir(target, { recursive: true });
    walk(stateDir);
    diagWrite(diagJoin(target, "state-files.txt"), listing.sort().join("\\n") + "\\n");
  } catch (error) {
    console.log("diagnosis state not kept: " + (error?.code ?? "unknown"));
  }
}
`;
const installed = "const installedProductSha256 = installCandidateWithNpm(project, artifact, runtime);";
if (patched.split(installed).length !== 2) throw new Error("the install line was not found once");
const hooked = patched.replace(installed, `${installed}\n      diagPatchInstalled(project);`);
const hook = `
import { appendFileSync as diagAppend } from "node:fs";
function diagPatchInstalled(project) {
  const name = "git-worktree-snapshot-node.js";
  const found = [];
  const walk = (directory) => {
    for (const entry of diagList(directory, { withFileTypes: true })) {
      const path = diagJoin(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === name) found.push(path);
    }
  };
  walk(diagJoin(project, "node_modules", "@oscharko-dev"));
  diagAppend(diagJoin(process.env.KEIKO_DIAG_DIR, "probe.jsonl"), JSON.stringify({ patched: found.length }) + "\\n");
  for (const path of found) {
    let text = readFileSync(path, "utf8");
    for (const probe of ["runGuardProbe", "runVersionProbe"]) {
      const head = new RegExp("async function " + probe + "\\\\(([^)]*)\\\\) \\\\{");
      const match = head.exec(text);
      if (match === null) throw new Error("probe not found: " + probe);
      text = text.replace(head, "async function " + probe + "(" + match[1] + ") { return diagProbe('" + probe + "', ctx, () => " + probe + "Inner(" + match[1] + ")); }\\nasync function " + probe + "Inner(" + match[1] + ") {");
    }
    const baked = JSON.stringify(process.env.KEIKO_DIAG_DIR);
    const trace = readFileSync(".diagnosis/scripts/diagnose/trace-git-spawns.mjs", "utf8").replace("process.env.KEIKO_DIAG_DIR", () => baked);
    diagWrite(diagJoin(diagDir(path), "diag-trace.mjs"), trace);
    diagWrite(path, 'import "./diag-trace.mjs";' + String.fromCharCode(10) + text + diagProbeSource().replaceAll("process.env.KEIKO_DIAG_DIR", () => baked));
  }
}
function diagProbeSource() {
  return [
  "",
  'import { appendFileSync as diagAppend, existsSync as diagExists } from "node:fs";',
  "async function diagProbe(probe, ctx, call) {",
  "  const cwd = ctx.runDeps?.workspace?.root ?? ctx.workspace?.root;",
  "  const line = (data) => { try { diagAppend(process.env.KEIKO_DIAG_DIR + '/probe.jsonl', JSON.stringify({ ts: new Date().toISOString(), pid: process.pid, probe, cwd, cwdExists: cwd === undefined ? null : diagExists(cwd), gitOnPath: (process.env.Path ?? process.env.PATH ?? '').split(';').filter((d) => d && diagExists(d + '/git.exe')), ...data }) + '\\\\n'); } catch {} };",
  "  const started = Date.now();",
  "  try {",
  "    const result = await call();",
  "    line({ ms: Date.now() - started, exitCode: result.exitCode, truncated: result.truncated, stdout: String(result.stdout).slice(0, 300), stderr: String(result.stderr).slice(0, 600) });",
  "    return result;",
  "  } catch (error) {",
  "    line({ ms: Date.now() - started, name: error?.name, code: error?.code, errno: error?.errno, syscall: error?.syscall, path: error?.path, message: String(error?.message).slice(0, 600), stack: String(error?.stack).slice(0, 1500), cause: String(error?.cause?.message ?? '').slice(0, 300), causeCode: error?.cause?.code });",
  "    throw error;",
  "  }",
  "}",
  "",
].join("\\n");
}
`;
writeFileSync(file, hooked + keeper + hook);

// What Windows answers a standard account that starts a script file, which a rule may refuse: the launcher itself, a
// copy of npm's launcher, a tool of the project and the installed npx.cmd named through a drive
// letter, as Keiko's sandbox names folders (npx, so that the log tells it from npm.cmd). It runs
// outside Keiko and judges nothing; the answers tell how a refusal can be recognised. Prints exit
// codes and output without any path.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { SCRIPT_PROBES, withoutPaths } from "./customer-coding-task.mjs";

const TOOL = "keiko-lab-tool";
const LIMIT_MS = 120_000;

/** The answer to one start; the output is that of synthetic files, without the folders in it. */
export function answerOf({ status, signal, error, stdout, stderr }) {
  const text = (bytes) => withoutPaths(bytes?.toString("latin1") ?? "").slice(0, 600);
  return { status, signal, error: error?.code, stdout: text(stdout), stderr: text(stderr) };
}

function addProject(folder, scripts) {
  mkdirSync(join(folder, "node_modules", ".bin"), { recursive: true });
  const manifest = { name: "synthetic", version: "1.0.0", private: true, scripts };
  writeFileSync(join(folder, "package.json"), JSON.stringify(manifest));
  const shim = join(folder, "node_modules", ".bin", `${TOOL}.cmd`);
  writeFileSync(shim, `@node -e "console.log('KEIKO_TOOL_OK')"\r\n`);
  return folder;
}

/** Starts `line` as Node.js starts a launcher on Windows. */
function commandLine(line, options) {
  const args = ["/d", "/s", "/c", `"${line}"`];
  return start(process.env.ComSpec, args, { windowsVerbatimArguments: true, ...options });
}

const start = (program, args, options) =>
  spawnSync(program, args, { encoding: "buffer", timeout: LIMIT_MS, ...options });

function measure(home, temp) {
  const installed = dirname(process.execPath);
  const npmCli = join(installed, "node_modules", "npm", "bin", "npm-cli.js");
  const probe = join(temp, "probe.cmd");
  writeFileSync(probe, "@echo KEIKO_PROBE_OK\r\n");
  cpSync(join(installed, "npm.cmd"), join(temp, "npm.cmd"));
  cpSync(join(installed, "node_modules", "npm"), join(temp, "node_modules", "npm"), {
    recursive: true,
  });
  const scripts = { test: "npm run unit", unit: "echo KEIKO_UNIT_OK", tool: TOOL };
  const cwd = addProject(join(home, "project"), scripts);
  const copyFirst = { ...process.env, PATH: `${temp}${delimiter}${process.env.PATH}` };
  const npm = (script, env) => start(process.execPath, [npmCli, "run", script], { cwd, env });
  const starts = {
    "a launcher in the temporary folder": () => commandLine(`"${probe}"`),
    "npm run unit, npm.cmd is a copy in the temporary folder": () =>
      commandLine("npm run unit", { cwd, env: copyFirst }),
    "npm run test, its script finds that copy": () => npm("test", copyFirst),
    "npm run test, its script finds the installed npm.cmd": () => npm("test", process.env),
    "npm run tool, a launcher in node_modules": () => npm("tool", process.env),
  };
  for (const [name, run] of Object.entries(starts)) say(name, run());
  for (const [name, line] of Object.entries(SCRIPT_PROBES))
    say(name, start(process.execPath, [npmCli, "exec", "--offline", "-c", line], { cwd }));
  throughDriveLetter(installed, (drive) => {
    say("the installed npx.cmd through a drive letter", commandLine(`${drive}\\npx.cmd --version`));
  });
}

function say(name, result) {
  process.stdout.write(`script start, ${name}: ${JSON.stringify(answerOf(result))}\n`);
}

/** Names `folder` through a free drive letter for one measurement and gives the letter back. */
function throughDriveLetter(folder, measureIt) {
  const drive = ["R:", "S:", "T:", "V:"].find((letter) => !existsSync(`${letter}\\`));
  const mapped = drive && spawnSync("subst", [drive, folder], { timeout: LIMIT_MS });
  if (mapped?.status !== 0) {
    process.stdout.write("script start, no drive letter: not measured\n");
    return;
  }
  try {
    measureIt(drive);
  } finally {
    spawnSync("subst", [drive, "/D"], { timeout: LIMIT_MS });
  }
}

function main() {
  const home = mkdtempSync(join(homedir(), "keiko-script-rules-"));
  const temp = mkdtempSync(join(tmpdir(), "keiko-script-rules-"));
  try {
    measure(home, temp);
  } finally {
    for (const folder of [home, temp]) rmSync(folder, { force: true, recursive: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();

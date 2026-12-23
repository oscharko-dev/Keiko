// ADR-0043 D21: a rule of the organization (for example AppLocker script rules) can keep Windows
// from running `.cmd` files a person could have changed. A package script that starts `npm` again,
// or a tool from `node_modules/.bin`, then ends with exit code 1 before any check began. Inside the
// step's sandbox Windows says nothing at all, outside it says so in the language of the computer,
// so neither an exit code nor a text identifies the refusal. Keiko asks Windows instead: it runs one
// script file of the same kind in the same place and looks whether that one runs.

import type { CommandResult, CommandRule } from "@oscharko-dev/keiko-tools";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { join } from "node:path";
import type { VerificationStep } from "./types.js";

const SHELL_RAN = "KEIKO_SHELL_OK";
const SCRIPT_RAN = "KEIKO_SCRIPT_OK";
const PROBE_FILE = "keiko-script-probe.cmd";

/** `npm`'s own launcher, which a rule may accept from the install folder and refuse elsewhere. */
const NPM_PROBE = Object.freeze(["exec", "--offline", "-c", `echo ${SHELL_RAN}& npm --version`]);
/**
 * A file as the launchers of a project's tools are: written by the person's own account. The shell
 * reports itself only once that file exists, so a file that could not be written proves nothing.
 * Its exit code and error text prove nothing either: measured in the sandbox, a file that ran still
 * ends with 1 and "Access is denied.". Only the line the file prints tells whether it ran.
 */
const TOOL_PROBE = Object.freeze([
  "exec",
  "--offline",
  "-c",
  `cd /d %TEMP%&echo @echo ${SCRIPT_RAN}>${PROBE_FILE}&if exist ${PROBE_FILE} (echo ${SHELL_RAN}&call .\\${PROBE_FILE})`,
]);

/** The rules of a probe, and of nothing else: its two argument lists are Keiko's own constants. */
export const SCRIPT_PROBE_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  { executable: "npm", allowedSubcommands: Object.freeze(["exec"]) },
]);

export type WindowsScriptProbeOutcome = "refused" | "ran" | "inconclusive";
export type ScriptLauncher = "npm" | "tool";

export function scriptProbeArgs(launcher: ScriptLauncher): readonly string[] {
  return launcher === "npm" ? NPM_PROBE : TOOL_PROBE;
}

export function isScriptProbe(step: VerificationStep): boolean {
  return step.args === NPM_PROBE || step.args === TOOL_PROBE;
}

function lines(text: string): readonly string[] {
  return text.split(/\r?\n/u).map((line) => line.trim());
}

/** The command `npm` announced last, when nothing was printed after it. */
function silentAnnouncedCommand(stdout: string): string | undefined {
  const printed = lines(stdout).filter((line) => line !== "");
  const [script, command] = printed.slice(-2);
  if (script?.startsWith("> ") !== true || command?.startsWith("> ") !== true) return undefined;
  return command.slice(2).trim();
}

/** The program a step started last and that printed nothing; `npx` announces none. */
function silentCommandName(step: VerificationStep, stdout: string): string | undefined {
  if (step.command === "npx") return stdout.trim() === "" ? step.args[0] : undefined;
  if (step.command !== "npm") return undefined;
  return silentAnnouncedCommand(stdout)?.split(/\s/u, 1)[0]?.toLowerCase();
}

// `npm`'s own report of the failed script, and what Node.js says about itself.
const OWN_WORDS = /^(?:npm (?:error|warn|notice)\b|\(node:\d+\) |\(Use `node )/iu;

/** What an error stream says besides that. */
function foreignErrors(stderr: string): readonly string[] {
  return lines(stderr).filter((line) => line !== "" && !OWN_WORDS.test(line));
}

function hasToolLauncher(
  step: VerificationStep,
  name: string,
  root: string,
  fs: WorkspaceFs,
): boolean {
  const folders = (step.cwd ?? "").split(/[\\/]/u).filter((part) => part !== "");
  for (let depth = folders.length; depth >= 0; depth -= 1) {
    const launcher = join(root, ...folders.slice(0, depth), "node_modules", ".bin", `${name}.cmd`);
    if (fs.exists(launcher)) return true;
  }
  return false;
}

/**
 * The kind of script file a failed step surely started and that surely printed nothing, or
 * undefined when the step's end can have another cause. A program such as `node` is never one.
 */
export function silentScriptLauncher(
  step: VerificationStep,
  result: CommandResult,
  root: string,
  fs: WorkspaceFs,
): ScriptLauncher | undefined {
  if (result.exitCode !== 1 || result.truncated) return undefined;
  const name = silentCommandName(step, result.stdout);
  if (name === undefined || !/^[\w.-]+$/u.test(name)) return undefined;
  if (/^np[mx](?:\.cmd)?$/u.test(name)) return "npm";
  return hasToolLauncher(step, name.replace(/\.cmd$/u, ""), root, fs) ? "tool" : undefined;
}

/**
 * Whether Windows refused the probe's script file and that explains the step. The shell must have
 * run, the script file must not, and the step may have reported nothing the probe did not.
 */
export function scriptProbeOutcome(
  step: CommandResult,
  probe: CommandResult | undefined,
): WindowsScriptProbeOutcome {
  if (probe === undefined || probe.truncated) return "inconclusive";
  const printed = lines(probe.stdout).filter((line) => line !== "");
  if (printed[0] !== SHELL_RAN) return "inconclusive";
  if (printed.length > 1) return "ran";
  if (probe.exitCode === 0 || /^npm error\b/imu.test(probe.stderr)) return "inconclusive";
  const refusal = new Set(foreignErrors(probe.stderr));
  return foreignErrors(step.stderr).every((line) => refusal.has(line)) ? "refused" : "inconclusive";
}

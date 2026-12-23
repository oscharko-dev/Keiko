// ADR-0043 D21: a rule of the organization (for example AppLocker script rules) can keep Windows
// from running `.cmd` files a person could have changed. A package script that starts `npm` again,
// or a tool from `node_modules/.bin`, then ends with exit code 1 before any check began. Inside the
// step's sandbox Windows says nothing at all, outside it says so in the language of the computer,
// so neither an exit code nor a text identifies the refusal. Keiko asks Windows instead: it starts the
// same script file once more, in a way that does nothing, and looks whether it runs.

import type { CommandResult, CommandRule } from "@oscharko-dev/keiko-tools";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import { join } from "node:path";
import type { VerificationStep } from "./types.js";

const SHELL_RAN = "KEIKO_SHELL_OK";
/** Node.js refuses this option before it reads any program and repeats it in its error text. */
const NODE_REACHED = "--keiko-script-probe";
/** What Node.js prints last when a program of its own, such as a broken npm, ends in an error. */
const NODE_ENDED = /^Node\.js v\d/mu;

/** `npm`'s own launcher, which a rule may accept from the install folder and refuse elsewhere. */
const NPM_PROBE = `echo ${SHELL_RAN}& npm --version`;

/** The rules of a probe, and of nothing else: only `scriptProbeArgs` makes its argument lists. */
export const SCRIPT_PROBE_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  { executable: "npm", allowedSubcommands: Object.freeze(["exec"]) },
]);

export type WindowsScriptProbeOutcome = "refused" | "ran" | "inconclusive";
/** The script file a step started: `npm`'s own launcher, or the one of a tool of the project. */
export type ScriptLauncher =
  { readonly kind: "npm" } | { readonly kind: "tool"; readonly name: string };

const probes = new WeakSet<readonly string[]>();

/**
 * Asks for the very file the step started, because a rule can tell folders apart. A tool itself
 * never runs: Node.js, which its launcher starts, stops at the unknown option. Nothing is written,
 * and there is no `%`, which cannot be handed to a `.cmd` safely.
 */
export function scriptProbeArgs(launcher: ScriptLauncher): readonly string[] {
  const command =
    launcher.kind === "npm"
      ? NPM_PROBE
      : `echo ${SHELL_RAN}&set NODE_OPTIONS=${NODE_REACHED}&call ${launcher.name}`;
  const args = Object.freeze(["exec", "--offline", "-c", command]);
  probes.add(args);
  return args;
}

export function isScriptProbe(step: VerificationStep): boolean {
  return probes.has(step.args);
}

function lines(text: string): readonly string[] {
  return text.split(/\r?\n/u).map((line) => line.trim());
}

/** The first of the two lines npm prints before a script: the package, if named, and the script. */
const SCRIPT_LINE = /^> (?:@?[^@\s]+@\S* )?[\w:.-]+$/u;

/** Whether cmd.exe goes on after a command that failed, so another command can be the one that ended. */
function goesOnAfterFailure(command: string): boolean {
  return /[&|]/u.test(command.replaceAll("&&", " "));
}

/** The command `npm` announced last, when it alone can have ended the step and nothing followed. */
function silentAnnouncedCommand(stdout: string): string | undefined {
  const printed = lines(stdout).filter((line) => line !== "");
  const [script, command] = printed.slice(-2);
  if (script === undefined || !SCRIPT_LINE.test(script)) return undefined;
  if (command?.startsWith("> ") !== true) return undefined;
  if (printed.some((line) => line.startsWith("> ") && goesOnAfterFailure(line))) return undefined;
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

// A launcher that starts Node.js, as npm, pnpm and Yarn write them for a JavaScript tool.
const STARTS_NODE = /(?:^|[\s"=(])node(?:\.exe)?["\s]/imu;

/** The files a launcher is looked for in, and what is told when it cannot be read. */
export interface LauncherSource {
  readonly root: string;
  readonly fs: WorkspaceFs;
  readonly recordUnreadable: () => void;
}

// A launcher that sets NODE_OPTIONS itself would replace the option of the question and start the tool.
function startsNode(launcher: string, source: LauncherSource): boolean {
  try {
    const text = source.fs.readFileUtf8(launcher);
    return STARTS_NODE.test(text) && !/NODE_OPTIONS/iu.test(text);
  } catch {
    // An unreadable launcher is not asked about: the step stays the ordinary failure it is.
    const { recordUnreadable } = source;
    recordUnreadable();
    return false;
  }
}

/** Every kind of file Windows starts under a bare name by default, a script of the project included. */
const PROGRAM_FILES = [
  ".com",
  ".exe",
  ".bat",
  ".cmd",
  ".vbs",
  ".vbe",
  ".js",
  ".jse",
  ".wsf",
  ".wsh",
  ".msc",
];

/** What cmd.exe finds under a bare name before, or instead of, the launcher in `node_modules/.bin`. */
function shadowed(
  folder: string,
  name: string,
  fs: WorkspaceFs,
  extensions: readonly string[],
): boolean {
  return extensions.some((extension) => fs.exists(join(folder, `${name}${extension}`)));
}

/** Whether the nearest launcher of that name, the one npm finds first, is one Keiko can ask. */
function hasToolLauncher(step: VerificationStep, name: string, source: LauncherSource): boolean {
  const { root, fs } = source;
  const folders = (step.cwd ?? "").split(/[\\/]/u).filter((part) => part !== "");
  if (shadowed(join(root, ...folders), name, fs, PROGRAM_FILES)) return false;
  for (let depth = folders.length; depth >= 0; depth -= 1) {
    const bin = join(root, ...folders.slice(0, depth), "node_modules", ".bin");
    if (shadowed(bin, name, fs, [".com", ".exe", ".bat"])) return false;
    const launcher = join(bin, `${name}.cmd`);
    if (fs.exists(launcher)) return startsNode(launcher, source);
  }
  return false;
}

/**
 * The script file a failed step surely started and that surely printed nothing, or undefined when
 * the step's end can have another cause. A program such as `node` is never one.
 */
export function silentScriptLauncher(
  step: VerificationStep,
  result: CommandResult,
  source: LauncherSource,
): ScriptLauncher | undefined {
  if (result.exitCode !== 1 || result.truncated) return undefined;
  const announced = silentCommandName(step, result.stdout);
  if (announced === undefined || !/^\w[\w.-]*$/u.test(announced)) return undefined;
  if (/^np[mx](?:\.cmd)?$/u.test(announced)) return { kind: "npm" };
  const name = announced.replace(/\.cmd$/u, "");
  return hasToolLauncher(step, name, source) ? { kind: "tool", name } : undefined;
}

function errorText(result: CommandResult): string {
  return [...new Set(foreignErrors(result.stderr))].join("\n");
}

/**
 * Whether Windows refused the script file. The shell must have run and the file must not, and the
 * step must have ended as the question did, word for word: a check that really failed did start its
 * file, so the question finds that file running, whatever the check printed or left out.
 */
export function scriptProbeOutcome(
  step: CommandResult,
  probe: CommandResult | undefined,
): WindowsScriptProbeOutcome {
  if (probe === undefined || probe.truncated) return "inconclusive";
  const printed = lines(probe.stdout).filter((line) => line !== "");
  if (printed[0] !== SHELL_RAN) return "inconclusive";
  if (printed.length > 1 || probe.stderr.includes(NODE_REACHED)) return "ran";
  if (NODE_ENDED.test(probe.stderr)) return "ran";
  if (probe.exitCode !== 1 || /^npm error\b/imu.test(probe.stderr)) return "inconclusive";
  return errorText(step) === errorText(probe) ? "refused" : "inconclusive";
}

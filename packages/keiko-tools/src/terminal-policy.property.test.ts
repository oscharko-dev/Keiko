import { describe, expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../tests/support/property-testing.js";
import {
  GIT_FORBIDDEN_OPTIONS,
  GIT_GLOBAL_OPTIONS_ALLOWED,
  TERMINAL_COMMAND_RULES,
  isTerminalCommandAllowed,
} from "./terminal-policy.js";

// Seeded properties of the git option rules: git's parse_options() accepts any unambiguous prefix
// of a long option, so any prefix of a forbidden long option must be refused for every allowed
// subcommand and every argument form; every option in front of the subcommand that is not on the
// allow-list is refused; allowed options keep passing. The forbidden and allow-listed sets are the
// production exports, never restated here. The expected exceptions are stated here on their own, so
// an exception production gains by mistake is a spelling this test still expects to be refused.

const RUNS = 400;
const GIT_RULE = TERMINAL_COMMAND_RULES.find((rule) => rule.executable === "git");
const SUBCOMMANDS: readonly string[] = GIT_RULE?.allowedSubcommands ?? [];
const FORBIDDEN_LONG: readonly string[] = GIT_FORBIDDEN_OPTIONS.filter((flag) =>
  flag.startsWith("--"),
);
const ALLOWED_GLOBALS: readonly string[] = [...GIT_GLOBAL_OPTIONS_ALLOWED];
// Arguments the policy admits on their own for the subcommand, so a refusal of the whole command
// is caused by the option under test. `branch` and `remote` refuse every positional.
const FLAG_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set(["branch", "remote"]);
const BENIGN_FLAGS: readonly string[] = ["-v"];
const BENIGN_ARGS: readonly string[] = ["--stat", "-n", "HEAD", "--name-only", "a.txt"];
// The exact git options that merely begin like a forbidden one, and the subcommands that own them.
const EXPECTED_EXACT_OPTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ["--text", ["diff", "log", "show"]],
  ["--ignore-rev", ["blame"]],
  ["--exclude", ["ls-files", "describe", "log", "show", "rev-parse"]],
]);
const ALLOWED_OPTIONS: readonly string[] = [
  "--stat",
  "--text",
  "--oneline",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--name-status",
  "--output-indicator-new=+",
];
// Real git options that are valid in front of the subcommand but are not on the allow-list.
const REAL_REFUSED_GLOBALS: readonly string[] = [
  "--config-env",
  "--attr-source",
  "--paginate",
  "-p",
  "--super-prefix",
  "--list-cmds",
  "--exec-path",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "-C",
  "-c",
  "--bare",
  "--html-path",
  "--help",
  "-h",
];
const NAME_CHARACTERS = "abcdefghijklmnopqrstuvwxyz-";

interface Case {
  readonly subcommand: string;
  readonly option: string;
  readonly form: number;
  readonly before: readonly string[];
  readonly after: readonly string[];
}

function benign(random: Random, subcommand: string): readonly string[] {
  const pool = FLAG_ONLY_SUBCOMMANDS.has(subcommand) ? BENIGN_FLAGS : BENIGN_ARGS;
  return Array.from({ length: random.integer(0, 3) }, () => random.pick(pool));
}

// Pathspecs behind git's end-of-options marker. The option under test stands in front of it,
// where git parses it as an option.
function pathspecTail(random: Random, subcommand: string): readonly string[] {
  return FLAG_ONLY_SUBCOMMANDS.has(subcommand) || random.chance(0.5) ? [] : ["--", "a.txt"];
}

function forbiddenCase(random: Random): Case {
  const flag = random.pick(FORBIDDEN_LONG);
  const prefix = flag.slice(0, random.integer(3, flag.length));
  const subcommand = random.pick(SUBCOMMANDS);
  return {
    subcommand,
    // An exact git option resolves before any prefix match, so an expected exact option is an
    // option of its own for the subcommands that own it; there the full forbidden option is tried.
    option: EXPECTED_EXACT_OPTIONS.get(prefix)?.includes(subcommand) === true ? flag : prefix,
    // A separate value token is a positional, which `branch` and `remote` refuse on their own.
    form: random.integer(0, FLAG_ONLY_SUBCOMMANDS.has(subcommand) ? 1 : 2),
    before: benign(random, subcommand),
    after: [...benign(random, subcommand), ...pathspecTail(random, subcommand)],
  };
}

function tailOf(value: Case): readonly string[] {
  if (value.form === 0) return [value.option];
  if (value.form === 1) return [`${value.option}=/outside/value`];
  return [value.option, "/outside/value"];
}

function argsOf(value: Case): readonly string[] {
  return [value.subcommand, ...value.before, ...tailOf(value), ...value.after];
}

// The same command without the option under test, and without the value token it brought.
function contextOf(value: Case): readonly string[] {
  return [value.subcommand, ...value.before, ...value.after];
}

// A made-up option name: one or two dashes and 1-12 characters of a-z and `-`.
function madeUpOption(random: Random): string {
  const dashes = random.chance(0.5) ? "--" : "-";
  const letters = Array.from({ length: random.integer(1, 12) }, () =>
    NAME_CHARACTERS.charAt(random.integer(0, NAME_CHARACTERS.length - 1)),
  ).join("");
  return `${dashes}${letters}`;
}

interface GlobalCase {
  readonly subcommand: string;
  readonly option: string;
  readonly madeUp: boolean;
  readonly form: number;
  readonly switches: readonly string[];
}

function refusedGlobalCase(random: Random): GlobalCase {
  const madeUp = random.chance(0.5);
  // Only an invented name can collide with the allow-list; a known refused option is tried as it
  // is, so an allow-list that gains one by mistake fails this property.
  const invented = madeUp ? madeUpOption(random) : undefined;
  const option =
    invented === undefined
      ? random.pick(REAL_REFUSED_GLOBALS)
      : GIT_GLOBAL_OPTIONS_ALLOWED.has(invented)
        ? `${invented}x`
        : invented;
  return {
    subcommand: random.pick(SUBCOMMANDS),
    option,
    madeUp,
    form: random.integer(0, 2),
    switches: Array.from({ length: random.integer(0, 3) }, () => random.pick(ALLOWED_GLOBALS)),
  };
}

function globalArgsOf(value: GlobalCase): readonly string[] {
  const head = [...value.switches];
  if (value.form === 0) head.push(value.option);
  else if (value.form === 1) head.push(`${value.option}=/outside/value`);
  else head.push(value.option, value.subcommand);
  return [...head, value.subcommand, "--oneline"];
}

describe("terminal git policy — option properties", () => {
  it("refuses any prefix of a forbidden long option in every form and position", async () => {
    let strictPrefixes = 0;
    const name = "any prefix of a forbidden git long option is refused";
    await checkProperty({
      name,
      runs: RUNS,
      generate: forbiddenCase,
      property: (value) => {
        expect(
          isTerminalCommandAllowed("git", contextOf(value)).allowed,
          `context refused on its own: git ${contextOf(value).join(" ")}`,
        ).toBe(true);
        expect(
          isTerminalCommandAllowed("git", argsOf(value)).allowed,
          `accepted: git ${argsOf(value).join(" ")}`,
        ).toBe(false);
        if (!FORBIDDEN_LONG.includes(value.option)) strictPrefixes += 1;
      },
    });
    const { runs } = propertySettings({ name, runs: RUNS });
    assertFrequencyFloor({
      what: "a strict prefix of a forbidden option",
      count: strictPrefixes,
      runs,
      share: 0.5,
      validatedRuns: RUNS,
    });
  });

  it("refuses any option before the subcommand that is not on the allow-list", async () => {
    let madeUp = 0;
    let withSwitches = 0;
    let withValueToken = 0;
    const name = "any pre-subcommand git option outside the allow-list is refused";
    await checkProperty({
      name,
      runs: RUNS,
      generate: refusedGlobalCase,
      property: (value) => {
        const args = globalArgsOf(value);
        expect(
          isTerminalCommandAllowed("git", args).allowed,
          `accepted: git ${args.join(" ")}`,
        ).toBe(false);
        if (value.madeUp) madeUp += 1;
        if (value.switches.length > 0) withSwitches += 1;
        if (value.form === 2) withValueToken += 1;
      },
    });
    const { runs } = propertySettings({ name, runs: RUNS });
    for (const [what, count, share] of [
      ["a made-up option name", madeUp, 0.3],
      ["allow-listed switches in front of the option", withSwitches, 0.5],
      ["a subcommand-named value token after the option", withValueToken, 0.2],
    ] as const) {
      assertFrequencyFloor({ what, count, runs, share, validatedRuns: RUNS });
    }
  });

  it("keeps allowed options passing next to benign arguments", async () => {
    await checkProperty({
      name: "allowed git options are not refused",
      runs: RUNS,
      generate: (random) => {
        const subcommand = random.pick(["diff", "log", "show"]);
        return {
          subcommand,
          option: random.pick(ALLOWED_OPTIONS),
          before: benign(random, subcommand),
        };
      },
      property: (value) => {
        const args = [value.subcommand, ...value.before, value.option];
        expect(
          isTerminalCommandAllowed("git", args).allowed,
          `refused: git ${args.join(" ")}`,
        ).toBe(true);
      },
    });
  });

  it("keeps allow-listed switches in front of the subcommand passing", async () => {
    let withSwitches = 0;
    const name = "allow-listed pre-subcommand git switches are not refused";
    await checkProperty({
      name,
      runs: RUNS,
      generate: (random) => ({
        subcommand: random.pick(["status", "diff", "log", "show", "ls-files", "rev-parse"]),
        switches: Array.from({ length: random.integer(0, ALLOWED_GLOBALS.length) }, () =>
          random.pick(ALLOWED_GLOBALS),
        ),
      }),
      property: (value) => {
        const args = [...value.switches, value.subcommand];
        expect(
          isTerminalCommandAllowed("git", args).allowed,
          `refused: git ${args.join(" ")}`,
        ).toBe(true);
        if (value.switches.length > 0) withSwitches += 1;
      },
    });
    const { runs } = propertySettings({ name, runs: RUNS });
    assertFrequencyFloor({
      what: "at least one allow-listed switch",
      count: withSwitches,
      runs,
      share: 0.6,
      validatedRuns: RUNS,
    });
  });
});

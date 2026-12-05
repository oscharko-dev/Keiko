import { describe, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../tests/support/property-testing.js";
import { TERMINAL_COMMAND_RULES, isTerminalCommandAllowed } from "./terminal-policy.js";

// Seeded property of the git long-option rule: git's parse_options() accepts any
// unambiguous prefix of a long option, so any prefix of a forbidden long option must be refused for
// every allowed subcommand and every argument form, while allowed options keep passing.

const RUNS = 400;
const GIT_RULE = TERMINAL_COMMAND_RULES.find((rule) => rule.executable === "git");
const SUBCOMMANDS: readonly string[] = GIT_RULE?.allowedSubcommands ?? [];
const FORBIDDEN_LONG: readonly string[] = (GIT_RULE?.denyFlags ?? []).filter((flag) =>
  flag.startsWith("--"),
);
const BENIGN_ARGS: readonly string[] = [
  "--stat",
  "-n",
  "HEAD",
  "--name-only",
  "--",
  "a.txt",
  "--text",
];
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

const EXACT_OPTIONS: ReadonlySet<string> = new Set(["--text", "--ignore-rev"]);

interface Case {
  readonly subcommand: string;
  readonly option: string;
  readonly form: number;
  readonly before: readonly string[];
  readonly after: readonly string[];
}

function benign(random: Random): readonly string[] {
  return Array.from({ length: random.integer(0, 3) }, () => random.pick(BENIGN_ARGS));
}

function forbiddenCase(random: Random): Case {
  const flag = random.pick(FORBIDDEN_LONG);
  const prefix = flag.slice(0, random.integer(3, flag.length));
  return {
    subcommand: random.pick(SUBCOMMANDS),
    // An exact git option resolves before any prefix match, so these two spellings are options of
    // their own for some subcommands; the unit tests pin where each is allowed.
    option: EXACT_OPTIONS.has(prefix) ? flag : prefix,
    form: random.integer(0, 2),
    before: benign(random),
    after: benign(random),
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

describe("terminal git policy — long-option prefix properties", () => {
  it("refuses any prefix of a forbidden long option in every form and position", async () => {
    let strictPrefixes = 0;
    const name = "any prefix of a forbidden git long option is refused";
    await checkProperty({
      name,
      runs: RUNS,
      generate: forbiddenCase,
      property: (value) => {
        if (isTerminalCommandAllowed("git", argsOf(value)).allowed) {
          throw new Error(`accepted: git ${argsOf(value).join(" ")}`);
        }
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

  it("keeps allowed options passing next to benign arguments", async () => {
    await checkProperty({
      name: "allowed git options are not refused",
      runs: RUNS,
      generate: (random) => ({
        subcommand: random.pick(["diff", "log", "show"]),
        option: random.pick(ALLOWED_OPTIONS),
        before: benign(random).filter((arg) => arg !== "--"),
      }),
      property: (value) => {
        const args = [value.subcommand, ...value.before, value.option];
        if (!isTerminalCommandAllowed("git", args).allowed) {
          throw new Error(`refused: git ${args.join(" ")}`);
        }
      },
    });
  });
});

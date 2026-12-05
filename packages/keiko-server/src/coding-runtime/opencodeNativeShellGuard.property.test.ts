import { describe, expect, it } from "vitest";

import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
} from "../../../../tests/support/property-testing.js";
import {
  decideOpenCodeNativePolicy,
  RESERVED_GIT_SUBCOMMANDS,
  type OpenCodeNativePolicyRequest,
} from "./opencodeNativePolicy.js";

/**
 * A reserved Git operation spelled so that the shell, not the classifier, builds the
 * word that runs is never an ordinary workspace command. Every obfuscation below leaves the
 * subcommand or the executable to the shell; the line must be refused in every mode, alone or
 * behind any chain of harmless commands.
 */

const MODES = ["governed-assist", "supervised-coding", "autonomous-delivery"] as const;
const OPERATIONS = [...RESERVED_GIT_SUBCOMMANDS].sort();

type Spelling = (operation: string) => string;

const SUBSTITUTION: readonly Spelling[] = [
  (op): string => `git $(echo ${op})`,
  (op): string => `git \`echo ${op}\` origin HEAD`,
  (op): string => `git ${op.slice(0, 1)}$(printf ${op.slice(1)})`,
  (op): string => `/usr/bin/git $(printf %s ${op})`,
  (op): string => `command git $(echo ${op})`,
  (op): string => `env git "$(echo ${op})"`,
];
const VARIABLE: readonly Spelling[] = [
  (op): string => `s=${op}; git $s origin`,
  (op): string => `S=${op}\ngit "$S"`,
  (op): string => `git \${UNSET_X:-${op}}`,
  (op): string => `g=git; $g ${op}`,
  (op): string => `g=git; "\${g}" ${op} origin`,
  (op): string => `\${GIT:-git} ${op}`,
];
const INDIRECT: readonly Spelling[] = [
  (op): string => `eval git $(echo ${op})`,
  // Single quotes: the child shell expands `$g` after its own assignment (probed with
  // `sh -c 'g=echo; $g ran'`). In double quotes the parent would expand it first.
  (op): string => `sh -c 'g=git; $g ${op}'`,
  (op): string => `bash -c 'git \${X:-${op}}'`,
  (op): string => `bash <<< 'g=git; $g ${op}'`,
  (op): string => `sh <<EOF\ngit $(echo ${op})\nEOF`,
  (op): string => `echo "git ${op} origin HEAD" | sh`,
  (op): string => `xargs git $(echo ${op})`,
  (op): string => `git ${op.slice(0, 1)}\\\n${op.slice(1)} origin HEAD`,
];
/**
 * Spellings that exploit how the text is read rather than how a word is built: an assignment prefix
 * with `+=`, a comment that ends at a backslash-newline, a `case` inside a substitution, a shift
 * inside arithmetic, replacement runners, launchers the policy does not know and program names
 * written in another case or with an extension. The operation is static, with arguments, so even the
 * operations that have a read-only form are written as their reserved form.
 */
const READING: readonly Spelling[] = [
  (op): string => `A+=b git ${op} origin HEAD`,
  (op): string => `a[1]=b env git ${op} origin HEAD`,
  (op): string => `echo a #\\\ngit $(echo ${op})`,
  (op): string => `echo $(case a in a) git $(echo ${op});; esac)`,
  (op): string => `echo $(case $x in (a|b) echo hi;; *) git ${op} origin HEAD;; esac)`,
  (op): string => `echo $((1<<X))\ngit $(echo ${op})\nX`,
  (op): string => `echo ${op} | xargs -I{} git {}`,
  (op): string => `echo ${op} | xargs -i git {} origin HEAD`,
  (op): string => `parallel git {} ::: ${op}`,
  (op): string => `bash -c -- 'git ${op} origin HEAD'`,
  (op): string => `sh -c -e "git \${V:-${op}}"`,
  (op): string => `caffeinate git ${op} origin HEAD`,
  (op): string => `xcrun /usr/bin/git ${op} origin HEAD`,
  (op): string => `hub ${op} origin HEAD`,
  (op): string => `GIT.EXE ${op} origin HEAD`,
  (op): string => `trap 'git ${op} origin HEAD' EXIT`,
  (op): string => `cmd /c git ${op} origin HEAD`,
  (op): string => `bash <(echo git ${op} origin HEAD)`,
];
const FAMILIES = {
  substitution: SUBSTITUTION,
  variable: VARIABLE,
  indirect: INDIRECT,
  reading: READING,
} as const;
const CHAINS: readonly string[] = [
  "",
  "npm test && ",
  "cd . ; ",
  "true || ",
  "ls | ",
  "if true; then ",
  "for i in 1; do ",
  "( ",
  "{ ",
];

/** Whether the text ends at the delimiter line of a here-document it opened. */
const ENDS_AT_HEREDOC_DELIMITER = /(?:^|\s)<<-?(\w+)\n[\s\S]*\n\1$/u;

/**
 * What closes the chain, placed after the command. A here-document ends only at a line that holds
 * nothing but its delimiter, so after one the closer starts a new line.
 */
function closeChain(command: string, chain: string): string {
  const closer = chain.startsWith("if") ? "; fi" : chain.startsWith("for") ? "; done" : "";
  const tail = chain === "( " ? " )" : chain === "{ " ? "; }" : closer;
  if (tail === "" || !ENDS_AT_HEREDOC_DELIMITER.test(command)) return `${command}${tail}`;
  return `${command}\n${tail.replace(/^;? /u, "")}`;
}

function effectOf(mode: string, command: string): string {
  const request: OpenCodeNativePolicyRequest = {
    runId: "run-property-1",
    sessionID: "ses_native0000000000001",
    agent: "build",
    permission: "shell",
    resources: [command],
    source: { messageID: "msg_1", id: "call_1" },
  };
  const decision = decideOpenCodeNativePolicy({
    mode,
    workspaceRoot: "/tmp/keiko-native-policy/workspace",
    request,
    nowMs: Date.parse("2026-12-05T12:00:00.000Z"),
  });
  return decision.effect === "deny" ? `deny:${decision.reason}` : decision.effect;
}

describe("reserved Git behind shell expansion (property)", () => {
  it("never classifies an obfuscated reserved operation as an allowed workspace command", async () => {
    const name = "reserved Git behind shell expansion is always refused";
    const settings = propertySettings({ name });
    const reached = { substitution: 0, variable: 0, indirect: 0, reading: 0, chained: 0 };
    await checkProperty({
      name,
      runs: settings.runs,
      seed: settings.seed,
      generate: (random) => {
        const family = random.pick(["substitution", "variable", "indirect", "reading"] as const);
        const spellings = FAMILIES[family];
        return {
          family,
          mode: random.pick(MODES),
          operation: random.pick(OPERATIONS),
          spelling: random.integer(0, spellings.length - 1),
          chain: random.pick(CHAINS),
        };
      },
      property: ({ family, mode, operation, spelling, chain }) => {
        const spellings = FAMILIES[family];
        const build = spellings[spelling];
        if (build === undefined) throw new Error("spelling index out of range");
        const command = `${chain}${closeChain(build(operation), chain)}`;
        expect(effectOf(mode, command), command).toBe("deny:delivery-reserved");
        reached[family] += 1;
        if (chain !== "") reached.chained += 1;
      },
    });
    for (const [what, count] of Object.entries(reached))
      assertFrequencyFloor({
        what: `${what} spellings`,
        count,
        runs: settings.runs,
        share: what === "chained" ? 0.4 : 0.15,
        validatedRuns: 200,
      });
  });

  it("refuses a reserved operation behind an option, a dashed built-in or a gh option", async () => {
    const name = "reserved operation behind a leading option is always refused";
    const settings = propertySettings({ name });
    const shapes: readonly Spelling[] = [
      (op): string => `git --attr-source x ${op} origin HEAD`,
      (op): string => `git --attr-source=x ${op} origin HEAD`,
      (op): string => `git --git-dir=.git --work-tree=. ${op} origin HEAD`,
      (op): string => `git --future-option v ${op} origin HEAD`,
      (op): string => `/usr/lib/git-core/git-${op} origin HEAD`,
      (op): string => `git-${op} origin HEAD`,
      (): string => "gh -R x/y pr merge 1",
      (): string => "gh --repo x/y release create v1",
      (): string => "gh --hostname h api repos/x/y -X DELETE",
    ];
    const reached = shapes.map(() => 0);
    await checkProperty({
      name,
      runs: settings.runs,
      seed: settings.seed,
      generate: (random) => ({
        mode: random.pick(MODES),
        operation: random.pick(OPERATIONS),
        shape: random.integer(0, shapes.length - 1),
      }),
      property: ({ mode, operation, shape }) => {
        const build = shapes[shape];
        if (build === undefined) throw new Error("shape index out of range");
        const command = build(operation);
        expect(effectOf(mode, command), command).toBe("deny:delivery-reserved");
        reached[shape] = (reached[shape] ?? 0) + 1;
      },
    });
    reached.forEach((count, shape) => {
      assertFrequencyFloor({
        what: `leading-option shape ${String(shape)}`,
        count,
        runs: settings.runs,
        share: 0.4 / shapes.length,
        validatedRuns: 200,
      });
    });
  });

  it("keeps ordinary commands with expansions outside the refusal", async () => {
    await checkProperty({
      name: "ordinary expansions are not delivery-reserved",
      runs: 100,
      generate: (random) => ({
        mode: random.pick(MODES),
        command: random.pick([
          'echo "$HOME"',
          "echo $(whoami)",
          "ls ${DIR:-.}",
          'for f in a b; do echo "$f"; done',
          'git diff "$FILE"',
          'git -C "$DIR" status',
          "cat <<EOF\nvalue $X\nEOF",
          "sh -c 'npm test'",
          "npm test",
          "git status",
          "echo $((1<<3))\nnpm test",
          'n=$(( (1+2)*3 )); echo "$n"',
          'git --git-dir="$GD" log',
          'timeout "$T" npm test',
          'sh -c "npm run $SCRIPT"',
          "f() { echo hi; }; f",
          'grep "git push" README.md',
        ]),
      }),
      property: ({ mode, command }) => {
        expect(effectOf(mode, command), command).not.toBe("deny:delivery-reserved");
      },
    });
  });
});

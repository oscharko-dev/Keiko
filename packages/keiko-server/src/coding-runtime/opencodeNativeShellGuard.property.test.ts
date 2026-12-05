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
 * Finding 6: a reserved Git operation spelled so that the shell, not the classifier, builds the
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
  (op): string => `sh -c "g=git; $g ${op}"`,
  (op): string => `bash -c 'git \${X:-${op}}'`,
  (op): string => `bash <<< 'g=git; $g ${op}'`,
  (op): string => `sh <<EOF\ngit $(echo ${op})\nEOF`,
  (op): string => `echo "git ${op} origin HEAD" | sh`,
  (op): string => `xargs git $(echo ${op})`,
  (op): string => `git ${op.slice(0, 1)}\\\n${op.slice(1)} origin HEAD`,
];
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
    const reached = { substitution: 0, variable: 0, indirect: 0, chained: 0 };
    await checkProperty({
      name,
      runs: settings.runs,
      seed: settings.seed,
      generate: (random) => {
        const family = random.pick(["substitution", "variable", "indirect"] as const);
        const spellings =
          family === "substitution" ? SUBSTITUTION : family === "variable" ? VARIABLE : INDIRECT;
        return {
          family,
          mode: random.pick(MODES),
          operation: random.pick(OPERATIONS),
          spelling: random.integer(0, spellings.length - 1),
          chain: random.pick(CHAINS),
        };
      },
      property: ({ family, mode, operation, spelling, chain }) => {
        const spellings =
          family === "substitution" ? SUBSTITUTION : family === "variable" ? VARIABLE : INDIRECT;
        const build = spellings[spelling];
        if (build === undefined) throw new Error("spelling index out of range");
        const closer = chain.startsWith("if") ? "; fi" : chain.startsWith("for") ? "; done" : "";
        const tail = chain === "( " ? " )" : chain === "{ " ? "; }" : closer;
        const command = `${chain}${build(operation)}${tail}`;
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
        ]),
      }),
      property: ({ mode, command }) => {
        expect(effectOf(mode, command), command).not.toBe("deny:delivery-reserved");
      },
    });
  });
});

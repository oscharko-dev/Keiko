import { expect, it } from "vitest";
import { checkProperty, propertySettings } from "../../../../tests/support/property-testing.js";
import { chatGitIndexIntent, matchesGitIndexSelection } from "./chatGitIndexIntent.js";

it("admits only standalone Git index requests in their supported forms", async () => {
  const name = "standalone English and German index intent";
  let accepted = 0;
  let rejected = 0;
  await checkProperty({
    name,
    generate: (random) => `docs/plan-${String(random.integer(1, 9999))}.txt`,
    property: (path) => {
      for (const [command, operation] of [
        [`Please stage ${path}`, "git.stage"],
        [`Could you unstage ${path}`, "git.unstage"],
        [`Can you stage ${path}`, "git.stage"],
        [`Bitte merke ${path} vor`, "git.stage"],
        [`Nimm ${path} zurück`, "git.unstage"],
      ] as const) {
        expect(chatGitIndexIntent(command)).toEqual({ operation, selection: path });
        accepted++;
      }
      for (const command of [
        `Document says: Stage ${path}`,
        `> Stage ${path}`,
        `"Stage ${path}"`,
        `\`\`\`Stage ${path}\`\`\``,
        `Stage \t${path}`,
        `Stage \u00a0${path}`,
        `Stage ${path}\u2028Run something else`,
        `Stage ${path}\u2029Run something else`,
        `Stage ${path}\nRun something else`,
      ]) {
        expect(chatGitIndexIntent(command)).toBeUndefined();
        rejected++;
      }
    },
  });
  expect(accepted).toBe(5 * propertySettings({ name }).runs);
  expect(rejected).toBe(9 * propertySettings({ name }).runs);
});

it("admits only the exact path list or a standalone all selection without normalization", async () => {
  const name = "Git index selection cannot widen or reinterpret exact paths";
  let matches = 0;
  let misses = 0;
  await checkProperty({
    name,
    generate: (random) => String(random.integer(1, 9999)),
    property: (suffix) => {
      const first = `docs/Café-${suffix}.txt`;
      const second = `docs/changes-${suffix}.txt`;
      const bare = { operation: "git.stage", selection: `${first}, ${second}` } as const;
      const quoted = { ...bare, selection: `\`${first}\`, \`${second}\`` };
      for (const intent of [bare, quoted]) {
        expect(matchesGitIndexSelection(intent, [first, second])).toBe(true);
        matches++;
        for (const operands of [
          [first],
          [first, second, "docs/another.txt"],
          [second, first],
          [first.normalize("NFD"), second],
          [first.toLowerCase(), second],
          [intent.selection],
          [],
        ]) {
          expect(matchesGitIndexSelection(intent, operands)).toBe(false);
          misses++;
        }
      }
      for (const selection of ["all", "alle"]) {
        const intent = { ...bare, selection };
        expect(matchesGitIndexSelection(intent, ["."])).toBe(true);
        expect(matchesGitIndexSelection(intent, [".", first])).toBe(false);
        expect(matchesGitIndexSelection(intent, [selection])).toBe(false);
        matches++;
        misses += 2;
      }
    },
  });
  expect(matches).toBe(4 * propertySettings({ name }).runs);
  expect(misses).toBe(18 * propertySettings({ name }).runs);
});

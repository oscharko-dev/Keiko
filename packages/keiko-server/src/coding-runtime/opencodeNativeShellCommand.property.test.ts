import { describe, expect, it } from "vitest";

import { checkProperty, type Random } from "../../../../tests/support/property-testing.js";
import { judgedShellText } from "./opencodeNativeShellCommand.js";

/**
 * A "#" is a comment only where the shell starts a word. Glued to anything that belongs to a word,
 * an escaped metacharacter or a closing quote among them, what follows it runs and is judged.
 */
const WORD_PARTS = [
  "a",
  "-x",
  "\\(",
  "\\)",
  "\\<",
  "\\>",
  "\\;",
  "\\&",
  "\\|",
  "\\ ",
  "\\#",
  "''",
  '""',
  "'( '",
  '" ; "',
  '"\\" "',
  "\\\n",
] as const;
const BREAKS = [" ", "\t", "\n", ";", "&", "|", "(", ")", "<", ">"] as const;

function word(random: Random): string {
  let text = "a";
  for (let index = random.integer(0, 5); index > 0; index -= 1) text += random.pick(WORD_PARTS);
  return text;
}

describe("the judged text of a shell line", () => {
  it("keeps what follows a # inside a word", async () => {
    await checkProperty({
      name: "a # inside a word starts no comment",
      generate: (random) => `${word(random)} ${word(random)}`,
      property: (head) => {
        expect(judgedShellText(`${head}#>written`).endsWith("#>written")).toBe(true);
      },
    });
  });

  it("drops what follows a # that starts a word", async () => {
    await checkProperty({
      name: "a # at a word start is a comment",
      generate: (random) => `${word(random)}${random.pick(BREAKS)}`,
      property: (head) => {
        expect(judgedShellText(`${head}#>written`)).not.toContain("written");
      },
    });
  });
});

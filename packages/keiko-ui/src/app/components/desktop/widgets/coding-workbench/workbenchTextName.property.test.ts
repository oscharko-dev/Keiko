import { expect, it } from "vitest";
import { checkProperty } from "../../../../../../../../tests/support/property-testing";
import { attachedName, textNameOf } from "./workbenchTextName";

const ENDINGS = ["txt", "TXT", "pdf", "docx", "csv", "eml", "html", "md", "ts", "", " "];

it.each([
  ["report.pdf", false, "report.pdf.txt"],
  ["page.shtml", false, "page.shtml.txt"],
  ["page.xht", false, "page.xht.txt"],
  ["notes.md", true, "notes.md"],
  ["plan.txt", true, "plan.txt"],
  ["report.pdf.txt", true, "report.pdf.txt.txt"],
  ["report.pdf.txt.txt", true, "report.pdf.txt.txt.txt"],
])("sends %s (plain: %s) as %s and shows it by its own name", (name, plain, sent) => {
  expect(textNameOf(name, plain)).toBe(sent);
  expect(attachedName(sent)).toBe(name);
});

it("never shows a plain file by a name the person did not give it", async () => {
  await checkProperty({
    name: "a plain file's sent name reads back as its own",
    generate: (random) =>
      ["a", ...Array.from({ length: random.integer(0, 4) }, () => random.pick(ENDINGS))].join("."),
    property: (name) => {
      expect(attachedName(textNameOf(name, true))).toBe(name);
    },
  });
});

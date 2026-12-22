import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  describeAnswer,
  processQuery,
  startAnswer,
} from "../testing/release-lab/windows-host-facts.mjs";
import { holdScript, replacementFacts } from "../testing/release-lab/windows-file-identity.mjs";

const STAMP = "20261222084225.123456+000";
const list = (...rows) => `snapshot 1 ${rows.length}|${rows.join("|")}|done 1 ${rows.length}\r\n`;

describe("what Windows answers a program", () => {
  it("describes a complete process list without its ids and times", () => {
    const facts = describeAnswer(list(`7 1 ${STAMP}`, `90 7 ${STAMP}`), 90, 7);
    expect(facts).toMatchObject({ complete: true, counted: true, rows: 2, wrapped: false });
    expect(facts).toMatchObject({ listsItself: true, listsParent: true });
    expect(facts.shapes).toEqual({ "id id 9{14}.9{6}+9{3}": 2 });
    expect(JSON.stringify(facts)).not.toContain("20261222");
  });

  it.each([
    ["a wrapped line", list(`7 1 ${STAMP}`).replace("|7", "|\r\n7"), { wrapped: true }],
    [
      "a missing row",
      list(`7 1 ${STAMP}`).replace("snapshot 1 1", "snapshot 1 2"),
      { complete: false },
    ],
    ["a cut answer", "snapshot 1 1|7 1", { complete: false, counted: false }],
    ["a process without a time", list("7 1 "), { shapes: { "id id ": 1 } }],
  ])("shows %s", (_name, text, facts) => {
    expect(describeAnswer(text, 90, 7)).toMatchObject(facts);
  });

  it("asks one line and names a module for every command only in the second form", () => {
    for (const named of [false, true]) expect(processQuery(named).trim()).not.toContain("\n");
    expect(processQuery(false)).not.toContain("Microsoft.PowerShell");
    expect(processQuery(true)).not.toMatch(/(?<!\\)\b(?:Get-WmiObject|Write-Output)\b/u);
  });

  it("tells a program that never existed from one that ran", async () => {
    await expect(startAnswer("/keiko-lab-no-such-program")).resolves.toMatchObject({
      created: false,
      code: "ENOENT",
    });
  });

  it.each(["link-then-replace", "vacate-then-claim"])(
    "follows both files through %s by their id",
    async (order) => {
      const folder = mkdtempSync(join(tmpdir(), "keiko-file-identity-"));
      try {
        expect(await replacementFacts(folder, order, undefined)).toMatchObject({
          content: "new",
          newFileKeeps: { id: true },
          originalKeeps: { id: true },
          asideRemoved: undefined,
        });
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );

  it("ends at a refused open before it says that the file is held", () => {
    const steps = holdScript("file.txt", "ReadWrite").split("; ");
    expect(steps.slice(0, 3)).toEqual([
      "$ErrorActionPreference = 'Stop'",
      "$f = [IO.File]::Open('file.txt', 'Open', 'Read', 'ReadWrite')",
      "'held'",
    ]);
  });

  it("says that nothing was measured when no other program could hold the file", async () => {
    const folder = mkdtempSync(join(tmpdir(), "keiko-file-identity-"));
    try {
      const path = process.env.PATH;
      process.env.PATH = folder;
      try {
        await expect(replacementFacts(folder, "link-then-replace", "ReadWrite")).rejects.toThrow(
          "could not open the file",
        );
      } finally {
        process.env.PATH = path;
      }
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

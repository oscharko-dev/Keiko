import { execFileSync } from "node:child_process";
import { linkSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { localTemplates } from "./local-templates.js";

function inDirectory(test: (directory: string) => void): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-local-templates-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("keeps safe Markdown and records each malformed or unreadable local template", () => {
  inDirectory((directory) => {
    const a = join(directory, "a.md");
    const protectedText = "synthetic credential reflection";
    writeFileSync(a, "# Allowed");
    const linked = join(directory, "raw.txt");
    writeFileSync(linked, "# Extra link");
    linkSync(linked, join(directory, "hard-link.md"));
    writeFileSync(join(directory, "bad-utf8.md"), Buffer.from([0xc3, 0x28]));
    writeFileSync(join(directory, "large.md"), "x".repeat(128 * 1024 + 1));
    writeFileSync(join(directory, "protected.md"), protectedText);
    const refused = vi.fn();
    expect(
      localTemplates(
        directory,
        (text) => {
          if (text === protectedText) throw new Error("Synthetic credential floor");
        },
        refused,
      ),
    ).toEqual([
      {
        name: "a.md",
        markdown: "# Allowed",
        digest: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown,
      },
      { name: "bad-utf8.md" },
      { name: "hard-link.md" },
      { name: "large.md" },
      { name: "protected.md" },
    ]);
    expect(refused).toHaveBeenCalledTimes(4);
  });
});

it.skipIf(process.platform === "win32")(
  "refuses a symlink and a FIFO without reading either",
  () => {
    inDirectory((directory) => {
      const target = join(directory, "target.txt");
      writeFileSync(target, "# Contents outside the template");
      symlinkSync(target, join(directory, "link.md"));
      execFileSync("mkfifo", [join(directory, "pipe.md")]);
      const protect = vi.fn();
      const refused = vi.fn();
      expect(localTemplates(directory, protect, refused)).toEqual([
        { name: "link.md" },
        { name: "pipe.md" },
      ]);
      expect(protect).not.toHaveBeenCalled();
      expect(refused).toHaveBeenCalledTimes(2);
    });
  },
);

it.each([
  [129, "md", /128 connector templates/u],
  [1025, "txt", /1,024 entries/u],
] as const)(
  "refuses an over-limit template directory with %s entries",
  (count, extension, reason) => {
    inDirectory((directory) => {
      for (let index = 0; index < count; index += 1)
        writeFileSync(join(directory, `fixture-${String(index)}.${extension}`), "");
      const protect = vi.fn();
      expect(() => localTemplates(directory, protect, vi.fn())).toThrow(reason);
      expect(protect).not.toHaveBeenCalled();
    });
  },
);

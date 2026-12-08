import { describe, expect, it } from "vitest";
import {
  createCloneProgressReader,
  parseCloneProgress,
  type CloneProgress,
} from "./gitCloneProgress.js";

function collect(chunks: readonly string[]): CloneProgress[] {
  const seen: CloneProgress[] = [];
  const read = createCloneProgressReader((progress) => seen.push(progress));
  for (const chunk of chunks) read(chunk);
  return seen;
}

describe("clone progress", () => {
  it.each([
    ["Receiving objects:  45% (450/1000), 1.2 MiB | 2.3 MiB/s", "receiving", 45],
    ["remote: Counting objects: 50% (5/10)", "preparing", 50],
    ["Resolving deltas: 100% (9/9), done.", "resolving", 100],
    ["Updating files:  12% (3/25)", "checkout", 12],
  ] as const)("reads %s", (line, phase, percent) => {
    expect(parseCloneProgress(line)).toEqual({ phase, percent });
  });

  it.each([
    "",
    "Cloning into 'x'...",
    "fatal: repository 'https://h/o/r.git' not found",
    "Receiving objects: 4x%",
  ])("ignores %j and never carries its text", (line) => {
    expect(parseCloneProgress(line)).toBeUndefined();
  });

  it("clamps an impossible percentage", () => {
    expect(parseCloneProgress("Receiving objects: 999% (1/1)")?.percent).toBe(100);
  });

  it("reports each change once across carriage-return updates and split chunks", () => {
    expect(
      collect([
        "Receiving objects:  10% (1/10)\rReceiving objects:  10% (1/10)\rReceiving obj",
        "ects:  20% (2/10)\r",
        "Resolving deltas: 0% (0/3)\n",
      ]),
    ).toEqual([
      { phase: "receiving", percent: 10 },
      { phase: "receiving", percent: 20 },
      { phase: "resolving", percent: 0 },
    ]);
  });

  it("bounds an unterminated tail", () => {
    expect(collect(["x".repeat(100_000)])).toEqual([]);
  });
});

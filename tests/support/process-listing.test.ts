import { describe, expect, it } from "vitest";

import { parseProcessListing } from "./process-listing.js";

describe("parseProcessListing", () => {
  it.each([
    ["ps", "\n"],
    ["PowerShell", "\r\n"],
  ])("reads each line of a %s listing", (_, end) => {
    const listing = ["  12  1 node idle.js   MARK", "40 12 ", "header", ""].join(end);

    expect(parseProcessListing(listing)).toEqual([
      { pid: 12, ppid: 1, command: "node idle.js   MARK" },
      { pid: 40, ppid: 12, command: "" },
    ]);
  });

  it.each([
    "",
    "40 node",
    "40 parent node",
    "40 -12 node",
    "-40 12 node",
    "9007199254740993 12 node",
    "40 9007199254740993 node",
  ])("rejects lines with missing or unusable process identifiers (%j)", (line) => {
    expect(parseProcessListing(line)).toEqual([]);
  });
});

import { describe, expect, it } from "vitest";

import { changedUiTimingFailures } from "../lib/changed-ui-timing.mjs";

const failures = (source) => changedUiTimingFailures(["a.test.tsx"], () => source);

describe("changed UI timing check", () => {
  it("ignores a lint directive for a rule of another plugin", () => {
    const source = "// eslint-disable-next-line jsx-a11y/alt-text\nconst picture = <img />;\n";
    expect(failures(source)).toEqual([]);
  });

  it("still reports a file it cannot parse", () => {
    expect(failures("const = ;")).toHaveLength(1);
  });
});

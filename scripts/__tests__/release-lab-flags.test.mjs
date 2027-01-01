import { expect, it } from "vitest";
import { flagValue } from "../testing/release-lab/flag-value.mjs";
import { parseArgs } from "../testing/release-lab/prepare-artifact.mjs";
import { splitArgs } from "../testing/release-lab/run.mjs";

it.each([[[]], [[""]], [["--next"]]])(
  "rejects a missing option value in both commands: %j",
  (values) => {
    expect(() => flagValue(["--out", ...values], 1, "--out")).toThrow("--out needs a value");
    expect(() => splitArgs(["--grep", ...values])).toThrow("--grep needs a value");
    expect(() => parseArgs(["--from", "npm", ...values])).toThrow("--from npm needs a value");
  },
);

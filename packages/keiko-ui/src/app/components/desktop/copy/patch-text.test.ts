import { describe, expect, it } from "vitest";
import { parseUnifiedDiff } from "../widgets/cards/shared/diffParser";
import { fileDiff } from "./patch-text";

describe("fileDiff", () => {
  it.each([
    ["added", "@@ -0,0 +1 @@\n+a", ["new file mode 100644", "--- /dev/null", "+++ b/x.ts"]],
    ["removed", "@@ -1 +0,0 @@\n-a", ["deleted file mode 100644", "--- a/x.ts", "+++ /dev/null"]],
    ["modified", "@@ -1 +1 @@\n-a\n+b", ["--- a/x.ts", "+++ b/x.ts"]],
    [undefined, "@@ -1 +1 @@\n-a\n+b", ["--- a/x.ts", "+++ b/x.ts"]],
  ])("gives the hunks of a file that was %s the header a patch needs", (status, hunks, header) => {
    const diff = fileDiff("x.ts", hunks, status);
    expect(diff).toBe(["diff --git a/x.ts b/x.ts", ...header, hunks].join("\n"));
    expect(parseUnifiedDiff(diff).files.map(({ path }) => path)).toEqual(["x.ts"]);
  });
});

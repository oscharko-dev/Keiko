import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { isDenied } from "@oscharko-dev/keiko-workspace";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("..", import.meta.url));

// Tracked names that are meant to stay unreadable for a run: they are configuration, not sources.
const MEANT_TO_BE_DENIED = [".claude/agents/design-system.md", ".npmrc"];

describe("Keiko's own repository under its deny patterns", () => {
  it("tracks no source file a run cannot read, so it can be checked in the Workbench", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    const denied = tracked.split("\0").filter((path) => path !== "" && isDenied(path));
    expect([...denied].sort((a, b) => a.localeCompare(b))).toEqual(MEANT_TO_BE_DENIED);
  });
});

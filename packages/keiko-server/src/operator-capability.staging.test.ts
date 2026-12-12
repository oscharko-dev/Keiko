// #4673: the capability is staged under its own name pattern, which every subprocess profile
// denies, so its token is never readable under an unmatched name before the rename.
import { describe, expect, it, vi } from "vitest";
import { LOCAL_AUTHORITY_PATH_DENY_PATTERNS } from "@oscharko-dev/keiko-contracts/sensitive-path-patterns";
import {
  isOperatorCapabilityStagingFileName,
  isOperatorCapabilityStagingDirectoryName,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { basename, dirname } from "node:path";
import { createOperatorCapability } from "./operator-capability.js";
import { privateJsonStagingStem, savePrivateJson } from "./private-json.js";

vi.mock("./private-json.js", async (importActual) => ({
  ...(await importActual<typeof import("./private-json.js")>()),
  savePrivateJson: vi.fn(),
}));

function globMatches(pattern: string, name: string): boolean {
  const source = pattern
    .split("*")
    .map((part) => part.replaceAll(/[.+?^${}()|[\]\\]/gu, "\\$&"))
    .join("[^/]*");
  return new RegExp(`^${source}$`, "u").test(name);
}

describe("operator capability staging (#4673)", () => {
  it("stages the file under a name every subprocess profile denies", () => {
    createOperatorCapability("/state", 41_234).publish();

    const tempName = vi.mocked(savePrivateJson).mock.calls[0]?.[2];
    expect(tempName).toBeDefined();
    const stagedPath = tempName?.(privateJsonStagingStem()) ?? "";
    // In this publication's own owner-only staging directory, whose protection the file inherits.
    expect(isOperatorCapabilityStagingDirectoryName(dirname(stagedPath))).toBe(true);
    const staged = basename(stagedPath);
    expect(staged).not.toBe("operator-capability-41234.json");
    expect(LOCAL_AUTHORITY_PATH_DENY_PATTERNS.some((pattern) => globMatches(pattern, staged))).toBe(
      true,
    );
    // Repair and uninstall recognize a staging file an interrupted publication left behind.
    expect(isOperatorCapabilityStagingFileName(staged)).toBe(true);
  });
});

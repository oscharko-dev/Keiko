// #4358: the launcher's root policy acts on the Windows local-volume verdict at setup and launch.
// It asks Windows every time and can never reach the pass a passive read may remember.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SecurityLogEvent } from "@oscharko-dev/keiko-security";

const volumeCheck = vi.hoisted(() => ({ calls: [] as string[] }));
vi.mock("@oscharko-dev/keiko-security/windows-local-volume", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-security/windows-local-volume")>();
  return {
    ...actual,
    assertWindowsLocalVolume: (
      _path: string,
      options?: Parameters<typeof actual.assertWindowsLocalVolume>[1],
    ): void => {
      volumeCheck.calls.push("enforcing");
      options?.securityLogSink?.write({
        category: "diagnostic",
        level: "info",
        op: "security.windows-program.run",
        durationMs: 2000,
        extra: { program: "local-volume", outcome: "completed", languageMode: "full" },
      });
    },
    assertWindowsLocalVolumeForPassiveRead: (): void => {
      volumeCheck.calls.push("passive-read");
    },
  };
});

import { assertManagedRootAllowed } from "./portable-root-policy.js";

afterEach(() => {
  volumeCheck.calls.length = 0;
});

describe("the launcher's root policy and the local-volume check", () => {
  it("asks Windows on every call and never for a remembered pass", () => {
    // A user-local root that exists on no test host: the policy's earlier rules accept it without
    // touching the file system, so the volume check is reached.
    const managed = "/Users/keiko/AppData/Local/Programs/Keiko";
    const state = "/Users/keiko/.keiko";
    const events: SecurityLogEvent[] = [];
    const sink = { write: (event: SecurityLogEvent): void => void events.push(event) };
    const attempt = (): void => {
      try {
        assertManagedRootAllowed(managed, state, "windows-x64", sink);
      } catch {
        // later rules of the policy may refuse this synthetic root; the volume check ran before them
      }
    };
    attempt();
    attempt();
    expect(volumeCheck.calls).toEqual(["enforcing", "enforcing"]);
    expect(events.filter(({ op }) => op === "security.windows-local-volume.refused")).toEqual([]);
    expect(events.some(({ op }) => op === "security.windows-program.run")).toBe(true);
  });
});

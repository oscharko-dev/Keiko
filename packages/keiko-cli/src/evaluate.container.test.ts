import { expect, it, vi } from "vitest";
import { createInMemoryEvidenceStore } from "@oscharko-dev/keiko-evidence";
import type { VerificationReport } from "@oscharko-dev/keiko-contracts";
import type { VerificationDeps } from "@oscharko-dev/keiko-verification";
import { runEvaluateCli } from "./evaluate.js";

vi.mock("@oscharko-dev/keiko-verification", async (original) => {
  const real = await original<typeof import("@oscharko-dev/keiko-verification")>();
  return {
    ...real,
    runVerification: (_plan: unknown, deps: VerificationDeps): Promise<VerificationReport> => {
      deps.onContainerEnginePassedOver?.("docker");
      deps.onContainerEnginePassedOver?.("docker");
      return Promise.resolve({
        workspaceRoot: "/fixture",
        overallStatus: "failed",
        durationMs: 0,
        results: [],
        startedAtMs: 0,
        counts: {
          passed: 0,
          failed: 1,
          skipped: 0,
          denied: 0,
          "timed-out": 0,
          cancelled: 0,
          "resource-exceeded": 0,
        },
      });
    },
  };
});

it("names an unresponsive Docker once on stderr while keeping the failed result machine-readable", async () => {
  const out = vi.fn();
  const err = vi.fn();
  const exit = await runEvaluateCli(
    ["--fixture", "unit-tests/happy-path", "--json"],
    { out, err },
    {},
    { runner: { store: createInMemoryEvidenceStore() } },
  );
  expect(err.mock.calls.filter(([line]) => String(line).includes("Docker"))).toHaveLength(1);
  expect(err).toHaveBeenCalledWith(expect.stringContaining("does not answer"));
  expect(exit).toBe(1);
  expect(JSON.parse(out.mock.calls[0]?.[0] as string)).toMatchObject({ mode: "offline" });
}, 30000);

import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evidenceArtifactPath } from "../e2e/support/evidence.js";

vi.mock("node:fs", () => ({ mkdirSync: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("evidenceArtifactPath", () => {
  it.each(["docs/design-system/shot.png", "docs\\design-system\\shot.png"])(
    "redirects %s out of the tracked tree without its docs folder",
    (tracked) => {
      vi.stubEnv("KEIKO_WRITE_TRACKED_EVIDENCE", "0");

      expect(evidenceArtifactPath(tracked)).toBe(
        join("test-results", "e2e-evidence", tracked.slice("docs/".length)),
      );
    },
  );
});

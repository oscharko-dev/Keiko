import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nullSecurityLogSink } from "@oscharko-dev/keiko-security";
import { protectWindowsOwnerPrivateFile } from "@oscharko-dev/keiko-security/windows-owner-private";
import { expect, it, vi } from "vitest";
import {
  check,
  failureCode,
  settleCaseCleanup,
  withCaseCleanup,
} from "../../../../scripts/testing/release-lab/desktop/proof.mjs";
import { runCases } from "../../../../scripts/testing/release-lab/qualification/dispatch.mjs";
import {
  privateFailureCapture,
  requireFreshReceipt,
} from "../../../../scripts/testing/release-lab/qualification/installed.mjs";

const caseSecret = "synthetic private primary case detail";
const cleanupSecret = "synthetic private shutdown detail";

interface BrowserFixture {
  readonly page: { goto(): Promise<void> };
  readonly context: { on(): void };
  stop(): Promise<never>;
}

interface ModelFixture {
  readonly modelId: string;
  readonly configPath: string;
  stop(): Promise<never>;
}

function failCase(code: string): Promise<void> {
  return Promise.resolve().then(() => {
    check(false, code, { cause: new Error(caseSecret) });
  });
}

// Mock only the owned browser and model resources. The real dispatcher, wrappers and
// private sidecar still observe the two failures, without launching a browser or model.
vi.mock("../../../../scripts/testing/release-lab/desktop/installed-desktop.mjs", () => ({
  startInstalledDesktop: (): Promise<BrowserFixture> =>
    Promise.resolve({
      page: { goto: () => failCase("deactivation-primary") },
      context: { on: vi.fn() },
      stop: () => Promise.reject(new Error("desktop shutdown failed " + cleanupSecret)),
    }),
}));

vi.mock("../../../../scripts/testing/release-lab/models/mock-barrier.mjs", () => ({
  mockBarrier: (): Promise<ModelFixture> =>
    Promise.resolve({
      modelId: "mock-model",
      configPath: "mock-config",
      stop: () => Promise.reject(new Error("model barrier shutdown failed " + cleanupSecret)),
    }),
}));

vi.mock("../../../../scripts/testing/release-lab/desktop/boot.mjs", () => ({
  recoverBoot: (): Promise<void> => failCase("desktop-primary"),
}));

vi.mock("../../../../scripts/testing/release-lab/editor/recovery.mjs", () => ({
  recover: (): Promise<void> => failCase("editor-primary"),
}));

function expectedDiagnostic(code: string, modelBarrier: boolean): object {
  const browserCleanup = {
    cause: { message: code, cause: { message: "[REDACTED]" } },
    errors: [{ message: "desktop shutdown failed [REDACTED]" }],
  };
  if (!modelBarrier) return browserCleanup;
  return {
    cause: browserCleanup,
    errors: [{ message: "model barrier shutdown failed [REDACTED]" }],
  };
}

it("keeps synchronous and asynchronous cleanup failures in invocation order", async () => {
  const syncFailure = new Error("browser close failed");
  const asyncFailure = new Error("provider stop failed");
  const closeBrowser = (): never => {
    throw syncFailure;
  };
  const stopProvider = (): Promise<never> => Promise.reject(asyncFailure);
  const outcome = withCaseCleanup(failCase("fixture-primary"), () =>
    settleCaseCleanup([closeBrowser, stopProvider], "fixture-stop", "Fixture shutdown failed"),
  );
  await expect(outcome).rejects.toMatchObject({
    errors: [
      {
        message: "fixture-stop",
        cause: { message: "Fixture shutdown failed", errors: [syncFailure, asyncFailure] },
      },
    ],
  });
  await expect(outcome.catch(failureCode)).resolves.toBe("fixture-primary");
});

it("keeps installed-driver failures as the public verdict when their owners also fail cleanup", async () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-case-cleanup-"));
  const destination = join(root, "receipt.json");
  const capture = privateFailureCapture([caseSecret, cleanupSecret]);
  const cases = [
    ["LAB-0148", "desktop-primary"],
    ["LAB-0046", "editor-primary"],
    ["LAB-0110", "deactivation-primary"],
  ] as const;
  try {
    if (process.platform === "win32") {
      protectWindowsOwnerPrivateFile(root, { securityLogSink: nullSecurityLogSink() });
    }
    const report = await capture.run(() =>
      runCases(
        cases.map(([id]) => id),
        { recordFailure: capture.record },
      ),
    );
    expect(report.passed).toBe(false);
    for (const [id, code] of cases) {
      const observed = report.rows.filter((row) => row.id === id);
      expect(observed.map((row) => row.failureCode)).toEqual([code, code]);
    }
    expect(JSON.stringify(report)).not.toContain("shutdown failed");
    expect(capture.write(destination)).toBe("written");
    const sidecar = readFileSync(destination + ".errors.json", "utf8");
    expect(JSON.parse(sidecar)).toMatchObject({
      failures: cases.flatMap(([id, code]) =>
        ["light", "dark"].map((theme) => ({
          id,
          theme,
          error: expectedDiagnostic(code, id === "LAB-0110"),
        })),
      ),
    });
    expect(sidecar).not.toContain(caseSecret);
    expect(sidecar).not.toContain(cleanupSecret);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("refuses an occupied receipt destination before any case runs", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-receipt-destination-"));
  const path = join(root, "receipt.json");
  const refusal = "receipt destination unavailable";
  try {
    expect(() => {
      requireFreshReceipt(path);
    }).not.toThrow();
    writeFileSync(path, "");
    expect(() => {
      requireFreshReceipt(path);
    }).toThrow(refusal);
    expect(() => {
      requireFreshReceipt(join(path, "nested.json"));
    }).toThrow(refusal);
    if (process.platform !== "win32") {
      const dangling = join(root, "dangling.json");
      symlinkSync(join(root, "absent.json"), dangling);
      expect(() => {
        requireFreshReceipt(dangling);
      }).toThrow(refusal);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

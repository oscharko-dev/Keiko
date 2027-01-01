import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { makeCapturedIo } from "./test-support/cli-io.js";
import { NODE_VERIFY_HOST, runVerifyCli } from "./verify.js";

const loadServer = vi.hoisted(() =>
  vi.fn(() =>
    Promise.reject(
      Object.assign(new Error("synthetic private loader detail"), {
        code: "ERR_MODULE_NOT_FOUND",
      }),
    ),
  ),
);

vi.mock("./lazy-modules.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./lazy-modules.js")>()),
  loadServer,
}));

let dir: string;
let stateDir: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-damaged-verify-")));
  stateDir = join(dir, ".keiko");
  vi.stubEnv("KEIKO_STATE_DIR", stateDir);
  loadServer.mockClear();
  writeFileSync(
    join(dir, "package.json"),
    '{"name":"example","scripts":{"test":"node --version"}}',
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

it("reports an unloadable Windows verification server as not checked and logs the refusal", async () => {
  const io = makeCapturedIo();
  await expect(
    runVerifyCli(["--dir", dir, "--only", "test"], io.io, {
      ...NODE_VERIFY_HOST,
      platform: "win32",
    }),
  ).resolves.toBe(3);
  expect(loadServer).toHaveBeenCalledOnce();
  expect(io.out()).toBe("");
  expect(io.err()).toContain("Not checked: Keiko's Windows verification support could not load.");
  expect(io.err()).not.toContain("synthetic private loader detail");
  const raw = readPersistedActivityLog(stateDir);
  const lines = persistedActivityLogLines(raw, "cli.verify.not-verified");
  expect(lines).toHaveLength(1);
  const evidence = expectActivityLogProof("cli.verify.not-verified.emitted-line", lines[0] ?? "");
  expect(evidence).toMatchObject({
    errorKind: "unavailable",
    notVerifiedStage: "scope-failed",
    deniedCount: 0,
  });
  expect(evidence.correlationId).toMatch(/^[a-f0-9-]{36}$/u);
  expect(JSON.stringify(evidence)).not.toContain("synthetic private loader detail");
});

it("retains the verification refusal when the Activity Log sink cannot be opened", async () => {
  const io = makeCapturedIo();
  const activityLog = vi.fn(() => Promise.reject(new Error("synthetic private sink failure")));
  await expect(
    runVerifyCli(["--dir", dir, "--only", "test"], io.io, {
      ...NODE_VERIFY_HOST,
      platform: "win32",
      activityLog,
    }),
  ).resolves.toBe(3);
  expect(activityLog).toHaveBeenCalledOnce();
  expect(io.out()).toBe("");
  expect(io.err()).toContain("Not checked:");
  expect(io.err()).not.toContain("synthetic private");
});

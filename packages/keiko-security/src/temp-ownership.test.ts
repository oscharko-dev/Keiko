import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as scope from "./process-scope.js";
vi.mock("./process-scope.js", async (original) => ({
  ...(await original<typeof import("./process-scope.js")>()),
}));
import * as temp from "./temp-ownership.js";

let parent: string;
let state: string;
beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), "scratch-test-"));
  vi.stubEnv("TMPDIR", parent);
  vi.stubEnv("TEMP", parent);
  state = join(parent, "state");
  mkdirSync(state, { mode: 0o700 });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(parent, { recursive: true, force: true });
});

it("recovers a crashed instance at startup and keeps a concurrent instance, update and lookalike", () => {
  const pid = vi.spyOn(scope, "currentProcessId").mockReturnValue(123);
  vi.spyOn(scope, "processLiveness").mockImplementation((owner) =>
    owner === 123 ? "dead" : "alive",
  );
  temp.startTempRecovery(state);
  const old = temp.makeTempDirectory("keiko-home-");
  writeFileSync(join(old, "work"), "test");
  pid.mockReturnValue(456);
  const live = temp.makeTempDirectory("keiko-home-");
  const update = temp.makeTempDirectory("keiko-update-");
  const foreign = mkdtempSync(join(parent, "keiko-home-"));
  expect(temp.startTempRecovery(state).removed).toBe(1);
  expect([old, live, update, foreign].map((path) => existsSync(path))).toEqual([
    false,
    true,
    true,
    true,
  ]);
});

it("waits for the child even when its server is gone and retries after a refused probe", () => {
  vi.spyOn(scope, "currentProcessId").mockReturnValue(123);
  const probe = vi
    .spyOn(scope, "processLiveness")
    .mockImplementation((owner) => (owner === 123 ? "dead" : "alive"));
  temp.startTempRecovery(state);
  const home = temp.makeTempDirectory("keiko-home-");
  temp.lendTempDirectories([home])(456);
  expect(temp.startTempRecovery(state).retained).toBe(1);
  probe.mockReturnValue("unknown");
  expect(temp.startTempRecovery(state).retained).toBe(1);
  expect(existsSync(home)).toBe(true);
  probe.mockReturnValue("dead");
  expect(temp.startTempRecovery(state).removed).toBe(1);
  expect(existsSync(home)).toBe(false);
});

it("retains a pending handoff even if the owner died during spawn", () => {
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  temp.startTempRecovery(state);
  const home = temp.makeTempDirectory("keiko-lsp-home-");
  temp.lendTempDirectories([home]);
  expect(temp.startTempRecovery(state).removed).toBe(0);
  expect(existsSync(home)).toBe(true);
});

it("keeps a replacement directory and refuses a redirected root", () => {
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  temp.startTempRecovery(state);
  const swapped = temp.makeTempDirectory("keiko-home-");
  const redirected = temp.makeTempDirectory("keiko-home-");
  const other = mkdtempSync(join(parent, "other-"));
  writeFileSync(join(other, "keep"), "foreign");
  renameSync(swapped, swapped + ".original");
  mkdirSync(swapped, { mode: 0o700 });
  rmSync(redirected, { recursive: true });
  symlinkSync(other, redirected, "junction");
  expect(temp.startTempRecovery(state).removed).toBe(0);
  expect([swapped, redirected, join(other, "keep")].every((path) => existsSync(path))).toBe(true);
});

it("leaves links' targets alone even inside an owned tree", () => {
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  temp.startTempRecovery(state);
  const folder = temp.makeTempDirectory("keiko-step-");
  const other = mkdtempSync(join(parent, "unrelated-"));
  writeFileSync(join(other, "keep"), "foreign");
  symlinkSync(other, join(folder, "link"), "junction");
  temp.startTempRecovery(state);
  expect(existsSync(join(other, "keep"))).toBe(true);
});

it("rejects a receipt edited to claim a different, dead PID", () => {
  vi.spyOn(scope, "currentProcessId").mockReturnValue(456);
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  temp.startTempRecovery(state);
  const folder = temp.makeTempDirectory("keiko-update-");
  const journal = join(state, ".keiko-temp-owners-v1");
  const [name] = readdirSync(journal);
  if (!name) throw new Error("Missing receipt");
  renameSync(join(journal, name), join(journal, name.replace(/456$/u, "123")));
  expect(temp.startTempRecovery(state).removed).toBe(0);
  expect(existsSync(folder)).toBe(true);
});

it("rolls back before returning if preparation fails", () => {
  temp.startTempRecovery(state);
  expect(() =>
    temp.prepareTempDirectory("keiko-debug-root-", (path) => {
      mkdirSync(join(path, "partial"));
      throw new Error("session failure");
    }),
  ).toThrow("session failure");
  expect(readdirSync(parent)).toEqual(["state"]);
});

it("recovers after a real forced exit with no cleanup callback", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {startTempRecovery,makeTempDirectory} from "${new URL("../dist/temp-ownership.js", import.meta.url).href}";
    import {writeSync} from "node:fs";
    startTempRecovery(process.argv[1]);
    writeSync(1,makeTempDirectory("keiko-home-"));
    process.kill(process.pid,"SIGKILL");
  `,
      state,
    ],
    { encoding: "utf8" },
  );
  const folder = result.stdout;
  expect(folder).toMatch(/keiko-home-[A-Za-z0-9]{6}$/u);
  expect(existsSync(folder)).toBe(true);
  expect(temp.startTempRecovery(state).removed).toBe(1);
  expect(existsSync(folder)).toBe(false);
});

it("never endorses a swapped-in directory during spawn", () => {
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  temp.startTempRecovery(state);
  const path = temp.makeTempDirectory("keiko-home-");
  const child = temp.lendTempDirectories([path]);
  renameSync(path, path + ".replaced");
  mkdirSync(path, { mode: 0o700 });
  child(123);
  expect(temp.startTempRecovery(state).removed).toBe(0);
  expect(existsSync(path)).toBe(true);
});

it("checks the physical parent again when TEMP is redirected", () => {
  const rival = mkdtempSync(join(parent, "other-temp-"));
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  temp.startTempRecovery(state);
  const old = temp.makeTempDirectory("keiko-home-");
  vi.stubEnv("TEMP", rival);
  vi.stubEnv("TMPDIR", rival);
  expect(temp.startTempRecovery(state).removed).toBe(0);
  expect(existsSync(old)).toBe(true);
});

it("recovers a Windows copy after its owning process exits and spares its lookalike", () => {
  vi.spyOn(scope, "processLiveness").mockReturnValue("dead");
  temp.startTempRecovery(state);
  const old = temp.makeTempDirectory("keiko-step-npm-321-");
  const other = join(parent, "keiko-step-npm-321-AAAAAA");
  mkdirSync(other, { mode: 0o700 });
  expect(temp.sweepNpmCopies(parent).removed).toBe(1);
  expect(existsSync(other)).toBe(true);
  expect(existsSync(old)).toBe(false);
});

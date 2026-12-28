import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Buffer } from "node:buffer";
import { mkdtempSync, readFileSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { stage } from "../testing/windows-run-choice/pack.mjs";
import { assertIdentity } from "../testing/windows-run-choice/run.mjs";

const lab = vi.hoisted(() => ({
  cleanup: vi.fn(),
  chosen: vi.fn(),
  fetch: vi.fn(),
  install: vi.fn(),
  match: vi.fn(),
}));
vi.mock("../installable-package-smoke.mjs", () => ({ packRoot: () => ({ cleanup: lab.cleanup }) }));
vi.mock("../testing/qualify-opencode-windows-candidate.mjs", () => ({
  readWindowsCandidateSource: lab.fetch,
}));
vi.mock("../testing/qualify-coding-workbench-customer-shape.mjs", () => ({
  installCandidateWithNpm: lab.install,
  assertUniqueRuntimeLookup: lab.match,
  createRepository: vi.fn(),
}));
vi.mock("../testing/windows-run-choice/fixture.mjs", () => ({ seed: vi.fn() }));
vi.mock("../testing/windows-run-choice/browser.mjs", () => ({ product: vi.fn(), notice: vi.fn() }));
vi.mock("../testing/windows-run-choice/journey.mjs", () => ({ journey: vi.fn(), task: vi.fn() }));
vi.mock("../lib/customer-shape-evidence.mjs", async (importOriginal) => ({
  ...(await importOriginal()),
  npmRuntimeCandidateIdentity: lab.chosen,
}));

const runtime = "@oscharko-dev/keiko-coding-runtime-win32-x64";
const artifact =
  "node_modules/@oscharko-dev/keiko/node_modules/@oscharko-dev/keiko-server/dist/coding-runtime/productionOpenCodeBackend.js";
const gate = readFileSync("packages/keiko-server/dist/coding-runtime/productionOpenCodeBackend.js");
let folder;
function put(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    Buffer.isBuffer(data) || typeof data === "string" ? data : JSON.stringify(data),
  );
}
function source(version, name = runtime) {
  const packageDir = join(folder, "reviewed");
  put(join(packageDir, "package.json"), { name, version });
  lab.fetch.mockReturnValue({ packageDir });
}
function simulateInstall(project, _archive, identity) {
  put(join(project, artifact), gate);
  put(join(project, "node_modules", runtime, "package.json"), identity);
  put(
    join(project, "node_modules", runtime, "runtime/native/keiko-runtime-supervisor.exe"),
    "synthetic reviewed file",
  );
  return "b".repeat(64);
}
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "choice-build-"));
  vi.stubEnv("KEIKO_SMOKE_PACK_IGNORE_SCRIPTS", undefined);
  lab.chosen.mockReturnValue({ name: runtime, version: "1.1.12" });
  lab.install.mockImplementation(simulateInstall);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

it("rejects a stale installed server and cleans up the archive", () => {
  lab.install.mockImplementation((project, archive, identity) => {
    const digest = simulateInstall(project, archive, identity);
    put(join(project, artifact), "RemoteSigned");
    return digest;
  });
  expect(() => stage(join(folder, "stale"))).toThrow("installed backend");
  expect(lab.cleanup).toHaveBeenCalledOnce();
  expect(lab.fetch).not.toHaveBeenCalled();
});
it("keeps the approved runtime in place and refuses a different source", () => {
  lab.fetch.mockImplementation(([, packageDir]) => ({ packageDir }));
  expect(stage(join(folder, "pin")).runtime.version).toBe("1.1.12");
  expect(lab.match).toHaveBeenCalledOnce();
  source("1.1.12");
  expect(() => stage(join(folder, "wrong"))).toThrow("selection mismatch");
});
it("refuses a wrong runtime extracted under the expected directory", () => {
  lab.fetch.mockImplementation(([, packageDir]) => {
    put(join(packageDir, "package.json"), { name: runtime, version: "1.1.11" });
    return { packageDir };
  });
  expect(() => stage(join(folder, "old"))).toThrow("installed pin mismatch");
});
it("does not claim a native Windows run from the portable packaging rehearsal", () => {
  const record = stage(join(folder, "portable"), { portable: true });
  expect(lab.fetch).not.toHaveBeenCalled();
  expect(record.runtime.name).toBe(runtime);
});
it("rejects an incorrect installed pin and a malformed product digest", () => {
  const record = {
    packed: true,
    pin: "1.1.12",
    digest: "a".repeat(64),
    backend: "b".repeat(64),
    runtime: { sha256: "c".repeat(64), version: "1.1.12", opencodeVersion: "2.6.7" },
  };
  const wrongEngine = { ...record.runtime, opencodeVersion: "unexpected" };
  expect(() => assertIdentity({ ...record, runtime: wrongEngine })).toThrow("runtime");
  expect(() => assertIdentity(record)).not.toThrow();
  expect(() => assertIdentity({ ...record, pin: "1.1.11" })).toThrow("runtime");
  expect(() => assertIdentity({ ...record, digest: "fake" })).toThrow("packed");
});

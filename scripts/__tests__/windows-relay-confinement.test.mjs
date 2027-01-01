import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  assertConfinedProbe,
  buildWmiProbe,
  stageRun,
  unconfinedProbe,
} from "../testing/test-windows-relay-confinement.mjs";

vi.mock("node:child_process", () => ({ execFileSync: vi.fn(), spawnSync: vi.fn() }));
vi.mock("../lib/windows-msvc.mjs", () => ({
  resolveWindowsRuntimeMsvcEnv: () => ({ PATH: "toolchain" }),
  windowsToolFromPath: (path, tool) => join(path, tool),
}));

const refused = { signal: "EPERM", query: "EPERM", line: "exit:0" };
const token = "keiko-canary-" + "a".repeat(32);

it.each(["denied", "redacted"])("requires an explicit WMI outcome (%s)", (status) => {
  expect(assertConfinedProbe(refused, `listening\r\ncanary-wmi=${status}\r\n`, token)).toBe(status);
});

it.each(["exit:1", "exit:null", "error:EACCES", "no-answer"])(
  "rejects an unavailable WMI probe (%s) even with inherited output",
  (line) => {
    expect(() => assertConfinedProbe({ ...refused, line }, "canary-wmi=denied\n", token)).toThrow();
  },
);

it.each([
  "",
  "canary-line=\n",
  "canary-wmi=den",
  "canary-wmi=denied-extra\n",
  "canary-wmi=denied\ncanary-wmi=redacted\n",
  "canary-wmi=unavailable\n",
  "canary-wmi=readable\n",
  "canary-token=another\ncanary-wmi=denied\n",
  `canary-wmi=${token}\n`,
  `${token}\ncanary-wmi=denied\n`,
])("rejects missing, ambiguous or readable WMI evidence %#", (output) => {
  expect(() => assertConfinedProbe(refused, output, token)).toThrow();
});

it.each(["signal", "query"])("still requires refusal of %s access", (right) => {
  expect(() =>
    assertConfinedProbe({ ...refused, [right]: "opened" }, "canary-wmi=denied\n", token),
  ).toThrow();
});

it("builds the native client in the private stage and rejects compiler failure", () => {
  const root = "private stage";
  vi.mocked(spawnSync).mockReturnValueOnce({ status: 0 }).mockReturnValueOnce({ status: 1 });
  buildWmiProbe(root);
  expect(spawnSync).toHaveBeenCalledWith(
    join("toolchain", "cl.exe"),
    expect.arrayContaining(["/MT", "/Fe:wmi-canary.exe", "wbemuuid.lib"]),
    { cwd: root, env: { PATH: "toolchain" }, stdio: "inherit" },
  );
  expect(() => buildWmiProbe(root)).toThrow(/compile/u);
});

it("stages the same probe beside the runtime and passes only the PID to the confined tree", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-relay-stage-"));
  const helper = join(root, "helper.exe");
  try {
    writeFileSync(helper, "supervisor");
    writeFileSync(join(root, "wmi-canary.exe"), "control bytes");
    const { frames } = stageRun(helper, root, 33401, 33402, { child: { pid: 123 }, token });
    const runtime = join(root, "runtime");
    expect(readFileSync(join(runtime, "wmi-canary.exe"), "utf8")).toBe("control bytes");
    expect(readFileSync(join(runtime, "runtime.js"), "utf8")).toContain("wmi-canary.exe");
    expect(frames.includes("KEIKO_RELAY_TEST_CANARY_PID")).toBe(true);
    expect(frames.includes("123\0")).toBe(true);
    expect(frames.includes(token)).toBe(false);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it("requires the same WMI probe to read the exact live canary outside confinement", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-canary-test-"));
  const canary = { child: { pid: 123 }, token };
  const ends = 'canary-ends={"signal":"opened","query":"opened","line":"exit:0"}';
  try {
    vi.mocked(execFileSync)
      .mockReturnValueOnce(`canary-token=${token}\ncanary-wmi=readable\n${ends}`)
      .mockReturnValueOnce(`canary-token=other\ncanary-wmi=readable\n${ends}`)
      .mockReturnValueOnce(`canary-token=${token}\ncanary-wmi=denied\n${ends}`)
      .mockReturnValueOnce("");
    unconfinedProbe(root, canary);
    expect(() => unconfinedProbe(root, canary)).toThrow(/live canary/u);
    expect(() => unconfinedProbe(root, canary)).toThrow();
    expect(() => unconfinedProbe(root, canary)).toThrow();
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

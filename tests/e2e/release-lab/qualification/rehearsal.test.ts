import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  copyVerifiedCapture,
  scratch,
} from "../../../../scripts/testing/release-lab/qualification/installed.mjs";
import {
  critical,
  distinguish,
  judgment,
  runGate,
} from "../../../../scripts/testing/release-lab/qualification/rehearsal.mjs";

const register = JSON.parse(readFileSync("docs/qa/instruments/register.json", "utf8")) as {
  instruments: { id: string; releaseCritical: boolean }[];
};

it("runs the qualification inside scratch and removes the scratch on both outcomes", async () => {
  const root = await scratch((temporary) => {
    expect(existsSync(temporary)).toBe(true);
    writeFileSync(join(temporary, "witness"), "started\n", { flag: "wx" });
    return temporary;
  });
  expect(existsSync(root)).toBe(false);
  let rejected = "";
  await expect(
    scratch((temporary) => {
      rejected = temporary;
      throw new Error("fixture-failed");
    }),
  ).rejects.toThrow("fixture-failed");
  expect(existsSync(rejected)).toBe(false);
});

it("retains the approved bytes independently of a later capture edit", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-capture-custody-"));
  try {
    const file = join(root, "capture");
    const saved = join(root, "approved");
    const refused = join(root, "refused");
    const approved = "release-1\n";
    const sha256 = createHash("sha256").update(approved).digest("hex");
    const input = { file, sha256, size: Buffer.byteLength(approved) };
    const options = { maximum: 1024, code: "fixture-digest" };
    writeFileSync(file, approved);
    expect(copyVerifiedCapture(input, saved, options)).toEqual({ file: saved, size: input.size });
    const tarball = join(root, "approved-tarball");
    const sha512 = createHash("sha512").update(approved).digest("hex");
    expect(copyVerifiedCapture({ file, sha512 }, tarball, options).file).toBe(tarball);
    writeFileSync(file, "release-2\n");
    expect(readFileSync(saved, "utf8")).toBe(approved);
    expect(readFileSync(tarball, "utf8")).toBe(approved);
    expect(() => copyVerifiedCapture(input, refused, options)).toThrow("fixture-digest");
    expect(() => copyVerifiedCapture({ file, sha512 }, refused, options)).toThrow("fixture-digest");
    expect(existsSync(refused)).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("LAB-0081 keeps a successful automated run separate from instrument verification", async () => {
  const entries = critical(register);
  expect(entries).toHaveLength(4);
  for (const entry of entries) {
    await distinguish(entry);
    const recent = {
      ...entry,
      status: "released",
      verification: { lastVerified: "2026-02-28", intervalDays: 1 },
    };
    const day = "2026-03-01";
    expect(judgment(recent, true, day).passed).toBe(true);
    for (const status of ["provisional", "blocked"]) {
      expect(judgment({ ...recent, status }, true, day)).toMatchObject({
        automated: true,
        current: false,
        passed: false,
      });
    }
    expect(judgment(recent, true, "2026-02-27").passed).toBe(false);
    expect(judgment(recent, true, "2026-03-02").passed).toBe(false);
    expect(judgment(recent, false, day).passed).toBe(false);
  }
});
it("withholds the verdict if any release-critical instrument disappears", () => {
  const selected = register.instruments.filter((entry) => entry.releaseCritical);
  for (const dropped of selected)
    expect(() =>
      critical({
        ...register,
        instruments: register.instruments.filter((item) => item !== dropped),
      }),
    ).toThrow();
});

it("names the failed check when the rehearsal is unavailable", () => {
  const cli = "scripts/testing/release-lab/qualification/rehearsal.mjs";
  const run = spawnSync(process.execPath, [cli], { encoding: "utf8" });
  expect(run.status).toBe(2);
  expect(run.stderr).toBe("FAIL measurement rehearsal unavailable rehearsal-output\n");
});

it("ends a measurement gate that hangs and does not pass it", () => {
  expect(runGate(["-e", "setInterval(() => {}, 1000)"], 200)).toBe(false);
  expect(runGate(["-e", ""])).toBe(true);
});

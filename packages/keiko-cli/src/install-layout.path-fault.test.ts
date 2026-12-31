import type * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { resolveKeikoBinary } from "./install-layout.js";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

let root = "";

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function commandBehindAFaultyFolder(fault: Error): { path: string; command: string } {
  root = mkdtempSync(join(tmpdir(), "keiko-cli-path-fault-"));
  const bin = join(root, "bin");
  mkdirSync(bin);
  const command = join(bin, "keiko");
  writeFileSync(command, "fixture", { mode: 0o755 });
  vi.mocked(statSync).mockImplementationOnce(() => {
    throw fault;
  });
  return { path: `${join(root, "mount")}:${bin}`, command };
}

it.skipIf(process.platform === "win32")("searches on past a folder on a dead mount", () => {
  const { path, command } = commandBehindAFaultyFolder(
    Object.assign(new Error("stale file handle"), { code: "ESTALE" }),
  );
  expect(resolveKeikoBinary(root, { PATH: path }, [])?.binPath).toBe(command);
});

it.skipIf(process.platform === "win32")(
  "does not hide a fault that is not the file system's",
  () => {
    const { path } = commandBehindAFaultyFolder(new Error("programming fault"));
    expect(() => resolveKeikoBinary(root, { PATH: path }, [])).toThrow("programming fault");
  },
);

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { resolveKeikoBinary } from "./install-layout.js";

it.skipIf(process.platform === "win32")("selects the first runnable command on PATH", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-cli-path-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    const command = join(bin, "keiko");
    writeFileSync(command, "fixture", { mode: 0o755 });
    const first = join(root, "keiko");
    writeFileSync(first, "fixture", { mode: 0o644 });
    expect(resolveKeikoBinary(root, { PATH: root }, [])).toBeUndefined();
    const env = { PATH: `${root}:${bin}` };
    expect(resolveKeikoBinary(root, env, [])?.binPath).toBe(command);
    rmSync(first);
    mkdirSync(first);
    expect(resolveKeikoBinary(root, env, [])?.binPath).toBe(command);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("resolves a copied Windows Path without ambient or shadow fallback (#4408)", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-cli-alias-"));
  try {
    const binary = join(root, "keiko.cmd");
    writeFileSync(binary, "fixture");
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    expect(resolveKeikoBinary(root, { Path: root }, [])).toEqual({
      source: "path",
      binPath: binary,
    });
    expect(resolveKeikoBinary(root, { PATH: undefined, Path: root }, [])).toBeUndefined();
    vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    expect(resolveKeikoBinary(root, { Path: root }, [])).toBeUndefined();
  } finally {
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
});

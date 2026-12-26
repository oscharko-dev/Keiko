import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  cliControlStateConflictsWithTarget,
  cliDirectoryIsWithin,
  cliTargetIdentitySha256,
  resolveCliControlStateDir,
} from "./cli-control-state.js";

describe("cliDirectoryIsWithin", () => {
  it("recognizes the target or any descendant by device and inode, through any alias", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-control-identity-"));
    try {
      const target = join(root, "logs");
      mkdirSync(join(target, "nested"), { recursive: true });
      const alias = join(root, "alias");
      symlinkSync(target, alias, "dir");
      expect(cliDirectoryIsWithin(target, target)).toBe(true);
      expect(cliDirectoryIsWithin(join(alias, "nested", "missing"), target)).toBe(true);
      expect(cliDirectoryIsWithin(join(root, "elsewhere"), target)).toBe(false);
      expect(cliDirectoryIsWithin(root, target)).toBe(false);
      expect(cliDirectoryIsWithin(target, join(root, "absent"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it.skipIf(process.platform === "win32")("compares the parents of a name that is too long", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-control-long-"));
  try {
    expect(cliDirectoryIsWithin(join(root, "a".repeat(300)), root)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("resolveCliControlStateDir", () => {
  it("uses fixed per-user platform locations without environment input", () => {
    expect(resolveCliControlStateDir("linux", "/home/alice")).toBe(
      "/home/alice/.local/state/keiko/control",
    );
    expect(resolveCliControlStateDir("darwin", "/Users/alice")).toBe(
      "/Users/alice/Library/Application Support/Keiko/control",
    );
    expect(resolveCliControlStateDir("win32", String.raw`C:\Users\alice`)).toBe(
      String.raw`C:\Users\alice\AppData\Local\Keiko\control`,
    );
  });
});

describe("cliControlStateConflictsWithTarget", () => {
  it("detects when the control root is directly or canonically below the target", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-control-overlap-"));
    const target = join(root, "target");
    const alias = join(root, "alias");
    mkdirSync(target);
    symlinkSync(target, alias, "dir");
    try {
      expect(cliControlStateConflictsWithTarget(join(target, "control"), target)).toBe(true);
      expect(cliControlStateConflictsWithTarget(join(alias, "control"), target)).toBe(true);
      expect(cliControlStateConflictsWithTarget(join(root, "control"), target)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === "win32")("answers for a state folder that links to itself", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-control-loop-"));
    const loop = join(root, "loop");
    symlinkSync(loop, loop);
    try {
      expect(cliControlStateConflictsWithTarget(join(root, "control"), loop)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("detects a selected target nested below the canonical control root", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-control-parent-overlap-"));
    const control = join(root, "control");
    const alias = join(root, "alias");
    mkdirSync(control);
    symlinkSync(control, alias, "dir");
    try {
      expect(cliControlStateConflictsWithTarget(control, join(control, "logs"))).toBe(true);
      expect(cliControlStateConflictsWithTarget(alias, join(control, "logs"))).toBe(true);
      expect(cliControlStateConflictsWithTarget(control, join(root, "target"))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails closed on casing aliases for case-insensitive platforms", () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-control-case-overlap-"));
    const control = join(root, "Keiko", "control");
    mkdirSync(control, { recursive: true });
    try {
      expect(
        cliControlStateConflictsWithTarget(
          control,
          join(root, "keiko", "CONTROL", "logs"),
          "darwin",
        ),
      ).toBe(true);
      expect(
        cliControlStateConflictsWithTarget(
          control,
          join(root, "keiko", "CONTROL", "logs"),
          "win32",
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("cliTargetIdentitySha256", () => {
  it("is stable, body-free, and distinguishes normalized targets", () => {
    const first = cliTargetIdentitySha256("/tmp/forensic-a/../forensic-a");
    const same = cliTargetIdentitySha256("/tmp/forensic-a");
    const second = cliTargetIdentitySha256("/tmp/forensic-b");

    expect(first).toBe(same);
    expect(first).not.toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/u);
    expect(first).not.toContain("forensic");
  });
});

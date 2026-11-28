import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  GIT_CONVERSION_EMPTY_CONFIG,
  GIT_CONVERSION_SANDBOX_UNAVAILABLE,
  withGitConversionSandbox,
} from "./gitConversionSandbox.js";

describe("withGitConversionSandbox", () => {
  it("hands Git a private repository with only the attributes it is given, then removes it", async () => {
    const parent = mkdtempSync(join(tmpdir(), "keiko-sandbox-test-"));
    try {
      const seen = await withGitConversionSandbox(
        40,
        (directory) => {
          const id = execFileSync("git", ["hash-object", "--stdin"], {
            input: "a\n",
            encoding: "utf8",
            env: { PATH: process.env.PATH ?? "", GIT_DIR: directory, GIT_CONFIG_NOSYSTEM: "1" },
          }).trim();
          expect(readFileSync(join(directory, "info", "attributes"), "utf8")).toBe("* text\n");
          return Promise.resolve({ directory, id });
        },
        { parent, attributes: "* text\n" },
      );
      expect(seen.id).toMatch(/^[a-f0-9]{40}$/u);
      expect(existsSync(seen.directory)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("declares the SHA-256 object format for a SHA-256 repository", async () => {
    const parent = mkdtempSync(join(tmpdir(), "keiko-sandbox-test-"));
    try {
      const config = await withGitConversionSandbox(
        64,
        (directory) => Promise.resolve(readFileSync(join(directory, "config"), "utf8")),
        { parent },
      );
      expect(config).toContain("objectFormat = sha256");
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it("removes the directory when the run throws", async () => {
    const parent = mkdtempSync(join(tmpdir(), "keiko-sandbox-test-"));
    let directory = "";
    try {
      await expect(
        withGitConversionSandbox(
          40,
          (made) => {
            directory = made;
            return Promise.reject(new Error("run-failed"));
          },
          { parent },
        ),
      ).rejects.toThrow("run-failed");
      expect(existsSync(directory)).toBe(false);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe("withGitConversionSandbox failures", () => {
  it("names a directory it cannot create with its closed code and keeps the cause", async () => {
    const error = await withGitConversionSandbox(40, () => Promise.resolve(1), {
      parent: join(tmpdir(), "keiko-sandbox-missing", "nowhere"),
    }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(GIT_CONVERSION_SANDBOX_UNAVAILABLE);
    expect((error as Error).cause).toBeInstanceOf(Error);
  });

  it("gives Git an empty configuration file of its own", async () => {
    const text = await withGitConversionSandbox(40, (directory) =>
      Promise.resolve(readFileSync(join(directory, GIT_CONVERSION_EMPTY_CONFIG), "utf8")),
    );
    expect(text).toBe("");
  });
});

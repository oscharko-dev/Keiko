// The shared private-state checks (keiko-security/owner-private-state) are bound to this package's
// name. These tests pin complete sentences as a person who runs a connector reads them.
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { InputError, jiraConfig, loadConfiguration } from "./config.js";
import { openConnectorState } from "./state.js";

vi.mock("node:os", { spy: true });

function guidance(action: () => unknown): string {
  try {
    action();
  } catch (error) {
    if (error instanceof InputError) return error.guidance;
    throw error;
  }
  throw new Error("The input was accepted.");
}

function inDirectory(test: (path: string) => void): void {
  const directory = mkdtempSync(join(realpathSync(os.tmpdir()), "keiko-mcp-wording-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("names the connector when its configuration is refused", () => {
  const platform = vi.spyOn(os, "platform").mockReturnValue("linux");
  try {
    inDirectory((directory) => {
      const load = (...args: readonly string[]): string =>
        guidance(() => loadConfiguration(args, jiraConfig));
      const path = join(directory, "jira.json");
      expect(load("--config", "jira.json")).toBe(
        "Start the connector with --config and an absolute path to the owner-private JSON file.",
      );
      writeFileSync(path, "{", { mode: 0o600 });
      expect(load("--config", path)).toBe(
        "Provide valid JSON in the connector configuration file.",
      );
      writeFileSync(path, "x".repeat(65_537), { mode: 0o600 });
      expect(load("--config", path)).toBe(
        "Use a regular file within the connector's file size limit.",
      );
    });
  } finally {
    platform.mockRestore();
  }
});

it.skipIf(process.platform === "win32")("names the connector for a shared state directory", () => {
  inDirectory((directory) => {
    chmodSync(directory, 0o750);
    expect(guidance(() => openConnectorState(directory, "jira"))).toBe(
      "Choose an owner-private connector state directory.",
    );
  });
});

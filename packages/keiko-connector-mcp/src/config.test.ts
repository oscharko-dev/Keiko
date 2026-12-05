import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { gitHubConfig, jiraConfig, loadConfiguration } from "./config.js";
import { connectorCredential } from "./credential.js";

const BASE = {
  url: "https://127.0.0.1",
  stateDirectory: "state",
  credential: { kind: "file", path: "credential" },
};

function inDirectory(test: (path: string) => void): void {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-mcp-configuration-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

it("loads relative file references from the configuration location and defaults to reads", () => {
  inDirectory((base) => {
    const path = join(base, "jira.json");
    writeFileSync(path, JSON.stringify(BASE), { mode: 0o600 });
    expect(loadConfiguration(["--config", path], jiraConfig)).toMatchObject({
      writesEnabled: false,
      stateDirectory: join(base, "state"),
      credential: { kind: "file", path: join(base, "credential") },
    });
    expect(() =>
      loadConfiguration(["--config", path, "--token", "unaccepted"], jiraConfig),
    ).toThrow();
    writeFileSync(path, "{", { mode: 0o600 });
    expect(() => loadConfiguration(["--config", path], jiraConfig)).toThrow(/valid JSON/u);
  });
});

it("requires both explicit write settings and refuses credentials in the configuration shape", () => {
  inDirectory((base) => {
    expect(jiraConfig({ ...BASE, profile: "write" }, base).writesEnabled).toBe(false);
    expect(jiraConfig({ ...BASE, profile: "write", writesEnabled: true }, base).writesEnabled).toBe(
      true,
    );
    expect(() => jiraConfig({ ...BASE, writesEnabled: true }, base)).toThrow(/write profile/u);
    expect(() =>
      jiraConfig({ ...BASE, credential: { kind: "token", value: "invalid" } }, base),
    ).toThrow(/credential reference/u);
    expect(() => jiraConfig({ ...BASE, extra: true }, base)).toThrow(/unsupported fields/u);
  });
});

it("admits only a configured repository for organization templates", () => {
  inDirectory((base) => {
    const config = {
      ...BASE,
      url: "https://github.com",
      repositories: [{ id: 8, owner: "team", name: "project" }],
      defaultRepositoryId: 8,
      language: "de",
    };
    expect(gitHubConfig(config, base)).toMatchObject({ language: "de", writesEnabled: false });
    expect(() => gitHubConfig({ ...config, organizationTemplateRepositoryId: 9 }, base)).toThrow(
      /configured scope/u,
    );
    expect(() => gitHubConfig({ ...config, defaultRepositoryId: 9 }, base)).toThrow(/default/u);
    expect(() => gitHubConfig({ ...config, url: "file:///local" }, base)).toThrow(
      /supported GitHub/u,
    );
  });
});

it("removes the referenced environment value and refuses credential reflection", () => {
  const name = "KEIKO_MCP_SYNTHETIC_FILE_PROOF";
  const sample = "synthetic-only-standalone-credential";
  const port = { write: vi.fn() };
  vi.stubEnv(name, sample);
  try {
    const custody = connectorCredential({ kind: "environment", name }, port);
    expect(custody.resolve()).toBe(sample);
    expect(process.env[name]).toBeUndefined();
    expect(() => {
      custody.assertNoCredential("ordinary structured content");
    }).not.toThrow();
    expect(() => {
      custody.assertNoCredential(JSON.stringify({ value: sample }));
    }).toThrow(/refused content/u);
    expect(() => connectorCredential({ kind: "environment", name }, port)).toThrow(
      /reference did not yield/u,
    );
    expect(port.write).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});

it.skipIf(process.platform === "win32")(
  "refuses a credential file readable by another user",
  () => {
    inDirectory((base) => {
      const path = join(base, "credential");
      const sample = "synthetic-only-standalone-credential";
      const port = { write: vi.fn() };
      const ref = { kind: "file", path } as const;
      writeFileSync(path, sample + "\n", { mode: 0o600 });
      expect(connectorCredential(ref, port).resolve()).toBe(sample);
      chmodSync(path, 0o640);
      expect(() => connectorCredential(ref, port)).toThrow(
        expect.objectContaining({ kind: "permission-unsafe" }),
      );
    });
  },
);

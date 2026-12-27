import { chmodSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { MAX_GITHUB_POD_REPOSITORIES } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import * as windows from "@oscharko-dev/keiko-security/windows-owner-private";
import {
  gitHubConfig,
  gitHubSetup,
  jiraConfig,
  settleGitHubSetup,
  loadConfiguration,
  readPrivateFile,
} from "./config.js";
import { connectorCredential } from "./credential.js";

vi.mock("node:os", { spy: true });
vi.mock("@oscharko-dev/keiko-security/windows-owner-private", { spy: true });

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
  const platform = vi.spyOn(os, "platform").mockReturnValue("darwin");
  try {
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
  } finally {
    platform.mockRestore();
  }
});

it("accepts only a Windows owner-private verdict for the opened configuration file", () => {
  inDirectory((base) => {
    const path = join(base, "jira.json");
    writeFileSync(path, JSON.stringify(BASE), { mode: 0o600 });
    const { dev, ino } = statSync(path, { bigint: true });
    const facts = {
      kind: "facts",
      attributes: 0x20,
      volumeSerial: dev,
      fileIndex: ino,
      links: 1,
      descriptor: new Uint8Array(),
    } as const;
    const principal = { userSid: "S-1-5-21-1-2-3-1001", tokenOwnerSid: "S-1-5-21-1-2-3-1001" };
    const platform = vi.spyOn(os, "platform").mockReturnValue("win32");
    const inspect = vi.spyOn(windows, "inspectWindowsOwnerPrivateFiles").mockReturnValue({
      principal,
      files: [facts],
    });
    const verdict = vi.spyOn(windows, "windowsOwnerPrivateVerdict");
    verdict.mockReturnValueOnce({ kind: "refused", reason: "foreign-owner" });
    verdict.mockReturnValueOnce({ kind: "owner-private" });
    const parse = vi.fn(jiraConfig);
    try {
      expect(() => loadConfiguration(["--config", path], parse)).toThrow(
        /could not confirm that the configuration file is private.*nobody else can change/u,
      );
      expect(parse).not.toHaveBeenCalled();
      expect(loadConfiguration(["--config", path], parse).writesEnabled).toBe(false);
      expect(inspect.mock.calls.map(([files]) => files)).toEqual([[path], [path]]);
      expect(verdict).toHaveBeenCalledWith(
        facts,
        principal,
        expect.objectContaining({ dev, ino }),
        "none",
      );
    } finally {
      verdict.mockRestore();
      inspect.mockRestore();
      platform.mockRestore();
    }
  });
});

it("requires both explicit write settings and refuses credentials in the configuration shape", () => {
  inDirectory((base) => {
    expect(jiraConfig({ ...BASE, profile: "write" }, base).writesEnabled).toBe(false);
    expect(jiraConfig({ ...BASE, profile: "write", writesEnabled: true }, base).writesEnabled).toBe(
      true,
    );
    expect(() => jiraConfig({ ...BASE, writesEnabled: true }, base)).toThrow(/write profile/u);
    expect(
      jiraConfig({ ...BASE, profile: "write", writesEnabled: true }, base).unconfirmedWrites,
    ).toBe(false);
    expect(
      jiraConfig({ ...BASE, profile: "write", writesEnabled: true, unconfirmedWrites: true }, base)
        .unconfirmedWrites,
    ).toBe(true);
    expect(() => jiraConfig({ ...BASE, unconfirmedWrites: true }, base)).toThrow(
      /Jira write profile/u,
    );
    expect(() =>
      jiraConfig({ ...BASE, credential: { kind: "token", value: "invalid" } }, base),
    ).toThrow(/credential reference/u);
    expect(() => jiraConfig({ ...BASE, extra: true }, base)).toThrow(/unsupported fields/u);
  });
});

it("admits relative TLS and keychain settings without falling back from an invalid profile", () => {
  inDirectory((base) => {
    const ref = { kind: "keychain", service: "Keiko lab fixture", account: "test-account" };
    expect(jiraConfig({ ...BASE, credential: ref, caBundle: "tls/ca.pem" }, base)).toMatchObject({
      credential: ref,
      caBundle: join(base, "tls", "ca.pem"),
      writesEnabled: false,
    });
    expect(() => jiraConfig({ ...BASE, profile: "review" }, base)).toThrow(/read profile/u);
    expect(() => jiraConfig({ ...BASE, writesEnabled: "true" }, base)).toThrow(/Boolean/u);
    expect(() => jiraConfig({ ...BASE, url: "http://jira.example.test" }, base)).toThrow(
      /canonical Jira/u,
    );
    expect(() => jiraConfig({ ...BASE, stateDirectory: "" }, base)).toThrow(/valid local path/u);
    expect(() => jiraConfig([], base)).toThrow(/JSON object/u);
    expect(() => loadConfiguration(["--config", "relative.json"], jiraConfig)).toThrow(
      /absolute path/u,
    );
  });
});

it("rejects oversized configuration and credential files before decoding them", () => {
  const platform = vi.spyOn(os, "platform").mockReturnValue("darwin");
  try {
    inDirectory((base) => {
      const path = join(base, "oversized");
      writeFileSync(path, "x".repeat(65_537), { mode: 0o600 });
      expect(() => loadConfiguration(["--config", path], jiraConfig)).toThrow(/size limit/u);
      expect(() => readPrivateFile(path, 4096, "credential")).toThrow(/size limit/u);
    });
  } finally {
    platform.mockRestore();
  }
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
    expect(gitHubConfig({ ...config, organizationTemplateRepositoryId: 8 }, base)).toMatchObject({
      organizationTemplateRepositoryId: 8,
    });
    expect(() => gitHubConfig({ ...config, defaultRepositoryId: "8" }, base)).toThrow(
      /scoped repositories/u,
    );
    expect(() => gitHubConfig({ ...config, repositories: [{ id: 8, owner: "" }] }, base)).toThrow(
      /owner and name/u,
    );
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

it("accepts repository slugs and defers their numeric IDs to startup", () => {
  inDirectory((base) => {
    const config = { ...BASE, url: "https://github.com" };
    const setup = gitHubSetup(
      {
        ...config,
        repositories: [
          "Team/Project",
          { owner: "team", name: "other" },
          { id: 8, owner: "t", name: "x" },
        ],
        defaultRepository: "team/project",
        organizationTemplateRepository: "team/other",
      },
      base,
    );
    expect(setup.repositories.map(({ id }) => id)).toEqual([undefined, undefined, 8]);
    expect(setup.defaultRepository).toEqual({ slug: "team/project" });
    const settled = settleGitHubSetup(setup, [
      { id: 1, owner: "Team", name: "Project" },
      { id: 2, owner: "team", name: "other" },
      { id: 8, owner: "t", name: "x" },
    ]);
    expect(settled.scope.defaultRepositoryId).toBe(1);
    expect(settled.organizationTemplateRepositoryId).toBe(2);
    expect(gitHubSetup({ ...config, repositories: ["team/only"] }, base).defaultRepository).toEqual(
      {
        kind: "single",
      },
    );
    expect(() => gitHubConfig({ ...config, repositories: ["team/project"] }, base)).toThrow(
      /numeric repository ID/u,
    );
  });
});

it("accepts the owners the product contract accepts, such as one with an underscore", () => {
  inDirectory((base) => {
    const setup = gitHubSetup(
      {
        ...BASE,
        url: "https://github.com",
        repositories: ["mona_acme/repo", { owner: "mona_acme", name: "other" }],
        defaultRepository: "mona_acme/repo",
      },
      base,
    );
    expect(setup.repositories.map(({ owner, name }) => `${owner}/${name}`)).toEqual([
      "mona_acme/repo",
      "mona_acme/other",
    ]);
    expect(setup.defaultRepository).toEqual({ slug: "mona_acme/repo" });
  });
});

it("refuses a scope beyond the contract's repository limit while parsing, before any request", () => {
  inDirectory((base) => {
    const repositories = Array.from(
      { length: MAX_GITHUB_POD_REPOSITORIES + 1 },
      (_, index) => `team/repo-${String(index)}`,
    );
    expect(() =>
      gitHubSetup(
        { ...BASE, url: "https://github.com", repositories, defaultRepository: "team/repo-0" },
        base,
      ),
    ).toThrow(new RegExp(`${String(MAX_GITHUB_POD_REPOSITORIES)} repositories`, "u"));
  });
});

it.each([
  [{ repositories: ["not a slug"], defaultRepositoryId: 1 }, /owner\/name/u],
  [{ repositories: ["a/b", "c/d"] }, /default repository/u],
  [{ repositories: [], defaultRepositoryId: 1 }, /default repository/u],
  [{ repositories: ["a/b"], defaultRepositoryId: 1, defaultRepository: "a/b" }, /not both/u],
  [{ repositories: ["a/b"], defaultRepository: "x" }, /owner\/name/u],
  [{ repositories: ["a/b"], organizationTemplateRepository: "../x" }, /owner\/name/u],
  [{ repositories: [{ owner: "a" }] }, /owner\/name/u],
])("refuses the malformed repository configuration %j", (extra, message) => {
  inDirectory((base) => {
    expect(() => gitHubSetup({ ...BASE, url: "https://github.com", ...extra }, base)).toThrow(
      message,
    );
  });
});

it("refuses a default or organization repository outside the resolved scope", () => {
  inDirectory((base) => {
    const setup = gitHubSetup(
      { ...BASE, url: "https://github.com", repositories: ["a/b"], defaultRepository: "a/b" },
      base,
    );
    expect(() => settleGitHubSetup(setup, [{ id: 1, owner: "x", name: "y" }])).toThrow(/default/u);
    expect(() =>
      settleGitHubSetup({ ...setup, organizationTemplateRepository: { slug: "q/r" } }, [
        { id: 1, owner: "a", name: "b" },
      ]),
    ).toThrow(/configured scope/u);
  });
});

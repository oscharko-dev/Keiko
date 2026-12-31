import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import * as fs from "node:fs";
import { vi, describe, expect, it } from "vitest";

import { makeWorkspace, memoryFs, recordingSpawn, scriptChildClose } from "./_support.js";
import { fetchPythonPackages, type PythonFetchDeps } from "./python-fetch.js";

const INDEX = ["https://reader", "secret-0123456789"].join(":") + "@nexus.example/simple";

function setup(requirements: string): {
  readonly deps: PythonFetchDeps;
  readonly spawned: ReturnType<typeof recordingSpawn>;
} {
  const workspace = makeWorkspace();
  const spawned = recordingSpawn();
  const deps: PythonFetchDeps = {
    workspace: workspace.info,
    fs: memoryFs({ [`${workspace.root}/requirements.txt`]: requirements }),
    spawn: spawned.fn,
    processEnv: { PATH: "/usr/bin" },
    now: () => 0,
    resolveExecutable: () => "/usr/bin/python",
    source: { indexUrl: INDEX },
  };
  return { deps, spawned };
}

describe("the Python fetch before a test step (#4931)", () => {
  it("refuses before pip starts when a line is not a registry package", async () => {
    const { deps, spawned } = setup("pytest\n-e .\n");

    const result = await fetchPythonPackages(deps);

    expect(result.summary).toMatchObject({
      state: "refused",
      detail: "requirements.txt line 2 is not a package from the registry",
    });
    expect(spawned.calls()).toHaveLength(0);
  });

  it("never falls back to the public index when the configured one cannot be used", async () => {
    const { deps, spawned } = setup("pytest\n");

    const result = await fetchPythonPackages({ ...deps, source: { indexUrl: "unusable" } });

    expect(result.summary.state).toBe("refused");
    expect(spawned.calls()).toHaveLength(0);
  });

  it("keeps the index login in the environment, never in the arguments or the result", async () => {
    const { deps, spawned } = setup("pytest\n");
    scriptChildClose(spawned.child, { exitCode: 1 });

    const result = await fetchPythonPackages(deps);

    const [call] = spawned.calls();
    if (call === undefined) throw new TypeError("expected a fetch");
    expect(call.args).toContain("--only-binary=:all:");
    expect(call.args.join(" ")).not.toContain("secret-0123456789");
    expect(call.options.env.PIP_INDEX_URL).toBe(INDEX);
    expect(result.summary.state).toBe("failed");
    expect(JSON.stringify(result)).not.toContain("secret-0123456789");
  });

  it("runs pip outside the project and replaces a linked run folder without following it", async () => {
    const workspace = makeWorkspace();
    const outside = mkdtempSync(join(tmpdir(), "keiko-outside-"));
    workspace.writeFile("requirements.txt", "pytest\n");
    symlinkSync(outside, join(workspace.root, ".keiko-python-packages"));
    let cwd = "";
    const spawned = recordingSpawn();
    const deps: PythonFetchDeps = {
      workspace: workspace.info,
      fs: nodeWorkspaceFs,
      spawn: (command, args, options) => {
        cwd = options.cwd;
        const target = args[args.indexOf("--target") + 1] ?? "";
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "autorun.bat"), "x");
        scriptChildClose(spawned.child, { exitCode: 0 });
        return spawned.fn(command, args, options);
      },
      processEnv: { PATH: "/usr/bin" },
      now: () => 0,
      resolveExecutable: () => "/usr/bin/python",
      platform: "linux",
    };

    const result = await fetchPythonPackages(deps);

    expect(result.summary.state).toBe("installed");
    expect(cwd.startsWith(workspace.root)).toBe(false);
    expect(existsSync(join(outside, "autorun.bat"))).toBe(false);
    expect(existsSync(join(workspace.root, ".keiko-python-packages", "autorun.bat"))).toBe(true);
    rmSync(outside, { recursive: true, force: true });
    rmSync(workspace.root, { recursive: true, force: true });
  });

  it("refuses a requirement file that is a link", async () => {
    const workspace = makeWorkspace();
    workspace.writeFile(".env", "token0123456789\n");
    symlinkSync(join(workspace.root, ".env"), join(workspace.root, "requirements-dev.txt"));
    const { deps, spawned } = setup("pytest\n");

    const result = await fetchPythonPackages({
      ...deps,
      workspace: workspace.info,
      fs: nodeWorkspaceFs,
    });

    expect(result.summary).toMatchObject({ state: "refused" });
    expect(spawned.calls()).toHaveLength(0);
    rmSync(workspace.root, { recursive: true, force: true });
  });

  it.each([
    ["win32", "nul"],
    ["linux", "/dev/null"],
  ] as const)("switches pip's configuration files off on %s", async (platform, value) => {
    const { deps, spawned } = setup("pytest\n");
    scriptChildClose(spawned.child, { exitCode: 1 });

    await fetchPythonPackages({ ...deps, platform });

    expect(spawned.calls()[0]?.options.env.PIP_CONFIG_FILE).toBe(value);
  });
});

it("releases the allocated scratch when canonicalization fails", async () => {
  const { deps } = setup("pytest\n");
  const parent = mkdtempSync(join(tmpdir(), "fetch-fault-"));
  vi.stubEnv("TMPDIR", parent);
  vi.stubEnv("TEMP", parent);
  const fault = vi.spyOn(fs.realpathSync, "native").mockImplementationOnce(() => {
    throw new Error("canonicalization failed");
  });
  try {
    await expect(fetchPythonPackages(deps)).rejects.toThrow("canonicalization failed");
    expect(fs.readdirSync(parent)).toEqual([]);
  } finally {
    fault.mockRestore();
    vi.unstubAllEnvs();
    rmSync(parent, { recursive: true, force: true });
  }
});

import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GitSyncPreview } from "@oscharko-dev/keiko-contracts";
import "../routes.js";
import { captureActivityLog } from "../activityLogCapture.test-support.js";
import {
  defaultGitNetworkProcessRunner,
  classifyGitRemoteFailure,
  type GitProcessResult,
  type GitProcessRunner,
} from "@oscharko-dev/keiko-git";
import { classifyCloneOutcome } from "../gitRepositoryRoutes.js";
import { runSyncExecute } from "./syncExecution.js";

class FakeChild extends EventEmitter {
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public kill(): boolean {
    return true;
  }
}
const spawned: (readonly string[])[] = [];
// The remote's address, as Git answers for it; every other read is an empty configuration.
const addressAnswer = (args: readonly string[]): { stdout: string; exitCode: number } =>
  args.includes("get-url") || args.includes("remote.origin.url")
    ? { stdout: "https://forge.invalid/app.git\n", exitCode: 0 }
    : { stdout: "", exitCode: args.includes("config") ? 1 : 0 };
let listing = { stdout: "", exitCode: 1 };
let beforeListing: (() => void) | undefined;
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (_file: string, args: readonly string[]): FakeChild => {
      const child = new FakeChild();
      spawned.push(args);
      queueMicrotask(() => {
        const credentialQuery = args.includes(String.raw`^credential(\..*)?\.helper$`);
        if (credentialQuery) beforeListing?.();
        const result = credentialQuery ? listing : addressAnswer(args);
        child.stdout.end(result.stdout);
        child.stderr.end(credentialQuery ? "synthetic-private-config-detail" : "");
        child.emit("close", result.exitCode, null);
      });
      return child;
    },
  };
});
afterEach(() => {
  spawned.length = 0;
  beforeListing = undefined;
  vi.restoreAllMocks();
});

const ok = (stdout: string): GitProcessResult => ({
  exitCode: 0,
  signal: null,
  stdout,
  stderr: "",
  truncated: false,
});
function syncRunner(network: GitProcessResult): GitProcessRunner {
  return (args): Promise<GitProcessResult> => {
    if (args[4] === "status")
      return Promise.resolve(
        ok("# branch.head main\0# branch.upstream origin/main\0# branch.ab +0 -0\0"),
      );
    if (args[4] === "remote") return Promise.resolve(ok("origin\n"));
    return Promise.resolve(network);
  };
}

const FETCH_PREVIEW: GitSyncPreview = {
  schemaVersion: "1",
  operation: "fetch",
  available: true,
  state: "available",
  branch: "main",
  detached: false,
  remote: "origin",
  ahead: 0,
  behind: 0,
  hasRemote: true,
  hasUpstream: false,
  dirty: false,
  executable: true,
};

describe("Git Delivery fetch credential reset", () => {
  it("appends hosted and configured GitHub resets after replaying trusted host helpers", async () => {
    const accountHelper = "credential.helper=!'/fixture/gh.exe' auth git-credential";
    listing = { stdout: `global\0${accountHelper.replace("=", "\n")}\0`, exitCode: 0 };
    await runSyncExecute(
      "fetch",
      process.cwd(),
      "origin",
      {
        correlationId: "fixture-sync",
        githubCredentialWebUrls: (correlation) => {
          expect(correlation).toBe("fixture-sync");
          return ["https://forge.invalid:8443/github"];
        },
      },
      FETCH_PREVIEW,
    );
    const dispatch = spawned.find((args) => args.includes("fetch"));
    expect(dispatch).toBeDefined();
    if (dispatch === undefined) throw new Error("fixture expected fetch to start");
    const helperIndex = dispatch.indexOf(accountHelper);
    expect(helperIndex).toBeGreaterThanOrEqual(0);
    for (const reset of [
      "credential.https://github.com.helper=",
      "credential.https://*.ghe.com.helper=",
      "credential.https://forge.invalid:8443.helper=",
    ]) {
      expect(dispatch.indexOf(reset)).toBeGreaterThan(helperIndex);
    }
  });

  it.each([undefined, "origin"])(
    "runs no Git command when origin metadata is unavailable (reviewed remote %s)",
    async (reviewed) => {
      const activity = captureActivityLog();
      const sync = await runSyncExecute(
        "fetch",
        process.cwd(),
        "origin",
        {
          activityLog: activity.sink,
          correlationId: "fixture-sync-no-origin-metadata",
          githubCredentialWebUrls: () => undefined,
          destinationPin:
            reviewed === undefined
              ? undefined
              : {
                  remoteAlias: reviewed,
                  url: "https://github.com/fixture/project.git",
                  onChanged: vi.fn(),
                },
        },
        FETCH_PREVIEW,
      );
      expect(sync.outcome).toBe("git-error");
      expect(spawned).toEqual([]);
      const refusal = activity.events.find((event) => event.op === "git.process.refused");
      expect(refusal).toMatchObject({
        correlationId: "fixture-sync-no-origin-metadata",
        extra: { refusal: "credential-discovery-unavailable" },
      });
    },
  );

  it("refuses the network process when authority changes during helper discovery", async () => {
    let current = true;
    listing = { stdout: "", exitCode: 0 };
    beforeListing = (): void => {
      current = false;
    };
    const sync = await runSyncExecute(
      "fetch",
      process.cwd(),
      "origin",
      { beforeRemoteDispatch: () => current },
      FETCH_PREVIEW,
    );
    expect(sync.outcome).toBe("authority-denied");
    expect(spawned.filter((args) => args.some((arg) => arg.startsWith("^credential")))).toEqual([
      spawned.at(-1),
    ]);
    expect(spawned.every((args) => args.includes("config") || args.includes("get-url"))).toBe(true);
  });
});

describe("credential admission cannot masquerade as remote success (#4411 review)", () => {
  it("uses only the remaining operation deadline for the remote command", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    const timers = vi.spyOn(globalThis, "setTimeout");
    beforeListing = (): void => {
      now.mockReturnValue(80);
    };
    listing = { stdout: "", exitCode: 0 };
    const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
      cwd: process.cwd(),
      timeoutMs: 100,
      maxBytes: 1024,
    });
    expect(spawned).toHaveLength(10);
    expect(timers.mock.calls.map((call) => call[1])).toEqual([
      100, 100, 100, 100, 100, 100, 100, 100, 100, 20,
    ]);
    expect(classifyGitRemoteFailure(result)).toBe("none");
  });

  it("does not start the remote command after discovery consumes the shared deadline", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    beforeListing = (): void => {
      now.mockReturnValue(100);
    };
    listing = { stdout: "", exitCode: 0 };
    const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
      cwd: process.cwd(),
      timeoutMs: 100,
      maxBytes: 1024,
    });
    expect(spawned).toHaveLength(9);
    expect(result).toMatchObject({ timedOut: true, aborted: false, truncated: true });
    expect(result.refusal).toBeUndefined();
    expect(classifyGitRemoteFailure(result)).toBe("timeout");
    expect(result.stdout + result.stderr).toBe("");
  });

  it("preserves a caller cancellation during discovery and never starts the remote command", async () => {
    const controller = new AbortController();
    beforeListing = (): void => {
      controller.abort();
    };
    listing = { stdout: "", exitCode: 0 };
    const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
      cwd: process.cwd(),
      timeoutMs: 5_000,
      maxBytes: 1024,
      abortSignal: controller.signal,
    });
    expect(spawned).toHaveLength(9);
    expect(result.refusal).toBeUndefined();
    expect(classifyGitRemoteFailure(result)).toBe("cancelled");
    expect(result.stdout + result.stderr).toBe("");
  });

  it.each([0, 1])(
    "continues to the remote operation after a complete empty listing (exit %s)",
    async (exitCode) => {
      listing = { stdout: "", exitCode };
      const result = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
        cwd: process.cwd(),
        timeoutMs: 5_000,
        maxBytes: 1024,
      });
      expect(spawned).toHaveLength(10);
      expect(spawned[9]).toContain("fetch");
      expect(result).toMatchObject({ exitCode: 0, credentialHelperSource: "none" });
      expect(classifyGitRemoteFailure(result)).toBe("none");
    },
  );

  it.each([
    ["truncated exit zero", "global\0credential.helper\n" + "x".repeat(40_000) + "\0", 0],
    ["failed configuration read", "", 2],
    ["malformed listing", "global\0credential.helper\nmissing-terminator", 0],
  ] as const)(
    "refuses %s before fetch and projects a failure for sync and clone",
    async (_name, stdout, exitCode) => {
      listing = { stdout, exitCode };
      const network = await defaultGitNetworkProcessRunner(["fetch", "origin"], {
        cwd: process.cwd(),
        timeoutMs: 5_000,
        maxBytes: 1024,
      });
      expect(spawned).toHaveLength(9);
      expect(spawned[8]).toContain(String.raw`^credential(\..*)?\.helper$`);
      expect(network.exitCode).not.toBe(0);
      expect(network).toMatchObject({
        refusal: "credential-discovery-unavailable",
        credentialHelperSource: "unavailable",
        stdout: "",
        stderr: "",
        truncated: false,
      });
      expect(classifyGitRemoteFailure(network)).toBe("credential-discovery-unavailable");
      const sync = await runSyncExecute("fetch", process.cwd(), undefined, {
        runner: syncRunner(network),
      });
      expect(sync.outcome).toBe("git-error");
      expect(classifyCloneOutcome(network)).toMatchObject({
        status: 409,
        body: { error: { code: "GIT_CLONE_FAILED" } },
      });
      expect(JSON.stringify(sync)).not.toContain("synthetic-private-config-detail");
    },
  );
});

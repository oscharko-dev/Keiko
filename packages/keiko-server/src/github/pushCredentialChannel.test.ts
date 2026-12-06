import { once } from "node:events";
import { spawn as spawnProcess } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import type { SpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { createGitHubPushCredentialChannel } from "./pushCredentialChannel.js";

const fakeToken = "synthetic-credential-for-anonymous-channel";
const destination = new URL("https://forge.example:8443/github/team/project.git");
const gitContext = "protocol=https\nhost=forge.example:8443\npath=github/team/project.git\n\n";

const controlledGit = vi.fn<SpawnFn>((executable, args, settings) =>
  spawnProcess(executable, [...args], settings),
);

function fixture(current: () => boolean = () => true): {
  readonly channel: ReturnType<typeof createGitHubPushCredentialChannel>;
  readonly outcome: ReturnType<typeof vi.fn>;
  readonly resolve: ReturnType<typeof vi.fn<() => string>>;
} {
  const outcome = vi.fn();
  const resolve = vi.fn(() => fakeToken);
  return {
    channel: createGitHubPushCredentialChannel({ destination, current, resolve, record: outcome }),
    outcome,
    resolve,
  };
}

async function gitCredential(
  channel: ReturnType<typeof createGitHubPushCredentialChannel>,
  request: string,
): Promise<{ readonly status: unknown; readonly output: string }> {
  const spawn = channel.wrapSpawn(controlledGit);
  const child = spawn("git", [...channel.configArgs, "credential", "fill"], {
    cwd: process.cwd(),
    env: {
      PATH: process.env.PATH ?? "",
      SystemRoot: process.env.SystemRoot ?? "",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
    },
    shell: false,
    detached: false,
    windowsHide: true,
  });
  let output = "";
  const timer = setTimeout(() => child.kill(), 3000);
  try {
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    child.stdin?.end(request);
    const [status] = (await once(child, "close")) as unknown[];
    return { status, output };
  } finally {
    clearTimeout(timer);
  }
}

describe("private GitHub push credential channel", () => {
  it("releases the credential to Git's helper exactly once", async () => {
    const { channel, outcome, resolve } = fixture();
    const result = await gitCredential(channel, gitContext);
    expect(result.status).toBe(0);
    expect(result.output.includes(`password=${fakeToken}\n`)).toBe(true);
    expect(JSON.stringify(controlledGit.mock.lastCall).includes(fakeToken)).toBe(false);
    expect(outcome).toHaveBeenCalledExactlyOnceWith("redeemed");
    const attempted = gitCredential(channel, gitContext);
    await expect(attempted).rejects.toThrow("GitHub push credential channel unavailable");
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["different host", gitContext.replace("forge.example", "other.example")],
    ["different repository", gitContext.replace("project.git", "outside.git")],
    ["different port", gitContext.replace("8443", "9443")],
  ])("refuses a credential request for a %s", async (_label, request) => {
    const { channel, outcome, resolve } = fixture();
    const result = await gitCredential(channel, request);
    expect(result.status).not.toBe(0);
    expect(result.output.includes(fakeToken)).toBe(false);
    expect(outcome).toHaveBeenCalledExactlyOnceWith("target-refused");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("refuses an oversized Git credential request before reading custody", async () => {
    const { channel, resolve } = fixture();
    const result = await gitCredential(
      channel,
      gitContext.replace("project.git", "a".repeat(16_384)),
    );
    expect(result.status).not.toBe(0);
    expect(result.output).toBe("");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("checks current authority again when Git asks for the token", async () => {
    const current = vi.fn<() => boolean>().mockReturnValueOnce(true).mockReturnValue(false);
    const { channel, outcome, resolve } = fixture(current);
    const result = await gitCredential(channel, gitContext);
    expect(result.status).not.toBe(0);
    expect(outcome).toHaveBeenCalledExactlyOnceWith("authorization-changed");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("rejects redemption when the authority store becomes unavailable", async () => {
    const current = vi
      .fn<() => boolean>()
      .mockReturnValueOnce(true)
      .mockImplementation(() => {
        throw new Error("Synthetic authority store failure");
      });
    const { channel, outcome, resolve } = fixture(current);
    const result = await gitCredential(channel, gitContext);
    expect(result.status).not.toBe(0);
    expect(result.output).toBe("");
    expect(outcome).toHaveBeenCalledExactlyOnceWith("storage-unavailable");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("serves one connection with the nonce and nothing to a second or a wrong one", async () => {
    const { channel, outcome, resolve } = fixture();
    const helper = channel.configArgs.find((value) => value.startsWith("credential.helper=!"));
    const match = / -- '([^']+)' ([0-9a-f]{64})$/u.exec(helper ?? "");
    expect(match).not.toBeNull();
    const [, endpoint = "", nonce = ""] = match ?? [];
    const path =
      process.platform === "win32" ? String.raw`\\.\pipe\keiko-git-` + endpoint : endpoint;
    const probe = [
      'const { connect } = require("node:net");',
      "const [, path, nonce, context] = process.argv;",
      "const ask = (prefix) => new Promise((done) => {",
      '  let reply = "";',
      "  const socket = connect(path);",
      '  socket.setEncoding("utf8");',
      '  socket.on("data", (chunk) => { reply += chunk; });',
      '  socket.on("end", () => done(reply));',
      '  socket.on("error", () => done("unreachable"));',
      String.raw`  socket.end(prefix + "\n" + context);`,
      "});",
      "(async () => {",
      '  const first = await ask("0".repeat(64));',
      "  const second = await ask(nonce);",
      "  process.stdout.write(JSON.stringify({ first, second }));",
      "})();",
    ].join(" ");
    const child = channel.wrapSpawn(controlledGit)(
      process.execPath,
      ["-e", probe, path, nonce, gitContext],
      {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "" },
        shell: false,
        detached: false,
        windowsHide: true,
      },
    );
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
    });
    let errors = "";
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      errors += chunk;
    });
    await once(child, "close");
    expect(errors).toBe("");
    const { first, second } = JSON.parse(output) as { first: string; second: string };
    expect(first).toBe("");
    expect(second).toBe("unreachable");
    expect(outcome).toHaveBeenCalledExactlyOnceWith("target-refused");
    expect(resolve).not.toHaveBeenCalled();
  });
});

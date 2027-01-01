import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { mcpClient, question, requestId, tempState } from "../src/_support.js";
import { httpSecret } from "../src/credentials.js";

const run = promisify(execFile);
const CLI = fileURLToPath(new URL("../dist/entry.js", import.meta.url));
const COMMANDS = new URL("../dist/commands.js", import.meta.url).href;

// This child is the operator terminal fixture. The model denial exercises runCli with unsafe
// streams. Packed macOS and standard-user qualification exercise the executable in a terminal.
const LIST = `
import { executeLocalCommand } from ${JSON.stringify(COMMANDS)};
await executeLocalCommand({ name: "list" }, {
  stateDir: process.argv[1], transport: "http", port: 0, requestsPerRun: 20, preferForm: false,
}, {
  interactive: true, read: () => Promise.resolve(undefined), write: (text) => process.stdout.write(text),
});
`;

async function originOf(server: ChildProcess): Promise<string> {
  const { stderr } = server;
  if (stderr === null) throw new Error("Missing the test server's readiness channel.");
  const lines = createInterface({ input: stderr });
  try {
    for await (const line of lines) {
      const endpoint = /Ask Human MCP ready at (http:\/\/127\.0\.0\.1:\d+)\/mcp/u.exec(line)?.[1];
      if (endpoint !== undefined) return endpoint;
    }
  } finally {
    lines.close();
  }
  throw new Error("The test process stopped before exposing its loopback endpoint.");
}

async function expectWriterRefusal(configuration: string, env: NodeJS.ProcessEnv): Promise<void> {
  const competing = spawn(process.execPath, [CLI, "--config", configuration], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  let diagnostic = "";
  competing.stderr.on("data", (chunk: Buffer) => {
    diagnostic += chunk.toString("utf8");
  });
  const ended = once(competing, "close");
  try {
    await expect(originOf(competing)).rejects.toThrow("stopped before exposing");
    const [code] = (await ended) as [number];
    expect(code).toBe(1);
    expect(diagnostic).toContain("Ask Human is already serving from this state directory.");
  } finally {
    if (competing.exitCode === null && competing.signalCode === null) competing.kill("SIGTERM");
    await ended;
  }
}

it("redeems the link emitted by a separate local process once", async () => {
  const state = tempState();
  const configuration = join(state.directory, "configuration.json");
  writeFileSync(
    configuration,
    JSON.stringify({ stateDir: state.directory, transport: "http", port: 0 }),
    { mode: 0o600 },
  );
  const env = { ...process.env, KEIKO_STATE_DIR: state.directory, KEIKO_OS_KEYCHAIN: "off" };
  const server = spawn(process.execPath, [CLI, "--config", configuration], {
    env,
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true,
  });
  const closed = once(server, "close");
  try {
    const origin = await originOf(server);
    await expectWriterRefusal(configuration, env);
    const db = state.open().db;
    const call = mcpClient(origin, httpSecret(db));
    const id = requestId(await call("tools/call", { name: "ask_human", arguments: question }));
    const command = await run(
      process.execPath,
      ["--input-type=module", "--eval", LIST, state.directory],
      { env, windowsHide: true },
    );
    const link = /http:\/\/127\.0\.0\.1:\d+\/link\/[^\s]+/u.exec(command.stdout)?.[0];
    if (link === undefined) throw new Error("The second process did not print a page link.");
    expect(command.stdout).toContain(id);
    const proof = new URL(link).pathname.split("/").at(-1) ?? "";
    expect(JSON.stringify(db.prepare("SELECT digest FROM capabilities").all())).not.toContain(
      proof,
    );
    const redemption = await fetch(link, { redirect: "manual" });
    expect(redemption.status).toBe(303);
    expect((await fetch(link, { redirect: "manual" })).status).toBe(404);
  } finally {
    if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM");
    await closed;
    state.close();
  }
});

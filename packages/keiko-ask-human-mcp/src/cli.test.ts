import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import { expect, it } from "vitest";
import { model, question, tempState } from "./_support.js";
import { runCli } from "./cli.js";
import { standaloneVersion } from "./entry.js";
import { createLocalRequests } from "./requests.js";
import { openLocalState } from "./state.js";

it("describes a failed state-custody check without recording the configured path", async () => {
  const temp = tempState();
  try {
    const privateFile = join(temp.directory, "configuration.json");
    const impossibleDirectory = join(temp.directory, "regular-file");
    writeFileSync(impossibleDirectory, "", { mode: 0o600 });
    writeFileSync(privateFile, JSON.stringify({ stateDir: impossibleDirectory }), { mode: 0o600 });
    const output = new Writable({
      write(_part, _encoding, done): void {
        done();
      },
    });
    let text = "";
    const diagnostic = new Writable({
      write(part, _encoding, done): void {
        text += String(part);
        done();
      },
    });
    await expect(
      runCli(["--config", privateFile], "1.0.0", {
        input: Readable.from([]),
        output,
        diagnostic,
      }),
    ).resolves.toBe(1);
    expect(text).toContain('"reason":"state-custody"');
    expect(text).toContain('"phase":"failed"');
    expect(text).not.toContain(impossibleDirectory);
  } finally {
    temp.close();
  }
});

function createTty(): {
  readonly input: PassThrough & { readonly isTTY: boolean };
  readonly output: PassThrough & { readonly isTTY: boolean };
  readonly diagnostic: PassThrough;
  readonly outputText: () => string;
} {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = Object.assign(new PassThrough(), { isTTY: true });
  const diagnostic = new PassThrough();
  let text = "";
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
    if (chunk.includes("Information (")) output.emit("ask-human-prompt");
  });
  return { input, output, diagnostic, outputText: () => text };
}

function writeConfiguration(state: ReturnType<typeof tempState>): string {
  const path = join(state.directory, "configuration.json");
  writeFileSync(path, JSON.stringify({ stateDir: state.directory }), { mode: 0o600 });
  return path;
}

it("offers help and lists an empty state", async () => {
  const state = tempState();
  const terminal = createTty();
  try {
    const config = writeConfiguration(state);
    const version = standaloneVersion();
    await expect(runCli(["--help"], version, terminal)).resolves.toBe(0);
    expect(terminal.outputText()).toContain("keiko-mcp-ask-human answer <request-id>");
    await expect(runCli(["list", "--config", config], version, terminal)).resolves.toBe(0);
    expect(terminal.outputText()).toContain("There are no open Ask Human requests.");
    await expect(runCli(["answer", "not a request id"], version, terminal)).resolves.toBe(1);
  } finally {
    state.close();
  }
});

it.each([
  { entry: "An ordinary terminal answer", status: "answered" },
  { entry: "/refuse", status: "declined" },
  { entry: "/stop-asking", status: "declined" },
  { entry: "", status: "pending" },
  { entry: undefined, status: "pending" },
])("reads a local terminal and records $status", async ({ entry, status }) => {
  const state = tempState();
  const terminal = createTty();
  const ownerState = openLocalState(state.directory, model.correlationId);
  try {
    const config = writeConfiguration(state);
    const requests = createLocalRequests(ownerState, 20);
    const ask = await requests.ask(
      {
        ...question,
        reference: "line one\r\nline two",
      },
      { clientLabel: "Terminal qualification client" },
    );
    if (ask.status !== "pending") throw new Error("Missing the test request.");
    const prompt = once(terminal.output, "ask-human-prompt");
    const answering = runCli(
      ["answer", ask.requestId, "--config", config],
      standaloneVersion(),
      terminal,
    );
    await prompt;
    const displayed = terminal.outputText();
    expect(displayed).toContain(question.question);
    expect(displayed.indexOf(question.question)).toBeLessThan(displayed.indexOf("Information ("));
    expect(displayed).toContain("  │ line one\n  │ line two");
    expect(displayed).toContain("/refuse or /stop-asking");
    expect(displayed).toContain("  │ Terminal qualification client");
    if (entry === undefined) terminal.input.end();
    else terminal.input.write(`${entry}\n`);
    await expect(answering).resolves.toBe(entry === "" ? 1 : 0);
    const result = (await requests.status(ask.requestId)).result;
    expect(result.status).toBe(status);
    if (entry === "/stop-asking") expect(result).toMatchObject({ reason: "stopped_asking" });
  } finally {
    terminal.input.destroy();
    ownerState.close();
    state.close();
  }
});

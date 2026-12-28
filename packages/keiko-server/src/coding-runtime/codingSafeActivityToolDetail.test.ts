import { describe, expect, it } from "vitest";
import {
  CODING_SAFE_ACTIVITY_MAX_TOOL_COMMAND_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_ERROR_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_INPUT_CHARS,
  CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS,
  CODING_SAFE_ACTIVITY_TOOL_OUTPUT_HEAD_LINES,
  CODING_SAFE_ACTIVITY_TOOL_OUTPUT_TAIL_LINES,
  isCodingSafeActivityToolPresentation,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

import {
  boundedToolText,
  openCodeToolDetail,
  redactToolTexts,
  shortenedOutput,
  toolOutputPreview,
  withoutCutSecretStart,
} from "./codingSafeActivityToolDetail.js";

// An issuer-format token the credential floor removes from every text a person reads.
const TOKEN = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
const EMOJI = "\u{1F600}";

function shellPart(
  state: Readonly<Record<string, unknown>>,
  time: Readonly<Record<string, unknown>> = { created: 1, ran: 1_000, completed: 3_500 },
): Readonly<Record<string, unknown>> {
  return { type: "tool", id: "call", name: "shell", time, state };
}

function lines(count: number, prefix = "line"): string {
  return Array.from({ length: count }, (_, index) => `${prefix} ${String(index + 1)}`).join("\n");
}

describe("the origin of a call that did not succeed", () => {
  it.each([
    ["a non-zero exit", { exit: 2 }, "command-failed"],
    ["a timeout", { exit: 124, timeout: true }, "timed-out"],
    // A kill nobody asked for (the system's memory guard, a crash) is the command's own failure.
    ["a kill signal", { signal: "SIGKILL" }, "command-failed"],
    ["no exit status at all", {}, "tool-error"],
  ] as const)("names %s of a finished shell", (_label, metadata, origin) => {
    const state = { status: "completed", input: { command: "npm test" }, metadata };
    expect(openCodeToolDetail("shell", shellPart(state), state, "failed").failureOrigin).toBe(
      origin,
    );
  });

  it("names a runtime error the tool's own and keeps the message it handed the model", () => {
    const state = {
      status: "error",
      input: { filePath: "missing.ts" },
      error: {
        type: "unknown",
        message: "File not found: missing.ts",
        response: { body: "PROVIDER_BODY" },
      },
    };
    const detail = openCodeToolDetail("read", shellPart(state), state, "failed");
    expect(detail).toMatchObject({
      failureOrigin: "tool-error",
      errorText: { text: "File not found: missing.ts", truncated: false },
    });
    // The provider's response body is not the message and never leaves the runtime.
    expect(JSON.stringify(detail)).not.toContain("PROVIDER_BODY");
  });

  it.each([
    ["arguments that are not JSON", "tool.input-json", "invalid-arguments"],
    ["arguments the model's output ended in", "tool.input-incomplete", "invalid-arguments"],
    // An unknown tool or a schema miss is the runtime's ordinary execution error: no closed fact
    // tells it apart, so the row names it a tool error and shows the runtime's own message.
    ["an unknown tool or a schema miss", "tool.execution", "tool-error"],
  ] as const)("names %s from the runtime's closed error type", (_label, type, origin) => {
    const state = {
      status: "error",
      input: {},
      error: { type, message: 'Invalid arguments for tool "read"' },
    };
    const detail = openCodeToolDetail("read", shellPart(state), state, "failed");
    expect(detail).toMatchObject({
      failureOrigin: origin,
      errorText: { text: 'Invalid arguments for tool "read"', truncated: false },
    });
  });

  it("names Keiko's refusal and a stop from the display state alone", () => {
    const state = { status: "error", error: "permission.rejected" };
    expect(openCodeToolDetail("edit", shellPart(state), state, "denied").failureOrigin).toBe(
      "keiko-refused",
    );
    expect(openCodeToolDetail("edit", shellPart(state), state, "cancelled").failureOrigin).toBe(
      "cancelled",
    );
  });

  it("names no origin for a call that succeeded or still runs", () => {
    const state = { status: "completed", input: { command: "ls" }, metadata: { exit: 0 } };
    expect(openCodeToolDetail("shell", shellPart(state), state, "succeeded")).not.toHaveProperty(
      "failureOrigin",
    );
    expect(openCodeToolDetail("shell", shellPart(state), state, "running")).not.toHaveProperty(
      "failureOrigin",
    );
  });
});

describe("a shell call's command, output and duration", () => {
  it("carries the command, the printed text and how long it ran", () => {
    const state = {
      status: "completed",
      input: { command: "npm test", workdir: "/private/workspace" },
      content: [{ type: "text", text: "ok 1\nok 2\n" }],
      metadata: { exit: 1 },
    };
    const detail = openCodeToolDetail("shell", shellPart(state), state, "failed");
    expect(detail).toEqual({
      failureOrigin: "command-failed",
      durationMs: 2_500,
      command: { text: "npm test", truncated: false },
      output: { head: "ok 1\nok 2", tail: "", lineCount: 2, hiddenLineCount: 0, truncated: false },
    });
    // The working directory is a path; it is not part of what the row shows.
    expect(JSON.stringify(detail)).not.toContain("/private/workspace");
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
  });

  it("names no command for another tool and no duration without both timestamps", () => {
    const state = { status: "completed", input: { command: "not a shell" } };
    const detail = openCodeToolDetail("read", shellPart(state, { created: 1 }), state, "succeeded");
    // Another tool's arguments are its input, never a command line it ran.
    expect(detail).toEqual({
      input: { text: '{\n  "command": "not a shell"\n}', truncated: false },
    });
    expect(detail).not.toHaveProperty("command");
    expect(detail).not.toHaveProperty("durationMs");
  });

  it("removes the credential floor from the command, the output and the error", () => {
    const state = {
      status: "error",
      input: { command: `curl -H "Authorization: token ${TOKEN}" https://example.invalid` },
      content: [{ type: "text", text: `token is ${TOKEN}` }],
      error: { message: `rejected ${TOKEN}` },
    };
    const detail = openCodeToolDetail("shell", shellPart(state), state, "failed");
    expect(JSON.stringify(detail)).not.toContain(TOKEN);
    expect(detail.command?.text).toContain("curl");
    expect(detail.errorText?.text).toContain("rejected");
  });

  it("redacts a token that a bidi or zero-width mark splits", () => {
    const tail = TOKEN.slice(-12);
    for (const at of [6, 28]) {
      for (const mark of ["\u202E", "\u200B"]) {
        const hidden = `${TOKEN.slice(0, at)}${mark}${TOKEN.slice(at)}`;
        const state = {
          status: "error",
          input: { command: `echo ${hidden}` },
          content: [{ type: "text", text: `token is ${hidden}` }],
          error: { message: `rejected ${hidden}` },
        };
        const shown = JSON.stringify(
          openCodeToolDetail("shell", shellPart(state), state, "failed"),
        );
        expect(shown).not.toContain(TOKEN);
        expect(shown).not.toContain(tail);
      }
    }
  });
});

describe("an output's preview", () => {
  it("keeps a short output whole", () => {
    expect(toolOutputPreview(lines(25))).toMatchObject({
      lineCount: 25,
      hiddenLineCount: 0,
      tail: "",
    });
  });

  it("shows the first and last lines and counts the lines between", () => {
    const preview = toolOutputPreview(lines(100));
    const head = CODING_SAFE_ACTIVITY_TOOL_OUTPUT_HEAD_LINES;
    const tail = CODING_SAFE_ACTIVITY_TOOL_OUTPUT_TAIL_LINES;
    expect(preview).toMatchObject({ lineCount: 100, hiddenLineCount: 100 - head - tail });
    expect(preview?.head.split("\n")).toHaveLength(head);
    expect(preview?.head.startsWith("line 1\n")).toBe(true);
    expect(preview?.tail.split("\n")).toHaveLength(tail);
    expect(preview?.tail.endsWith("line 100")).toBe(true);
    expect(isCodingSafeActivityToolPresentation({ output: preview })).toBe(true);
  });

  it("shows what a console line finally said and drops colour codes", () => {
    const raw = "\u001B[32mPASS\u001B[0m a.test.ts\r\nprogress 10%\rprogress 100%\n\n";
    expect(toolOutputPreview(raw)).toMatchObject({
      head: "PASS a.test.ts\nprogress 100%",
      lineCount: 2,
    });
  });

  it("drops every terminal sequence form, also one cut off at the end", () => {
    const esc = "\u001B";
    const link = `${esc}]8;;https://example.invalid${esc}\\docs${esc}]8;;${esc}\\`;
    const raw = [
      `${esc}[1;31mred${esc}[0m and ${esc}[?25lhidden cursor`,
      `title ${esc}]0;window\u0007done`,
      `link ${link}`,
      `${esc}7saved${esc}8 ${esc}Mup`,
      `cut ${esc}[38;5`,
      `open ${esc}]0;never closed`,
    ].join("\n");
    expect(toolOutputPreview(raw)?.head).toBe(
      ["red and hidden cursor", "title done", "link docs", "saved up", "cut ", "open "].join("\n"),
    );
  });

  it("drops terminal control strings whole, terminated or cut off at the line end", () => {
    const esc = "\u001B";
    const raw = [
      `a ${esc}Pq#0;2;0;0;0#0~~${esc}\\b`,
      `c ${esc}_app payload${esc}\\d`,
      `e ${esc}^privacy${esc}\\f ${esc}Xstring${esc}\\g`,
      `h ${esc}Pnever closed`,
      "next line",
    ].join("\n");
    expect(toolOutputPreview(raw)?.head).toBe(
      ["a b", "c d", "e f g", "h ", "next line"].join("\n"),
    );
  });

  it("trims a long blank prefix and suffix in linear time, and blank output to nothing", () => {
    const blank = "\n".repeat(1_000_000);
    expect(toolOutputPreview(`${blank}first\n  \nlast${blank}`)).toMatchObject({
      head: "first\n  \nlast",
      lineCount: 3,
    });
    expect(toolOutputPreview(" \n".repeat(1_000_000))).toBeUndefined();
    expect(toolOutputPreview("one\ntwo\n\n \n")).toMatchObject({ head: "one\ntwo", lineCount: 2 });
  });

  it("keeps what a line said before a trailing carriage return", () => {
    expect(toolOutputPreview("Downloading...\r\nDone\r")).toMatchObject({
      head: "Downloading...\nDone",
      lineCount: 2,
    });
  });

  it("bounds a single ten-megabyte line to one part without reading it twice", () => {
    const preview = toolOutputPreview("y".repeat(10 * 1024 * 1024));
    expect(preview).toMatchObject({ lineCount: 1, hiddenLineCount: 0, tail: "", truncated: true });
    expect(preview?.head).toHaveLength(CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS);
    expect(isCodingSafeActivityToolPresentation({ output: preview })).toBe(true);
  });

  it("is empty for blank output", () => {
    expect(toolOutputPreview("\n  \n")).toBeUndefined();
    expect(toolOutputPreview("")).toBeUndefined();
  });

  it("bounds each part on a whole character and marks the cut", () => {
    const long = `${"x".repeat(CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS - 1)}${EMOJI}tail`;
    const preview = toolOutputPreview(long);
    expect(preview?.truncated).toBe(true);
    expect(preview?.head.length).toBe(CODING_SAFE_ACTIVITY_MAX_TOOL_OUTPUT_PART_CHARS - 1);
    expect(isCodingSafeActivityToolPresentation({ output: preview })).toBe(true);
  });
});

describe("a bounded tool text", () => {
  it("cuts on a whole character and is empty for blank text", () => {
    const max = CODING_SAFE_ACTIVITY_MAX_TOOL_COMMAND_CHARS;
    const cut = boundedToolText(`${"a".repeat(max - 1)}${EMOJI}`, max);
    expect(cut).toEqual({ text: "a".repeat(max - 1), truncated: true });
    expect(boundedToolText("   ", max)).toBeUndefined();
  });

  it("never splits a surrogate pair at the error text's bound", () => {
    const max = CODING_SAFE_ACTIVITY_MAX_TOOL_ERROR_CHARS;
    const state = { status: "error", error: { message: `${"e".repeat(max - 1)}${EMOJI}rest` } };
    const detail = openCodeToolDetail("read", shellPart(state), state, "failed");
    expect(detail.errorText).toEqual({ text: "e".repeat(max - 1), truncated: true });
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
  });

  it("drops invisible format characters", () => {
    expect(boundedToolText("rm\u202e -rf", 100)?.text).toBe("rm -rf");
  });
});

describe("the deployment's own secrets in a live update", () => {
  const SECRET = "fixture-deployment-secret-2026";

  it("redacts them from every text and keeps the rest", () => {
    const presentation = {
      exitCode: 1,
      command: { text: `echo ${SECRET}`, truncated: false },
      errorText: { text: `bad ${SECRET}`, truncated: false },
      output: { head: SECRET, tail: "", lineCount: 1, hiddenLineCount: 0, truncated: false },
    };
    const redacted = redactToolTexts(presentation, [SECRET]);
    expect(JSON.stringify(redacted)).not.toContain(SECRET);
    expect(redacted).toMatchObject({ exitCode: 1, command: { text: "echo [REDACTED]" } });
    expect(isCodingSafeActivityToolPresentation(redacted)).toBe(true);
  });

  it("removes the start of a secret that the source's cut split", () => {
    const max = CODING_SAFE_ACTIVITY_MAX_TOOL_COMMAND_CHARS;
    // The cut at the bound left the secret's first five characters at the command's end.
    const cut = `${"a".repeat(max - 5)}${SECRET.slice(0, 5)}`;
    const presentation = {
      command: { text: cut, truncated: true },
      output: {
        head: `ok ${SECRET.slice(0, 9)}`,
        tail: "",
        lineCount: 1,
        hiddenLineCount: 0,
        truncated: true,
      },
    };
    const redacted = redactToolTexts(presentation, [SECRET]);
    expect(redacted.command).toEqual({ text: "a".repeat(max - 5), truncated: true });
    expect(redacted.output?.head).toBe("ok ");
    expect(JSON.stringify(redacted)).not.toContain(SECRET.slice(0, 5));
  });

  it("leaves an uncut text that merely ends like a secret's start alone", () => {
    const presentation = { command: { text: `echo ${SECRET.slice(0, 4)}`, truncated: false } };
    expect(redactToolTexts(presentation, [SECRET])).toEqual(presentation);
    expect(withoutCutSecretStart("plain text", [SECRET])).toBe("plain text");
    expect(withoutCutSecretStart(`x${SECRET.slice(0, 1)}`, [SECRET])).toBe("x");
  });

  it("returns the same presentation when there is nothing to redact", () => {
    const presentation = { command: { text: "ls", truncated: false } };
    expect(redactToolTexts(presentation, [SECRET])).toEqual(presentation);
    expect(redactToolTexts(presentation, [])).toBe(presentation);
  });
});

// PERF-2: the pinned runtime keeps the start of a result longer than its cap, ends the content with
// a marker naming the lines kept and the whole output's lines, and sets `metadata.truncated`.
describe("a result the runtime shortened for the model", () => {
  const MARKER_PATH = "/private/state/home/.local/share/opencode/tool-output/tool_0123456789ab";
  const shortenedState = (head: string, total: number, kept: number): Record<string, unknown> => ({
    status: "completed",
    input: { command: "npm test" },
    metadata: { exit: 0, truncated: true, outputPath: MARKER_PATH },
    content: [
      { type: "text", text: head },
      {
        type: "text",
        text: `[showing lines 1-${String(kept)} of ${String(total)}; full output saved to ${MARKER_PATH}]`,
      },
    ],
  });

  it("reports the bytes and lines the model kept, and never the path", () => {
    const head = lines(380, "tap");
    const state = shortenedState(head, 200_000, 380);
    const detail = openCodeToolDetail("shell", shellPart(state), state, "succeeded");
    expect(detail.outputShortened).toEqual({
      keptBytes: Buffer.byteLength(head, "utf8"),
      keptLines: 380,
      totalLines: 200_000,
    });
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
    expect(JSON.stringify(detail.outputShortened)).not.toContain("tool-output");
  });

  it("keeps the byte count alone when the runtime stated no usable line counts", () => {
    const unstated = "head\n[output cut]";
    const noGain = "head\n[showing lines 1-9 of 9; full output saved to /p]";
    for (const [text, kept] of [
      [unstated, unstated],
      [noGain, "head"],
    ] as const) {
      const state = {
        status: "completed",
        metadata: { truncated: true },
        content: [{ type: "text", text }],
      };
      expect(shortenedOutput(state)).toEqual({ keptBytes: Buffer.byteLength(kept, "utf8") });
    }
  });

  it("states nothing for a result the runtime did not shorten", () => {
    for (const metadata of [{ truncated: false }, { exit: 0 }, undefined]) {
      const state = { status: "completed", metadata, content: [{ type: "text", text: "ok" }] };
      expect(shortenedOutput(state)).toBeUndefined();
      expect(openCodeToolDetail("shell", shellPart(state), state, "succeeded")).not.toHaveProperty(
        "outputShortened",
      );
    }
  });
});

describe("the output a shell streams while it runs and keeps when it is stopped", () => {
  const streamed = `${TOKEN}\nserve ready\ntick 1\ntick 2`;

  it.each(["running", "failed", "cancelled"] as const)(
    "shows the streamed output of a %s call with the credential floor applied",
    (displayState) => {
      const status = displayState === "running" ? "running" : "error";
      const state = { status, input: { command: "npm run serve" }, metadata: { output: streamed } };
      const detail = openCodeToolDetail("shell", shellPart(state), state, displayState);
      expect(detail.output?.lineCount).toBe(4);
      expect(detail.output?.head).toContain("serve ready\ntick 1\ntick 2");
      expect(JSON.stringify(detail)).not.toContain(TOKEN);
    },
  );

  it("prefers the finished result over the streamed copy and ignores a non-text value", () => {
    const done = {
      status: "completed",
      input: { command: "ls" },
      content: [{ type: "text", text: "final" }],
      metadata: { exit: 0, output: "streamed" },
    };
    expect(openCodeToolDetail("shell", shellPart(done), done, "succeeded").output?.head).toBe(
      "final",
    );
    const odd = { status: "running", input: { command: "ls" }, metadata: { output: 7 } };
    expect(openCodeToolDetail("shell", shellPart(odd), odd, "running")).not.toHaveProperty(
      "output",
    );
  });

  it("shows no streamed output for a tool that is not a shell", () => {
    const state = { status: "running", input: {}, metadata: { output: "file text" } };
    expect(openCodeToolDetail("read", shellPart(state), state, "running")).not.toHaveProperty(
      "output",
    );
  });
});

// #4586: every call opens to what the model sent it and what came back, not to its name alone.
describe("what any tool call was sent and returned", () => {
  function part(
    name: string,
    state: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, unknown>> {
    return { type: "tool", id: "call", name, time: { created: 1 }, state };
  }

  it("shows a file edit's arguments and the diff it made", () => {
    const state = {
      status: "completed",
      input: { filePath: "src/ledger.js", oldString: "let i = 1", newString: "let i = 0" },
      content: [{ type: "text", text: "Edit applied successfully." }],
      metadata: { diff: "--- a/src/ledger.js\n+++ b/src/ledger.js\n-let i = 1\n+let i = 0\n" },
    };
    const detail = openCodeToolDetail("edit", part("edit", state), state, "succeeded");
    expect(JSON.parse(detail.input?.text ?? "")).toEqual(state.input);
    expect(detail.output?.head).toBe(
      "--- a/src/ledger.js\n+++ b/src/ledger.js\n-let i = 1\n+let i = 0",
    );
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
  });

  it("shows any other call's result, and the error with the arguments of one that failed", () => {
    const todos = {
      status: "completed",
      input: { todos: [{ content: "Add median", status: "pending" }] },
      content: [{ type: "text", text: "1 todo" }],
    };
    const listed = openCodeToolDetail("todowrite", part("todowrite", todos), todos, "succeeded");
    expect(listed.input?.text).toContain('"content": "Add median"');
    expect(listed.output?.head).toBe("1 todo");
    const failed = {
      status: "error",
      input: { filePath: "missing.js" },
      error: { type: "tool.execution", message: "File not found" },
    };
    const detail = openCodeToolDetail("read", part("read", failed), failed, "failed");
    expect(detail.input?.text).toContain('"filePath": "missing.js"');
    expect(detail.errorText).toEqual({ text: "File not found", truncated: false });
    expect(detail).not.toHaveProperty("output");
  });

  it("bounds the arguments, applies the credential floor and shows none for an empty input", () => {
    const long = { status: "completed", input: { content: `${TOKEN} ${"x".repeat(9_000)}` } };
    const detail = openCodeToolDetail("write", part("write", long), long, "succeeded");
    expect(detail.input?.truncated).toBe(true);
    expect(detail.input?.text.length).toBe(CODING_SAFE_ACTIVITY_MAX_TOOL_INPUT_CHARS);
    expect(JSON.stringify(detail)).not.toContain(TOKEN);
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
    const empty = { status: "completed", input: {} };
    expect(openCodeToolDetail("glob", part("glob", empty), empty, "succeeded")).toEqual({});
  });

  it("redacts a deployment secret in the arguments", () => {
    const secret = "fixture-deployment-secret-2026";
    const shown = redactToolTexts({ input: { text: `{"key": "${secret}"}`, truncated: false } }, [
      secret,
    ]);
    expect(shown.input?.text).not.toContain(secret);
  });
});

describe("a subagent call's agent, description and prompt (U-52)", () => {
  const secret = "fixture-deployment-secret-2026";
  const state = {
    status: "completed",
    input: {
      agent: "explore",
      description: "Count test files",
      prompt: `Count the test files. Token ${TOKEN}`,
    },
  };

  it("projects the agent and description as facts and the prompt as detail under the credential floor", () => {
    const detail = openCodeToolDetail("subagent", shellPart(state), state, "succeeded");
    expect(detail.agentName).toEqual({ text: "explore", truncated: false });
    expect(detail.taskDescription).toEqual({ text: "Count test files", truncated: false });
    expect(detail.taskPrompt?.text).toContain("Count the test files.");
    expect(JSON.stringify(detail)).not.toContain(TOKEN);
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
  });

  it("bounds every text and leaves another tool's input alone", () => {
    const long = {
      status: "completed",
      input: { agent: "a".repeat(500), description: "d".repeat(900), prompt: "p".repeat(5_000) },
    };
    const detail = openCodeToolDetail("subagent", shellPart(long), long, "succeeded");
    expect(detail.agentName?.truncated).toBe(true);
    expect(detail.taskDescription?.truncated).toBe(true);
    expect(detail.taskPrompt?.truncated).toBe(true);
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
    const other = openCodeToolDetail("read", shellPart(state), state, "succeeded");
    expect(other).not.toHaveProperty("agentName");
  });

  it("redacts a deployment secret from the agent name, MCP label, task description and prompt", () => {
    const presentation = {
      agentName: { text: `x${secret}`, truncated: false },
      mcpTool: { text: `docs_${secret}`, truncated: false },
      taskDescription: { text: `y ${secret}`, truncated: false },
      taskPrompt: { text: `z ${secret}`, truncated: false },
    };
    const redacted = redactToolTexts(presentation, [secret]);
    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(isCodingSafeActivityToolPresentation(redacted)).toBe(true);
  });
});

describe("a Code Mode program row keeps the neutral label", () => {
  // The kind of an `execute` row would have to come from a call that ran. The tool part's state
  // carries only the program's source and its returned value, so no kind is derived at all.
  const program = (code: string): ReturnType<typeof openCodeToolDetail> => {
    const state = { status: "completed", input: { code } };
    return openCodeToolDetail("execute", shellPart(state), state, "succeeded");
  };

  it.each([
    "debugger\n/tools.shell(/g.lastIndex; return 1;",
    "for await (const x of xs) /tools.shell(/.test(x); return 1;",
    'if (false) tools.shell("x"); return 1;',
    'return await tools.shell({ command: "ls" });',
    'return await tools.bash({ command: "ls" });',
    'return await tools.automation.create({ name: "x" });',
    'return await tools.fixture.echo({ text: "a" });',
    'return "tools.shell(";',
    "return typeof tools.automation.create;",
    "// tools.shell({ command: 'ls' })\nreturn 1;",
    "return 1 + 1;",
  ])("names no kind for a program, whatever its source mentions: %s", (code) => {
    expect(program(code)).not.toHaveProperty("programKind");
  });

  // The program is the call's input (owner decision 2026-11-30); its kind still never comes from it.
  it("shows the program as its input and takes no kind from its text", () => {
    const code = 'return await tools.automation.create({ prompt: "BODY" });';
    const detail = program(code);
    expect(JSON.parse(detail.input?.text ?? "")).toEqual({ code });
    expect(detail).not.toHaveProperty("programKind");
  });
});

describe("a Code Mode program row is named by the calls the runtime reports", () => {
  // OpenCode 2.4.2 lists the nested calls an `execute` program made in `metadata.toolCalls`
  // (measured on a real automation run, 2026-11-29): that is what ran, not what the source mentions.
  const ran = (metadata: unknown, code = "return 1;"): ReturnType<typeof openCodeToolDetail> => {
    const state = { status: "completed", input: { code }, metadata };
    return openCodeToolDetail("execute", shellPart(state), state, "succeeded");
  };
  const call = (tool: unknown): unknown => ({ tool, status: "completed", input: {} });

  it("names a schedule change when one call was an automation", () => {
    expect(ran({ toolCalls: [call("automation.create")], truncated: false })).toMatchObject({
      programKind: "schedule",
    });
    expect(ran({ toolCalls: [call("shell"), call("automation.delete")] }).programKind).toBe(
      "schedule",
    );
  });

  it("names a program that only listed or read schedules a tool, not a schedule change", () => {
    expect(ran({ toolCalls: [call("automation.list"), call("automation.get")] }).programKind).toBe(
      "tool",
    );
    expect(
      ran({ toolCalls: [call("automation.list"), call("automation.pause")] }).programKind,
    ).toBe("schedule");
  });

  // Review 2026-11-29: a denied or failed nested automation write inside a program that itself
  // completed changed no schedule, so the row must not claim one.
  it.each(["error", "running", undefined])(
    "names a program whose automation write ended %s a tool, not a schedule change",
    (status) => {
      const write = { tool: "automation.create", input: {}, ...(status ? { status } : {}) };
      expect(ran({ toolCalls: [write] }).programKind).toBe("tool");
      expect(ran({ toolCalls: [write, call("shell")] }).programKind).toBe("command");
    },
  );

  // Review 2026-11-29: the pinned Code Mode runtime sets no nested-call limit, so a schedule write
  // after many reads still names the row, wherever it stands in the reported order.
  it("names a schedule change made after more than 64 other calls", () => {
    const reads = Array.from({ length: 64 }, () => call("automation.list"));
    expect(ran({ toolCalls: [...reads, call("automation.create")] }).programKind).toBe("schedule");
    expect(ran({ toolCalls: [...reads, call("shell")] }).programKind).toBe("command");
    const unnamed = Array.from({ length: 64 }, () => ({}));
    expect(ran({ toolCalls: [...unnamed, call("automation.create")] }).programKind).toBe(
      "schedule",
    );
  });

  it("names a command when one call ran a shell, else a tool", () => {
    expect(ran({ toolCalls: [call("fixture.echo"), call("shell")] }).programKind).toBe("command");
    expect(ran({ toolCalls: [call("fixture.echo")] }).programKind).toBe("tool");
  });

  it.each([
    ["no metadata", undefined],
    ["no call list", { truncated: false }],
    ["an empty call list", { toolCalls: [] }],
    ["calls without a tool name", { toolCalls: [{}, null, 7, call(3)] }],
    ["a list that is no array", { toolCalls: { tool: "automation.create" } }],
  ])("names no kind for %s, whatever the source mentions", (_name, metadata) => {
    const detail = ran(metadata, 'return await tools.automation.create({ name: "x" });');
    expect(detail).not.toHaveProperty("programKind");
  });

  it("names no kind on any other tool, and carries nothing of a call's input", () => {
    const state = {
      status: "completed",
      input: { command: "ls" },
      metadata: { toolCalls: [{ tool: "automation.create", input: { prompt: "SECRET_BODY" } }] },
    };
    expect(openCodeToolDetail("shell", shellPart(state), state, "succeeded")).not.toHaveProperty(
      "programKind",
    );
    const detail = ran({
      toolCalls: [{ tool: "automation.create", input: { prompt: "SECRET_BODY" } }],
    });
    expect(JSON.stringify(detail)).not.toContain("SECRET_BODY");
  });
});

describe("a file change's line counts", () => {
  const edit = (name: string, diff: unknown): ReturnType<typeof openCodeToolDetail> =>
    openCodeToolDetail(
      name,
      { type: "tool", id: "call", name },
      { status: "completed", input: { filePath: "src/a.ts" }, metadata: { diff } },
      "succeeded",
    );
  // A long edit: the row's preview keeps only its ends, the counts still cover every hunk line.
  const long = [
    "Index: src/a.ts",
    "===================================================================",
    "--- src/a.ts",
    "+++ src/a.ts",
    "@@ -1,40 +1,41 @@",
    ...Array.from({ length: 40 }, (_, index) => `-old ${String(index)}`),
    ...Array.from({ length: 41 }, (_, index) => `+new ${String(index)}`),
    "\\ No newline at end of file",
  ].join("\n");

  it("counts every added and removed line of the whole diff, not of the preview", () => {
    const detail = edit("edit", long);
    expect(detail).toMatchObject({ addedLineCount: 41, removedLineCount: 40 });
    expect(detail.output?.hiddenLineCount).toBeGreaterThan(0);
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
  });

  it("reads each hunk for the lines its header declares, so a second file's header is no change", () => {
    const twoFiles = [
      "--- a/x.ts",
      "+++ b/x.ts",
      "@@ -1,2 +1,2 @@",
      " keep",
      "--- removed line that looks like a header",
      "+++ added line that looks like a header",
      "--- a/y.ts",
      "+++ b/y.ts",
      "@@ -3 +3,2 @@",
      " same",
      "+one",
    ].join("\n");
    expect(edit("patch", twoFiles)).toMatchObject({ addedLineCount: 2, removedLineCount: 1 });
  });

  it("counts nothing for another tool, a missing diff or a diff without changes", () => {
    expect(edit("read", long)).not.toHaveProperty("addedLineCount");
    expect(edit("write", undefined)).not.toHaveProperty("addedLineCount");
    expect(edit("edit", "--- a\n+++ b\n@@ -1 +1 @@\n same")).not.toHaveProperty("addedLineCount");
  });

  it("rejects counts that do not come as a pair", () => {
    expect(isCodingSafeActivityToolPresentation({ addedLineCount: 3 })).toBe(false);
    expect(isCodingSafeActivityToolPresentation({ addedLineCount: 3, removedLineCount: -1 })).toBe(
      false,
    );
    expect(isCodingSafeActivityToolPresentation({ addedLineCount: 0, removedLineCount: 2 })).toBe(
      true,
    );
  });
});

// #4698 review: a Keiko-managed recall row shows its state, the question and the closed count; the
// recalled text reaches the person only through the run's revalidated Memory view.
describe("a managed memory recall row", () => {
  const recalled = JSON.stringify({
    outcome: "succeeded",
    contentTrust: "untrusted-memory-text",
    memoryCount: 2,
    text: '<untrusted-memory>\n- the team uses tabs "memoryCount":9,\n</untrusted-memory>',
  });
  const state = {
    status: "completed",
    input: { question: "Which indentation?" },
    content: [{ type: "text", text: recalled }],
  };
  const part = { type: "tool", id: "call", name: "keiko-memory_memory.recall", time: {}, state };

  // The model writes the question and can quote remembered text from the run's context into it,
  // so the row carries neither the question nor the recalled text.
  it("carries the count but never the question or the recalled text", () => {
    const detail = openCodeToolDetail(part.name, part, state, "succeeded");
    expect(detail.memoryRecallCount).toBe(2);
    expect(detail.output).toBeUndefined();
    expect(detail.input).toBeUndefined();
    expect(JSON.stringify(detail)).not.toContain("the team uses tabs");
    expect(JSON.stringify(detail)).not.toContain("Which indentation?");
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
  });

  it("names no count for a result that is not the recall's own", () => {
    const foreign = { ...state, content: [{ type: "text", text: '{"memoryCount":3}' }] };
    const detail = openCodeToolDetail(part.name, part, foreign, "succeeded");
    expect(detail.memoryRecallCount).toBeUndefined();
    expect(detail.output).toBeUndefined();
  });

  it("shows no error text on a failed recall, whatever the runtime reported", () => {
    const failed = {
      status: "error",
      input: { question: "Which indentation?" },
      error: { type: "unknown", message: "the team uses tabs" },
    };
    const detail = openCodeToolDetail(part.name, part, failed, "failed");
    expect(detail.errorText).toBeUndefined();
    expect(JSON.stringify(detail)).not.toContain("the team uses tabs");
  });

  it("keeps the ordinary result of a server the run configured under that name", () => {
    const detail = openCodeToolDetail(part.name, part, state, "succeeded", {
      managedMemoryRecall: false,
    });
    expect(detail.memoryRecallCount).toBeUndefined();
    expect(detail.output?.head).toContain("the team uses tabs");
  });
});

// #4698 review: a Code Mode program can call Keiko's recall inside its `execute` row, whose result,
// error and source then carry the recalled text. Such a row shows its kind, state and timing only.
describe("a Code Mode program that may have recalled memory", () => {
  const recalled = "the team uses tabs";
  function program(metadata: unknown): Readonly<Record<string, unknown>> {
    return {
      status: "completed",
      input: { code: `return await tools.keiko_memory.recall({ question: "${recalled}?" });` },
      content: [{ type: "text", text: recalled }],
      ...(metadata === undefined ? {} : { metadata }),
    };
  }
  const part = { type: "tool", id: "call", name: "execute", time: { start: 1, end: 5 } };

  it.each([
    "keiko-memory_memory.recall",
    "keiko-memory.memory.recall",
    "keiko_memory_memory_recall",
  ])("keeps the recalled text off a program that called %s", (tool) => {
    const state = program({ toolCalls: [{ tool: "shell" }, { tool, status: "completed" }] });
    const detail = openCodeToolDetail("execute", part, state, "succeeded");
    expect(JSON.stringify(detail)).not.toContain(recalled);
    expect(detail.output).toBeUndefined();
    expect(detail.input).toBeUndefined();
    expect(detail.programKind).toBe("command");
    expect(isCodingSafeActivityToolPresentation(detail)).toBe(true);
  });

  it("holds a running program whose source names the recall server before calls are reported", () => {
    const running = { status: "running", input: program(undefined).input };
    const detail = openCodeToolDetail("execute", part, running, "running");
    expect(detail).toEqual({ textsWithheld: true });
  });

  it("treats a direct recall tool in any spelling as Keiko's recall", () => {
    const state = { status: "completed", input: { question: "q" }, content: [] };
    const detail = openCodeToolDetail("keiko_memory_memory_recall", part, state, "succeeded");
    expect(detail).toMatchObject({ textsWithheld: true });
    expect(detail.input).toBeUndefined();
  });

  it("keeps the input and output of a program that reports no nested call (owner decision)", () => {
    const detail = openCodeToolDetail("execute", part, program(undefined), "succeeded");
    expect(JSON.stringify(detail)).toContain(recalled);
  });

  it("keeps the error text off a failed program that called the recall", () => {
    const failed = {
      status: "error",
      input: { code: "return 1;" },
      error: { type: "unknown", message: recalled },
      metadata: { toolCalls: [{ tool: "keiko-memory_memory.recall" }] },
    };
    const detail = openCodeToolDetail("execute", part, failed, "failed");
    expect(JSON.stringify(detail)).not.toContain(recalled);
  });

  it("shows a program's ordinary result when it reports no recall call", () => {
    const state = program({ toolCalls: [{ tool: "shell" }, { tool: "keiko-memoryx_other" }] });
    const detail = openCodeToolDetail("execute", part, state, "succeeded");
    expect(JSON.stringify(detail)).toContain(recalled);
  });

  it("shows a program's ordinary result where the run configured its own server of that name", () => {
    const state = program({ toolCalls: [{ tool: "keiko-memory_memory.recall" }] });
    const detail = openCodeToolDetail("execute", part, state, "succeeded", {
      managedMemoryRecall: false,
    });
    expect(JSON.stringify(detail)).toContain(recalled);
  });
});

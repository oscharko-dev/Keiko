import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { OPENCODE_PINNED_VERSION } from "./coding-runtime/opencodeToolSchemas.js";
import {
  detectTextualToolCall,
  foldDiscardedAttempt,
  LiveTextHold,
  TEXTUAL_TOOL_CALL_HOLD_LIMIT_CHARS,
  TEXTUAL_TOOL_CALL_RETRY_HINT,
  textualToolCallForm,
  toolIndex,
  withDiscardedAttempts,
  withTextualToolCallHint,
} from "./coding-textual-tool-call.js";

// The REAL catalog the native sidecar sees: the tool names and parameter schemas of the pinned
// OpenCode advertisement (`todowrite`, not `todo`; `path`, not `filePath`).
const REAL_TOOLS = JSON.parse(
  readFileSync(
    new URL(
      `./coding-runtime/opencodeToolSchemas.opencode-${OPENCODE_PINNED_VERSION}-advertised.fixture.json`,
      import.meta.url,
    ),
    "utf8",
  ),
) as readonly { readonly name: string; readonly parameters: Record<string, unknown> }[];
const TOOLS = toolIndex(REAL_TOOLS);

// The answer observed live (M-1, Gemma 4 31B): a plan written as `<todo>` elements, then the call.
const OBSERVED_ANSWER = `<todo> <todo content="Verify the fix by running npm test" status="in_progress"/> <todo content="Commit the fix" status="pending"/> </todo>\n<shell command="npm test | tail -n 1" />`;

describe("an element with attributes that no tool parameter carries", () => {
  it("is ordinary XML, not a tool call", () => {
    const tools = toolIndex([
      { name: "task", parameters: { type: "object", properties: { description: {} } } },
    ]);
    expect(
      detectTextualToolCall('<task id="delivery">Quarterly planning</task>', tools),
    ).toBeUndefined();
    expect(detectTextualToolCall('<task description="Quarterly planning" />', tools)).toBeDefined();
  });
});

describe("detectTextualToolCall", () => {
  it.each([
    ["an XML element named after a tool (the live Gemma turn)", OBSERVED_ANSWER, "named-element"],
    [
      "an attribute value that contains a closing angle bracket",
      `<shell command="a > b" />`,
      "named-element",
    ],
    [
      "an element whose body names a parameter",
      `<edit>\n<path>a.ts</path>\n<oldString>x</oldString>\n</edit>`,
      "named-element",
    ],
    [
      "a tool_call wrapper around a JSON call",
      `<tool_call>\n{"name": "shell", "arguments": {"command": "npm test"}}\n</tool_call>`,
      "wrapper-element",
    ],
    [
      "a function tag with parameters",
      `<function=shell>\n<parameter=command>npm test</parameter>\n</function>`,
      "function-tag",
    ],
    [
      "an unlabelled fence that is the whole answer",
      '```\n{"name":"edit","arguments":{"path":"a.ts"}}\n```',
      "json-call",
    ],
    [
      "a tool label followed by fence metadata",
      '```XML filename=example.xml\n{"name":"read","arguments":{"path":"a.ts"}}\n```',
      "json-call",
    ],
    [
      "a bare OpenAI-shaped JSON call",
      `{"type":"function","function":{"name":"shell","arguments":{}}}`,
      "json-call",
    ],
    ["a mixed-case tool name", `<SHELL command="ls"/>`, "named-element"],
  ])("detects %s", (_label, text, form) => {
    expect(detectTextualToolCall(text, TOOLS)).toBe(form);
  });

  it.each([
    [
      "prose that mentions a div",
      "Use a <div> element for the wrapper, then style the <span> inside it.",
    ],
    [
      "a code block with XML",
      'Here is the markup:\n```xml\n<div class="a"><span>hi</span></div>\n```\nIt renders a box.',
    ],
    ["markup naming an unknown tool", `<launch_missiles target="x" />`],
    [
      "a wrapper naming an unknown tool",
      `<tool_call>{"name":"unknown","arguments":{}}</tool_call>`,
    ],
    ["a JSON call to an unknown tool", '```\n{"name":"unknown","arguments":{}}\n```'],
    ["JSON that is not a call", '```\n{"name":"shell","note":"x"}\n```'],
    [
      "a json-labelled fence showing a call, even as the whole answer",
      '```json\n{"name":"shell","arguments":{"command":"ls"}}\n```',
    ],
    [
      "a hyphenated XML example label",
      '```xml-demo\n{"name":"read","arguments":{"path":"a.ts"}}\n```',
    ],
    [
      "a punctuated XML example label",
      '```{.xml}\n{"name":"read","arguments":{"path":"a.ts"}}\n```',
    ],
    [
      "a one-line json fence showing a call",
      '```json {"name":"shell","arguments":{"command":"ls"}}```',
    ],
    [
      "a tool element inside an xml fence among prose",
      'Call it like this:\n```xml\n<read path="a.ts"/>\n```',
    ],
    [
      "a tool element inside a fence that is not the whole answer",
      '```xml\n<read path="a.ts"/>\n```\nThat reads the file.',
    ],
    [
      "an explanation of a tool call",
      `To read a file, the model writes <read path="src/a.ts" /> and the runtime answers with the content of that file, which it then reads.`,
    ],
    ["a prompt template", `<subagent>Summarise the repository</subagent>`],
    [
      "a plan element beside no call",
      `<todo content="Verify the fix" status="in_progress"/> <todo content="Commit" status="pending"/>`,
    ],
    ["a case-folding answer that is prose", `İİİ ${"x".repeat(50)} <SHELL> is a tool`],
    ["a bare tool-named tag", `<shell>`],
    ["an empty tool-named element", `<read/>`],
    [
      "prose that merely names a tag in a long answer",
      `The ${"explanation goes on and on. ".repeat(20)} Remember that <shell command="x"/> is the tool.`,
    ],
    ["a short lead-in beside the markup", `Let me run the tests.\n<shell command="npm test" />`],
    ["empty text", "   "],
  ])("does not detect %s", (_label, text) => {
    expect(detectTextualToolCall(text, TOOLS)).toBeUndefined();
  });

  it("counts the plan elements beside a call, and only beside one", () => {
    const plan = `<todo content="Verify" status="pending"/>\n<shell command="npm test" />`;
    expect(detectTextualToolCall(plan, TOOLS)).toBe("named-element");
    expect(detectTextualToolCall(OBSERVED_ANSWER, toolIndex([]))).toBeUndefined();
  });

  it("keeps indexes aligned when lower-casing would change the length", () => {
    expect(
      detectTextualToolCall(`İİİİİİİİİİİİİİİİİİİİİİİİİİİİ <shell command="ls" />`, TOOLS),
    ).toBeUndefined();
    expect(detectTextualToolCall(`<SHELL COMMAND="ls" />`, TOOLS)).toBe("named-element");
  });

  it("never detects without an advertised tool", () => {
    expect(detectTextualToolCall(`<shell command="ls" />`, toolIndex([]))).toBeUndefined();
  });

  it("does not analyse an answer longer than a tool call can be", () => {
    expect(
      detectTextualToolCall(`<shell command="ls" />${" ".repeat(40_000)}x`, TOOLS),
    ).toBeUndefined();
  });
});

// Lab run 2026-12-12 (Gemma, five parallel Workbenches): two runs ended "succeeded" on answers
// that only wrote a Code Mode call as text, one with Gemma's own turn token after it and once with
// an invented result element. The element named after a one-parameter tool carries the argument
// as its body; the model's turn tokens beside a call are markup too.
describe("a call written as the body of a one-parameter tool's element", () => {
  const LAB_ANSWERS = [
    '<execute> await tools["lab-4"].lab_marker() </execute><tool_call|>',
    '<execute>\nawait tools["lab-2"].lab_marker();\n</execute>\n<|tool_call>',
    '<execute>return await tools["lab-1"].lab_marker()</execute>',
  ];

  it.each(LAB_ANSWERS)("is a textual tool call: %s", (answer) => {
    expect(detectTextualToolCall(answer, TOOLS)).toBe("named-element");
  });

  it("stays prose when the element is only mentioned, empty or a tool has several parameters", () => {
    expect(
      detectTextualToolCall(
        "I will now run the marker tool with <execute>, then report what it returned to you in detail.",
        TOOLS,
      ),
    ).toBeUndefined();
    expect(detectTextualToolCall("<execute></execute>", TOOLS)).toBeUndefined();
    expect(detectTextualToolCall("<shell>npm test</shell>", TOOLS)).toBeUndefined();
    expect(detectTextualToolCall("<tool_call|>", TOOLS)).toBeUndefined();
  });

  it.each([
    "<execute>Run it (see docs)</execute>",
    "<execute>Call foo(bar) and then report</execute>",
    "<execute>some prose here</execute>",
    '<execute id="x">await tools["lab-4"].lab_marker()</execute>',
    "Use <|im_end|> as a stop token and <tool_call|> as the call marker in the template.",
  ])("stays prose for %s", (answer) => {
    expect(detectTextualToolCall(answer, TOOLS)).toBeUndefined();
  });
});

describe("textualToolCallForm", () => {
  const markup = `<shell command="ls" />`;
  const base = { content: markup, finishReason: "stop" as const, toolCalls: [] };

  it("requires a normal finish with no native tool call", () => {
    expect(textualToolCallForm(base, TOOLS)).toBe("named-element");
    expect(textualToolCallForm({ ...base, finishReason: "length" }, TOOLS)).toBeUndefined();
    expect(
      textualToolCallForm(
        { ...base, toolCalls: [{ id: "c", name: "shell", arguments: {} }] },
        TOOLS,
      ),
    ).toBeUndefined();
  });
});

describe("withTextualToolCallHint", () => {
  const tool = (content: string): { role: "tool"; content: string; toolCallId: string } => ({
    role: "tool",
    content,
    toolCallId: "c",
  });

  it("appends the correction to the last message and keeps every earlier byte", () => {
    const original = {
      messages: [
        { role: "system" as const, content: "Be brief." },
        { role: "user" as const, content: "hi" },
        tool("result"),
      ],
    };
    const hinted = withTextualToolCallHint(original);
    expect(hinted.messages.slice(0, -1)).toEqual(original.messages.slice(0, -1));
    expect(hinted.messages.at(-1)).toEqual({
      role: "tool",
      content: `result\n\n${TEXTUAL_TOOL_CALL_RETRY_HINT}`,
      toolCallId: "c",
    });
    expect(hinted.messages).toHaveLength(original.messages.length);
    expect(original.messages[2]?.content).toBe("result");
  });

  it("appends to a last user message without adding a second consecutive user message", () => {
    const hinted = withTextualToolCallHint({
      messages: [{ role: "user" as const, content: "hi" }],
    });
    expect(hinted.messages).toEqual([
      { role: "user", content: `hi\n\n${TEXTUAL_TOOL_CALL_RETRY_HINT}` },
    ]);
  });

  it("adds a short user message after a last message that cannot carry text", () => {
    const hinted = withTextualToolCallHint({
      messages: [
        { role: "user" as const, content: "hi" },
        { role: "assistant" as const, content: "partial" },
      ],
    });
    expect(hinted.messages.at(-1)).toEqual({ role: "user", content: TEXTUAL_TOOL_CALL_RETRY_HINT });
    expect(hinted.messages).toHaveLength(3);
  });
});

describe("withDiscardedAttempts", () => {
  const usage = {
    requestId: "fixture",
    promptTokens: 10,
    completionTokens: 4,
    latencyMs: 1,
    costClass: "low" as const,
  };
  const response = {
    modelId: "m",
    content: "ok",
    finishReason: "stop" as const,
    toolCalls: [],
    structuredOutput: null,
    usage,
  };

  it("counts the discarded attempts beside the answer's own", () => {
    const tally = { attemptCount: 0, promptTokens: 0, completionTokens: 0 };
    expect(withDiscardedAttempts(response, tally)).toBe(response);
    foldDiscardedAttempt(tally, response);
    foldDiscardedAttempt(tally, response);
    expect(
      withDiscardedAttempts(
        {
          ...response,
          discardedAttemptUsage: { attemptCount: 1, promptTokens: 5, completionTokens: 1 },
        },
        tally,
      ).discardedAttemptUsage,
    ).toEqual({ attemptCount: 3, promptTokens: 25, completionTokens: 9 });
  });
});

describe("a discarded response that already carries discarded attempts", () => {
  it("folds its nested attempts into the recovery tally", () => {
    const usage = {
      requestId: "fixture",
      promptTokens: 10,
      completionTokens: 2,
      totalTokens: 12,
      latencyMs: 1,
      costClass: "low" as const,
    };
    const tally = { attemptCount: 0, promptTokens: 0, completionTokens: 0 };
    foldDiscardedAttempt(tally, {
      usage,
      discardedAttemptUsage: {
        attemptCount: 2,
        promptTokens: 7,
        completionTokens: 3,
        unknownPromptCount: 1,
      },
    });
    expect(tally).toEqual({
      attemptCount: 3,
      promptTokens: 17,
      completionTokens: 5,
      unknownPromptCount: 1,
    });
  });
});

describe("tool-shaped markup the answer quotes as code", () => {
  it.each([
    ["an inline code span", 'Write `<shell command="ls" />` to list files.'],
    ["an inline code span that is the whole answer", '`<shell command="ls" />`'],
    ["an inline code span around an element body", "`<edit><path>a.ts</path></edit>`"],
    ["a double-backtick code span", 'Use ``<shell command="ls" />`` here.'],
    ["a tilde fence", '~~~\n<shell command="ls" />\n~~~'],
    [
      "a tilde fence around a long element",
      '~~~\n<shell command="npm run test --workspace @oscharko-dev/keiko-server" />\n~~~',
    ],
    ["an unclosed tilde fence", '~~~xml\n<shell command="ls" />'],
    [
      "an indented tilde fence",
      '   ~~~~\n<shell command="npm run test --workspace @oscharko-dev/keiko-server" />\n   ~~~~',
    ],
    ["a JSON example in a tilde fence", '~~~\n{"name":"shell","arguments":{}}\n~~~'],
  ])("is never a call inside %s", (_label, text) => {
    expect(detectTextualToolCall(text, TOOLS)).toBeUndefined();
  });

  // #4698 review (4908304505): CommonMark code spans may cross a line break inside their
  // paragraph and pair runs of equal length, so a multi-line inline example stays literal.
  it("keeps a multi-line inline code example literal, by CommonMark's span rules", () => {
    for (const answer of [
      '`\n<shell command="npm test --workspace keiko" />\n`',
      'Write it as `<shell\ncommand="npm test --workspace keiko" />` in the prompt.',
      'Use ``<shell command="a`b" />`` with a backtick inside.',
      'Run:\n```bash\n~~~\n```\nand `<shell\ncommand="ls" />` is the shape.',
    ]) {
      expect(detectTextualToolCall(answer, TOOLS)).toBeUndefined();
    }
  });

  // #4698 review (4909550843): an element's closing tag was paired with the last one of its name
  // anywhere, so two separate examples made one match that no code range held, and the answer was
  // read as a call.
  it("keeps repeated examples in separate code ranges literal", () => {
    for (const answer of [
      "```xml\n<edit><path>a.ts</path></edit>\n```\n```xml\n<edit><path>b.ts</path></edit>\n```",
      "`<edit><path>a.ts</path></edit>`\n`<edit><path>b.ts</path></edit>`",
      "~~~\n<shell><command>ls</command></shell>\n~~~\n~~~\n<shell><command>pwd</command></shell>\n~~~",
    ]) {
      expect(detectTextualToolCall(answer, TOOLS)).toBeUndefined();
    }
  });

  // #4698 review (4909550855): the answer was trimmed before its layout was read, so an indented
  // CommonMark code block lost its indentation and its example was read as a call.
  it("keeps a tag named in prose apart from the closed example that follows it", () => {
    for (const answer of [
      "Use <edit> like this:\n\n```xml\n<edit><path>a.ts</path></edit>\n```\nthen run the tests.",
      "Use <edit> like `<edit><path>a.ts</path></edit>` and then run the tests again.",
      // A closed example that ends the answer is still an example.
      "<edit> takes a path: `<edit><path>a.ts</path></edit>`",
      "<edit> takes a path:\n\n```xml\n<edit><path>a.ts</path></edit>\n```",
    ]) {
      expect(detectTextualToolCall(answer, TOOLS)).toBeUndefined();
    }
  });

  it("keeps an indented code block literal", () => {
    for (const answer of [
      '    <shell command="npm test --workspace keiko-server" />',
      "\t<edit><path>a.ts</path></edit>",
      'Example:\n\n    <shell command="npm test --workspace keiko-server" />\n',
      '    {"name":"shell","arguments":{"command":"ls"}}',
    ]) {
      expect(detectTextualToolCall(answer, TOOLS)).toBeUndefined();
    }
    // A paragraph's indented continuation line is no code block, and a call indented up to three
    // spaces is still a call.
    expect(detectTextualToolCall('   <shell command="npm test --workspace keiko" />', TOOLS)).toBe(
      "named-element",
    );
    expect(
      detectTextualToolCall('\n\n```\n{"name":"edit","arguments":{"path":"a.ts"}}\n```\n', TOOLS),
    ).toBe("json-call");
  });

  // #4698 lab audit of 271831523: a call opened outside code was closed at the start of the first
  // code range inside its own argument, so every call whose argument held a backtick, a fence or an
  // indented line lost its closing tag and its markup became the final answer again (M-1).
  const markdownWithFence = "# Notes\n\n```ts\nconst a = 1;\n```\n\nDone.";
  const pythonWithIndent = "def main():\n    pass\n\n    print('x')\n";
  it.each([
    ["named-element", "<subagent><prompt>Read `src/a.ts` and fix it</prompt></subagent>"],
    [
      "wrapper-element",
      '<tool_call>{"name":"shell","arguments":{"command":"echo `date` > out.txt"}}</tool_call>',
    ],
    [
      "function-tag",
      "<function=shell><parameter=command>echo `date` > out.txt</parameter></function>",
    ],
    [
      "named-element",
      `<write><path>NOTES.md</path><content>${markdownWithFence}</content></write>`,
    ],
    ["named-element", `<write><path>main.py</path><content>${pythonWithIndent}</content></write>`],
    ["named-element", "<execute>await tools.shell({ command: `npm test` })</execute>"],
    // Adversarial variants of the same class: several code ranges, an unclosed backtick, a tilde
    // fence, code right before the closing tag, and a call after a quoted example.
    ["named-element", "<shell><command>git log `a` `b` ``c``</command></shell>"],
    ["named-element", "<write><path>a.md</path><content>~~~\nx\n~~~</content></write>"],
    ["named-element", "<write><path>a.md</path><content>tick ` only</content></write>"],
    // A fence the argument leaves open ends at the call's own closing tag: the model's turn token,
    // a second call or a plan element after it is still markup.
    [
      "named-element",
      "<write><path>a.md</path><content>```\nconst a = 1;\n```</content></write><tool_call|>",
    ],
    [
      "named-element",
      "<write><path>a.md</path><content>~~~\nx\n~~~</content></write>\n<|tool_call>",
    ],
    [
      "named-element",
      '<write><path>a.md</path><content>```\nx\n```</content></write>\n<shell command="npm test --workspace keiko-server" />',
    ],
    [
      "named-element",
      "<write><path>a.py</path><content>x = 1\n\n    y = 2</content></write><tool_call|>",
    ],
    ["named-element", "<write><path>a.py</path><content>x = 1\n\n    y = 2</content></write>"],
    [
      "named-element",
      "<write><path>a.md</path><content>```\n<edit>x</edit>\n```</content></write>",
    ],
    [
      "function-tag",
      "<function=write><parameter=path>a.py</parameter><parameter=content>x = 1\n\n    y = 2\n</parameter></function>",
    ],
    [
      "named-element",
      "`ls`\n<shell><command>echo `date` && npm test --workspace keiko-server</command></shell>",
    ],
  ])("still detects a %s call whose argument holds code: %s", (form, answer) => {
    expect(detectTextualToolCall(answer, TOOLS)).toBe(form);
  });

  it("still detects a bare call and a triple-backtick tool fence beside quoted code", () => {
    expect(detectTextualToolCall('<shell command="ls" />', TOOLS)).toBe("named-element");
    expect(
      detectTextualToolCall('`ls`\n<shell command="npm test --workspace keiko" />', TOOLS),
    ).toBe("named-element");
    // Backticks in other paragraphs pair with nothing across the blank lines.
    expect(
      detectTextualToolCall('`\n\n<shell command="npm test --workspace keiko" />\n\n`', TOOLS),
    ).toBe("named-element");
    // A backtick fence's tilde line opens nothing, so the call after the fence still counts.
    expect(
      detectTextualToolCall(
        '```\n~~~\n```\n<shell command="npm test --workspace keiko-server --run all" />',
        TOOLS,
      ),
    ).toBe("named-element");
    // A backtick run without a partner of its length is literal and quotes nothing.
    expect(
      detectTextualToolCall('``\n<shell command="npm test --workspace keiko-server" />\n`', TOOLS),
    ).toBe("named-element");
    expect(
      detectTextualToolCall(
        '~~~\nls\n~~~\n<shell command="npm test --workspace keiko-server" />',
        TOOLS,
      ),
    ).toBe("named-element");
    expect(
      detectTextualToolCall('```\n{"name":"edit","arguments":{"path":"a.ts"}}\n```', TOOLS),
    ).toBe("json-call");
  });
});

describe("LiveTextHold", () => {
  it("holds an answer that begins with a tag naming an advertised tool", () => {
    const hold = new LiveTextHold(true, TOOLS);
    expect(hold.push("<sh")).toBe("");
    expect(hold.push('ell command="x" />')).toBe("");
    expect(hold.isHolding).toBe(true);
    expect(hold.release()).toBe('<shell command="x" />');
    expect(hold.push("later")).toBe("later");
  });

  it("holds a chat template's turn token written on the same line as the call", () => {
    for (const token of ["<tool_call|>", "<|tool_call>"]) {
      const hold = new LiveTextHold(true, TOOLS);
      expect(hold.push(`${token}<shell command="ls" />`)).toBe("");
      expect(hold.isHolding).toBe(true);
    }
    const split = new LiveTextHold(true, TOOLS);
    expect(split.push("<tool_")).toBe("");
    expect(split.push('call|><shell command="ls" />')).toBe("");
    expect(split.isHolding).toBe(true);
    const pipeFirst = new LiveTextHold(true, TOOLS);
    expect(pipeFirst.push("<|")).toBe("");
    expect(pipeFirst.isHolding).toBe(false);
    expect(pipeFirst.push('tool_call><shell command="ls" />')).toBe("");
    expect(pipeFirst.isHolding).toBe(true);
  });

  it("holds the observed plan-then-call answer and a wrapper tag from the first character", () => {
    const observed = new LiveTextHold(true, TOOLS);
    expect(observed.push(OBSERVED_ANSWER.slice(0, 20))).toBe("");
    expect(observed.push(OBSERVED_ANSWER.slice(20))).toBe("");
    expect(observed.release()).toBe(OBSERVED_ANSWER);
    const wrapper = new LiveTextHold(true, TOOLS);
    expect(wrapper.push("\n <tool_call>")).toBe("\n ");
    expect(wrapper.isHolding).toBe(true);
    const named = new LiveTextHold(true, TOOLS);
    expect(named.push("<function=shell>")).toBe("");
    expect(named.isHolding).toBe(true);
  });

  it("streams a plain prose answer once its first line has ended", () => {
    const hold = new LiveTextHold(true, TOOLS);
    expect(hold.push("Running ")).toBe("");
    expect(hold.push("the tests now.\n")).toBe("");
    expect(hold.push("Done")).toBe("Running the tests now.\nDone");
    expect(hold.isHolding).toBe(false);
    expect(hold.push("<shell />\n```json\n{}\n```")).toBe("<shell />\n```json\n{}\n```");
  });

  it("streams a long first line without waiting for its newline", () => {
    const hold = new LiveTextHold(true, TOOLS);
    const line = "word ".repeat(40);
    expect(line.length).toBeGreaterThan(160);
    expect(hold.push(line.slice(0, 100))).toBe("");
    expect(hold.push(line.slice(100))).toBe(line);
    expect(hold.push(" more")).toBe(" more");
    expect(hold.isHolding).toBe(false);
  });

  it("holds a short preface together with the tool call that follows it", () => {
    const hold = new LiveTextHold(true, TOOLS);
    expect(hold.push("Ok.")).toBe("");
    expect(hold.push('\n<shell command="ls" />')).toBe("");
    expect(hold.isHolding).toBe(true);
    expect(hold.push("\n")).toBe("");
    expect(hold.release()).toBe('Ok.\n<shell command="ls" />\n');
  });

  it("holds a preface followed by a fence or an object, and waits for a tag name to finish", () => {
    const fence = new LiveTextHold(true, TOOLS);
    expect(fence.push('Sure:\n```tool\n{"name":"shell"}\n```')).toBe("");
    expect(fence.isHolding).toBe(true);
    const split = new LiveTextHold(true, TOOLS);
    expect(split.push("Ok.\n<s")).toBe("");
    expect(split.isHolding).toBe(false);
    expect(split.push("hell />")).toBe("");
    expect(split.isHolding).toBe(true);
  });

  it("forwards a held short first line when the attempt ends or the hold is released", () => {
    const single = new LiveTextHold(true, TOOLS);
    expect(single.push("Done.")).toBe("");
    expect(single.release()).toBe("Done.");
    expect(single.push("later")).toBe("later");
    const undecided = new LiveTextHold(true, TOOLS);
    expect(undecided.push("Ok.\n   ")).toBe("");
    expect(undecided.release()).toBe("Ok.\n   ");
  });

  it("never forwards a short preface whose next line starts a tool call, and restarts clean", () => {
    const hold = new LiveTextHold(true, TOOLS);
    expect(hold.push("Ok.\n")).toBe("");
    expect(hold.push('<shell command="ls" />')).toBe("");
    expect(hold.isHolding).toBe(true);
    hold.restart(true);
    expect(hold.isHolding).toBe(false);
    expect(hold.push("Fine.")).toBe("");
    expect(hold.push("\nNext")).toBe("Fine.\nNext");
  });

  it("releases a preface whose next line is not markup, as prose, at once", () => {
    const hold = new LiveTextHold(true, TOOLS);
    expect(hold.push("Ok.\nHere is the plan:")).toBe("Ok.\nHere is the plan:");
    expect(hold.isHolding).toBe(false);
    const later = new LiveTextHold(true, TOOLS);
    expect(later.push("Ok.\n   \n\n")).toBe("");
    expect(later.push("then <div>")).toBe("Ok.\n   \n\nthen <div>");
  });

  it("streams a prefaced ordinary code block once its opening line is complete", () => {
    const hold = new LiveTextHold(true, TOOLS);
    const opening = "Here is the code:\n```js\n";
    expect(hold.push(opening)).toBe(opening);
    expect(hold.push("const x = 1;")).toBe("const x = 1;");
    expect(hold.isHolding).toBe(false);
    expect(hold.push("\n```")).toBe("\n```");
  });

  it.each(["```typescript", "```xml-demo", "```{.xml}", "```json", "~~~xml"])(
    "streams a code-first %s fence before its body arrives",
    (opening) => {
      const hold = new LiveTextHold(true, TOOLS);
      expect(hold.push(opening.slice(0, 2))).toBe("");
      expect(hold.push(opening.slice(2))).toBe("");
      expect(hold.push("\n")).toBe(`${opening}\n`);
      expect(hold.push('<read path="example.txt"/>')).toBe('<read path="example.txt"/>');
      expect(hold.isHolding).toBe(false);
    },
  );

  it("keeps holding a preface followed by a fenced or bare tool-call object", () => {
    const fenced = new LiveTextHold(true, TOOLS);
    expect(fenced.push('Ok.\n```tool\n{"name":"shell",')).toBe("");
    expect(fenced.isHolding).toBe(true);
    const bare = new LiveTextHold(true, TOOLS);
    expect(bare.push('Ok.\n{\n  "tool": "shell"')).toBe("");
    expect(bare.isHolding).toBe(true);
    const tag = new LiveTextHold(true, TOOLS);
    expect(tag.push("Ok.\n```xml\n<shell command=")).toBe("");
    expect(tag.isHolding).toBe(true);
  });

  it("releases a fenced JSON block without a tool-call key once the lookahead is spent", () => {
    const hold = new LiveTextHold(true, TOOLS);
    expect(hold.push("Data:\n```tool\n{")).toBe("");
    const rows = '"a":1,'.repeat(40);
    expect(hold.push(rows)).toBe(`Data:\n\`\`\`tool\n{${rows}`);
    expect(hold.isHolding).toBe(false);
  });

  it("releases a window that waits too long for the next line", () => {
    const hold = new LiveTextHold(true, TOOLS);
    const blanks = "\n".repeat(300);
    expect(hold.push("Ok." + blanks)).toBe("Ok." + blanks);
    expect(hold.push("x")).toBe("x");
  });

  it.each([
    ["a generic type", "List<string> is fine"],
    ["a markup tag that no tool is named after", "<div>hello</div>"],
    ["a comparison", "a < b"],
    ["an inline code span", "`npm test` runs it"],
    ["a closing tag that no tool is named after", "</div>"],
  ])("does not hold an answer that begins with %s past its first line", (_label, answer) => {
    const hold = new LiveTextHold(true, TOOLS);
    expect(hold.push(`${answer}\nnext`)).toBe(`${answer}\nnext`);
    expect(hold.isHolding).toBe(false);
  });

  it("carries a tag name or a fence that is still arriving until the next characters decide", () => {
    const comparison = new LiveTextHold(true, TOOLS);
    expect(comparison.push("<")).toBe("");
    expect(comparison.push(" b\nok")).toBe("< b\nok");
    expect(comparison.isHolding).toBe(false);
    const html = new LiveTextHold(true, TOOLS);
    expect(html.push("<s")).toBe("");
    expect(html.push("tyle>\nok")).toBe("<style>\nok");
    const fence = new LiveTextHold(true, TOOLS);
    expect(fence.push("``")).toBe("");
    expect(fence.push("`xml\n")).toBe("");
    expect(fence.isHolding).toBe(true);
    const code = new LiveTextHold(true, TOOLS);
    expect(code.push("`")).toBe("");
    expect(code.push("x` is\nok")).toBe("`x` is\nok");
    const closing = new LiveTextHold(true, TOOLS);
    expect(closing.push("<")).toBe("");
    expect(closing.release()).toBe("<");
  });

  it("holds an answer that begins with a JSON object, an array or a code fence", () => {
    const braces = new LiveTextHold(true, TOOLS);
    expect(braces.push("\n{")).toBe("\n");
    expect(braces.isHolding).toBe(true);
    const array = new LiveTextHold(true, TOOLS);
    expect(array.push("[")).toBe("");
    const fence = new LiveTextHold(true, TOOLS);
    expect(fence.push("```tool\n")).toBe("");
    expect(fence.isHolding).toBe(true);
  });

  it("streams a brace, a fence or an inline backtick that follows a long first line", () => {
    const line = "a long first line of prose ".repeat(8);
    const braces = new LiveTextHold(true, TOOLS);
    expect(braces.push(line)).toBe(line);
    expect(braces.push("\n{")).toBe("\n{");
    expect(braces.isHolding).toBe(false);
    const fence = new LiveTextHold(true, TOOLS);
    expect(fence.push(`${line}\n\`\`\`x\n\`\`\``)).toBe(`${line}\n\`\`\`x\n\`\`\``);
  });

  it("passes everything through when disabled and after the hold is released by size", () => {
    const off = new LiveTextHold(false, TOOLS);
    expect(off.push("<shell />")).toBe("<shell />");
    const bounded = new LiveTextHold(true, TOOLS);
    expect(bounded.push("<shell ")).toBe("");
    const flood = "x".repeat(TEXTUAL_TOOL_CALL_HOLD_LIMIT_CHARS);
    expect(bounded.push(flood)).toBe(`<shell ${flood}`);
    expect(bounded.push("<more")).toBe("<more");
  });

  it("discards what it held when restarted for the next attempt", () => {
    const hold = new LiveTextHold(true, TOOLS);
    hold.push("<shell />");
    hold.restart(true);
    expect(hold.isHolding).toBe(false);
    expect(hold.release()).toBe("");
    hold.restart(true);
    expect(hold.push("plain\nmore")).toBe("plain\nmore");
    hold.restart(true);
    expect(hold.push("<shell />")).toBe("");
  });
});

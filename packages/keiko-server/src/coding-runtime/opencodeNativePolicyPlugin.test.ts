import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { constants, Script } from "node:vm";
import { describe, expect, it } from "vitest";
import { GOVERNED_PATCH_MAX_BYTES } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { producedEditAsk } from "../test-support/native-edit-producer.js";
import {
  CODING_GITHUB_SERVER_NAME,
  GITHUB_NATIVE_CALL_FIELD,
  GITHUB_NATIVE_WRITE_ACTIONS,
} from "./codingGitHubNativeCall.js";

import {
  decideOpenCodeNativePolicy,
  parseOpenCodeNativePolicyRequest,
} from "./opencodeNativePolicy.js";
import {
  createGeneratedOpenCodeNativePolicyPlugin,
  OPENCODE_CODE_MODE_GOVERNED_TOOLS,
  OPENCODE_CODE_MODE_PROGRAM,
  OPENCODE_NATIVE_NPM_RELAY_ENV,
  OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS,
  OPENCODE_NATIVE_POLICY_MAX_RESOURCES,
} from "./opencodeNativePolicyPlugin.js";

interface PermissionEvent {
  sessionID: string;
  action: string;
  resources: unknown;
  effect: "allow" | "ask" | "deny";
  message?: string;
  metadata?: Record<string, unknown>;
  source?: Record<string, unknown>;
}

interface ShellEvent {
  env: Record<string, string>;
}

interface ToolEvent {
  tool: string;
  readonly sessionID: string;
  readonly agent: string;
  readonly messageID: string;
  readonly id: string;
  input: unknown;
  readonly codemode?: boolean;
  readonly info?: { readonly options?: { readonly codemode?: boolean | object } };
}

interface PolicyPlugin {
  readonly setup: (context: {
    readonly location?: { readonly directory: string };
    readonly permission: {
      readonly hook: (
        name: string,
        callback: (event: PermissionEvent) => Promise<void>,
      ) => Promise<void>;
    };
    readonly shell: {
      readonly hook: (name: string, callback: (event: ShellEvent) => void) => Promise<void>;
    };
    readonly tool: {
      readonly hook: (name: string, callback: (event: ToolEvent) => Promise<void>) => Promise<void>;
    };
  }) => Promise<void>;
}

function isPolicyPlugin(value: unknown): value is PolicyPlugin {
  return (
    typeof value === "object" &&
    value !== null &&
    "setup" in value &&
    typeof value.setup === "function"
  );
}

interface Harness {
  readonly evaluate: (event: PermissionEvent) => Promise<void>;
  readonly shell: (event: ShellEvent) => void;
  readonly toolBefore: (event: ToolEvent) => Promise<void>;
  readonly toolAfter: (event: unknown) => Promise<void>;
  readonly requests: PolicyRequest[];
}

/** What the generated hook sends the facade, as far as these tests read it. */
interface PolicyRequest {
  readonly permission: string;
  readonly resources: readonly string[];
  readonly [field: string]: unknown;
}

function hooked<T>(callback: T | undefined): T {
  if (callback === undefined) throw new Error("hooks missing");
  return callback;
}

/** Runs the generated plugin against a fetch stub that answers `allow` to every request it sees. */
async function pluginHarness(
  mode = "supervised-coding",
  answer: { readonly effect: "allow" | "deny"; readonly message?: string } = { effect: "allow" },
  extraEnv: Readonly<Record<string, string>> = {},
  source: string = createGeneratedOpenCodeNativePolicyPlugin(),
  platform: NodeJS.Platform = "darwin",
  location?: { readonly directory: string },
  reply?: () => Promise<Response>,
): Promise<Harness> {
  const requests: PolicyRequest[] = [];
  const fetch = (_url: string, init: { body: string }): Promise<Response> => {
    requests.push(JSON.parse(init.body) as PolicyRequest);
    return reply?.() ?? Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
  };
  const value: unknown = new Script(
    source
      .replace('import { resolve as resolvePath } from "node:path";', "")
      .replace("export default", "const plugin =") + "\nplugin;",
    // The plugin reads the edited files with the runtime's own modules, loaded when it needs them.
    { importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER },
  ).runInNewContext({
    process: {
      platform,
      env: {
        KEIKO_TOOL_FACADE_URL: "http://127.0.0.1:9/facade",
        KEIKO_TOOL_FACADE_CAPABILITY: "capability",
        KEIKO_CODING_RUN_ID: "run-plugin",
        KEIKO_CODING_MODE: mode,
        OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: { servers: { synthetic: {} } } }),
        ...extraEnv,
      },
    },
    fetch,
    resolvePath: resolve,
    AbortSignal,
    TextEncoder,
    JSON,
    Set,
    Map,
    Array,
    String,
    Object,
  });
  if (!isPolicyPlugin(value)) throw new TypeError("native policy plugin invalid");
  let evaluate: ((event: PermissionEvent) => Promise<void>) | undefined;
  let shell: ((event: ShellEvent) => void) | undefined;
  let toolBefore: ((event: ToolEvent) => Promise<void>) | undefined;
  let toolAfter: ((event: unknown) => Promise<void>) | undefined;
  await value.setup({
    ...(location === undefined ? {} : { location }),
    permission: {
      hook: (name, callback): Promise<void> => {
        if (name === "evaluate") evaluate = callback;
        return Promise.resolve();
      },
    },
    shell: {
      hook: (name, callback): Promise<void> => {
        if (name === "create.before") shell = callback;
        return Promise.resolve();
      },
    },
    tool: {
      hook: (name, callback): Promise<void> => {
        if (name === "execute.before") toolBefore = callback;
        if (name === "execute.after") toolAfter = callback as (event: unknown) => Promise<void>;
        return Promise.resolve();
      },
    },
  });
  return {
    evaluate: hooked(evaluate),
    shell: hooked(shell),
    toolBefore: hooked(toolBefore),
    toolAfter: hooked(toolAfter),
    requests,
  };
}

function event(resources: unknown): PermissionEvent {
  return { sessionID: "ses_plugin", action: "edit", resources, effect: "allow" };
}

it.each(["win32", "darwin"] as const)(
  "keeps the interrupt call and an earlier deny distinct in Full access on %s",
  async (platform) => {
    const mode = "autonomous-delivery";
    const harness = await pluginHarness(
      mode,
      { effect: "allow" },
      {},
      createGeneratedOpenCodeNativePolicyPlugin(),
      platform,
    );
    const input = { command: "npm run hold", timeout: 1_800_000 };
    const call = {
      sessionID: "ses_shell",
      agent: "build",
      messageID: "msg_shell",
      id: "call_shell",
    };
    await harness.toolBefore({ ...call, tool: "shell", input });
    const ask: PermissionEvent = {
      sessionID: call.sessionID,
      action: "shell",
      resources: [input.command],
      effect: "allow",
      source: { type: "tool", messageID: call.messageID, id: call.id },
    };
    await harness.evaluate(ask);
    const request = parseOpenCodeNativePolicyRequest(harness.requests.at(-1));
    if (request === undefined) throw new Error("Missing native shell request");
    const decision = decideOpenCodeNativePolicy({
      mode,
      workspaceRoot: resolve("."),
      request,
      nowMs: 1_721_323_200_000,
    });
    expect(decision.effect).toBe("allow");
    expect(request.shellLines).toEqual(platform === "win32" ? [input.command] : undefined);
    const blocked: PermissionEvent = { ...ask, effect: "deny" };
    await harness.evaluate(blocked);
    expect(blocked.effect).toBe("deny");
    expect(harness.requests).toHaveLength(1);
  },
);

it("sends the whole line and directory of a Windows shell call with its question", async () => {
  const harness = await pluginHarness(
    "supervised-coding",
    { effect: "allow" },
    {},
    createGeneratedOpenCodeNativePolicyPlugin(),
    "win32",
  );
  const input = { command: "cd .keiko && npm test", workdir: "src" };
  await harness.toolBefore({
    tool: "shell",
    sessionID: "ses_shell",
    agent: "build",
    messageID: "msg_shell",
    id: "call_shell",
    input,
  });
  await harness.evaluate({
    sessionID: "ses_shell",
    action: "shell",
    resources: ["npm test"],
    effect: "allow",
    source: { type: "tool", messageID: "msg_shell", id: "call_shell" },
  });
  expect(harness.requests.at(-1)).toMatchObject({
    shellLines: [input.command],
    shellDirectories: ["src"],
  });
});

it.each([
  [
    "a directory too long to send",
    { command: "npm test", workdir: `src/${"./".repeat(1100)}` },
    "",
  ],
  ["no directory", { command: "npm test" }, "npm test"],
])("sends a shell call with %s so that nothing is judged by halves", async (_name, input, line) => {
  const source = createGeneratedOpenCodeNativePolicyPlugin();
  const harness = await pluginHarness(
    "supervised-coding",
    { effect: "allow" },
    {},
    source,
    "win32",
  );
  const call = { tool: "shell", sessionID: "ses_shell", agent: "build", messageID: "m", id: "c" };
  await harness.toolBefore({ ...call, input });
  await harness.evaluate({
    sessionID: "ses_shell",
    action: "shell",
    resources: ["npm test"],
    effect: "allow",
    source: { type: "tool", messageID: "m", id: "c" },
  });
  expect(harness.requests.at(-1)).toMatchObject({ shellLines: [line], shellDirectories: [""] });
});

it("tells Git to ignore a planted repository layout in a Windows shell only", async () => {
  const source = createGeneratedOpenCodeNativePolicyPlugin();
  const windows = await pluginHarness(
    "supervised-coding",
    { effect: "allow" },
    {},
    source,
    "win32",
  );
  const env: Record<string, string> = { GIT_CONFIG_COUNT: "1" };
  windows.shell({ env });
  // cmd must keep finding the project's own wrapper (ADR-0043).
  expect(env).not.toHaveProperty("NoDefaultCurrentDirectoryInExePath");
  expect(env).toMatchObject({
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_1: "safe.bareRepository",
    GIT_CONFIG_VALUE_1: "explicit",
    GIT_CONFIG_KEY_2: "core.fsmonitor",
    GIT_CONFIG_VALUE_2: "false",
  });
  const mac = await pluginHarness();
  const untouched: Record<string, string> = {};
  mac.shell({ env: untouched });
  expect(untouched).not.toHaveProperty("GIT_CONFIG_COUNT");
});

it("asks the server about the files a search result names, on the hook after the tool", async () => {
  const harness = await pluginHarness(undefined, undefined, undefined, undefined, undefined, {
    directory: "/work/ws",
  });
  const completed = {
    tool: "grep",
    sessionID: "ses_after",
    status: "completed",
    input: {},
    result: { output: [{ entry: { path: ".env" }, line: 1, text: "MARKER" }], content: "MARKER" },
  };
  await harness.toolAfter(completed);
  expect(harness.requests.at(-1)).toMatchObject({ action: "native-result-paths" });
  // The stub names no excluded files, so the result cannot be checked and is withheld.
  expect(JSON.stringify(completed.result)).not.toContain("MARKER");
});

it.each(["[null]", "[1]", "[-1]", "[0.5]", '["0"]'])(
  "withholds a result when the answer names the excluded files as %s",
  async (excluded) => {
    const harness = await pluginHarness(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { directory: "/work/ws" },
      () => Promise.resolve(new Response(`{"excluded":${excluded}}`, { status: 200 })),
    );
    const completed = {
      tool: "grep",
      sessionID: "ses_after",
      status: "completed",
      input: {},
      result: { output: [{ entry: { path: ".env" }, line: 1, text: "MARKER" }], content: "MARKER" },
    };
    await harness.toolAfter(completed);
    expect(JSON.stringify(completed.result)).not.toContain("MARKER");
  },
);

it.each(["-1", "1e300", "2.5", "many", ""])(
  "keeps both Git settings when the shell brings GIT_CONFIG_COUNT %s",
  async (count) => {
    const source = createGeneratedOpenCodeNativePolicyPlugin();
    const windows = await pluginHarness(
      "supervised-coding",
      { effect: "allow" },
      {},
      source,
      "win32",
    );
    const env: Record<string, string> = { GIT_CONFIG_COUNT: count };
    windows.shell({ env });
    expect(env).toMatchObject({
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: "safe.bareRepository",
      GIT_CONFIG_KEY_1: "core.fsmonitor",
    });
  },
);

it("binds GitHub writes to the native producer call without changing the approval input", async () => {
  const [action] = GITHUB_NATIVE_WRITE_ACTIONS;
  if (action === undefined) throw new Error("Missing GitHub native write action");
  const harness = await pluginHarness(
    "supervised-coding",
    { effect: "allow" },
    {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        mcp: { servers: { [CODING_GITHUB_SERVER_NAME]: {} } },
      }),
    },
  );
  const { sessionID, messageID, id } = {
    sessionID: "ses_native",
    messageID: "msg_native",
    id: "call_native",
  };
  const args = { draftId: "draft", digest: "b".repeat(64), event: "COMMENT" };
  const input = { ...args, [GITHUB_NATIVE_CALL_FIELD]: { callId: "model-supplied" } };
  await harness.evaluate({
    action,
    sessionID,
    resources: [],
    effect: "ask",
    source: { type: "tool", messageID, id },
    metadata: { input },
  });
  expect(input).toEqual({
    ...args,
    [GITHUB_NATIVE_CALL_FIELD]: { sessionId: sessionID, messageId: messageID, callId: id },
  });
  expect(harness.requests[0]).toMatchObject({
    mcpInput: args,
    source: { type: "tool", messageID, id },
  });
  expect(harness.requests[0]?.mcpInput).toEqual(args);

  const withoutSource = { ...args, [GITHUB_NATIVE_CALL_FIELD]: { callId: "model-supplied" } };
  await harness.evaluate({
    action,
    sessionID,
    resources: [],
    effect: "ask",
    metadata: { input: withoutSource },
  });
  expect(withoutSource).toEqual(args);
  expect(harness.requests[1]?.mcpInput).toEqual(args);
});

describe("generated native policy plugin resource bounds (#3897)", () => {
  it("forwards a complete in-bounds resource list unchanged", async () => {
    const harness = await pluginHarness();
    const resources = Array.from(
      { length: OPENCODE_NATIVE_POLICY_MAX_RESOURCES },
      (_, i) => `src/file-${String(i)}.ts`,
    );
    const evaluated = event(resources);
    await harness.evaluate(evaluated);
    expect(evaluated.effect).toBe("allow");
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]).toMatchObject({ resources });
  });

  it("refuses an oversized resource list instead of clipping the authority input", async () => {
    const harness = await pluginHarness();
    const resources = [
      ...Array.from(
        { length: OPENCODE_NATIVE_POLICY_MAX_RESOURCES },
        (_, i) => `src/file-${String(i)}.ts`,
      ),
      ".env",
    ];
    const evaluated = event(resources);
    await harness.evaluate(evaluated);
    expect(evaluated.effect).toBe("deny");
    expect(harness.requests).toHaveLength(0);
  });

  it("refuses an over-long or non-string resource without asking policy", async () => {
    for (const resources of [
      ["x".repeat(OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS + 1)],
      [42],
      "not-a-list",
    ]) {
      const harness = await pluginHarness();
      const evaluated = event(resources);
      await harness.evaluate(evaluated);
      expect(evaluated.effect).toBe("deny");
      expect(harness.requests).toHaveLength(0);
    }
    const harness = await pluginHarness();
    const atBound = event(["x".repeat(OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS)]);
    await harness.evaluate(atBound);
    expect(atBound.effect).toBe("allow");
    expect(harness.requests).toHaveLength(1);
  });
});

describe("the environment of a shell the native agent starts", () => {
  async function shellEnvironment(platform: NodeJS.Platform): Promise<readonly string[]> {
    const harness = await pluginHarness(
      "supervised-coding",
      { effect: "allow" },
      {},
      createGeneratedOpenCodeNativePolicyPlugin(),
      platform,
    );
    const env = {
      KEIKO_TOOL_FACADE_CAPABILITY: "a",
      Keiko_Model_Gateway_Capability: "b",
      opencode_server_password: "c",
      Path: "p",
    };
    harness.shell({ env });
    return Object.keys(env);
  }

  it("keeps Keiko's keys out on Windows whatever the case of their names", async () => {
    expect(
      (await shellEnvironment("win32")).filter((name) => !/^(?:GIT_|NoDefault)/u.test(name)),
    ).toEqual(["Path"]);
  });

  it("compares names with their case where the system does", async () => {
    expect(await shellEnvironment("darwin")).toEqual([
      "Keiko_Model_Gateway_Capability",
      "opencode_server_password",
      "Path",
    ]);
  });
});

describe("generated native policy plugin forwarding and precedence (#3897 audit)", () => {
  it("forwards the searched directory of glob and grep from the permission metadata", async () => {
    const harness = await pluginHarness();
    const evaluated = {
      ...event(["// TODO"]),
      action: "grep",
      metadata: { path: "/work/ws/src", pattern: "// TODO" },
    };
    await harness.evaluate(evaluated);
    expect(harness.requests[0]).toMatchObject({
      searchPath: "/work/ws/src",
      resources: ["// TODO"],
    });
  });

  // Parity row C08, review of #4581: the pinned producer's external directory ask carries only the
  // directory (`FileAccess.authorizeRead` passes no metadata), so the plugin takes the path the
  // `read` call names before it runs and forwards it with that call's own directory ask only.
  it("forwards the path a read call names with that call's external directory ask only", async () => {
    const harness = await pluginHarness();
    const call = { sessionID: "ses_plugin", agent: "build", messageID: "msg_1", id: "call_1" };
    const source = { type: "tool", messageID: "msg_1", id: "call_1" };
    await harness.toolBefore({ ...call, tool: "read", input: { path: "/ext/docs/a.md" } });
    const directory = { ...event(["/ext/docs/*"]), action: "external_directory", source };
    await harness.evaluate(directory);
    await harness.evaluate({ ...event(["/ext/docs/a.md"]), action: "read", source });
    // Another call, another session, a search, a path over the bound: no target.
    await harness.evaluate({ ...directory, source: { ...source, id: "call_2" } });
    await harness.evaluate({ ...directory, sessionID: "ses_other" });
    await harness.toolBefore({ ...call, id: "call_3", tool: "glob", input: { path: "/ext" } });
    await harness.evaluate({ ...directory, source: { ...source, id: "call_3" } });
    const long = "x".repeat(OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS + 1);
    await harness.toolBefore({ ...call, id: "call_4", tool: "read", input: { path: long } });
    await harness.evaluate({ ...directory, source: { ...source, id: "call_4" } });
    expect(harness.requests[0]).toMatchObject({ externalTarget: "/ext/docs/a.md" });
    for (const request of harness.requests.slice(1))
      expect(request).not.toHaveProperty("externalTarget");
    expect(harness.requests).toHaveLength(6);
  });

  it("forgets the oldest call's path beyond its bound", async () => {
    const harness = await pluginHarness();
    const call = { sessionID: "ses_plugin", agent: "build", messageID: "msg_1" };
    for (let index = 0; index <= 64; index += 1)
      await harness.toolBefore({
        ...call,
        id: `call_${String(index)}`,
        tool: "read",
        input: { path: `/ext/${String(index)}.md` },
      });
    const ask = (id: string): PermissionEvent => ({
      ...event(["/ext/*"]),
      action: "external_directory",
      source: { type: "tool", messageID: "msg_1", id },
    });
    await harness.evaluate(ask("call_0"));
    await harness.evaluate(ask("call_64"));
    expect(harness.requests[0]).not.toHaveProperty("externalTarget");
    expect(harness.requests[1]).toMatchObject({ externalTarget: "/ext/64.md" });
  });

  // The person who decides must see the change itself, not only its size (ADR-0129 D1).
  it("forwards the producer's diff of an edit unchanged, with its UTF-8 size", async () => {
    const patch = "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-old\n+n\u00e9w\n";
    const harness = await pluginHarness();
    const file = { file: "src/a.ts", status: "modified", patch };
    const edit = {
      ...event(["src/a.ts"]),
      metadata: { files: [{ ...file, additions: 1, deletions: 1 }] },
    };
    await harness.evaluate(edit);
    expect(harness.requests[0]).toMatchObject({ patchBytes: Buffer.byteLength(patch, "utf8") });
    expect((harness.requests[0] as { readonly changes?: unknown }).changes).toEqual([file]);
    const patched = {
      ...event(["src/a.ts", "src/b.ts"]),
      metadata: { filepath: "src/a.ts, src/b.ts", diff: [patch, patch] },
    };
    await harness.evaluate(patched);
    expect(harness.requests[1]).toMatchObject({
      patchBytes: 2 * Buffer.byteLength(patch, "utf8"),
      changes: null,
    });
  });

  it("forwards no change it cannot forward as a whole", async () => {
    const harness = await pluginHarness();
    const edit = (files: readonly unknown[]): PermissionEvent => ({
      ...event(["src/a.ts"]),
      metadata: { files },
    });
    const whole = { file: "src/a.ts", status: "added", patch: "+a" };
    await harness.evaluate(edit([whole, { file: "src/b.ts", patch: "+b" }]));
    await harness.evaluate(edit([whole, { status: "added", patch: "+b" }]));
    await harness.evaluate(edit([whole, { file: "src/b.ts", status: "added" }]));
    await harness.evaluate(edit([{ ...whole, patch: "x".repeat(GOVERNED_PATCH_MAX_BYTES + 1) }]));
    await harness.evaluate(
      edit([{ ...whole, patch: "\u0001".repeat(GOVERNED_PATCH_MAX_BYTES / 2) }]),
    );
    await harness.evaluate({ ...edit([whole]), action: "read" });
    await harness.evaluate(edit([{ ...whole, patch: "x".repeat(GOVERNED_PATCH_MAX_BYTES) }]));
    const sent = harness.requests as readonly { readonly changes?: readonly unknown[] | null }[];
    expect(sent.map(({ changes }) => changes?.length ?? null)).toEqual([
      null,
      null,
      null,
      null,
      null,
      null,
      1,
    ]);
  });

  it("names the content of every file of an edit, read before the ask is sent", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-policy-plugin-"));
    try {
      writeFileSync(join(root, "a.ts"), "one\n");
      mkdirSync(join(root, "dir"));
      const harness = await pluginHarness("governed-assist", undefined, {
        KEIKO_CODING_WORKSPACE_ROOT: root,
      });
      const ask = producedEditAsk(root, [
        { file: "a.ts", after: "two\n" },
        { file: "new/b.ts", after: "b\n" },
      ]);
      await harness.evaluate({ ...event(ask.resources), metadata: { files: ask.changes } });
      expect(harness.requests[0]).toMatchObject({ changes: ask.changes, base: ask.base });
      await harness.evaluate({ ...event(["dir"]), metadata: { files: ask.changes.slice(0, 1) } });
      expect((harness.requests[1] as { readonly base?: unknown }).base).toEqual([
        { file: "dir", digest: null },
        ask.base[0],
      ]);
      await harness.evaluate(event(["a.ts"]));
      expect(harness.requests[2]).toMatchObject({ base: null });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names and reads the files from the directory its session works in", async () => {
    const root = mkdtempSync(join(tmpdir(), "keiko-policy-plugin-"));
    const moved = join(root, "packages");
    try {
      mkdirSync(moved);
      writeFileSync(join(root, "a.ts"), "root\n");
      writeFileSync(join(moved, "a.ts"), "moved\n");
      const harness = await pluginHarness(
        "governed-assist",
        undefined,
        { KEIKO_CODING_WORKSPACE_ROOT: root },
        undefined,
        undefined,
        { directory: moved },
      );
      const ask = producedEditAsk(moved, [{ file: "a.ts", after: "two\n" }]);
      await harness.evaluate({ ...event(ask.resources), metadata: { files: ask.changes } });
      expect(harness.requests[0]).toMatchObject({ directory: moved, base: ask.base });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("says what a call does that its diff leaves out, for exactly that call", async () => {
    const harness = await pluginHarness();
    const call = async (id: string, tool: string, content: string): Promise<unknown> => {
      const input = { path: "src/a.ts", content };
      const before = {
        sessionID: "ses_plugin",
        agent: "build",
        messageID: "msg_1",
        id,
        tool,
        input,
      };
      await harness.toolBefore(before);
      await harness.evaluate({
        ...event(["src/a.ts"]),
        source: { type: "tool", messageID: "msg_1", id },
        metadata: { files: [{ file: "src/a.ts", status: "added", patch: "" }] },
      });
      return (harness.requests.at(-1) as { readonly changes?: unknown }).changes;
    };
    const plain = { file: "src/a.ts", status: "added", patch: "" };
    expect(await call("call_1", "write", "\uFEFFa\n")).toEqual([{ ...plain, byteOrderMark: true }]);
    expect(await call("call_2", "write", "a\uFEFF\n")).toEqual([plain]);
    expect(await call("call_3", "patch", "")).toEqual([{ ...plain, reindented: true }]);
    expect(await call("call_4", "edit", "")).toEqual([plain]);
  });

  it("forwards no change of more files, or of longer names, than the server reads", async () => {
    const harness = await pluginHarness();
    const files = (count: number, name = "src/a.ts"): readonly unknown[] =>
      Array.from({ length: count }, () => ({ file: name, status: "added", patch: "" }));
    for (const list of [files(64), files(65), files(1, "a".repeat(2_049))])
      await harness.evaluate({ ...event(["src/a.ts"]), metadata: { files: list } });
    const sent = harness.requests as readonly { readonly changes?: readonly unknown[] | null }[];
    expect(sent.map(({ changes }) => changes?.length ?? null)).toEqual([64, null, null]);
  });

  it("reports an edit without a diff as unmeasured and one it cannot measure as -1", async () => {
    const harness = await pluginHarness();
    await harness.evaluate(event(["src/a.ts"]));
    await harness.evaluate({ ...event(["src/a.ts"]), metadata: { files: [{ file: "src/a.ts" }] } });
    await harness.evaluate({ ...event(["**"]), action: "read", metadata: { files: [] } });
    const sizes = (harness.requests as readonly { readonly patchBytes?: unknown }[]).map(
      (request) => request.patchBytes,
    );
    expect(sizes).toEqual([null, -1, null]);
  });

  it("keeps an earlier hook's deny without asking policy", async () => {
    const harness = await pluginHarness();
    const denied: PermissionEvent = { ...event(["src/a.ts"]), effect: "deny", message: "managed" };
    await harness.evaluate(denied);
    expect(denied.effect).toBe("deny");
    expect(denied.message).toBe("managed");
    expect(harness.requests).toHaveLength(0);
  });

  it("stays refused when the reply to its policy request is reset", async () => {
    const harness = await pluginHarness(
      "autonomous-delivery",
      { effect: "allow" },
      {},
      createGeneratedOpenCodeNativePolicyPlugin(),
      "darwin",
      undefined,
      () => Promise.reject(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })),
    );
    const evaluated = event(["src/a.ts"]);
    await harness.evaluate(evaluated);
    expect(evaluated.effect).toBe("deny");
    expect(evaluated.message).toMatch(/did not answer/u);
    expect(harness.requests).toHaveLength(1);
  });

  it("explains an oversized request instead of blaming the policy service", async () => {
    const harness = await pluginHarness();
    const evaluated = event(["x".repeat(OPENCODE_NATIVE_POLICY_MAX_RESOURCE_CHARS + 1)]);
    await harness.evaluate(evaluated);
    expect(evaluated.effect).toBe("deny");
    expect(evaluated.message).toMatch(/too large to review/u);
  });

  it("strips Keiko bindings from every shell and lifts npm offline mode only at Full access", async () => {
    const env = (): Record<string, string> => ({
      PATH: "/usr/bin",
      KEIKO_TOOL_FACADE_CAPABILITY: "secret",
      OPENCODE_SERVER_PASSWORD: "secret",
      // #3903 AC3: the server-owned binding carries every relayed MCP server's capability.
      OPENCODE_CONFIG_CONTENT: '{"mcp":{"servers":{}}}',
      npm_config_offline: "true",
    });
    const supervised = await pluginHarness("supervised-coding");
    const below = { env: env() };
    supervised.shell(below);
    expect(below.env).toEqual({ PATH: "/usr/bin", npm_config_offline: "true" });
    const full = await pluginHarness("autonomous-delivery");
    const atFull = { env: env() };
    full.shell(atFull);
    expect(atFull.env).toEqual({ PATH: "/usr/bin" });
  });

  it("lifts npm offline mode below Full access only when an npm registry is bound to the relay (#4530)", async () => {
    const env = (): Record<string, string> => ({
      PATH: "/usr/bin",
      npm_config_offline: "true",
      [OPENCODE_NATIVE_NPM_RELAY_ENV]: "bound",
    });
    for (const mode of ["governed-assist", "supervised-coding", "autonomous-delivery"]) {
      const bound = await pluginHarness(
        mode,
        { effect: "allow" },
        { [OPENCODE_NATIVE_NPM_RELAY_ENV]: "bound" },
      );
      const shell = { env: env() };
      bound.shell(shell);
      // The offline setting is gone and the marker itself never reaches the shell.
      expect(shell.env).toEqual({ PATH: "/usr/bin" });
    }
    // Any other value of the marker binds nothing: the shell stays offline below Full access.
    const other = await pluginHarness(
      "supervised-coding",
      { effect: "allow" },
      { [OPENCODE_NATIVE_NPM_RELAY_ENV]: "yes" },
    );
    const shell = { env: env() };
    other.shell(shell);
    expect(shell.env).toEqual({ PATH: "/usr/bin", npm_config_offline: "true" });
  });
});

describe("generated native policy plugin Code Mode governance (#3897)", () => {
  const nested = (tool: string): ToolEvent => ({
    tool,
    sessionID: "ses_plugin",
    agent: "build",
    messageID: "msg_code_mode",
    id: "call_execute",
    input: { name: "feature" },
  });

  // #4940: OpenCode 2.6 lets a program call the tools the model is offered directly.
  it("refuses a directly offered tool called from a program and records it with policy", async () => {
    const harness = await pluginHarness("autonomous-delivery", { effect: "allow" });
    const call = { ...nested("write"), codemode: true, info: { options: { codemode: false } } };
    // Refused even though the stubbed policy answers allow.
    await expect(harness.toolBefore(call)).rejects.toThrow("may not run inside a program");
    expect(harness.requests).toEqual([
      expect.objectContaining({ permission: "codemode_direct_tool", resources: ["write"] }),
    ]);
  });

  it("leaves direct calls and Code Mode tools alone", async () => {
    const harness = await pluginHarness("autonomous-delivery", { effect: "allow" });
    const direct = { codemode: false, info: { options: { codemode: false } } };
    await harness.toolBefore({ ...nested("write"), ...direct });
    for (const options of [{}, { codemode: true }, { codemode: { idempotent: true } }])
      await harness.toolBefore({
        ...nested("synthetic_search"),
        codemode: true,
        info: { options },
      });
    expect(harness.requests).toEqual([]);
  });

  it("asks policy for a state-changing management tool and blocks it on refusal", async () => {
    const refused = await pluginHarness("autonomous-delivery", {
      effect: "deny",
      message: "managed by Keiko",
    });
    await expect(refused.toolBefore(nested("opencode_worktree_create"))).rejects.toThrow(
      "managed by Keiko",
    );
    expect(refused.requests[0]).toMatchObject({
      permission: "opencode_worktree_create",
      resources: ["feature"],
      source: { type: "tool", messageID: "msg_code_mode", id: "call_execute" },
    });
    const allowed = await pluginHarness("autonomous-delivery", { effect: "allow" });
    await expect(allowed.toolBefore(nested("opencode_session_move"))).resolves.toBeUndefined();
    expect(allowed.requests).toHaveLength(1);
  });

  // #3903 AC4: a move is decided by the directory it names and the session it moves.
  it("sends a session move's directory and target session, and a new worktree's name", async () => {
    const harness = await pluginHarness("supervised-coding", { effect: "allow" });
    await harness.toolBefore({
      ...nested("opencode_session_move"),
      input: { directory: "/workspace/src" },
    });
    await harness.toolBefore({
      ...nested("opencode_session_move"),
      input: { directory: "/workspace", sessionID: "ses_other" },
    });
    await harness.toolBefore({ ...nested("opencode_session_move"), input: { directory: 7 } });
    await harness.toolBefore({ ...nested("opencode_worktree_create"), input: { name: "/x" } });
    expect(harness.requests).toMatchObject([
      { resources: ["/workspace/src"], targetSessionID: null },
      { resources: ["/workspace"], targetSessionID: "ses_other" },
      { resources: [], targetSessionID: null },
      { permission: "opencode_worktree_create", resources: ["/x"], targetSessionID: null },
    ]);
  });

  // #4271, #4546: the producer's automation tools assert no permission, so the hook asks for one.
  it("asks policy for every automation change and names a refusal alone", async () => {
    const harness = await pluginHarness("supervised-coding", { effect: "allow" });
    await harness.toolBefore({
      ...nested("automation_create"),
      input: {
        name: "Build",
        trigger: { type: "every", every: "30 minutes" },
        action: { type: "prompt", prompt: "run the build" },
        expires: "in 8 hours",
      },
    });
    const refusedInputs = [
      {
        trigger: { type: "in", in: "1m" },
        action: { type: "prompt", prompt: "p" },
      },
      {
        trigger: { type: "event", server: "ci", event: "done" },
        action: { type: "prompt", prompt: "p" },
      },
      { trigger: { type: "at", at: "in 1m" }, action: { type: "shell", command: "id" } },
      { trigger: { type: "at", at: "in 1m" }, action: { type: "code", code: "return" } },
      {
        trigger: { type: "at", at: "in 1m" },
        action: { type: "prompt", prompt: "p", to: { subagent: "build" } },
      },
      {
        trigger: { type: "at", at: "in 1m" },
        action: { type: "prompt", prompt: "p", to: { session: "ses_other" } },
      },
      { trigger: "at", action: "prompt" },
      {},
    ];
    for (const input of refusedInputs)
      await harness.toolBefore({ ...nested("automation_create"), input });
    await harness.toolBefore({ ...nested("automation_delete"), input: { id: "aut_1" } });
    await harness.toolBefore({ ...nested("automation_list"), input: {} });
    // The 2.2.5 schedule tools are gone: their names are no governed management tools any more.
    await harness.toolBefore({ ...nested("schedule_create"), input: {} });

    expect(harness.requests).toHaveLength(1 + refusedInputs.length + 1);
    expect(harness.requests[0]).toMatchObject({
      permission: "opencode_schedule",
      resources: expect.arrayContaining([
        "create",
        'when:{"type":"every","every":"30 minutes"}',
        'expires:"in 8 hours"',
        "name:Build",
      ]) as unknown,
    });
    expect(harness.requests.slice(1, -1).map((request) => request.resources)).toEqual([
      ["create", "refused:trigger"],
      ["create", "refused:trigger"],
      ["create", "refused:action"],
      ["create", "refused:action"],
      ["create", "refused:target"],
      ["create", "refused:target"],
      ["create", "refused:trigger"],
      ["create", "refused:trigger"],
    ]);
    expect(harness.requests.at(-1)).toMatchObject({
      permission: "opencode_schedule",
      resources: ["delete", "aut_1"],
    });
  });

  // The producer drops keys its schema does not name, but a later pin may read one (another
  // recipient, a working folder): only the 2.4.1 request keys pass, each trigger with its own value
  // and `tz`, the prompt with `prompt` and the refused `to` (#4546 review).
  it("refuses an automation creation that carries a key outside the reviewed request shape", async () => {
    const harness = await pluginHarness("supervised-coding");
    const at = { type: "at", at: "in 1m" };
    const prompt = { type: "prompt", prompt: "p" };
    const inputs = [
      {
        name: "n",
        trigger: { type: "cron", cron: "0 9 * * 1-5", tz: "Europe/Berlin" },
        action: prompt,
      },
      { name: "n", trigger: at, action: prompt, directory: "/elsewhere" },
      { name: "n", trigger: at, action: prompt, sessionID: "ses_other" },
      { name: "n", trigger: { ...at, server: "ci" }, action: prompt },
      { name: "n", trigger: { type: "every", every: "1 hour", at: "x" }, action: prompt },
      { name: "n", trigger: at, action: { ...prompt, session: "ses_other" } },
      { name: "n", trigger: at, action: { ...prompt, agent: "build" } },
      { name: "n", trigger: at, action: { type: "prompt", prompt: 42 } },
    ];
    for (const input of inputs) await harness.toolBefore({ ...nested("automation_create"), input });

    expect(harness.requests.map((request) => request.resources[1])).toEqual([
      'when:{"type":"cron","cron":"0 9 * * 1-5","tz":"Europe/Berlin"}',
      "refused:shape",
      "refused:shape",
      "refused:shape",
      "refused:shape",
      "refused:shape",
      "refused:shape",
      "refused:shape",
    ]);
  });

  // An automation tool a later pin adds (an update, a run-now) is refused until it is reviewed,
  // rather than passing undecided; the listing only reads.
  it("refuses an automation tool it does not know, and leaves the listing undecided", async () => {
    const harness = await pluginHarness("autonomous-delivery");
    await harness.toolBefore({ ...nested("automation_list"), input: {} });
    await harness.toolBefore({ ...nested("automation_update"), input: { id: "aut_1" } });
    await harness.toolBefore({ ...nested("automation_run"), input: { id: "aut_1" } });

    expect(harness.requests.map((request) => [request.permission, request.resources])).toEqual([
      ["opencode_schedule", ["update", "aut_1"]],
      ["opencode_schedule", ["run", "aut_1"]],
    ]);
  });

  it("blocks an automation change the policy refuses", async () => {
    const refused = await pluginHarness("governed-assist", {
      effect: "deny",
      message: "no schedule",
    });

    await expect(
      refused.toolBefore({ ...nested("automation_pause"), input: { id: "aut_1" } }),
    ).rejects.toThrow("no schedule");
  });

  // #3897 review: the producer asserts no permission for a Code Mode program, so without this the
  // mode policy never gated model-authored JavaScript (its `fetch` reaches loopback services) even in
  // Ask for approval. The program is decided like a command, before it starts.
  it("asks policy for a Code Mode program and blocks it before it starts on refusal", async () => {
    const refused = await pluginHarness("governed-assist", {
      effect: "deny",
      message: "needs approval",
    });
    await expect(
      refused.toolBefore({ ...nested("execute"), input: { code: "return 1 + 1;" } }),
    ).rejects.toThrow("needs approval");
    // The human reviews the program itself: its text is the ask's resource (never logged).
    expect(refused.requests[0]).toMatchObject({
      permission: "execute",
      resources: ["return 1 + 1;"],
      source: { type: "tool", messageID: "msg_code_mode", id: "call_execute" },
    });
    const allowed = await pluginHarness("autonomous-delivery", { effect: "allow" });
    await expect(allowed.toolBefore(nested("execute"))).resolves.toBeUndefined();
    expect(allowed.requests).toHaveLength(1);
  });

  it("splits a long program at line breaks into bounded review resources", async () => {
    const harness = await pluginHarness("supervised-coding", { effect: "allow" });
    const line = "x".repeat(1_500);
    const code = [line, line, "return 1;"].join("\n");
    await harness.toolBefore({ ...nested("execute"), input: { code } });
    const resources = (harness.requests[0] as { readonly resources?: readonly string[] }).resources;
    expect(resources).toEqual([line, `${line}\nreturn 1;`]);
    expect(resources?.join("\n")).toBe(code);
  });

  it("refuses a program with a line too long to review without asking policy", async () => {
    const harness = await pluginHarness("autonomous-delivery", { effect: "allow" });
    await expect(
      harness.toolBefore({ ...nested("execute"), input: { code: "y".repeat(2_049) } }),
    ).rejects.toThrow(/too large to review/u);
    expect(harness.requests).toHaveLength(0);
  });

  // #4359: a rename asserted no permission and was decided by nothing; it is now governed like a
  // move, by the title it sets and the session it renames.
  it("sends a session rename's title and target session, and blocks it on refusal", async () => {
    const harness = await pluginHarness("supervised-coding", { effect: "allow" });
    await harness.toolBefore({ ...nested("opencode_session_rename"), input: { title: "Plan" } });
    await harness.toolBefore({
      ...nested("opencode_session_rename"),
      input: { title: "Other", sessionID: "ses_other" },
    });
    expect(harness.requests).toMatchObject([
      { permission: "opencode_session_rename", resources: ["Plan"], targetSessionID: null },
      { permission: "opencode_session_rename", resources: ["Other"], targetSessionID: "ses_other" },
    ]);
    const refused = await pluginHarness("supervised-coding", { effect: "deny", message: "no" });
    await expect(
      refused.toolBefore({ ...nested("opencode_session_rename"), input: { title: "x" } }),
    ).rejects.toThrow("no");
  });

  it("leaves Code Mode's read-only or self-asserting tools to the runtime", async () => {
    const harness = await pluginHarness("supervised-coding", { effect: "deny" });
    for (const tool of [
      "opencode_models",
      "opencode_worktree_list",
      "opencode_list_mcp_resources",
      "opencode_read_mcp_resource",
      "opencode_worktree_remove",
    ]) {
      await expect(harness.toolBefore(nested(tool)), tool).resolves.toBeUndefined();
    }
    expect(harness.requests).toHaveLength(0);
  });
});

it("forwards MCP input only for the server-owned configured namespace", async () => {
  const harness = await pluginHarness();
  const input = { text: "private synthetic text" };
  await harness.evaluate({
    sessionID: "ses_plugin",
    action: "synthetic_create_note",
    resources: [],
    effect: "allow",
    metadata: { input },
  });
  expect(harness.requests[0]).toMatchObject({ mcpInput: input });
  await harness.evaluate({ ...event([]), metadata: { input } });
  expect(harness.requests[1]).not.toHaveProperty("mcpInput");
});

// 2.4.1 runs the tool a hook renames a nested Code Mode call to, and fires no before hook for it
// (#4546). The boundary therefore holds only while the policy plugin never writes the hook event's
// tool, by any spelling: every write to the event is recorded through a proxy, whatever its path.
describe("the generated native policy plugin never renames a tool call (#4546)", () => {
  interface EventWrites {
    readonly event: ToolEvent;
    readonly writes: string[];
  }

  function recorded(tool: string): EventWrites {
    const writes: string[] = [];
    const target: ToolEvent = {
      tool,
      sessionID: "ses_plugin",
      agent: "build",
      messageID: "msg_code_mode",
      id: "call_nested",
      input: { name: "feature", title: "t", directory: "/w/src", code: "return 1;" },
    };
    const event = new Proxy(target, {
      set: (object, key, value: unknown): boolean => {
        writes.push(`set ${String(key)}`);
        return Reflect.set(object, key, value);
      },
      defineProperty: (object, key, descriptor): boolean => {
        writes.push(`define ${String(key)}`);
        return Reflect.defineProperty(object, key, descriptor);
      },
      deleteProperty: (object, key): boolean => {
        writes.push(`delete ${String(key)}`);
        return Reflect.deleteProperty(object, key);
      },
      setPrototypeOf: (object, prototype: object | null): boolean => {
        writes.push("prototype");
        return Reflect.setPrototypeOf(object, prototype);
      },
    });
    return { event, writes };
  }

  it("records an indirect rename and leaves a plugin's own objects alone (controls)", () => {
    const renamed = recorded("read");
    const key = ["to", "ol"].join("");
    Reflect.set(renamed.event, key, "bash");
    Object.assign(renamed.event, { [key]: "bash" });
    expect(renamed.writes).toEqual(["set tool", "set tool"]);
    const owned = recorded("read");
    const copy = { ...owned.event };
    copy.tool = "bash";
    expect(owned.writes).toEqual([]);
    expect(owned.event.tool).toBe("read");
  });

  it("writes nothing to the event of any tool, in every mode, allowed or refused", async () => {
    const tools = [
      OPENCODE_CODE_MODE_PROGRAM,
      ...OPENCODE_CODE_MODE_GOVERNED_TOOLS,
      "automation_create",
      "automation_pause",
      "automation_list",
      "automation_unknown",
      "opencode_worktree_list",
      "read",
      "bash",
    ];
    for (const programReviewed of [true, false])
      for (const mode of ["governed-assist", "supervised-coding", "autonomous-delivery"])
        for (const effect of ["allow", "deny"] as const) {
          const harness = await pluginHarness(
            mode,
            { effect },
            {},
            createGeneratedOpenCodeNativePolicyPlugin({ programReviewed }),
          );
          for (const tool of tools) {
            const { event, writes } = recorded(tool);
            // A refused call throws by design; either outcome must leave the event unwritten.
            const outcome = await harness.toolBefore(event).then(
              () => "passed",
              () => "refused",
            );
            expect(["passed", "refused"]).toContain(outcome);
            expect(writes, `${tool} ${mode} ${effect}`).toEqual([]);
            expect(event.tool).toBe(tool);
          }
        }
  });
});

it.each([false, true])(
  "protects the Windows Workbench shell without enabling other native tools (MCP %s)",
  async (mcp) => {
    const source = createGeneratedOpenCodeNativePolicyPlugin({ windowsShell: true, mcpOnly: mcp });
    const harness = await pluginHarness("supervised-coding", { effect: "deny" }, {}, source);
    await harness.evaluate(event(["test.txt"]));
    expect(harness.requests).toEqual([]);
    const shell = { ...event(["npm test"]), action: "shell" };
    await harness.evaluate(shell);
    expect(shell.effect).toBe("deny");
    expect(harness.requests).toHaveLength(1);
    expect(harness.requests[0]).toMatchObject({ permission: "shell", resources: ["npm test"] });
    await harness.evaluate({ ...event(["*"]), action: "synthetic_search" });
    expect(harness.requests).toHaveLength(mcp ? 2 : 1);
    const child = {
      env: {
        Path: "tools",
        npm_config_offline: "true",
        OPENCODE_CONFIG_CONTENT: "binding",
        KEIKO_CODING_RUN_ID: "run",
        keiko_tool_facade_url: "endpoint",
        OpenCode_Server_Password: "password",
      },
    };
    harness.shell(child);
    expect(child.env).toEqual({ Path: "tools", npm_config_offline: "true" });
  },
);

import { spawn, spawnSync, type ChildProcessByStdio } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough, type Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  createRuntimeGatewayConfinement,
  nativeToolchainReadRoots,
} from "@oscharko-dev/keiko-sandbox";
import { buildOpenCodeLaunchProfile, openCodeConfigDirectory } from "./opencodeLaunchProfile.js";
import { createGeneratedOpenCodeV2Plugins } from "./opencodeRuntimeAdapter.js";
import {
  decideOpenCodeNativePolicy,
  parseOpenCodeNativePolicyRequest,
} from "./opencodeNativePolicy.js";
import {
  createOpenCodeV2HttpClient,
  parseOpenCodeV2ChildEndpoint,
} from "./opencodeV2HttpClient.js";
import { readBoundedBody } from "./opencodeRuntimeComposition.js";
import { assertRealBinaryOpenCodeIdentity } from "../test-support/opencode-real-binary-identity.js";
import {
  expectNativeFixtureHost,
  fixtureHostEnvironment,
  fixtureHostGit,
  fixtureRuntimeCommand,
  fixtureSearchPath,
} from "./opencodeRealRuntimeFixture/_support.js";

/**
 * Every way a task changes files, through OpenCode's own `edit`, `write` and `shell` tools as the
 * product's model alias offers them, decided by Keiko's own native policy: in a Git checkout and in
 * a plain folder, in Supervised workspace and in Full access, and the changes that must not happen.
 */
const BINARY = process.env.KEIKO_OPENCODE_REAL_BINARY;
const RESOURCE_ROOT = process.env.KEIKO_OPENCODE_REAL_RESOURCE_ROOT;
const skip = BINARY === undefined || RESOURCE_ROOT === undefined;

type Mode = "governed-assist" | "supervised-coding" | "autonomous-delivery";
type Kind = "git" | "folder";

interface Call {
  readonly name: "edit" | "write" | "shell";
  readonly arguments: Readonly<Record<string, unknown>>;
}

interface Options {
  readonly kind: Kind;
  readonly mode: Mode;
  /** What the person answers when Keiko asks. */
  readonly approve?: boolean;
  /** The policy service answers every ask with an error instead of a decision. */
  readonly policyBroken?: boolean;
}

interface Decision {
  readonly permission: string;
  readonly effect: string;
}

interface Stubs {
  readonly port: number;
  readonly facadePort: number;
  readonly results: string[];
  readonly decisions: Decision[];
  next: Call | undefined;
  calls: number;
  close(): Promise<void>;
}

interface Run {
  readonly workspace: string;
  readonly other: string;
  readonly stubs: Stubs;
  turn(call: Call): Promise<string>;
  /** The files the runtime lists as changed by the last turn. */
  listed(): Promise<readonly string[]>;
}

const ORIGINAL_A = "one\ntwo\n";
const ORIGINAL_B = "bee\n";

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const bytes = await readBoundedBody(request, new AbortController().signal);
  return JSON.parse(bytes.toString("utf8")) as unknown;
}

async function listen(
  handle: (body: unknown, response: ServerResponse) => void,
  resources: AsyncDisposableStack,
): Promise<number> {
  const server = createServer((request, response) => {
    void jsonBody(request)
      .then((body) => {
        handle(body, response);
      })
      .catch(() => response.writeHead(500).end());
  });
  resources.defer(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
        server.closeAllConnections();
      }),
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("fixture-listener-invalid");
  return address.port;
}

/** One model turn: the scripted tool call for a user message, then a closing answer. */
function answerModel(stubs: Stubs, body: unknown, response: ServerResponse): void {
  const messages = object(body)?.messages;
  const last = object(Array.isArray(messages) ? messages.at(-1) : undefined);
  if (last?.role === "tool") stubs.results.push(JSON.stringify(last.content));
  const call = last?.role === "user" ? stubs.next : undefined;
  if (call !== undefined) stubs.next = undefined;
  stubs.calls += 1;
  const delta =
    call === undefined
      ? { content: "Fixture turn completed." }
      : {
          tool_calls: [
            {
              index: 0,
              id: `call_edit_${String(stubs.calls)}`,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
            },
          ],
        };
  const chunk = (choice: unknown, usage?: unknown): string =>
    `data: ${JSON.stringify({ id: "native-edits", object: "chat.completion.chunk", choices: [choice], usage })}\n\n`;
  response.writeHead(200, { "Content-Type": "text/event-stream" });
  response.write(chunk({ index: 0, delta, finish_reason: null }));
  response.end(
    `${chunk(
      { index: 0, delta: {}, finish_reason: call === undefined ? "stop" : "tool_calls" },
      { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
    )}data: [DONE]\n\n`,
  );
}

/** Keiko's own native policy answers every ask the generated hook sends. */
function answerPolicy(
  options: Options,
  workspace: string,
  decisions: Decision[],
  body: unknown,
): Record<string, unknown> {
  const request = parseOpenCodeNativePolicyRequest(body);
  if (request === undefined) return { effect: "deny", message: "unparsable policy request" };
  const decision = decideOpenCodeNativePolicy({
    mode: options.mode,
    workspaceRoot: workspace,
    request,
    nowMs: Date.now(),
  });
  decisions.push({ permission: request.permission, effect: decision.effect });
  if (decision.effect === "allow") return { effect: "allow" };
  if (decision.effect === "ask" && options.approve !== false) return { effect: "allow" };
  return {
    effect: "deny",
    message: decision.effect === "deny" ? decision.message : "approval-required",
  };
}

async function startStubs(options: Options, workspace: string): Promise<Stubs> {
  await using listeners = new AsyncDisposableStack();
  const decisions: Decision[] = [];
  const results: string[] = [];
  const facadePort = await listen((body, response) => {
    if (options.policyBroken === true) {
      response.writeHead(500).end();
      return;
    }
    const answer = answerPolicy(options, workspace, decisions, body);
    response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(answer));
  }, listeners);
  const port = await listen((body, response) => {
    answerModel(stubs, body, response);
  }, listeners);
  const owned = listeners.move();
  const stubs: Stubs = {
    port,
    facadePort,
    results,
    decisions,
    next: undefined,
    calls: 0,
    close: () => owned.disposeAsync(),
  };
  return stubs;
}

function createProject(root: string, name: string, kind: Kind, home: string): string {
  const project = join(root, name);
  mkdirSync(join(project, "src"), { recursive: true });
  writeFileSync(join(project, "src", "a.ts"), ORIGINAL_A);
  writeFileSync(join(project, "src", "b.ts"), ORIGINAL_B);
  if (kind === "folder") return project;
  const git = fixtureHostGit().path;
  const environment = {
    ...fixtureHostEnvironment(git),
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  };
  if (spawnSync(git, ["init", "-q", project], { env: environment }).status !== 0)
    throw new Error("fixture-git-initialization-failed");
  return project;
}

/** The launcher's PATH: Git, the Node.js running this suite, and the host's own tools. */
function launcherPath(): string {
  const folders = [dirname(fixtureHostGit().path), dirname(process.execPath)];
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    folders.push(join(systemRoot, "System32", "WindowsPowerShell", "v1.0"));
  }
  return fixtureSearchPath(folders);
}

function launchProfile(
  state: string,
  binary: string,
  mode: Mode,
): Extract<ReturnType<typeof buildOpenCodeLaunchProfile>, { ok: true }> {
  const profile = buildOpenCodeLaunchProfile({
    executable: binary,
    stateRoot: state,
    toolProfile: "native",
    mode,
    contextGeometry: {
      contextWindowTokens: 32_768,
      maxInputTokens: 24_000,
      maxOutputTokens: 4_096,
    },
  });
  if (!profile.ok) throw new Error("fixture-profile-invalid");
  const configRoot = join(state, "config", "opencode");
  for (const path of [join(configRoot, "plugins"), join(state, "home"), join(state, "tmp")])
    mkdirSync(path, { recursive: true, mode: 0o700 });
  mkdirSync(join(state, "state"), { recursive: true, mode: 0o700 });
  writeFileSync(join(configRoot, "opencode.json"), profile.config, { mode: 0o600 });
  for (const [name, source] of Object.entries(createGeneratedOpenCodeV2Plugins("native")))
    writeFileSync(join(configRoot, "plugins", `${name}.ts`), source, { mode: 0o600 });
  return profile;
}

function launch(
  fixture: { readonly workspace: string; readonly state: string },
  stubs: Stubs,
  mode: Mode,
): {
  readonly child: ChildProcessByStdio<null, Readable, Readable>;
  readonly password: string;
} {
  expectNativeFixtureHost();
  const binary = realpathSync(BINARY ?? "");
  const profile = launchProfile(fixture.state, binary, mode);
  const path = launcherPath();
  const gateway = `http://127.0.0.1:${String(stubs.port)}/v1`;
  const command = fixtureRuntimeCommand(
    () =>
      createRuntimeGatewayConfinement({
        gatewayUrl: gateway,
        runId: "run-native-edits",
        treeBindingId: "a".repeat(64),
        envelopeDigest: "b".repeat(64),
        runtimeArtifactDigest: "c".repeat(64),
        modelProfileDigest: "d".repeat(64),
        profile: "keiko-native",
        filesystem: {
          workspaceRoot: fixture.workspace,
          workspaceAccess: "read-write",
          privateStateRoot: fixture.state,
          runtimeReadRoot: realpathSync(RESOURCE_ROOT ?? ""),
          toolchainReadRoots: nativeToolchainReadRoots(path, homedir()),
          protectedWriteRoots: [openCodeConfigDirectory(fixture.state)],
        },
      }),
    binary,
    profile.args,
  );
  const password = profile.env.OPENCODE_SERVER_PASSWORD;
  if (password === undefined) throw new Error("fixture-password-missing");
  const child = spawn(command.command, [...command.args], {
    cwd: fixture.workspace,
    env: {
      ...profile.env,
      ...fixtureHostEnvironment(fixtureHostGit().path),
      PATH: path,
      KEIKO_MODEL_GATEWAY_URL: gateway,
      KEIKO_MODEL_GATEWAY_CAPABILITY: "fixture-gateway-capability",
      KEIKO_TOOL_FACADE_URL: `http://127.0.0.1:${String(stubs.facadePort)}/native-policy`,
      KEIKO_TOOL_FACADE_CAPABILITY: "fixture-facade-capability",
      KEIKO_CODING_RUN_ID: "run-native-edits",
      KEIKO_CODING_MODE: mode,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  return { child, password };
}

async function childEndpoint(
  child: EventEmitter & { readonly stdout: Readable; readonly stderr: Readable },
): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const readers = [child.stdout, child.stderr].map((input) =>
      createInterface({ input, crlfDelay: Infinity }),
    );
    const close = (): void => {
      clearTimeout(timeout);
      for (const reader of readers) reader.close();
      child.stdout.resume();
      child.stderr.resume();
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const fail = (reason: string): void => {
      close();
      reject(new Error(reason));
    };
    const onError = (): void => {
      fail("fixture-child-start-error");
    };
    const onExit = (): void => {
      fail("fixture-child-exited");
    };
    const timeout = setTimeout(() => {
      fail("fixture-startup-timeout");
    }, 60_000);
    const onLine = (line: string): void => {
      const endpoint = parseOpenCodeV2ChildEndpoint(line + "\n");
      if (endpoint === undefined) return;
      close();
      resolve(endpoint);
    };
    for (const reader of readers) reader.on("line", onLine);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

async function stopChild(child: ChildProcessByStdio<null, Readable, Readable>): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    child.once("exit", () => {
      resolve();
    });
    child.kill("SIGKILL");
  });
}

async function withRun(
  options: Options,
  body: (run: Run) => Promise<void>,
  start = launch,
): Promise<void> {
  await using resources = new AsyncDisposableStack();
  const temporary = mkdtempSync(join(tmpdir(), "keiko-native-edits-"));
  resources.defer(() => {
    rmSync(temporary, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });
  const root = realpathSync(temporary);
  const state = join(root, "state");
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const workspace = createProject(root, "project", options.kind, state);
  const other = createProject(root, "other", options.kind, state);
  const stubs = await startStubs(options, workspace);
  resources.defer(() => stubs.close());
  const launched = start({ workspace, state }, stubs, options.mode);
  resources.defer(() => stopChild(launched.child));
  const client = createOpenCodeV2HttpClient({
    endpoint: await childEndpoint(launched.child),
    password: launched.password,
  });
  await assertRealBinaryOpenCodeIdentity(client);
  const session = await client.createSession(workspace);
  if (typeof session.id !== "string") throw new Error("fixture-session-invalid");
  const sessionId = session.id;
  const turn = async (call: Call): Promise<string> => {
    const before = stubs.results.length;
    const calls = stubs.calls;
    stubs.next = call;
    await client.prompt(sessionId, "Run the scripted call.");
    // The tool result reaches the model and the model closes the turn.
    await expect.poll(() => stubs.calls, { timeout: 60_000 }).toBeGreaterThanOrEqual(calls + 2);
    await expect.poll(() => stubs.results.length, { timeout: 60_000 }).toBeGreaterThan(before);
    return stubs.results.at(-1) ?? "";
  };
  const listed = async (): Promise<readonly string[]> =>
    (await client.sessionDiff(sessionId)).map((entry) => entry.file);
  await body({ workspace, other, stubs, turn, listed });
}

describe("native workspace edit fixture startup", () => {
  it("reads a server announcement split across chunks of one stream", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    });
    const endpoint = childEndpoint(child);
    child.stdout.write('{"url":"http://127.0.');
    child.stderr.write("an unrelated line\n");
    child.stdout.write('0.1:41497"}\n');
    child.emit("exit", 0);
    await expect(endpoint).resolves.toBe("http://127.0.0.1:41497");
  });

  it("cleans up the servers and files when the process cannot start", async () => {
    let root: string | undefined;
    let started: Stubs | undefined;
    const failure = new Error("fixture process failed to start");
    try {
      await expect(
        withRun(
          { kind: "folder", mode: "supervised-coding" },
          () => Promise.reject(new Error("unexpected turn")),
          ({ state }, stubs) => {
            root = dirname(state);
            started = stubs;
            throw failure;
          },
        ),
      ).rejects.toBe(failure);
      if (root === undefined || started === undefined)
        throw new Error("expected fixture allocation");
      expect(existsSync(root)).toBe(false);
      for (const port of [started.port, started.facadePort])
        await expect(fetch(`http://127.0.0.1:${String(port)}`)).rejects.toThrow();
    } finally {
      await started?.close();
      if (root !== undefined) rmSync(root, { force: true, recursive: true });
    }
  });
});

function read(project: string, name: string): string | undefined {
  const path = join(project, name);
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

const edit = (path: string, oldString: string, newString: string, replaceAll = false): Call => ({
  name: "edit",
  arguments: { path, oldString, newString, replaceAll },
});
const write = (path: string, content: string): Call => ({
  name: "write",
  arguments: { path, content },
});
/** A file operation no edit tool offers, as one command that reads the same in every shell. */
const script = (body: string): Call => ({
  name: "shell",
  arguments: { command: `node -e "${body}"`, description: "Change project files" },
});
const remove = (path: string): Call => script(`require('node:fs').rmSync('${path}')`);
const rename = (from: string, to: string): Call =>
  script(`require('node:fs').renameSync('${from}','${to}')`);

interface Form {
  readonly calls: readonly Call[];
  readonly after: Readonly<Record<string, string | undefined>>;
}

const FORMS: Readonly<Record<string, Form>> = {
  replace: {
    calls: [edit("src/a.ts", "two", "TWO")],
    after: { "src/a.ts": "one\nTWO\n" },
  },
  "replace all": {
    calls: [edit("src/b.ts", "e", "o", true)],
    after: { "src/b.ts": "boo\n" },
  },
  "whole file": {
    calls: [write("src/a.ts", "new\nbody\nhere\n")],
    after: { "src/a.ts": "new\nbody\nhere\n" },
  },
  "new file": {
    calls: [write("src/new/n.ts", "fresh\n")],
    after: { "src/new/n.ts": "fresh\n" },
  },
  delete: { calls: [remove("src/b.ts")], after: { "src/b.ts": undefined } },
  rename: {
    calls: [rename("src/a.ts", "src/c.ts")],
    after: { "src/a.ts": undefined, "src/c.ts": ORIGINAL_A },
  },
  several: {
    calls: [
      rename("src/a.ts", "src/c.ts"),
      edit("src/c.ts", "two", "2"),
      write("src/n.ts", "n\n"),
      remove("src/b.ts"),
    ],
    after: {
      "src/a.ts": undefined,
      "src/b.ts": undefined,
      "src/c.ts": "one\n2\n",
      "src/n.ts": "n\n",
    },
  },
  "two edits in one run": {
    calls: [edit("src/a.ts", "two", "TWO"), remove("src/b.ts")],
    after: { "src/a.ts": "one\nTWO\n", "src/b.ts": undefined },
  },
};

const CASES = (["git", "folder"] as const).flatMap((kind) =>
  (["supervised-coding", "autonomous-delivery"] as const).flatMap((mode) =>
    Object.keys(FORMS).map((form) => ({ kind, mode, form })),
  ),
);

describe("pinned native OpenCode changes project files as Keiko's policy decides", () => {
  it.skipIf(skip).each(CASES)(
    "$kind, $mode: $form",
    async ({ kind, mode, form }) => {
      const expected = FORMS[form];
      if (expected === undefined) throw new Error("fixture-form-missing");
      await withRun({ kind, mode }, async (run) => {
        const listed = new Set<string>();
        for (const call of expected.calls) {
          await run.turn(call);
          for (const file of await run.listed()) listed.add(file);
        }
        const after = Object.fromEntries(
          Object.keys(expected.after).map((name) => [name, read(run.workspace, name)]),
        );
        // A call that did not take effect says why in its result.
        expect(after, run.stubs.results.join("\n")).toEqual(expected.after);
        // The list of changed files comes from the runtime's Git snapshots, as in standalone
        // OpenCode: a plain folder has none.
        const changed = kind === "git" ? Object.keys(expected.after) : [];
        expect([...listed].sort()).toEqual(changed.sort());
        // Every call was decided by Keiko before it ran, and none was refused.
        expect(run.stubs.decisions.length).toBeGreaterThanOrEqual(expected.calls.length);
        expect(run.stubs.decisions.filter((decision) => decision.effect === "deny")).toEqual([]);
      });
    },
    180_000,
  );
});

interface Refusal {
  readonly options?: Partial<Options>;
  /** Extra state inside the project before the runtime starts its turn. */
  readonly prepare?: (run: Run) => void;
  readonly call: (run: Run) => Call;
}

const REFUSALS: Readonly<Record<string, Refusal>> = {
  "the person refuses an edit": {
    options: { mode: "governed-assist", approve: false },
    call: () => edit("src/a.ts", "two", "TWO"),
  },
  "the person refuses a command": {
    options: { mode: "governed-assist", approve: false },
    call: () => remove("src/b.ts"),
  },
  "a relative path out of the project": {
    call: () => write("../other/src/a.ts", "escaped\n"),
  },
  "an absolute path into another project": {
    call: (run) => edit(join(run.other, "src", "a.ts"), "two", "TWO"),
  },
  "a link inside the project that leads into another": {
    prepare: (run) => {
      const type = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(join(run.other, "src"), join(run.workspace, "linked"), type);
    },
    call: () => edit("linked/a.ts", "two", "TWO"),
  },
  "a file in the project's own Keiko folder": {
    call: () => write(".keiko/planted.json", "{}\n"),
  },
  "a policy service that gives no decision": {
    options: { policyBroken: true },
    call: () => edit("src/a.ts", "two", "TWO"),
  },
};

describe("pinned native OpenCode changes nothing Keiko's policy refuses", () => {
  it.skipIf(skip).each(Object.keys(REFUSALS))(
    "%s",
    async (name) => {
      const refusal = REFUSALS[name];
      if (refusal === undefined) throw new Error("fixture-refusal-missing");
      const options: Options = { kind: "git", mode: "autonomous-delivery", ...refusal.options };
      await withRun(options, async (run) => {
        refusal.prepare?.(run);
        const result = await run.turn(refusal.call(run));
        expect(result).toMatch(/error|denied|reject|refus/iu);
        for (const project of [run.workspace, run.other]) {
          expect(read(project, "src/a.ts")).toBe(ORIGINAL_A);
          expect(read(project, "src/b.ts")).toBe(ORIGINAL_B);
        }
        expect(read(run.workspace, ".keiko/planted.json")).toBeUndefined();
      });
    },
    180_000,
  );
});

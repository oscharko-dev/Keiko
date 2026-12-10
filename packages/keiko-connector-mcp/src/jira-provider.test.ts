import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { expect, it, vi } from "vitest";
import * as activityLog from "@oscharko-dev/keiko-activity-log";
import {
  admitExternalToolList,
  admitExternalToolsLikeHost,
  serveConnectorStdio,
  type ConnectorMcpInvocation,
} from "@oscharko-dev/keiko-mcp";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { field } from "../../../tests/support/jira-managed-remote.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { composeJira } from "./jira-provider.js";
import { recordJiraNoEffect } from "./jira-effects.js";
import { runJiraMaintenance } from "./jira-maintenance.js";
import type { ConnectorApplication } from "./application.js";
import { openConnectorState, type ConnectorState } from "./state.js";
import { jiraConfig } from "./config.js";

vi.mock("@oscharko-dev/keiko-activity-log", { spy: true });

const SYNTHETIC_TITLE = "Valid synthetic issue title";
const SYNTHETIC_ISSUE = { key: "SYN-1", id: "10001", fields: { summary: SYNTHETIC_TITLE } };
const RULE = [
  "---",
  "keiko: jira-issue-template",
  "version: 1",
  "project: SYN",
  "issueType: Task",
  "activateOn: [create]",
  "summaryMinLength: 15",
  "---",
  "# Task",
].join("\n");

function activeActor(): Response {
  return Response.json({
    key: "SYN-USER",
    active: true,
    groups: {
      items: Array.from({ length: 220 }, (_, index) => ({
        name: `synthetic-team-${String(index)}`,
        self: "https://jira.example.test/group",
      })),
    },
  });
}

function fakeJira(
  actor = activeActor,
  create = (): Promise<Response> => Promise.reject(new TypeError("Synthetic lost response")),
): { fetchImpl: typeof fetch; posts: () => number } {
  let posts = 0;
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/myself")) return Promise.resolve(actor());
    if (request.method === "POST") {
      expect(path).toBe("/rest/api/2/issue");
      posts += 1;
      return create();
    }
    if (path.includes("createmeta"))
      return Promise.resolve(
        Response.json({
          values: [
            field("project", "project", true),
            field("issuetype", "issuetype", true),
            field("summary", "string", true),
          ],
          start: 0,
          size: 100,
          last: true,
          total: 3,
        }),
      );
    if (path.endsWith("/project/10000"))
      return Promise.resolve(
        Response.json({ id: "10000", key: "SYN", issueTypes: [{ id: "3", name: "Task" }] }),
      );
    if (path.endsWith("/issuetype/3"))
      return Promise.resolve(Response.json({ id: "3", name: "Task" }));
    if (path.endsWith("/issue/SYN-1"))
      return Promise.resolve(
        Response.json({
          ...SYNTHETIC_ISSUE,
          fields: {
            ...SYNTHETIC_ISSUE.fields,
            project: { id: "10000" },
            issuetype: { id: "3" },
          },
        }),
      );
    throw new TypeError("Unexpected synthetic Jira request");
  });
  return { fetchImpl, posts: () => posts };
}

function context(): ConnectorMcpInvocation {
  return {
    invocationId: "scripted-invocation",
    correlationId: "scripted-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    confirm: () =>
      Promise.resolve({
        decision: "accepted",
        current: () => true,
        consume: () => true,
      }),
  };
}

it("reuses Jira reads and template admission, and preserves a lost create across a process restart", async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-standalone-jira-"));
  const templates = join(directory, "templates");
  mkdirSync(templates);
  writeFileSync(join(templates, "task.md"), RULE);
  const stateDir = join(directory, "state");
  let state = openConnectorState(stateDir, "jira");
  const remote = fakeJira();
  const config = jiraConfig(
    {
      url: "https://127.0.0.1",
      templateDirectory: templates,
      stateDirectory: stateDir,
      credential: { kind: "environment", name: "SYN_JIRA_TOKEN" },
      profile: "write",
      writesEnabled: true,
    },
    directory,
  );
  const credential = {
    resolve: (): string => "synthetic-standalone-pat",
    assertNoCredential: vi.fn(),
  };
  const app = (): Promise<ConnectorApplication> =>
    composeJira(config, { state, credential }, remote.fetchImpl);
  try {
    const application = await app();
    expect(await application.templates(new AbortController().signal)).toMatchObject([
      { markdown: RULE, identity: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown },
    ]);
    const tools = application.provider.tools();
    const read = tools.find(({ name }) => name === "jira_issue");
    const discover = tools.find(({ name }) => name === "connector_discover");
    const describe = tools.find(({ name }) => name === "connector_describe");
    const write = tools.find(({ name }) => name === "connector_execute_write");
    expect(await read?.execute({ issueKey: "SYN-1" }, context())).toMatchObject({
      data: { items: [{ key: "SYN-1", summary: SYNTHETIC_ISSUE.fields.summary }] },
    });
    expect(await discover?.execute({ query: "search" }, context())).toMatchObject({
      data: {
        operations: expect.arrayContaining([
          {
            tool: "jira_search",
            effect: "read",
            operation: "keiko.jira.search",
            contractDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) as unknown,
          },
        ]) as unknown,
      },
    });
    const description = await describe?.execute({ operation: "keiko.jira.create" }, context());
    const digest = description?.data.contractDigest;
    if (typeof digest !== "string" || write === undefined)
      throw new Error("Missing registered create contract");
    const args = (summary: string, writeKey = "standalone-write-0001"): CatalogJsonObject => ({
      operation: "keiko.jira.create",
      contractDigest: digest,
      writeKey,
      arguments: { projectId: "10000", issueTypeId: "3", fields: { summary } },
    });
    expect(await write.execute(args("Short"), context())).toMatchObject({
      data: { outcome: "rejected" },
    });
    expect(remote.posts()).toBe(0);
    const valid = args(SYNTHETIC_TITLE);
    expect(await write.execute(valid, context())).toMatchObject({ data: { outcome: "unknown" } });
    expect(remote.posts()).toBe(1);
    expect(await write.execute(args("Changed synthetic issue title"), context())).toMatchObject({
      data: { outcome: "not-dispatched", reason: "conflict" },
    });
    expect(
      await write.execute(args(SYNTHETIC_TITLE, "standalone-write-0002"), context()),
    ).toMatchObject({ data: { outcome: "not-dispatched", reason: "earlier-effect-unsettled" } });
    expect(remote.posts()).toBe(1);
    state.log.flush?.();
    const raw = readPersistedActivityLog(stateDir);
    const settled = persistedActivityLogLines(raw, "connector.standalone.lifecycle").find((line) =>
      line.includes('"journalOutcome":"unknown"'),
    );
    if (settled === undefined) throw new Error("Missing durable uncertainty evidence");
    expect(expectActivityLogProof("connector.standalone.lifecycle.line", settled)).toMatchObject({
      connector: "jira",
      phase: "mutation",
      outcome: "failed",
      journalEvent: "settled",
      journalOutcome: "unknown",
      correlationId: "scripted-correlation",
      errorKind: "unavailable",
    });
    expect(raw).not.toContain(SYNTHETIC_TITLE);
    state.close();
    state = openConnectorState(stateDir, "jira");
    const restarted = (await app()).provider.tools().find(({ name }) => name === write.name);
    expect(await restarted?.execute(valid, context())).toMatchObject({
      data: { outcome: "unknown", replayed: true },
    });
    expect(remote.posts()).toBe(1);
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

it.each([false, true])(
  "recovers a stopped Jira reservation before dispatch (fresh key first: %s)",
  async (freshFirst) => {
    const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-jira-reservation-"));
    const template = join(directory, "task.md");
    writeFileSync(template, RULE);
    const stateDir = join(directory, "state");
    const config = jiraConfig(
      {
        url: "https://127.0.0.1",
        templateDirectory: directory,
        stateDirectory: stateDir,
        credential: { kind: "environment", name: "SYN_JIRA_TOKEN" },
        profile: "write",
        writesEnabled: true,
      },
      directory,
    );
    const remote = fakeJira();
    const credential = {
      resolve: (): string => "synthetic-standalone-pat",
      assertNoCredential: vi.fn(),
    };
    let state = openConnectorState(stateDir, "jira");
    const interrupted: ConnectorState = {
      ...state,
      journal: (current) => {
        const journal = state.journal(current);
        const prepare = journal.prepare.bind(journal);
        vi.spyOn(journal, "prepare").mockImplementationOnce((intent) => {
          expect(prepare(intent)).toMatchObject({ kind: "prepared" });
          throw new Error("Synthetic stop after durable preparation");
        });
        return journal;
      },
    };
    try {
      const first = await composeJira(config, { state: interrupted, credential }, remote.fetchImpl);
      expect(await createWithKey(first, "standalone-reservation-first")).toMatchObject({
        outcome: "pending",
      });
      expect(remote.posts()).toBe(0);
      state.close();
      state = openConnectorState(stateDir, "jira");
      const restarted = await composeJira(config, { state, credential }, remote.fetchImpl);
      const activeGuard = state.guardJiraWrite();
      if (activeGuard === undefined) throw new Error("Missing synthetic write guard");
      try {
        expect(await createWithKey(restarted, "standalone-reservation-first")).toMatchObject({
          outcome: "pending",
        });
        expect(state.db.prepare("SELECT phase FROM chat_tool_mutations").get()).toEqual({
          phase: "prepared",
        });
        expect(remote.posts()).toBe(0);
      } finally {
        activeGuard.close();
      }
      if (!freshFirst)
        expect(await createWithKey(restarted, "standalone-reservation-first")).toMatchObject({
          outcome: "not-dispatched",
          replayed: true,
        });
      expect(await createWithKey(restarted, "standalone-reservation-second")).toMatchObject({
        outcome: "unknown",
      });
      expect(remote.posts()).toBe(1);
      expect(await createWithKey(restarted, "standalone-reservation-second")).toMatchObject({
        outcome: "unknown",
        replayed: true,
      });
      expect(remote.posts()).toBe(1);
      expect(
        state.db.prepare("SELECT phase, outcome FROM chat_tool_mutations ORDER BY rowid").all(),
      ).toEqual([
        { phase: "settled", outcome: "not-dispatched" },
        { phase: "settled", outcome: "unknown" },
      ]);
    } finally {
      state.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

it("starts Jira tools offline and reports retryable, body-free identity failures only for drafts and writes", async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-jira-identity-"));
  const stateDir = join(directory, "state");
  const state = openConnectorState(stateDir, "jira");
  const actor = vi.fn(() => Response.json({ ignored: "x".repeat(17_000) }));
  const remote = fakeJira(actor);
  const credential = {
    resolve: (): string => "synthetic-standalone-pat",
    assertNoCredential: vi.fn(),
  };
  const config = jiraConfig(
    {
      url: "https://127.0.0.1",
      stateDirectory: stateDir,
      credential: { kind: "environment", name: "SYN_JIRA_TOKEN" },
      profile: "write",
      writesEnabled: true,
    },
    directory,
  );
  try {
    const app = await composeJira(config, { state, credential }, remote.fetchImpl);
    expect(actor).not.toHaveBeenCalled();
    const reader = app.provider.tools().find(({ name }) => name === "jira_issue");
    expect(await reader?.execute({ issueKey: "SYN-1" }, context())).toMatchObject({
      data: { items: [{ key: "SYN-1" }] },
    });
    expect(actor).not.toHaveBeenCalled();
    expect(await createWithKey(app, "standalone-identity-refusal")).toMatchObject({
      outcome: "pending",
      reason: "unavailable",
    });
    expect(actor).toHaveBeenCalledOnce();
    expect(remote.posts()).toBe(0);
    state.log.flush?.();
    const raw = readPersistedActivityLog(stateDir);
    expect(raw).toContain('"targetFailure":"response-too-large"');
    expect(raw).not.toContain("x".repeat(100));
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

async function jiraWriteFixture(
  remote: ReturnType<typeof fakeJira>,
  verify: (
    compose: (state?: ConnectorState) => Promise<ConnectorApplication>,
    state: ConnectorState,
    directory: string,
  ) => Promise<void>,
  unconfirmedWrites = false,
  readOnly = false,
): Promise<void> {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-jira-write-"));
  const stateDirectory = join(directory, "state");
  const templates = join(directory, "templates");
  mkdirSync(templates);
  writeFileSync(join(templates, "task.md"), RULE);
  const state = openConnectorState(stateDirectory, "jira");
  const config = jiraConfig(
    {
      url: "https://127.0.0.1",
      stateDirectory,
      templateDirectory: templates,
      credential: { kind: "environment", name: "SYN_JIRA_TOKEN" },
      profile: readOnly ? "everyday" : "write",
      writesEnabled: !readOnly,
      ...(unconfirmedWrites ? { unconfirmedWrites } : {}),
    },
    directory,
  );
  const credential = {
    resolve: (): string => "synthetic-standalone-pat",
    assertNoCredential: vi.fn(),
  };
  try {
    await verify(
      (opened = state) => composeJira(config, { state: opened, credential }, remote.fetchImpl),
      state,
      stateDirectory,
    );
  } finally {
    state.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

it.each([true, false])(
  "blocks equivalent creates after a lost response (explicit links first: %s)",
  async (explicitFirst) => {
    const remote = fakeJira();
    await jiraWriteFixture(remote, async (compose, state) => {
      const app = await compose();
      const original = explicitFirst ? { links: [] } : {};
      const equivalent = explicitFirst ? {} : { links: [] };
      const key = "standalone-equivalent-first";
      expect(await createWithKey(app, key, original)).toMatchObject({ outcome: "unknown" });
      const observed = state.db
        .prepare("SELECT action_digest AS digest FROM chat_tool_mutations")
        .get();
      expect(await createWithKey(app, key, equivalent)).toMatchObject({
        outcome: "not-dispatched",
        reason: "conflict",
      });
      const restarted = await compose();
      expect(
        await createWithKey(restarted, "standalone-equivalent-next", equivalent),
      ).toMatchObject({
        outcome: "not-dispatched",
        reason: "earlier-effect-unsettled",
        actionDigest: observed?.digest,
      });
      expect(await createWithKey(restarted, key, original)).toMatchObject({
        outcome: "unknown",
        replayed: true,
      });
      expect(remote.posts()).toBe(1);
      expect(
        await createWithKey(restarted, "standalone-unrelated-write", {
          fields: { summary: "Different synthetic title" },
        }),
      ).toMatchObject({ outcome: "unknown" });
      expect(remote.posts()).toBe(2);
    });
  },
);

it("permits a deliberate equivalent create with a fresh key after confirmed success", async () => {
  const remote = fakeJira(activeActor, () =>
    Promise.resolve(
      Response.json({ key: SYNTHETIC_ISSUE.key, id: SYNTHETIC_ISSUE.id }, { status: 201 }),
    ),
  );
  await jiraWriteFixture(remote, async (compose) => {
    const app = await compose();
    expect(await createWithKey(app, "standalone-succeeded-first")).toMatchObject({
      outcome: "succeeded",
    });
    expect(await createWithKey(app, "standalone-succeeded-next", { links: [] })).toMatchObject({
      outcome: "succeeded",
    });
    expect(remote.posts()).toBe(2);
  });
});

function jiraRequests(remote: ReturnType<typeof fakeJira>): readonly string[] {
  return vi.mocked(remote.fetchImpl).mock.calls.map(([input, init]) => {
    const request = new Request(input, init);
    return `${request.method} ${new URL(request.url).pathname}`;
  });
}

it("only verifies the Jira actor before refusing a fresh write for a client without forms", async () => {
  const remote = fakeJira();
  await jiraWriteFixture(remote, async (compose, state) => {
    expect(
      await createWithKey(await compose(), "standalone-unsupported-default", {}, incapableClient()),
    ).toMatchObject({ outcome: "not-dispatched", reason: "confirmation-unavailable" });
    expect(jiraRequests(remote)).toEqual(["GET /rest/api/2/myself"]);
    expect(state.db.prepare("SELECT invocation_id FROM chat_tool_mutations").all()).toEqual([]);
  });
});

it("replays a lost Jira response after switching to a client without forms", async () => {
  const remote = fakeJira();
  await jiraWriteFixture(remote, async (compose) => {
    const key = "standalone-switch-client";
    const capable = { ...context(), supportsConfirmation: true };
    expect(await createWithKey(await compose(), key, {}, capable)).toMatchObject({
      outcome: "unknown",
    });
    vi.mocked(remote.fetchImpl).mockClear();
    expect(await createWithKey(await compose(), key, {}, incapableClient())).toMatchObject({
      outcome: "unknown",
      replayed: true,
    });
    expect(jiraRequests(remote)).toEqual(["GET /rest/api/2/myself"]);
    expect(remote.posts()).toBe(1);
  });
});

it("allows a client without forms only with the explicit unattended Jira setting", async () => {
  const remote = fakeJira();
  await jiraWriteFixture(
    remote,
    async (compose) => {
      expect(
        await createWithKey(await compose(), "standalone-unattended-opt-in", {}, incapableClient()),
      ).toMatchObject({ outcome: "unknown" });
      expect(remote.posts()).toBe(1);
    },
    true,
  );
});

function jiraWriteFrame(args: CatalogJsonObject): string {
  return (
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "connector_execute_write",
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "fixture", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }) + "\n"
  );
}

it("settles a dispatched Jira write after the client deadline and before stdin shutdown", async () => {
  let dispatch = (): void => undefined;
  const dispatched = new Promise<void>((resolve) => {
    dispatch = resolve;
  });
  let respond = (): void => undefined;
  const response = new Promise<Response>((resolve) => {
    respond = (): void => {
      resolve(Response.json({ key: SYNTHETIC_ISSUE.key, id: SYNTHETIC_ISSUE.id }, { status: 201 }));
    };
  });
  const remote = fakeJira(activeActor, () => {
    dispatch();
    return response;
  });
  await jiraWriteFixture(
    remote,
    async (compose, state) => {
      const app = await compose();
      const request = jiraWriteFrame(
        await jiraCreateArguments(app, "standalone-shutdown-deferred"),
      );
      const input = new PassThrough();
      const output = new PassThrough();
      const lines = createInterface({ input: output });
      const server = serveConnectorStdio({
        ...app,
        log: state.log,
        writesEnabled: true,
        server: { name: "jira-shutdown-fixture", version: "1" },
        streams: { input, output },
        onProtocolError: vi.fn(),
      });
      const deadline = new AbortController();
      const timeout = vi
        .spyOn(AbortSignal, "timeout")
        .mockReturnValueOnce(deadline.signal)
        .mockReturnValueOnce(deadline.signal);
      try {
        input.write(request);
        await dispatched;
        const readPhase = (): unknown =>
          state.db.prepare("SELECT phase FROM chat_tool_mutations").get();
        expect(readPhase()).toEqual({ phase: "dispatched" });
        deadline.abort(new DOMException("Synthetic deadline", "TimeoutError"));
        const reply = await lines[Symbol.asyncIterator]().next();
        expect(reply.value).toContain("The connector reached its deadline");
        input.end();
        const phaseOnClose = vi.fn(readPhase);
        const closed = server.close().then(phaseOnClose);
        await setImmediate();
        expect(phaseOnClose).not.toHaveBeenCalled();
        respond();
        expect(await closed).toEqual({ phase: "settled" });
        expect(remote.posts()).toBe(1);
      } finally {
        timeout.mockRestore();
        respond();
        await server.close();
        lines.close();
        input.destroy();
        output.destroy();
      }
    },
    true,
  );
});

// Keiko itself is one of the standalone server's clients: its external MCP host sets a tool aside
// when its schema fails the host's bound, so every tool of both profiles must pass it.
it.each([false, true])(
  "lists only tools Keiko's external MCP host admits (writes enabled: %s)",
  async (writesEnabled) => {
    await jiraWriteFixture(
      fakeJira(),
      async (compose, state) => {
        const app = await compose();
        const input = new PassThrough();
        const output = new PassThrough();
        const lines = createInterface({ input: output });
        const server = serveConnectorStdio({
          ...app,
          log: state.log,
          writesEnabled,
          server: { name: "jira-admission-fixture", version: "1" },
          streams: { input, output },
          onProtocolError: vi.fn(),
        });
        const _meta = {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "synthetic-client", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        };
        try {
          input.write(
            JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { _meta } }) +
              "\n",
          );
          const reply = await lines[Symbol.asyncIterator]().next();
          const listed = JSON.parse(reply.value ?? "") as {
            readonly result?: { readonly tools?: readonly { readonly name: string }[] };
          };
          const names = (listed.result?.tools ?? []).map(({ name }) => name);
          expect(names).toContain("jira_issue");
          const refused = (listed.result?.tools ?? []).filter(
            (tool) => admitExternalToolList({ tools: [tool] }) === undefined,
          );
          expect(refused.map(({ name }) => name)).toEqual([]);
          // The host's own listing bounds and one compiled validator per input and output schema.
          expect(await admitExternalToolsLikeHost(listed.result)).toEqual(names);
        } finally {
          await server.close();
          lines.close();
          input.destroy();
          output.destroy();
        }
      },
      false,
      !writesEnabled,
    );
  },
);

function incapableClient(): ConnectorMcpInvocation & { readonly supportsConfirmation: false } {
  return {
    ...context(),
    supportsConfirmation: false,
    confirm: () => Promise.resolve({ decision: "unsupported" }),
  };
}

it("preserves uncertainty if the actor or the journal cannot be read after a lost Jira response", async () => {
  const actor = vi.fn(activeActor);
  const remote = fakeJira(actor);
  await jiraWriteFixture(remote, async (compose, state) => {
    const key = "standalone-replay-unavailable";
    expect(await createWithKey(await compose(), key)).toMatchObject({ outcome: "unknown" });
    actor.mockImplementationOnce(() => Response.json({}, { status: 503 }));
    const pending = { outcome: "pending", reason: "unavailable" };
    const restarted = await compose();
    expect(await createWithKey(restarted, key, {}, incapableClient())).toMatchObject(pending);
    const broken: ConnectorState = {
      ...state,
      journal: (current) => {
        const journal = state.journal(current);
        vi.spyOn(journal, "find").mockImplementation(() => {
          throw new Error("Synthetic journal outage");
        });
        return journal;
      },
    };
    expect(await createWithKey(await compose(broken), key)).toMatchObject(pending);
    expect(await createWithKey(restarted, key)).toMatchObject({
      outcome: "unknown",
      replayed: true,
    });
    expect(remote.posts()).toBe(1);
  });
});

it("refuses unpublished v2 state and preserves its journal evidence", async () => {
  const remote = fakeJira();
  await jiraWriteFixture(remote, async (compose, state, directory) => {
    const key = "standalone-legacy-write";
    expect(await createWithKey(await compose(), key)).toMatchObject({ outcome: "unknown" });
    state.db.exec("PRAGMA user_version=2");
    state.close();
    expect(() => openConnectorState(directory, "jira")).toThrow(/unsupported version/u);
    const stored = new DatabaseSync(join(directory, "jira.sqlite"), { readOnly: true });
    try {
      expect(stored.prepare("SELECT outcome FROM chat_tool_mutations").get()).toEqual({
        outcome: "unknown",
      });
    } finally {
      stored.close();
    }
    expect(remote.posts()).toBe(1);
  });
});

it("releases one uncertain Jira effect only after interactive verification is durably recorded", async () => {
  const remote = fakeJira();
  await jiraWriteFixture(remote, async (compose, state, directory) => {
    const app = await compose();
    const key = "standalone-manual-original";
    expect(await createWithKey(app, key)).toMatchObject({ outcome: "unknown" });
    const refusal = await createWithKey(app, "standalone-manual-blocked", { links: [] });
    expect(refusal).toMatchObject({
      outcome: "not-dispatched",
      reason: "earlier-effect-unsettled",
    });
    const { actionDigest, attemptDigest } = refusal;
    if (typeof actionDigest !== "string" || typeof attemptDigest !== "string")
      throw new Error("Missing earlier Jira effect identity");
    const configPath = join(directory, "recovery.json");
    writeFileSync(
      configPath,
      JSON.stringify({
        url: "https://127.0.0.1",
        stateDirectory: directory,
        credential: { kind: "environment", name: "SYN_UNUSED_FOR_RECOVERY" },
      }),
      { mode: 0o600 },
    );
    const args = ["--config", configPath];
    const confirm = vi.fn<(digest: string) => Promise<boolean>>().mockResolvedValue(false);
    const report = vi.fn();
    const verify = (interactive = true): Promise<number> =>
      runJiraMaintenance(args, attemptDigest, { interactive, confirm, report });
    expect(await verify(false)).toBe(1);
    expect(confirm).not.toHaveBeenCalled();
    expect(await verify()).toBe(1);
    confirm.mockResolvedValue(true);
    expect(await verify()).toBe(1);
    expect(report).toHaveBeenLastCalledWith(expect.stringContaining("already in use"));
    expectUncommittedRelease(state, directory, attemptDigest);
    expect(await createWithKey(app, "standalone-still-blocked")).toMatchObject({
      reason: "earlier-effect-unsettled",
    });
    expect(remote.posts()).toBe(1);
    state.close();
    const persist = vi.spyOn(activityLog, "persistActivityLogEvents").mockReturnValueOnce(false);
    try {
      expect(await verify()).toBe(1);
    } finally {
      persist.mockRestore();
    }
    const actual = await vi.importActual<typeof activityLog>("@oscharko-dev/keiko-activity-log");
    const releaseLog = vi
      .spyOn(activityLog, "persistActivityLogEvents")
      .mockImplementationOnce(actual.persistActivityLogEvents)
      .mockReturnValueOnce(false);
    vi.stubEnv("KEIKO_LOG_LEVEL", "warn");
    try {
      expect(await verify()).toBe(1);
      expect(report).toHaveBeenLastCalledWith(expect.stringContaining("The fence was released"));
      expect(await verify()).toBe(0);
    } finally {
      releaseLog.mockRestore();
      vi.unstubAllEnvs();
    }
    expect(confirm).toHaveBeenLastCalledWith(attemptDigest);
    expect(remote.posts()).toBe(1);
    await withJiraState(directory, async (reopened) => {
      const restarted = await compose(reopened);
      expect(await createWithKey(restarted, key)).toMatchObject({
        outcome: "unknown",
        replayed: true,
      });
      expect(await createWithKey(restarted, "standalone-new-after-release")).toMatchObject({
        outcome: "unknown",
      });
    });
    expect(remote.posts()).toBe(2);
    expect(await verify()).toBe(0);
    await withJiraState(directory, async (reopened) => {
      const later = await createWithKey(await compose(reopened), "standalone-second-refusal");
      expect(later).toMatchObject({ reason: "earlier-effect-unsettled", actionDigest });
      expect(later.attemptDigest).not.toBe(attemptDigest);
    });
    const record = persistedActivityLogLines(
      readPersistedActivityLog(directory),
      "connector.standalone.lifecycle",
    ).find((line) => line.includes('"reconciliationStep":"released"'));
    if (record === undefined) throw new Error("Missing durable verification evidence");
    expect(expectActivityLogProof("connector.standalone.lifecycle.line", record)).toMatchObject({
      connector: "jira",
      phase: "reconciliation",
      actionDigest,
      attemptDigest,
      reconciliationStep: "released",
      outcome: "ready",
    });
    expect(record).not.toContain(SYNTHETIC_TITLE);
  });
});

async function withJiraState(
  directory: string,
  run: (state: ConnectorState) => Promise<void>,
): Promise<void> {
  const state = openConnectorState(directory, "jira");
  try {
    await run(state);
  } finally {
    state.close();
  }
}

function expectUncommittedRelease(state: ConnectorState, directory: string, attempt: string): void {
  const exec = state.db.exec.bind(state.db);
  const failCommit = vi.spyOn(state.db, "exec").mockImplementation((sql) => {
    if (sql === "COMMIT") throw new Error("Synthetic commit failure");
    exec(sql);
  });
  try {
    expect(() => recordJiraNoEffect(state, directory, attempt)).toThrow(/commit failure/u);
  } finally {
    failCommit.mockRestore();
  }
  const raw = readPersistedActivityLog(directory);
  expect(raw).toContain('"reconciliationStep":"verified-no-effect"');
  expect(raw).not.toContain('"reconciliationStep":"released"');
}

async function createWithKey(
  app: ConnectorApplication,
  writeKey: string,
  variants: CatalogJsonObject = {},
  invocation = context(),
): Promise<CatalogJsonObject> {
  const tools = app.provider.tools();
  const write = tools.find(({ name }) => name === "connector_execute_write");
  if (write === undefined) throw new Error("Missing Jira write executor");
  return (await write.execute(await jiraCreateArguments(app, writeKey, variants), invocation)).data;
}

async function jiraCreateArguments(
  app: ConnectorApplication,
  writeKey: string,
  variants: CatalogJsonObject = {},
): Promise<CatalogJsonObject> {
  const describe = app.provider.tools().find(({ name }) => name === "connector_describe");
  const descriptor = await describe?.execute({ operation: "keiko.jira.create" }, context());
  const contractDigest = descriptor?.data.contractDigest;
  if (typeof contractDigest !== "string") throw new Error("Missing Jira create");
  return {
    operation: "keiko.jira.create",
    contractDigest,
    writeKey,
    arguments: {
      projectId: "10000",
      issueTypeId: "3",
      fields: { summary: SYNTHETIC_TITLE },
      ...variants,
    },
  };
}

function checkSetup(): {
  readonly config: ReturnType<typeof jiraConfig>;
  readonly state: ConnectorState;
  readonly close: () => void;
} {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-standalone-jira-check-"));
  const stateDir = join(directory, "state");
  const state = openConnectorState(stateDir, "jira");
  const config = jiraConfig(
    {
      url: "https://127.0.0.1",
      stateDirectory: stateDir,
      credential: { kind: "environment", name: "SYN_JIRA_TOKEN" },
    },
    directory,
  );
  return {
    config,
    state,
    close: (): void => {
      state.close();
      rmSync(directory, { recursive: true, force: true });
    },
  };
}

it("reads the Jira identity in check mode and never when only composing", async () => {
  const setup = checkSetup();
  const credential = {
    resolve: (): string => "synthetic-standalone-pat",
    assertNoCredential: vi.fn(),
  };
  try {
    const composed = fakeJira();
    await composeJira(setup.config, { state: setup.state, credential }, composed.fetchImpl);
    expect(composed.fetchImpl).not.toHaveBeenCalled();
    const checked = fakeJira();
    await composeJira(
      setup.config,
      { state: setup.state, credential, check: true },
      checked.fetchImpl,
    );
    expect(jiraRequests(checked)).toEqual(["GET /rest/api/2/myself"]);
  } finally {
    setup.close();
  }
});

it("fails the check when Jira cannot be reached or does not know the person", async () => {
  const setup = checkSetup();
  const credential = {
    resolve: (): string => "synthetic-standalone-pat",
    assertNoCredential: vi.fn(),
  };
  try {
    const unreachable = vi.fn<typeof fetch>(() => Promise.reject(new TypeError("offline")));
    await expect(
      composeJira(setup.config, { state: setup.state, credential, check: true }, unreachable),
    ).rejects.toThrow(/Jira identity verification failed/u);
    const refused = fakeJira(() => Response.json({}, { status: 401 }));
    await expect(
      composeJira(setup.config, { state: setup.state, credential, check: true }, refused.fetchImpl),
    ).rejects.toThrow(/Jira identity verification failed/u);
  } finally {
    setup.close();
  }
});

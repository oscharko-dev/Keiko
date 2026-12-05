import { mkdtempSync, realpathSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ConnectorMcpInvocation } from "@oscharko-dev/keiko-mcp";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { field } from "../../../tests/support/jira-managed-remote.js";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import { composeJira } from "./jira-provider.js";
import type { ConnectorApplication } from "./application.js";
import { openConnectorState } from "./state.js";
import { jiraConfig } from "./config.js";

const SYNTHETIC_ISSUE = { key: "SYN-1", id: "10001", fields: { summary: "Synthetic issue" } };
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

function fakeJira(): { fetchImpl: typeof fetch; posts: () => number } {
  let posts = 0;
  const fetchImpl = vi.fn<typeof fetch>((input, init) => {
    const request = new Request(input, init);
    const path = new URL(request.url).pathname;
    if (path.endsWith("/myself"))
      return Promise.resolve(Response.json({ key: "SYN-USER", active: true }));
    if (request.method === "POST") {
      expect(path).toBe("/rest/api/2/issue");
      posts += 1;
      return Promise.reject(new TypeError("Synthetic lost response"));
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
    if (path.endsWith("/issue/SYN-1")) return Promise.resolve(Response.json(SYNTHETIC_ISSUE));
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
    confirm: () => Promise.resolve({ decision: "unsupported" }),
  };
}

it("reuses Jira reads and template admission, and preserves a lost create across a process restart", async () => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-standalone-jira-"));
  const templates = join(directory, "templates");
  mkdirSync(templates);
  writeFileSync(join(templates, "task.md"), RULE);
  const stateDir = join(directory, "state");
  let state = openConnectorState(stateDir);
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
    const valid = args("Valid synthetic issue title");
    expect(await write.execute(valid, context())).toMatchObject({ data: { outcome: "unknown" } });
    expect(remote.posts()).toBe(1);
    expect(await write.execute(args("Changed synthetic issue title"), context())).toMatchObject({
      data: { outcome: "not-dispatched", reason: "conflict" },
    });
    expect(
      await write.execute(args("Valid synthetic issue title", "standalone-write-0002"), context()),
    ).toMatchObject({ data: { outcome: "pending" } });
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
    expect(raw).not.toContain("Valid synthetic issue title");
    state.close();
    state = openConnectorState(stateDir);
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

import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ConnectorMcpInvocation } from "@oscharko-dev/keiko-mcp";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../tests/support/activity-log-proof.js";
import type { ApplicationPorts } from "./application.js";
import { gitHubConfig, jiraConfig } from "./config.js";
import { gitHubHttp } from "./github-http.js";
import { jiraHttp } from "./jira-http.js";
import { openConnectorState } from "./state.js";

const SECRET = "synthetic-provider-transport-credential";
const CORRELATION = "synthetic-transport-correlation";
const CONTEXT: ConnectorMcpInvocation = {
  signal: new AbortController().signal,
  correlationId: CORRELATION,
  invocationId: "synthetic-transport-call",
  beforeEffect: () => true,
  confirm: () => Promise.resolve({ decision: "unsupported" }),
};

async function withTransport(
  connector: "jira" | "github",
  run: (ports: ApplicationPorts, directory: string) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-provider-http-"));
  const directory = join(root, "state");
  const state = openConnectorState(directory, connector);
  try {
    await run(
      {
        state,
        credential: {
          resolve: () => SECRET,
          assertNoCredential: vi.fn(),
        },
      },
      directory,
    );
  } finally {
    state.close();
    rmSync(root, { recursive: true, force: true });
  }
}

it("refuses stale and out-of-scope GitHub work before provider transport", async () => {
  await withTransport("github", async (ports, directory) => {
    const config = gitHubConfig(
      {
        url: "https://github.com",
        repositories: [{ id: 8, owner: "fixture", name: "test" }],
        defaultRepositoryId: 8,
        stateDirectory: directory,
        profile: "write",
        writesEnabled: true,
        credential: { kind: "environment", name: "SYN_UNUSED_CREDENTIAL" },
      },
      directory,
    );
    const remote = vi.fn<typeof fetch>((input, init) => {
      const request = new Request(input, init);
      expect(request.method).toBe("GET");
      const path = new URL(request.url).pathname;
      if (path === "/meta") return Promise.resolve(Response.json({}));
      if (path === "/user")
        return Promise.resolve(Response.json({ id: 1, login: "fixture-reviewer" }));
      throw new Error("Unadmitted synthetic request reached GitHub");
    });
    const http = await gitHubHttp(config, ports, remote);
    const verifiedCalls = remote.mock.calls.length;
    expect(verifiedCalls).toBeGreaterThan(0);
    const request = {
      repositoryId: 8,
      number: 2,
      kind: "create-review",
      head: "a".repeat(40),
      body: "Synthetic body",
      event: "COMMENT",
      comments: [],
    } as const;
    const cancelled = { kind: "cancelled", notDispatched: true };
    expect(await http.write(CONTEXT, () => false)(request)).toEqual(cancelled);
    expect(await http.write(CONTEXT, () => true)({ ...request, repositoryId: 9 })).toEqual(
      cancelled,
    );
    expect(
      await http.read({ ...CONTEXT, beforeEffect: () => false })({
        kind: "rest",
        accept: "json",
        path: "/repositories/8/pulls/2",
        query: new URLSearchParams(),
      }),
    ).toEqual({ kind: "stale-connection" });
    expect(remote).toHaveBeenCalledTimes(verifiedCalls);
  });
});

it("withholds a Jira credential reflection and persists the correlated refusal", async () => {
  await withTransport("jira", async (ports, directory) => {
    const config = jiraConfig(
      {
        url: "https://127.0.0.1",
        stateDirectory: directory,
        credential: { kind: "environment", name: "SYN_UNUSED_CREDENTIAL" },
      },
      directory,
    );
    const remote = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({ marker: SECRET })));
    const result = await jiraHttp(config, ports, remote)(CONTEXT)({
      method: "GET",
      url: "https://127.0.0.1/rest/api/2/project",
      timeoutMs: 1000,
      maxBodyBytes: 1024,
    });
    expect(remote).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ kind: "response", bodyText: "", truncated: true });
    const logs = readPersistedActivityLog(directory);
    const refused = persistedActivityLogLines(logs, "connector.standalone.lifecycle").find((line) =>
      line.includes('"phase":"credential-floor"'),
    );
    if (refused === undefined) throw new Error("Missing Jira credential-floor receipt");
    expect(expectActivityLogProof("connector.standalone.lifecycle.line", refused)).toMatchObject({
      connector: "jira",
      phase: "credential-floor",
      outcome: "refused",
      correlationId: CORRELATION,
    });
    expect(logs).not.toContain(SECRET);
  });
});

it("retains the closed GitHub verification reason when authentication is refused", async () => {
  await withTransport("github", async (ports, directory) => {
    const config = gitHubConfig(
      {
        url: "https://github.com",
        repositories: [{ id: 8, owner: "fixture", name: "test" }],
        defaultRepositoryId: 8,
        stateDirectory: directory,
        credential: { kind: "environment", name: "SYN_UNUSED_CREDENTIAL" },
      },
      directory,
    );
    const remote = vi.fn<typeof fetch>((input, init) => {
      const path = new URL(new Request(input, init).url).pathname;
      return Promise.resolve(
        path === "/meta" ? Response.json({}) : Response.json({}, { status: 401 }),
      );
    });
    await expect(gitHubHttp(config, ports, remote)).rejects.toThrow(/verification failed/u);
    const logs = readPersistedActivityLog(directory);
    const result = persistedActivityLogLines(logs, "connector.standalone.lifecycle")[0];
    if (result === undefined) throw new Error("Missing GitHub target-admission receipt");
    expect(expectActivityLogProof("connector.standalone.lifecycle.line", result)).toMatchObject({
      connector: "github",
      phase: "target-admission",
      outcome: "refused",
      targetFailure: "invalid-or-expired-token",
    });
    expect(logs).not.toContain(SECRET);
  });
});

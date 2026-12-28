import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runCli } from "@oscharko-dev/keiko-cli";
import type {
  AnalyzedSupportReport,
  AnalyzedSupportReportTimeline,
} from "@oscharko-dev/keiko-activity-log/reader";
import type {
  GitHubConnectionIdentity,
  GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { NO_LOCAL_VAULT_KEYCHAIN } from "@oscharko-dev/keiko-security/secret-vault";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { mockRequest, mockResponse } from "../_support.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import { buildUiHandlerDeps, type UiHandlerDeps } from "../deps.js";
import { createFileServerLogSink } from "../observability/index.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { handleUpdateChat } from "../store-handlers.js";
import {
  createGitHubChatCatalogRuntime,
  type GitHubCatalogConsumer,
} from "./chatCatalogRuntime.js";
import { githubPodRoutes } from "./podRoutes.js";
import { createGitHubPodRuntime } from "./podRuntime.js";
import { createGitHubConnectionRuntime } from "./wiring.js";
import type { CatalogHandlerContext } from "../tool-catalog/catalogToolPorts.js";

const CORRELATION = "github-pod-support-proof";
const BASE = "/api/github-connectors";
const DISPLAY_NAME = "Synthetic private Pod name";
const TOKEN = "synthetic-pod-support-token";
const TITLE = "Synthetic private upstream title";
const REPO = { id: 101, owner: "support-fixture-org", name: "primary-fixture" };
const SECOND = { ...REPO, id: 102, name: "second-fixture" };

function providerReply(input: Parameters<typeof fetch>[0]): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.pathname === "/user") return Promise.resolve(Response.json({ id: 42, login: "fixture" }));
  const repos = [REPO, SECOND].map(({ id, owner, name }) => ({
    id,
    owner: { login: owner },
    name,
  }));
  if (url.pathname === "/user/repos") return Promise.resolve(Response.json(repos));
  const repo = repos.find(({ owner, name }) => url.pathname === `/repos/${owner.login}/${name}`);
  if (repo !== undefined) return Promise.resolve(Response.json(repo));
  if (url.pathname.endsWith("/pulls")) return Promise.resolve(Response.json([]));
  if (url.pathname === `/repositories/${String(REPO.id)}/pulls/7`)
    return Promise.resolve(Response.json({ number: 7, state: "open", title: TITLE }));
  throw new Error("Unexpected synthetic GitHub request");
}

interface Fixture {
  readonly root: string;
  readonly activity: ReturnType<typeof createFileServerLogSink>;
  readonly deps: UiHandlerDeps;
  readonly connection: GitHubConnectionIdentity;
  readonly pods: ReturnType<typeof createGitHubPodRuntime>;
  readonly catalog: ReturnType<typeof createGitHubChatCatalogRuntime>;
  readonly ownerDigest: string;
  readonly cookie: string;
  readonly chatId: string;
}

async function fixture(onTestFinished: (cleanup: () => Promise<void>) => void): Promise<Fixture> {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-support-proof-"));
  const activity = createFileServerLogSink(root, { level: "debug" });
  const configPath = join(root, "keiko.config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      providers: [
        {
          modelId: "synthetic-model",
          baseUrl: "https://provider.example.invalid/v1",
          apiKey: "synthetic-unused",
          timeoutMs: 5000,
          maxRetries: 0,
          retryBaseDelayMs: 1,
        },
      ],
    }),
  );
  const env = { KEIKO_OS_KEYCHAIN: "off" };
  const deps = buildUiHandlerDeps({
    configPath,
    evidenceDir: join(root, "evidence"),
    uiDbPath: join(root, "ui.db"),
    env,
    activityLog: activity,
  });
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const connections = createGitHubConnectionRuntime({
    configPath,
    env,
    activityLog: activity,
    keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
    egress: () => undefined,
    fetchImpl: providerReply,
  });
  const pods = createGitHubPodRuntime({ configPath, connections });
  const catalog = createGitHubChatCatalogRuntime(connections, undefined, {
    sendingAllowed: true,
  });
  onTestFinished(async () => {
    await catalog.close();
    await deps.dispose?.();
    activity.close?.();
    rmSync(root, { recursive: true, force: true });
  });
  Object.assign(deps, {
    githubConnections: connections,
    githubPods: pods,
    codingAppSessionChannel: channel,
  });
  const ownerDigest = localConnectorPodOwnerDigest(deps);
  const paired = channel.pair(fakePairingRequestBody());
  if (ownerDigest === undefined || !paired.paired) throw new Error("Missing synthetic authority");
  const saved = await connections.custody.save("https://github.com", TOKEN, undefined, {
    current: () => true,
    correlationId: "github-support-fixture-setup",
  });
  if (saved.status !== "saved") throw new Error("Missing synthetic GitHub connection");
  deps.store.createProject(root);
  const chat = deps.store.createChat(root, "Synthetic support Chat", "synthetic-model");
  const { id, generation } = saved.connection;
  const cookie = `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`;
  return {
    root,
    activity,
    deps,
    connection: { id, generation },
    pods,
    catalog,
    ownerDigest,
    cookie,
    chatId: chat.id,
  };
}

interface RequestInput {
  readonly method: string;
  readonly path: string;
  readonly body?: object;
  readonly id?: string;
  readonly query?: string;
  readonly cookie?: string;
}

function requestContext(f: Fixture, input: RequestInput): RouteContext {
  return {
    req: mockRequest({
      method: input.method,
      headers: { cookie: input.cookie ?? f.cookie },
      body: JSON.stringify(input.body ?? {}),
    }),
    res: mockResponse().res,
    params: input.id === undefined ? {} : { id: input.id },
    url: new URL(`${input.path}${input.query ?? ""}`, "http://127.0.0.1"),
    correlationId: CORRELATION,
  };
}

function podRoute(f: Fixture, input: RequestInput): Promise<RouteResult> {
  const route = githubPodRoutes.find(
    ({ method, pattern }) => method === input.method && pattern === input.path,
  );
  if (route === undefined) throw new Error("Missing production GitHub Pod route");
  return route.handler(requestContext(f, input), f.deps);
}

async function createPod(f: Fixture): Promise<GitHubPodView> {
  const result = await podRoute(f, {
    method: "POST",
    path: `${BASE}/pods`,
    body: {
      displayName: DISPLAY_NAME,
      connection: f.connection,
      repositories: [REPO],
      defaultRepositoryId: REPO.id,
    },
  });
  expect(result.status).toBe(200);
  const [pod] = f.pods.list(f.ownerDigest);
  if (pod === undefined) throw new Error("Missing created GitHub Pod");
  return pod;
}

function changeBinding(f: Fixture, id: string | null, cookie = f.cookie): Promise<RouteResult> {
  const chat = f.deps.store.findChatById(f.chatId);
  if (chat?.groundingScopeIdentity === undefined) throw new Error("Missing Chat scope identity");
  return handleUpdateChat(
    requestContext(f, {
      method: "PATCH",
      path: "/api/chats",
      query: `?id=${f.chatId}`,
      cookie,
      body: { githubPodId: id, expectedGroundingScopeIdentity: chat.groundingScopeIdentity },
    }),
    f.deps,
  );
}

async function readBoundPull(f: Fixture, generation: number): Promise<void> {
  const boundId = f.deps.store.findChatById(f.chatId)?.githubPodBinding?.podId;
  const pod =
    boundId === undefined ? undefined : f.pods.resolve(f.ownerDigest, boundId, generation);
  const managed = await f.catalog.get();
  const read = managed.handlerBindings.find(
    ({ catalogAction }) => catalogAction === "github.pull-request",
  );
  if (pod === undefined || read === undefined) throw new Error("Missing bound GitHub read");
  const expiry = new Date(Date.now() + 60_000).toISOString();
  const context: CatalogHandlerContext<GitHubCatalogConsumer> = {
    pod,
    runId: "github-support-proof",
    correlationId: CORRELATION,
    authority: "synthetic-authority",
    authorityExpiresAt: expiry,
    deadlineAt: expiry,
    actionId: "github-support-proof-action",
    invocationId: "github-support-proof-read",
    signal: new AbortController().signal,
    beforeEffect: () => true,
    mutationGuard: { check: () => true },
    createCursor: () => "synthetic-cursor",
    pageSequence: 0,
    current: () => f.pods.isCurrent(f.ownerDigest, pod.pod.id, generation),
    maxTextBytes: 1200,
  };
  expect((await read.execute({ number: 7 }, context)).data).toMatchObject({
    outcome: "succeeded",
    operation: "github.pull-request",
    items: [{ number: 7, title: TITLE }],
  });
}

async function supportCommand(f: Fixture, args: readonly string[]): Promise<string> {
  const output: string[] = [];
  const exitCode = await runCli(
    ["support", ...args],
    {
      out: (text) => {
        output.push(text);
      },
      err: () => undefined,
    },
    { KEIKO_STATE_DIR: f.root, KEIKO_OS_KEYCHAIN: "off" },
  );
  expect(exitCode).toBe(0);
  return output.join("");
}

function keepGitHubFacts(lines: AnalyzedSupportReportTimeline["lines"]): unknown[] {
  return lines.flatMap(({ op, extra }) => {
    if (op === "github.pod.activity") return [[op, extra?.action, extra?.outcome]];
    if (op === "github.operation.read") return [[op, extra?.operation, extra?.outcome]];
    return [];
  });
}

it("reconstructs the GitHub Pod lifecycle through one support CLI timeline", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const pod = await createPod(f);
  expect((await changeBinding(f, pod.id)).status).toBe(200);
  await readBoundPull(f, pod.generation);
  expect((await changeBinding(f, null)).status).toBe(200);
  expect(f.deps.store.findChatById(f.chatId)?.githubPodBinding).toBeUndefined();
  f.activity.flush?.();

  const destination = join(f.root, "reports");
  await supportCommand(f, [
    "export",
    "--state-dir",
    f.root,
    "--out",
    destination,
    "--correlation-id",
    CORRELATION,
  ]);
  const [report] = readdirSync(destination);
  if (report === undefined) throw new Error("Missing canonical support report");
  const path = join(destination, report);
  const analysis = JSON.parse(
    await supportCommand(f, ["analyze", path, "--json"]),
  ) as AnalyzedSupportReport;
  const expected = [
    ["github.pod.activity", "create", "completed"],
    ["github.pod.activity", "bind", "completed"],
    ["github.operation.read", "github.pull-request", "completed"],
    ["github.pod.activity", "unbind", "completed"],
  ];
  const correlation = analysis.analysis.timelines.find(({ lines }) =>
    lines.some(({ op, extra }) => op === "github.pod.activity" && extra?.action === "create"),
  )?.correlationId;
  if (correlation === undefined) throw new Error("Missing exported correlation");
  const serialized = await supportCommand(f, [
    "analyze",
    path,
    "--correlation-id",
    correlation,
    "--json",
  ]);
  const timeline = JSON.parse(serialized) as AnalyzedSupportReportTimeline;
  expect(timeline.kind).toBe("keiko.support.report-timeline");
  expect(timeline.correlationId).toBe(correlation);
  expect(keepGitHubFacts(timeline.lines)).toEqual(expected);
  for (const privateValue of [TOKEN, DISPLAY_NAME, TITLE, REPO.owner, REPO.name, f.root, pod.id]) {
    expect(serialized).not.toContain(privateValue);
  }
});

it("persists closed outcomes for the remaining GitHub Pod route actions", async ({
  onTestFinished,
}) => {
  const f = await fixture(onTestFinished);
  const pod = await createPod(f);
  const list = { method: "GET", path: `${BASE}/pods` };
  const repositories = {
    method: "GET",
    path: `${BASE}/connections/:id/repositories`,
    id: f.connection.id,
  };
  const patch = { method: "PATCH", path: `${BASE}/pods/:id`, id: pod.id };
  const add = { method: "POST", path: `${BASE}/pods/:id/repositories`, id: pod.id };
  expect((await podRoute(f, list)).status).toBe(200);
  expect((await podRoute(f, { ...list, cookie: "" })).status).toBe(403);
  expect((await podRoute(f, { ...repositories, query: "?generation=1" })).status).toBe(200);
  expect((await podRoute(f, repositories)).status).toBe(400);
  expect(
    (await podRoute(f, { ...patch, body: { expectedRevision: 7, displayName: "Stale edit" } }))
      .status,
  ).toBe(409);
  expect((await podRoute(f, { ...patch, body: { expectedRevision: 1 } })).status).toBe(400);
  expect(
    (
      await podRoute(f, {
        ...add,
        body: { expectedRevision: 1, repository: `${SECOND.owner}/${SECOND.name}` },
      })
    ).status,
  ).toBe(200);
  expect((await changeBinding(f, pod.id, "")).status).toBe(400);
  expect((await changeBinding(f, null, "")).status).toBe(400);
  f.activity.flush?.();
  const persisted = readPersistedActivityLog(f.root);
  const rows = persistedActivityLogLines(persisted, "github.pod.activity").map((line) => {
    const { correlationId, action, outcome, reason } = expectActivityLogProof(
      "github.pod.activity.body-free",
      line,
    );
    expect(correlationId).toBe(CORRELATION);
    return [action, outcome, reason];
  });
  expect(rows).toEqual([
    ["create", "completed", undefined],
    ["list", "completed", undefined],
    ["list", "refused", "authorization-changed"],
    ["list-repositories", "completed", undefined],
    ["list-repositories", "refused", "invalid-request"],
    ["rename", "refused", "changed"],
    ["update", "refused", "invalid-request"],
    ["add-repository", "completed", undefined],
    ["bind", "refused", "authorization-changed"],
    ["unbind", "refused", "authorization-changed"],
  ]);
  for (const privateValue of [
    TOKEN,
    DISPLAY_NAME,
    REPO.owner,
    REPO.name,
    SECOND.name,
    f.root,
    pod.id,
  ]) {
    expect(persistedActivityLogLines(persisted, "github.pod.activity").join("\n")).not.toContain(
      privateValue,
    );
  }
});

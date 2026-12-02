import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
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
import { jiraChatActorDigest } from "../atlassian/jiraPodAccess.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME } from "../coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import { createFileServerLogSink } from "../observability/index.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { githubPodRoutes } from "./podRoutes.js";
import { createGitHubPodRuntime, type GitHubPodRuntime } from "./podRuntime.js";
import { createGitHubConnectionRuntime, type GitHubConnectionRuntime } from "./wiring.js";

const BASE = "/api/github-connectors";
const WEB_URL = "https://github.com";
const PRIVATE_FIXTURE = "synthetic-pod-connection-secret";
const CORRELATION = "github-pod-route-proof";
const REPOSITORY = { id: 101, owner: "fixture-organization", name: "primary" };
const SECOND = { id: 102, owner: "fixture-organization", name: "second" };
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface Fixture {
  readonly stateDir: string;
  readonly sink: ReturnType<typeof createFileServerLogSink>;
  readonly fetchImpl: Mock<typeof fetch>;
  readonly serverPrincipal: () => string;
  readonly channel: ReturnType<typeof createCodingAppSessionChannel>;
  readonly cookie: string;
  readonly ownerDigest: string;
  readonly connections: GitHubConnectionRuntime;
  readonly restart: () => GitHubPodRuntime;
  readonly pods: GitHubPodRuntime;
}

function repositoryResult(repo: typeof REPOSITORY): Record<string, unknown> {
  return { id: repo.id, owner: { login: repo.owner }, name: repo.name, other: "raw-upstream-data" };
}

function requestUrl(input: Parameters<typeof fetch>[0] | undefined): URL {
  if (input === undefined) throw new Error("Missing GitHub request.");
  if (input instanceof URL) return input;
  return new URL(typeof input === "string" ? input : input.url);
}

function mockResponse(path: string): Response {
  if (path === "/user") return Response.json({ id: 88, login: "fixture-pod-account" });
  if (path === "/user/repos")
    return Response.json([repositoryResult(REPOSITORY), repositoryResult(SECOND)], {
      headers: { link: '<https://untrusted.invalid/private>; rel="next"' },
    });
  if (path === "/repos/fixture-organization/primary")
    return Response.json(repositoryResult(REPOSITORY));
  if (path === "/repos/fixture-organization/second") return Response.json(repositoryResult(SECOND));
  if (path.endsWith("/pulls")) return Response.json([]);
  return Response.json({ message: "private provider failure" }, { status: 404 });
}

function fixture(): Fixture {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-pods-"));
  const sink = createFileServerLogSink(stateDir, { level: "debug" });
  cleanups.push(() => {
    sink.close?.();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const serverPrincipal = (): string => "private-local-pod-owner";
  const ownerDigest = jiraChatActorDigest({ serverPrincipal });
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired || ownerDigest === undefined)
    throw new Error("Could not pair fixture session.");
  const fetchImpl = vi.fn<typeof fetch>((input) =>
    Promise.resolve(mockResponse(requestUrl(input).pathname)),
  );
  const configPath = join(stateDir, "keiko.config.json");
  const connections = createGitHubConnectionRuntime({
    configPath,
    env: {},
    keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
    activityLog: sink,
    egress: () => undefined,
    fetchImpl,
  });
  const restart = (): GitHubPodRuntime => createGitHubPodRuntime({ configPath, connections });
  return {
    stateDir,
    sink,
    fetchImpl,
    serverPrincipal,
    ownerDigest,
    channel,
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
    connections,
    restart,
    pods: restart(),
  };
}

interface Endpoint {
  readonly method: string;
  readonly suffix: string;
  readonly query?: string;
  readonly body?: unknown;
  readonly id?: string;
  readonly cookie?: string;
}

function invoke(f: Fixture, endpoint: Endpoint): Promise<RouteResult> {
  const pattern = BASE + endpoint.suffix;
  const route = githubPodRoutes.find(
    (entry) => entry.method === endpoint.method && entry.pattern === pattern,
  );
  if (route === undefined) throw new Error("Expected GitHub Pod route.");
  const req = new IncomingMessage(new Socket());
  req.complete = true;
  req.headers.cookie = endpoint.cookie ?? f.cookie;
  req.headers["content-type"] = "application/json";
  req.push(Buffer.from(JSON.stringify(endpoint.body ?? {})));
  req.push(null);
  const ctx: RouteContext = {
    req,
    res: new ServerResponse(req),
    params: endpoint.id === undefined ? {} : { id: encodeURIComponent(endpoint.id) },
    url: new URL(pattern + (endpoint.query ?? ""), "http://127.0.0.1"),
    correlationId: CORRELATION,
  };
  return route.handler(ctx, {
    codingAppSessionChannel: f.channel,
    serverPrincipal: f.serverPrincipal,
    githubPods: f.pods,
  });
}

async function connection(
  f: Fixture,
  original?: GitHubConnectionIdentity,
): Promise<GitHubConnectionIdentity> {
  const result = await f.connections.custody.save(WEB_URL, PRIVATE_FIXTURE, original, {
    current: () => true,
    correlationId: CORRELATION,
  });
  if (result.status !== "saved") throw new Error("Could not verify fixture connection.");
  const { id, generation } = result.connection;
  return { id, generation };
}

async function createPod(f: Fixture, connection: GitHubConnectionIdentity): Promise<GitHubPodView> {
  const response = await invoke(f, {
    method: "POST",
    suffix: "/pods",
    body: {
      displayName: "Fixture GitHub Pod",
      connection,
      repositories: [REPOSITORY],
      defaultRepositoryId: REPOSITORY.id,
    },
  });
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({ status: "saved" });
  const [pod] = f.pods.list(f.ownerDigest);
  if (pod === undefined) throw new Error("Could not create fixture GitHub Pod.");
  return pod;
}

describe("GitHub Pod human routes", () => {
  it("lists only bounded repository identities, without following an upstream next URL", async () => {
    const f = fixture();
    const verified = await connection(f);
    const response = await invoke(f, {
      method: "GET",
      suffix: "/connections/:id/repositories",
      id: verified.id,
      query: `?generation=${String(verified.generation)}&page=1`,
    });
    expect(response.body).toEqual({
      status: "listed",
      repositories: [REPOSITORY, SECOND],
      nextPage: 2,
    });
    const read = requestUrl(f.fetchImpl.mock.calls[1]?.[0]);
    expect(read.origin).toBe("https://api.github.com");
    expect(read.pathname).toBe("/user/repos");
    expect(read.searchParams.get("page")).toBe("1");
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("proves metadata and pull access, retains unknown permissions, and restores the server binding", async () => {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    expect(f.fetchImpl.mock.calls.slice(1).map(([input]) => requestUrl(input).pathname)).toEqual([
      "/repos/fixture-organization/primary",
      "/repos/fixture-organization/primary/pulls",
    ]);
    const restarted = f.restart();
    expect(restarted.get(f.ownerDigest, pod.id)).toEqual(pod);
    expect(restarted.get("a".repeat(64), pod.id)).toBeUndefined();
    expect(restarted.resolve(f.ownerDigest, pod.id, pod.generation)?.binding.scope).toMatchObject({
      repositories: [REPOSITORY],
      defaultRepositoryId: REPOSITORY.id,
    });
    expect(pod.repositories[0]?.permissions).toEqual({
      metadata: "verified-read",
      pull_requests: "verified-read",
      contents: "not-yet-verified",
      checks: "not-yet-verified",
      statuses: "not-yet-verified",
      pullRequestWrite: "not-yet-verified",
    });
    expect(pod.templateSource).toEqual({ kind: "repository" });
    const path = join(f.stateDir, "credentials", "github-pods.metadata.json");
    expect(statSync(path).mode & 0o077).toBe(0);
    expect(readFileSync(path, "utf8")).not.toContain(PRIVATE_FIXTURE);
  });

  it("advances scope generation and refuses stale revision changes while keeping rename independent", async () => {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    const rename = await invoke(f, {
      method: "PATCH",
      suffix: "/pods/:id",
      id: pod.id,
      body: { expectedRevision: pod.revision, displayName: "Renamed GitHub Pod" },
    });
    expect(rename.body).toMatchObject({ pod: { revision: 2, generation: 1 } });
    const add = {
      method: "POST",
      suffix: "/pods/:id/repositories",
      id: pod.id,
      body: { expectedRevision: 2, repository: `${SECOND.owner}/${SECOND.name}` },
    };
    expect((await invoke(f, add)).body).toMatchObject({ pod: { revision: 3, generation: 2 } });
    await expect(invoke(f, add)).resolves.toMatchObject({ status: 409 });
    expect(f.pods.isCurrent(f.ownerDigest, pod.id, pod.generation)).toBe(false);
    expect(f.pods.resolve(f.ownerDigest, pod.id, 2)?.binding.scope.repositories).toHaveLength(2);
    await expect(
      invoke(f, {
        method: "DELETE",
        suffix: "/pods/:id",
        id: pod.id,
        body: { expectedRevision: 3 },
      }),
    ).resolves.toMatchObject({ body: { ok: true } });
    expect(f.restart().list(f.ownerDigest)).toEqual([]);
  });

  it("revokes a saved scope when the connection rotates until reselected and verified", async () => {
    const f = fixture();
    const original = await connection(f);
    const pod = await createPod(f, original);
    const replacement = await connection(f, original);
    expect(f.pods.get(f.ownerDigest, pod.id)).toMatchObject({ connectionCurrent: false });
    expect(f.pods.resolve(f.ownerDigest, pod.id, pod.generation)).toBeUndefined();
    const update = await invoke(f, {
      method: "PATCH",
      suffix: "/pods/:id",
      id: pod.id,
      body: {
        expectedRevision: pod.revision,
        connection: replacement,
        repositories: [REPOSITORY],
        defaultRepositoryId: REPOSITORY.id,
      },
    });
    expect(update.body).toMatchObject({
      status: "saved",
      pod: { generation: 2, connectionCurrent: true },
    });
    expect(f.pods.resolve(f.ownerDigest, pod.id, 2)?.pod.connection).toEqual(replacement);
  });

  it("refuses unpaired and unavailable repositories before changing the scope", async () => {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    const add = {
      method: "POST",
      suffix: "/pods/:id/repositories",
      id: pod.id,
      body: { expectedRevision: pod.revision, repository: "fixture-organization/missing" },
    };
    const requestsBefore = f.fetchImpl.mock.calls.length;
    expect((await invoke(f, { ...add, cookie: "" })).status).toBe(403);
    expect(f.fetchImpl.mock.calls).toHaveLength(requestsBefore);
    expect((await invoke(f, add)).body).toEqual({
      status: "failed",
      reason: "repository-unavailable",
    });
    expect(f.pods.get(f.ownerDigest, pod.id)).toEqual(pod);
    f.sink.flush?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.pod.activity",
    );
    const persisted = lines.find((line) => line.includes('"reason":"repository-unavailable"'));
    if (persisted === undefined) throw new Error("Expected the GitHub Pod refusal fact.");
    expect(expectActivityLogProof("github.pod.activity.body-free", persisted)).toMatchObject({
      action: "add-repository",
      outcome: "refused",
      reason: "repository-unavailable",
      correlationId: CORRELATION,
    });
    for (const line of lines) {
      expect(line).not.toContain(PRIVATE_FIXTURE);
      expect(line).not.toContain("fixture-organization");
      expect(line).not.toContain(pod.id);
    }
  });
});

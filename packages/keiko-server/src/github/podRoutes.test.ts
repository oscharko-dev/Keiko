import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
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
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import * as privateJson from "../private-json.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { createInMemoryUiStore, type UiStore } from "../store/index.js";
import { githubConnectionRoutes } from "./connectionRoutes.js";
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
  readonly store: UiStore;
  readonly diagnostic: Mock<(record: ServerDiagnosticRecord) => void>;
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
  const store = createInMemoryUiStore();
  store.createProject(stateDir);
  cleanups.push(() => {
    sink.close?.();
    store.close();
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
    store,
    diagnostic: vi.fn(),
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
  readonly onContext?: (ctx: RouteContext) => void;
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
  endpoint.onContext?.(ctx);
  return route.handler(ctx, {
    codingAppSessionChannel: f.channel,
    serverPrincipal: f.serverPrincipal,
    githubPods: f.pods,
    store: f.store,
    diagnostics: { record: f.diagnostic },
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

function deferredSignal(): { readonly promise: Promise<void>; readonly resolve: () => void } {
  let settled: () => void = () => {
    throw new Error("Missing fixture resolution");
  };
  const promise = new Promise<void>((resolve) => {
    settled = resolve;
  });
  return { promise, resolve: settled };
}

describe("GitHub Pod human routes", () => {
  it("diagnoses corrupt metadata separately from an injected storage write failure", async () => {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    const writer = vi.spyOn(privateJson, "savePrivateJson").mockImplementation(() => {
      throw Object.assign(new Error("Synthetic diagnostic write detail"), { code: "ENOSPC" });
    });
    try {
      const failed = await invoke(f, {
        method: "PATCH",
        suffix: "/pods/:id",
        id: pod.id,
        body: { expectedRevision: pod.revision, displayName: "Synthetic changed name" },
      });
      expect(failed.status).toBe(503);
    } finally {
      writer.mockRestore();
    }
    writeFileSync(join(f.stateDir, "credentials", "github-pods.metadata.json"), "{broken-file");
    expect((await invoke(f, { method: "GET", suffix: "/pods" })).status).toBe(503);
    expect(
      f.diagnostic.mock.calls.map(([record]) => [record.operation, record.correlationId]),
    ).toEqual([
      ["github.pod.store-write", CORRELATION],
      ["github.pod.store-read", CORRELATION],
    ]);
    const lines = JSON.stringify(f.diagnostic.mock.calls);
    expect(lines).not.toContain("Synthetic diagnostic write detail");
    expect(lines).not.toContain("broken-file");
  });

  it("keeps PATCH failures without a parsed action neutral and identifies a stale rename", async () => {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    const patch = { method: "PATCH", suffix: "/pods/:id", id: pod.id };
    expect((await invoke(f, { ...patch, cookie: "" })).status).toBe(403);
    expect(
      (
        await invoke(f, {
          ...patch,
          body: { expectedRevision: 2, displayName: "Synthetic rename" },
        })
      ).status,
    ).toBe(409);
    f.sink.flush?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.pod.activity",
    );
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"action":"update"'),
        expect.stringContaining('"action":"rename"'),
      ]),
    );
  });

  it("clears every bound Chat on delete and records body-free unbinds at the delete correlation", async () => {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    const first = f.store.createChat(f.stateDir, "Synthetic first", "synthetic-model");
    const second = f.store.createChat(f.stateDir, "Synthetic second", "synthetic-model");
    const chats = [first, second];
    for (const chat of chats)
      f.store.updateChat(chat.id, { githubPodId: pod.id }, { verifiedGitHubPodId: pod.id });
    const suffix = "/pods/:id";
    const stale = await invoke(f, {
      method: "DELETE",
      suffix,
      id: pod.id,
      body: { expectedRevision: 2 },
    });
    expect(stale.status).toBe(409);
    expect(f.store.findChatById(first.id)?.githubPodBinding?.podId).toBe(pod.id);
    const removed = await invoke(f, {
      method: "DELETE",
      suffix,
      id: pod.id,
      body: { expectedRevision: 1 },
    });
    expect(removed.status).toBe(200);
    for (const chat of chats) {
      const existing = f.store.findChatById(chat.id);
      expect(existing?.githubPodBinding).toBeUndefined();
      expect(existing?.githubBindingGeneration).toBe(2);
    }
    f.sink.flush?.();
    const rows = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.pod.activity",
    );
    const unbinds = rows.filter((entry) => entry.includes('"action":"unbind"'));
    expect(unbinds).toHaveLength(2);
    for (const entry of unbinds) {
      expect(expectActivityLogProof("github.pod.activity.body-free", entry)).toMatchObject({
        correlationId: CORRELATION,
        outcome: "completed",
      });
      expect(entry).not.toContain(pod.displayName);
      expect(entry).not.toContain(REPOSITORY.owner);
    }
  });

  it("retries a Pod delete with the same revision after Chat invalidation fails", async () => {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    const chat = f.store.createChat(f.stateDir, "Synthetic bound Chat", "synthetic-model");
    f.store.updateChat(chat.id, { githubPodId: pod.id }, { verifiedGitHubPodId: pod.id });
    const invalidate = vi.spyOn(f.store, "invalidateGitHubPod").mockImplementationOnce(() => {
      throw new Error("Synthetic Chat invalidation failure");
    });
    const deletion = {
      method: "DELETE",
      suffix: "/pods/:id",
      id: pod.id,
      body: { expectedRevision: pod.revision },
    };
    try {
      expect((await invoke(f, deletion)).status).toBe(500);
      // The intent to remove is durable: the Pod is no longer offered, and the same request
      // finishes the removal. The Chat stays bound until its detach has actually happened.
      expect(f.pods.get(f.ownerDigest, pod.id)).toBeUndefined();
      expect(f.store.findChatById(chat.id)?.githubPodBinding?.podId).toBe(pod.id);
      expect((await invoke(f, deletion)).status).toBe(200);
      expect(f.pods.get(f.ownerDigest, pod.id)).toBeUndefined();
      expect(f.store.findChatById(chat.id)?.githubPodBinding).toBeUndefined();
      f.sink.flush?.();
      const activities = persistedActivityLogLines(
        readPersistedActivityLog(f.stateDir),
        "github.pod.activity",
      )
        .filter((line) => line.includes('"action":"unbind"') || line.includes('"action":"delete"'))
        .map((line) => expectActivityLogProof("github.pod.activity.body-free", line));
      expect(activities).toEqual([
        expect.objectContaining({ action: "delete", outcome: "refused", reason: "internal" }),
        expect.objectContaining({ action: "unbind", outcome: "completed" }),
        expect.objectContaining({ action: "delete", outcome: "completed" }),
      ]);
    } finally {
      invalidate.mockRestore();
    }
  });

  /** Fails the Pod metadata write that completes a removal, as an EIO at the rename would. */
  function failFinishingPodWrite(): { readonly restore: () => void } {
    const write = privateJson.savePrivateJson;
    const spy = vi.spyOn(privateJson, "savePrivateJson").mockImplementation((path, value) => {
      const finishing = path.endsWith("github-pods.metadata.json") && !("removing" in value);
      if (finishing) throw Object.assign(new Error("Synthetic Pod metadata EIO"), { code: "EIO" });
      write(path, value);
    });
    return {
      restore: (): void => {
        spy.mockRestore();
      },
    };
  }

  async function interruptedRemoval(): Promise<{
    readonly f: Fixture;
    readonly pod: GitHubPodView;
    readonly chatId: string;
    readonly deletion: Endpoint;
  }> {
    const f = fixture();
    const pod = await createPod(f, await connection(f));
    const chat = f.store.createChat(f.stateDir, "Synthetic bound Chat", "synthetic-model");
    f.store.updateChat(chat.id, { githubPodId: pod.id }, { verifiedGitHubPodId: pod.id });
    const deletion = {
      method: "DELETE",
      suffix: "/pods/:id",
      id: pod.id,
      body: { expectedRevision: pod.revision },
    };
    const failure = failFinishingPodWrite();
    try {
      expect((await invoke(f, deletion)).status).toBe(503);
    } finally {
      failure.restore();
    }
    return { f, pod, chatId: chat.id, deletion };
  }

  /** How many started removals a further pass would still finish. */
  function pendingRemovals(f: Fixture, pods: GitHubPodRuntime): number {
    const finished = vi.fn();
    pods.finishRemovals(f.ownerDigest, CORRELATION, {
      detach: () => undefined,
      connectionRetired: () => undefined,
      finished,
    });
    return finished.mock.calls.length;
  }

  function removalActivities(f: Fixture): readonly Record<string, unknown>[] {
    f.sink.flush?.();
    return persistedActivityLogLines(readPersistedActivityLog(f.stateDir), "github.pod.activity")
      .filter((line) => line.includes('"action":"unbind"') || line.includes('"action":"delete"'))
      .map((line) => expectActivityLogProof("github.pod.activity.body-free", line));
  }

  it("never leaves a Pod without its Chats when the Pod metadata write fails after the detach", async () => {
    const { f, pod, chatId, deletion } = await interruptedRemoval();
    expect(f.store.findChatById(chatId)?.githubPodBinding).toBeUndefined();
    expect(f.pods.get(f.ownerDigest, pod.id)).toBeUndefined();
    expect(f.pods.list(f.ownerDigest)).toEqual([]);
    expect(f.pods.resolve(f.ownerDigest, pod.id, pod.generation)).toBeUndefined();
    expect(f.restart().list(f.ownerDigest)).toEqual([]);

    expect((await invoke(f, deletion)).status).toBe(200);
    expect(pendingRemovals(f, f.pods)).toBe(0);
    expect(removalActivities(f)).toEqual([
      expect.objectContaining({ action: "unbind", outcome: "completed" }),
      expect.objectContaining({
        action: "delete",
        outcome: "refused",
        reason: "storage-unavailable",
      }),
      expect.objectContaining({ action: "delete", outcome: "completed" }),
    ]);
  });

  it("finishes the other removals when one of them cannot be finished", async () => {
    const { f, pod } = await interruptedRemoval();
    // A second removal is interrupted in the same store.
    const other = await createPod(f, await connection(f));
    const write = privateJson.savePrivateJson;
    let started = false;
    // The write that would finish the second removal leaves exactly the first one pending.
    const failure = vi.spyOn(privateJson, "savePrivateJson").mockImplementation((path, value) => {
      const pending = (value as { readonly removing?: readonly unknown[] }).removing?.length;
      if (path.endsWith("github-pods.metadata.json") && started && pending === 1)
        throw Object.assign(new Error("Synthetic Pod metadata EIO"), { code: "EIO" });
      started ||= pending === 2;
      write(path, value);
    });
    try {
      const deletion = {
        method: "DELETE",
        suffix: "/pods/:id",
        id: other.id,
        body: { expectedRevision: other.revision },
      };
      expect((await invoke(f, deletion)).status).toBe(503);
    } finally {
      failure.mockRestore();
    }
    const finished = vi.fn();
    const detached: string[] = [];
    // The first removal cannot detach its Chats; the second is still finished in the same pass.
    expect(() => {
      f.pods.finishRemovals(f.ownerDigest, CORRELATION, {
        detach: (podId) => {
          detached.push(podId);
          if (podId === pod.id) throw new Error("Synthetic detach failure");
        },
        connectionRetired: () => undefined,
        finished,
      });
    }).toThrow("Synthetic detach failure");
    expect(detached.sort()).toEqual([pod.id, other.id].sort());
    expect(finished).toHaveBeenCalledTimes(1);
    // Only the poisoned removal is still pending.
    expect(pendingRemovals(f, f.pods)).toBe(1);
  });

  it("finishes an interrupted removal on the next listing after a restart", async () => {
    const { f, pod, chatId } = await interruptedRemoval();
    const restarted = { ...f, pods: f.restart() };
    const listed = await invoke(restarted, { method: "GET", suffix: "/pods" });
    expect(listed).toMatchObject({ status: 200, body: { pods: [] } });
    expect(pendingRemovals(f, restarted.pods)).toBe(0);
    expect(f.store.findChatById(chatId)?.githubPodBinding).toBeUndefined();
    expect(restarted.pods.get(f.ownerDigest, pod.id)).toBeUndefined();
    expect(removalActivities(f).at(-1)).toMatchObject({ action: "delete", outcome: "completed" });
    const stored = JSON.parse(
      readFileSync(join(f.stateDir, "credentials", "github-pods.metadata.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(stored).toEqual({ version: 1, pods: [] });
  });

  it("refuses to finish a started removal for a different revision", async () => {
    const { f, deletion, pod } = await interruptedRemoval();
    const stale = { ...deletion, body: { expectedRevision: pod.revision + 1 } };
    expect((await invoke(f, stale)).status).toBe(409);
    expect((await invoke(f, deletion)).status).toBe(200);
  });

  it("refuses Pod metadata whose removal list names an unknown Pod", async () => {
    const f = fixture();
    await createPod(f, await connection(f));
    const path = join(f.stateDir, "credentials", "github-pods.metadata.json");
    const stored = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(
      path,
      JSON.stringify({ ...stored, removing: ["ce709380-30d3-4f4a-9c44-507157a34269"] }),
    );
    expect((await invoke(f, { method: "GET", suffix: "/pods" })).status).toBe(503);
  });

  function invokeConnectionDelete(
    f: Fixture,
    identity: GitHubConnectionIdentity,
  ): Promise<RouteResult> {
    const route = githubConnectionRoutes.find(
      (entry) => entry.method === "DELETE" && entry.pattern === `${BASE}/connections/:id`,
    );
    if (route === undefined) throw new Error("Expected the GitHub connection delete route.");
    const req = new IncomingMessage(new Socket());
    req.complete = true;
    req.headers.cookie = f.cookie;
    req.headers["content-type"] = "application/json";
    req.push(Buffer.from(JSON.stringify({ generation: identity.generation })));
    req.push(null);
    return Promise.resolve(
      route.handler(
        {
          req,
          res: new ServerResponse(req),
          params: { id: encodeURIComponent(identity.id) },
          url: new URL(`${BASE}/connections/${identity.id}`, "http://127.0.0.1"),
          correlationId: CORRELATION,
        },
        {
          codingAppSessionChannel: f.channel,
          githubConnections: f.connections,
          githubPods: f.pods,
          diagnostics: { record: f.diagnostic },
        },
      ),
    );
  }

  function removePod(
    f: Fixture,
    pod: GitHubPodView,
    revision = pod.revision,
  ): Promise<RouteResult> {
    return invoke(f, {
      method: "DELETE",
      suffix: "/pods/:id",
      id: pod.id,
      body: { expectedRevision: revision },
    });
  }

  it("retires the stored token on the server with the last Pod that uses it, and not before", async () => {
    const f = fixture();
    const verified = await connection(f);
    const first = await createPod(f, verified);
    const created = await invoke(f, {
      method: "POST",
      suffix: "/pods",
      body: {
        displayName: "Second fixture Pod",
        connection: verified,
        repositories: [SECOND],
        defaultRepositoryId: SECOND.id,
      },
    });
    expect(created.status).toBe(200);
    const second = f.pods.list(f.ownerDigest).find(({ id }) => id !== first.id);
    if (second === undefined) throw new Error("Missing second fixture Pod.");

    expect((await removePod(f, first)).status).toBe(200);
    expect(f.connections.custody.list(CORRELATION).map(({ id }) => id)).toEqual([verified.id]);
    expect((await removePod(f, second)).status).toBe(200);
    expect(f.connections.custody.list(CORRELATION)).toEqual([]);
    expect(f.connections.read(verified)).toBeUndefined();
  });

  function connectionRetirements(f: Fixture): number {
    f.sink.flush?.();
    return persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.connection.activity",
    ).filter((line) => line.includes('"action":"delete"') && line.includes('"outcome":"completed"'))
      .length;
  }

  it("records a retired connection for the last Pod only, in the connection operation", async () => {
    const f = fixture();
    const verified = await connection(f);
    const first = await createPod(f, verified);
    const created = await invoke(f, {
      method: "POST",
      suffix: "/pods",
      body: {
        displayName: "Second fixture Pod",
        connection: verified,
        repositories: [SECOND],
        defaultRepositoryId: SECOND.id,
      },
    });
    expect(created.status).toBe(200);
    const second = f.pods.list(f.ownerDigest).find(({ id }) => id !== first.id);
    if (second === undefined) throw new Error("Missing second fixture Pod.");
    expect((await removePod(f, first)).status).toBe(200);
    expect(connectionRetirements(f)).toBe(0);
    expect((await removePod(f, second)).status).toBe(200);
    expect(connectionRetirements(f)).toBe(1);
  });

  it("keeps the retirement on record when the removal is only finished by a replay", async () => {
    const { f } = await interruptedRemoval();
    // The token went with the first attempt, whose last write then failed.
    expect(f.connections.custody.list(CORRELATION)).toEqual([]);
    expect(connectionRetirements(f)).toBe(1);
    expect((await invoke(f, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(connectionRetirements(f)).toBe(1);
    expect(removalActivities(f).at(-1)).toMatchObject({ action: "delete", outcome: "completed" });
  });

  it("answers 503 with the connection store's diagnostic when the token cannot be retired, and stays retryable", async () => {
    const f = fixture();
    const verified = await connection(f);
    const pod = await createPod(f, verified);
    const write = privateJson.savePrivateJson;
    const denied = vi.spyOn(privateJson, "savePrivateJson").mockImplementation((path, value) => {
      if (path.endsWith("github-connections.metadata.json"))
        throw Object.assign(new Error("Synthetic connection metadata EACCES"), { code: "EACCES" });
      write(path, value);
    });
    try {
      expect((await removePod(f, pod)).status).toBe(503);
    } finally {
      denied.mockRestore();
    }
    expect(f.diagnostic.mock.calls.map(([record]) => record.operation)).toEqual([
      "github.connection.store-write",
    ]);
    expect(f.connections.custody.list(CORRELATION).map(({ id }) => id)).toEqual([verified.id]);
    expect((await removePod(f, pod)).status).toBe(200);
    expect(f.connections.custody.list(CORRELATION)).toEqual([]);
    expect(f.pods.list(f.ownerDigest)).toEqual([]);
  });

  it("keeps a connection and answers 503 while Pod ownership cannot be read", async () => {
    const f = fixture();
    const verified = await connection(f);
    await createPod(f, verified);
    const path = join(f.stateDir, "credentials", "github-pods.metadata.json");
    const stored = readFileSync(path, "utf8");
    writeFileSync(path, `${stored}{`);
    const refused = await invokeConnectionDelete(f, verified);
    expect(refused.status).toBe(503);
    expect(f.diagnostic.mock.calls.map(([record]) => record.operation)).toEqual([
      "github.pod.store-read",
    ]);
    expect(f.connections.custody.list(CORRELATION).map(({ id }) => id)).toEqual([verified.id]);
  });

  it("keeps the token when a Pod removal is refused for a stale revision", async () => {
    const f = fixture();
    const verified = await connection(f);
    const pod = await createPod(f, verified);
    expect((await removePod(f, pod, pod.revision + 1)).status).toBe(409);
    expect(f.pods.get(f.ownerDigest, pod.id)?.connectionCurrent).toBe(true);
    expect(f.connections.custody.list(CORRELATION).map(({ id }) => id)).toEqual([verified.id]);
  });

  it("refuses to remove a connection that a Pod uses, whoever asks, and removes an unused one", async () => {
    const f = fixture();
    const verified = await connection(f);
    const pod = await createPod(f, verified);
    const refused = await invokeConnectionDelete(f, verified);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { code: "GITHUB_CONNECTION_IN_USE" } });
    expect(f.pods.get(f.ownerDigest, pod.id)?.connectionCurrent).toBe(true);
    f.sink.flush?.();
    const refusals = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.connection.activity",
    ).filter((line) => line.includes('"reason":"connection-in-use"'));
    expect(refusals).toHaveLength(1);

    const unused = await connection(f);
    expect(unused.id).not.toBe(verified.id);
    expect((await invokeConnectionDelete(f, unused)).status).toBe(200);
    expect(f.connections.custody.list(CORRELATION).map(({ id }) => id)).toEqual([verified.id]);
  });

  it("refuses a Pod write when the stored snapshot is unreadable and leaves the file as it is", async () => {
    const { f, pod } = await interruptedRemoval();
    const path = join(f.stateDir, "credentials", "github-pods.metadata.json");
    const pending = JSON.parse(readFileSync(path, "utf8")) as { readonly removing: unknown };
    expect(pending.removing).toEqual([pod.id]);
    const unreadable = `${readFileSync(path, "utf8")}{`;
    writeFileSync(path, unreadable);
    // The interrupted removal already retired the Pod's own connection; a write needs a live one.
    const created = await invoke(f, {
      method: "POST",
      suffix: "/pods",
      body: {
        displayName: "Synthetic replacement Pod",
        connection: await connection(f),
        repositories: [REPOSITORY],
        defaultRepositoryId: REPOSITORY.id,
      },
    });
    expect(created.status).toBe(503);
    // The started removal is still in the file: no write replaced it with an empty removal set.
    expect(readFileSync(path, "utf8")).toBe(unreadable);
  });

  it("lists Pods without taking the write lease when no removal is pending", async () => {
    const f = fixture();
    await createPod(f, await connection(f));
    const lease = vi.spyOn(f.connections, "withPodWriteLease");
    try {
      const listed = await invoke(f, { method: "GET", suffix: "/pods" });
      expect(listed.status).toBe(200);
      expect(lease).not.toHaveBeenCalled();
    } finally {
      lease.mockRestore();
    }
    expect(removalActivities(f)).toEqual([]);
  });

  it("validates the default repository and template scope before fetching any candidate", async () => {
    const f = fixture();
    const verified = await connection(f);
    f.fetchImpl.mockClear();
    const selection = {
      displayName: "Fixture scope rules",
      connection: verified,
      repositories: [REPOSITORY],
      defaultRepositoryId: REPOSITORY.id,
    };
    for (const body of [
      { ...selection, repositories: [] },
      { ...selection, defaultRepositoryId: SECOND.id },
      {
        ...selection,
        templateSource: { kind: "organization-repository", repositoryId: SECOND.id },
      },
      {
        ...selection,
        templateSource: { kind: "organization-repository", repositoryId: "hostile" },
      },
    ]) {
      expect((await invoke(f, { method: "POST", suffix: "/pods", body })).status).toBe(400);
    }
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expect(f.pods.list(f.ownerDigest)).toEqual([]);
  });

  it("changes the default and only saves a template source the token can read", async () => {
    const f = fixture();
    const verified = await connection(f);
    const pod = await createPod(f, verified);
    expect(pod.templateSource).toEqual({ kind: "repository" });
    const endpoint = { method: "PATCH", suffix: "/pods/:id", id: pod.id };
    const scope = {
      expectedRevision: pod.revision,
      connection: verified,
      repositories: [REPOSITORY, SECOND],
      defaultRepositoryId: SECOND.id,
      templateSource: { kind: "organization-repository", repositoryId: REPOSITORY.id },
    };
    const unavailable = { id: 303, owner: REPOSITORY.owner, name: "unlisted-template" };
    const rejected = await invoke(f, {
      ...endpoint,
      body: {
        ...scope,
        repositories: [REPOSITORY, SECOND, unavailable],
        templateSource: { kind: "organization-repository", repositoryId: unavailable.id },
      },
    });
    expect(rejected.body).toEqual({ status: "failed", reason: "repository-unavailable" });
    expect(f.pods.get(f.ownerDigest, pod.id)).toEqual(pod);
    const saved = await invoke(f, { ...endpoint, body: scope });
    expect(saved.body).toMatchObject({
      status: "saved",
      pod: {
        defaultRepositoryId: SECOND.id,
        generation: 2,
        revision: 2,
        templateSource: scope.templateSource,
      },
    });
  });

  it("rejects a repository update that loses the revision race during its remote verification", async () => {
    const f = fixture();
    const verified = await connection(f);
    const pod = await createPod(f, verified);
    const probing = deferredSignal();
    const resume = deferredSignal();
    const route = { method: "PATCH", suffix: "/pods/:id", id: pod.id };
    f.fetchImpl.mockImplementation(async (input) => {
      const path = requestUrl(input).pathname;
      if (path === "/repos/fixture-organization/second") {
        probing.resolve();
        await resume.promise;
      }
      return mockResponse(path);
    });
    const scope = invoke(f, {
      ...route,
      body: {
        expectedRevision: pod.revision,
        connection: verified,
        repositories: [REPOSITORY, SECOND],
        defaultRepositoryId: SECOND.id,
      },
    });
    try {
      await Promise.race([
        probing.promise,
        scope.then(() => {
          throw new Error("Scope returned before second verifier");
        }),
      ]);
      const renamed = await invoke(f, {
        ...route,
        body: {
          expectedRevision: pod.revision,
          displayName: "Fixture winning rename",
        },
      });
      expect(renamed.body).toMatchObject({ status: "saved", pod: { revision: 2, generation: 1 } });
    } finally {
      resume.resolve();
    }
    expect((await scope).status).toBe(409);
    expect(f.pods.get(f.ownerDigest, pod.id)).toMatchObject({
      revision: 2,
      generation: 1,
      displayName: "Fixture winning rename",
      defaultRepositoryId: REPOSITORY.id,
    });
  });

  it("records completed and refused Pod settings actions with closed reasons", async () => {
    const f = fixture();
    const verified = await connection(f);
    const deniedCreate = await invoke(f, { method: "POST", suffix: "/pods", body: {} });
    expect(deniedCreate.status).toBe(400);
    const pod = await createPod(f, verified);
    const selected = { suffix: "/pods/:id", id: pod.id };
    expect(
      (
        await invoke(f, {
          ...selected,
          method: "PATCH",
          body: { expectedRevision: 1, displayName: "Synthetic renamed Pod" },
        })
      ).status,
    ).toBe(200);
    const scope = {
      expectedRevision: 2,
      connection: verified,
      repositories: [REPOSITORY, SECOND],
      defaultRepositoryId: SECOND.id,
    };
    expect((await invoke(f, { ...selected, method: "PATCH", body: scope })).status).toBe(200);
    expect((await invoke(f, { ...selected, method: "PATCH", body: scope })).status).toBe(409);
    expect(
      (await invoke(f, { ...selected, method: "DELETE", body: { expectedRevision: 2 } })).status,
    ).toBe(409);
    expect(
      (await invoke(f, { ...selected, method: "DELETE", body: { expectedRevision: 3 } })).status,
    ).toBe(200);
    f.sink.flush?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.pod.activity",
    );
    const facts = lines.map((line) =>
      expectActivityLogProof("github.pod.activity.body-free", line),
    );
    expect(
      facts.map(({ correlationId, action, outcome, reason }) => [
        correlationId,
        action,
        outcome,
        reason,
      ]),
    ).toEqual([
      [CORRELATION, "create", "refused", "invalid-request"],
      [CORRELATION, "create", "completed", undefined],
      [CORRELATION, "rename", "completed", undefined],
      [CORRELATION, "change-scope", "completed", undefined],
      [CORRELATION, "change-scope", "refused", "changed"],
      [CORRELATION, "delete", "refused", "changed"],
      [CORRELATION, "delete", "completed", undefined],
    ]);
    for (const name of [pod.displayName, REPOSITORY.owner, PRIVATE_FIXTURE])
      expect(lines.join("\n")).not.toContain(name);
  });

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
    f.sink.flush?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.operation.read",
    );
    expect(lines).toHaveLength(1);
    const line = lines[0];
    if (line === undefined) throw new Error("Missing GitHub repository read event");
    expect(expectActivityLogProof("github.operation.read.body-free", line)).toMatchObject({
      operation: "github.repositories",
      correlationId: CORRELATION,
      outcome: "completed",
    });
    expect(line).not.toContain(REPOSITORY.owner);
    expect(line).not.toContain(PRIVATE_FIXTURE);
  });

  it("records a repository listing its client closed as cancelled, not as an internal failure", async () => {
    const f = fixture();
    const verified = await connection(f);
    let closeClient: () => void = () => {
      throw new Error("Missing fixture request");
    };
    f.fetchImpl.mockImplementationOnce(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal == null) throw new Error("The listing carries no cancellation signal.");
          signal.addEventListener("abort", () => {
            reject(signal.reason as Error);
          });
          closeClient();
        }),
    );
    const response = await invoke(f, {
      method: "GET",
      suffix: "/connections/:id/repositories",
      id: verified.id,
      query: `?generation=${String(verified.generation)}&page=1`,
      onContext: (ctx) => {
        closeClient = (): void => {
          ctx.res.emit("close");
        };
      },
    });
    expect(response.status).toBe(499);
    expect(response.body).toMatchObject({ error: { code: "REQUEST_CANCELLED" } });
    expect(f.diagnostic).not.toHaveBeenCalled();
    f.sink.flush?.();
    const facts = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.pod.activity",
    ).map((line) => expectActivityLogProof("github.pod.activity.body-free", line));
    expect(facts.map(({ action, outcome, reason }) => [action, outcome, reason])).toEqual([
      ["list-repositories", "refused", "request-cancelled"],
    ]);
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

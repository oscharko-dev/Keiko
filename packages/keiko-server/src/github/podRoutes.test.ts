import { spawnSync } from "node:child_process";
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
import { currentProcessId } from "@oscharko-dev/keiko-security/process-scope";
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
import { GITHUB_ROTATION_PROOF_LIFETIME_MS } from "./tokenRotation.js";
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
      failed: () => undefined,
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
    // Neither removal can be finished: the first failure is thrown, the second one is reported.
    const reported = vi.fn();
    expect(() => {
      f.pods.finishRemovals(f.ownerDigest, CORRELATION, {
        detach: () => {
          throw new Error("Synthetic detach failure of both");
        },
        connectionRetired: () => undefined,
        finished: () => undefined,
        failed: reported,
      });
    }).toThrow("Synthetic detach failure of both");
    expect(reported).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: "Synthetic detach failure of both" }),
    );
    const finished = vi.fn();
    const failed = vi.fn();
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
        failed,
      });
    }).toThrow("Synthetic detach failure");
    expect(detached.sort()).toEqual([pod.id, other.id].sort());
    expect(finished).toHaveBeenCalledTimes(1);
    // The one failure is thrown to the caller, so it is not reported a second time.
    expect(failed).not.toHaveBeenCalled();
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

  it("keeps a token saved under the connection since the removed Pod used it", async () => {
    const f = fixture();
    const used = await connection(f);
    const pod = await createPod(f, used);
    // The connection was saved again: a token the Pod never used and that may be meant for another.
    const newer = await connection(f, used);
    expect((await removePod(f, pod)).status).toBe(200);
    expect(f.connections.read(newer)).toBeDefined();
    expect(connectionRetirements(f)).toBe(0);
  });

  it("keeps a token saved since when a replay finishes the removal", async () => {
    const f = fixture();
    const used = await connection(f);
    const pod = await createPod(f, used);
    const retire = vi
      .spyOn(f.connections, "retireWithinPodWriteLease")
      .mockImplementationOnce(() => {
        throw new Error("synthetic retirement fault");
      });
    expect((await removePod(f, pod)).status).toBe(500);
    retire.mockRestore();
    const newer = await connection(f, used);
    // The listing finishes the started removal; the token saved since is not the Pod's to take.
    expect((await invoke(f, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(f.pods.list(f.ownerDigest)).toEqual([]);
    expect(f.connections.read(newer)).toBeDefined();
  });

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

  function rebind(
    f: Fixture,
    pod: GitHubPodView,
    target: GitHubConnectionIdentity,
  ): Promise<RouteResult> {
    return invoke(f, {
      method: "PATCH",
      suffix: "/pods/:id",
      id: pod.id,
      body: {
        expectedRevision: pod.revision,
        connection: target,
        repositories: [REPOSITORY],
        defaultRepositoryId: REPOSITORY.id,
      },
    });
  }

  it("retires the connection the last Pod moved away from, with its token", async () => {
    const f = fixture();
    const left = await connection(f);
    const pod = await createPod(f, left);
    const target = await connection(f);
    expect((await rebind(f, pod, target)).body).toMatchObject({ status: "saved" });
    expect(f.connections.custody.list(CORRELATION).map(({ id }) => id)).toEqual([target.id]);
    expect(f.connections.read(left)).toBeUndefined();
    expect(connectionRetirements(f)).toBe(1);
  });

  it("keeps the connection a Pod moved away from while another Pod uses it", async () => {
    const f = fixture();
    const left = await connection(f);
    const pod = await createPod(f, left);
    const created = await invoke(f, {
      method: "POST",
      suffix: "/pods",
      body: {
        displayName: "Second fixture Pod",
        connection: left,
        repositories: [SECOND],
        defaultRepositoryId: SECOND.id,
      },
    });
    expect(created.body).toMatchObject({ status: "saved" });
    const target = await connection(f);
    expect((await rebind(f, pod, target)).body).toMatchObject({ status: "saved" });
    expect(f.connections.read(left)).toBeDefined();
    expect(connectionRetirements(f)).toBe(0);
  });

  it("keeps a token saved under the connection a Pod moved away from since that Pod used it", async () => {
    const f = fixture();
    const left = await connection(f);
    const pod = await createPod(f, left);
    // Saved again under the same id: a token the Pod never used and that may be meant for another.
    const newer = await connection(f, left);
    const target = await connection(f);
    expect((await rebind(f, pod, target)).body).toMatchObject({ status: "saved" });
    expect(f.connections.read(newer)).toBeDefined();
    expect(connectionRetirements(f)).toBe(0);
  });

  it("saves the moved Pod and reports a token it could not remove", async () => {
    const f = fixture();
    const left = await connection(f);
    const pod = await createPod(f, left);
    const target = await connection(f);
    const retire = vi
      .spyOn(f.connections, "retireWithinPodWriteLease")
      .mockImplementationOnce(() => {
        throw new Error("synthetic retirement fault");
      });
    expect((await rebind(f, pod, target)).body).toMatchObject({ status: "saved" });
    expect(retire).toHaveBeenCalledOnce();
    expect(f.pods.get(f.ownerDigest, pod.id)?.connection.id).toBe(target.id);
    expect(f.connections.read(left)).toBeDefined();
    expect(
      activity(f, "github.connection.activity", "delete").filter((line) =>
        line.includes('"outcome":"refused"'),
      ),
    ).toHaveLength(1);
    // The move put the connection it left on record: after a restart the next listing retires it.
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(f.connections.read(left)).toBeUndefined();
    expect(storedConnections(f)).toEqual([target.id]);
    expect(connectionRetirements(f)).toBe(1);
  });

  it("retires the connection a Pod left when the request stopped right after the move", async () => {
    const f = fixture();
    const left = await connection(f);
    const pod = await createPod(f, left);
    const target = await connection(f);
    // The process stops once the move is written, before anything else of the request runs.
    const write = privateJson.savePrivateJson;
    const stopped = vi.spyOn(privateJson, "savePrivateJson").mockImplementation((path, value) => {
      write(path, value);
      if (path.endsWith("github-pods.metadata.json")) throw new Error("synthetic process stop");
    });
    expect((await rebind(f, pod, target)).status).toBe(503);
    stopped.mockRestore();
    expect(f.pods.get(f.ownerDigest, pod.id)?.connection.id).toBe(target.id);
    expect(f.connections.read(left)).toBeDefined();
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(storedConnections(f)).toEqual([target.id]);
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

  function lookup(
    f: Fixture,
    identity: GitHubConnectionIdentity,
    query: string,
  ): Promise<RouteResult> {
    return invoke(f, {
      method: "GET",
      suffix: "/connections/:id/repository",
      id: identity.id,
      query: `?generation=${String(identity.generation)}&${query}`,
    });
  }

  it("finds a repository named by owner and name with the connection's token, and stores nothing", async () => {
    const f = fixture();
    const verified = await connection(f);
    const found = await lookup(f, verified, "repository=Fixture-Organization%2Fsecond");
    expect(found.body).toEqual({ status: "found", repository: SECOND });
    expect(f.pods.list(f.ownerDigest)).toEqual([]);
    // The repository and its pull requests are read; the account's catalog is not paged.
    const paths = f.fetchImpl.mock.calls.map(([url]) => requestUrl(url).pathname);
    expect(paths).toContain("/repos/fixture-organization/second");
    expect(paths).toContain("/repos/fixture-organization/second/pulls");
    expect(paths).not.toContain("/user/repos");
    const [line] = activity(f, "github.pod.activity", "find-repository");
    expect(expectActivityLogProof("github.pod.activity.body-free", line ?? "")).toMatchObject({
      action: "find-repository",
      outcome: "completed",
    });
    expect(line).not.toContain("second");
  });

  it("answers a repository the token cannot read, a malformed name and a stale connection", async () => {
    const f = fixture();
    const verified = await connection(f);
    expect((await lookup(f, verified, "repository=fixture-organization%2Fmissing")).body).toEqual({
      status: "failed",
      reason: "repository-unavailable",
    });
    expect((await lookup(f, verified, "repository=not%20a%20repository")).body).toEqual({
      status: "failed",
      reason: "invalid-arguments",
    });
    const stale = { ...verified, generation: verified.generation + 1 };
    expect((await lookup(f, stale, "repository=fixture-organization%2Fsecond")).body).toEqual({
      status: "failed",
      reason: "connection-changed",
    });
    const reasons = activity(f, "github.pod.activity", "find-repository").map(
      (line) =>
        (expectActivityLogProof("github.pod.activity.body-free", line) as { reason?: string })
          .reason,
    );
    expect(reasons).toEqual(["repository-unavailable", "invalid-arguments", "connection-changed"]);
  });

  it.each([
    ["without a name", ""],
    ["with a page", "repository=fixture-organization%2Fsecond&page=2"],
    ["with the name twice", "repository=a%2Fb&repository=c%2Fd"],
  ])("refuses a lookup %s as an invalid request", async (_label, query) => {
    const f = fixture();
    const verified = await connection(f);
    const response = await lookup(f, verified, query);
    expect(response.status).toBe(400);
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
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

const NEW_TOKEN = "synthetic-rotated-connection-secret";
const ROTATION_KEY = "11111111-2222-4333-8444-555555555555";
const OTHER_KEY = "66666666-7777-4888-9999-aaaaaaaaaaaa";

/** The paths GitHub was asked with the new token, in order. */
function askedWithNewToken(f: Fixture): string[] {
  return f.fetchImpl.mock.calls
    .filter(([, init]) => new Headers(init?.headers).get("authorization") === `Bearer ${NEW_TOKEN}`)
    .map(([input]) => requestUrl(input).pathname);
}

/** Answers the new token's requests from `answer`; every other request stays as the fixture has it. */
function answerNewToken(f: Fixture, answer: (path: string) => Response | Promise<Response>): void {
  f.fetchImpl.mockImplementation((input, init) => {
    const path = requestUrl(input).pathname;
    const fresh = new Headers(init?.headers).get("authorization") === `Bearer ${NEW_TOKEN}`;
    return Promise.resolve(fresh ? answer(path) : mockResponse(path));
  });
}

async function addPod(
  f: Fixture,
  connection: GitHubConnectionIdentity,
  name: string,
  repository: typeof REPOSITORY,
): Promise<GitHubPodView> {
  const response = await invoke(f, {
    method: "POST",
    suffix: "/pods",
    body: {
      displayName: name,
      connection,
      repositories: [repository],
      defaultRepositoryId: repository.id,
    },
  });
  expect(response.body).toMatchObject({ status: "saved" });
  const pod = f.pods.list(f.ownerDigest).find(({ displayName }) => displayName === name);
  if (pod === undefined) throw new Error("Could not create fixture GitHub Pod.");
  return pod;
}

function rotate(
  f: Fixture,
  source: GitHubConnectionIdentity,
  body: Record<string, unknown> = {},
): Promise<RouteResult> {
  return invoke(f, {
    method: "POST",
    suffix: "/connections/:id/rotate",
    id: source.id,
    body: { generation: source.generation, token: NEW_TOKEN, key: ROTATION_KEY, ...body },
  });
}

const ROTATIONS_FILE = "github-token-rotations.metadata.json";

interface StoredRotation {
  readonly key: string;
  readonly state: string;
  readonly pods: readonly { readonly id: string; readonly outcome: string }[];
}

/** A rotation record as the store keeps it. */
function rotationRecord(
  f: Fixture,
  key: string,
  source: GitHubConnectionIdentity,
  candidateId: string,
  state: "running" | "paused" | "finished",
  pods: readonly { readonly id: string; readonly revision: number; readonly outcome: string }[],
  ownerPid: number = currentProcessId(),
): Record<string, unknown> {
  return {
    key,
    ownerDigest: f.ownerDigest,
    source,
    candidate: { id: candidateId, generation: 1 },
    state,
    atomic: false,
    pods,
    // A running record names its process. This one, with no runtime of it at work on the
    // connection, is a runtime that stopped.
    ...(state === "running" ? { owner: { pid: ownerPid } } : {}),
  };
}

/** Writes the rotation records as a process that stopped would have left them. */
function writeRotationRecords(f: Fixture, records: readonly Record<string, unknown>[]): void {
  writeFileSync(
    join(f.stateDir, "credentials", ROTATIONS_FILE),
    JSON.stringify({ version: 1, rotations: records }),
    { mode: 0o600 },
  );
}

const storedConnections = (f: Fixture): string[] =>
  f.connections.custody.list(CORRELATION).map(({ id }) => id);

function startedRotations(f: Fixture): readonly StoredRotation[] {
  const path = join(f.stateDir, "credentials", ROTATIONS_FILE);
  if (statSync(path, { throwIfNoEntry: false }) === undefined) return [];
  return (JSON.parse(readFileSync(path, "utf8")) as { rotations: StoredRotation[] }).rotations;
}

/** A fixture key; each index names another attempt. */
const keyOf = (index: number): string =>
  `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

interface LargePods {
  /** GitHub answers every request of the new token again. */
  readonly lift: () => void;
  /** GitHub limits the new token on the repositories of these Pods, by their index. */
  readonly limit: (pods: readonly number[]) => void;
  readonly answer: (path: string) => Response;
}

const repositoriesOf = (pod: number): (typeof REPOSITORY)[] =>
  Array.from({ length: 50 }, (_, index) => ({
    id: 1000 + pod * 100 + index,
    owner: "fixture-organization",
    name: `p${String(pod)}-r${String(index)}`,
  }));

/**
 * Six Pods of fifty repositories each: a rotation proves the first five in one step of 250
 * repositories and the last one in a second step. GitHub limits the new token on the last
 * Pod's repositories until `lift` is called.
 */
function sixLargePods(f: Fixture, source: GitHubConnectionIdentity): Promise<LargePods> {
  return largePods(f, source, 6, [5]);
}

/** `count` Pods of fifty repositories each; GitHub limits the new token on `limited` Pods. */
async function largePods(
  f: Fixture,
  source: GitHubConnectionIdentity,
  count: number,
  limited: readonly number[],
): Promise<LargePods> {
  const indexes = Array.from({ length: count }, (_, pod) => pod);
  const known = new Map(
    indexes.flatMap((pod) =>
      repositoriesOf(pod).map((repository) => [repository.name, repository] as const),
    ),
  );
  const answer = (path: string): Response => {
    const repository = known.get(path.split("/")[3] ?? "");
    if (repository === undefined) return mockResponse(path);
    return path.endsWith("/pulls")
      ? Response.json([])
      : Response.json(repositoryResult(repository));
  };
  f.fetchImpl.mockImplementation((input) => Promise.resolve(answer(requestUrl(input).pathname)));
  for (const pod of indexes) {
    const repositories = repositoriesOf(pod);
    const created = await invoke(f, {
      method: "POST",
      suffix: "/pods",
      body: {
        displayName: `Pod ${String(pod)}`,
        connection: source,
        repositories,
        defaultRepositoryId: repositories[0]?.id,
      },
    });
    expect(created.body).toMatchObject({ status: "saved" });
  }
  let prefixes = limited.map((pod) => `/repos/fixture-organization/p${String(pod)}-`);
  answerNewToken(f, (path) =>
    prefixes.some((prefix) => path.startsWith(prefix))
      ? Response.json(
          { message: "private" },
          {
            status: 403,
            headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" },
          },
        )
      : answer(path),
  );
  return {
    answer,
    lift: (): void => {
      prefixes = [];
    },
    limit: (pods): void => {
      prefixes = pods.map((pod) => `/repos/fixture-organization/p${String(pod)}-`);
    },
  };
}

const RATE_LIMITED = { status: "failed", reason: "primary-rate-limit", resetAt: 1_900_000_000 };

function resume(
  f: Fixture,
  connection: GitHubConnectionIdentity,
  operation: string = ROTATION_KEY,
): Promise<RouteResult> {
  return invoke(f, {
    method: "POST",
    suffix: "/connections/:id/rotation/resume",
    id: connection.id,
    body: { generation: connection.generation, operation },
  });
}

function endRotation(
  f: Fixture,
  connection: GitHubConnectionIdentity,
  operation: string = ROTATION_KEY,
): Promise<RouteResult> {
  return invoke(f, {
    method: "POST",
    suffix: "/connections/:id/rotation/end",
    id: connection.id,
    body: { generation: connection.generation, operation },
  });
}

/** The persisted lines of one operation that record the given action. */
function activity(f: Fixture, op: string, action: string): string[] {
  f.sink.flush?.();
  return persistedActivityLogLines(readPersistedActivityLog(f.stateDir), op).filter((line) =>
    line.includes(`"action":"${action}"`),
  );
}

const rotationLine = (line: string | undefined): unknown =>
  expectActivityLogProof("github.pod.activity.body-free", line ?? "");

describe("GitHub token rotation", () => {
  it("moves every Pod to the new token in one step and retires the previous one", async () => {
    const f = fixture();
    const source = await connection(f);
    const first = await addPod(f, source, "First", REPOSITORY);
    const second = await addPod(f, source, "Second", SECOND);
    const response = await rotate(f, source);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      status: "finished",
      moved: 2,
      total: 2,
      unusedConnectionKept: false,
    });
    const pods = f.pods.list(f.ownerDigest);
    const [target] = storedConnections(f);
    // One stored token is left, and it is not the replaced one.
    expect(storedConnections(f)).toHaveLength(1);
    expect(target).not.toBe(source.id);
    expect(pods.map((pod) => pod.connection.id)).toEqual([target, target]);
    expect(pods.map((pod) => [pod.revision, pod.generation])).toEqual([
      [first.revision + 1, first.generation + 1],
      [second.revision + 1, second.generation + 1],
    ]);
    expect(pods.every((pod) => pod.connectionCurrent)).toBe(true);
    // The record of the attempt stays: it answers a repeat.
    expect(startedRotations(f)).toMatchObject([{ key: ROTATION_KEY, state: "finished" }]);
    const rotations = activity(f, "github.pod.activity", "rotate-token");
    expect(rotations).toHaveLength(1);
    expect(rotationLine(rotations[0])).toMatchObject({
      correlationId: CORRELATION,
      action: "rotate-token",
      outcome: "completed",
      count: 2,
    });
    // The new token came as one stored connection and the replaced one went.
    expect(activity(f, "github.connection.activity", "create")).toHaveLength(1);
    expect(activity(f, "github.connection.activity", "delete")).toHaveLength(1);
    const log = JSON.stringify(readPersistedActivityLog(f.stateDir));
    expect(log).not.toContain(NEW_TOKEN);
    expect(log).not.toContain(ROTATION_KEY);
  });

  it("proves a repository that several Pods share once", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    await addPod(f, source, "Second", REPOSITORY);
    await addPod(f, source, "Third", REPOSITORY);
    expect((await rotate(f, source)).body).toMatchObject({ moved: 3, total: 3 });
    // The token check, then one proof of the one repository: its metadata and its pull requests.
    expect(askedWithNewToken(f).filter((path) => path.startsWith("/repos/"))).toEqual([
      "/repos/fixture-organization/primary",
      "/repos/fixture-organization/primary/pulls",
    ]);
  });

  it("keeps a Pod the new token cannot serve on its working token", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    await addPod(f, source, "Second", SECOND);
    answerNewToken(f, (path) =>
      path.startsWith("/repos/fixture-organization/second")
        ? Response.json({ message: "private" }, { status: 404 })
        : mockResponse(path),
    );
    expect((await rotate(f, source)).body).toEqual({
      status: "finished",
      moved: 1,
      total: 2,
      refusal: { status: "failed", reason: "repository-unavailable" },
      unusedConnectionKept: false,
    });
    const byName = new Map(
      f.pods.list(f.ownerDigest).map((pod) => [pod.displayName, pod.connection.id]),
    );
    // Both tokens are in use, so both stay stored.
    expect(byName.get("Second")).toBe(source.id);
    expect(byName.get("First")).not.toBe(source.id);
    expect(storedConnections(f)).toHaveLength(2);
    // The record of an attempt that moved Pods stays as its receipt.
    expect(startedRotations(f)).toHaveLength(1);
    // The line says how many Pods moved and why one stayed.
    const [line] = activity(f, "github.pod.activity", "rotate-token");
    expect(rotationLine(line)).toMatchObject({
      outcome: "completed",
      count: 1,
      reason: "repository-unavailable",
    });
  });

  it("removes the new token again when no Pod can take it", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    answerNewToken(f, (path) =>
      path.startsWith("/repos/")
        ? Response.json({ message: "private" }, { status: 404 })
        : mockResponse(path),
    );
    expect((await rotate(f, source)).body).toEqual({
      status: "finished",
      moved: 0,
      total: 1,
      refusal: { status: "failed", reason: "repository-unavailable" },
      unusedConnectionKept: false,
    });
    expect(storedConnections(f)).toEqual([source.id]);
    expect(f.pods.list(f.ownerDigest)).toEqual([pod]);
    // The token it stored is gone; the record of what the attempt came to answers a repeat.
    expect(startedRotations(f)).toMatchObject([{ state: "finished", pods: [{ outcome: "kept" }] }]);
    const [refused] = activity(f, "github.pod.activity", "rotate-token");
    expect(rotationLine(refused)).toMatchObject({
      action: "rotate-token",
      outcome: "refused",
      reason: "repository-unavailable",
    });
  });

  it("pauses at a rate limit, moves no Pod and asks GitHub no further", async () => {
    const f = fixture();
    const source = await connection(f);
    for (const index of [1, 2, 3, 4, 5, 6]) {
      const repository = {
        id: 200 + index,
        owner: "fixture-organization",
        name: `r${String(index)}`,
      };
      f.fetchImpl.mockImplementation((input) => {
        const path = requestUrl(input).pathname;
        return Promise.resolve(
          path === `/repos/fixture-organization/${repository.name}`
            ? Response.json(repositoryResult(repository))
            : mockResponse(path),
        );
      });
      await addPod(f, source, `Pod ${String(index)}`, repository);
    }
    answerNewToken(f, (path) =>
      path.startsWith("/repos/")
        ? Response.json(
            { message: "private" },
            {
              status: 403,
              headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" },
            },
          )
        : mockResponse(path),
    );
    const response = await rotate(f, source);
    expect(response.body).toEqual({
      status: "paused",
      moved: 0,
      total: 6,
      refusal: RATE_LIMITED,
      unusedConnectionKept: false,
    });
    // Six repositories would take twelve requests. The limit ends it with the first round.
    const asked = askedWithNewToken(f).filter((path) => path.startsWith("/repos/"));
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.length).toBeLessThanOrEqual(4);
    // The new token stays stored for the rotation to go on with; no Pod uses it yet.
    expect(storedConnections(f)).toHaveLength(2);
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.connection.id === source.id)).toBe(true);
    expect(startedRotations(f)).toMatchObject([{ state: "paused" }]);
    const [line] = activity(f, "github.pod.activity", "rotate-token");
    expect(rotationLine(line)).toMatchObject({
      outcome: "paused",
      count: 0,
      reason: "primary-rate-limit",
    });
  });

  it("lets a new attempt with another token replace a paused one no Pod took part in", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    let limited = true;
    answerNewToken(f, (path) =>
      limited && path.startsWith("/repos/")
        ? Response.json(
            { message: "private" },
            {
              status: 403,
              headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" },
            },
          )
        : mockResponse(path),
    );
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
    const [paused] = storedConnections(f).filter((id) => id !== source.id);
    limited = false;
    const replaced = await rotate(f, source, { key: OTHER_KEY });
    expect(replaced.body).toMatchObject({ status: "finished", moved: 1, total: 1 });
    // The paused attempt's token went with it; one token is left, the new attempt's.
    const left = storedConnections(f);
    expect(left).toHaveLength(1);
    expect(left).not.toContain(paused);
    expect(left).not.toContain(source.id);
    expect(startedRotations(f).map(({ key }) => key)).toEqual([OTHER_KEY]);
  });

  it("stores nothing when GitHub refuses the new token itself", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    answerNewToken(f, () => Response.json({ message: "private" }, { status: 401 }));
    expect((await rotate(f, source)).body).toEqual({
      status: "failed",
      reason: "invalid-or-expired-token",
    });
    expect(storedConnections(f)).toEqual([source.id]);
    expect(startedRotations(f)).toEqual([]);
  });

  it("answers a repeat of the same attempt with its outcome and stores no second token", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const first = await rotate(f, source);
    const asked = askedWithNewToken(f).length;
    // The reply was lost: the page sends the same attempt again.
    const again = await rotate(f, source);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      status: "finished",
      moved: 1,
      total: 1,
      unusedConnectionKept: false,
    });
    expect(first.body).toEqual(again.body);
    expect(askedWithNewToken(f)).toHaveLength(asked);
    expect(storedConnections(f)).toHaveLength(1);
  });

  it("answers a repeat after a restart from its receipt, without asking GitHub", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    await addPod(f, source, "Second", SECOND);
    expect((await rotate(f, source)).body).toMatchObject({ moved: 2, total: 2 });
    const asked = askedWithNewToken(f).length;
    // The reply was lost and the process restarted; a listing came first.
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    const again = await rotate(restarted, source);
    expect(again.status).toBe(200);
    expect(again.body).toEqual({
      status: "finished",
      moved: 2,
      total: 2,
      unusedConnectionKept: false,
    });
    expect(askedWithNewToken(f)).toHaveLength(asked);
    expect(storedConnections(f)).toHaveLength(1);
  });

  it("answers a repeat of a finished attempt from its record and moves nothing more", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const second = await addPod(f, source, "Second", SECOND);
    let reachable = false;
    answerNewToken(f, (path) =>
      !reachable && path.startsWith("/repos/fixture-organization/second")
        ? Response.json({ message: "private" }, { status: 404 })
        : mockResponse(path),
    );
    const first = await rotate(f, source);
    expect(first.body).toMatchObject({ status: "finished", moved: 1, total: 2 });
    const asked = askedWithNewToken(f).length;
    // The new token could now read the second repository, and a third Pod came after the
    // attempt. A repeat of the finished attempt, also after a restart, changes neither.
    reachable = true;
    const third = await addPod(f, source, "Third", REPOSITORY);
    const restarted = { ...f, pods: f.restart() };
    const again = await rotate(restarted, source);
    expect(again.status).toBe(200);
    expect(again.body).toEqual(first.body);
    expect(askedWithNewToken(f)).toHaveLength(asked);
    const on = new Map(f.pods.list(f.ownerDigest).map((pod) => [pod.id, pod.connection.id]));
    expect(on.get(second.id)).toBe(source.id);
    expect(on.get(third.id)).toBe(source.id);
    expect(storedConnections(f)).toHaveLength(2);
  });

  it("keeps the steps a rate limit did not reach and finishes them on a repeat", async () => {
    const f = fixture();
    const source = await connection(f);
    const pods = await sixLargePods(f, source);
    const first = await rotate(f, source);
    // The first step is written; the step the limit interrupted moved no Pod.
    expect(first.body).toEqual({
      status: "paused",
      moved: 5,
      total: 6,
      refusal: RATE_LIMITED,
      unusedConnectionKept: false,
    });
    expect(storedConnections(f)).toHaveLength(2);
    // Every Pod of either connection shows how far the replacement got.
    const listed = await invoke(f, { method: "GET", suffix: "/pods" });
    const views = (listed.body as { pods: { rotation?: unknown }[] }).pods;
    expect(views.map(({ rotation }) => rotation)).toEqual(
      Array.from({ length: 6 }, () => ({ moved: 5, total: 6, operation: ROTATION_KEY })),
    );
    const asked = askedWithNewToken(f).length;
    // After GitHub's reset the same attempt is sent again.
    pods.lift();
    expect((await rotate(f, source)).body).toEqual({
      status: "finished",
      moved: 6,
      total: 6,
      unusedConnectionKept: false,
    });
    // Only the last Pod's fifty repositories were asked again, and no second token was stored.
    expect(askedWithNewToken(f).length - asked).toBe(100);
    expect(storedConnections(f)).toHaveLength(1);
    const after = await invoke(f, { method: "GET", suffix: "/pods" });
    const settled = (after.body as { pods: { rotation?: unknown }[] }).pods;
    expect(settled.every(({ rotation }) => rotation === undefined)).toBe(true);
  });

  it("goes on with a paused replacement from either connection, without the token", async () => {
    const f = fixture();
    const source = await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 5 });
    const moved = f.pods.list(f.ownerDigest).find(({ connection: { id } }) => id !== source.id);
    if (moved === undefined) throw new Error("Missing moved fixture Pod.");
    pods.lift();
    // After a restart, from a card of a Pod that already moved: the server finds the rotation.
    const restarted = { ...f, pods: f.restart() };
    const resumed = await resume(restarted, moved.connection);
    expect(resumed.status).toBe(200);
    expect(resumed.body).toEqual({
      status: "finished",
      moved: 6,
      total: 6,
      unusedConnectionKept: false,
    });
    expect(storedConnections(f)).toEqual([moved.connection.id]);
    const [line] = activity(f, "github.pod.activity", "rotate-token").slice(-1);
    expect(rotationLine(line)).toMatchObject({ outcome: "completed", count: 6 });
    // Nothing is paused any more: going on again is refused and changes nothing.
    const again = await resume(restarted, moved.connection);
    expect(again.status).toBe(409);
    expect(storedConnections(f)).toEqual([moved.connection.id]);
  });

  it("ends a paused replacement whose new token was revoked, keeping the rest", async () => {
    const f = fixture();
    const source = await connection(f);
    await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 5 });
    // The new token was revoked while the rotation waited.
    answerNewToken(f, () => Response.json({ message: "private" }, { status: 401 }));
    const resumed = await resume(f, source);
    expect(resumed.body).toEqual({
      status: "finished",
      moved: 5,
      total: 6,
      refusal: { status: "failed", reason: "invalid-or-expired-token" },
      unusedConnectionKept: false,
    });
    // The last Pod keeps its working token, and both tokens are in use.
    const remaining = f.pods
      .list(f.ownerDigest)
      .filter(({ connection: { id } }) => id === source.id);
    expect(remaining).toHaveLength(1);
    expect(storedConnections(f)).toHaveLength(2);
    expect(startedRotations(f)).toMatchObject([{ state: "finished" }]);
  });

  it("ends a paused replacement on request, keeping the rest without asking GitHub", async () => {
    const f = fixture();
    const source = await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 5 });
    const asked = askedWithNewToken(f).length;
    const ended = await endRotation(f, source);
    expect(ended.status).toBe(200);
    // The owner ended it: the rate limit that paused it is no longer why the rest stays.
    expect(ended.body).toEqual({
      status: "finished",
      moved: 5,
      total: 6,
      unusedConnectionKept: false,
    });
    expect(askedWithNewToken(f)).toHaveLength(asked);
    // The last Pod keeps its working token, and both tokens serve Pods.
    const remaining = f.pods
      .list(f.ownerDigest)
      .filter(({ connection: { id } }) => id === source.id);
    expect(remaining).toHaveLength(1);
    expect(storedConnections(f)).toHaveLength(2);
    expect(startedRotations(f)).toMatchObject([{ key: ROTATION_KEY, state: "finished" }]);
    const [line] = activity(f, "github.pod.activity", "end-rotation");
    expect(rotationLine(line)).toMatchObject({ outcome: "completed", count: 5 });
    // Ending it again is answered from its record, and going on is refused.
    expect((await endRotation(f, source)).status).toBe(409);
    expect((await resume(f, source)).status).toBe(409);
    // The connection is free for a further replacement.
    pods.lift();
    expect((await rotate(f, source, { key: OTHER_KEY })).body).toMatchObject({
      status: "finished",
      moved: 1,
      total: 1,
    });
  });

  it("refuses to go on with or end a replacement a request does not name", async () => {
    const f = fixture();
    const source = await connection(f);
    await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 5 });
    const asked = askedWithNewToken(f).length;
    // A stale view names an earlier operation of the same connection.
    for (const response of [
      await endRotation(f, source, OTHER_KEY),
      await resume(f, source, OTHER_KEY),
    ]) {
      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({ error: { code: "GITHUB_POD_CHANGED" } });
    }
    for (const body of [
      { generation: source.generation },
      { generation: 0, operation: ROTATION_KEY },
      { generation: source.generation, operation: "not-a-key" },
      { generation: source.generation, operation: ROTATION_KEY, token: NEW_TOKEN },
    ]) {
      const invalid = await invoke(f, {
        method: "POST",
        suffix: "/connections/:id/rotation/end",
        id: source.id,
        body,
      });
      expect(invalid.status).toBe(400);
    }
    expect(askedWithNewToken(f)).toHaveLength(asked);
    expect(startedRotations(f)).toMatchObject([{ key: ROTATION_KEY, state: "paused" }]);
  });

  it("moves every Pod or none once the store filled while the new token was checked", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 31; index += 1) await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    await addPod(f, source, "Second", SECOND);
    const reached = deferredSignal();
    const release = deferredSignal();
    answerNewToken(f, async (path) => {
      if (path === "/user") {
        reached.resolve();
        await release.promise;
      }
      return path.startsWith("/repos/fixture-organization/second")
        ? Response.json({ message: "private" }, { status: 404 })
        : mockResponse(path);
    });
    const running = rotate(f, source);
    await reached.promise;
    // The store fills while GitHub is asked about the new token.
    await connection(f);
    expect(storedConnections(f)).toHaveLength(32);
    release.resolve();
    // One Pod the new token cannot serve keeps both: the store cannot keep both tokens.
    expect((await running).body).toEqual({
      status: "finished",
      moved: 0,
      total: 2,
      refusal: { status: "failed", reason: "repository-unavailable" },
      unusedConnectionKept: false,
    });
    expect(storedConnections(f)).toHaveLength(32);
    expect(storedConnections(f)).toContain(source.id);
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.connection.id === source.id)).toBe(true);
  });

  it("moves no Pod of a full store when a Pod joined the replaced token meanwhile", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const reached = deferredSignal();
    const release = deferredSignal();
    answerNewToken(f, async (path) => {
      if (path === "/repos/fixture-organization/primary") {
        reached.resolve();
        await release.promise;
      }
      return mockResponse(path);
    });
    const running = rotate(f, source);
    await reached.promise;
    // A Pod the rotation did not admit is created on the replaced token.
    await addPod(f, source, "Joined", SECOND);
    release.resolve();
    expect((await running).body).toEqual({
      status: "finished",
      moved: 0,
      total: 1,
      unusedConnectionKept: false,
    });
    // Moving the admitted Pod would leave the store over: both Pods stay, the new token goes.
    const [line] = activity(f, "github.pod.activity", "rotate-token");
    expect(rotationLine(line)).toMatchObject({ outcome: "refused", reason: "changed" });
    expect(storedConnections(f)).toHaveLength(32);
    expect(storedConnections(f)).toContain(source.id);
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.connection.id === source.id)).toBe(true);
  });

  it("goes on with a full store's paused replacement after what it already proved", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    const pods = await sixLargePods(f, source);
    // A full store moves no Pod before every one is proven.
    expect((await rotate(f, source)).body).toEqual({
      status: "paused",
      moved: 0,
      total: 6,
      refusal: RATE_LIMITED,
      unusedConnectionKept: false,
    });
    // The new token is the one connection over: staged, not listed, until every Pod moves.
    expect(storedConnections(f)).toHaveLength(32);
    expect(f.connections.listNativeSyncWebUrls?.()).toHaveLength(33);
    const asked = askedWithNewToken(f).length;
    pods.lift();
    // After a restart the record still knows the five Pods' repositories it proved.
    const restarted = { ...f, pods: f.restart() };
    expect((await resume(restarted, source)).body).toEqual({
      status: "finished",
      moved: 6,
      total: 6,
      unusedConnectionKept: false,
    });
    // Only the last Pod's fifty repositories were asked again.
    expect(askedWithNewToken(f).length - asked).toBe(100);
    expect(storedConnections(f)).toHaveLength(32);
    expect(storedConnections(f)).not.toContain(source.id);
  });

  it("asks GitHub again for what a full store's paused replacement proved too long ago", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
    const asked = askedWithNewToken(f).length;
    pods.lift();
    // GitHub's limit window passed: a repository may have been renamed or closed since.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + GITHUB_ROTATION_PROOF_LIFETIME_MS + 1000);
      expect((await resume(f, source)).body).toMatchObject({ status: "finished", moved: 6 });
    } finally {
      vi.useRealTimers();
    }
    // Every Pod's fifty repositories were asked again.
    expect(askedWithNewToken(f).length - asked).toBe(600);
  });

  it("keeps a full store's new token out of listings and Pods until it moves every Pod", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
    const [record] = startedRotations(f) as readonly (StoredRotation & {
      readonly candidate: GitHubConnectionIdentity;
    })[];
    if (record === undefined) throw new Error("Missing paused fixture rotation.");
    const { candidate } = record;
    expect(storedConnections(f)).not.toContain(candidate.id);
    // A Pod editor that names the staged token cannot bind a Pod to it, nor list or find with it.
    const bound = await invoke(f, {
      method: "POST",
      suffix: "/pods",
      body: {
        displayName: "Joined",
        connection: candidate,
        repositories: [REPOSITORY],
        defaultRepositoryId: REPOSITORY.id,
      },
    });
    expect(bound.body).toEqual({ status: "failed", reason: "target-refused" });
    // Nor can it remove the token under the replacement: that is the replacement's to settle.
    expect(() =>
      f.pods.removeUnusedConnection(candidate, { correlationId: CORRELATION, current: () => true }),
    ).toThrow(expect.objectContaining({ code: "changed" }));
    pods.lift();
    expect((await resume(f, source)).body).toMatchObject({ status: "finished", moved: 6 });
    // The new token was promoted with its Pods; the replaced one went in the same write.
    expect(storedConnections(f)).toHaveLength(32);
    expect(storedConnections(f)).toContain(candidate.id);
    expect(storedConnections(f)).not.toContain(source.id);
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.connectionCurrent)).toBe(true);
  });

  it("binds no Pod to a full store's replaced token while its Pods wait on the staged one", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
    const [record] = startedRotations(f) as readonly (StoredRotation & {
      readonly candidate: GitHubConnectionIdentity;
    })[];
    if (record === undefined) throw new Error("Missing paused fixture rotation.");
    pods.lift();
    // The process stops once the Pods moved, before the new token is promoted.
    const promote = vi
      .spyOn(f.connections, "promoteWithinPodWriteLease")
      .mockImplementationOnce(() => {
        throw new Error("synthetic process stop");
      });
    expect((await resume(f, source)).status).not.toBe(200);
    promote.mockRestore();
    expect(
      f.pods.list(f.ownerDigest).every((pod) => pod.connection.id === record.candidate.id),
    ).toBe(true);
    // The store has room for one of the two tokens: the replaced one takes no further Pod.
    const bound = await invoke(f, {
      method: "POST",
      suffix: "/pods",
      body: {
        displayName: "Joined",
        connection: source,
        repositories: [REPOSITORY],
        defaultRepositoryId: REPOSITORY.id,
      },
    });
    expect(bound.body).toEqual({ status: "failed", reason: "target-refused" });
    // The next listing promotes the new token and retires the replaced one in one write.
    expect((await invoke(f, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(storedConnections(f)).toHaveLength(32);
    expect(storedConnections(f)).toContain(record.candidate.id);
    expect(storedConnections(f)).not.toContain(source.id);
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.connectionCurrent)).toBe(true);
  });

  it("commits a pause once, in the request that runs the replacement", async () => {
    const f = fixture();
    const source = await connection(f);
    // Each released write lease: the state the record has once another process could take it.
    const states: (string | undefined)[] = [];
    const lease = f.connections.withPodWriteLease;
    const watched: GitHubConnectionRuntime = {
      ...f.connections,
      withPodWriteLease: (operation) => {
        const value = lease(operation);
        states.push(startedRotations(f).find(({ key }) => key === ROTATION_KEY)?.state);
        return value;
      },
    };
    const configPath = join(f.stateDir, "keiko.config.json");
    const pods = createGitHubPodRuntime({ configPath, connections: watched });
    const watching = { ...f, pods };
    await sixLargePods(watching, source);
    states.length = 0;
    expect((await rotate(watching, source)).body).toMatchObject({ status: "paused", moved: 5 });
    // Until its last lease the rotation was running and this process's: nobody could go on with
    // it or end it while the request still had its pause to write.
    expect(states.filter((state) => state === "paused")).toHaveLength(1);
    expect(states.at(-1)).toBe("paused");
  });

  it("settles a paused replacement once its Pods all went to another connection", async () => {
    const f = fixture();
    const source = await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 5 });
    const [record] = startedRotations(f) as readonly (StoredRotation & {
      readonly candidate: GitHubConnectionIdentity;
    })[];
    if (record === undefined) throw new Error("Missing paused fixture rotation.");
    f.fetchImpl.mockImplementation((input) =>
      Promise.resolve(pods.answer(requestUrl(input).pathname)),
    );
    const other = await connection(f);
    for (const pod of f.pods.list(f.ownerDigest)) {
      const moved = await invoke(f, {
        method: "PATCH",
        suffix: "/pods/:id",
        id: pod.id,
        body: {
          expectedRevision: pod.revision,
          connection: other,
          repositories: pod.repositories.map(({ id, owner, name }) => ({ id, owner, name })),
          defaultRepositoryId: pod.defaultRepositoryId,
        },
      });
      expect(moved.body).toMatchObject({ status: "saved" });
    }
    // No card shows the replacement any more: the listing ends it and both of its tokens go.
    expect((await invoke(f, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(startedRotations(f)).toMatchObject([{ key: ROTATION_KEY, state: "finished" }]);
    expect(storedConnections(f)).toEqual([other.id]);
    expect(f.connections.read(record.candidate)).toBeUndefined();
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.rotation === undefined)).toBe(true);
  });

  it("never takes a full store's older proofs for recent ones across pauses", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    // Eleven Pods: steps of five, five and one Pod; GitHub limits the second and the third.
    const pods = await largePods(f, source, 11, [5, 6, 7, 8, 9, 10]);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
      vi.setSystemTime(start + 50 * 60 * 1000);
      pods.limit([10]);
      expect((await resume(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
      const asked = askedWithNewToken(f).length;
      // The first step's proofs are seventy minutes old now, the second step's twenty.
      vi.setSystemTime(start + 70 * 60 * 1000);
      pods.lift();
      expect((await resume(f, source)).body).toMatchObject({ status: "finished", moved: 11 });
      // The first five Pods and the last one were asked again; the second five were not.
      expect(askedWithNewToken(f).length - asked).toBe((250 + 50) * 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps every Pod of a full store when its proofs grow too old a second time", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    await sixLargePods(f, source);
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start);
      expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
      // The limit holds for longer than a proof stands: the proofs are asked again, once.
      vi.setSystemTime(start + 2 * GITHUB_ROTATION_PROOF_LIFETIME_MS);
      expect((await resume(f, source)).body).toMatchObject({ status: "paused", moved: 0 });
      const asked = askedWithNewToken(f).length;
      vi.setSystemTime(start + 4 * GITHUB_ROTATION_PROOF_LIFETIME_MS);
      // A second time the rotation cannot move its Pods inside the time a proof stands for.
      expect((await resume(f, source)).body).toEqual({
        status: "finished",
        moved: 0,
        total: 6,
        refusal: RATE_LIMITED,
        unusedConnectionKept: false,
      });
      expect(askedWithNewToken(f)).toHaveLength(asked);
    } finally {
      vi.useRealTimers();
    }
    const line = activity(f, "github.pod.activity", "rotate-token").at(-1);
    expect(rotationLine(line)).toMatchObject({ outcome: "refused", reason: "primary-rate-limit" });
    expect(storedConnections(f)).toHaveLength(32);
    expect(storedConnections(f)).toContain(source.id);
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.connection.id === source.id)).toBe(true);
  });

  it("refuses to end a replacement that is running", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const reached = deferredSignal();
    const release = deferredSignal();
    answerNewToken(f, async (path) => {
      if (path === "/repos/fixture-organization/primary") {
        reached.resolve();
        await release.promise;
      }
      return mockResponse(path);
    });
    const running = rotate(f, source);
    await reached.promise;
    // A running replacement has nothing paused to end; it is not ended under its feet.
    const ended = await endRotation(f, source);
    expect(ended.status).toBe(503);
    expect(ended.body).toMatchObject({ error: { code: "GITHUB_PODS_BUSY" } });
    release.resolve();
    expect((await running).body).toMatchObject({ status: "finished", moved: 1, total: 1 });
  });

  it("ends a paused replacement once its replaced connection got a token saved since", async () => {
    const f = fixture();
    const source = await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 5 });
    const [candidate] = storedConnections(f).filter((id) => id !== source.id);
    // Meanwhile another token is saved under the replaced connection.
    const newer = await connection(f, source);
    pods.lift();
    // The next listing ends the replacement: it could only move Pods away from the newer token.
    const listed = await invoke(f, { method: "GET", suffix: "/pods" });
    const views = (listed.body as { pods: { rotation?: unknown }[] }).pods;
    expect(views.every(({ rotation }) => rotation === undefined)).toBe(true);
    expect(startedRotations(f)).toMatchObject([{ key: ROTATION_KEY, state: "finished" }]);
    const outcomes = startedRotations(f)[0]?.pods.map(({ outcome }) => outcome);
    expect(outcomes?.filter((outcome) => outcome === "kept")).toHaveLength(1);
    // Both tokens serve Pods and stay; going on is refused, and nothing blocks the connection.
    expect(f.connections.read(newer)).toBeDefined();
    expect(storedConnections(f)).toContain(candidate);
    expect((await resume(f, { id: candidate ?? "", generation: 1 })).status).toBe(409);
    const next = await rotate(f, newer, { key: OTHER_KEY });
    expect(next.status).toBe(200);
    expect(next.body).toMatchObject({ status: "finished", moved: 1, total: 1 });
  });

  it("goes on with an attempt when the repeat comes from a Pod that already moved", async () => {
    const f = fixture();
    const source = await connection(f);
    const pods = await sixLargePods(f, source);
    expect((await rotate(f, source)).body).toMatchObject({ status: "paused", moved: 5 });
    const moved = f.pods.list(f.ownerDigest).find(({ connection: { id } }) => id !== source.id);
    if (moved === undefined) throw new Error("Missing moved fixture Pod.");
    pods.lift();
    // The card of the moved Pod names the new connection; the key still names the attempt.
    expect((await rotate(f, moved.connection)).body).toEqual({
      status: "finished",
      moved: 6,
      total: 6,
      unusedConnectionKept: false,
    });
    expect(storedConnections(f)).toEqual([moved.connection.id]);
  });

  it("refuses to go on when no replacement of the connection is paused", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const response = await resume(f, source);
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: "GITHUB_POD_CHANGED" } });
    const invalid = await invoke(f, {
      method: "POST",
      suffix: "/connections/:id/rotation/resume",
      id: source.id,
      body: { generation: source.generation, token: NEW_TOKEN },
    });
    expect(invalid.status).toBe(400);
    expect(askedWithNewToken(f)).toEqual([]);
  });

  it("stores no further token while one that no Pod took cannot be removed", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    answerNewToken(f, (path) => {
      if (path === "/repos/fixture-organization/primary")
        failWrites("github-pods.metadata.json", "github-connections.metadata.json");
      return mockResponse(path);
    });
    try {
      expect((await rotate(f, source)).status).toBe(503);
      // The store still cannot be written: a further attempt must not add another token.
      const blocked = await rotate(f, source, { key: OTHER_KEY });
      expect(blocked.status).toBe(503);
      expect(blocked.body).toMatchObject({ error: { code: "GITHUB_PODS_BUSY" } });
    } finally {
      vi.restoreAllMocks();
    }
    expect(storedConnections(f)).toHaveLength(2);
    expect(startedRotations(f)).toHaveLength(1);
    // Once the store works again, the next attempt clears the leftover and then goes through.
    f.fetchImpl.mockImplementation((input) =>
      Promise.resolve(mockResponse(requestUrl(input).pathname)),
    );
    expect((await rotate(f, source, { key: OTHER_KEY })).body).toMatchObject({
      status: "finished",
      moved: 1,
      total: 1,
    });
    expect(storedConnections(f)).toHaveLength(1);
  });

  it("drops the oldest records whose token is gone once many records exist", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    // Forty finished attempts of tokens long removed.
    const spent = Array.from({ length: 40 }, (_, index) =>
      rotationRecord(
        f,
        keyOf(index),
        { id: `github:${keyOf(index)}`, generation: 1 },
        `github:${keyOf(100 + index)}`,
        "finished",
        [],
      ),
    );
    writeRotationRecords(f, spent);
    expect((await rotate(f, source)).body).toMatchObject({ status: "finished", moved: 1 });
    const kept = startedRotations(f);
    expect(kept).toHaveLength(32);
    // The oldest went; the newest spent ones and the new attempt stayed.
    expect(kept.map(({ key }) => key)).not.toContain(keyOf(0));
    expect(kept.map(({ key }) => key)).toContain(keyOf(39));
    expect(kept.at(-1)).toMatchObject({ key: ROTATION_KEY, state: "finished" });
  });

  it("refuses a rotation while every record still answers for a token in use", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    // Sixty-four finished attempts whose new token is the one the Pod uses: each answers a repeat.
    const kept = Array.from({ length: 64 }, (_, index) => ({
      ...rotationRecord(
        f,
        keyOf(index),
        { id: `github:${keyOf(index)}`, generation: 1 },
        source.id,
        "finished",
        [],
      ),
      candidate: source,
    }));
    writeRotationRecords(f, kept);
    const response = await rotate(f, source);
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ error: { code: "GITHUB_PODS_BUSY" } });
    expect(askedWithNewToken(f)).toEqual([]);
    expect(storedConnections(f)).toEqual([source.id]);
  });

  it("replaces a token while the store holds every connection it can", async () => {
    const f = fixture();
    const source = await connection(f);
    for (let index = 1; index < 32; index += 1) await connection(f);
    expect(storedConnections(f)).toHaveLength(32);
    await addPod(f, source, "First", REPOSITORY);
    await addPod(f, source, "Second", SECOND);
    let reachable = false;
    answerNewToken(f, (path) =>
      !reachable && path.startsWith("/repos/fixture-organization/second")
        ? Response.json({ message: "private" }, { status: 404 })
        : mockResponse(path),
    );
    // A full store cannot keep both tokens: a Pod the new token cannot serve keeps every Pod.
    expect((await rotate(f, source)).body).toEqual({
      status: "finished",
      moved: 0,
      total: 2,
      refusal: { status: "failed", reason: "repository-unavailable" },
      unusedConnectionKept: false,
    });
    expect(storedConnections(f)).toHaveLength(32);
    expect(f.pods.list(f.ownerDigest).every((pod) => pod.connection.id === source.id)).toBe(true);
    reachable = true;
    expect((await rotate(f, source, { key: OTHER_KEY })).body).toEqual({
      status: "finished",
      moved: 2,
      total: 2,
      unusedConnectionKept: false,
    });
    // Every Pod moved and the replaced token went: the store is as full as before.
    expect(storedConnections(f)).toHaveLength(32);
    expect(storedConnections(f)).not.toContain(source.id);
  });

  it("refuses a second rotation of a connection while one is running", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const reached = deferredSignal();
    const release = deferredSignal();
    answerNewToken(f, async (path) => {
      if (path === "/repos/fixture-organization/primary") {
        reached.resolve();
        await release.promise;
      }
      return mockResponse(path);
    });
    const running = rotate(f, source);
    await reached.promise;
    const overlapping = await rotate(f, source, { key: OTHER_KEY });
    expect(overlapping.status).toBe(503);
    expect(overlapping.body).toMatchObject({ error: { code: "GITHUB_PODS_BUSY" } });
    release.resolve();
    expect((await running).body).toMatchObject({ status: "finished", moved: 1, total: 1 });
    // The refused rotation stored no token of its own.
    expect(storedConnections(f)).toHaveLength(1);
  });

  it("does not settle a running rotation from a listing", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const reached = deferredSignal();
    const release = deferredSignal();
    answerNewToken(f, async (path) => {
      if (path === "/repos/fixture-organization/primary") {
        reached.resolve();
        await release.promise;
      }
      return mockResponse(path);
    });
    const running = rotate(f, source);
    await reached.promise;
    // The new token is stored and no Pod uses it yet: a listing must leave it alone.
    expect((await invoke(f, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(storedConnections(f)).toHaveLength(2);
    expect(startedRotations(f)).toHaveLength(1);
    release.resolve();
    expect((await running).body).toMatchObject({ status: "finished", moved: 1, total: 1 });
    expect(storedConnections(f)).toHaveLength(1);
  });

  it("leaves a Pod that changed during the rotation where it is", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    await addPod(f, source, "Second", SECOND);
    const reached = deferredSignal();
    const release = deferredSignal();
    answerNewToken(f, async (path) => {
      if (path === "/repos/fixture-organization/primary") {
        reached.resolve();
        await release.promise;
      }
      return mockResponse(path);
    });
    const running = rotate(f, source);
    await reached.promise;
    const renamed = await invoke(f, {
      method: "PATCH",
      suffix: "/pods/:id",
      id: pod.id,
      body: { expectedRevision: pod.revision, displayName: "Renamed" },
    });
    expect(renamed.body).toMatchObject({ status: "saved" });
    release.resolve();
    expect((await running).body).toMatchObject({ status: "finished", moved: 1, total: 2 });
    const kept = f.pods.list(f.ownerDigest).find(({ id }) => id === pod.id);
    expect(kept).toMatchObject({ displayName: "Renamed", connection: { id: source.id } });
  });

  /** Makes every write of the named credential files fail until it is restored. */
  function failWrites(...files: string[]): { readonly restore: () => void } {
    const real = privateJson.savePrivateJson;
    const spy = vi.spyOn(privateJson, "savePrivateJson").mockImplementation((path, value) => {
      if (files.some((file) => path.endsWith(file)))
        throw Object.assign(new Error("Synthetic storage failure"), { code: "ENOSPC" });
      real(path, value);
    });
    return {
      restore: (): void => {
        spy.mockRestore();
      },
    };
  }

  it("removes the new token again when the Pods cannot be written", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const storage = failWrites("github-pods.metadata.json");
    try {
      expect((await rotate(f, source)).status).toBe(503);
    } finally {
      storage.restore();
    }
    // No Pod moved, so the token the rotation stored does not stay behind.
    expect(storedConnections(f)).toEqual([source.id]);
    expect(f.pods.list(f.ownerDigest).map((pod) => pod.connection.id)).toEqual([source.id]);
    expect(startedRotations(f)).toEqual([]);
  });

  it("settles on the next listing what a failed rotation could not clean up itself", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    // Neither the Pods nor the connections can be written once the new token is stored.
    answerNewToken(f, (path) => {
      if (path === "/repos/fixture-organization/primary")
        failWrites("github-pods.metadata.json", "github-connections.metadata.json");
      return mockResponse(path);
    });
    try {
      expect((await rotate(f, source)).status).toBe(503);
    } finally {
      vi.restoreAllMocks();
    }
    // The stored new token and the record that names it are still there, and diagnosed.
    expect(storedConnections(f)).toHaveLength(2);
    expect(startedRotations(f)).toHaveLength(1);
    expect(f.diagnostic).toHaveBeenCalled();
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(storedConnections(f)).toEqual([source.id]);
    expect(startedRotations(f)).toEqual([]);
  });

  it("settles a rotation whose record survived a stop, from the Pods as they are stored", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    // A stored new token and the record that names it, as a process that died would leave them.
    const candidate = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const saved = await f.connections.custody.saveReplacement(
      WEB_URL,
      NEW_TOKEN,
      { current: () => true, correlationId: CORRELATION },
      { id: candidate, accountId: 88, addressClass: "public" },
    );
    expect(saved).toMatchObject({ status: "saved", connection: { id: candidate } });
    const admitted = [{ id: pod.id, revision: pod.revision, outcome: "pending" }];
    writeRotationRecords(f, [
      rotationRecord(f, ROTATION_KEY, source, candidate, "running", admitted),
    ]);
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    // No Pod took the new token, so it is removed and the working one stays.
    expect(storedConnections(f)).toEqual([source.id]);
    expect(startedRotations(f)).toEqual([]);
    expect(activity(f, "github.connection.activity", "delete")).toHaveLength(1);
  });

  it("leaves a rotation alone while another live process on the same state runs it", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    const candidate = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const saved = await f.connections.custody.saveReplacement(
      WEB_URL,
      NEW_TOKEN,
      { current: () => true, correlationId: CORRELATION },
      { id: candidate, accountId: 88, addressClass: "public" },
    );
    if (saved.status !== "saved") throw new Error("Could not store the fixture candidate.");
    const admitted = [{ id: pod.id, revision: pod.revision, outcome: "pending" }];
    // The process that started this test runs on: it stands for a second server on this state
    // that is still waiting on GitHub for the rotation.
    const elsewhere = rotationRecord(
      f,
      ROTATION_KEY,
      source,
      candidate,
      "running",
      admitted,
      process.ppid,
    );
    writeRotationRecords(f, [elsewhere]);
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    // Neither its record nor its token is settled under it.
    expect(startedRotations(f)).toEqual([elsewhere]);
    expect(storedConnections(f).sort()).toEqual([source.id, candidate].sort());
    // A repeat of the attempt does not go on with it here either.
    const asked = askedWithNewToken(f).length;
    expect((await rotate(restarted, source)).status).toBe(503);
    expect(askedWithNewToken(f)).toHaveLength(asked);
    expect(startedRotations(f)).toEqual([elsewhere]);
  });

  it("settles a running rotation whose process is gone", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    const candidate = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const saved = await f.connections.custody.saveReplacement(
      WEB_URL,
      NEW_TOKEN,
      { current: () => true, correlationId: CORRELATION },
      { id: candidate, accountId: 88, addressClass: "public" },
    );
    if (saved.status !== "saved") throw new Error("Could not store the fixture candidate.");
    // A process that ran and ended: its id names no live process any more.
    const gone = spawnSync(process.execPath, ["-e", ""]).pid;
    const admitted = [{ id: pod.id, revision: pod.revision, outcome: "pending" }];
    writeRotationRecords(f, [
      rotationRecord(f, ROTATION_KEY, source, candidate, "running", admitted, gone),
    ]);
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    expect(startedRotations(f)).toEqual([]);
    expect(storedConnections(f)).toEqual([source.id]);
  });

  it("keeps both tokens of an open rotation when a Pod is moved off either by hand", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    const candidate = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const saved = await f.connections.custody.saveReplacement(
      WEB_URL,
      NEW_TOKEN,
      { current: () => true, correlationId: CORRELATION },
      { id: candidate, accountId: 88, addressClass: "public" },
    );
    if (saved.status !== "saved") throw new Error("Could not store the fixture candidate.");
    const admitted = [{ id: pod.id, revision: pod.revision, outcome: "pending" }];
    writeRotationRecords(f, [
      rotationRecord(f, ROTATION_KEY, source, candidate, "paused", admitted),
    ]);
    const patch = (from: GitHubPodView, to: GitHubConnectionIdentity): Promise<RouteResult> =>
      invoke(f, {
        method: "PATCH",
        suffix: "/pods/:id",
        id: from.id,
        body: {
          expectedRevision: from.revision,
          connection: to,
          repositories: [REPOSITORY],
          defaultRepositoryId: REPOSITORY.id,
        },
      });
    const next = { id: candidate, generation: saved.connection.generation };
    const onCandidate = await patch(pod, next);
    expect(onCandidate.body).toMatchObject({ status: "saved" });
    const moved = f.pods.get(f.ownerDigest, pod.id);
    if (moved === undefined) throw new Error("Missing moved fixture Pod.");
    const target = await connection(f);
    expect((await patch(moved, target)).body).toMatchObject({ status: "saved" });
    // The rotation names both: what no Pod uses of them is its to settle, not the edit's.
    expect(f.connections.read(source)).toBeDefined();
    expect(f.connections.read(next)).toBeDefined();
  });

  it("resumes an attempt whose Pods already moved and stores no second token", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    const candidate = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const saved = await f.connections.custody.saveReplacement(
      WEB_URL,
      NEW_TOKEN,
      { current: () => true, correlationId: CORRELATION },
      { id: candidate, accountId: 88, addressClass: "public" },
    );
    if (saved.status !== "saved") throw new Error("Could not store the fixture candidate.");
    // The Pod moved, and the process stopped before the replaced token was removed.
    const moved = await invoke(f, {
      method: "PATCH",
      suffix: "/pods/:id",
      id: pod.id,
      body: {
        expectedRevision: pod.revision,
        connection: { id: candidate, generation: saved.connection.generation },
        repositories: [REPOSITORY],
        defaultRepositoryId: REPOSITORY.id,
      },
    });
    expect(moved.body).toMatchObject({ status: "saved" });
    const admitted = [{ id: pod.id, revision: pod.revision, outcome: "pending" }];
    writeRotationRecords(f, [
      rotationRecord(f, ROTATION_KEY, source, candidate, "running", admitted),
    ]);
    const asked = askedWithNewToken(f).length;
    const restarted = { ...f, pods: f.restart() };
    const resumed = await rotate(restarted, source);
    expect(resumed.body).toEqual({
      status: "finished",
      moved: 1,
      total: 1,
      unusedConnectionKept: false,
    });
    // Answered from what is stored: GitHub is not asked again and the replaced token is gone.
    expect(askedWithNewToken(f)).toHaveLength(asked);
    expect(storedConnections(f)).toEqual([candidate]);
    // The moved Pod is on record as moved, and the attempt as finished.
    expect(startedRotations(f)).toMatchObject([
      { key: ROTATION_KEY, state: "finished", pods: [{ id: pod.id, outcome: "moved" }] },
    ]);
  });

  it("clears what an older stopped attempt left before a new attempt on the connection", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    // An attempt under another key stored its token and stopped before any Pod moved.
    const stale = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const saved = await f.connections.custody.saveReplacement(
      WEB_URL,
      NEW_TOKEN,
      { current: () => true, correlationId: CORRELATION },
      { id: stale, accountId: 88, addressClass: "public" },
    );
    expect(saved).toMatchObject({ status: "saved" });
    const admitted = [{ id: pod.id, revision: pod.revision, outcome: "pending" }];
    writeRotationRecords(f, [rotationRecord(f, OTHER_KEY, source, stale, "running", admitted)]);
    const restarted = { ...f, pods: f.restart() };
    expect((await rotate(restarted, source)).body).toMatchObject({
      status: "finished",
      moved: 1,
      total: 1,
      unusedConnectionKept: false,
    });
    // One stored token is left: neither the replaced one nor the one the stopped attempt stored.
    const left = storedConnections(f);
    expect(left).toHaveLength(1);
    expect(left).not.toContain(stale);
    expect(left).not.toContain(source.id);
    // The stopped attempt's record went with its token; the new attempt's stays.
    expect(startedRotations(f).map(({ key }) => key)).toEqual([ROTATION_KEY]);
  });

  it("refuses a key that names an attempt on another connection", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const elsewhere = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const candidate = "github:88888888-aaaa-4bbb-8ccc-dddddddddddd";
    writeRotationRecords(f, [
      rotationRecord(f, ROTATION_KEY, { id: elsewhere, generation: 1 }, candidate, "finished", []),
    ]);
    const restarted = { ...f, pods: f.restart() };
    const response = await rotate(restarted, source);
    expect(response.status).toBe(409);
    expect(askedWithNewToken(f)).toEqual([]);
    expect(storedConnections(f)).toEqual([source.id]);
  });

  it("leaves a token saved under the replaced connection meanwhile, and moves no Pod", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    const reached = deferredSignal();
    const release = deferredSignal();
    answerNewToken(f, async (path) => {
      if (path === "/repos/fixture-organization/primary") {
        reached.resolve();
        await release.promise;
      }
      return mockResponse(path);
    });
    const running = rotate(f, source);
    await reached.promise;
    // While the repositories are proven, another token is saved under the same connection.
    const newer = await connection(f, source);
    expect(newer).toEqual({ id: source.id, generation: source.generation + 1 });
    release.resolve();
    const response = await running;
    expect(response.status).toBe(409);
    expect(response.body).toMatchObject({ error: { code: "GITHUB_POD_CHANGED" } });
    // The newer token is still stored, the rotation's own token is gone and the Pod did not move.
    expect(f.connections.read(newer)).toBeDefined();
    expect(storedConnections(f)).toEqual([source.id]);
    expect(f.pods.list(f.ownerDigest)).toMatchObject([
      { id: pod.id, revision: pod.revision, connection: source },
    ]);
    expect(startedRotations(f)).toEqual([]);
  });

  it("does not remove a token saved under the replaced connection when a record is settled", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    const candidate = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
    const saved = await f.connections.custody.saveReplacement(
      WEB_URL,
      NEW_TOKEN,
      { current: () => true, correlationId: CORRELATION },
      { id: candidate, accountId: 88, addressClass: "public" },
    );
    if (saved.status !== "saved") throw new Error("Could not store the fixture candidate.");
    // Another token was saved under the old id, the Pod moved, and the process stopped.
    const newer = await connection(f, source);
    const moved = await invoke(f, {
      method: "PATCH",
      suffix: "/pods/:id",
      id: pod.id,
      body: {
        expectedRevision: pod.revision,
        connection: { id: candidate, generation: saved.connection.generation },
        repositories: [REPOSITORY],
        defaultRepositoryId: REPOSITORY.id,
      },
    });
    expect(moved.body).toMatchObject({ status: "saved" });
    const admitted = [{ id: pod.id, revision: pod.revision, outcome: "pending" }];
    writeRotationRecords(f, [
      rotationRecord(f, ROTATION_KEY, source, candidate, "running", admitted),
    ]);
    const restarted = { ...f, pods: f.restart() };
    expect((await invoke(restarted, { method: "GET", suffix: "/pods" })).status).toBe(200);
    // The record owns generation 1 of that id. What is stored there now is not its to remove.
    expect(f.connections.read(newer)).toBeDefined();
    expect([...storedConnections(f)].sort((left, right) => left.localeCompare(right))).toEqual(
      [candidate, source.id].sort((left, right) => left.localeCompare(right)),
    );
  });

  it("refuses a token of another GitHub account and keeps nothing of it", async () => {
    const f = fixture();
    const source = await connection(f);
    const pod = await addPod(f, source, "First", REPOSITORY);
    // The new token reads the same repository, as a different account.
    answerNewToken(f, (path) =>
      path === "/user"
        ? Response.json({ id: 4242, login: "another-fixture-account" })
        : mockResponse(path),
    );
    const response = await rotate(f, source);
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "refused", reason: "different-account" });
    // The account is decided before any repository is asked or any Pod moved.
    expect(askedWithNewToken(f).filter((path) => path.startsWith("/repos/"))).toEqual([]);
    expect(storedConnections(f)).toEqual([source.id]);
    expect(f.pods.list(f.ownerDigest)).toEqual([pod]);
    expect(startedRotations(f)).toEqual([]);
    const [line] = activity(f, "github.pod.activity", "rotate-token");
    expect(rotationLine(line)).toMatchObject({ outcome: "refused", reason: "different-account" });
    expect(JSON.stringify(readPersistedActivityLog(f.stateDir))).not.toContain(
      "another-fixture-account",
    );
  });

  it("finishes without storing a token when no Pod uses the connection", async () => {
    const f = fixture();
    const source = await connection(f);
    expect((await rotate(f, source)).body).toEqual({
      status: "finished",
      moved: 0,
      total: 0,
      unusedConnectionKept: false,
    });
    expect(askedWithNewToken(f)).toEqual([]);
    expect(storedConnections(f)).toEqual([source.id]);
  });

  it.each([
    ["a key that is no UUID", { key: "not-a-key" }],
    ["a missing key", { key: undefined }],
    ["an unknown field", { baseUrl: WEB_URL }],
    ["a generation that is no positive integer", { generation: 0 }],
    ["a token that is no text", { token: 5 }],
    ["an empty token", { token: "" }],
  ])("refuses %s before anything is stored", async (_label, body) => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const response = await rotate(f, source, body);
    expect(response.status).toBe(400);
    expect(askedWithNewToken(f)).toEqual([]);
    expect(storedConnections(f)).toEqual([source.id]);
    // Not even the record of a started rotation was written for it.
    expect(startedRotations(f)).toEqual([]);
  });

  it("refuses a rotation without a session and one for a connection that changed", async () => {
    const f = fixture();
    const source = await connection(f);
    await addPod(f, source, "First", REPOSITORY);
    const denied = await invoke(f, {
      method: "POST",
      suffix: "/connections/:id/rotate",
      id: source.id,
      cookie: "",
      body: { generation: source.generation, token: NEW_TOKEN, key: ROTATION_KEY },
    });
    expect(denied.status).toBe(403);
    const stale = await rotate(f, source, { generation: source.generation + 1 });
    expect(stale.status).toBe(409);
    expect(stale.body).toMatchObject({ error: { code: "GITHUB_POD_CHANGED" } });
    expect(askedWithNewToken(f)).toEqual([]);
    expect(storedConnections(f)).toEqual([source.id]);
  });
});

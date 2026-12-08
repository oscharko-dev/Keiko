import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { EventEmitter, once } from "node:events";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import {
  GitHubConnectionCustodyError,
  GitHubConnectionStorageError,
} from "@oscharko-dev/keiko-connectors";
import type {
  GitHubConnectionFailureReason,
  GitHubConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  NO_LOCAL_VAULT_KEYCHAIN,
  type LocalSecretVault,
} from "@oscharko-dev/keiko-security/secret-vault";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import {
  createFakeSessionPairingPort,
  fakePairingRequestBody,
} from "../coding-app-session/_support.js";
import { createCodingAppSessionChannel } from "../coding-app-session/sessionChannel.js";
import { APP_SESSION_COOKIE_NAME, readSessionCookie } from "../coding-app-session/sessionCookie.js";
import { createSessionRegistry } from "../coding-app-session/sessionRegistry.js";
import * as connectorVault from "../connector-credential-vault.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import * as privateJson from "../private-json.js";
import { createFileServerLogSink } from "../observability/index.js";
import type { RouteContext, RouteResult } from "../routes.js";
import { githubConnectionRoutes } from "./connectionRoutes.js";
import { createGitHubConnectionRuntime, type GitHubConnectionRuntime } from "./wiring.js";

const BASE = "/api/github-connectors/connections";
const URL = "https://github.com";
const TOKEN = "synthetic-github-connection-route-secret";
const REPLACEMENT = "synthetic-github-replacement-route-secret";
const UPSTREAM_DETAIL = "private verification response detail";
const ADVISORY_HOST = "synthetic-advisory.invalid";
const ENTERPRISE_URL = "https://192.168.10.2/forge";
const CORRELATION = "github-settings-route-proof";
const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

interface RouteFixture {
  readonly stateDir: string;
  readonly cookie: string;
  readonly channel: ReturnType<typeof createCodingAppSessionChannel>;
  readonly runtime: GitHubConnectionRuntime;
  readonly restart: () => GitHubConnectionRuntime;
  readonly fetchImpl: Mock<typeof fetch>;
  readonly sink: ReturnType<typeof createFileServerLogSink>;
  readonly diagnostic: Mock<(record: ServerDiagnosticRecord) => void>;
}

interface VerificationHttpFailure {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly reason: GitHubConnectionFailureReason;
  readonly facts?: Readonly<Record<string, unknown>>;
}

interface ConnectionActivityCase {
  readonly action: "list" | "create" | "verify" | "update" | "delete";
  readonly method: string;
  readonly suffix: string;
  readonly status: number;
  readonly reason?:
    | "changed"
    | "target-refused"
    | "invalid-or-expired-token"
    | "credential-limit"
    | "storage-busy"
    | "authorization-changed";
}

function fixture(): RouteFixture {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-connections-"));
  const sink = createFileServerLogSink(stateDir, { level: "debug" });
  cleanups.push(() => {
    sink.close?.();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new Error("Could not pair fixture app session.");
  const fetchImpl = vi.fn<typeof fetch>(() =>
    Promise.resolve(Response.json({ id: 101, login: "synthetic-account" })),
  );
  const restart = (): GitHubConnectionRuntime =>
    createGitHubConnectionRuntime({
      configPath: join(stateDir, "keiko.config.json"),
      env: {},
      keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
      activityLog: sink,
      egress: () => undefined,
      fetchImpl,
    });
  const runtime = restart();
  return {
    stateDir,
    cookie: `${APP_SESSION_COOKIE_NAME}=${paired.cookieToken}`,
    channel,
    runtime,
    restart,
    fetchImpl,
    sink,
    diagnostic: vi.fn(),
  };
}

interface RouteControls {
  readonly runtime?: GitHubConnectionRuntime;
  readonly cookie?: string;
  readonly observe?: (context: RouteContext) => void;
}

function invoke(
  f: RouteFixture,
  method: string,
  suffix = "",
  body: unknown = {},
  identity?: GitHubConnectionView,
  controls: RouteControls = {},
): Promise<RouteResult> {
  const pattern = `${BASE}${suffix}`;
  const route = githubConnectionRoutes.find(
    (entry) => entry.method === method && entry.pattern === pattern,
  );
  if (route === undefined) throw new Error("Expected GitHub Settings route.");
  const req = new IncomingMessage(new Socket());
  req.complete = true;
  req.headers.cookie = controls.cookie ?? f.cookie;
  req.headers["content-type"] = "application/json";
  req.push(Buffer.from(JSON.stringify(body)));
  req.push(null);
  const ctx: RouteContext = {
    req,
    res: new ServerResponse(req),
    params: identity === undefined ? {} : { id: encodeURIComponent(identity.id) },
    url: new globalThis.URL(pattern, "http://127.0.0.1"),
    correlationId: CORRELATION,
  };
  controls.observe?.(ctx);
  return Promise.resolve(
    route.handler(ctx, {
      codingAppSessionChannel: f.channel,
      githubConnections: controls.runtime ?? f.runtime,
      diagnostics: { record: f.diagnostic },
    }),
  );
}

function readConnection(runtime: GitHubConnectionRuntime): GitHubConnectionView {
  const [stored] = runtime.custody.list();
  if (stored === undefined) throw new Error("Expected a saved GitHub connection.");
  return stored;
}

function request(
  runtime: GitHubConnectionRuntime,
  identity: GitHubConnectionView,
): ReturnType<GitHubConnectionRuntime["request"]> {
  return runtime.request(
    identity,
    {
      kind: "rest",
      path: "/repos/synthetic/resource/pulls/5",
      query: new URLSearchParams(),
      accept: "json",
    },
    { correlationId: CORRELATION, signal: new AbortController().signal, current: () => true },
  );
}

function expectClosedRefusal(
  f: RouteFixture,
  result: RouteResult,
  expected: { readonly status: "failed"; readonly reason: GitHubConnectionFailureReason },
): string {
  expect(result).toMatchObject({ status: 200, headers: { "cache-control": "no-store" } });
  expect(result.body).toEqual(expected);
  expect(f.restart().custody.list()).toEqual([]);
  f.sink.flush?.();
  const raw = readPersistedActivityLog(f.stateDir);
  const lines = persistedActivityLogLines(raw, "github.connection.activity");
  expect(lines).toHaveLength(1);
  const [line] = lines;
  if (line === undefined) throw new Error("Missing GitHub connection refusal activity");
  expect(expectActivityLogProof("github.connection.activity.body-free", line)).toMatchObject({
    action: "create",
    outcome: "refused",
    reason: expected.reason,
    correlationId: CORRELATION,
  });
  for (const secret of [TOKEN, UPSTREAM_DETAIL, ADVISORY_HOST, "secretRef"]) {
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(raw).not.toContain(secret);
  }
  return raw;
}

function expectConnectionActivity(f: RouteFixture, row: ConnectionActivityCase): void {
  f.sink.flush?.();
  const raw = readPersistedActivityLog(f.stateDir);
  const line = persistedActivityLogLines(raw, "github.connection.activity").at(-1);
  if (line === undefined) throw new Error("Missing connection activity");
  const event = expectActivityLogProof("github.connection.activity.body-free", line);
  expect(event).toMatchObject({
    op: "github.connection.activity",
    action: row.action,
    outcome: row.reason === undefined ? "completed" : "refused",
    correlationId: CORRELATION,
  });
  expect(event.reason).toBe(row.reason);
  for (const secret of [TOKEN, REPLACEMENT, UPSTREAM_DETAIL, "secretRef", URL]) {
    expect(raw).not.toContain(secret);
  }
}

function connectionActivityInput(
  row: ConnectionActivityCase,
  identity: GitHubConnectionView | undefined,
): Record<string, unknown> {
  const input: Record<string, unknown> =
    identity === undefined ? {} : { generation: identity.generation };
  if (row.action === "create" || row.action === "update") {
    input.baseUrl = row.reason === "target-refused" ? "https://127.0.0.1:1983" : URL;
    input.token = REPLACEMENT;
  }
  if (row.reason === "changed" && identity !== undefined)
    input.generation = identity.generation + 1;
  return input;
}

function injectConnectionActivityCase(f: RouteFixture, row: ConnectionActivityCase): void {
  if (row.reason === "invalid-or-expired-token") {
    f.fetchImpl.mockResolvedValueOnce(Response.json({ message: UPSTREAM_DETAIL }, { status: 401 }));
  }
  if (row.reason === "authorization-changed") {
    f.fetchImpl.mockImplementationOnce(() => {
      expect(f.channel.signOut(f.cookie.slice(APP_SESSION_COOKIE_NAME.length + 1))).toBe(true);
      return Promise.resolve(Response.json({ id: 101, login: "synthetic-account" }));
    });
  }
  if (row.reason === "credential-limit" || row.reason === "storage-busy") {
    const save = vi
      .spyOn(f.runtime.custody, "save")
      .mockRejectedValueOnce(new GitHubConnectionCustodyError(row.reason));
    cleanups.push(() => {
      save.mockRestore();
    });
  }
}

function expectConnectionDiagnostic(
  f: RouteFixture,
  action: ConnectionActivityCase["action"],
  reason: "storage-unavailable" | "internal",
  errorKind: "validation-failed" | "permission-denied" | "internal",
  operation: string,
): void {
  expect(f.diagnostic).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ correlationId: CORRELATION, operation }),
  );
  f.sink.flush?.();
  const raw = readPersistedActivityLog(f.stateDir);
  const lines = persistedActivityLogLines(raw, "github.connection.activity").filter((line) =>
    line.includes(`"action":"${action}"`),
  );
  expect(lines).toHaveLength(1);
  const [line] = lines;
  if (line === undefined) throw new Error("Missing GitHub connection diagnostic activity");
  expect(expectActivityLogProof("github.connection.activity.body-free", line)).toMatchObject({
    action,
    reason,
    errorKind,
    outcome: "refused",
    correlationId: CORRELATION,
  });
  for (const secret of [TOKEN, UPSTREAM_DETAIL, f.stateDir]) {
    expect(JSON.stringify(f.diagnostic.mock.calls)).not.toContain(secret);
    expect(raw).not.toContain(secret);
  }
}

function spyOnCustody(f: RouteFixture): Mock[] {
  const spies = [
    vi.spyOn(f.runtime.custody, "save"),
    vi.spyOn(f.runtime.custody, "verify"),
    vi.spyOn(f.runtime.custody, "remove"),
  ];
  cleanups.push(() => {
    for (const spy of spies) spy.mockRestore();
  });
  return spies;
}

function expectOneCorrelatedRefusal(
  f: RouteFixture,
  expected: { readonly action: string; readonly reason: string; readonly errorKind: string },
): void {
  f.sink.flush?.();
  const raw = readPersistedActivityLog(f.stateDir);
  const lines = persistedActivityLogLines(raw, "github.connection.activity");
  expect(lines).toHaveLength(1);
  const [line] = lines;
  if (line === undefined) throw new Error("Missing GitHub connection refusal activity");
  expect(expectActivityLogProof("github.connection.activity.body-free", line)).toMatchObject({
    ...expected,
    outcome: "refused",
    correlationId: CORRELATION,
  });
  expect(raw).not.toContain(TOKEN);
}

describe("GitHub Settings connection custody on the BFF routes", () => {
  it("reports an unexpected Settings body-read failure once with redacted correlation", async () => {
    const f = fixture();
    const result = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN }, undefined, {
      observe: ({ req }): void => {
        process.nextTick(() => {
          req.emit("error", new Error(UPSTREAM_DETAIL));
        });
      },
    });
    expect(result).toMatchObject({
      status: 500,
      headers: { "cache-control": "no-store" },
      body: { error: { code: "INTERNAL_ERROR", correlationId: CORRELATION } },
    });
    expect(JSON.stringify(result)).not.toContain(UPSTREAM_DETAIL);
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expectConnectionDiagnostic(f, "create", "internal", "internal", "github.connection.route");
  });

  it("denies Settings when authority changes at body completion without cancelling the request", async ({
    onTestFinished,
  }) => {
    const f = fixture();
    const save = vi.spyOn(f.runtime.custody, "save");
    onTestFinished(() => {
      save.mockRestore();
    });
    let rotated = false;
    const result = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN }, undefined, {
      observe: ({ req }): void => {
        req.once("end", () => {
          queueMicrotask(() => {
            rotated = f.channel.rotate(readSessionCookie(req), CORRELATION).rotated;
          });
        });
      },
    });
    expect(rotated).toBe(true);
    expect(result).toMatchObject({
      status: 403,
      body: { error: { code: "DENIED", correlationId: CORRELATION } },
    });
    expect(save).not.toHaveBeenCalled();
    expect(f.diagnostic).not.toHaveBeenCalled();
    f.sink.flush?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.connection.activity",
    );
    expect(lines).toHaveLength(1);
    const [line] = lines;
    if (line === undefined) throw new Error("Missing GitHub Settings authority refusal");
    expect(expectActivityLogProof("github.connection.activity.body-free", line)).toMatchObject({
      action: "create",
      reason: "authorization-changed",
      errorKind: "authority-denied",
      outcome: "refused",
      correlationId: CORRELATION,
    });
  });

  it("reports an unexpected Settings edit identity error once with redacted correlation", async () => {
    const f = fixture();
    const result = await invoke(f, "PATCH", "/:id", { generation: 1 }, undefined, {
      observe: ({ params }): void => {
        Object.defineProperty(params, "id", {
          get(): never {
            throw new TypeError(UPSTREAM_DETAIL);
          },
        });
      },
    });
    expect(result).toMatchObject({
      status: 500,
      body: { error: { code: "INTERNAL_ERROR", correlationId: CORRELATION } },
    });
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expectConnectionDiagnostic(f, "update", "internal", "internal", "github.connection.route");
  });

  it("reports an unexpected Settings list failure once with redacted correlation", async ({
    onTestFinished,
  }) => {
    const f = fixture();
    const list = vi.spyOn(f.runtime.custody, "list").mockImplementationOnce(() => {
      throw new TypeError(UPSTREAM_DETAIL);
    });
    onTestFinished(() => {
      list.mockRestore();
    });
    expect(await invoke(f, "GET")).toMatchObject({
      status: 500,
      body: { error: { code: "INTERNAL_ERROR", correlationId: CORRELATION } },
    });
    expectConnectionDiagnostic(f, "list", "internal", "internal", "github.connection.route");
  });

  it("reports cancellation when the request body disconnects before verification", async () => {
    const f = fixture();
    const observation: RouteControls = {
      observe: ({ req }): void => {
        process.nextTick(() => {
          req.emit("aborted");
        });
      },
    };
    const result = await invoke(
      f,
      "POST",
      "",
      { baseUrl: URL, token: TOKEN },
      undefined,
      observation,
    );
    expect(result).toMatchObject({ status: 499, body: { error: { code: "REQUEST_CANCELLED" } } });
    expect(f.fetchImpl).not.toHaveBeenCalled();
    f.sink.flush?.();
    const [line] = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.connection.activity",
    );
    if (line === undefined) throw new Error("Missing GitHub request cancellation");
    expect(expectActivityLogProof("github.connection.activity.body-free", line)).toMatchObject({
      action: "create",
      reason: "request-cancelled",
      outcome: "refused",
      correlationId: CORRELATION,
    });
  });

  it("reports a closed client request separately from revoked authorization", async () => {
    const f = fixture();
    let response: ServerResponse | undefined;
    f.fetchImpl.mockImplementationOnce(() => {
      response?.emit("close");
      return Promise.resolve(Response.json({ id: 101, login: "synthetic-account" }));
    });
    const cancelled = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN }, undefined, {
      observe: ({ res }) => {
        response = res;
      },
    });
    expect(cancelled).toMatchObject({
      status: 499,
      body: { error: { code: "REQUEST_CANCELLED" } },
    });
    f.sink.flush?.();
    const raw = readPersistedActivityLog(f.stateDir);
    const [line] = persistedActivityLogLines(raw, "github.connection.activity");
    if (line === undefined) throw new Error("Missing GitHub request cancellation");
    expect(expectActivityLogProof("github.connection.activity.body-free", line)).toMatchObject({
      action: "create",
      reason: "request-cancelled",
      outcome: "refused",
      correlationId: CORRELATION,
    });
    expect(persistedActivityLogLines(raw, "github.transport.failed")).toEqual([]);
    expect(raw).not.toContain(TOKEN);
  });

  it("diagnoses malformed retained metadata on the list route", async () => {
    const f = fixture();
    await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    readConnection(f.runtime);
    writeFileSync(join(f.stateDir, "credentials", "github-connections.metadata.json"), TOKEN);
    expect((await invoke(f, "GET")).status).toBe(503);
    expectConnectionDiagnostic(
      f,
      "list",
      "storage-unavailable",
      "validation-failed",
      "github.connection.store-read",
    );
  });

  // The retirement intent is written before the metadata it protects, so each private write is
  // refused on its own here: both are connection storage, with one correlated diagnostic.
  it.each([
    ["metadata", "github-connections.metadata.json"],
    ["retirement journal", "github-connection-retirements.json"],
  ])("diagnoses a denied %s write in a mutation", async (_store, file) => {
    const f = fixture();
    const write = privateJson.savePrivateJson;
    const save = vi.spyOn(privateJson, "savePrivateJson").mockImplementation((path, value) => {
      if (path.endsWith(file)) throw Object.assign(new Error(UPSTREAM_DETAIL), { code: "EACCES" });
      write(path, value);
    });
    try {
      expect((await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN })).status).toBe(503);
    } finally {
      save.mockRestore();
    }
    expectConnectionDiagnostic(
      f,
      "create",
      "storage-unavailable",
      "permission-denied",
      "github.connection.store-write",
    );
    expect(f.runtime.custody.list()).toEqual([]);
  });

  it("reports an unexpected route error as internal", async ({ onTestFinished }) => {
    const f = fixture();
    const save = vi
      .spyOn(f.runtime.custody, "save")
      .mockRejectedValue(new TypeError(UPSTREAM_DETAIL));
    onTestFinished(() => {
      save.mockRestore();
    });
    expect((await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN })).status).toBe(500);
    expectConnectionDiagnostic(f, "create", "internal", "internal", "github.connection.route");
  });

  it.each<ConnectionActivityCase>([
    { action: "list", method: "GET", suffix: "", status: 200 },
    { action: "create", method: "POST", suffix: "", status: 200 },
    { action: "verify", method: "POST", suffix: "/:id/verify", status: 200 },
    { action: "update", method: "PATCH", suffix: "/:id", status: 200 },
    { action: "delete", method: "DELETE", suffix: "/:id", status: 200 },
    { action: "create", method: "POST", suffix: "", status: 200, reason: "target-refused" },
    {
      action: "verify",
      method: "POST",
      suffix: "/:id/verify",
      status: 200,
      reason: "invalid-or-expired-token",
    },
    {
      action: "update",
      method: "PATCH",
      suffix: "/:id",
      status: 200,
      reason: "invalid-or-expired-token",
    },
    { action: "delete", method: "DELETE", suffix: "/:id", status: 409, reason: "changed" },
    { action: "create", method: "POST", suffix: "", status: 409, reason: "credential-limit" },
    { action: "create", method: "POST", suffix: "", status: 503, reason: "storage-busy" },
    { action: "create", method: "POST", suffix: "", status: 403, reason: "authorization-changed" },
  ])("persists correlated body-free $action activity ($status, $reason)", async (row) => {
    const f = fixture();
    if (row.suffix !== "") await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    const identity = row.suffix === "" ? undefined : readConnection(f.runtime);
    const input = connectionActivityInput(row, identity);
    injectConnectionActivityCase(f, row);
    await expect(invoke(f, row.method, row.suffix, input, identity)).resolves.toMatchObject({
      status: row.status,
    });
    expectConnectionActivity(f, row);
    if (row.reason === "target-refused") expect(f.fetchImpl).not.toHaveBeenCalled();
  });

  it("reports real connector lease contention as a busy Settings store", async ({
    onTestFinished,
  }) => {
    const f = fixture();
    const openVault = connectorVault.openConnectorCredentialVault;
    const opened: LocalSecretVault[] = [];
    const spy = vi
      .spyOn(connectorVault, "openConnectorCredentialVault")
      .mockImplementation((...args) => {
        const vault = openVault(...args);
        opened.push(vault);
        return vault;
      });
    onTestFinished(() => {
      spy.mockRestore();
    });

    await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    const release = opened[0]?.acquireLease?.("fixture-other-connector", "connector-custody");
    if (release === undefined) throw new Error("Missing fixture connector custody lease");
    try {
      await expect(
        invoke(f, "POST", "", { baseUrl: URL, token: REPLACEMENT }),
      ).resolves.toMatchObject({
        status: 503,
        body: { error: { code: "GITHUB_CONNECTIONS_BUSY" } },
      });
      expectConnectionActivity(f, {
        action: "create",
        method: "POST",
        suffix: "",
        status: 503,
        reason: "storage-busy",
      });
    } finally {
      release();
    }
    await expect(
      invoke(f, "POST", "", { baseUrl: URL, token: REPLACEMENT }),
    ).resolves.toMatchObject({
      status: 200,
      body: { status: "saved" },
    });
  });

  it("records failed secret cleanup and reclaims the retired reference on the next authorized open", async ({
    onTestFinished,
  }) => {
    const f = fixture();
    const originalOpen = connectorVault.openConnectorCredentialVault;
    const opened: LocalSecretVault[] = [];
    let refuseDelete = true;
    const spy = vi
      .spyOn(connectorVault, "openConnectorCredentialVault")
      .mockImplementation((options, domain) => {
        const vault = originalOpen(options, domain);
        opened.push(vault);
        return {
          ...vault,
          delete: (reference): void => {
            if (refuseDelete) throw Object.assign(new Error(UPSTREAM_DETAIL), { code: "EACCES" });
            vault.delete(reference);
          },
        };
      });
    onTestFinished(() => {
      spy.mockRestore();
    });
    await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    const identity = readConnection(f.runtime);
    await expect(
      invoke(
        f,
        "PATCH",
        "/:id",
        {
          baseUrl: URL,
          token: REPLACEMENT,
          generation: identity.generation,
        },
        identity,
      ),
    ).resolves.toMatchObject({ body: { status: "saved" } });
    const first = opened[0];
    if (first === undefined) throw new Error("Missing fixture vault");
    expect(first.list()).toHaveLength(2);
    refuseDelete = false;
    const metadataPath = join(f.stateDir, "credentials", "github-connections.metadata.json");
    const metadata = readFileSync(metadataPath);
    rmSync(metadataPath);
    await expect(
      invoke(f, "GET", "", {}, undefined, { runtime: f.restart() }),
    ).resolves.toMatchObject({
      status: 200,
    });
    expect(first.list()).toHaveLength(2);
    writeFileSync(metadataPath, metadata, { mode: 0o600 });
    await expect(
      invoke(f, "GET", "", {}, undefined, { runtime: f.restart() }),
    ).resolves.toMatchObject({
      status: 200,
    });
    expect(first.list()).toHaveLength(1);
    f.sink.flush?.();
    const raw = readPersistedActivityLog(f.stateDir);
    const records = persistedActivityLogLines(raw, "github.connection.activity").map((line) =>
      expectActivityLogProof("github.connection.activity.body-free", line),
    );
    expect(records).toContainEqual(
      expect.objectContaining({
        action: "cleanup",
        outcome: "refused",
        reason: "storage-unavailable",
        errorKind: "permission-denied",
        correlationId: CORRELATION,
      }),
    );
    expect(
      records.filter(({ action, reason }) => action === "cleanup" && reason === "metadata-missing"),
    ).toEqual([
      expect.objectContaining({
        outcome: "refused",
        errorKind: "read-failed",
        correlationId: CORRELATION,
      }),
    ]);
    expect(
      records.filter(({ action, outcome }) => action === "cleanup" && outcome === "completed"),
    ).toEqual([
      expect.objectContaining({
        action: "cleanup",
        outcome: "completed",
        recoveredCount: 1,
        correlationId: CORRELATION,
      }),
    ]);
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain(UPSTREAM_DETAIL);
  });

  it("reports a changed connection when rotation races a verification refusal", async () => {
    const f = fixture();
    await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    const initial = readConnection(f.runtime);
    const lifecycle = new EventEmitter();
    const entered = once(lifecycle, "verifying");
    let complete: ((response: Response) => void) | undefined;
    const upstream = new Promise<Response>((resolve) => {
      complete = resolve;
    });
    f.fetchImpl.mockImplementationOnce(() => {
      lifecycle.emit("verifying");
      return upstream;
    });
    const verifying = invoke(f, "POST", "/:id/verify", { generation: initial.generation }, initial);
    await entered;
    try {
      const replacement = await invoke(
        f,
        "PATCH",
        "/:id",
        {
          baseUrl: URL,
          token: REPLACEMENT,
          generation: initial.generation,
        },
        initial,
      );
      expect(replacement.body).toMatchObject({ status: "saved" });
    } finally {
      complete?.(new Response(null, { status: 401 }));
    }
    await expect(verifying).resolves.toMatchObject({
      status: 409,
      body: { error: { code: "GITHUB_CONNECTION_CHANGED" } },
    });
    expect(readConnection(f.runtime).generation).toBe(initial.generation + 1);
  });

  it("verifies before committing, exposes only public metadata and restores the credential after restart", async () => {
    const f = fixture();
    await expect(invoke(f, "POST", "", { baseUrl: URL, token: TOKEN })).resolves.toMatchObject({
      status: 200,
      headers: { "cache-control": "no-store" },
      body: { status: "saved" },
    });
    const connection = readConnection(f.runtime);
    const restarted = f.restart();
    const listed = await invoke(f, "GET", "", {}, undefined, { runtime: restarted });
    expect(listed.body).toEqual({ connections: [connection] });
    expect(connection).toMatchObject({
      baseUrl: URL,
      accountLogin: "synthetic-account",
      permissions: { state: "not-yet-verified" },
    });
    const disk = join(f.stateDir, "credentials", "github-connector-credentials.vault");
    expect(readFileSync(disk, "utf8")).not.toContain(TOKEN);
    expect(statSync(disk).mode & 0o077).toBe(0);
    expect(JSON.stringify(listed.body)).not.toContain(TOKEN);
    expect(JSON.stringify(listed.body)).not.toContain("secretRef");
    await expect(request(restarted, connection)).resolves.toMatchObject({ kind: "response" });
    const [verify, read] = f.fetchImpl.mock.calls;
    expect(verify?.[0]).toBe("https://api.github.com/user");
    expect(read?.[0]).toBe("https://api.github.com/repos/synthetic/resource/pulls/5");
    expect(new Headers(read?.[1]?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("revokes the old persisted generation on replacement and removal", async () => {
    const f = fixture();
    await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    const original = readConnection(f.runtime);
    const payload = { baseUrl: URL, token: REPLACEMENT, generation: original.generation };
    await expect(invoke(f, "PATCH", "/:id", payload, original)).resolves.toMatchObject({
      body: { status: "saved" },
    });
    const replacement = readConnection(f.restart());
    expect(replacement).toMatchObject({ id: original.id, generation: original.generation + 1 });
    await expect(request(f.runtime, original)).resolves.toEqual({ kind: "stale-connection" });
    await expect(
      invoke(f, "DELETE", "/:id", { generation: replacement.generation }, replacement),
    ).resolves.toMatchObject({ body: { ok: true } });
    expect(f.restart().custody.list()).toEqual([]);
    await expect(request(f.runtime, replacement)).resolves.toEqual({ kind: "stale-connection" });
    expect(f.fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([0, 1])(
    "proves no write dispatch when its authority ends at check %d",
    async (checks) => {
      const f = fixture();
      await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
      const identity = readConnection(f.runtime);
      const write = f.runtime.write;
      if (write === undefined) throw new Error("Expected the production write transport");
      const operation = {
        kind: "reply-review-comment",
        repositoryId: 8,
        number: 2,
        comment: 44,
        body: "Synthetic reply",
      } as const;
      f.fetchImpl.mockClear();
      const signal = new AbortController().signal;
      let remaining = checks;
      await expect(
        write(identity, operation, {
          correlationId: CORRELATION,
          signal,
          current: () => remaining-- > 0,
        }),
      ).resolves.toEqual({ kind: "stale-connection", notDispatched: true });
      expect(f.fetchImpl).not.toHaveBeenCalled();
      await expect(
        write(identity, operation, { correlationId: CORRELATION, signal, current: () => true }),
      ).resolves.toMatchObject({ kind: "response" });
      expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps non-dispatch evidence when write admission cannot read connection metadata", async () => {
    const f = fixture();
    await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    const identity = readConnection(f.runtime);
    const write = f.runtime.write;
    if (write === undefined) throw new Error("Expected the production write transport");
    const metadataPath = join(f.stateDir, "credentials", "github-connections.metadata.json");
    const metadata = readFileSync(metadataPath);
    f.fetchImpl.mockClear();
    writeFileSync(metadataPath, "invalid fixture", { mode: 0o600 });
    const operation = {
      kind: "reply-review-comment",
      repositoryId: 8,
      number: 2,
      comment: 44,
      body: "Synthetic reply",
    } as const;
    const context = {
      correlationId: CORRELATION,
      signal: new AbortController().signal,
      current: (): boolean => true,
    };
    try {
      const result = await write(identity, operation, context);
      expect(result).toMatchObject({
        kind: "storage-unavailable",
        notDispatched: true,
      });
      if (result.kind !== "storage-unavailable") throw new Error("Missing storage refusal");
      expect(result.error).toBeInstanceOf(GitHubConnectionStorageError);
      expect(f.fetchImpl).not.toHaveBeenCalled();
    } finally {
      writeFileSync(metadataPath, metadata, { mode: 0o600 });
    }
    await expect(write(identity, operation, context)).resolves.toMatchObject({ kind: "response" });
    expect(f.fetchImpl).toHaveBeenCalledOnce();
  });

  it.each<VerificationHttpFailure>([
    { status: 401, headers: {}, reason: "invalid-or-expired-token" },
    {
      status: 403,
      headers: { "x-github-sso": `required; url=https://${ADVISORY_HOST}/` },
      reason: "sso-authorization-required",
    },
    {
      status: 403,
      headers: { "x-accepted-github-permissions": "pull_requests=read" },
      reason: "missing-permission",
      facts: { permissions: ["pull_requests"] },
    },
    { status: 404, headers: {}, reason: "not-github-api" },
    {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1900000000" },
      reason: "primary-rate-limit",
      facts: { resetAt: 1900000000 },
    },
    {
      status: 429,
      headers: { "retry-after": "120" },
      reason: "secondary-rate-limit",
      facts: { retryAfterSeconds: 120 },
    },
    { status: 403, headers: {}, reason: "access-forbidden" },
    {
      status: 302,
      headers: { location: `https://${ADVISORY_HOST}/` },
      reason: "redirect-refused",
    },
    { status: 409, headers: {}, reason: "unreachable" },
    { status: 503, headers: {}, reason: "github-unavailable" },
    { status: 200, headers: {}, reason: "not-github-api" },
  ])(
    "returns the closed $reason result without returning upstream data or a credential",
    async ({ status, headers, reason, facts }) => {
      const f = fixture();
      f.fetchImpl.mockResolvedValueOnce(
        Response.json(
          { message: UPSTREAM_DETAIL },
          { status, headers: new Headers(Object.entries(headers)) },
        ),
      );
      const result = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
      expectClosedRefusal(f, result, { status: "failed", reason, ...facts });
      expect(f.fetchImpl).toHaveBeenCalledTimes(1);
      const [url, options] = f.fetchImpl.mock.calls[0] ?? [];
      expect(url).toBe("https://api.github.com/user");
      expect(options?.body).toBeUndefined();
      expect(new Headers(options?.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    },
  );

  it.each([
    ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls-untrusted"],
    ["ERR_TLS_CERT_ALTNAME_INVALID", "tls-untrusted"],
    ["ECONNREFUSED", "unreachable"],
  ] as const)(
    "classifies transport failure %s without exposing its details",
    async (code, reason) => {
      const f = fixture();
      const cause = Object.assign(new Error(TOKEN), { code });
      f.fetchImpl.mockRejectedValue(new TypeError(UPSTREAM_DETAIL, { cause }));
      const refused = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
      const raw = expectClosedRefusal(f, refused, { status: "failed", reason });
      const [line, ...extra] = persistedActivityLogLines(raw, "github.transport.failed");
      if (line === undefined) throw new Error("Missing GitHub transport failure activity");
      expect(extra).toHaveLength(0);
      expect(JSON.parse(line) as unknown).toMatchObject({
        phase: "verify",
        reason,
        correlationId: CORRELATION,
      });
    },
  );

  it("refuses an unsupported Enterprise Server before dispatching its token", async () => {
    const f = fixture();
    f.fetchImpl.mockResolvedValueOnce(
      Response.json({ installed_version: "3.19.99", message: UPSTREAM_DETAIL }),
    );
    const refused = await invoke(f, "POST", "", { baseUrl: ENTERPRISE_URL, token: TOKEN });
    expectClosedRefusal(f, refused, { status: "failed", reason: "unsupported-enterprise-server" });
    expect(f.fetchImpl).toHaveBeenCalledTimes(1);
    const [url, options] = f.fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe(`${ENTERPRISE_URL}/api/v3/meta`);
    expect(options?.body).toBeUndefined();
    expect(new Headers(options?.headers).has("authorization")).toBe(false);
  });

  it("records one correlated refusal for an unsupported mutation field without touching custody", async () => {
    const f = fixture();
    const spies = spyOnCustody(f);
    const result = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN, extra: true });
    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expectOneCorrelatedRefusal(f, {
      action: "create",
      reason: "invalid-request",
      errorKind: "validation-failed",
    });
  });

  it("records one correlated refusal for an invalid edit identity without touching custody", async () => {
    const f = fixture();
    await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    const identity = readConnection(f.runtime);
    f.sink.flush?.();
    const priorLines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.connection.activity",
    ).length;
    const spies = spyOnCustody(f);
    const result = await invoke(f, "DELETE", "/:id", { generation: 0 }, identity);
    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    f.sink.flush?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.connection.activity",
    );
    expect(lines).toHaveLength(priorLines + 1);
    expect(
      expectActivityLogProof("github.connection.activity.body-free", lines.at(-1) ?? ""),
    ).toMatchObject({
      action: "delete",
      outcome: "refused",
      reason: "invalid-request",
      errorKind: "validation-failed",
      correlationId: CORRELATION,
    });
  });

  it("records one correlated refusal for a request without a paired app session", async () => {
    const f = fixture();
    const spies = spyOnCustody(f);
    const result = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN }, undefined, {
      cookie: "",
    });
    expect(result).toMatchObject({ status: 403, body: { error: { code: "DENIED" } } });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(f.fetchImpl).not.toHaveBeenCalled();
    expectOneCorrelatedRefusal(f, {
      action: "create",
      reason: "authorization-changed",
      errorKind: "authority-denied",
    });
  });

  it("records one correlated refusal for a rejected JSON body", async () => {
    const f = fixture();
    const spies = spyOnCustody(f);
    const result = await invoke(f, "POST", "", []);
    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expectOneCorrelatedRefusal(f, {
      action: "create",
      reason: "invalid-request",
      errorKind: "validation-failed",
    });
  });

  it("refuses an unpaired request and persists only classified GitHub refusal facts", async () => {
    const f = fixture();
    await expect(
      invoke(f, "POST", "", { baseUrl: URL, token: TOKEN }, undefined, { cookie: "" }),
    ).resolves.toMatchObject({ status: 403 });
    expect(f.fetchImpl).not.toHaveBeenCalled();
    f.fetchImpl.mockResolvedValueOnce(
      Response.json(
        { message: TOKEN },
        { status: 403, headers: { "x-accepted-github-permissions": "pull_requests=read" } },
      ),
    );
    const refused = await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
    expect(refused.body).toEqual({
      status: "failed",
      reason: "credential-reflected",
    });
    expect(f.runtime.custody.list()).toEqual([]);
    f.sink.flush?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(f.stateDir),
      "github.connection.activity",
    );
    expect(lines).toHaveLength(2);
    const classified = lines.at(-1);
    for (const line of classified === undefined ? [] : [classified]) {
      expect(expectActivityLogProof("github.connection.activity.body-free", line)).toMatchObject({
        action: "create",
        outcome: "refused",
        reason: "credential-reflected",
        correlationId: CORRELATION,
      });
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain(URL);
    }
  });
});

it("allows a new GitHub connection after metadata loss and preserves the earlier token", async () => {
  const f = fixture();
  await invoke(f, "POST", "", { baseUrl: URL, token: TOKEN });
  const identity = readConnection(f.runtime);
  const metadataPath = join(f.stateDir, "credentials", "github-connections.metadata.json");
  const metadata = readFileSync(metadataPath);
  rmSync(metadataPath);
  const runtime = f.restart();

  await expect(
    invoke(f, "POST", "", { baseUrl: URL, token: REPLACEMENT }, undefined, { runtime }),
  ).resolves.toMatchObject({ status: 200, body: { status: "saved" } });
  expect(readConnection(runtime).id).not.toBe(identity.id);
  f.sink.flush?.();
  const raw = readPersistedActivityLog(f.stateDir);
  const cleanupRecords = persistedActivityLogLines(raw, "github.connection.activity")
    .map((line) => expectActivityLogProof("github.connection.activity.body-free", line))
    .filter(({ action }) => action === "cleanup");
  expect(cleanupRecords).toEqual([]);
  expect(raw).not.toContain(TOKEN);
  expect(raw).not.toContain(REPLACEMENT);
  expect(raw).not.toContain(metadataPath);

  writeFileSync(metadataPath, metadata, { mode: 0o600 });
  await expect(
    invoke(f, "POST", "/:id/verify", { generation: identity.generation }, identity, { runtime }),
  ).resolves.toMatchObject({ body: { status: "saved", connection: { id: identity.id } } });
});

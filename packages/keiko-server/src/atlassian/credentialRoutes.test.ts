import { createPairedBrowserFixture } from "../test-support/paired-browser.js";
import type {
  JiraChatToolAuthoritySubject,
  ChatToolReadGrant,
  KnowledgeCapsuleId,
} from "@oscharko-dev/keiko-contracts";
import { standardPodModelUsePolicy } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-model-use-policy";
import { createCapsule, listCapsules } from "@oscharko-dev/keiko-local-knowledge";
import { openKnowledgeStoreForDeps } from "../local-knowledge-store-open.js";
import {
  AtlassianActionApprovalRegistry,
  ATLASSIAN_ACTION_APPROVAL_TTL_MS,
} from "./actionApprovals.js";
import {
  EditorAgentAuthorityRegistry,
  type ChatToolAuthorityResolution,
} from "../editor/agentAuthorityRegistry.js";
import { chatAuthorityFixture } from "../editor/chatAuthority.test-support.js";
// Issue #2241 — /api/atlassian-connectors/credentials/* route integration tests. The createUiServer
// fixture mirrors command-runner-routes.test.ts so the CSRF guard, JSON content-type gate,
// host-check, correlation-id plumbing, and top-level catch all run live. Custody is REAL (the
// keiko-security vault on the env-key tier plus the private metadata store, both in a fresh temp
// config dir) so the ciphertext-on-disk and write-only acceptance criteria are proven at the route
// boundary; only the outbound transport is faked. Secrets are synthetic, assembled at runtime.

import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import { randomBytes, randomUUID } from "node:crypto";
import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import type { Chat } from "../store/index.js";
import { jiraChatActorDigest } from "./jiraPodAccess.js";
import { isCurrentJiraChatReadGrant } from "./jiraChatAuthority.js";
import { invalidateJiraPodChats } from "./jiraPodLifecycle.js";
import { runSerializedChatTurn } from "../chat-turn-serializer.js";
import {
  createFileServerLogSink,
  createServerLogger,
  setServerLogger,
} from "../observability/index.js";
import { resetServerLogger } from "../../../../tests/support/activity-log-test-support.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo, Socket } from "node:net";
import { request as httpRequest, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AtlassianCredentialCustodyError,
  createAtlassianCredentialCustody,
  type AtlassianCredentialCustody,
  type AtlassianCredentialMetadata,
  type AtlassianHttpBodyPort,
  type AtlassianHttpBodyResult,
  type AtlassianHttpPort,
  type AtlassianHttpRequest,
  type AtlassianHttpBodyRequest,
  type AtlassianHttpResult,
} from "@oscharko-dev/keiko-connectors";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { buildCspHeader } from "../csp.js";
import { buildRedactor, createInMemoryUiStore, type UiHandlerDeps } from "../index.js";
import { createRunRegistry } from "../runs.js";
import { createUiServer, UI_HOST } from "../server.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import type { ServerLogEvent, ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { mockRequest, mockResponse } from "../_support.js";
import type { RouteContext } from "../routes.js";
import {
  atlassianCredentialMetadataPath,
  createAtlassianCredentialMetadataStore,
} from "./credentialMetadataStore.js";
import { buildAtlassianConnectorCredentialDeps } from "./wiring.js";
import {
  handleCreateAtlassianConnectorCredential,
  type AtlassianConnectorCredentialDeps,
} from "./credentialRoutes.js";

const SYNTHETIC_TOKEN = ["ATATT", "route", "test", "9876543210", "zyxwvutsrq", "KLMNOPQRST"].join(
  "",
);
const SYNTHETIC_EMAIL = ["routes-tester", "@", "example", ".", "com"].join("");

let server: Server;
let staticRoot: string;
let configDir: string;
let configPath: string;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
let diagnostics: ServerDiagnosticRecord[];
let wiring: AtlassianConnectorCredentialDeps;
let fixtureStore: ReturnType<typeof createInMemoryUiStore>;
let fakePortResult: AtlassianHttpResult;
let fakePortRequests: (AtlassianHttpRequest | AtlassianHttpBodyRequest)[];

function vaultEnv(): Record<string, string> {
  return { KEIKO_ATLASSIAN_CONNECTOR_CREDENTIALS_KEY: randomBytes(32).toString("base64") };
}

function fakeHttpPortFactory(): (metadata: AtlassianCredentialMetadata) => AtlassianHttpPort {
  return (): AtlassianHttpPort =>
    (request: AtlassianHttpRequest): Promise<AtlassianHttpResult> => {
      fakePortRequests.push(request);
      return Promise.resolve(fakePortResult);
    };
}

function fakeHttpBodyPortFactory(): (
  metadata: AtlassianCredentialMetadata,
) => AtlassianHttpBodyPort {
  return () => (request) => {
    fakePortRequests.push(request);
    if (fakePortResult.kind !== "response") return Promise.resolve(fakePortResult);
    const bodyText = JSON.stringify({ accountId: "synthetic-id", active: true });
    return Promise.resolve({
      ...fakePortResult,
      bodyText,
      bodyBytes: Buffer.byteLength(bodyText),
      truncated: false,
    });
  };
}

// What a 401 that Jira itself authored carries (observed on Data Center 10.3, ADR-0128).
const JIRA_401_HEADERS = { "X-AREQUESTID": "synthetic-request", "X-AUSERNAME": "anonymous" };
function baseDeps(atlassian: AtlassianConnectorCredentialDeps | undefined): UiHandlerDeps {
  return {
    serverPrincipal: () => activePrincipal,
    agentAuthorityRegistry: fixtureAuthorityRegistry,
    atlassianActionApprovalRegistry: fixtureApprovalRegistry,
    codingAppSessionChannel: browser.channel,
    config: undefined,
    configPresent: false,
    evidenceStore: {
      put: (): string => "",
      list: (): readonly string[] => [],
      get: (): string | undefined => undefined,
      delete: (): void => undefined,
    },
    env: {},
    redactor: buildRedactor({}),
    diagnostics: {
      record: (record): void => {
        diagnostics.push(record);
      },
    },
    registry: createRunRegistry(),
    modelPortFactory: (): undefined => undefined,
    store: fixtureStore,
    ...(atlassian === undefined ? {} : { atlassianConnectorCredentials: atlassian }),
  };
}

let activePrincipal = "synthetic-operator";
let fixtureAuthorityRegistry: EditorAgentAuthorityRegistry;
let fixtureApprovalRegistry: AtlassianActionApprovalRegistry;

// These response-observation cases use a fake transport, not DNS. Arrange the private
// server-owned binding independently; the real admission/DNS path has its own integration suite.
function bindSyntheticTarget(metadata: AtlassianCredentialMetadata): void {
  expect(
    createAtlassianCredentialMetadataStore({ configPath }).bindTargetAdmission(metadata, {
      baseUrl: metadata.baseUrl,
      addressClass: "public",
    }),
  ).toBeDefined();
}

function livePodCreateInput(): Record<string, unknown> {
  return {
    provider: "jira",
    displayName: "Live Jira",
    baseUrl: "https://jira.example.invalid/context",
    authScheme: "bearer-pat",
    deployment: "data-center",
    apiToken: SYNTHETIC_TOKEN,
    livePodCreationRequestId: "6d3eb557-e77f-4215-a806-af1826230b18",
  };
}

function jiraProbeResponse(
  request: AtlassianHttpBodyRequest,
  status = 200,
): AtlassianHttpBodyResult {
  const bodyText = JSON.stringify(
    request.url.endsWith("/serverInfo")
      ? { version: "10.3.26", versionNumbers: [10, 3, 26], deploymentType: "Server" }
      : { name: "synthetic-user", key: "synthetic-key", active: true },
  );
  return {
    kind: "response",
    status,
    // A 401 that Jira itself authored: the only kind that rejects a token.
    ...(status === 401 ? { authenticationFailure: "jira" as const } : {}),
    bodyText,
    bodyBytes: Buffer.byteLength(bodyText),
    truncated: false,
  };
}

function verifyCredentialRequest(authRef: string): Promise<Response> {
  return browser.fetch(
    `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(authRef)}/verify`,
    { method: "POST", headers: csrfHeaders(), body: "{}" },
  );
}

function probeSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve = (): void => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function readVerificationEvidence(
  sink: ReturnType<typeof createFileServerLogSink>,
): readonly Record<string, unknown>[] {
  sink.close?.();
  return persistedActivityLogLines(
    readPersistedActivityLog(configDir),
    "atlassian.connection.checked",
  ).map((line) => expectActivityLogProof("atlassian.connection.checked.line", line));
}

async function listen(srv: Server): Promise<number> {
  await new Promise<void>((resolve) => srv.listen(0, UI_HOST, resolve));
  return (srv.address() as AddressInfo).port;
}

async function closeServer(srv: Server = server): Promise<void> {
  await new Promise<void>((resolve) => {
    srv.close(() => {
      resolve();
    });
  });
}

async function buildServer(handlerDeps: UiHandlerDeps): Promise<{ server: Server; port: number }> {
  const probe = createUiServer({ staticRoot, csp: buildCspHeader([]), port: 0, handlerDeps });
  const chosenPort = await listen(probe);
  await closeServer(probe);
  const next = createUiServer({
    staticRoot,
    csp: buildCspHeader([]),
    port: chosenPort,
    handlerDeps,
  });
  await new Promise<void>((resolve) => next.listen(chosenPort, UI_HOST, resolve));
  return { server: next, port: chosenPort };
}

async function rebuild(atlassian: AtlassianConnectorCredentialDeps | undefined): Promise<void> {
  await closeServer();
  const built = await buildServer(baseDeps(atlassian));
  server = built.server;
  port = built.port;
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function csrfHeaders(): Record<string, string> {
  return { "Content-Type": "application/json", "X-Keiko-CSRF": "1" };
}

function createBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    provider: "jira",
    displayName: "Team Jira",
    baseUrl: "https://acme.example",
    authScheme: "basic-api-token",
    accountEmail: SYNTHETIC_EMAIL,
    apiToken: SYNTHETIC_TOKEN,
    ...overrides,
  });
}

function inMemoryCreateContext(): RouteContext {
  const path = "/api/atlassian-connectors/credentials";
  return {
    req: mockRequest({ method: "POST", url: path, headers: csrfHeaders(), body: createBody() }),
    res: mockResponse().res,
    params: {},
    url: new URL(`http://${UI_HOST}${path}`),
    correlationId: "credential-route-test",
  };
}

async function createCredential(): Promise<AtlassianCredentialMetadata> {
  const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
    method: "POST",
    headers: csrfHeaders(),
    body: createBody(),
  });
  expect(res.status).toBe(200);
  return (await res.json()) as AtlassianCredentialMetadata;
}

function expectNoSecretBytes(text: string): void {
  expect(text).not.toContain(SYNTHETIC_TOKEN);
  expect(text).not.toContain(SYNTHETIC_EMAIL);
}

beforeEach(async () => {
  browser = createPairedBrowserFixture();
  fixtureStore = createInMemoryUiStore();
  fixtureAuthorityRegistry = new EditorAgentAuthorityRegistry();
  fixtureApprovalRegistry = new AtlassianActionApprovalRegistry();
  activePrincipal = "synthetic-operator";
  // realpath: on macOS tmpdir() lives under the /var -> /private/var symlink, which the vault and
  // private-JSON writers' symlink-refusing path checks correctly reject.
  const realTmp = realpathSync(tmpdir());
  staticRoot = await mkdtemp(join(realTmp, "keiko-atl-routes-static-"));
  configDir = await mkdtemp(join(realTmp, "keiko-atl-routes-config-"));
  configPath = join(configDir, "keiko.config.json");
  diagnostics = [];
  fakePortRequests = [];
  fakePortResult = { kind: "response", status: 200 };
  const built = buildAtlassianConnectorCredentialDeps({
    onLivePodInvalidated: (podId, generation, correlationId) => {
      invalidateJiraPodChats(fixtureStore, podId, generation, correlationId, {
        agentAuthorityRegistry: fixtureAuthorityRegistry,
        atlassianActionApprovalRegistry: fixtureApprovalRegistry,
      });
    },
    configPath,
    env: vaultEnv(),
    egress: () => undefined,
  });
  wiring = {
    custody: built.custody,
    httpPortFactory: fakeHttpPortFactory(),
    httpBodyPortFactory: fakeHttpBodyPortFactory(),
  };
  const listening = await buildServer(baseDeps(wiring));
  server = listening.server;
  port = listening.port;
});

afterEach(async () => {
  await closeServer();
  resetServerLogger();
  fixtureStore.close();
  await rm(staticRoot, { recursive: true, force: true });
  await rm(configDir, { recursive: true, force: true });
});

describe("POST /api/atlassian-connectors/credentials", () => {
  it("creates a credential and answers authRef + metadata, never the secret", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: createBody(),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expectNoSecretBytes(text);
    const metadata = JSON.parse(text) as AtlassianCredentialMetadata;
    expect(metadata.authRef.startsWith("atlassian-cred:")).toBe(true);
    expect(metadata.provider).toBe("jira");
    expect(metadata.displayName).toBe("Team Jira");
    expect(metadata.baseUrl).toBe("https://acme.example");
    expect(metadata.authScheme).toBe("basic-api-token");
    expect(Object.keys(metadata).sort()).toEqual([
      "authRef",
      "authScheme",
      "baseUrl",
      "createdAt",
      "displayName",
      "provider",
      "schemaVersion",
    ]);
  });

  it("persists no token or email plaintext anywhere in the custody directory", async () => {
    await createCredential();
    const credentialsDir = join(configDir, "credentials");
    const files = await readdir(credentialsDir);
    expect(files).toContain("atlassian-connector-credentials.vault");
    expect(files).toContain("atlassian-connector-credentials.metadata.json");
    // Recursive: the vault keeps its write-guard directory beside the sealed files.
    const entries = await readdir(credentialsDir, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const bytes = await readFile(join(entry.parentPath, entry.name), "utf8");
      expectNoSecretBytes(bytes);
    }
  });

  it("rejects invalid input with 400 and never echoes submitted values", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: createBody({ baseUrl: `https://user:${SYNTHETIC_TOKEN}@acme.example` }),
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expectNoSecretBytes(text);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("VALIDATION_FAILED");
  });

  it("rejects the declared-but-unimplemented bearer-pat scheme", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: createBody({ authScheme: "bearer-pat" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("AUTH_SCHEME_UNSUPPORTED");
  });

  it("rejects a non-JSON body shape with 400", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify(["not", "an", "object"]),
    });
    expect(res.status).toBe(400);
  });

  it("caps the request body at 413", async () => {
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({ filler: "x".repeat(20_000) }),
    });
    expect(res.status).toBe(413);
  });

  it("rejects without the CSRF header and without JSON content type", async () => {
    const noCsrf = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: createBody(),
    });
    expect(noCsrf.status).toBe(403);
    const noJson = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: { "Content-Type": "text/plain", "X-Keiko-CSRF": "1" },
      body: createBody(),
    });
    expect(noJson.status).toBe(415);
  });

  const privateInputGuardCases: readonly {
    readonly name: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly status: number;
  }[] = [
    { name: "missing CSRF", headers: { "Content-Type": "application/json" }, status: 403 },
    {
      name: "non-JSON content",
      headers: { "Content-Type": "text/plain", "X-Keiko-CSRF": "1" },
      status: 415,
    },
    {
      name: "cross-origin submission",
      headers: {
        "Content-Type": "application/json",
        "X-Keiko-CSRF": "1",
        Origin: "https://foreign.example.invalid",
      },
      status: 403,
    },
  ];
  it.each(privateInputGuardCases)(
    "protects private Jira input from $name before accessing a held request",
    async ({ headers, status }) => {
      const privateValue = "synthetic-protected-route-value";
      const response = await browser.fetch(
        `${baseUrl()}/api/atlassian-connectors/human-inputs/jhi_${"a".repeat(64)}`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            expectedRevision: "7765d9e4-fc9a-46d5-aea4-24880fec5e1e",
            values: { password: privateValue },
          }),
        },
      );
      expect(response.status).toBe(status);
      expect(await response.text()).not.toContain(privateValue);
    },
  );

  // KEIKO-0826: the domain layer caps stored credentials at
  // ATLASSIAN_CREDENTIAL_CUSTODY_MAX_ENTRIES and throws credential-limit-exceeded once the cap is
  // reached. The BFF must surface that as 429 (Too Many Requests) with a typed error code, not
  // rethrow into the opaque-500 top-level catch — a 500 would misdiagnose a benign capacity
  // ceiling as a server fault. Uses a stub custody instead of filling 64 real vault entries.
  it("answers 429 CREDENTIAL_LIMIT_EXCEEDED when custody has hit the storage cap", async () => {
    const stubCustody: AtlassianCredentialCustody = {
      updateLivePod: (): never => {
        throw new Error("Unexpected Live Pod update");
      },
      beginVerification: (): undefined => undefined,
      finishVerification: (): boolean => false,
      releaseVerification: (): boolean => false,
      releaseInterruptedVerifications: (): readonly string[] => [],
      observeAuthenticationFailure: (): boolean => false,
      create: (): never => {
        throw new AtlassianCredentialCustodyError("credential-limit-exceeded");
      },
      getMetadata: (): undefined => undefined,
      list: (): readonly AtlassianCredentialMetadata[] => [],
      delete: (): boolean => false,
    };
    const stubHttpPort: AtlassianHttpPort = (): Promise<AtlassianHttpResult> =>
      Promise.resolve({ kind: "response", status: 200 });
    // The body-carrying port returns AtlassianHttpBodyResult, which extends the response shape
    // with bodyText/bodyBytes/truncated — the create() flow never reaches this stub (custody
    // rejects at the cap first), so the values are inert placeholders that keep the type honest.
    const stubHttpBodyPort: AtlassianHttpBodyPort = (): Promise<AtlassianHttpBodyResult> =>
      Promise.resolve({
        kind: "response",
        status: 200,
        bodyText: "",
        bodyBytes: 0,
        truncated: false,
      });
    // KEIKO-0826 follow-up: assert the typed 4xx also emits a body-free activity-log line so a
    // support bundle can reconstruct why the request was rejected. Codex flagged that the
    // original KEIKO-0826 fix mapped the code but did NOT log — the analyzer saw an opaque 429
    // indistinguishable from any other client-visible failure.
    const activityEvents: ServerLogEvent[] = [];
    const activityLog: ServerLogSink = {
      write: (event) => activityEvents.push(event),
    };
    await rebuild({
      custody: stubCustody,
      httpPortFactory: (): AtlassianHttpPort => stubHttpPort,
      httpBodyPortFactory: (): AtlassianHttpBodyPort => stubHttpBodyPort,
      activityLog,
    });
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: createBody(),
    });
    expect(res.status).toBe(429);
    const text = await res.text();
    expectNoSecretBytes(text);
    const body = JSON.parse(text) as { error: { code: string } };
    expect(body.error.code).toBe("CREDENTIAL_LIMIT_EXCEEDED");
    // Activity log emits a closed envelope kind plus governed reason and status; body-free.
    const rejection = activityEvents.find((e) => e.op === "atlassian.credential.rejected");
    expect(rejection).toBeDefined();
    expect(rejection?.category).toBe("security");
    expect(rejection?.errorKind).toBe("rate-limited");
    expect(rejection?.status).toBe(429);
    expect(rejection?.extra).toEqual({
      completeness: "complete",
      loss: "none",
      reason: "credential-limit-exceeded",
    });
    // Nothing about the request body — mirror the response-body no-secret check on the sink.
    expectNoSecretBytes(JSON.stringify(activityEvents));
  });

  // Registry-linked executable proof (#3532): the SAME body-free rejection event above, read back
  // through the real formatter/registry path rather than only asserted field-by-field, so the
  // `atlassian.credential.rejected.reason` proof id resolves against a production-computed event —
  // never a hand-built one (this task's rule 1).
  it.each([
    { code: "credential-limit-exceeded", status: 429, errorKind: "rate-limited" },
    { code: "creation-conflict", status: 409, errorKind: "validation-failed" },
    { code: "credential-changed", status: 409, errorKind: "validation-failed" },
  ] as const)("persists the registered credential rejection: $code", async (failure) => {
    const stubCustody: AtlassianCredentialCustody = {
      updateLivePod: (): never => {
        throw new Error("Unexpected Live Pod update");
      },
      beginVerification: (): undefined => undefined,
      finishVerification: (): boolean => false,
      releaseVerification: (): boolean => false,
      releaseInterruptedVerifications: (): readonly string[] => [],
      observeAuthenticationFailure: (): boolean => false,
      create: (): never => {
        throw new AtlassianCredentialCustodyError(failure.code);
      },
      getMetadata: (): undefined => undefined,
      list: (): readonly AtlassianCredentialMetadata[] => [],
      delete: (): boolean => false,
    };
    const stubHttpPort: AtlassianHttpPort = (): Promise<AtlassianHttpResult> =>
      Promise.resolve({ kind: "response", status: 200 });
    const stubHttpBodyPort: AtlassianHttpBodyPort = (): Promise<AtlassianHttpBodyResult> =>
      Promise.resolve({
        kind: "response",
        status: 200,
        bodyText: "",
        bodyBytes: 0,
        truncated: false,
      });
    const activityEvents: ServerLogEvent[] = [];
    const activityLog: ServerLogSink = {
      write: (event) => activityEvents.push(event),
    };
    await rebuild({
      custody: stubCustody,
      httpPortFactory: (): AtlassianHttpPort => stubHttpPort,
      httpBodyPortFactory: (): AtlassianHttpBodyPort => stubHttpBodyPort,
      activityLog,
    });

    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: createBody(),
    });
    expect(res.status).toBe(failure.status);

    const rejection = activityEvents.find((e) => e.op === "atlassian.credential.rejected");
    if (rejection === undefined) throw new Error("expected a rejection event");
    const line = formatActivityLogProofLine(rejection);
    const persisted = expectActivityLogProof("atlassian.credential.rejected.reason", line);
    expect(persisted).toMatchObject({
      category: "security",
      errorKind: failure.errorKind,
      status: failure.status,
      reason: failure.code,
    });
  });

  it("answers 503 when custody is not configured", async () => {
    await rebuild(undefined);
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: createBody(),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("ATLASSIAN_CONNECTORS_UNAVAILABLE");
  });
});

describe("Atlassian credential route in-memory failure handling", () => {
  it("preserves the typed 429 when activity logging fails", async (): Promise<void> => {
    const custody: AtlassianCredentialCustody = {
      updateLivePod: (): never => {
        throw new Error("Unexpected Live Pod update");
      },
      beginVerification: (): undefined => undefined,
      finishVerification: (): boolean => false,
      releaseVerification: (): boolean => false,
      releaseInterruptedVerifications: (): readonly string[] => [],
      observeAuthenticationFailure: (): boolean => false,
      create: (): never => {
        throw new AtlassianCredentialCustodyError("credential-limit-exceeded");
      },
      getMetadata: (): undefined => undefined,
      list: (): readonly AtlassianCredentialMetadata[] => [],
      delete: (): boolean => false,
    };
    const diagnosticRecords: ServerDiagnosticRecord[] = [];
    const connectorDeps: AtlassianConnectorCredentialDeps = {
      custody,
      httpPortFactory: (): AtlassianHttpPort => () =>
        Promise.resolve({ kind: "response", status: 200 }),
      httpBodyPortFactory: (): AtlassianHttpBodyPort => () =>
        Promise.resolve({
          kind: "response",
          status: 200,
          bodyText: "",
          bodyBytes: 0,
          truncated: false,
        }),
      activityLog: {
        write: (): never => {
          throw new Error("activity sink unavailable");
        },
      },
      diagnostics: {
        record: (record): void => {
          diagnosticRecords.push(record);
        },
      },
    };
    const result = await handleCreateAtlassianConnectorCredential(
      inMemoryCreateContext(),
      baseDeps(connectorDeps),
    );
    expect(result).toMatchObject({
      status: 429,
      body: { error: { code: "CREDENTIAL_LIMIT_EXCEEDED" } },
    });
    expect(diagnosticRecords).toMatchObject([
      {
        operation: "atlassian.credential.rejected",
        message: "atlassian-credential-rejection-activity-log-failed",
      },
    ]);
    expectNoSecretBytes(JSON.stringify({ result, diagnosticRecords }));
  });
});

describe("GET /api/atlassian-connectors/credentials", () => {
  it("lists metadata only", async () => {
    const created = await createCredential();
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`);
    expect(res.status).toBe(200);
    const text = await res.text();
    expectNoSecretBytes(text);
    const body = JSON.parse(text) as { credentials: AtlassianCredentialMetadata[] };
    expect(body.credentials).toHaveLength(1);
    expect(body.credentials[0]?.authRef).toBe(created.authRef);
  });
});

describe("DELETE /api/atlassian-connectors/credentials/:authRef", () => {
  it("removes ciphertext and metadata and invalidates the authRef", async () => {
    const created = await createCredential();
    const res = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}`,
      { method: "DELETE", headers: csrfHeaders() },
    );
    expect(res.status).toBe(200);
    const list = (await (
      await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`)
    ).json()) as { credentials: unknown[] };
    expect(list.credentials).toHaveLength(0);
    // Verify against the deleted ref fails closed with a content-free 404.
    const verify = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}/verify`,
      { method: "POST", headers: csrfHeaders(), body: "{}" },
    );
    expect(verify.status).toBe(404);
    expectNoSecretBytes(await verify.text());
    // Second delete: the ref no longer resolves.
    const again = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}`,
      { method: "DELETE", headers: csrfHeaders() },
    );
    expect(again.status).toBe(404);
  });

  it("answers 404 for malformed and unknown refs (no oracle)", async () => {
    const malformed = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/not-a-ref`,
      {
        method: "DELETE",
        headers: csrfHeaders(),
      },
    );
    expect(malformed.status).toBe(404);
    const unknown = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(
        `atlassian-cred:${"D".repeat(22)}`,
      )}`,
      { method: "DELETE", headers: csrfHeaders() },
    );
    expect(unknown.status).toBe(404);
  });
});

describe("POST /api/atlassian-connectors/credentials/:authRef/verify", () => {
  it.each([
    [{ kind: "response", status: 200 } satisfies AtlassianHttpResult, "ok"],
    [{ kind: "response", status: 401 } satisfies AtlassianHttpResult, "auth-failed"],
    [{ kind: "response", status: 403 } satisfies AtlassianHttpResult, "forbidden"],
    [{ kind: "response", status: 302 } satisfies AtlassianHttpResult, "redirect-refused"],
    [{ kind: "timeout" } satisfies AtlassianHttpResult, "timeout"],
    [{ kind: "network-error" } satisfies AtlassianHttpResult, "unreachable"],
  ])("maps the transport outcome %o to %s", async (portResult, expected) => {
    const created = await createCredential();
    fakePortResult = portResult;
    const res = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}/verify`,
      { method: "POST", headers: csrfHeaders(), body: "{}" },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expectNoSecretBytes(text);
    const body = JSON.parse(text) as { authRef: string; status: string };
    expect(body).toEqual({ authRef: created.authRef, status: expected });
  });

  it("contacts ONLY the configured base URL, exactly once, with the D3 timeout", async () => {
    const created = await createCredential();
    await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}/verify`,
      { method: "POST", headers: csrfHeaders(), body: "{}" },
    );
    expect(fakePortRequests).toHaveLength(1);
    expect(fakePortRequests[0]?.url).toBe("https://acme.example/rest/api/3/myself");
    expect(fakePortRequests[0]?.timeoutMs).toBe(30_000);
  });

  it("answers 404 for malformed and unknown refs without contacting the port", async () => {
    const malformed = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/junk/verify`,
      {
        method: "POST",
        headers: csrfHeaders(),
        body: "{}",
      },
    );
    expect(malformed.status).toBe(404);
    expect(fakePortRequests).toHaveLength(0);
  });
});

describe("redaction under failure", () => {
  it("answers an opaque, correlation-keyed 500 on a vault failure and never leaks the token", async () => {
    const failing = createAtlassianCredentialCustody({
      vault: {
        get: (): string | undefined => undefined,
        set: (): void => {
          throw new Error("vault store corrupted");
        },
        delete: (): void => undefined,
      },
      metadataStore: {
        insert: (): void => undefined,
        get: (): undefined => undefined,
        list: (): readonly AtlassianCredentialMetadata[] => [],
        delete: (): boolean => false,
      },
    });
    await rebuild({
      custody: failing.custody,
      httpPortFactory: fakeHttpPortFactory(),
      httpBodyPortFactory: wiring.httpBodyPortFactory,
    });
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: createBody(),
    });
    expect(res.status).toBe(500);
    const text = await res.text();
    expectNoSecretBytes(text);
    const body = JSON.parse(text) as { error: { code: string; correlationId?: string } };
    expect(body.error.code).toBe("INTERNAL");
    expect(typeof body.error.correlationId).toBe("string");
    expect(res.headers.get("x-keiko-correlation-id")).toBe(body.error.correlationId);
    // The operator diagnostic is correlation-keyed and carries no secret bytes.
    const record = diagnostics.find((entry) => entry.correlationId === body.error.correlationId);
    expect(record).toBeDefined();
    expect(record?.source).toBe("server.top-level-catch");
    expectNoSecretBytes(JSON.stringify(diagnostics));
  });

  it("fails closed (opaque 500, diagnostic, no secret bytes) when the metadata store is corrupted", async () => {
    await createCredential();
    await writeFile(atlassianCredentialMetadataPath(configPath), "{corrupted", "utf8");
    const res = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`);
    expect(res.status).toBe(500);
    const text = await res.text();
    expectNoSecretBytes(text);
    expect((JSON.parse(text) as { error: { code: string } }).error.code).toBe("INTERNAL");
    expect(diagnostics.length).toBeGreaterThan(0);
    expectNoSecretBytes(JSON.stringify(diagnostics));
  });
});

describe("end-to-end verify through the gateway transport adapter", () => {
  it("records a failed verification only as a probe through the real credential transport", async () => {
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    try {
      const real = buildAtlassianConnectorCredentialDeps({
        configPath,
        env: vaultEnv(),
        egress: () => undefined,
        activityLog: sink,
        fetchImpl: (): Promise<Response> =>
          Promise.resolve(new Response("{}", { status: 401, headers: JIRA_401_HEADERS })),
      });
      await rebuild(real);
      const created = real.custody.create(
        livePodCreateInput(),
        jiraChatActorDigest(baseDeps(real)),
      );
      bindSyntheticTarget(created);
      expect(await (await verifyCredentialRequest(created.authRef)).json()).toMatchObject({
        status: "auth-failed",
      });
      const lines = persistedActivityLogLines(
        readPersistedActivityLog(configDir),
        "atlassian.connection.checked",
      );
      expect(lines).toHaveLength(1);
      expect(
        expectActivityLogProof("atlassian.connection.checked.line", lines[0] ?? ""),
      ).toMatchObject({
        action: "verify",
        outcome: "auth-failed",
        verificationState: "applied",
      });
      expect(real.custody.getMetadata(created.authRef)).toMatchObject({
        generation: 2,
        livePod: { verificationStatus: "auth-failed", verificationInProgress: false },
      });
      expectNoSecretBytes(lines.join("\n"));
    } finally {
      sink.close?.();
    }
  });

  it("retains successful verification and revokes the generation after a failed recheck", async () => {
    const created = wiring.custody.create(
      livePodCreateInput(),
      jiraChatActorDigest(baseDeps(wiring)),
    );
    let status = 200;
    await rebuild({
      ...wiring,
      httpBodyPortFactory:
        () =>
        (request): Promise<AtlassianHttpBodyResult> =>
          Promise.resolve(jiraProbeResponse(request, status)),
    });
    expect((await verifyCredentialRequest(created.authRef)).status).toBe(200);
    expect(wiring.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 1,
      livePod: { verificationStatus: "ok", verificationInProgress: false },
    });
    status = 401;
    expect(await (await verifyCredentialRequest(created.authRef)).json()).toMatchObject({
      status: "auth-failed",
    });
    expect(wiring.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 2,
      livePod: { verificationStatus: "auth-failed", verificationInProgress: false },
    });
  });

  it.each([200, 401])(
    "rejects a late probe after the newer verification returned %s",
    async (newerStatus) => {
      const created = wiring.custody.create(
        livePodCreateInput(),
        jiraChatActorDigest(baseDeps(wiring)),
      );
      const entered = probeSignal();
      const release = probeSignal();
      let attempt = 0;
      const sink = createFileServerLogSink(configDir, { level: "debug" });
      await rebuild({
        ...wiring,
        activityLog: sink,
        httpBodyPortFactory: () => {
          const currentAttempt = ++attempt;
          return async (request): Promise<AtlassianHttpBodyResult> => {
            if (currentAttempt === 1 && request.url.endsWith("/serverInfo")) {
              entered.resolve();
              await release.promise;
            }
            return jiraProbeResponse(
              request,
              currentAttempt === 1 ? (newerStatus === 200 ? 401 : 200) : newerStatus,
            );
          };
        },
      });
      const earlier = verifyCredentialRequest(created.authRef);
      await entered.promise;
      expect((await verifyCredentialRequest(created.authRef)).status).toBe(200);
      release.resolve();
      expect((await earlier).status).toBe(409);
      expect(readVerificationEvidence(sink).map((entry) => entry.verificationState)).toEqual([
        "applied",
        "stale",
      ]);
      expect(wiring.custody.getMetadata(created.authRef)).toMatchObject({
        generation: newerStatus === 200 ? 1 : 2,
        livePod: {
          verificationStatus: newerStatus === 200 ? "ok" : "auth-failed",
          verificationRevision: 2,
          verificationInProgress: false,
        },
      });
    },
  );

  it("cannot complete a verification after the credential deletion route removed its Pod", async () => {
    const created = wiring.custody.create(
      livePodCreateInput(),
      jiraChatActorDigest(baseDeps(wiring)),
    );
    const entered = probeSignal();
    const release = probeSignal();
    await rebuild({
      ...wiring,
      httpBodyPortFactory:
        () =>
        async (request): Promise<AtlassianHttpBodyResult> => {
          entered.resolve();
          await release.promise;
          return jiraProbeResponse(request);
        },
    });
    const pending = verifyCredentialRequest(created.authRef);
    await entered.promise;
    const deleted = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}`,
      { method: "DELETE", headers: csrfHeaders() },
    );
    expect(deleted.status).toBe(200);
    release.resolve();
    expect((await pending).status).toBe(409);
    expect(wiring.custody.getMetadata(created.authRef)).toBeUndefined();
  });

  it("retires an interrupted probe without falsely retaining readiness", async () => {
    const created = wiring.custody.create(
      livePodCreateInput(),
      jiraChatActorDigest(baseDeps(wiring)),
    );
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    await rebuild({
      ...wiring,
      activityLog: sink,
      httpBodyPortFactory: () => (): Promise<AtlassianHttpBodyResult> =>
        Promise.reject(new TypeError("Synthetic probe failure")),
    });
    expect((await verifyCredentialRequest(created.authRef)).status).toBe(500);
    expect(readVerificationEvidence(sink)).toMatchObject([
      { verificationState: "applied", outcome: "verification-aborted" },
    ]);
    expect(wiring.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 2,
      livePod: { verificationStatus: "unverified", verificationInProgress: false },
    });
  });
  it("projects existing credential GET without private Pod ownership or creation facts", async () => {
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    await rebuild({ ...wiring, activityLog: sink });
    const owner = jiraChatActorDigest(baseDeps(wiring));
    const created = wiring.custody.create(livePodCreateInput(), owner);
    expect(created).toHaveProperty("livePod");
    const response = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`);
    const body = (await response.json()) as { credentials: readonly Record<string, unknown>[] };
    expect(response.status).toBe(200);
    expect(body.credentials).toHaveLength(1);
    expect(body.credentials[0]).toHaveProperty("livePod.kind", "jira-live");
    expect(JSON.stringify(body)).not.toMatch(/ownerDigest|creationRequestId|credentialOperation/);
    sink.close?.();
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(configDir),
      "atlassian.credential.listed",
    );
    expect(lines).toHaveLength(1);
    for (const line of lines)
      expect(expectActivityLogProof("atlassian.credential.listed.line", line)).toMatchObject({
        visibleCount: 1,
      });
  });

  it("creates through the authenticated route with a server owner and public response only", async () => {
    const response = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify(livePodCreateInput()),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { authRef: string };
    expect(body).toHaveProperty("livePod.kind", "jira-live");
    expect(JSON.stringify(body)).not.toMatch(/ownerDigest|creationRequestId|credentialOperation/);
    expect(wiring.custody.getMetadata(body.authRef)).toMatchObject({
      livePod: {
        ownerDigest: jiraChatActorDigest(baseDeps(wiring)),
        verificationStatus: "unverified",
      },
    });
  });

  it("hides another operator's Pod from list, verify and delete without HTTP dispatch", async () => {
    const owner = jiraChatActorDigest(baseDeps(wiring));
    const created = wiring.custody.create(livePodCreateInput(), owner);
    activePrincipal = "another-operator";
    const list = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`);
    expect(await list.json()).toEqual({ credentials: [] });
    for (const [method, suffix] of [
      ["POST", "/verify"],
      ["DELETE", ""],
    ] as const) {
      const result = await browser.fetch(
        `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}${suffix}`,
        { method, headers: csrfHeaders(), body: "{}" },
      );
      expect(result.status).toBe(404);
    }
    expect(fakePortRequests).toHaveLength(0);
    expect(wiring.custody.getMetadata(created.authRef)).toBeDefined();
  });
  it("forwards final transport lifecycle guards before materializing credentials", async () => {
    let calls = 0;
    const real = buildAtlassianConnectorCredentialDeps({
      configPath,
      env: vaultEnv(),
      egress: () => undefined,
      fetchImpl: (): Promise<Response> => {
        calls++;
        return Promise.resolve(new Response("{}"));
      },
    });
    const metadata = real.custody.create({
      provider: "jira",
      displayName: "Synthetic",
      baseUrl: "https://acme.example",
      authScheme: "basic-api-token",
      accountEmail: SYNTHETIC_EMAIL,
      apiToken: SYNTHETIC_TOKEN,
    });
    const request = {
      method: "GET",
      url: "https://acme.example/rest/api/3/myself",
      timeoutMs: 1000,
      maxBodyBytes: 4096,
    } as const;
    const hooks = { beforeDispatch: (): boolean => false };
    await expect(
      real.httpPortFactory(metadata, "factory-guard", hooks)(request),
    ).rejects.toMatchObject({ code: "invalid-input" });
    await expect(
      real.httpBodyPortFactory(metadata, "factory-guard", hooks)(request),
    ).rejects.toMatchObject({ code: "invalid-input" });
    expect(calls).toBe(0);
  });

  it.each([401, 403])(
    "handles observed HTTP %s without confusing permission denial with invalid credentials",
    async (status) => {
      const invalidated: number[] = [];
      const real = buildAtlassianConnectorCredentialDeps({
        configPath,
        env: vaultEnv(),
        egress: () => undefined,
        onLivePodInvalidated: (_podId, generation): void => {
          if (generation !== null) invalidated.push(generation);
        },
        fetchImpl: (): Promise<Response> =>
          Promise.resolve(
            new Response("{}", { status, headers: status === 401 ? JIRA_401_HEADERS : {} }),
          ),
      });
      const created = real.custody.create(livePodCreateInput(), "a".repeat(64));
      bindSyntheticTarget(created);
      const probe = real.custody.beginVerification(created.authRef);
      if (probe === undefined) throw new Error("Expected verification ticket");
      real.custody.finishVerification(created.authRef, 1, probe.revision, "ok");
      const metadata = real.custody.getMetadata(created.authRef);
      if (metadata === undefined) throw new Error("Expected metadata");
      const port = real.httpBodyPortFactory(metadata, "observed-authentication");
      expect(
        await port({
          method: "GET",
          url: `${metadata.baseUrl}/rest/api/2/project`,
          timeoutMs: 1000,
          maxBodyBytes: 4096,
        }),
      ).toMatchObject({ kind: "response", status });
      expect(real.custody.getMetadata(created.authRef)).toMatchObject({
        generation: status === 401 ? 2 : 1,
        livePod: { verificationStatus: status === 401 ? "auth-failed" : "ok" },
      });
      expect(invalidated).toEqual(status === 401 ? [2] : []);
    },
  );

  it.each([
    ["identity route", "myself", ["acknowledged", "invalidated", "body"]],
    ["probe-decided route", "project", ["acknowledged", "body", "body", "invalidated"]],
  ] as const)(
    "records observed authentication invalidation after acknowledgement on the %s",
    async (_name, path, order) => {
      const events: string[] = [];
      const sink = createFileServerLogSink(configDir, { level: "debug" });
      try {
        const real = buildAtlassianConnectorCredentialDeps({
          configPath,
          env: vaultEnv(),
          egress: () => undefined,
          activityLog: sink,
          onLivePodInvalidated: (): void => {
            events.push("invalidated");
          },
          fetchImpl: (): Promise<Response> =>
            Promise.resolve(
              new Response(
                new ReadableStream<Uint8Array>(
                  {
                    pull: (controller): void => {
                      events.push("body");
                      controller.enqueue(new TextEncoder().encode("{}"));
                      controller.close();
                    },
                  },
                  { highWaterMark: 0 },
                ),
                { status: 401, headers: JIRA_401_HEADERS },
              ),
            ),
        });
        const created = real.custody.create(livePodCreateInput(), "a".repeat(64));
        bindSyntheticTarget(created);
        const probe = real.custody.beginVerification(created.authRef);
        if (probe === undefined) throw new Error("Expected verification ticket");
        real.custody.finishVerification(created.authRef, 1, probe.revision, "ok");
        const metadata = real.custody.getMetadata(created.authRef);
        if (metadata === undefined) throw new Error("Expected metadata");
        const http = real.httpBodyPortFactory(metadata, "observed-authentication-proof", {
          onResponse: (): boolean => {
            events.push("acknowledged");
            return true;
          },
        });
        // The identity route is the one definitive 401; any other 401 is decided by the identity
        // probe, which can only start after the original response body was consumed, so body
        // consumption before the invalidation is inherent to the probe path (#4353). What never
        // changes, for every route class, is that the acknowledgement comes first and the
        // invalidation never precedes it.
        await http({
          method: "GET",
          url: `${metadata.baseUrl}/rest/api/2/${path}`,
          timeoutMs: 1000,
          maxBodyBytes: 4096,
        });
        expect(events).toEqual(order);
        expect(events.indexOf("acknowledged")).toBeLessThan(events.indexOf("invalidated"));
        const lines = persistedActivityLogLines(
          readPersistedActivityLog(configDir),
          "atlassian.connection.checked",
        );
        const records = lines.map((line) =>
          expectActivityLogProof("atlassian.connection.checked.observed-authentication", line),
        );
        expect(records).toMatchObject([
          {
            action: "request",
            outcome: "auth-failed",
            verificationState: "applied",
            correlationId: "observed-authentication-proof",
          },
        ]);
        expectNoSecretBytes(lines.join("\n"));
        expect(lines.join("\n")).not.toContain(metadata.authRef);
        expect(lines.join("\n")).not.toContain(metadata.baseUrl);
      } finally {
        sink.close?.();
      }
    },
  );

  it("pins response observation before caller metadata or verification can change", async () => {
    const invalidated: number[] = [];
    const real = buildAtlassianConnectorCredentialDeps({
      configPath,
      env: vaultEnv(),
      egress: () => undefined,
      onLivePodInvalidated: (_pod, generation): void => {
        if (generation !== null) invalidated.push(generation);
      },
      fetchImpl: (): Promise<Response> => {
        if (selected === undefined) throw new Error("Expected selected credential");
        const newer = real.custody.beginVerification(selected.authRef);
        if (newer === undefined) throw new Error("Expected newer verification");
        real.custody.finishVerification(selected.authRef, 1, newer.revision, "ok");
        Object.assign(selected, real.custody.getMetadata(selected.authRef));
        return Promise.resolve(new Response("{}", { status: 401, headers: JIRA_401_HEADERS }));
      },
    });
    const created = real.custody.create(livePodCreateInput(), "a".repeat(64));
    bindSyntheticTarget(created);
    const probe = real.custody.beginVerification(created.authRef);
    if (probe === undefined) throw new Error("Expected verification ticket");
    real.custody.finishVerification(created.authRef, 1, probe.revision, "ok");
    const selected = real.custody.getMetadata(created.authRef);
    if (selected === undefined) throw new Error("Expected metadata");
    await real.httpBodyPortFactory(selected)({
      method: "GET",
      url: `${selected.baseUrl}/rest/api/2/project`,
      timeoutMs: 1000,
      maxBodyBytes: 4096,
    });
    expect(real.custody.getMetadata(created.authRef)).toMatchObject({
      generation: 1,
      livePod: { verificationStatus: "ok", verificationRevision: 2 },
    });
    expect(invalidated).toEqual([]);
  });

  it("pins the selected generation in both HTTP factories before credential materialization", async () => {
    let calls = 0;
    const realWiring = buildAtlassianConnectorCredentialDeps({
      configPath,
      env: vaultEnv(),
      egress: () => undefined,
      fetchImpl: (): Promise<Response> => {
        calls++;
        return Promise.resolve(new Response("{}"));
      },
    });
    const metadata = realWiring.custody.create({
      provider: "jira",
      displayName: "Synthetic Jira",
      baseUrl: "https://acme.example",
      authScheme: "basic-api-token",
      accountEmail: SYNTHETIC_EMAIL,
      apiToken: SYNTHETIC_TOKEN,
    });
    const port = realWiring.httpPortFactory(metadata);
    const bodyPort = realWiring.httpBodyPortFactory(metadata);
    createAtlassianCredentialMetadataStore({ configPath }).insert({ ...metadata, generation: 2 });
    Object.assign(metadata, { generation: 2 });
    const request = {
      method: "GET",
      url: "https://acme.example/rest/api/3/myself",
      timeoutMs: 1_000,
      maxBodyBytes: 4096,
    } as const;
    await expect(port(request)).rejects.toMatchObject({ code: "credential-changed" });
    await expect(bodyPort(request)).rejects.toMatchObject({ code: "credential-changed" });
    expect(calls).toBe(0);
  });
  it("resolves the stored credential into Basic auth and contacts the configured host only", async () => {
    const seen: { url: string; authorization: string | null }[] = [];
    const fetchImpl = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      seen.push({
        url:
          typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
        authorization: new Headers(init?.headers).get("authorization"),
      });
      return Promise.resolve(Response.json({ accountId: "synthetic-id", active: true }));
    }) as typeof fetch;
    const realWiring = buildAtlassianConnectorCredentialDeps({
      configPath,
      env: vaultEnv(),
      egress: () => undefined,
      fetchImpl,
    });
    await rebuild(realWiring);
    const created = await createCredential();
    const res = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(created.authRef)}/verify`,
      { method: "POST", headers: csrfHeaders(), body: "{}" },
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as { status: string }).status).toBe("ok");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://acme.example/rest/api/3/myself");
    const expectedBasic = `Basic ${Buffer.from(`${SYNTHETIC_EMAIL}:${SYNTHETIC_TOKEN}`, "utf8").toString("base64")}`;
    expect(seen[0]?.authorization).toBe(expectedBasic);
  });
});

function pendingReadGrantFor(chat: Chat): string {
  const grantId = randomUUID();
  retainedChatReadGrant(chat, false, grantId);
  return grantId;
}

async function readyJiraPod(): Promise<string> {
  await rebuild({
    ...wiring,
    httpBodyPortFactory:
      () =>
      (request): Promise<AtlassianHttpBodyResult> => {
        fakePortRequests.push(request);
        return Promise.resolve(jiraProbeResponse(request));
      },
  });
  const created = wiring.custody.create(
    { ...livePodCreateInput(), livePodCreationRequestId: randomUUID() },
    jiraChatActorDigest(baseDeps(wiring)),
  );
  expect((await verifyCredentialRequest(created.authRef)).status).toBe(200);
  if (created.deployment !== "data-center" || created.livePod === undefined)
    throw new Error("Expected synthetic Live Pod");
  return created.livePod.podId;
}

function patchJiraChat(
  chat: Chat,
  patch: Record<string, unknown>,
  includePrecondition = true,
): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/chats?id=${encodeURIComponent(chat.id)}`, {
    method: "PATCH",
    headers: csrfHeaders(),
    body: JSON.stringify({
      ...patch,
      ...(includePrecondition
        ? { expectedGroundingScopeIdentity: chat.groundingScopeIdentity }
        : {}),
    }),
  });
}

function jiraChat(): Chat {
  fixtureStore.createProject(configDir);
  return fixtureStore.createChat(configDir, "Jira Chat", "model");
}

async function updatedJiraChat(chat: Chat, patch: Record<string, unknown>): Promise<Chat> {
  const response = await patchJiraChat(chat, patch);
  expect(response.status).toBe(200);
  return ((await response.json()) as { chat: Chat }).chat;
}

function jiraChatSubject(chat: Chat): JiraChatToolAuthoritySubject {
  const binding = chat.jiraPodBinding;
  const actorDigest = jiraChatActorDigest(baseDeps(wiring));
  if (binding === undefined || actorDigest === undefined)
    throw new Error("Expected an owned Chat binding");
  return {
    actorDigest,
    chatId: chat.id,
    podId: binding.podId,
    bindingGeneration: binding.bindingGeneration,
    authenticationGeneration: binding.authenticationGeneration,
  };
}

type RetainedAuthority = ((nowIso?: string) => ChatToolAuthorityResolution) & {
  readonly reference: EditorAgentGovernedAuthorityReference;
};

function retainedChatAuthority(chat: Chat): RetainedAuthority {
  const ceiling = baseDeps(wiring).autonomousDeliveryDeploymentCeiling ?? "governed-assist";
  const value = chatAuthorityFixture({
    deploymentCeiling: ceiling,
    expiresAt: new Date(Date.now() + ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
    runId: `authority-${chat.id}-${randomUUID()}`,
    requestedMode: chat.toolMode ?? "governed-assist",
    subject: jiraChatSubject(chat),
  });
  const registered = fixtureAuthorityRegistry.registerChat(
    value,
    ceiling,
    new Date().toISOString(),
  );
  if (!registered.ok) throw new Error("Expected retained Chat authority");
  return Object.assign(
    (nowIso = new Date().toISOString()) =>
      fixtureAuthorityRegistry.resolveChat(registered.authorityRef, value.subject, ceiling, nowIso),
    { reference: registered.authorityRef },
  );
}

function retainedChatReadGrant(
  chat: Chat,
  granted = true,
  grantId = randomUUID(),
): () => ChatToolReadGrant["state"] | undefined {
  const now = Date.now();
  const ceiling = baseDeps(wiring).autonomousDeliveryDeploymentCeiling ?? "governed-assist";
  const subject = jiraChatSubject(chat);
  const value = chatAuthorityFixture({
    runId: `read-${grantId}`,
    subject,
    requestedMode: chat.toolMode ?? "governed-assist",
    deploymentCeiling: ceiling,
    expiresAt: new Date(now + ATLASSIAN_ACTION_APPROVAL_TTL_MS).toISOString(),
  });
  const authority = fixtureAuthorityRegistry.registerChat(
    value,
    ceiling,
    new Date(now).toISOString(),
  );
  if (!authority.ok) throw new Error("Expected current read authority");
  expect(
    fixtureApprovalRegistry.createChatReadGrant({
      grant: {
        schemaVersion: "1",
        kind: "jira-chat-read-grant",
        grantId,
        subject,
        disclosureVersion: "jira-chat-read-v1",
        requestedAt: now,
        expiresAt: now + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
        state: "pending",
        consentProofDigest: null,
      },
      authority: authority.authorityRef,
    }).ok,
  ).toBe(true);
  if (granted)
    expect(
      fixtureApprovalRegistry.acceptChatReadGrant(
        grantId,
        subject,
        authority.authorityRef,
        "b".repeat(64),
      ).ok,
    ).toBe(true);
  return () => fixtureApprovalRegistry.getChatReadGrant(grantId)?.grant.state;
}

describe("normal Chat Jira binding through authenticated PATCH", () => {
  it("does not attach a previously verified Pod while a fresh verification is pending", async () => {
    const podId = await readyJiraPod();
    const credential = wiring.custody
      .list()
      .find((row) => row.deployment === "data-center" && row.livePod?.podId === podId);
    if (credential?.deployment !== "data-center") throw new Error("Expected credential");
    const ticket = wiring.custody.beginVerification(credential.authRef, credential.generation);
    if (ticket === undefined) throw new Error("Expected verification ticket");
    const unbound = jiraChat();
    expect((await patchJiraChat(unbound, { jiraPodId: podId })).status).toBe(400);
    expect(
      wiring.custody.finishVerification(
        credential.authRef,
        credential.generation,
        ticket.revision,
        "ok",
      ),
    ).toBe(true);
    expect((await updatedJiraChat(unbound, { jiraPodId: podId })).jiraPodBinding?.podId).toBe(
      podId,
    );
  });

  it("revokes authority only after committed mode, binding or closed-state changes", async () => {
    const podId = await readyJiraPod();
    const bound = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const firstAuthority = retainedChatAuthority(bound);
    const firstGrant = retainedChatReadGrant(bound);
    const noOp = await updatedJiraChat(bound, { toolMode: "autonomous-delivery" });
    expect(firstAuthority().ok).toBe(true);
    expect(firstGrant()).toBe("granted");
    const changed = await updatedJiraChat(noOp, { toolMode: "governed-assist" });
    expect(firstAuthority()).toEqual({ ok: false, reason: "revoked" });
    expect(firstGrant()).toBe("revoked");
    const changedAuthority = retainedChatAuthority(changed);
    const pendingGrant = retainedChatReadGrant(changed, false);
    expect((await patchJiraChat(bound, { jiraPodId: null })).status).toBe(409);
    expect(changedAuthority().ok).toBe(true);
    expect(pendingGrant()).toBe("pending");
    const disconnected = await updatedJiraChat(changed, { jiraPodId: null });
    expect(changedAuthority()).toEqual({ ok: false, reason: "revoked" });
    expect(pendingGrant()).toBe("revoked");
    const reconnected = await updatedJiraChat(disconnected, { jiraPodId: podId });
    const reconnectedAuthority = retainedChatAuthority(reconnected);
    const reconnectedGrant = retainedChatReadGrant(reconnected);
    await updatedJiraChat(reconnected, { status: "closed" });
    expect(reconnectedAuthority()).toEqual({ ok: false, reason: "revoked" });
    expect(reconnectedGrant()).toBe("revoked");
  });

  it("direct credential deletion revokes both shared-Pod Chats but leaves another Pod authority live", async () => {
    const podId = await readyJiraPod();
    const otherPodId = await readyJiraPod();
    const chats = await Promise.all(
      [podId, podId, otherPodId].map(async (jiraPodId) =>
        updatedJiraChat(jiraChat(), { jiraPodId }),
      ),
    );
    const authorities = chats.map(retainedChatAuthority);
    const grants = chats.map((chat) => retainedChatReadGrant(chat));
    const credential = wiring.custody
      .list()
      .find((row) => row.deployment === "data-center" && row.livePod?.podId === podId);
    if (credential === undefined) throw new Error("Expected credential");
    const response = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(credential.authRef)}`,
      { method: "DELETE", headers: csrfHeaders() },
    );
    expect(response.status).toBe(200);
    expect(authorities.map((resolve) => resolve().ok)).toEqual([false, false, true]);
    expect(grants.map((state) => state())).toEqual(["revoked", "revoked", "granted"]);
  });

  it("switching a Chat to another Pod revokes the previous binding's authority and read grant (#4353)", async () => {
    const podId = await readyJiraPod();
    const otherPodId = await readyJiraPod();
    const switched = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const bystander = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const authority = retainedChatAuthority(switched);
    const pending = retainedChatReadGrant(switched, false);
    const granted = retainedChatReadGrant(switched);
    const bystanderAuthority = retainedChatAuthority(bystander);
    expect([authority().ok, pending(), granted()]).toEqual([true, "pending", "granted"]);
    const moved = await updatedJiraChat(switched, { jiraPodId: otherPodId });
    expect(moved.jiraPodBinding?.podId).toBe(otherPodId);
    expect(authority()).toEqual({ ok: false, reason: "revoked" });
    expect([pending(), granted()]).toEqual(["revoked", "revoked"]);
    expect(bystanderAuthority().ok).toBe(true);
  });

  it("an expired Chat authority no longer admits pending Jira work (#4353)", async () => {
    const podId = await readyJiraPod();
    const bound = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const pending = pendingReadGrantFor(bound);
    expect(isCurrentRetainedReadGrant(pending)).toBe(true);
    const entry = fixtureApprovalRegistry.getChatReadGrant(pending);
    if (entry === undefined) throw new Error("Expected pending grant");
    const afterExpiry = new Date(entry.grant.expiresAt + 1).toISOString();
    expect(
      isCurrentJiraChatReadGrant(baseDeps(wiring), entry, afterExpiry, "authority-expired"),
    ).toBe(false);
  });

  it("direct credential deletion disconnects matching Chats and cancels only their active turns", async () => {
    const podId = await readyJiraPod();
    const otherPodId = await readyJiraPod();
    const first = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const second = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const other = await updatedJiraChat(jiraChat(), { jiraPodId: otherPodId });
    const otherStoredBefore = structuredClone(fixtureStore.findChatById(other.id));
    const credential = wiring.custody
      .list()
      .find((row) => row.deployment === "data-center" && row.livePod?.podId === podId);
    if (credential === undefined) throw new Error("Expected synthetic credential");
    const controllers = [
      new AbortController(),
      new AbortController(),
      new AbortController(),
      new AbortController(),
    ];
    const started: number[] = [];
    let release!: () => void;
    const work = new Promise<void>((resolve) => {
      release = resolve;
    });
    const turns = [first, second, other, first].map((chat, index) => {
      const controller = controllers[index];
      if (controller === undefined) throw new Error("Expected turn controller");
      return runSerializedChatTurn(
        { store: fixtureStore },
        chat.id,
        controller.signal,
        () => {
          started.push(index);
          return work;
        },
        controller,
        "test-chat-turn",
      );
    });
    let requestCorrelation: string | null = null;
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const response = await browser.fetch(
        `${baseUrl()}/api/atlassian-connectors/credentials/${credential.authRef}`,
        {
          method: "DELETE",
          headers: csrfHeaders(),
        },
      );
      requestCorrelation = response.headers.get("x-keiko-correlation-id");
      expect(response.status).toBe(200);
      expect(controllers.map((controller) => controller.signal.aborted)).toEqual([
        true,
        true,
        false,
        true,
      ]);
      for (const chat of [first, second]) {
        expect(fixtureStore.findChatById(chat.id)?.jiraPodBinding).toBeUndefined();
        expect(fixtureStore.findChatById(chat.id)?.jiraBindingGeneration).toBe(2);
      }
      expect(fixtureStore.findChatById(other.id)).toEqual(otherStoredBefore);
    } finally {
      release();
      await Promise.all(turns);
      sink.close?.();
      resetServerLogger();
    }
    expect(started).toEqual([0, 1, 2]);
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(configDir),
      "chat.scope.update",
    );
    const events = lines.map((line) => expectActivityLogProof("chat.scope.update.outcome", line));
    expect(requestCorrelation).not.toBeNull();
    expect(events.every((event) => event.correlationId === requestCorrelation)).toBe(true);
    expect(events.map((event) => event.outcome)).toEqual([
      "applied",
      "applied",
      "cancellation-requested",
      "cancellation-requested",
    ]);
    expect(lines.join("\n")).not.toContain(podId);
    expect(lines.join("\n")).not.toContain(credential.authRef);
  });

  it("a failed direct reverify revokes the old binding generation while retaining the Pod", async () => {
    const podId = await readyJiraPod();
    const bound = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const credential = wiring.custody
      .list()
      .find((row) => row.deployment === "data-center" && row.livePod?.podId === podId);
    if (credential === undefined) throw new Error("Expected synthetic credential");
    fakePortResult = { kind: "response", status: 401, authenticationFailure: "jira" };
    await rebuild({ ...wiring, httpBodyPortFactory: fakeHttpBodyPortFactory() });
    const grant = retainedChatReadGrant(bound);
    const failed = await verifyCredentialRequest(credential.authRef);
    expect(failed.status).toBe(200);
    expect(grant()).toBe("revoked");
    expect(await failed.json()).toMatchObject({ status: "auth-failed" });
    expect(fixtureStore.findChatById(bound.id)?.jiraPodBinding).toEqual({
      ...bound.jiraPodBinding,
      authenticationGeneration: 2,
      bindingGeneration: 2,
    });
    expect((await patchJiraChat(bound, { toolMode: "autonomous-delivery" })).status).toBe(409);
  });

  it("records each binding effect once and reconstructs denials and conflicts without private facts", async () => {
    const podId = await readyJiraPod();
    const initial = jiraChat();
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    try {
      const connected = await updatedJiraChat(initial, { jiraPodId: podId });
      expect((await patchJiraChat(connected, { toolMode: "invalid" })).status).toBe(400);
      activePrincipal = "another-operator";
      expect((await patchJiraChat(connected, { jiraPodId: podId })).status).toBe(400);
      expect((await patchJiraChat(initial, { toolMode: "supervised-coding" })).status).toBe(409);
    } finally {
      sink.close?.();
      resetServerLogger();
    }
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(configDir),
      "chat.scope.update",
    );
    const events = lines.map((line) => expectActivityLogProof("chat.scope.update.outcome", line));
    expect(events.map((entry) => entry.outcome)).toEqual([
      "applied",
      "denied",
      "denied",
      "conflict",
    ]);
    expect(events.map((entry) => entry.status)).toEqual([200, 400, 400, 409]);
    expect(lines.join("\n")).not.toContain(podId);
    expectNoSecretBytes(lines.join("\n"));
  });
  it("persists one verified owned Pod, replacement, disconnection and the chosen mode", async () => {
    const first = await readyJiraPod();
    const second = await readyJiraPod();
    const initial = jiraChat();
    expect(initial.toolMode).toBe("autonomous-delivery");
    const connected = await updatedJiraChat(initial, { jiraPodId: first });
    expect(connected.jiraPodBinding).toMatchObject({
      podId: first,
      authenticationGeneration: 1,
      bindingGeneration: 1,
    });
    expect(connected.groundingScopeIdentity).not.toBe(initial.groundingScopeIdentity);
    const replaced = await updatedJiraChat(connected, {
      jiraPodId: second,
      toolMode: "supervised-coding",
    });
    expect(replaced.jiraPodBinding).toMatchObject({ podId: second, bindingGeneration: 2 });
    expect(replaced.toolMode).toBe("supervised-coding");
    const disconnected = await updatedJiraChat(replaced, { jiraPodId: null });
    expect(disconnected.jiraPodBinding).toBeUndefined();
    expect(disconnected.jiraBindingGeneration).toBe(3);
    const full = await updatedJiraChat(disconnected, { toolMode: "autonomous-delivery" });
    expect(full.toolMode).toBe("autonomous-delivery");
    const list = await browser.fetch(
      `${baseUrl()}/api/chats?projectPath=${encodeURIComponent(configDir)}`,
    );
    expect(await list.json()).toMatchObject({
      chats: [{ id: initial.id, toolMode: "autonomous-delivery", jiraBindingGeneration: 4 }],
    });
  });

  it.each(["unverified", "foreign", "unknown"])(
    "rejects %s Pods without changing the Chat",
    async (state) => {
      const podId = state === "unknown" ? randomUUID() : await readyJiraPod();
      if (state === "foreign") activePrincipal = "another-operator";
      if (state === "unverified") {
        const current = wiring.custody
          .list()
          .find((item) => item.deployment === "data-center" && item.livePod?.podId === podId);
        if (current === undefined) throw new Error("Expected owned Pod");
        const ticket = wiring.custody.beginVerification(current.authRef);
        if (ticket === undefined) throw new Error("Expected verification ticket");
        wiring.custody.finishVerification(
          current.authRef,
          current.generation ?? 1,
          ticket.revision,
          "auth-failed",
        );
      }
      const chat = jiraChat();
      expect(
        (await patchJiraChat(chat, { jiraPodId: podId, title: "Must not apply" })).status,
      ).toBe(400);
      expect(fixtureStore.findChatById(chat.id)).toEqual(chat);
    },
  );

  it.each([
    { toolMode: "root" },
    { jiraPodId: "invalid" },
    { jiraPodBinding: {} },
    { jiraBindingGeneration: 99 },
  ])("rejects malformed or server-owned binding fields %j", async (patch) => {
    const chat = jiraChat();
    expect((await patchJiraChat(chat, patch)).status).toBe(400);
    expect(fixtureStore.findChatById(chat.id)).toEqual(chat);
  });

  it("requires a scope precondition for Jira or mode changes", async () => {
    const chat = jiraChat();
    expect((await patchJiraChat(chat, { toolMode: "autonomous-delivery" }, false)).status).toBe(
      400,
    );
    expect(fixtureStore.findChatById(chat.id)).toEqual(chat);
  });

  it("accepts only one competing binding update and leaves another Chat untouched", async () => {
    const first = await readyJiraPod();
    const second = await readyJiraPod();
    const chat = jiraChat();
    const other = fixtureStore.createChat(configDir, "Other Chat", "model");
    const responses = await Promise.all([
      patchJiraChat(chat, { jiraPodId: first, title: "First" }),
      patchJiraChat(chat, { jiraPodId: second, title: "Second" }),
    ]);
    expect(responses.map((response) => response.status).sort()).toEqual([200, 409]);
    const winner = responses[0].status === 200 ? first : second;
    expect(fixtureStore.findChatById(chat.id)?.jiraPodBinding?.podId).toBe(winner);
    expect(fixtureStore.findChatById(other.id)).toEqual(other);
  });
});

function updateJiraCredential(authRef: string, patch: Record<string, unknown>): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials/${authRef}`, {
    method: "PATCH",
    headers: csrfHeaders(),
    body: JSON.stringify(patch),
  });
}

function credentialForPod(podId: string): AtlassianCredentialMetadata {
  const metadata = wiring.custody
    .list()
    .find((row) => row.deployment === "data-center" && row.livePod?.podId === podId);
  if (metadata === undefined) throw new Error("Expected synthetic credential");
  return metadata;
}

describe("authenticated Live Pod credential updates", () => {
  it("a delayed verification of the older token cannot mark the replacing token verified (#4353)", async () => {
    const credential = credentialForPod(await readyJiraPod());
    const entered = probeSignal();
    const release = probeSignal();
    let probes = 0;
    await rebuild({
      ...wiring,
      httpBodyPortFactory: () => {
        probes += 1;
        const older = probes === 1;
        return async (request): Promise<AtlassianHttpBodyResult> => {
          if (!older) return jiraProbeResponse(request, 401);
          entered.resolve();
          await release.promise;
          return jiraProbeResponse(request);
        };
      },
    });
    const pending = verifyCredentialRequest(credential.authRef);
    await entered.promise;
    // The replacing token is verified by its own request; Jira rejects it, while the older token's
    // probe is still in flight and would answer ok if it were allowed to land.
    const changed = await updateJiraCredential(credential.authRef, {
      expectedGeneration: 1,
      apiToken: SYNTHETIC_TOKEN + "rotated",
    }).finally(release.resolve);
    const stale = await pending;
    expect(changed.status).toBe(200);
    expect(await changed.json()).toMatchObject({ livePod: { verificationStatus: "auth-failed" } });
    expect(stale.status).toBe(409);
    expect(wiring.custody.getMetadata(credential.authRef)).toMatchObject({
      livePod: { verificationStatus: "auth-failed", verificationInProgress: false },
    });
  });

  it("verifies a replaced token in the same request, so a closed tab leaves the true state, and records it as its own action (#4353)", async () => {
    const credential = credentialForPod(await readyJiraPod());
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    const requests: AtlassianHttpBodyRequest[] = [];
    await rebuild({
      ...wiring,
      activityLog: sink,
      httpBodyPortFactory:
        () =>
        (request): Promise<AtlassianHttpBodyResult> => {
          requests.push(request);
          return Promise.resolve(jiraProbeResponse(request));
        },
    });
    try {
      // The only call: the browser never makes a second one (its tab may be closed already).
      const response = await updateJiraCredential(credential.authRef, {
        expectedGeneration: 1,
        apiToken: `${SYNTHETIC_TOKEN}-replacement`,
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        authRef: credential.authRef,
        generation: 2,
        livePod: { verificationStatus: "ok", verificationInProgress: false },
      });
      expect(requests.length).toBeGreaterThan(0);
      expect(wiring.custody.getMetadata(credential.authRef)).toMatchObject({
        generation: 2,
        livePod: { verificationStatus: "ok" },
      });
      const checks = readVerificationEvidence(sink);
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({
        action: "verify-after-replace",
        outcome: "ok",
        verificationState: "applied",
      });
      const updated = persistedActivityLogLines(
        readPersistedActivityLog(configDir),
        "atlassian.credential.updated",
      ).map((line) => expectActivityLogProof("atlassian.credential.updated.line", line));
      // One logical operation: the replacement and its check share the request's correlation.
      expect(updated.map((event) => event.correlationId)).toEqual([checks[0]?.correlationId]);
      expect(JSON.stringify(checks)).not.toContain(SYNTHETIC_TOKEN);
      expect(JSON.stringify(checks)).not.toContain(credential.authRef);
    } finally {
      sink.close?.();
    }
  });

  it("a client that disconnects while the probe is in flight does not cancel it: the probe completes, the stored state is its result and one line is written (#4353)", async () => {
    const credential = credentialForPod(await readyJiraPod());
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    const entered = probeSignal();
    const release = probeSignal();
    await rebuild({
      ...wiring,
      activityLog: sink,
      httpBodyPortFactory:
        () =>
        async (request): Promise<AtlassianHttpBodyResult> => {
          entered.resolve();
          await release.promise;
          return jiraProbeResponse(request);
        },
    });
    try {
      const serverSockets: Socket[] = [];
      server.on("connection", (socket) => serverSockets.push(socket));
      const body = JSON.stringify({
        expectedGeneration: 1,
        apiToken: `${SYNTHETIC_TOKEN}-replacement`,
      });
      // A fresh connection of its own, so the test can wait for the server to see it close.
      const client = httpRequest({
        host: UI_HOST,
        port,
        path: `/api/atlassian-connectors/credentials/${credential.authRef}`,
        method: "PATCH",
        agent: false,
        headers: {
          ...csrfHeaders(),
          Cookie: browser.cookie,
          "Content-Length": Buffer.byteLength(body),
        },
      });
      const answered = vi.fn();
      client.on("response", answered);
      client.on("error", () => undefined);
      client.end(body);
      await entered.promise;
      const serverSocket = serverSockets.at(-1);
      if (serverSocket === undefined) throw new Error("Expected the request's server connection");
      const closed = once(serverSocket, "close");
      client.destroy();
      await closed;
      // The server has seen the client leave; the probe is still waiting and nothing settled it.
      expect(wiring.custody.getMetadata(credential.authRef)).toMatchObject({
        livePod: { verificationInProgress: true },
      });
      release.resolve();
      await expect
        .poll(() => wiring.custody.getMetadata(credential.authRef))
        .toMatchObject({ generation: 2, livePod: { verificationStatus: "ok" } });
      expect(answered).not.toHaveBeenCalled();
      const checks = readVerificationEvidence(sink).filter(
        (event) => event.action === "verify-after-replace",
      );
      expect(checks).toHaveLength(1);
      expect(checks[0]).toMatchObject({ outcome: "ok", verificationState: "applied" });
    } finally {
      release.resolve();
      sink.close?.();
    }
  });

  it.each([
    [{ kind: "response", status: 401, authenticationFailure: "jira" } as const, "auth-failed"],
    [{ kind: "timeout" } as const, "timeout"],
    [{ kind: "network-error" } as const, "unreachable"],
  ])(
    "stores the replaced token and answers the state its failed check left: %o -> %s (#4353)",
    async (probeResult, expected) => {
      const credential = credentialForPod(await readyJiraPod());
      await rebuild({
        ...wiring,
        httpBodyPortFactory: () => (): Promise<AtlassianHttpBodyResult> =>
          Promise.resolve(probeResult as AtlassianHttpBodyResult),
      });
      const response = await updateJiraCredential(credential.authRef, {
        expectedGeneration: 1,
        apiToken: `${SYNTHETIC_TOKEN}-replacement`,
      });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(JSON.parse(body)).toMatchObject({ livePod: { verificationStatus: expected } });
      expect(body).not.toContain(SYNTHETIC_TOKEN);
      // The token stays stored (the replacement generation advanced) and the Pod is not verified.
      expect(wiring.custody.getMetadata(credential.authRef)).toMatchObject({
        livePod: { verificationStatus: expected, verificationInProgress: false },
      });
      expect((wiring.custody.getMetadata(credential.authRef)?.generation ?? 0) > 1).toBe(true);
    },
  );

  it("verifies nothing after a rename (#4353)", async () => {
    const credential = credentialForPod(await readyJiraPod());
    fakePortRequests.length = 0;
    const response = await updateJiraCredential(credential.authRef, {
      expectedGeneration: 1,
      displayName: "Renamed Jira",
    });
    expect(response.status).toBe(200);
    expect(fakePortRequests).toHaveLength(0);
    expect(wiring.custody.getMetadata(credential.authRef)).toMatchObject({
      livePod: { verificationStatus: "ok" },
    });
  });

  it("applies the existing CSRF guard before token replacement", async () => {
    const credential = credentialForPod(await readyJiraPod());
    const response = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${credential.authRef}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedGeneration: 1, apiToken: SYNTHETIC_TOKEN }),
      },
    );
    expect(response.status).toBe(403);
    expect(wiring.custody.getMetadata(credential.authRef)).toEqual(credential);
  });

  it("keeps the verified private target binding through a token rotation on the real custody and route path", async () => {
    const privateBase = "https://10.23.45.67:8443/context";
    const authorizations: string[] = [];
    const real = buildAtlassianConnectorCredentialDeps({
      configPath,
      env: vaultEnv(),
      egress: () => undefined,
      fetchImpl: (input, init): Promise<Response> => {
        const headers = input instanceof Request ? input.headers : new Headers(init?.headers);
        authorizations.push(headers.get("authorization") ?? "");
        const url = new URL(input instanceof Request ? input.url : input.toString());
        return Promise.resolve(
          Response.json(
            url.pathname.endsWith("/serverInfo")
              ? { version: "10.3.26", versionNumbers: [10, 3, 26], deploymentType: "Data Center" }
              : { name: "synthetic-user", key: "synthetic-key", active: true },
          ),
        );
      },
    });
    await rebuild(real);
    const created = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({
        ...livePodCreateInput(),
        baseUrl: privateBase,
        livePodCreationRequestId: randomUUID(),
      }),
    });
    expect(created.status).toBe(200);
    const { authRef } = (await created.json()) as AtlassianCredentialMetadata;
    expect(authorizations).toEqual([]);
    expect(await (await verifyCredentialRequest(authRef)).json()).toMatchObject({ status: "ok" });
    const binding = { baseUrl: privateBase, addressClass: "private" };
    const store = createAtlassianCredentialMetadataStore({ configPath });
    const verified = real.custody.getMetadata(authRef);
    if (verified === undefined) throw new Error("Expected verified credential");
    expect(store.getTargetAdmission(verified)).toEqual(binding);

    const rotated = await updateJiraCredential(authRef, {
      expectedGeneration: 1,
      apiToken: `${SYNTHETIC_TOKEN}-rotated`,
    });
    expect(rotated.status).toBe(200);
    const current = real.custody.getMetadata(authRef);
    if (current === undefined) throw new Error("Expected rotated credential");
    // The replacement request verified the new token itself (#4353).
    expect(current).toMatchObject({ generation: 2, livePod: { verificationStatus: "ok" } });
    // The binding survives the rotation: no URL, configuration entry or second admission is needed.
    expect(store.getTargetAdmission(current)).toEqual(binding);
    expect(
      await real.httpBodyPortFactory(current)({
        method: "GET",
        url: `${privateBase}/rest/api/2/project`,
        timeoutMs: 1000,
        maxBodyBytes: 4096,
      }),
    ).toMatchObject({ kind: "response", status: 200 });
    expect(authorizations.at(-1)).toBe(`Bearer ${SYNTHETIC_TOKEN}-rotated`);
    expect(await (await verifyCredentialRequest(authRef)).json()).toMatchObject({ status: "ok" });
    expect(store.getTargetAdmission(real.custody.getMetadata(authRef) ?? current)).toEqual(binding);
  });

  it("renames and replaces tokens without losing the Pod association or exposing private state", async () => {
    const podId = await readyJiraPod();
    const credential = credentialForPod(podId);
    const first = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const second = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const otherId = await readyJiraPod();
    const other = await updatedJiraChat(jiraChat(), { jiraPodId: otherId });
    const otherStoredBefore = structuredClone(fixtureStore.findChatById(other.id));
    const grants = [first, second, other].map((chat) => retainedChatReadGrant(chat));
    const sink = createFileServerLogSink(configDir, { level: "debug" });
    await rebuild({
      ...wiring,
      activityLog: sink,
      httpBodyPortFactory:
        () =>
        (request): Promise<AtlassianHttpBodyResult> =>
          Promise.resolve(jiraProbeResponse(request)),
    });
    setServerLogger(createServerLogger({ sink, level: "debug" }));
    const correlations: (string | null)[] = [];
    try {
      const renamed = await updateJiraCredential(credential.authRef, {
        expectedGeneration: 1,
        displayName: "Renamed Jira",
      });
      expect(renamed.status).toBe(200);
      correlations.push(renamed.headers.get("x-keiko-correlation-id"));
      expect(await renamed.json()).toMatchObject({ generation: 1, displayName: "Renamed Jira" });
      const replaced = await updateJiraCredential(credential.authRef, {
        expectedGeneration: 1,
        apiToken: SYNTHETIC_TOKEN + "new",
      });
      expect(replaced.status).toBe(200);
      correlations.push(replaced.headers.get("x-keiko-correlation-id"));
      const response = await replaced.text();
      expect(JSON.parse(response)).toMatchObject({ authRef: credential.authRef, generation: 2 });
      expect(response).not.toMatch(/ownerDigest|creationRequestId|credentialOperation/);
      expect(response).not.toContain(SYNTHETIC_TOKEN);
      const both = await updateJiraCredential(credential.authRef, {
        expectedGeneration: 2,
        displayName: "Renamed Again",
        apiToken: SYNTHETIC_TOKEN + "newer",
      });
      expect(both.status).toBe(200);
      correlations.push(both.headers.get("x-keiko-correlation-id"));
      expect(
        (
          await updateJiraCredential(credential.authRef, {
            expectedGeneration: 1,
            apiToken: SYNTHETIC_TOKEN,
          })
        ).status,
      ).toBe(409);
      for (const chat of [first, second])
        expect(fixtureStore.findChatById(chat.id)?.jiraPodBinding).toMatchObject({
          podId,
          authenticationGeneration: 3,
          bindingGeneration: 3,
        });
      expect(fixtureStore.findChatById(other.id)).toEqual(otherStoredBefore);
      expect(grants.map((state) => state())).toEqual(["revoked", "revoked", "granted"]);
      expect(wiring.custody.getMetadata(credential.authRef)).toMatchObject({
        generation: 3,
        livePod: { verificationStatus: "ok" },
      });
    } finally {
      sink.close?.();
      resetServerLogger();
    }
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(configDir),
      "atlassian.credential.updated",
    );
    const events = lines.map((line) =>
      expectActivityLogProof("atlassian.credential.updated.line", line),
    );
    expect(events.map((event) => event.action)).toEqual([
      "rename",
      "replace-token",
      "rename-and-replace-token",
    ]);
    expect(events.map((event) => event.authenticationGeneration)).toEqual([1, 2, 3]);
    expect(correlations.every((id) => id !== null)).toBe(true);
    expect(events.map((event) => event.correlationId)).toEqual(correlations);
    const scopes = persistedActivityLogLines(
      readPersistedActivityLog(configDir),
      "chat.scope.update",
    ).map((line) => expectActivityLogProof("chat.scope.update.outcome", line));
    expect(scopes.map((event) => event.correlationId)).toEqual([
      correlations[1],
      correlations[1],
      correlations[2],
      correlations[2],
    ]);
    expect(lines.join("\n")).not.toContain(credential.authRef);
    expect(lines.join("\n")).not.toContain(SYNTHETIC_TOKEN);
  });

  it("refuses foreign Pod updates and malformed bodies without changing custody", async () => {
    const credential = credentialForPod(await readyJiraPod());
    activePrincipal = "another-operator";
    expect(
      (
        await updateJiraCredential(credential.authRef, {
          expectedGeneration: 1,
          apiToken: SYNTHETIC_TOKEN,
        })
      ).status,
    ).toBe(404);
    activePrincipal = "synthetic-operator";
    for (const patch of [
      {},
      { expectedGeneration: 1, apiToken: "short" },
      { expectedGeneration: 1, baseUrl: "https://other.invalid" },
    ])
      expect((await updateJiraCredential(credential.authRef, patch)).status).toBe(400);
    expect(wiring.custody.getMetadata(credential.authRef)).toEqual(credential);
  });
});

it("deleting a Chat through the real route revokes its retained read grant", async () => {
  const podId = await readyJiraPod();
  const bound = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
  const grant = retainedChatReadGrant(bound);
  const response = await browser.fetch(
    `${baseUrl()}/api/chats?id=${encodeURIComponent(bound.id)}`,
    {
      method: "DELETE",
      headers: csrfHeaders(),
      body: JSON.stringify({
        projectPath: configDir,
        confirmation: { chatId: bound.id, irreversible: true },
      }),
    },
  );
  expect(response.status).toBe(204);
  expect(fixtureStore.findChatById(bound.id)).toBeUndefined();
  expect(grant()).toBe("revoked");
});

it("deleting a project revokes grants of its removed Chats", async () => {
  const podId = await readyJiraPod();
  const bound = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
  const grant = retainedChatReadGrant(bound);
  const response = await browser.fetch(
    `${baseUrl()}/api/projects?path=${encodeURIComponent(configDir)}`,
    {
      method: "DELETE",
      headers: csrfHeaders(),
    },
  );
  expect(response.status).toBe(204);
  expect(fixtureStore.findChatById(bound.id)).toBeUndefined();
  expect(grant()).toBe("revoked");
});

it("correlates real credential deletion with read-grant revocation evidence", async () => {
  const podId = await readyJiraPod();
  const bound = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
  const grant = retainedChatReadGrant(bound);
  const credential = wiring.custody
    .list()
    .find((row) => row.deployment === "data-center" && row.livePod?.podId === podId);
  if (credential === undefined) throw new Error("Expected credential");
  const sink = createFileServerLogSink(configDir, { level: "debug" });
  setServerLogger(createServerLogger({ sink, level: "debug" }));
  try {
    const response = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(credential.authRef)}`,
      { method: "DELETE", headers: csrfHeaders() },
    );
    expect(response.status).toBe(200);
    expect(grant()).toBe("revoked");
    const lines = persistedActivityLogLines(
      readPersistedActivityLog(configDir),
      "chat.tool-authority.operation",
    );
    const records = lines.map((line) =>
      expectActivityLogProof("chat.tool-authority.operation.read-grant-lifecycle", line),
    );
    const revoked = records.filter((line) => line.grantState === "revoked");
    expect(revoked).toHaveLength(1);
    expect(revoked[0]).toMatchObject({
      correlationId: response.headers.get("x-keiko-correlation-id"),
      affectedCount: 1,
    });
    for (const value of [bound.id, podId, credential.authRef, SYNTHETIC_TOKEN])
      expect(lines.join("\n")).not.toContain(value);
  } finally {
    sink.close?.();
    resetServerLogger();
  }
});

function chatReadConsentUrl(grantId: string): string {
  return `${baseUrl()}/api/atlassian-connectors/action-approvals/${grantId}/chat-read-consent`;
}

async function pendingChatReadGrant(): Promise<{
  chat: Chat;
  grantId: string;
  state: () => ChatToolReadGrant["state"] | undefined;
}> {
  const podId = await readyJiraPod();
  const chat = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
  const grantId = randomUUID();
  return { chat, grantId, state: retainedChatReadGrant(chat, false, grantId) };
}

function isCurrentRetainedReadGrant(grantId: string): boolean {
  const entry = fixtureApprovalRegistry.getChatReadGrant(grantId);
  return (
    entry !== undefined &&
    isCurrentJiraChatReadGrant(baseDeps(wiring), entry, new Date().toISOString(), "read-current")
  );
}

it("mounts no human read-consent route: a Chat read grant is never decided over HTTP", async () => {
  const pending = await pendingChatReadGrant();
  expect((await browser.fetch(chatReadConsentUrl(pending.grantId))).status).toBe(404);
  const decision = JSON.stringify({ decision: "approve", disclosureVersion: "jira-chat-read-v1" });
  expect(
    (
      await browser.fetch(chatReadConsentUrl(pending.grantId), {
        method: "POST",
        headers: csrfHeaders(),
        body: decision,
      })
    ).status,
  ).toBe(404);
  expect(pending.state()).toBe("pending");
});

it("keeps Chat read grants isolated from the legacy approval routes", async () => {
  const pending = await pendingChatReadGrant();
  const legacy = `${baseUrl()}/api/atlassian-connectors/action-approvals/${pending.grantId}`;
  expect((await browser.fetch(legacy)).status).toBe(404);
  expect(
    (
      await browser.fetch(`${legacy}/approve`, {
        method: "POST",
        headers: csrfHeaders(),
        body: "{}",
      })
    ).status,
  ).toBe(404);
  expect(pending.state()).toBe("pending");
});

it.each(["actor", "mode", "disconnect", "authority", "verification"] as const)(
  "stops treating a granted Chat read grant as current after %s changes",
  async (change) => {
    const podId = await readyJiraPod();
    const chat = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const grantId = randomUUID();
    const state = retainedChatReadGrant(chat, true, grantId);
    expect(state()).toBe("granted");
    expect(isCurrentRetainedReadGrant(grantId)).toBe(true);
    if (change === "actor") activePrincipal = "another-operator";
    if (change === "mode") fixtureStore.updateChat(chat.id, { toolMode: "governed-assist" });
    if (change === "disconnect") fixtureStore.updateChat(chat.id, { jiraPodId: null });
    if (change === "authority") fixtureAuthorityRegistry.revokeChatAuthorities(chat.id);
    if (change === "verification") {
      const credential = wiring.custody.list()[0];
      if (credential === undefined) throw new Error("Expected credential");
      wiring.custody.beginVerification(credential.authRef);
    }
    expect(isCurrentRetainedReadGrant(grantId)).toBe(change === "authority");
  },
);

it.each(["scope", "lifetime", "subject"] as const)(
  "refuses a retained pending grant exceeding its current %s",
  async (mismatch) => {
    const pending = await pendingChatReadGrant();
    const entry = fixtureApprovalRegistry.getChatReadGrant(pending.grantId);
    if (entry === undefined || entry.grant.subject.kind === "configured-mcp")
      throw new Error("Expected pending Jira grant");
    expect(isCurrentRetainedReadGrant(pending.grantId)).toBe(true);
    const grantId = randomUUID();
    const envelope = chatAuthorityFixture({
      runId: `limited-${grantId}`,
      subject: entry.grant.subject,
      requestedMode: "governed-assist",
      deploymentCeiling: "governed-assist",
      connectorScopes: mismatch === "scope" ? ["issue-tracker.write"] : ["issue-tracker.read"],
      expiresAt: new Date(
        mismatch === "lifetime" ? Date.now() + 30_000 : entry.grant.expiresAt,
      ).toISOString(),
    });
    const registered = fixtureAuthorityRegistry.registerChat(
      envelope,
      "governed-assist",
      new Date().toISOString(),
    );
    if (!registered.ok) throw new Error("Expected limited authority");
    const grant = {
      ...entry.grant,
      grantId,
      subject: {
        ...entry.grant.subject,
        bindingGeneration: entry.grant.subject.bindingGeneration + (mismatch === "subject" ? 1 : 0),
      },
    };
    expect(
      fixtureApprovalRegistry.createChatReadGrant({ grant, authority: registered.authorityRef }).ok,
    ).toBe(true);
    expect(fixtureApprovalRegistry.getChatReadGrant(grantId)?.grant.state).toBe("pending");
    expect(isCurrentRetainedReadGrant(grantId)).toBe(false);
  },
);

it("does not accept or restore an expired read grant", async () => {
  const pending = await pendingChatReadGrant();
  const entry = fixtureApprovalRegistry.getChatReadGrant(pending.grantId);
  if (entry === undefined || entry.grant.subject.kind === "configured-mcp")
    throw new Error("Expected pending Jira grant");
  let now = Date.now();
  const expiring = new AtlassianActionApprovalRegistry(() => now);
  expect(
    expiring.createChatReadGrant({
      ...entry,
      grant: { ...entry.grant, requestedAt: now, expiresAt: now + 1 },
    }).ok,
  ).toBe(true);
  now += 2;
  expect(
    expiring.acceptChatReadGrant(
      pending.grantId,
      entry.grant.subject,
      entry.authority,
      "b".repeat(64),
    ),
  ).toEqual({ ok: false, reason: "invalid" });
  expect(expiring.getChatReadGrant(pending.grantId)).toBeUndefined();
});

describe("public Live Pod projection", () => {
  it("exposes the connectable identity without private custody or authorization facts", async () => {
    const response = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify(livePodCreateInput()),
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as Record<string, unknown>;
    expect(created.livePod).toEqual({
      kind: "jira-live",
      podId: expect.any(String) as unknown,
      authenticationGeneration: 1,
      verificationRevision: 0,
      verificationInProgress: false,
      verificationStatus: "unverified",
      capabilities: ["live-read", "live-write"],
    });
    expect(JSON.stringify(created)).not.toMatch(
      /ownerDigest|creationRequestId|credentialOperation/,
    );
    expectNoSecretBytes(JSON.stringify(created));
  });
});

async function livePodDataBoundaryFixture(): Promise<{
  readonly podId: string;
  readonly dataId: KnowledgeCapsuleId;
  readonly deps: UiHandlerDeps;
}> {
  const podId = await readyJiraPod();
  const deps: UiHandlerDeps = {
    ...baseDeps(wiring),
    uiDbPath: join(configDir, "ui.db"),
    localKnowledgeEmbeddingRequest: vi.fn(() =>
      Promise.reject(new Error("Unexpected embedding request")),
    ),
  };
  const dataId = "cap-data-control" as KnowledgeCapsuleId;
  const knowledge = openKnowledgeStoreForDeps(deps);
  try {
    createCapsule(knowledge.store, {
      id: dataId,
      displayName: "Data control",
      tags: [],
      retrievalEffort: "default",
      outputMode: "snippets",
      answerGroundingPolicy: "require-citations",
      modelUsePolicy: standardPodModelUsePolicy(),
      embeddingModelIdentity: {
        provider: "openai",
        modelId: "text-embedding-3-small",
        vectorDimensions: 1536,
        vectorMetric: "cosine",
      },
      lifecycleState: "ready",
      storageReference: "capsules/cap-data-control",
    });
  } finally {
    knowledge.close();
  }
  await closeServer();
  ({ server, port } = await buildServer(deps));
  return { podId, dataId, deps };
}

describe("Jira Live Pod direct Data-surface isolation", () => {
  it.each([
    { method: "GET", suffix: "" },
    { method: "POST", suffix: "/index" },
    { method: "POST", suffix: "/reindex" },
    { method: "POST", suffix: "/connection" },
    { method: "POST", suffix: "/export" },
  ])(
    "rejects $method capsule$suffix for an actual verified Live Pod",
    async ({ method, suffix }) => {
      const { podId, dataId, deps } = await livePodDataBoundaryFixture();
      const probeCount = fakePortRequests.length;
      const response = await browser.fetch(
        `${baseUrl()}/api/local-knowledge/capsules/${encodeURIComponent(podId)}${suffix}`,
        {
          method,
          headers: csrfHeaders(),
          ...(method === "GET"
            ? {}
            : {
                body: JSON.stringify(
                  suffix === "/connection"
                    ? { scope: { kind: "folder", rootPath: configDir, recursive: true } }
                    : {},
                ),
              }),
        },
      );
      expect(response.status).toBe(404);
      expect((await response.json()) as unknown).toMatchObject({ error: { code: "NOT_FOUND" } });
      expect(fakePortRequests).toHaveLength(probeCount);
      expect(deps.localKnowledgeEmbeddingRequest).not.toHaveBeenCalled();
      const knowledge = openKnowledgeStoreForDeps(deps);
      try {
        expect(listCapsules(knowledge.store).map((capsule) => capsule.id)).toEqual([dataId]);
        expect(
          knowledge.store._internal.db.prepare("SELECT COUNT(*) AS count FROM indexing_jobs").get(),
        ).toMatchObject({ count: 0 });
      } finally {
        knowledge.close();
      }
    },
  );

  it("refuses mixed Live/Data membership and preserves Data after direct Live credential deletion", async () => {
    const otherPodId = await readyJiraPod();
    const { podId, dataId, deps } = await livePodDataBoundaryFixture();
    const bound = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const other = await updatedJiraChat(jiraChat(), { jiraPodId: otherPodId });
    const otherBefore = structuredClone(fixtureStore.findChatById(other.id));
    const otherCredential = credentialForPod(otherPodId);
    const credential = credentialForPod(podId);
    const grants = [bound, other].map((chat) => retainedChatReadGrant(chat));
    const probeCount = fakePortRequests.length;
    const createSet = (capsuleIds: readonly string[]): Promise<Response> =>
      browser.fetch(`${baseUrl()}/api/local-knowledge/capsule-sets`, {
        method: "POST",
        headers: csrfHeaders(),
        body: JSON.stringify({ displayName: "Boundary control", capsuleIds }),
      });
    expect((await createSet([dataId, podId])).status).toBe(404);
    const afterDenied = await browser.fetch(`${baseUrl()}/api/local-knowledge/capsule-sets`);
    expect((await afterDenied.json()) as unknown).toMatchObject({ capsuleSets: [] });
    const dataSet = await createSet([dataId]);
    expect(dataSet.status).toBe(201);
    expect((await dataSet.json()) as unknown).toMatchObject({
      capsuleSet: { capsuleIds: [dataId], capsuleCount: 1 },
    });
    const dataRead = await browser.fetch(`${baseUrl()}/api/local-knowledge/capsules/${dataId}`);
    expect(dataRead.status).toBe(200);
    const dataBefore: unknown = await dataRead.json();
    expect(dataBefore).toMatchObject({ capsule: { id: dataId } });
    const dataIndex = await browser.fetch(
      `${baseUrl()}/api/local-knowledge/capsules/${dataId}/index`,
      {
        method: "POST",
        headers: csrfHeaders(),
        body: "{}",
      },
    );
    // The Data route admits this identity, then correctly rejects its empty source set.
    expect(dataIndex.status).toBe(409);
    const readDataCollections = (): Promise<readonly unknown[]> =>
      Promise.all(
        ["capsules", "capsule-sets"].map(async (collection): Promise<unknown> => {
          const response = await browser.fetch(`${baseUrl()}/api/local-knowledge/${collection}`);
          expect(response.status).toBe(200);
          return response.json() as Promise<unknown>;
        }),
      );
    const collectionsBefore = await readDataCollections();
    const knowledge = openKnowledgeStoreForDeps(deps);
    try {
      const storedBefore = structuredClone(listCapsules(knowledge.store));
      expect(storedBefore.map((capsule) => capsule.id)).toEqual([dataId]);
      const deleted = await browser.fetch(
        `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(credential.authRef)}`,
        { method: "DELETE", headers: csrfHeaders() },
      );
      expect(deleted.status).toBe(200);
      expect(wiring.custody.getMetadata(credential.authRef)).toBeUndefined();
      expect(fixtureStore.findChatById(bound.id)?.jiraPodBinding).toBeUndefined();
      expect(wiring.custody.getMetadata(otherCredential.authRef)).toEqual(otherCredential);
      expect(fixtureStore.findChatById(other.id)).toEqual(otherBefore);
      expect(grants.map((state) => state())).toEqual(["revoked", "granted"]);
      const afterDelete = await browser.fetch(
        `${baseUrl()}/api/local-knowledge/capsules/${dataId}`,
      );
      expect(afterDelete.status).toBe(200);
      expect((await afterDelete.json()) as unknown).toEqual(dataBefore);
      expect(await readDataCollections()).toEqual(collectionsBefore);
      expect(listCapsules(knowledge.store)).toEqual(storedBefore);
      expect(
        knowledge.store._internal.db.prepare("SELECT COUNT(*) AS count FROM indexing_jobs").get(),
      ).toMatchObject({ count: 0 });
    } finally {
      knowledge.close();
    }
    expect(fakePortRequests).toHaveLength(probeCount);
    expect(deps.localKnowledgeEmbeddingRequest).not.toHaveBeenCalled();
  });
});

// #4353 AC4: a Pod switch, a Pod deletion, a token replacement, a token revocation and an authority
// expiry each invalidate pending work and current grants. One test per case. Each starts from the
// same state: a retained authority, one pending and one current read grant, a queued write approval
// and a turn in flight (an open Jira draft is a tool call in the turn's transcript: no invalidation
// touches it, so it stays as history, but it cannot be executed because its authority and its write
// approval are gone, which is asserted through the approval).
describe("invalidation of pending work and current grants (#4353 AC4)", () => {
  interface Held {
    readonly chat: Chat;
    readonly authority: RetainedAuthority;
    readonly pendingId: string;
    readonly pendingState: () => ChatToolReadGrant["state"] | undefined;
    readonly currentState: () => ChatToolReadGrant["state"] | undefined;
    readonly write: ChatWriteApprovalFixture;
    readonly turn: AbortController;
    readonly release: () => void;
    readonly done: Promise<unknown>;
  }
  type ChatWriteApprovalFixture = NonNullable<
    ReturnType<AtlassianActionApprovalRegistry["getChatWriteApproval"]>
  >;
  function queuedWrite(chat: Chat, authority: RetainedAuthority): ChatWriteApprovalFixture {
    const subject = jiraChatSubject(chat);
    const now = Date.now();
    const entry = {
      subject,
      authority: authority.reference,
      approvalProofDigest: null,
      approval: {
        kind: "jira-chat-write",
        approvalId: randomUUID(),
        chatId: subject.chatId,
        podId: subject.podId,
        bindingGeneration: subject.bindingGeneration,
        authenticationGeneration: subject.authenticationGeneration,
        invocationId: "invocation-ac4",
        operation: "jira.comment",
        actionDigest: "d".repeat(64),
        requestedAt: now,
        expiresAt: now + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
        state: "pending",
      },
    } as const;
    expect(fixtureApprovalRegistry.createChatWriteApproval(entry).ok).toBe(true);
    const retained = fixtureApprovalRegistry.getChatWriteApproval(entry.approval.approvalId);
    if (retained === undefined) throw new Error("Expected the queued write approval");
    return retained;
  }
  async function held(podId: string, withTurn = true): Promise<Held> {
    const chat = await updatedJiraChat(jiraChat(), { jiraPodId: podId });
    const authority = retainedChatAuthority(chat);
    const pendingId = randomUUID();
    const result: Held = {
      chat,
      authority,
      pendingId,
      pendingState: retainedChatReadGrant(chat, false, pendingId),
      currentState: retainedChatReadGrant(chat, true, randomUUID()),
      write: queuedWrite(chat, authority),
      ...(withTurn ? startHeldTurn(chat) : idleTurn()),
    };
    expect(authority().ok).toBe(true);
    expect([result.pendingState(), result.currentState()]).toEqual(["pending", "granted"]);
    expect(result.write.approval.state).toBe("pending");
    expect(result.turn.signal.aborted).toBe(false);
    return result;
  }
  function idleTurn(): {
    readonly turn: AbortController;
    readonly release: () => void;
    readonly done: Promise<unknown>;
  } {
    return { turn: new AbortController(), release: () => undefined, done: Promise.resolve() };
  }
  // The turn honors its own cancellation like a real one: it ends when it is released or aborted.
  function startHeldTurn(chat: Chat): {
    readonly turn: AbortController;
    readonly release: () => void;
    readonly done: Promise<unknown>;
  } {
    const turn = new AbortController();
    let release: () => void = () => undefined;
    const work = new Promise<void>((resolve) => {
      release = resolve;
      turn.signal.addEventListener("abort", () => {
        resolve();
      });
    });
    const done = runSerializedChatTurn(
      { store: fixtureStore },
      chat.id,
      turn.signal,
      () => work,
      turn,
      "test-chat-turn",
    );
    return { turn, release, done };
  }
  // Everything pending or current is gone: the authority, both grants and the queued write approval
  // (which can no longer be accepted or claimed, so the write cannot be executed), and the turn in
  // flight is cancelled.
  async function expectInvalidated(
    h: Held,
    expectation: { readonly cancelsTurn: boolean },
  ): Promise<void> {
    expect(h.authority()).toEqual({ ok: false, reason: "revoked" });
    expect([h.pendingState(), h.currentState()]).toEqual(["revoked", "revoked"]);
    const { approval, subject, authority } = h.write;
    expect(fixtureApprovalRegistry.getChatWriteApproval(approval.approvalId)?.approval.state).toBe(
      "revoked",
    );
    expect(
      fixtureApprovalRegistry.acceptChatWriteApproval(
        approval.approvalId,
        subject,
        authority,
        approval,
        "f".repeat(64),
      ).ok,
    ).toBe(false);
    expect(
      fixtureApprovalRegistry.claimChatWriteApproval(
        approval.approvalId,
        subject,
        authority,
        approval,
      ).ok,
    ).toBe(false);
    expect(h.turn.signal.aborted).toBe(expectation.cancelsTurn);
    h.release();
    await h.done;
  }

  it("a Pod switch invalidates the previous binding's pending work and current grants", async () => {
    const podId = await readyJiraPod();
    const otherPodId = await readyJiraPod();
    const h = await held(podId);
    // The real PATCH route interrupts the turn in flight before the update queues behind it
    // (`jiraPodId` is part of the grounding scope), then revokes the old binding's access.
    const moved = await updatedJiraChat(h.chat, { jiraPodId: otherPodId });
    expect(moved.jiraPodBinding?.podId).toBe(otherPodId);
    await expectInvalidated(h, { cancelsTurn: true });
  });

  it("a Pod deletion invalidates pending work and current grants", async () => {
    const podId = await readyJiraPod();
    const h = await held(podId);
    const response = await browser.fetch(
      `${baseUrl()}/api/atlassian-connectors/credentials/${encodeURIComponent(credentialForPod(podId).authRef)}`,
      { method: "DELETE", headers: csrfHeaders() },
    );
    expect(response.status).toBe(200);
    await expectInvalidated(h, { cancelsTurn: true });
  });

  it("a token replacement invalidates pending work and current grants", async () => {
    const podId = await readyJiraPod();
    const h = await held(podId);
    const response = await updateJiraCredential(credentialForPod(podId).authRef, {
      expectedGeneration: 1,
      apiToken: `${SYNTHETIC_TOKEN}-replacement`,
    });
    expect(response.status).toBe(200);
    await expectInvalidated(h, { cancelsTurn: true });
  });

  it("a token revocation seen as a Jira-authored 401 on a tool call invalidates pending work and current grants", async () => {
    const privateBase = "https://10.23.45.67:8443/context";
    let revoked = false;
    const real = buildAtlassianConnectorCredentialDeps({
      configPath,
      env: vaultEnv(),
      egress: () => undefined,
      onLivePodInvalidated: (podId, generation, correlationId, reason): void => {
        invalidateJiraPodChats(
          fixtureStore,
          podId,
          generation,
          correlationId,
          {
            agentAuthorityRegistry: fixtureAuthorityRegistry,
            atlassianActionApprovalRegistry: fixtureApprovalRegistry,
          },
          reason,
        );
      },
      // After the revocation Jira answers every request with the 401 it authored for an unknown token.
      fetchImpl: (input): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input.toString());
        if (revoked)
          return Promise.resolve(new Response("{}", { status: 401, headers: JIRA_401_HEADERS }));
        return Promise.resolve(
          Response.json(
            url.pathname.endsWith("/serverInfo")
              ? { version: "10.3.26", versionNumbers: [10, 3, 26], deploymentType: "Data Center" }
              : { name: "synthetic-user", key: "synthetic-key", active: true },
          ),
        );
      },
    });
    await rebuild(real);
    const created = await browser.fetch(`${baseUrl()}/api/atlassian-connectors/credentials`, {
      method: "POST",
      headers: csrfHeaders(),
      body: JSON.stringify({
        ...livePodCreateInput(),
        baseUrl: privateBase,
        livePodCreationRequestId: randomUUID(),
      }),
    });
    const { authRef, livePod } = (await created.json()) as AtlassianCredentialMetadata & {
      readonly livePod: { readonly podId: string };
    };
    expect(await (await verifyCredentialRequest(authRef)).json()).toMatchObject({ status: "ok" });
    const h = await held(livePod.podId);
    revoked = true;
    const metadata = real.custody.getMetadata(authRef);
    if (metadata === undefined) throw new Error("Expected the Pod credential");
    // The tool call's own HTTP request meets the 401; the identity read confirms it is Jira's.
    const result = await real.httpBodyPortFactory(
      metadata,
      "revocation-tool-call",
    )({
      method: "GET",
      url: `${privateBase}/rest/api/2/project`,
      timeoutMs: 1000,
      maxBodyBytes: 4096,
    });
    expect(result).toMatchObject({ status: 401 });
    expect(result).not.toHaveProperty("authentication");
    expect(real.custody.getMetadata(authRef)).toMatchObject({
      livePod: { verificationStatus: "auth-failed" },
    });
    await expectInvalidated(h, { cancelsTurn: true });
  });

  it("an expired authority invalidates pending work and current grants", async () => {
    // The real expiry path: the clock moves past the authority's and the approvals' lifetime, and
    // the registries refuse and sweep instead of anyone calling revoke.
    const podId = await readyJiraPod();
    const h = await held(podId, false);
    let now = Date.now();
    const clocked = new AtlassianActionApprovalRegistry(() => now);
    const readEntry = fixtureApprovalRegistry.getChatReadGrant(h.pendingId);
    if (readEntry === undefined || readEntry.grant.subject.kind === "configured-mcp")
      throw new Error("Expected the pending Jira read grant");
    const { approval, subject, authority } = h.write;
    expect(
      clocked.createChatReadGrant({
        ...readEntry,
        grant: {
          ...readEntry.grant,
          requestedAt: now,
          expiresAt: now + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
        },
      }).ok,
    ).toBe(true);
    expect(
      clocked.createChatWriteApproval({
        ...h.write,
        approval: {
          ...approval,
          requestedAt: now,
          expiresAt: now + ATLASSIAN_ACTION_APPROVAL_TTL_MS,
        },
      }).ok,
    ).toBe(true);
    now += ATLASSIAN_ACTION_APPROVAL_TTL_MS + 1;
    // A pending read grant cannot be used any more.
    expect(
      clocked.acceptChatReadGrant(
        h.pendingId,
        readEntry.grant.subject,
        readEntry.authority,
        "b".repeat(64),
      ),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(clocked.getChatReadGrant(h.pendingId)).toBeUndefined();
    // A write waiting for approval is refused, never executed.
    expect(
      clocked.acceptChatWriteApproval(
        approval.approvalId,
        subject,
        authority,
        approval,
        "f".repeat(64),
      ).ok,
    ).toBe(false);
    expect(
      clocked.claimChatWriteApproval(approval.approvalId, subject, authority, approval).ok,
    ).toBe(false);
    expect(clocked.getChatWriteApproval(approval.approvalId)).toBeUndefined();
    // The authority itself reports the expiry and drops its record.
    const afterExpiry = new Date(now).toISOString();
    expect(h.authority(afterExpiry)).toEqual({ ok: false, reason: "expired" });
    expect(h.authority(afterExpiry).ok).toBe(false);
  });
});

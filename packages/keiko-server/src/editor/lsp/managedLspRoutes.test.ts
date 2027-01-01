import { createPairedBrowserFixture } from "../../test-support/paired-browser.js";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ManagedLspLanguage,
  ManagedLspProcessHealthSnapshot,
  ManagedLspRuntimeConfiguration,
  ManagedLspShellConfiguration,
} from "@oscharko-dev/keiko-contracts";

import { createWorkspaceMutexRegistry } from "../../task-workspace/mutex.js";
import type { WorkspaceRootAccessOutcome } from "../../task-workspace/workspace-root-access.js";
import { buildCspHeader } from "../../csp.js";
import { buildRedactor, createInMemoryUiStore, type UiHandlerDeps } from "../../index.js";
import { createRunRegistry } from "../../runs.js";
import { createUiServer, UI_HOST } from "../../server.js";
import {
  createManagedLspActivationStore,
  managedLspWorkspaceFingerprint,
} from "./managedLspActivationStore.js";
import { createManagedLspControlService } from "./managedLspControl.js";
import { currentManagedLspHealth, projectManagedLspLiveLanguages } from "./managedLspRoutes.js";

let server: Server;
let staticRoot: string;
let workspaceRoot: string;
let stateDir: string;
let port: number;
let browser: ReturnType<typeof createPairedBrowserFixture>;
const dispose = vi.fn(() => Promise.resolve());

async function listen(srv: Server): Promise<number> {
  await new Promise<void>((resolve) => srv.listen(0, UI_HOST, resolve));
  return (srv.address() as AddressInfo).port;
}

async function closeServer(srv: Server = server): Promise<void> {
  await new Promise<void>((resolve) =>
    srv.close(() => {
      resolve();
    }),
  );
}

async function buildServer(handlerDeps: UiHandlerDeps): Promise<{ server: Server; port: number }> {
  const pairedDeps = { ...handlerDeps, codingAppSessionChannel: browser.channel };
  const probe = createUiServer({
    staticRoot,
    csp: buildCspHeader([]),
    port: 0,
    handlerDeps: pairedDeps,
  });
  const chosenPort = await listen(probe);
  await closeServer(probe);
  const next = createUiServer({
    staticRoot,
    csp: buildCspHeader([]),
    port: chosenPort,
    handlerDeps: pairedDeps,
  });
  await new Promise<void>((resolve) => next.listen(chosenPort, UI_HOST, resolve));
  return { server: next, port: chosenPort };
}

function baseUrl(): string {
  return `http://${UI_HOST}:${String(port)}`;
}

function baseDeps(): UiHandlerDeps {
  const store = createInMemoryUiStore();
  store.createProject(workspaceRoot);
  const managedLspControl = createManagedLspControlService({
    store: createManagedLspActivationStore({ stateDir }),
    processEnv: {},
    provisioning: () => true,
    disposePoolEntry: dispose,
    workspaceTrust: () => "trusted",
    runtimeApproved: (_language, runtimeId) => runtimeId.endsWith("-lsp"),
    configurationSafe: () => true,
    projectEvidence: () => "projected",
    mutex: createWorkspaceMutexRegistry(),
    now: () => 1_725_000_000_000,
  });
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: {
      put: () => "",
      list: () => [],
      get: () => undefined,
      delete: () => undefined,
    },
    env: {},
    redactor: buildRedactor({}),
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    managedLspControl,
  };
}

beforeEach(async () => {
  browser = createPairedBrowserFixture();
  staticRoot = await realpath(await mkdtemp(join(tmpdir(), "keiko-managed-lsp-static-")));
  workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), "keiko-managed-lsp-workspace-")));
  stateDir = await realpath(await mkdtemp(join(tmpdir(), "keiko-managed-lsp-state-")));
  dispose.mockClear();
  const built = await buildServer(baseDeps());
  server = built.server;
  port = built.port;
});

afterEach(async () => {
  await closeServer();
  await Promise.all(
    [staticRoot, workspaceRoot, stateDir].map((path) => rm(path, { recursive: true, force: true })),
  );
});

async function snapshot(): Promise<Response> {
  return browser.fetch(
    `${baseUrl()}/api/editor/lsp/settings?root=${encodeURIComponent(workspaceRoot)}`,
  );
}

async function mutation(
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  return browser.fetch(`${baseUrl()}/api/editor/lsp/settings`, {
    method: "PUT",
    headers: {
      "Content-Type": "application/json",
      "X-Keiko-CSRF": "1",
      ...headers,
    },
    body: JSON.stringify(body),
  });
}

interface InitialConfigurationFixture {
  readonly revision: number;
  readonly etag: string;
  readonly configuration: ManagedLspRuntimeConfiguration;
}

async function initialConfigurationFor(
  language: ManagedLspLanguage,
): Promise<InitialConfigurationFixture> {
  const response = await snapshot();
  const body = (await response.json()) as {
    readonly revision: number;
    readonly etag: string;
    readonly configurationDefaults: readonly ManagedLspRuntimeConfiguration[];
  };
  const configuration = body.configurationDefaults.find((entry) => entry.language === language);
  if (configuration === undefined) throw new Error("missing server-owned configuration default");
  return { revision: body.revision, etag: body.etag, configuration };
}

async function expectInvalidInitialConfiguration(
  language: ManagedLspLanguage,
  fixture: InitialConfigurationFixture,
): Promise<void> {
  const response = await mutation(
    {
      root: workspaceRoot,
      language,
      action: "configure",
      expectedRevision: fixture.revision,
      configuration: {
        ...fixture.configuration,
        runtime: { kind: "operatorApproved", runtimeId: "SENTINEL_SECRET_UNAPPROVED" },
      },
    },
    { "If-Match": fixture.etag, "Idempotency-Key": `invalid-initial-${language}` },
  );
  expect(response.status).toBe(400);
  expect(await response.text()).not.toContain("SENTINEL_SECRET");
}

async function acceptInitialConfiguration(
  language: ManagedLspLanguage,
  fixture: InitialConfigurationFixture,
): Promise<void> {
  const response = await mutation(
    {
      root: workspaceRoot,
      language,
      action: "configure",
      expectedRevision: fixture.revision,
      configuration: fixture.configuration,
    },
    { "If-Match": fixture.etag, "Idempotency-Key": `accept-initial-${language}` },
  );
  expect(response.status).toBe(200);
}

async function expectInitialRestartProjection(language: ManagedLspLanguage): Promise<void> {
  const projected = (await (await snapshot()).json()) as {
    readonly languages: readonly {
      readonly language: string;
      readonly state: string;
      readonly reasonCode: string;
    }[];
    readonly settings: readonly {
      readonly language: string;
      readonly restartRequired: boolean;
      readonly restartFields: readonly string[];
    }[];
  };
  expect(projected.languages.find((entry) => entry.language === language)).toMatchObject({
    state: "restartRequired",
    reasonCode: "RESTART_REQUIRED",
  });
  expect(projected.settings.find((entry) => entry.language === language)).toMatchObject({
    restartRequired: true,
    restartFields: ["runtime", "settings"],
  });
}

async function expectStaleInitialConfiguration(
  language: ManagedLspLanguage,
  fixture: InitialConfigurationFixture,
): Promise<void> {
  const response = await mutation(
    {
      root: workspaceRoot,
      language,
      action: "configure",
      expectedRevision: fixture.revision,
      configuration: fixture.configuration,
    },
    { "If-Match": fixture.etag, "Idempotency-Key": `stale-initial-${language}` },
  );
  expect(response.status).toBe(412);
  expect(await response.json()).toMatchObject({ error: { code: "STALE_REVISION" } });
}

function activateBody(expectedRevision = 0): Record<string, unknown> {
  return { root: workspaceRoot, language: "python", action: "activate", expectedRevision };
}

function shellConfigureBody(etag: string): Record<string, unknown> {
  const configuration: ManagedLspShellConfiguration = {
    schemaVersion: "1",
    language: "shell",
    revision: 0,
    etag,
    activation: "enabled",
    runtime: { kind: "operatorApproved", runtimeId: "shell-lsp" },
    provenance: {
      activation: "workspace",
      runtime: "operatorProvisioning",
      settings: "workspace",
    },
    restartRequired: false,
    restartFields: [],
    settings: {
      dialect: "posix",
      sourcePolicy: "workspaceOnly",
      shellCheck: {
        mode: "workspace",
        severity: "info",
        excludedCodes: ["SC1090"],
        includePaths: [],
        externalSources: false,
      },
    },
  };
  return {
    root: workspaceRoot,
    language: "shell",
    action: "configure",
    expectedRevision: 0,
    configuration,
  };
}

function healthSnapshot(
  status: ManagedLspProcessHealthSnapshot["status"],
  failureCount: number,
): ManagedLspProcessHealthSnapshot {
  return {
    schemaVersion: "1",
    managerId: "managed-shell",
    language: "shell",
    status,
    restartCount: 0,
    configurationRevision: 0,
    negotiatedOperations: ["diagnostics"],
    lastTransitionTimestampMs: 1,
    pendingRequestCount: 0,
    requestCount: 1,
    successCount: failureCount === 0 ? 1 : 0,
    timeoutCount: 0,
    cancellationCount: 0,
    failureCount,
    latency: {
      count: 1,
      totalMs: 1,
      maximumMs: 1,
      lessThanOrEqual10Ms: 1,
      lessThanOrEqual50Ms: 0,
      lessThanOrEqual250Ms: 0,
      lessThanOrEqual1Second: 0,
      greaterThan1Second: 0,
    },
  };
}

async function mutationWithHost(host: string): Promise<number> {
  const body = JSON.stringify(activateBody());
  return new Promise<number>((resolve, reject) => {
    const req = request(
      {
        host: UI_HOST,
        port,
        path: "/api/editor/lsp/settings",
        method: "PUT",
        headers: {
          Host: host,
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(body),
          "X-Keiko-CSRF": "1",
          "If-Match": '"lspcfg-0-aaaaaaaaaaaaaaaa"',
          "Idempotency-Key": "foreign-host",
        },
      },
      (response) => {
        response.resume();
        response.on("end", () => {
          resolve(response.statusCode ?? 0);
        });
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("managed LSP same-origin control routes", () => {
  it("returns a default-off, no-store snapshot and ETag for all five languages", async () => {
    const response = await snapshot();
    const body = (await response.json()) as {
      readonly storeState: string;
      readonly languages: readonly { readonly state: string }[];
      readonly settings: readonly { readonly workspaceActivation: string }[];
      readonly configurations: readonly unknown[];
      readonly configurationDefaults: readonly {
        readonly language: string;
        readonly runtime: { readonly kind: string; readonly runtimeId: string };
        readonly provenance: {
          readonly activation: string;
          readonly runtime: string;
          readonly settings: string;
        };
      }[];
      readonly health: readonly unknown[];
      readonly providerMetadata: readonly {
        readonly language: string;
        readonly configurationSource: string;
        readonly runtimeIdentitySource: string;
      }[];
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("etag")).toMatch(/^"lspcfg-0-/u);
    expect(body.storeState).toBe("absent");
    expect(body.languages).toHaveLength(5);
    expect(body.languages.every((entry) => entry.state === "disabled")).toBe(true);
    expect(body.settings.every((entry) => entry.workspaceActivation === "unset")).toBe(true);
    expect(body.configurations).toEqual([]);
    expect(body.configurationDefaults.map((entry) => entry.language)).toEqual([
      "python",
      "go",
      "shell",
      "java",
      "rust",
    ]);
    expect(
      body.configurationDefaults.every(
        (entry) =>
          entry.runtime.kind === "operatorApproved" &&
          entry.runtime.runtimeId === `${entry.language}-lsp` &&
          entry.provenance.activation === "workspace" &&
          entry.provenance.runtime === "operatorProvisioning" &&
          entry.provenance.settings === "builtInDefault",
      ),
    ).toBe(true);
    expect(body.health).toEqual([]);
    expect(body.providerMetadata).toEqual([
      {
        language: "python",
        configurationSource: "workspaceConfiguration",
        runtimeIdentitySource: "interpreter",
      },
    ]);
  });

  it("surfaces a project-level pyproject.toml as the reported configuration precedence", async () => {
    await writeFile(
      join(workspaceRoot, "pyproject.toml"),
      "[tool.pyright]\ntypeCheckingMode='basic'\n",
    );

    const response = await snapshot();
    const body = (await response.json()) as {
      readonly providerMetadata: readonly {
        readonly language: string;
        readonly configurationSource: string;
      }[];
    };

    expect(body.providerMetadata).toEqual([
      {
        language: "python",
        configurationSource: "pyproject",
        runtimeIdentitySource: "interpreter",
      },
    ]);
  });

  it("accepts a revision-guarded explicit restart after activation", async () => {
    const initial = await snapshot();
    const etag = initial.headers.get("etag") ?? "";
    const activated = await mutation(activateBody(), {
      "If-Match": etag,
      "Idempotency-Key": "activate-before-restart",
    });
    const activatedBody = (await activated.json()) as { readonly etag: string };

    const restarted = await mutation(
      { root: workspaceRoot, language: "python", action: "restart", expectedRevision: 1 },
      { "If-Match": activatedBody.etag, "Idempotency-Key": "explicit-restart" },
    );

    expect(restarted.status).toBe(200);
    expect(await restarted.json()).toMatchObject({ kind: "ok", changed: true, revision: 2 });
    expect(dispose).toHaveBeenLastCalledWith(workspaceRoot, "python");
  });

  it("inherits the central JSON and CSRF gate for writes", async () => {
    const response = await browser.fetch(`${baseUrl()}/api/editor/lsp/settings`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(activateBody()),
    });

    expect(response.status).toBe(403);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("rejects a foreign Origin before the route is dispatched", async () => {
    const response = await mutation(activateBody(), {
      Origin: "https://attacker.invalid",
      "If-Match": '"lspcfg-0-aaaaaaaaaaaaaaaa"',
      "Idempotency-Key": "foreign-origin",
    });

    expect(response.status).toBe(403);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("rejects a non-loopback Host before the route is dispatched", async () => {
    const status = await mutationWithHost("attacker.invalid");

    expect(status).toBe(403);
    expect(dispose).not.toHaveBeenCalled();
  });

  it("accepts an activation once, replays it idempotently, and returns no request content", async () => {
    const current = await snapshot();
    const etag = current.headers.get("etag") ?? "";
    const headers = { "If-Match": etag, "Idempotency-Key": "activate-python-route" };

    const accepted = await mutation(activateBody(), headers);
    const replay = await mutation(activateBody(), headers);
    const acceptedText = await accepted.text();

    expect(accepted.status).toBe(200);
    expect(replay.status).toBe(200);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(acceptedText).not.toContain(workspaceRoot);
    expect(acceptedText).not.toContain("activate-python-route");
  });

  it("returns a typed stale-revision conflict without state, evidence, or process side effects", async () => {
    const initial = await snapshot();
    const etag = initial.headers.get("etag") ?? "";
    await mutation(activateBody(), { "If-Match": etag, "Idempotency-Key": "first-route-write" });
    const before = (await (await snapshot()).json()) as { readonly evidenceCount: number };

    const stale = await mutation(
      { ...activateBody(), action: "deactivate" },
      { "If-Match": etag, "Idempotency-Key": "stale-route-write" },
    );
    const after = (await (await snapshot()).json()) as { readonly evidenceCount: number };

    expect(stale.status).toBe(412);
    expect(await stale.json()).toMatchObject({ error: { code: "STALE_REVISION" } });
    expect(after.evidenceCount).toBe(before.evidenceCount);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["forged same-revision", false],
    ["cross-root", true],
  ])(
    "rejects a %s ETag without state, evidence, or process side effects",
    async (_label, crossRoot) => {
      const etag = crossRoot
        ? `"lspcfg-0-${managedLspWorkspaceFingerprint(staticRoot).slice(0, 24)}"`
        : '"lspcfg-0-aaaaaaaaaaaaaaaa"';
      const before = (await (await snapshot()).json()) as {
        readonly revision: number;
        readonly evidenceCount: number;
      };

      const response = await mutation(activateBody(), {
        "If-Match": etag,
        "Idempotency-Key": `reject-${_label}`,
      });
      const after = (await (await snapshot()).json()) as {
        readonly revision: number;
        readonly evidenceCount: number;
      };

      expect(response.status).toBe(412);
      expect(await response.json()).toMatchObject({ error: { code: "STALE_REVISION" } });
      expect(after).toMatchObject(before);
      expect(dispose).not.toHaveBeenCalled();
    },
  );

  it("preserves a persisted restart requirement when pool disposal removes live health", async (): Promise<void> => {
    const control = createManagedLspControlService({
      store: createManagedLspActivationStore({ stateDir }),
      processEnv: {},
      provisioning: () => true,
      disposePoolEntry: () => Promise.resolve(),
      workspaceTrust: () => "trusted",
      runtimeApproved: () => true,
      configurationSafe: () => true,
      projectEvidence: () => "projected",
      mutex: createWorkspaceMutexRegistry(),
    });
    const initial = await control.read(workspaceRoot);
    await control.mutate({
      action: "configure",
      actorClass: "localHuman",
      expectedRevision: 0,
      expectedEtag: initial.etag,
      idempotencyKey: "configure-with-disposed-health",
      language: "shell",
      root: workspaceRoot,
      configuration: shellConfigureBody(initial.etag).configuration as ManagedLspShellConfiguration,
    });

    const raw = await control.read(workspaceRoot);
    const shell = projectManagedLspLiveLanguages(raw, []).find(
      (entry) => entry.ok && entry.language === "shell",
    );

    expect(shell).toMatchObject({ state: "restartRequired", reasonCode: "RESTART_REQUIRED" });
  });

  // Saving settings disposes the running server; its last health sample stays in the list.
  it("treats a disposed runtime as gone, so a saved change asks for the restart", async (): Promise<void> => {
    const control = createManagedLspControlService({
      store: createManagedLspActivationStore({ stateDir }),
      processEnv: {},
      provisioning: () => true,
      disposePoolEntry: () => Promise.resolve(),
      workspaceTrust: () => "trusted",
      runtimeApproved: () => true,
      configurationSafe: () => true,
      projectEvidence: () => "projected",
      mutex: createWorkspaceMutexRegistry(),
    });
    const initial = await control.read(workspaceRoot);
    await control.mutate({
      action: "configure",
      actorClass: "localHuman",
      expectedRevision: 0,
      expectedEtag: initial.etag,
      idempotencyKey: "configure-with-a-disposed-sample",
      language: "shell",
      root: workspaceRoot,
      configuration: shellConfigureBody(initial.etag).configuration as ManagedLspShellConfiguration,
    });

    const raw = await control.read(workspaceRoot);
    const shell = projectManagedLspLiveLanguages(raw, [healthSnapshot("DISPOSED", 0)]).find(
      (entry) => entry.ok && entry.language === "shell",
    );

    expect(shell).toMatchObject({ state: "restartRequired", reasonCode: "RESTART_REQUIRED" });
    // The response drops the sample too: the card must not show the old server's counts.
    expect(currentManagedLspHealth(raw, [healthSnapshot("DISPOSED", 0)])).toEqual([]);
    expect(currentManagedLspHealth(raw, [healthSnapshot("READY", 0)])).toHaveLength(1);
  });

  // A disposal that could not confirm the process is gone keeps the entry and blocks a new server.
  it("keeps a disposed runtime visible as degraded when no restart is pending", async (): Promise<void> => {
    const control = createManagedLspControlService({
      store: createManagedLspActivationStore({ stateDir }),
      processEnv: {},
      provisioning: () => true,
      disposePoolEntry: () => Promise.resolve(),
      workspaceTrust: () => "trusted",
      runtimeApproved: () => true,
      configurationSafe: () => true,
      projectEvidence: () => "projected",
      mutex: createWorkspaceMutexRegistry(),
    });
    const initial = await control.read(workspaceRoot);
    await control.mutate({
      action: "configure",
      actorClass: "localHuman",
      expectedRevision: 0,
      expectedEtag: initial.etag,
      idempotencyKey: "configure-then-nothing-pending",
      language: "shell",
      root: workspaceRoot,
      configuration: shellConfigureBody(initial.etag).configuration as ManagedLspShellConfiguration,
    });
    const raw = await control.read(workspaceRoot);
    const settled = {
      ...raw,
      settings: raw.settings.map((entry) => ({ ...entry, restartRequired: false })),
    };

    const shell = projectManagedLspLiveLanguages(settled, [healthSnapshot("DISPOSED", 0)]).find(
      (entry) => entry.ok && entry.language === "shell",
    );

    expect(shell).toMatchObject({ state: "degraded" });
  });

  it.each(["python", "go", "shell", "java", "rust"] as const)(
    "accepts the first server-owned %s configuration and preserves all write guards",
    async (language: ManagedLspLanguage): Promise<void> => {
      const fixture = await initialConfigurationFor(language);
      await expectInvalidInitialConfiguration(language, fixture);
      await acceptInitialConfiguration(language, fixture);
      await expectInitialRestartProjection(language);
      await expectStaleInitialConfiguration(language, fixture);
    },
  );

  it.each([
    ["CRASHED", 1, "unhealthy", "RUNTIME_UNHEALTHY"],
    ["READY", 1, "degraded", "RUNTIME_DEGRADED"],
  ] as const)(
    "preserves %s runtime health ahead of restart-required status",
    async (runtimeStatus, failureCount, expectedState, expectedReason) => {
      const control = createManagedLspControlService({
        store: createManagedLspActivationStore({ stateDir }),
        processEnv: {},
        provisioning: () => true,
        disposePoolEntry: () => Promise.resolve(),
        workspaceTrust: () => "trusted",
        runtimeApproved: () => true,
        configurationSafe: () => true,
        projectEvidence: () => "projected",
        mutex: createWorkspaceMutexRegistry(),
      });
      const initial = await control.read(workspaceRoot);
      await control.mutate({
        action: "configure",
        actorClass: "localHuman",
        expectedRevision: 0,
        expectedEtag: initial.etag,
        idempotencyKey: `configure-health-${runtimeStatus}`,
        language: "shell",
        root: workspaceRoot,
        configuration: shellConfigureBody(initial.etag)
          .configuration as ManagedLspShellConfiguration,
      });
      const raw = await control.read(workspaceRoot);
      const shell = projectManagedLspLiveLanguages(raw, [
        healthSnapshot(runtimeStatus, failureCount),
      ]).find((entry) => entry.ok && entry.language === "shell");

      expect(shell).toMatchObject({ state: expectedState, reasonCode: expectedReason });
    },
  );

  it("configures Shell through the route and surfaces the negotiated dialect and ShellCheck mode", async () => {
    const initial = await snapshot();
    const etag = initial.headers.get("etag") ?? "";

    const configured = await mutation(shellConfigureBody(etag), {
      "If-Match": etag,
      "Idempotency-Key": "configure-shell-route",
    });
    const body = (await (await snapshot()).json()) as {
      readonly configurations: readonly {
        readonly language: string;
        readonly settings: {
          readonly dialect: string;
          readonly shellCheck: { readonly mode: string; readonly severity: string };
        };
      }[];
    };

    expect(configured.status).toBe(200);
    const shellConfiguration = body.configurations.find((entry) => entry.language === "shell");
    expect(shellConfiguration).toMatchObject({
      settings: {
        dialect: "posix",
        shellCheck: { mode: "workspace", severity: "info" },
      },
    });
  });

  it("bounds and strictly validates mutation bodies without reflecting sentinel content", async () => {
    const response = await mutation(
      { ...activateBody(), unknown: `SENTINEL_SECRET_${"x".repeat(70_000)}` },
      {
        "If-Match": '"lspcfg-0-aaaaaaaaaaaaaaaa"',
        "Idempotency-Key": "oversized-body",
      },
    );
    const text = await response.text();

    expect(response.status).toBe(413);
    expect(text).not.toContain("SENTINEL_SECRET");
    expect(dispose).not.toHaveBeenCalled();
  });

  it("rejects a drifted managed-LSP request envelope before control side effects", async () => {
    const current = await snapshot();
    const response = await mutation(
      { ...activateBody(), transportHint: "browser-owned-drift" },
      {
        "If-Match": current.headers.get("etag") ?? "",
        "Idempotency-Key": "drifted-envelope",
      },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    expect(dispose).not.toHaveBeenCalled();
  });

  it("fails closed after the selected workspace is deleted", async () => {
    await rm(workspaceRoot, { recursive: true, force: true });

    const response = await snapshot();

    expect(response.status).toBe(400);
    expect(dispose).not.toHaveBeenCalled();
  });

  // The composed resolver answers a revoked root with an explicit "denied" decision rather than a
  // bare absence, so these fixtures model revocation the way production reports it.
  const revokedRootAccess = (): WorkspaceRootAccessOutcome => ({ decision: "denied" });

  // #3347 consumer-boundary hardening: resolveRequestRoot's admission is a single point-in-time
  // check, so both routes re-prove authority a second time immediately before their effect (GET's
  // read, PUT's mutate()) via requestRootAccessResolver. These isolate that SECOND re-proof from
  // the coarse "root never resolved" case above by keeping admission itself successful and denying
  // only the follow-up resolver -- the only way to prove the second check is load-bearing on its
  // own, not merely redundant with the first.
  it("fails closed when the second re-proof denies authority immediately before the GET read", async () => {
    const denied = baseDeps();
    const control = denied.managedLspControl;
    if (control === undefined) throw new Error("missing managed LSP control fixture");
    const read = vi.fn((realRoot: string) => control.read(realRoot));
    await closeServer();
    const built = await buildServer({
      ...denied,
      managedLspControl: { ...control, read },
      workspaceRootAccessResolver: revokedRootAccess,
    });
    server = built.server;
    port = built.port;

    const response = await snapshot();

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "DENIED" } });
    // A 403 alone would still pass with the governed read already executed on the admission-time
    // capability. The denial must land BEFORE the effect, so the read spy stays untouched.
    expect(read).not.toHaveBeenCalled();
  });

  it("fails closed when the second re-proof denies authority immediately before the mutation effect", async () => {
    const current = await snapshot();
    const etag = current.headers.get("etag") ?? "";
    await closeServer();
    const built = await buildServer({
      ...baseDeps(),
      workspaceRootAccessResolver: revokedRootAccess,
    });
    server = built.server;
    port = built.port;

    const response = await mutation(activateBody(), {
      "If-Match": etag,
      "Idempotency-Key": "denied-second-reproof",
    });

    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: { code: "DENIED" } });
    expect(dispose).not.toHaveBeenCalled();
  });
});

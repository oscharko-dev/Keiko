import type { Page, Route } from "@playwright/test";
import { describe, expect, it } from "vitest";
import {
  isCodingWorkbenchModel,
  isToolCallingVerificationFresh,
  type ModelCapability,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import {
  EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS,
  parseEditorAgentSnapshotRequest,
  type EditorAgentSessionSnapshot,
} from "@oscharko-dev/keiko-contracts/editor-agent";
import { validateCodingWorkbenchRuntimeQuestionsChannelPayload } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-questions";

import {
  activeWorkspace,
  createRuntimeFixture,
  FIXTURE_RUN_ID,
} from "./coding-workbench-live-runtime-fixtures.js";
import {
  handleEditorSnapshotRoute,
  installRuntimeRoutes,
  parseFixtureEditorSnapshotRequest,
} from "./coding-workbench-live-runtime-routes.js";

type RouteFulfillOptions = NonNullable<Parameters<Route["fulfill"]>[0]>;

interface CapturedRoute {
  readonly route: Route;
  readonly fulfillment: () => RouteFulfillOptions | undefined;
}

function capturedRoute(payload: string | null): CapturedRoute {
  let fulfillment: RouteFulfillOptions | undefined;
  const route = {
    request: () => ({
      method: (): string => "POST",
      postData: (): string | null => payload,
    }),
    fulfill: (options: RouteFulfillOptions): Promise<void> => {
      fulfillment = options;
      return Promise.resolve();
    },
  } as unknown as Route;
  return { route, fulfillment: () => fulfillment };
}

function editorSnapshot(): EditorAgentSessionSnapshot {
  return {
    schemaVersion: "1",
    sessionId: "fixture-editor-session",
    windowId: "fixture-editor-window",
    workspaceRoot: "/fixture-workspace",
    activePaneId: "pane-1",
    panes: [{ paneId: "pane-1", activeFile: null, openFiles: [] }],
    dirtyFiles: [],
    activeFile: null,
    cursor: null,
    selection: null,
    diagnosticsSummary: null,
    textMode: "none",
    updatedAt: 1,
  };
}

const PASSIVE_REQUESTS = [
  { schemaVersion: "1", kind: "buffer-snapshot", snapshot: editorSnapshot() },
  {
    schemaVersion: "1",
    kind: "buffer-release",
    sessionId: "fixture-editor-session",
    bufferSnapshotCapability: "A".repeat(EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS),
  },
];

describe("parseFixtureEditorSnapshotRequest", (): void => {
  it.each(PASSIVE_REQUESTS)(
    "does not model passive $kind requests as executable bridge registrations",
    async (request): Promise<void> => {
      expect(parseEditorAgentSnapshotRequest(request).ok).toBe(true);
      const fixture = createRuntimeFixture({});
      const captured = capturedRoute(JSON.stringify(request));
      await handleEditorSnapshotRoute(captured.route, "/api/editor/agent/snapshot", fixture);
      expect(captured.fulfillment()?.status).toBe(400);
      expect(fixture.editorSnapshotRegistrations).toBe(0);
      expect(fixture.validationErrors).toEqual([
        "passive buffer requests are outside the Workbench bridge fixture",
      ]);
    },
  );

  it("keeps existing Workbench bridge snapshot registration", async (): Promise<void> => {
    const fixture = createRuntimeFixture({});
    const snapshot = editorSnapshot();
    const request = capturedRoute(
      JSON.stringify({ schemaVersion: "1", kind: "snapshot", snapshot }),
    );
    await handleEditorSnapshotRoute(request.route, "/api/editor/agent/snapshot", fixture);
    expect(request.fulfillment()?.status).toBe(200);
    expect(fixture.editorSnapshotRegistrations).toBe(1);
    expect(fixture.validationErrors).toEqual([]);
  });

  it("delegates decoded requests to the production contract parser", (): void => {
    expect(parseFixtureEditorSnapshotRequest('{"schemaVersion":"1"}')).toEqual({
      ok: true,
      value: {
        schemaVersion: "1",
        textMode: "none",
      },
    });
  });

  it.each([null, "", '{"schemaVersion":'])(
    "rejects an absent or malformed JSON body (%j)",
    (payload): void => {
      expect(parseFixtureEditorSnapshotRequest(payload)).toEqual({
        ok: false,
        errors: ["request body must contain valid JSON"],
      });
    },
  );

  it("preserves semantic contract validation after JSON decoding", (): void => {
    expect(parseFixtureEditorSnapshotRequest("null")).toEqual({
      ok: false,
      errors: ["request must be an object"],
    });
  });

  it.each([
    ["absent", null],
    ["empty", ""],
    ["syntactically invalid", '{"schemaVersion":'],
  ])("returns 400 and records an %s request body", async (_label, payload): Promise<void> => {
    const fixture = createRuntimeFixture({});
    const request = capturedRoute(payload);

    await expect(
      handleEditorSnapshotRoute(request.route, "/api/editor/agent/snapshot", fixture),
    ).resolves.toBe(true);

    expect(request.fulfillment()).toEqual({
      status: 400,
      contentType: "application/json",
      body: "{}",
    });
    expect(fixture.validationErrors).toEqual(["request body must contain valid JSON"]);
    expect(fixture.editorSnapshotRegistrations).toBe(0);
  });
});

type FixtureRouteHandler = (route: Route) => Promise<void>;

async function installedRuntimeHandler(
  options: Parameters<typeof installRuntimeRoutes>[1] = {},
): Promise<FixtureRouteHandler> {
  let handler: FixtureRouteHandler | undefined;
  const page = {
    route: (pattern: string, installed: FixtureRouteHandler): Promise<void> => {
      if (pattern === "**/api/**") handler = installed;
      return Promise.resolve();
    },
  } as unknown as Page;
  await installRuntimeRoutes(page, options, createRuntimeFixture(options));
  if (handler === undefined) throw new Error("Runtime fixture did not install its API handler");
  return handler;
}

function capturedApiRoute(
  path: string,
  method = "GET",
): CapturedRoute & {
  readonly continued: () => boolean;
} {
  const captured = capturedRoute(null);
  let continued = false;
  const route = {
    request: () => ({
      method: (): string => method,
      url: (): string => `http://fixture.invalid${path}`,
    }),
    fulfill: (options: RouteFulfillOptions): Promise<void> => captured.route.fulfill(options),
    continue: (): Promise<void> => {
      continued = true;
      return Promise.resolve();
    },
  } as unknown as Route;
  return { route, fulfillment: captured.fulfillment, continued: () => continued };
}

describe("installed live runtime model catalog", (): void => {
  it.each(["missing-config", "conversation-not-ready"] as const)(
    "keeps the refreshed catalog and the Workbench profile consistent for %s",
    async (modelBlocker): Promise<void> => {
      const handler = await installedRuntimeHandler({ modelBlocker });
      const profile = capturedApiRoute("/api/coding-sidecar/gateway/profile?modelId=e2e-chat-model");
      const catalog = capturedApiRoute("/api/models?refresh=1");
      await handler(profile.route);
      await handler(catalog.route);

      expect(JSON.parse(profile.fulfillment()?.body as string)).toEqual({
        status: "unavailable",
        reason: modelBlocker,
      });
      const body = JSON.parse(catalog.fulfillment()?.body as string) as {
        models: ModelCapability[];
      };
      if (modelBlocker === "missing-config") expect(body.models).toEqual([]);
      else {
        expect(body.models).toHaveLength(1);
        expect(body.models[0]).toMatchObject({ id: "e2e-chat-model", conversationReady: false });
      }
    },
  );


  it.each(["", "?refresh=1"])(
    "serves a freshly verified ready model for GET /api/models%s",
    async (suffix): Promise<void> => {
      const route = capturedApiRoute(`/api/models${suffix}`);
      const handler = await installedRuntimeHandler();
      await handler(route.route);

      expect(route.continued()).toBe(false);
      expect(route.fulfillment()?.status).toBe(200);
      const body = JSON.parse(route.fulfillment()?.body as string) as { models: ModelCapability[] };
      expect(body.models).toHaveLength(1);
      const model = body.models[0];
      expect(model).toBeDefined();
      if (model === undefined) throw new Error("Runtime fixture did not return a model");
      expect(model.id).toBe("e2e-chat-model");
      expect(model.conversationReady).toBe(true);
      expect(isToolCallingVerificationFresh(model.toolCallingVerification)).toBe(true);
      expect(isCodingWorkbenchModel(model)).toBe(true);
      expect(isCodingWorkbenchModel({ ...model, toolCallingVerification: undefined })).toBe(false);
      expect(isCodingWorkbenchModel({ ...model, conversationReady: false })).toBe(false);
    },
  );

  it("leaves non-GET model requests to the real server", async (): Promise<void> => {
    const route = capturedApiRoute("/api/models", "POST");
    const handler = await installedRuntimeHandler();
    await handler(route.route);
    expect(route.continued()).toBe(true);
    expect(route.fulfillment()).toBeUndefined();
  });
});

describe("installed live runtime repository reads", (): void => {
  it("registers the source repository modeled by the active workspace", async (): Promise<void> => {
    const route = capturedApiRoute("/api/projects");
    await (
      await installedRuntimeHandler()
    )(route.route);
    expect(route.continued()).toBe(false);
    expect(JSON.parse(route.fulfillment()?.body as string)).toMatchObject({
      projects: [{ path: activeWorkspace().instance.repositoryRoot, workspaceAvailable: true }],
    });
  });

  it("serves branches for the modeled source root", async (): Promise<void> => {
    const workspace = activeWorkspace().instance;
    const route = capturedApiRoute(
      `/api/git/branches?root=${encodeURIComponent(workspace.repositoryRoot)}`,
    );
    await (
      await installedRuntimeHandler()
    )(route.route);
    expect(route.continued()).toBe(false);
    expect(JSON.parse(route.fulfillment()?.body as string)).toMatchObject({
      root: workspace.repositoryRoot,
      available: true,
      branches: [{ name: workspace.baseBranch, current: true }],
    });
  });

  it.each([
    "/api/git/branches?root=%2Funmodeled",
    "/api/git/branches",
    "/api/git/branches?root=",
    "/api/git/branches?root=%",
    "/api/git/branches?root=%2Fworkspace%2F",
    "/api/git/branches?root=%2F..%2Fetc",
    "/api/git/status?root=%2Fworkspace",
    "/api/projects",
  ])(
    "leaves unmodeled reads and non-GET mutations to the server: %s",
    async (path): Promise<void> => {
      const route = capturedApiRoute(path, path === "/api/projects" ? "POST" : "GET");
      await (
        await installedRuntimeHandler()
      )(route.route);
      expect(route.continued()).toBe(true);
      expect(route.fulfillment()).toBeUndefined();
    },
  );
});

// Every run read the fixture does not answer goes to the real server, which knows no fixture run and
// refuses it: the Workbench then said its questions could not be read (FU-1220-11.8).
describe("installed live runtime questions", (): void => {
  const questionsPath = `/api/coding-workbench/runtime/runs/${FIXTURE_RUN_ID}/questions`;

  it("answers the fixture run's questions as a paired window without one", async (): Promise<void> => {
    const route = capturedApiRoute(questionsPath, "POST");
    await (
      await installedRuntimeHandler()
    )(route.route);
    expect(route.continued()).toBe(false);
    expect(route.fulfillment()?.status).toBe(200);
    const payload: unknown = JSON.parse(route.fulfillment()?.body as string);
    expect(validateCodingWorkbenchRuntimeQuestionsChannelPayload(payload)).toEqual({
      ok: true,
      value: { session: "active", questions: [] },
    });
  });

  it.each([
    ["GET", questionsPath],
    ["POST", `${questionsPath}/answer`],
    ["POST", "/api/coding-workbench/runtime/runs/other-run/questions"],
  ])("leaves %s %s to the real server", async (method, path): Promise<void> => {
    const route = capturedApiRoute(path, method);
    await (
      await installedRuntimeHandler()
    )(route.route);
    expect(route.continued()).toBe(true);
    expect(route.fulfillment()).toBeUndefined();
  });
});

import { expect, type Page, type Route } from "@playwright/test";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeQuestionsChannelPayload,
  CodingWorkbenchRuntimeReadiness,
  CodingWorkbenchValidationResult,
  EditorAgentSnapshotResponse,
  MemoryAutonomyPolicyWire,
} from "@oscharko-dev/keiko-contracts";
import {
  EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS,
  parseEditorAgentSnapshotRequest,
  type EditorAgentBridgeSnapshotRequest,
  type EditorAgentSnapshotRequest,
} from "@oscharko-dev/keiko-contracts/editor-agent";
import {
  parseCodingWorkbenchRuntimeApprovalDecisionRequest,
  parseCodingWorkbenchRuntimeRetryRequest,
  parseCodingWorkbenchRuntimeStartRequest,
  parseCodingWorkbenchRuntimeStopRequest,
  parseCodingWorkbenchRuntimeTakeoverRequest,
  validateCodingWorkbenchRuntimeReadiness,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import {
  compareCodingWorkbenchModeAuthority,
  resolveEffectiveCodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import { validateCodingWorkbenchCodexAuthSetupRequest } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-codex-auth";
import type { LiveRuntimeFixtureOptions } from "./coding-workbench-live-runtime.js";
import { parsedAutonomyPolicyUpdate } from "./autonomyPolicyRequest.js";
import {
  activeWorkspace,
  approvalReview,
  codexProfile,
  codexSetupPlan,
  eventStream,
  FIXTURE_RUN_ID,
  fulfillJson,
  modelCatalog,
  snapshot,
  sourceProfile,
  type FixtureAuthStatus,
  type RuntimeFixtureState,
} from "./coding-workbench-live-runtime-fixtures.js";
import { multiplexedRunStream, requestedRunStream } from "./workbench-streams.js";

type RuntimeOptions = Required<
  Pick<
    LiveRuntimeFixtureOptions,
    "deploymentCeiling" | "disconnectStreamOnce" | "eventCount" | "runtimeAvailable"
  >
> &
  Pick<
    LiveRuntimeFixtureOptions,
    | "executionLocations"
    | "startRefusalCode"
    | "retryRefusalCode"
    | "startingMcpServerCount"
    | "podTools"
  >;

const FIXTURE_BRIDGE_DECISION_CAPABILITY = "A".repeat(
  EDITOR_AGENT_BRIDGE_DECISION_CAPABILITY_ENCODED_CHARS,
);
const INVALID_EDITOR_SNAPSHOT_JSON = "request body must contain valid JSON";

export function parseFixtureEditorSnapshotRequest(
  payload: string | null,
): CodingWorkbenchValidationResult<EditorAgentSnapshotRequest | EditorAgentBridgeSnapshotRequest> {
  if (payload === null) return { ok: false, errors: [INVALID_EDITOR_SNAPSHOT_JSON] };
  let decoded: unknown;
  try {
    decoded = JSON.parse(payload);
  } catch {
    return { ok: false, errors: [INVALID_EDITOR_SNAPSHOT_JSON] };
  }
  const parsed = parseEditorAgentSnapshotRequest(decoded);
  if (!parsed.ok) return parsed;
  if ("kind" in parsed.value && parsed.value.kind !== "snapshot") {
    return {
      ok: false,
      errors: ["passive buffer requests are outside the Workbench bridge fixture"],
    };
  }
  return { ok: true, value: parsed.value };
}

// The clamp is the product invariant under test, so the fixture must not re-implement it: it uses
// the same contracts resolver the server does. A local copy could drift and let a projection bug
// pass as a server-capped result (#1991).
function effectiveMode(
  requestedMode: CodingWorkbenchMode,
  ceiling: CodingWorkbenchMode,
): CodingWorkbenchMode {
  return resolveEffectiveCodingWorkbenchMode(requestedMode, ceiling);
}

// The product-wide autonomy mode now lives in Settings and reaches the Workbench through this
// policy channel (#2644), so the fixture owns it as server state: a persisted request is stored
// verbatim and the effective mode is always re-derived against the deployment ceiling.
async function handleAutonomyPolicy(
  route: Route,
  ceiling: CodingWorkbenchMode,
  state: { requestedMode: CodingWorkbenchMode; revision: number },
): Promise<void> {
  if (route.request().method() === "PUT") {
    const update = parsedAutonomyPolicyUpdate(route.request().postData());
    if (update === null) {
      // The client parses failures out of the server's `{ error: { code, message } }` envelope; a
      // bare body would degrade to a generic HTTP error here and hide client-side regressions in
      // error-code handling behind a fixture that does not speak the real contract.
      await route.fulfill({
        status: 400,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "INVALID_AUTONOMY_REQUEST",
            message: "The requested autonomy mode is not a supported product mode.",
          },
        }),
      });
      return;
    }
    const exactRevision = update.expectedRevision === state.revision;
    const staleDowngrade =
      update.expectedRevision < state.revision &&
      compareCodingWorkbenchModeAuthority(update.requestedMode, state.requestedMode) < 0;
    if (!exactRevision && !staleDowngrade) {
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({
          error: {
            code: "CONFLICT",
            message: "Memory autonomy policy changed. Reload and retry.",
          },
        }),
      });
      return;
    }
    state.requestedMode = update.requestedMode;
    state.revision += 1;
  }
  const policy: MemoryAutonomyPolicyWire = {
    requestedMode: state.requestedMode,
    effectiveMode: effectiveMode(state.requestedMode, ceiling),
    deploymentCeiling: ceiling,
    revision: state.revision,
  };
  await fulfillJson(route, policy);
}

async function handleProfileRoute(
  route: Route,
  pathname: string,
  authStatus: FixtureAuthStatus,
  modelBlocker: LiveRuntimeFixtureOptions["modelBlocker"],
): Promise<boolean> {
  if (pathname === "/api/coding-sidecar/gateway/profile") {
    const profile =
      modelBlocker === undefined
        ? sourceProfile()
        : { status: "unavailable", reason: modelBlocker };
    await fulfillJson(route, profile);
    return true;
  }
  if (pathname === "/api/coding-workbench/codex-subscription/profile") {
    await fulfillJson(route, codexProfile(authStatus));
    return true;
  }
  return false;
}

async function handleFoundationRoute(
  route: Route,
  pathname: string,
  authStatus: FixtureAuthStatus,
  modelBlocker: LiveRuntimeFixtureOptions["modelBlocker"],
): Promise<boolean> {
  // Restore-time re-verification (release-audit F-09b): restoring surfaces run the #447
  // reconciliation pass before claiming a persisted binding, so the fixture must answer it the
  // way the real server does for a healthy workspace — a report entry re-stamping the binding.
  if (route.request().method() === "POST" && pathname === "/api/task-workspaces/reconciliation") {
    await fulfillJson(route, {
      report: {
        entries: [{ workspaceId: activeWorkspace().instance.workspaceId, status: "healthy" }],
      },
    });
    return true;
  }
  if (route.request().method() !== "GET") return false;
  if (pathname === "/api/models") {
    await fulfillJson(route, modelCatalog(modelBlocker));
    return true;
  }
  // The pairing dimension of readiness (release-audit F-08/RG-12) reads the workspaces endpoint,
  // and an unanswered read is fail-closed to `unknown` — which correctly blocks a run start. This
  // live-runtime fixture models a launcher-paired window, so it must answer like the real paired
  // server does, or the fixture would exercise the blocked path instead of the ready path.
  // The pairing dimension now requires an EXPLICIT assertion (a missing marker fails closed to
  // `unknown`), so this launcher-paired fixture must answer exactly what the real paired server
  // sends — otherwise it would exercise the blocked path instead of the ready one.
  if (pathname === "/api/workspaces") {
    await fulfillJson(route, { session: "paired", manifests: [] });
    return true;
  }
  if (pathname === "/api/task-workspaces/active") {
    await fulfillJson(route, { active: activeWorkspace() });
    return true;
  }
  if (pathname === "/api/task-workspaces") {
    await fulfillJson(route, { instances: [activeWorkspace().instance] });
    return true;
  }
  return handleProfileRoute(route, pathname, authStatus, modelBlocker);
}

async function handleRepositoryFixtureRead(route: Route, pathname: string): Promise<boolean> {
  const workspace = activeWorkspace().instance;
  if (pathname === "/api/projects") {
    await fulfillJson(route, {
      projects: [
        {
          path: workspace.repositoryRoot,
          name: "workspace",
          favorite: false,
          createdAt: 1,
          lastOpenedAt: 1,
          available: true,
          workspaceAvailable: true,
        },
      ],
    });
    return true;
  }
  if (pathname !== "/api/git/branches") return false;
  if (new URL(route.request().url()).searchParams.get("root") !== workspace.repositoryRoot)
    return false;
  await fulfillJson(route, {
    schemaVersion: "1",
    root: workspace.repositoryRoot,
    available: true,
    state: "available",
    branches: [{ name: workspace.baseBranch, headRefHash: "a".repeat(40), current: true }],
    truncated: false,
  });
  return true;
}

async function handleCodexSetupRoute(
  route: Route,
  pathname: string,
  fixture: RuntimeFixtureState,
): Promise<boolean> {
  if (
    route.request().method() !== "POST" ||
    pathname !== "/api/coding-workbench/codex-subscription/setup"
  )
    return false;
  const result = validateCodingWorkbenchCodexAuthSetupRequest(route.request().postDataJSON());
  if (result.ok) {
    await fulfillJson(route, codexSetupPlan(result.value.method));
    return true;
  }
  fixture.validationErrors.push(...result.errors);
  await route.fulfill({ status: 400, contentType: "application/json", body: "{}" });
  return true;
}

export async function handleEditorSnapshotRoute(
  route: Route,
  pathname: string,
  fixture: RuntimeFixtureState,
): Promise<boolean> {
  if (route.request().method() !== "POST" || pathname !== "/api/editor/agent/snapshot") {
    return false;
  }
  const parsed = parseFixtureEditorSnapshotRequest(route.request().postData());
  if (!parsed.ok) {
    fixture.validationErrors.push(...parsed.errors);
    await route.fulfill({ status: 400, contentType: "application/json", body: "{}" });
    return true;
  }
  if (!("kind" in parsed.value)) {
    await fulfillJson(route, { snapshot: null } satisfies EditorAgentSnapshotResponse);
    return true;
  }
  fixture.editorSnapshotRegistrations += 1;
  const response: EditorAgentSnapshotResponse = {
    snapshot: parsed.value.snapshot,
    bridgeDecisionCapability:
      parsed.value.bridgeDecisionCapability ?? FIXTURE_BRIDGE_DECISION_CAPABILITY,
  };
  await fulfillJson(route, response);
  return true;
}

async function parsedRequest<T extends { readonly requestId: string }>(
  route: Route,
  parse: (value: unknown) => CodingWorkbenchValidationResult<T>,
  fixture: RuntimeFixtureState,
  expectedRequestId?: string,
): Promise<T | null> {
  const result = parse(route.request().postDataJSON());
  const errors = result.ok ? [] : [...result.errors];
  if (result.ok && expectedRequestId !== undefined && result.value.requestId !== expectedRequestId)
    errors.push(`requestId must equal ${expectedRequestId}`);
  if (errors.length === 0 && result.ok) return result.value;
  fixture.validationErrors.push(...errors);
  await route.fulfill({
    status: 400,
    contentType: "application/json",
    body: JSON.stringify({ error: { code: "INVALID_E2E_REQUEST", message: errors.join("; ") } }),
  });
  return null;
}

async function transition(
  route: Route,
  fixture: RuntimeFixtureState,
  state: RuntimeFixtureState["state"],
): Promise<void> {
  fixture.state = state;
  fixture.revision += 1;
  await fulfillJson(route, snapshot(fixture));
}

async function handleReadinessRoute(
  route: Route,
  searchParams: URLSearchParams,
  options: RuntimeOptions,
): Promise<void> {
  const requestedMode = (searchParams.get("requestedMode") ??
    "governed-assist") as CodingWorkbenchMode;
  const readiness: CodingWorkbenchRuntimeReadiness = {
    schemaVersion: "1",
    requestedMode,
    deploymentCeiling: options.deploymentCeiling,
    effectiveMode: effectiveMode(requestedMode, options.deploymentCeiling),
    runtimeAvailable: options.runtimeAvailable,
    // #3897: the fixture runtime is a mapped profile, which offers the default agent only.
    selectableAgents: ["build"],
    // #2475: an unavailable runtime must name its reason; the fixture mirrors the server.
    // ADR-0163 D9: and an AVAILABLE runtime must name how strong its evidence is.
    ...(options.runtimeAvailable
      ? { runtimeEvidenceClass: "platform-qualified" }
      : { runtimeUnavailableReason: "runtime-unqualified" }),
    ...(options.executionLocations === undefined
      ? {}
      : { executionLocations: options.executionLocations }),
    podTools: options.podTools ?? false,
  };
  expect(validateCodingWorkbenchRuntimeReadiness(readiness).ok).toBe(true);
  await fulfillJson(route, readiness);
}

async function handleRuntimeGet(
  route: Route,
  pathname: string,
  searchParams: URLSearchParams,
  options: RuntimeOptions,
  fixture: RuntimeFixtureState,
): Promise<boolean> {
  if (pathname === "/api/coding-workbench/runtime/readiness") {
    await handleReadinessRoute(route, searchParams, options);
    return true;
  }
  if (pathname === "/api/coding-workbench/runtime/status") {
    await fulfillJson(route, snapshot(fixture));
    return true;
  }
  if (pathname.endsWith(`/runs/${FIXTURE_RUN_ID}/approval-review`)) {
    await fulfillJson(route, approvalReview(fixture));
    return true;
  }
  if (pathname === "/api/coding-workbench/streams") {
    const served = await fulfillRunStream(route, options, fixture);
    if (served) return true;
  }
  if (pathname.endsWith(`/runs/${FIXTURE_RUN_ID}`)) {
    await fulfillJson(route, snapshot(fixture));
    return true;
  }
  return false;
}

// The page's multiplexed connection asking for the fixture run's stream: the first connection may
// drop at once (disconnectStreamOnce); a resumed stream carries only what follows its cursor.
async function fulfillRunStream(
  route: Route,
  options: RuntimeOptions,
  fixture: RuntimeFixtureState,
): Promise<boolean> {
  const runStream = requestedRunStream(route.request().url(), FIXTURE_RUN_ID);
  if (runStream === undefined) return false;
  fixture.streamConnections += 1;
  const disconnecting = options.disconnectStreamOnce && fixture.streamConnections === 1;
  const count = disconnecting || runStream.cursor !== undefined ? 0 : options.eventCount;
  const starting = disconnecting ? undefined : options.startingMcpServerCount;
  await route.fulfill({
    status: 200,
    contentType: "text/event-stream",
    body: multiplexedRunStream(FIXTURE_RUN_ID, eventStream(count, undefined, starting)),
  });
  return true;
}

async function handleRunCommand(
  route: Route,
  pathname: string,
  fixture: RuntimeFixtureState,
): Promise<boolean> {
  if (pathname.endsWith(`/${FIXTURE_RUN_ID}/stop`)) {
    if (
      (await parsedRequest(
        route,
        parseCodingWorkbenchRuntimeStopRequest,
        fixture,
        FIXTURE_RUN_ID,
      )) !== null
    )
      await transition(route, fixture, "recovery-required");
    return true;
  }
  if (pathname.endsWith(`/${FIXTURE_RUN_ID}/takeover`)) {
    if (
      (await parsedRequest(
        route,
        parseCodingWorkbenchRuntimeTakeoverRequest,
        fixture,
        FIXTURE_RUN_ID,
      )) !== null
    )
      await transition(route, fixture, "taken-over");
    return true;
  }
  return false;
}

async function handleApprovalCommand(route: Route, fixture: RuntimeFixtureState): Promise<boolean> {
  const request = await parsedRequest(
    route,
    parseCodingWorkbenchRuntimeApprovalDecisionRequest,
    fixture,
    "permission-2257",
  );
  if (request !== null) {
    expect(request.expectedRevision).toBe(fixture.revision);
    fixture.approvalDecisions += 1;
    await transition(route, fixture, request.decision === "approved" ? "running" : "cancelled");
  }
  return true;
}

function retryIntentOf(value: unknown): ReturnType<typeof parseCodingWorkbenchRuntimeStartRequest> {
  return parseCodingWorkbenchRuntimeRetryRequest(value);
}

async function handleRecoveryCommand(
  route: Route,
  pathname: string,
  fixture: RuntimeFixtureState,
  options: RuntimeOptions,
): Promise<boolean> {
  if (!pathname.endsWith(`/${FIXTURE_RUN_ID}/retry`)) return false;
  // A Retry body is the start's intent plus its stated selection; the fixture reads the intent.
  const retry = await parsedRequest(route, retryIntentOf, fixture);
  if (retry !== null && options.retryRefusalCode !== undefined) {
    await refuseStart(route, options.retryRefusalCode);
    return true;
  }
  if (retry !== null) await transition(route, fixture, "running");
  return true;
}

// The server's refused start: the wire error envelope with the code and its correlation, and no
// run. The fixture speaks the real contract so the Workbench's own code handling is what is tested.
async function refuseStart(route: Route, code: string): Promise<void> {
  await route.fulfill({
    status: 409,
    contentType: "application/json",
    body: JSON.stringify({
      error: { code, message: "Runtime request was rejected.", correlationId: "e2e-refused-start" },
    }),
  });
}

async function handleRuntimePost(
  route: Route,
  pathname: string,
  fixture: RuntimeFixtureState,
  options: RuntimeOptions,
): Promise<boolean> {
  if (pathname === "/api/coding-workbench/runtime/runs") {
    if ((await parsedRequest(route, parseCodingWorkbenchRuntimeStartRequest, fixture)) === null)
      return true;
    if (options.startRefusalCode === undefined)
      await transition(route, fixture, "awaiting-approval");
    else await refuseStart(route, options.startRefusalCode);
    return true;
  }
  // The fixture run never asks. Unanswered, this read reached the real server, which knows no
  // fixture run, and every running fixture Workbench said its questions could not be read. A spec
  // that needs a question or a refused read routes the path itself after the install.
  if (pathname.endsWith(`/runs/${FIXTURE_RUN_ID}/questions`)) {
    await fulfillJson(route, {
      session: "active",
      questions: [],
    } satisfies CodingWorkbenchRuntimeQuestionsChannelPayload);
    return true;
  }
  if (pathname.endsWith(`/${FIXTURE_RUN_ID}/approvals`))
    return handleApprovalCommand(route, fixture);
  if (await handleRunCommand(route, pathname, fixture)) return true;
  return handleRecoveryCommand(route, pathname, fixture, options);
}

// The window id of a mocked Workbench is the same in every journey, so a draft saved to the shared
// server would be waiting in the next journey's composer whenever a test ends before the clear is
// saved. Each page keeps its own drafts instead, which still survive a reload of that page.
async function installDraftRoutes(page: Page): Promise<void> {
  const drafts = new Map<string, { text: string; revision: number }>();
  await page.route("**/api/coding-workbench/drafts/*", async (route) => {
    const id = new URL(route.request().url()).pathname;
    const current = drafts.get(id) ?? { text: "", revision: 0 };
    if (route.request().method() !== "PUT") {
      await route.fulfill({ json: current });
      return;
    }
    const { text } = route.request().postDataJSON() as { readonly text: string };
    const saved = { text, revision: current.revision + 1 };
    drafts.set(id, saved);
    await route.fulfill({ json: saved });
  });
}

export async function installRuntimeRoutes(
  page: Page,
  options: LiveRuntimeFixtureOptions,
  fixture: RuntimeFixtureState,
): Promise<void> {
  const runtimeOptions: RuntimeOptions = {
    deploymentCeiling: options.deploymentCeiling ?? "supervised-coding",
    disconnectStreamOnce: options.disconnectStreamOnce ?? false,
    eventCount: options.eventCount ?? 0,
    runtimeAvailable: options.runtimeAvailable ?? true,
    executionLocations: options.executionLocations,
    startRefusalCode: options.startRefusalCode,
    retryRefusalCode: options.retryRefusalCode,
    startingMcpServerCount: options.startingMcpServerCount,
    podTools: options.podTools,
  };
  const authStatus = options.authStatus ?? "connected";
  // #2386 fixed the product default at the supervised middle mode; the policy channel starts there
  // so the Workbench sees the same baseline it had before the modes moved into Settings.
  const autonomy = { requestedMode: options.requestedMode ?? "supervised-coding", revision: 0 };
  await page.route("**/api/**", async (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === "/api/memory/autonomy-policy") {
      await handleAutonomyPolicy(route, runtimeOptions.deploymentCeiling, autonomy);
      return;
    }
    if (await handleFoundationRoute(route, pathname, authStatus, options.modelBlocker)) return;
    if (await handleEditorSnapshotRoute(route, pathname, fixture)) return;
    if (await handleCodexSetupRoute(route, pathname, fixture)) return;
    if (route.request().method() === "GET") {
      if (await handleRepositoryFixtureRead(route, pathname)) return;
      if (await handleRuntimeGet(route, pathname, searchParams, runtimeOptions, fixture)) return;
    } else if (route.request().method() === "POST") {
      if (await handleRuntimePost(route, pathname, fixture, runtimeOptions)) return;
    }
    await route.continue();
  });
  // Registered last, so no broader route above answers for a draft.
  await installDraftRoutes(page);
}

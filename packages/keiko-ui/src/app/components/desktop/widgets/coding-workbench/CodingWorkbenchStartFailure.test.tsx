// Regression pin for release-audit finding F-09a (#2835 follow-up): a rejected
// POST /api/coding-workbench/runtime/runs (e.g. 403 CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED
// after server-side workspace-lifecycle state loss) must surface a visible, actionable error in
// the Workbench — never a dead "Start coding run" button. This suite runs the REAL runtime hook
// stack (useCodingWorkbenchRuntime → mutation queue → reducer → visibleAlert) against a stubbed
// fetch, exactly the layer the silent failure lived in.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { resetSupportReportOutcomesForTests } from "../../SupportReportButton";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import {
  isCodingWorkbenchModel,
  TOOL_CALLING_VERIFICATION_MAX_AGE_MS,
} from "@oscharko-dev/keiko-contracts/runtime/gateway";
import type { ChatSessionCatalog } from "../../context/ChatSessionContext";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import type { UseCodingWorkbenchSafeActivityResult } from "@/lib/useCodingWorkbenchSafeActivity";
import { GATEWAY_CONFIG_UPDATED_EVENT } from "../shared/gatewaySetupBus";
import { WorkbenchSlotProvider } from "@/lib/workbench-slot";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { CodingWorkbenchWindow } from "./CodingWorkbenchWindow";

const reportApi = vi.hoisted(() => {
  let release = (): void => undefined;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release, imports: 0, create: vi.fn() };
});
const createSupportReport = reportApi.create;
vi.mock("@/lib/support-report-api", async (importOriginal) => {
  reportApi.imports += 1;
  await reportApi.ready;
  return {
    ...(await importOriginal<typeof import("@/lib/support-report-api")>()),
    createSupportReport: reportApi.create,
    createSupportReportDownload: vi.fn(() => ({ href: "blob:keiko-report", dispose: vi.fn() })),
  };
});

const questionsHookMock = vi.hoisted(() => vi.fn());
const activityHookMock = vi.hoisted(() => vi.fn());
const researchHookMock = vi.hoisted(() => vi.fn());
const autonomyHookMock = vi.hoisted(() => vi.fn());
const editorBridgeHookMock = vi.hoisted(() => vi.fn());
const activeWorkspaceHookMock = vi.hoisted(() => vi.fn());
const catalogHookMock = vi.hoisted(() => vi.fn());

vi.mock("../../context/ChatSessionContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../context/ChatSessionContext")>();
  return { ...actual, useOptionalChatSessionCatalog: catalogHookMock };
});

// The Workbench reads the Git repository catalog for its repository selector. This suite is about
// the rejected start, so the catalog lists the bound repository as available, and the selector adds
// no alert of its own.
vi.mock("./codingWorkbenchRepositories", () => ({
  repositorySelectable: (): Promise<boolean> => Promise.resolve(true),
  selectableRepositories: (): Promise<readonly unknown[]> =>
    Promise.resolve([
      {
        id: "repo-1",
        name: "repo",
        path: "/repo/.keiko-task-workspaces/ws-1",
        available: true,
        workspaceAvailable: true,
      },
    ]),
}));
// The selector reads the bound repository's branches; this suite answers them as a Git repository so
// the selector raises no alert of its own beside the rejected start.
vi.mock("../../hooks/useRepositoryBranchState", () => ({
  useRepositoryBranchState: (root: string | null): unknown => ({
    root,
    response: null,
    loading: false,
    error: null,
    branches: [],
    currentBranch: root === null ? null : "issue/2835",
    refresh: (): Promise<void> => Promise.resolve(),
  }),
}));
vi.mock("@/lib/useCodingWorkbenchQuestions", () => ({
  useCodingWorkbenchQuestions: questionsHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchSafeActivity", () => ({
  useCodingWorkbenchSafeActivity: activityHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchResearch", () => ({
  useCodingWorkbenchResearch: researchHookMock,
}));

vi.mock("@/lib/useCodingWorkbenchEditorBridge", () => ({
  useCodingWorkbenchEditorBridge: editorBridgeHookMock,
}));

vi.mock("../../hooks/useAutonomyModePolicy", () => ({
  useAutonomyModePolicy: autonomyHookMock,
}));

vi.mock("../../context/ActiveWorkspaceContext", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../context/ActiveWorkspaceContext")>();
  return { ...actual, useOptionalActiveWorkspace: activeWorkspaceHookMock };
});

const AT = "2026-07-13T12:00:00.000Z";
const AXE_OPTIONS = { rules: { region: { enabled: false } } } as const;
const CORRELATION_ID = "ui-f09a-correlation";

function codingModel(checkedAt = new Date().toISOString()): ModelCapability {
  return {
    id: "gpt-5.4",
    kind: "chat",
    conversationReady: true,
    contextWindow: 100_000,
    maxOutputTokens: 16_000,
    toolCalling: true,
    toolCallingVerification: {
      status: "verified",
      checkedAt,
      probe: "gateway-tool-calling-v1",
      configurationFingerprint: "f09a-test-configuration",
    },
    structuredOutput: true,
    streaming: true,
    supportsImageInput: false,
    supportsDocumentInput: false,
    workflowEligible: true,
    costClass: "medium",
    latencyClass: "standard",
    throughputHint: "test fixture",
    preferredUseCases: ["Coding"],
    knownLimitations: [],
  };
}

function readyCatalog(): ChatSessionCatalog {
  return {
    projects: [],
    chats: [],
    models: [codingModel()],
    configuredModelIds: ["gpt-5.4"],
    activeProject: undefined,
    activeChat: undefined,
    selectedModel: "gpt-5.4",
    noEligibleModels: false,
    loading: false,
    error: undefined,
  };
}

const EMPTY_QUESTIONS: UseCodingWorkbenchQuestionsResult = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

const IDLE_ACTIVITY: UseCodingWorkbenchSafeActivityResult = {
  status: "idle",
  feed: null,
  errorCode: null,
  retry: vi.fn(),
};

// The client context after a browser reload restores a bound workspace view.
function boundActiveWorkspace(): unknown {
  return {
    instances: [],
    activeBinding: {
      workspaceId: "ws-1",
      taskId: "task-1",
      repositoryId: "repo-1",
      activeRoot: "/repo/.keiko-task-workspaces/ws-1",
      boundAt: AT,
    },
    activeInstance: {
      workspaceId: "ws-1",
      taskId: "task-1",
      repositoryId: "repo-1",
      repositoryRoot: "/repo/.keiko-task-workspaces/ws-1",
      baseBranch: "issue/2835",
      taskBranch: "issue/2835",
      executionLocation: "worktree",
      state: "active",
      health: "healthy",
      managedRoot: "/repo/.keiko-task-workspaces/ws-1",
      createdAt: AT,
      updatedAt: AT,
    },
    activeRoot: "/repo/.keiko-task-workspaces/ws-1",
    loading: false,
    switching: false,
    error: null,
    refresh: vi.fn(() => Promise.resolve(true)),
    switchTo: vi.fn(() => Promise.resolve(true)),
    clearActive: vi.fn(() => Promise.resolve(true)),
    pause: vi.fn(() => Promise.resolve(true)),
    resume: vi.fn(() => Promise.resolve(true)),
    prepareHandoff: vi.fn(() => Promise.resolve(true)),
    repair: vi.fn(() => Promise.resolve(true)),
    provision: vi.fn(() => Promise.resolve(true)),
  };
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "X-Keiko-Correlation-Id": CORRELATION_ID,
    },
  });
}

function idleSnapshot(): unknown {
  return { schemaVersion: "1", state: "idle", revision: 0, updatedAt: AT };
}

function readiness(): unknown {
  return {
    schemaVersion: "1",
    requestedMode: "supervised-coding",
    deploymentCeiling: "autonomous-delivery",
    effectiveMode: "supervised-coding",
    runtimeAvailable: true,
    runtimeEvidenceClass: "platform-qualified",
    selectableAgents: ["build"],
  };
}

function sidecarProfile(): unknown {
  return {
    status: "available",
    profileId: "profile-1",
    modelAlias: "gpt-5.4",
    localEndpointPath: "/api/coding-sidecar/gateway",
    supportsStreaming: true,
    supportsToolCalling: true,
    runMetadata: {
      maxPromptTokens: 100_000,
      maxOutputTokens: 16_000,
      maxInputMessages: 100,
      maxRequestBytes: 1_000_000,
    },
    // F-01: this suite drives Start, which requires a source whose last probe did not fail. The BFF
    // always reports a verification state, so the stub does too.
    verification: "verified",
  };
}

// U-14: another paired window of the same installation already runs a task. The start is refused
// as an active-run conflict and the next status read shows the other window's run. The two windows
// share one private draft: either it refuses this window's save (a stale revision), or it saves and
// then hands back the text the other window left, an empty one.
const otherWindowRun = {
  active: false,
  started: false,
  draft: "conflict" as "conflict" | "replaced",
  statusFails: false,
};

function otherWindowDraftResponse(method: string, body: string): Response {
  if (otherWindowRun.draft === "conflict") {
    return method === "PUT"
      ? jsonResponse(409, { error: { code: "DRAFT_CONFLICT", message: "Draft revision stale." } })
      : jsonResponse(200, { text: "", revision: 3 });
  }
  if (method === "PUT") {
    const saved = JSON.parse(body) as { text: string };
    return jsonResponse(200, { text: saved.text, revision: 4 });
  }
  return jsonResponse(200, { text: "", revision: otherWindowRun.started ? 5 : 3 });
}

function otherWindowStatusResponse(): Response {
  return jsonResponse(200, {
    schemaVersion: "1",
    state: "running",
    runId: "run-other-window",
    revision: 5,
    updatedAt: AT,
    requestedMode: "supervised-coding",
    effectiveMode: "supervised-coding",
  });
}

function otherWindowRunResponse(url: string, init: RequestInit | undefined): Response | undefined {
  if (!otherWindowRun.active) return undefined;
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "POST" && url.endsWith("/api/coding-workbench/runtime/runs")) {
    otherWindowRun.started = true;
    return jsonResponse(409, {
      error: { code: "CODING_RUNTIME_ACTIVE_RUN_CONFLICT", message: "Run already active." },
      slotHold: "task-held-elsewhere",
    });
  }
  if (url.includes("/api/coding-workbench/drafts/")) {
    return otherWindowDraftResponse(method, typeof init?.body === "string" ? init.body : "");
  }
  const reading = url.includes("/api/coding-workbench/runtime/status");
  if (reading && otherWindowRun.statusFails) {
    return jsonResponse(500, { error: { code: "INTERNAL", message: "Status unavailable." } });
  }
  return reading && otherWindowRun.started ? otherWindowStatusResponse() : undefined;
}

function routeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const other = otherWindowRunResponse(url, init) ?? historyResponse(url, init);
  return other === undefined ? routeBaseFetch(url, init) : Promise.resolve(other);
}

function historyResponse(url: string, init: RequestInit | undefined): Response | undefined {
  const task = /\/api\/coding-workbench\/history\/(task-(?:one|two))$/u.exec(url)?.[1];
  if ((init?.method ?? "GET").toUpperCase() !== "GET" || task === undefined) return undefined;
  return jsonResponse(200, historyDetail(task));
}

// U-20: the server answers a start only after it launched the runtime, which takes seconds. While
// `hold` is set the start request stays open until `release` answers it (with the usual refusal).
const heldStart = { hold: false, release: (): void => undefined };

// Two tasks of the bound repository, as Coding History opens them.
function historyDetail(id: string): unknown {
  return {
    task: {
      id,
      title: id,
      projectPath: "/repo/.keiko-task-workspaces/ws-1",
      modelId: "gpt-5.4",
      branch: "issue/2835",
      workspaceId: "ws-1",
      taskId: "task-1",
      status: "active",
      createdAt: 1,
      updatedAt: 1,
    },
    messages: [],
    truncated: false,
  };
}

function refusedStartResponse(): Response {
  return jsonResponse(403, {
    error: {
      code: "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
      message: "Runtime request was rejected.",
    },
  });
}

function routeBaseFetch(url: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase();
  if (method === "POST" && url.endsWith("/api/coding-workbench/runtime/runs")) {
    if (!heldStart.hold) return Promise.resolve(refusedStartResponse());
    return new Promise<Response>((resolve) => {
      heldStart.release = (): void => resolve(refusedStartResponse());
    });
  }
  if (url.includes("/api/coding-workbench/runtime/status")) {
    return Promise.resolve(jsonResponse(200, idleSnapshot()));
  }
  if (url.includes("/api/coding-workbench/runtime/readiness")) {
    return Promise.resolve(jsonResponse(200, readiness()));
  }
  if (url.includes("/api/coding-sidecar/gateway/profile")) {
    return Promise.resolve(jsonResponse(200, sidecarProfile()));
  }
  // F-08/RG-12 pairing dimension: this scenario is a PAIRED window whose start is rejected by the
  // server anyway (workspace-lifecycle state loss) — the honest workspaces read answers paired
  // (no `session: "unpaired"` marker), so readiness arms and the rejected POST stays reachable.
  if (url.endsWith("/api/workspaces")) {
    return Promise.resolve(jsonResponse(200, { session: "paired", manifests: [] }));
  }
  return Promise.resolve(jsonResponse(404, { error: { code: "NOT_FOUND", message: url } }));
}

function historyReads(): readonly string[] {
  return vi
    .mocked(fetch)
    .mock.calls.map(([url]) => /\/history\/([^/?]+)$/u.exec(String(url))?.[1])
    .filter((id): id is string => id !== undefined);
}

describe("CodingWorkbenchWindow start failure surfacing (F-09a)", (): void => {
  beforeEach((): void => {
    vi.stubGlobal("fetch", vi.fn(routeFetch));
    questionsHookMock.mockReturnValue(EMPTY_QUESTIONS);
    activityHookMock.mockReturnValue(IDLE_ACTIVITY);
    researchHookMock.mockReturnValue({ status: "idle", ask: null, grant: null });
    editorBridgeHookMock.mockReturnValue({
      pendingReview: null,
      approve: vi.fn(),
      deny: vi.fn(),
      retry: vi.fn(),
    });
    autonomyHookMock.mockReturnValue({
      requestedMode: "supervised-coding",
      effectiveMode: "supervised-coding",
      deploymentCeiling: "autonomous-delivery",
      pending: false,
      error: null,
      change: vi.fn(),
    });
    activeWorkspaceHookMock.mockReturnValue(boundActiveWorkspace());
    const catalog = readyCatalog();
    expect(catalog.models.every(isCodingWorkbenchModel)).toBe(true);
    catalogHookMock.mockReturnValue(catalog);
  });

  afterEach((): void => {
    heldStart.hold = false;
    heldStart.release = (): void => undefined;
    otherWindowRun.active = false;
    otherWindowRun.started = false;
    otherWindowRun.draft = "conflict";
    otherWindowRun.statusFails = false;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    resetSupportReportOutcomesForTests();
  });

  // U-20: a person who pressed Start saw "No active coding run." for seconds while the server
  // launched the runtime, and pressed again. The status line says the start is under way, the typed
  // text stays visible but read-only, and a refused start hands the text back unchanged.
  it("shows the start under way at once and keeps the typed text through a refusal (U-20, U-14)", async (): Promise<void> => {
    heldStart.hold = true;
    const user = userEvent.setup();
    render(<CodingWorkbenchWindow />);
    const task = screen.getByLabelText("Task instructions");
    await user.type(task, "Fix the flaky retry loop");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start coding run" })).toHaveAttribute(
        "data-on",
        "true",
      );
    });
    expect(screen.getByTestId("coding-runtime-announcement")).not.toHaveTextContent("Starting");

    await user.click(screen.getByRole("button", { name: "Start coding run" }));

    await waitFor(() => {
      expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(/^Starting$/u);
    });
    expect(screen.queryByText("No active coding run.")).toBeNull();
    expect(task).toHaveValue("Fix the flaky retry loop");
    expect(task).toHaveAttribute("readonly");
    expect(task).toHaveAttribute("aria-busy", "true");
    expect(screen.queryByRole("button", { name: "Start coding run" })).toBeNull();
    expect(await axe(document.body, AXE_OPTIONS)).toHaveNoViolations();

    await act(async () => {
      heldStart.release();
      await Promise.resolve();
    });

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED");
    expect(task).toHaveValue("Fix the flaky retry loop");
    expect(task).not.toHaveAttribute("readonly");
    expect(task).not.toHaveAttribute("aria-busy");
    expect(screen.getByTestId("coding-runtime-announcement")).not.toHaveTextContent("Starting");
  });

  it("surfaces a rejected start as a visible alert carrying the error code and correlation id", async (): Promise<void> => {
    const user = userEvent.setup();
    render(<CodingWorkbenchWindow />);

    // Readiness resolves from the stubbed server truth; the composer unlocks.
    await user.type(screen.getByLabelText("Task instructions"), "Fix the flaky retry loop");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start coding run" })).toHaveAttribute(
        "data-on",
        "true",
      );
    });

    await user.click(screen.getByRole("button", { name: "Start coding run" }));

    // The rejected start must be visible and actionable: the alert names the runtime error code
    // and the correlation id that ties the UI failure to the redacted server diagnostic.
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED");
    expect(alert).toHaveTextContent(CORRELATION_ID);
    const report = { fileName: "report.json", reportJson: "{}" };
    vi.mocked(createSupportReport).mockResolvedValueOnce(report);
    expect(reportApi.imports).toBe(0);
    await user.click(screen.getByRole("button", { name: "Create error report" }));
    await waitFor(() => expect(reportApi.imports).toBe(1));
    expect(createSupportReport).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Creating report…" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await act(async () => reportApi.release());
    await waitFor(() =>
      expect(createSupportReport).toHaveBeenCalledExactlyOnceWith(
        CORRELATION_ID,
        expect.any(AbortSignal),
        { context: [], errorKind: "unknown" },
      ),
    );
    expect(await screen.findByRole("link", { name: "Download report" })).toHaveAttribute(
      "download",
      report.fileName,
    );
    expect(screen.getByRole("link", { name: "Download report" })).toHaveAttribute(
      "href",
      "blob:keiko-report",
    );
  });

  function draftCalls(method: "GET" | "PUT"): number {
    return vi
      .mocked(fetch)
      .mock.calls.filter(
        ([url, init]) =>
          String(url).includes("/api/coding-workbench/drafts/") &&
          (init?.method ?? "GET") === method,
      ).length;
  }

  function statusReads(): number {
    return vi
      .mocked(fetch)
      .mock.calls.filter(([url]) => String(url).includes("/api/coding-workbench/runtime/status"))
      .length;
  }

  async function startRefusedByOtherWindow(task: string): Promise<void> {
    otherWindowRun.active = true;
    const user = userEvent.setup();
    render(<CodingWorkbenchWindow draftKey="coding" />);
    await user.type(screen.getByLabelText("Task instructions"), task);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start coding run" })).toHaveAttribute(
        "data-on",
        "true",
      );
    });
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    await waitFor(() => expect(otherWindowRun.started).toBe(true));
    // The next status read adopts the other window's run: its Stop control replaces Start.
    await screen.findByRole("button", { name: "Stop run" });
  }

  it("drops the refused start's alert when the person begins a new task (U-42)", async (): Promise<void> => {
    const user = userEvent.setup();
    const { rerender } = render(<CodingWorkbenchWindow />);
    await user.type(screen.getByLabelText("Task instructions"), "Fix the flaky retry loop");
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start coding run" })).toHaveAttribute(
        "data-on",
        "true",
      );
    });
    await user.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED",
    );

    rerender(<CodingWorkbenchWindow historySelection="new:task-2" />);

    await waitFor(() => {
      expect(screen.queryByText(/CODING_RUNTIME_AUTHORITY_RESOLUTION_FAILED/)).toBeNull();
    });
  });

  // Review 2026-11-29: only New task left the draft behind; a task opened from Coding History
  // carried the previous task's text and staged files into it.
  it("leaves the shown task's draft behind when Coding History opens another task", async (): Promise<void> => {
    const user = userEvent.setup();
    const { rerender } = render(<CodingWorkbenchWindow historySelection="task-one" />);
    await waitFor(() => expect(historyReads()).toContain("task-one"));
    await user.type(screen.getByLabelText("Task instructions"), "Fix the flaky retry loop");
    expect(screen.getByLabelText("Task instructions")).toHaveValue("Fix the flaky retry loop");

    rerender(<CodingWorkbenchWindow historySelection="task-two" />);

    await waitFor(() => expect(screen.getByLabelText("Task instructions")).toHaveValue(""));
  });

  // Audit 2026-11-29: a draft typed while no task is shown belongs to no task; a selection that
  // arrives then (a restored window, a failed read) must not wipe it, nor the shared draft.
  it("keeps a draft that belongs to no task when Coding History opens one", async (): Promise<void> => {
    const user = userEvent.setup();
    const { rerender } = render(<CodingWorkbenchWindow />);
    await user.type(screen.getByLabelText("Task instructions"), "Fix the flaky retry loop");

    rerender(<CodingWorkbenchWindow historySelection="task-two" />);

    await waitFor(() => expect(historyReads()).toContain("task-two"));
    expect(screen.getByLabelText("Task instructions")).toHaveValue("Fix the flaky retry loop");
  });

  it("keeps the typed task and says why when another window's run refuses the start (U-14)", async (): Promise<void> => {
    const task = "Fix the flaky retry loop";
    await startRefusedByOtherWindow(task);

    expect(screen.getByText(/This task is in use elsewhere/u)).toHaveTextContent(
      "CODING_RUNTIME_ACTIVE_RUN_CONFLICT",
    );
    expect(screen.queryByText(/this window now shows it/u)).toBeNull();
    expect(screen.getByLabelText("Task instructions")).toHaveValue(task);
  });

  it("keeps the task in this window only when the shared draft hands back an empty text (U-14)", async (): Promise<void> => {
    otherWindowRun.draft = "replaced";
    const task = "Fix the flaky retry loop";
    await startRefusedByOtherWindow(task);

    // The shared draft saved the task once; the other window then cleared it on purpose, so the
    // next read hands back an empty text. This window keeps showing its task and writes nothing.
    await waitFor(() => expect(draftCalls("PUT")).toBe(1));
    const reads = draftCalls("GET");
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(draftCalls("GET")).toBeGreaterThan(reads));
    expect(screen.getByLabelText("Task instructions")).toHaveValue(task);
    // A write-back would follow the draft's debounce: poll past it and see that none comes.
    await expect(
      waitFor(() => expect(draftCalls("PUT")).toBeGreaterThan(1), { timeout: 900 }),
    ).rejects.toThrow();
    expect(draftCalls("PUT")).toBe(1);
  });

  it("raises the refresh error when the same read fails as an ordinary, non-quiet read (U-14)", async (): Promise<void> => {
    otherWindowRun.active = true;
    otherWindowRun.statusFails = true;
    render(<CodingWorkbenchWindow />);

    expect(await screen.findByText("Run could not be refreshed.")).toBeInTheDocument();
  });

  function mountPair(): readonly [ReturnType<typeof within>, ReturnType<typeof within>] {
    function mount(slot: number): ReturnType<typeof within> {
      const view = render(
        <WorkbenchSlotProvider slot={slot}>
          <CodingWorkbenchWindow />
        </WorkbenchSlotProvider>,
      );
      return within(view.container);
    }
    return [mount(0), mount(1)];
  }

  function delayReadiness(): (() => void)[] {
    const pending: (() => void)[] = [];
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes("/api/coding-workbench/runtime/readiness")) return routeFetch(input, init);
      return new Promise<Response>((resolve) => {
        pending.push(() =>
          resolve(jsonResponse(500, { error: { code: "INTERNAL", message: "Late" } })),
        );
      });
    });
    return pending;
  }

  it("holds both model choices and drafts across pairing retry, stale reads and proof expiry", async () => {
    const now = Date.now();
    const model = codingModel(
      new Date(now - TOOL_CALLING_VERIFICATION_MAX_AGE_MS + 3000).toISOString(),
    );
    const catalog = readyCatalog();
    catalogHookMock.mockReturnValue({
      ...catalog,
      models: [model, { ...codingModel(), id: "alternative" }],
      configuredModelIds: [model.id, "alternative"],
    });
    vi.useFakeTimers({ now });
    try {
      let discoveries = 0;
      vi.mocked(fetch).mockImplementation((input, init) => {
        if (String(input).endsWith("/api/workspaces") && ++discoveries <= 2)
          return Promise.reject(new Error("Discovery unavailable"));
        return routeFetch(input, init);
      });
      const windows = mountPair();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      for (const [slot, view] of windows.entries()) {
        fireEvent.change(view.getByLabelText("Task instructions"), {
          target: { value: `Keep ${String(slot)}` },
        });
      }
      expect(discoveries).toBe(2);
      for (const view of windows)
        expect(view.getByTestId("coding-runtime-status")).toHaveAttribute("data-ready", "false");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(discoveries).toBe(4);
      for (const view of windows)
        expect(view.getByTestId("coding-runtime-status")).toHaveAttribute("data-ready", "true");
      const pending = delayReadiness();
      act(() => {
        window.dispatchEvent(new Event(GATEWAY_CONFIG_UPDATED_EVENT));
      });
      expect(pending).toHaveLength(2);
      const fresh = vi.fn(routeFetch);
      vi.mocked(fetch).mockImplementation(fresh);
      await act(async () => {
        window.dispatchEvent(new Event(GATEWAY_CONFIG_UPDATED_EVENT));
      });
      expect(
        fresh.mock.calls.filter(([url]) => String(url).includes("/runtime/readiness")),
      ).toHaveLength(2);
      await act(async () => {
        for (const release of pending.reverse()) release();
      });
      for (const view of windows)
        expect(view.getByTestId("coding-runtime-status")).toHaveAttribute("data-ready", "true");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1001);
      });
      for (const [slot, view] of windows.entries()) {
        expect(view.getByLabelText("Task instructions")).toHaveValue(`Keep ${String(slot)}`);
        expect(view.getByRole("combobox", { name: "Coding model: gpt-5.4" })).toBeVisible();
        expect(view.getByRole("button", { name: "Check tool calling" })).toBeVisible();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // The browser may pair its local app session on first use; every other POST would be an action.
  function runtimePosts(): readonly string[] {
    return vi
      .mocked(fetch)
      .mock.calls.filter(([, init]) => init?.method === "POST")
      .map(([url]) => String(url))
      .filter((url) => !url.endsWith("/app-session/local-session"));
  }

  function holdStatusRetries(): readonly [() => void, () => void] {
    const reads: [number, number] = [0, 0];
    const release: [() => void, () => void] = [vi.fn(), vi.fn()];
    vi.mocked(fetch).mockImplementation((input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.includes("/api/coding-workbench/runtime/status")) return routeFetch(input, init);
      const slot = new Headers(init?.headers).get(WORKBENCH_SLOT_HEADER) === "1" ? 1 : 0;
      reads[slot] += 1;
      if (reads[slot] === 1) {
        return Promise.resolve(
          jsonResponse(500, { error: { code: "INTERNAL", message: "Unavailable" } }),
        );
      }
      return new Promise<Response>((resolve) => {
        release[slot] = (): void => resolve(jsonResponse(200, idleSnapshot()));
      });
    });
    return release;
  }

  it("recovers two Workbenches with overlapping retries and a late status response", async () => {
    const user = userEvent.setup();
    const release = holdStatusRetries();
    const windows = mountPair();
    for (const [slot, view] of windows.entries()) {
      await view.findByText("Run could not be refreshed.");
      await user.type(view.getByLabelText("Task instructions"), `Draft ${String(slot)}`);
      await user.click(view.getByRole("button", { name: "Retry status check" }));
    }
    expect(statusReads()).toBe(4);
    const second = windows[1].getByLabelText("Task instructions");
    second.focus();
    await act(release[1]);
    expect(second).toHaveFocus();
    expect(second).toHaveValue("Draft 1");
    expect(windows[1].getByTestId("coding-runtime-status")).toHaveAttribute("data-ready", "true");
    expect(windows[0].getByTestId("coding-runtime-status")).toHaveAttribute("data-ready", "false");
    expect(windows[0].getByLabelText("Task instructions")).toHaveValue("Draft 0");
    await act(release[0]);
    expect(second).toHaveFocus();
    for (const [slot, view] of windows.entries()) {
      expect(view.getByLabelText("Task instructions")).toHaveValue(`Draft ${String(slot)}`);
      expect(view.getByTestId("coding-runtime-status")).toHaveAttribute("data-ready", "true");
      expect(view.queryByText("Run could not be refreshed.")).toBeNull();
      expect(view.queryByRole("button", { name: "Stop run" })).toBeNull();
    }
    expect(runtimePosts()).toEqual([]);
  });

  it("keeps keyboard focus in the Workbench whose Retry was pressed, through late answers", async () => {
    const user = userEvent.setup();
    const release = holdStatusRetries();
    const windows = mountPair();
    const retries = [];
    for (const view of windows) {
      retries.push(await view.findByRole("button", { name: "Retry status check" }));
    }
    for (const retry of retries) {
      retry.focus();
      await user.keyboard("{Enter}");
    }
    // The read takes its own alert and Retry away: focus waits in that Workbench's task field.
    const second = windows[1].getByLabelText("Task instructions");
    expect(second).toHaveFocus();
    await act(release[0]);
    await act(release[1]);
    await waitFor(() =>
      expect(windows[1].getByTestId("coding-runtime-status")).toHaveAttribute("data-ready", "true"),
    );
    expect(second).toHaveFocus();
    expect(runtimePosts()).toEqual([]);
  });

  function holdNextStatusRead(): () => void {
    let release: () => void = vi.fn();
    vi.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = (): void =>
            resolve(jsonResponse(500, { error: { code: "INTERNAL", message: "Unavailable" } }));
        }),
    );
    return () => release();
  }

  // The read takes the Retry away; when it fails again the person gets the new one back, unless
  // they have gone on to do something else.
  it.each([
    ["has done nothing since", false],
    ["has typed since", true],
  ])("handles a Retry that fails again when the person %s", async (_case, typed) => {
    otherWindowRun.active = true;
    otherWindowRun.statusFails = true;
    const user = userEvent.setup();
    render(<CodingWorkbenchWindow />);
    const first = await screen.findByRole("button", { name: "Retry status check" });
    const fail = holdNextStatusRead();
    first.focus();
    await user.keyboard("{Enter}");
    const task = screen.getByLabelText("Task instructions");
    // While the read runs the person keeps a place: the task field of this Workbench.
    expect(task).toHaveFocus();
    if (typed) await user.keyboard("More");
    await act(async () => fail());
    const again = await screen.findByRole("button", { name: "Retry status check" });
    expect(again).not.toBe(first);
    await waitFor(() => expect(typed ? task : again).toHaveFocus());
  });

  it("recovers a failed status read in place without resubmitting the draft", async () => {
    otherWindowRun.active = true;
    otherWindowRun.statusFails = true;
    const user = userEvent.setup();
    render(<CodingWorkbenchWindow />);
    await screen.findByText("Run could not be refreshed.");
    const task = screen.getByLabelText("Task instructions");
    await user.type(task, "Keep this draft");
    const reads = statusReads();
    const start = screen.getByRole("button", { name: "Start coding run" });
    expect(start).not.toHaveAttribute("data-on", "true");
    const retry = await screen.findByRole("button", { name: "Retry status check" });
    await user.click(retry);
    await waitFor(() => expect(statusReads()).toBe(reads + 1));
    await screen.findByText("Run could not be refreshed.");
    otherWindowRun.statusFails = false;
    await user.click(await screen.findByRole("button", { name: "Retry status check" }));
    await waitFor(() => expect(start).toHaveAttribute("data-on", "true"));
    expect(statusReads()).toBe(reads + 2);
    expect(otherWindowRun.started).toBe(false);
    expect(task).toHaveValue("Keep this draft");
    expect(screen.queryByText("Run could not be refreshed.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry status check" })).toBeNull();
  });

  it("does not flash a refresh error when the read on return fails while a run is followed (U-14)", async (): Promise<void> => {
    otherWindowRun.active = true;
    otherWindowRun.started = true;
    render(<CodingWorkbenchWindow />);
    await screen.findByRole("button", { name: "Stop run" });

    otherWindowRun.statusFails = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => expect(statusReads()).toBeGreaterThan(1));
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByText("Run could not be refreshed.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop run" })).toBeInTheDocument();
  });

  it("shows a run another window started as soon as the person returns to this window (U-14)", async (): Promise<void> => {
    otherWindowRun.active = true;
    render(<CodingWorkbenchWindow />);
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Start coding run" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "Stop run" })).not.toBeInTheDocument();

    // The other window starts its run; this one is told nothing until the person comes back.
    otherWindowRun.started = true;
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(await screen.findByRole("button", { name: "Stop run" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start coding run" })).not.toBeInTheDocument();
  });

  it("lets the person clear the kept task on purpose (U-14)", async (): Promise<void> => {
    otherWindowRun.draft = "replaced";
    await startRefusedByOtherWindow("Fix the flaky retry loop");

    await userEvent.setup().clear(screen.getByLabelText("Task instructions"));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Task instructions")).toHaveValue("");
    });
  });
});

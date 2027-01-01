// Unit tests for the Coding Workbench Code setup bootstrap (Issue #2385). Renders the workbench
// window inside a stubbed ActiveWorkspace context and proves the setup section appears only while
// the runtime is available and no binding is active, drives provision → set-active → refresh with
// the entered repository path and target branch, and surfaces failures as a content-free alert.

import { type ReactNode } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { WorkspaceBinding } from "@oscharko-dev/keiko-contracts";
import { folderSelectionViewFixture } from "@/test-utils/workspace-api-fixture";
import { WORKBENCH_SLOT_HEADER } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import type { CodingWorkbenchRuntimeActions } from "@/lib/useCodingWorkbenchRuntime";
import {
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import {
  ActiveWorkspaceProvider,
  type ActiveWorkspaceApi,
} from "../../context/ActiveWorkspaceContext";
import {
  CodingWorkbenchSetup,
  codingWorkbenchSetupTaskId,
  stripLeadingAndTrailingDashes,
} from "./CodingWorkbenchSetup";
import { CodingWorkbenchWindow } from "./CodingWorkbenchWindow";
import { useActiveWorkspaceState } from "../../hooks/useActiveWorkspaceState";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import { WorkbenchSlotProvider } from "@/lib/workbench-slot";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";

const runtimeHookMock = vi.hoisted(() => vi.fn());
const provisionMock = vi.hoisted(() => vi.fn());
const reconcileMock = vi.hoisted(() => vi.fn());
const setActiveMock = vi.hoisted(() => vi.fn());
const listMock = vi.hoisted(() => vi.fn());
const repairMock = vi.hoisted(() => vi.fn());
const selectFolderMock = vi.hoisted(() => vi.fn());
const folderSelectableMock = vi.hoisted(() => vi.fn());
const readActiveMock = vi.hoisted(() => vi.fn());
const branchRead = vi.hoisted(() => ({
  loading: false,
  error: null as string | null,
  currentBranch: "main",
  ordinaryFolder: false,
}));
vi.mock("./codingWorkbenchRepositories", () => ({
  repositorySelectable: (): Promise<boolean> => Promise.resolve(true),
  folderSelectable: folderSelectableMock,
  selectableRepositories: (): Promise<readonly never[]> => Promise.resolve([]),
}));
vi.mock("@/lib/useCodingWorkbenchRuntime", () => ({
  useCodingWorkbenchRuntime: runtimeHookMock,
}));

vi.mock("../../hooks/useRepositoryBranchState", () => ({
  useRepositoryBranchState: (): unknown => ({
    branches: [
      "main",
      "master",
      "dev",
      "trunk",
      "release/1",
      "release/1.0",
      "release/2",
      "feature/typed",
      "main-next",
    ].map((name) => ({ name, current: name === branchRead.currentBranch })),
    ...branchRead,
    refresh: vi.fn(),
  }),
}));

vi.mock("@/lib/task-workspace-api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/task-workspace-api")>()),
  provisionTaskWorkspace: provisionMock,
  reconcileTaskWorkspaces: reconcileMock,
  setActiveTaskWorkspace: setActiveMock,
  listTaskWorkspaces: listMock,
  repairTaskWorkspace: repairMock,
  getActiveTaskWorkspace: readActiveMock,
}));
vi.mock("@/lib/verified-task-workspace-binding", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/verified-task-workspace-binding")>()),
  selectFolderWorkspace: selectFolderMock,
}));

// The persisted row provisioning refused for the (repository, task) pair the setup card derives
// from the target branch, carrying the classified finding and the server's recovery hint.
function refusedWorkspace(
  hint: { readonly strategy: string; readonly operatorActionRequired: boolean },
  marker = "identity-schema-retired",
): unknown {
  return {
    workspaceId: "ws-refused",
    taskId: codingWorkbenchSetupTaskId("main"),
    driftMarkers: [marker],
    recoveryHints: [{ marker, ...hint }],
  };
}

function pointerDrift(): Error {
  return Object.assign(new Error("sensitive worktree detail"), {
    code: "POINTER_DRIFT",
    failureClass: "repairable",
  });
}

// A content-free reconciliation report whose single entry classifies the just-provisioned workspace.
// `verifyBoundWorkspace` reads only `entries[].workspaceId` and `.status`, so the minimal shape suffices.
function reconciliationReport(
  workspaceId: string,
  status: "healthy" | "drifted",
): { readonly entries: readonly { readonly workspaceId: string; readonly status: string }[] } {
  return { entries: [{ workspaceId, status }] };
}

function successfulBind(): void {
  provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-selected" }, created: true });
  reconcileMock.mockResolvedValue(reconciliationReport("ws-selected", "healthy"));
  setActiveMock.mockResolvedValue({});
}

function binding(): WorkspaceBinding {
  return {
    schemaVersion: "1",
    workspaceId: "ws-1",
    taskId: "task-1",
    activeRoot: "/managed/repo/ws-1",
    boundSurfaces: [],
    gitDeliveryRoot: "/managed/repo/ws-1",
    editorProjectRoot: "/managed/repo/ws-1",
  };
}

function workspaceApi(overrides: Partial<ActiveWorkspaceApi> = {}): ActiveWorkspaceApi {
  return {
    instances: [],
    activeBinding: null,
    activeInstance: null,
    activeRoot: null,
    loading: false,
    switching: false,
    error: null,
    inventoryUnavailable: false,
    errorCode: null,
    readFailed: false,
    refresh: vi.fn(() => Promise.resolve(true)),
    switchTo: vi.fn(() => Promise.resolve(true)),
    clearActive: vi.fn(() => Promise.resolve(true)),
    pause: vi.fn(() => Promise.resolve(true)),
    resume: vi.fn(() => Promise.resolve(true)),
    prepareHandoff: vi.fn(() => Promise.resolve(true)),
    repair: vi.fn(() => Promise.resolve(true)),
    provision: vi.fn(() => Promise.resolve(true)),
    ...overrides,
  };
}

function liveState(
  runtimeAvailable = true,
  runtimeEvidenceClass:
    "platform-qualified" | "functional-not-platform-qualified" = "platform-qualified",
): CodingWorkbenchRuntimeState {
  return {
    ...createInitialCodingWorkbenchRuntimeState(),
    // The window's run has been read and there is none: an automatic activation waits for that (U-3).
    run: { status: "ready", value: null, error: null },
    runtime: {
      status: "ready",
      value: {
        schemaVersion: "1",
        requestedMode: "governed-assist",
        deploymentCeiling: "supervised-coding",
        effectiveMode: "governed-assist",
        runtimeAvailable,
        selectableAgents: ["build"],
        ...(runtimeAvailable ? { runtimeEvidenceClass } : {}),
      },
      error: null,
    },
  };
}

function actions(): CodingWorkbenchRuntimeActions {
  return {
    setRequestedMode: vi.fn(),
    setAgent: vi.fn(),
    setRuntimePreference: vi.fn(),
    setSelectedModel: vi.fn(),
    adoptModel: vi.fn(),
    setReasoningEffort: vi.fn(),
    dismissRefusal: vi.fn(),
    refreshProfile: vi.fn(() => Promise.resolve()),
    refreshSource: vi.fn(() => Promise.resolve()),
    refreshRuntime: vi.fn(() => Promise.resolve()),
    refreshRun: vi.fn(() => Promise.resolve()),
    readRunQuietly: vi.fn(() => Promise.resolve(true)),
    start: vi.fn(() => Promise.resolve()),
    cancelStart: vi.fn(),
    decideApproval: vi.fn(() => Promise.resolve()),
    stop: vi.fn(() => Promise.resolve()),
    takeover: vi.fn(() => Promise.resolve()),
    retry: vi.fn(() => Promise.resolve()),
    pause: vi.fn(() => Promise.resolve()),
    resume: vi.fn(() => Promise.resolve()),
    submitFollowUp: vi.fn(() => Promise.resolve()),
    revert: vi.fn(() => Promise.resolve()),
    inboxAction: vi.fn(() => Promise.resolve()),
    revokeResearchGrant: vi.fn(() => Promise.resolve()),
  };
}

function renderWorkbench(
  api: ActiveWorkspaceApi,
  state: CodingWorkbenchRuntimeState = liveState(),
  selectedRoot?: string,
  workbenchSlot = 0,
): ReturnType<typeof render> {
  runtimeHookMock.mockReturnValue({ state, actions: actions() });
  return render(
    <WorkbenchSlotProvider slot={workbenchSlot}>
      <ActiveWorkspaceProvider value={api}>
        {selectedRoot === undefined || api.activeBinding !== null ? (
          <CodingWorkbenchWindow selectedRoot={selectedRoot} />
        ) : (
          <CodingWorkbenchSetup
            selectedRoot={selectedRoot}
            selectedBaseBranch={branchRead.currentBranch}
            refreshWorkspace={api.refresh}
            runtimePosture="verified"
            renderRepositoryControls={(pending): ReactNode => (
              <>
                <select aria-label="Choose coding repository" disabled={pending}>
                  <option>{selectedRoot.split("/").at(-1)}</option>
                </select>
                <select aria-label="Choose coding branch" disabled={pending}>
                  <option>{branchRead.currentBranch}</option>
                </select>
              </>
            )}
          />
        )}
      </ActiveWorkspaceProvider>
    </WorkbenchSlotProvider>,
  );
}

function setupSection(): HTMLElement | null {
  return screen.queryByRole("region", { name: "Code setup" });
}

// Repository/base attribution pins remain at the owning setup component after the issue wizard's
// removal; issue prompts now carry their bound repository directly to the preview route.
function BoundSetup({ base }: { readonly base: string }): ReactNode {
  return (
    <CodingWorkbenchSetup
      selectedRoot="/repos/target"
      selectedBaseBranch={base}
      refreshWorkspace={async () => true}
      runtimePosture="verified"
    />
  );
}

function bindButton(): HTMLElement {
  return screen.getByRole("button", { name: "Bind workspace" });
}

async function bindable(): Promise<HTMLElement> {
  const button = bindButton();
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

interface DeferredRequest<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: Error) => void;
}

function deferredRequest<T>(): DeferredRequest<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((settle, fail) => {
    resolve = settle;
    reject = fail;
  });
  return { promise, resolve, reject };
}

// Runs the bind sequence's remaining continuations to completion. Used where the assertion is that
// NOTHING is published, which has no positive signal of its own to wait for.
async function flushBindSequence(): Promise<void> {
  await act(async () => {
    for (let step = 0; step < 8; step += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  provisionMock.mockReset();
  reconcileMock.mockReset();
  setActiveMock.mockReset();
  listMock.mockReset();
  repairMock.mockReset();
  selectFolderMock.mockReset();
  readActiveMock.mockReset();
  folderSelectableMock.mockReset().mockResolvedValue(true);
  branchRead.ordinaryFolder = false;
  branchRead.currentBranch = "main";
  branchRead.loading = false;
  branchRead.error = null;
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetClientDiagnosticWriter();
});

describe("CodingWorkbenchSetup", () => {
  it.each(["loading", "failed"])("does not bind while branch inventory is %s", async (state) => {
    branchRead.loading = state === "loading";
    branchRead.error = state === "failed" ? "Branch lookup failed" : null;
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");
    await flushBindSequence();
    expect(bindButton()).toBeDisabled();
    await userEvent.setup().click(bindButton());
    expect(provisionMock).not.toHaveBeenCalled();
  });

  it("renders the setup section while the runtime is available and no binding is active", async () => {
    const { container } = renderWorkbench(workspaceApi());

    expect(setupSection()).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding branch" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Bind workspace" })).toBeInTheDocument();
    expect(screen.queryByTestId("coding-workbench-setup-runtime-note")).not.toBeInTheDocument();

    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  // ADR-0163 D9: the bootstrap setup section is the FIRST screen a fresh evaluation install shows.
  // A clean form here would imply a verified runtime.
  it("states the unverified evaluation runtime on the bootstrap setup screen", async () => {
    const { container } = renderWorkbench(
      workspaceApi(),
      liveState(true, "functional-not-platform-qualified"),
    );

    expect(setupSection()).toBeInTheDocument();
    const note = screen.getByTestId("coding-workbench-setup-runtime-evaluation-note");
    expect(note).toHaveTextContent(/unverified evaluation runtime/iu);
    // The unavailable note states a different condition and must not appear alongside it.
    expect(screen.queryByTestId("coding-workbench-setup-runtime-note")).not.toBeInTheDocument();

    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  it("renders neither runtime note on a platform-qualified install", () => {
    renderWorkbench(workspaceApi(), liveState(true, "platform-qualified"));

    expect(setupSection()).toBeInTheDocument();
    expect(screen.queryByTestId("coding-workbench-setup-runtime-note")).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("coding-workbench-setup-runtime-evaluation-note"),
    ).not.toBeInTheDocument();
  });

  it("prefills the selected Workbench repository without granting managed execution authority", async () => {
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");

    expect(setupSection()).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "selected",
    );
    await bindable();
    expect(setActiveMock).not.toHaveBeenCalled();
  });

  it("binds the entered checkout through provision, reconciliation, activation, and a refresh", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-9", "healthy"));
    setActiveMock.mockResolvedValue({});
    renderWorkbench(api, liveState(), "/repos/keiko-checkout");

    await user.click(await bindable());

    await waitFor(() => {
      expect(api.refresh).toHaveBeenCalledTimes(1);
    });
    expect(provisionMock).toHaveBeenCalledWith({
      root: "/repos/keiko-checkout",
      taskId: codingWorkbenchSetupTaskId("main"),
      baseBranch: "main",
      requestedBy: "studio-operator",
    });
    // Reconciliation stamps the verified head before activation, so a hand-bound repo is startable
    // without an out-of-band API call (#2476).
    expect(reconcileMock).toHaveBeenCalledWith({ root: "/repos/keiko-checkout" });
    expect(setActiveMock).toHaveBeenCalledWith({
      workspaceId: "ws-9",
      requestedBy: "studio-operator",
    });
  });

  // A further Workbench binds on its own slot, so the primary Workbench's workspace stays put.
  it("binds a checkout from a further Workbench on that Workbench's own slot", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-9", "healthy"));
    setActiveMock.mockResolvedValue({});
    renderWorkbench(api, liveState(), "/repos/keiko-checkout", 3);

    await user.click(await bindable());

    await waitFor(() => {
      expect(api.refresh).toHaveBeenCalledTimes(1);
    });
    expect(provisionMock).toHaveBeenCalledWith(expect.objectContaining({ workbenchSlot: 3 }));
    expect(setActiveMock).toHaveBeenCalledWith({
      workspaceId: "ws-9",
      requestedBy: "studio-operator",
      workbenchSlot: 3,
    });
  });

  it("keeps the run unstartable with a content-free retry when reconciliation does not verify", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-9", "drifted"));
    renderWorkbench(api, liveState(), "/repos/dirty-checkout");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent(
      "The workspace could not be verified. Reconciliation did not confirm a clean, matching checkout, so the run stays unavailable. Review the repository and try again.",
    );
    expect(alert).not.toHaveTextContent("drifted");
    // A workspace reconciliation cannot verify is never activated; the setup surface stays for a retry.
    expect(setActiveMock).not.toHaveBeenCalled();
    expect(api.refresh).not.toHaveBeenCalled();
    expect(setupSection()).toBeInTheDocument();
  });

  it("treats a reconciliation error as a content-free verify failure and never activates", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockRejectedValue(new Error("RECONCILIATION_UNAVAILABLE"));
    renderWorkbench(api, liveState(), "/repos/x");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent("The workspace could not be verified.");
    expect(alert).not.toHaveTextContent("RECONCILIATION_UNAVAILABLE");
    expect(setActiveMock).not.toHaveBeenCalled();
    expect(setupSection()).toBeInTheDocument();
  });

  it("surfaces a content-free bind failure when activation fails after a healthy reconcile", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-9", "healthy"));
    setActiveMock.mockRejectedValue(new Error("ACTIVATION_FAILED"));
    renderWorkbench(api, liveState(), "/repos/x");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent(
      "The workspace could not be bound. Review the repository path and target branch.",
    );
    expect(alert).not.toHaveTextContent("ACTIVATION_FAILED");
    // Activation ran (reconcile verified) but failed before the refresh; no bound surface flips.
    expect(setActiveMock).toHaveBeenCalledTimes(1);
    expect(api.refresh).not.toHaveBeenCalled();
  });

  // Provision, reconcile and activate all COMPLETED here — only the shared context refresh did
  // not settle (a newer operation superseded it). Reporting that as the generic bind failure told
  // the operator to review a path and branch that were both accepted, and hid the fact that the
  // workspace IS bound (#3381 review).
  it("names a bound workspace whose view could not refresh instead of blaming the bind", async () => {
    const user = userEvent.setup();
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    const api = workspaceApi({ refresh: vi.fn(() => Promise.resolve(false)) });
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-9", "healthy"));
    setActiveMock.mockResolvedValue({});
    renderWorkbench(api, liveState(), "/repos/x");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent(
      "The workspace was bound, but this view could not refresh. Open Task workspaces and use Refresh.",
    );
    expect(alert).not.toHaveTextContent("Review the repository path and target branch.");
    expect(api.refresh).toHaveBeenCalledTimes(1);
    expect(diagnostics).toContain("[keiko] coding workbench workspace refresh did not settle");
  });

  it("names a bound workspace whose refresh threw instead of blaming the bind", async () => {
    const user = userEvent.setup();
    const diagnostics: string[] = [];
    setClientDiagnosticWriter((message) => diagnostics.push(message));
    const api = workspaceApi({
      refresh: vi.fn(() => Promise.reject(new Error("REFRESH_TRANSPORT_FAILED"))),
    });
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-9", "healthy"));
    setActiveMock.mockResolvedValue({});
    renderWorkbench(api, liveState(), "/repos/x");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent("The workspace was bound, but this view could not refresh.");
    expect(alert).not.toHaveTextContent("Review the repository path and target branch.");
    expect(alert).not.toHaveTextContent("REFRESH_TRANSPORT_FAILED");
    expect(
      diagnostics.some((line) =>
        line.includes("[keiko] coding workbench workspace refresh failed"),
      ),
    ).toBe(true);
  });

  it("surfaces a content-free alert when the bind fails and never activates", async () => {
    const user = userEvent.setup();
    provisionMock.mockRejectedValue(new Error("WORKSPACE_ROOT_INVALID"));
    renderWorkbench(workspaceApi(), liveState(), "/repos/broken");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent(
      "The workspace could not be bound. Review the repository path and target branch.",
    );
    expect(alert).not.toHaveTextContent("WORKSPACE_ROOT_INVALID");
    expect(setActiveMock).not.toHaveBeenCalled();
  });

  it("binds a separate task when another installation already owns the default task branch", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockRejectedValueOnce(
      Object.assign(new Error("Existing task branch"), {
        code: "BRANCH_CONFLICT",
        failureClass: "blocked",
      }),
    );
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-new" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-new", "healthy"));
    renderWorkbench(api, liveState(), "/repos/selected");
    await user.click(await bindable());
    await waitFor(() => expect(api.refresh).toHaveBeenCalledOnce());
    expect(provisionMock).toHaveBeenCalledTimes(2);
    expect(provisionMock.mock.calls[1]?.[0]).toEqual({
      root: "/repos/selected",
      baseBranch: "main",
      taskId: expect.stringMatching(/^coding-workbench-main-[a-f0-9-]+$/u),
      requestedBy: "studio-operator",
    });
    expect(setActiveMock).toHaveBeenCalledWith({
      workspaceId: "ws-new",
      requestedBy: "studio-operator",
    });
  });

  it("explains a blocked task-branch conflict without exposing server detail", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockRejectedValue(
      Object.assign(new Error("sensitive repository detail"), {
        code: "BRANCH_CONFLICT",
        failureClass: "blocked",
      }),
    );
    renderWorkbench(api, liveState(), "/repos/selected");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent(
      "The task branch for this coding run already exists. Remove the previous branch or its managed workspace. Alternatively, choose a different target branch.",
    );
    expect(alert).not.toHaveTextContent("sensitive repository detail");
    expect(reconcileMock).not.toHaveBeenCalled();
    expect(setActiveMock).not.toHaveBeenCalled();
    expect(api.refresh).not.toHaveBeenCalled();
    expect(setupSection()).toBeInTheDocument();
  });

  it("does not render once a binding is active", () => {
    renderWorkbench(workspaceApi({ activeBinding: binding() }));

    expect(setupSection()).not.toBeInTheDocument();
  });

  it("uses the selected repository's checked-out branch", async () => {
    branchRead.currentBranch = "dev";
    successfulBind();
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");
    await userEvent.setup().click(await bindable());
    await waitFor(() => expect(provisionMock).toHaveBeenCalled());
    expect(provisionMock.mock.calls[0]?.[0]).toMatchObject({ baseBranch: "dev" });
  });

  it("uses the explicitly selected base branch", async () => {
    successfulBind();
    render(<BoundSetup base="master" />);
    await userEvent.setup().click(await bindable());
    await waitFor(() => expect(provisionMock).toHaveBeenCalled());
    expect(provisionMock.mock.calls[0]?.[0]).toMatchObject({ baseBranch: "master" });
  });

  it("replaces the selected base branch when it changes on the same repository", async () => {
    successfulBind();
    const view = render(<BoundSetup base="master" />);
    await bindable();
    view.rerender(<BoundSetup base="release/2" />);
    await userEvent.setup().click(await bindable());
    await waitFor(() => expect(provisionMock).toHaveBeenCalled());
    expect(provisionMock.mock.calls[0]?.[0]).toMatchObject({ baseBranch: "release/2" });
  });

  it.each([
    {
      code: "INVALID_BASE_BRANCH",
      failureClass: "blocked",
      text: "The target branch does not exist in this repository.",
    },
    {
      // Field defect 1.1.1: a branch name outside the supported characters was refused behind the
      // generic sentence, which sent the operator to re-check a branch that was spelled correctly.
      code: "INVALID_REQUEST",
      failureClass: "blocked",
      text: "Branch names may contain letters, digits and the characters . _ - / ( ) + @ = , only.",
    },
    {
      code: "MISSING_REPOSITORY",
      failureClass: "blocked",
      text: "The repository path is not inside a local Git repository.",
    },
    {
      code: "UNSAFE_PATH",
      failureClass: "blocked",
      text: "Keiko cannot work in this folder: it lies outside the allowed folders or holds Keiko's own program or data.",
    },
    {
      code: "LOCK_CONTENTION",
      failureClass: "retryable",
      text: "Another action currently holds this task workspace.",
    },
    {
      code: "WORKSPACE_PROVISIONING_UNAVAILABLE",
      failureClass: undefined,
      text: "Managed task workspaces are not configured on this installation",
    },
    {
      code: "PROVISIONING_FAILED",
      failureClass: "terminal",
      text: "Keiko could not create the managed task workspace for this repository.",
    },
  ])(
    "names a $code refusal instead of the generic sentence",
    async ({ code, failureClass, text }) => {
      const user = userEvent.setup();
      provisionMock.mockRejectedValue(
        Object.assign(new Error("sensitive detail"), { code, failureClass }),
      );
      renderWorkbench(workspaceApi(), liveState(), "/repos/selected");

      await user.click(await bindable());

      const alert = await screen.findByText(
        (_, node) => node?.id === "coding-workbench-setup-alert",
      );
      expect(alert).toHaveTextContent(text);
      expect(alert).not.toHaveTextContent("Review the repository path and target branch.");
      expect(alert).not.toHaveTextContent("sensitive detail");
      expect(reconcileMock).not.toHaveBeenCalled();
      expect(setActiveMock).not.toHaveBeenCalled();
    },
  );

  // A refusal and its repair offer belong to the path they were answered for. Switching the
  // workbench-wide selection moves the path field on; the stale offer must go with it, or "Repair
  // and bind" would apply the old workspace's repair under the new path (review of ec04288dc).
  it("withdraws a repair offer when the selected repository changes", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "reconcile-pointer", operatorActionRequired: false }),
    ]);
    const view = renderWorkbench(api, liveState(), "/repos/selected");

    await user.click(await bindable());
    expect(await screen.findByRole("button", { name: "Repair and bind" })).toBeInTheDocument();

    view.rerender(
      <ActiveWorkspaceProvider value={api}>
        <CodingWorkbenchWindow selectedRoot="/repos/other" />
      </ActiveWorkspaceProvider>,
    );

    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "other",
    );
    expect(screen.queryByRole("button", { name: "Repair and bind" })).not.toBeInTheDocument();
    expect(document.getElementById("coding-workbench-setup-alert")).not.toBeInTheDocument();
    expect(repairMock).not.toHaveBeenCalled();
  });

  it("withdraws a repair offer when the selected branch changes", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "reconcile-pointer", operatorActionRequired: false }),
    ]);
    const view = render(
      <ActiveWorkspaceProvider value={api}>
        <CodingWorkbenchSetup
          selectedRoot="/repos/selected"
          selectedBaseBranch="main"
          refreshWorkspace={api.refresh}
          runtimePosture="verified"
        />
      </ActiveWorkspaceProvider>,
    );
    await user.click(await bindable());
    expect(await screen.findByRole("button", { name: "Repair and bind" })).toBeInTheDocument();
    view.rerender(
      <ActiveWorkspaceProvider value={api}>
        <CodingWorkbenchSetup
          selectedRoot="/repos/selected"
          selectedBaseBranch="main-next"
          refreshWorkspace={api.refresh}
          runtimePosture="verified"
        />
      </ActiveWorkspaceProvider>,
    );
    expect(screen.queryByRole("button", { name: "Repair and bind" })).not.toBeInTheDocument();
    expect(repairMock).not.toHaveBeenCalled();
  });

  // #3381 review: the withdrawal above only ever cleared an EXISTING error, so a bind that was
  // still PENDING when its inputs moved kept its right to publish. The workbench-wide selection
  // moves the path field while the fields themselves are disabled, so the deferred sequence could
  // land a repair offer answered for `/repos/selected` beside a card showing `/repos/other` —
  // "Repair and bind" one click away from repairing and activating the wrong workspace.
  // PR #3625 review: a selection made during a bind could start an overlapping bind whose late
  // completion re-selects the older repository, so the controls lock while a bind is in flight.
  it("locks the repository selection while a bind is in flight", async () => {
    const user = userEvent.setup();
    provisionMock.mockImplementation(() => new Promise(() => undefined));
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");
    const repository = screen.getByRole("combobox", { name: "Choose coding repository" });
    await waitFor(() => expect(repository).toBeEnabled());

    await user.click(await bindable());

    expect(screen.getByRole("button", { name: "Binding…" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toBeDisabled();
  });

  it("publishes nothing from a pending bind whose inputs changed while it ran", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    let refuseProvision: (error: unknown) => void = () => undefined;
    provisionMock.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          refuseProvision = reject;
        }),
    );
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "reconcile-pointer", operatorActionRequired: false }),
    ]);
    const view = renderWorkbench(api, liveState(), "/repos/selected");

    await user.click(await bindable());
    expect(screen.getByRole("button", { name: "Binding…" })).toBeDisabled();

    view.rerender(
      <ActiveWorkspaceProvider value={api}>
        <CodingWorkbenchWindow selectedRoot="/repos/other" />
      </ActiveWorkspaceProvider>,
    );
    expect(screen.getByRole("combobox", { name: "Choose coding repository" })).toHaveTextContent(
      "other",
    );

    refuseProvision(pointerDrift());
    await waitFor(() => {
      expect(listMock).toHaveBeenCalled();
    });
    await flushBindSequence();

    expect(document.getElementById("coding-workbench-setup-alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Repair and bind" })).not.toBeInTheDocument();
    expect(repairMock).not.toHaveBeenCalled();
  });

  it("stops a setup bind before activation when the card changes its repository during verification", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    let finishVerify!: (value: ReturnType<typeof reconciliationReport>) => void;
    successfulBind();
    reconcileMock.mockImplementationOnce(
      () =>
        new Promise<ReturnType<typeof reconciliationReport>>((resolve) => (finishVerify = resolve)),
    );
    const view = renderWorkbench(api, liveState(), "/repos/selected");
    await user.click(await bindable());
    await waitFor(() => expect(reconcileMock).toHaveBeenCalledOnce());

    view.rerender(
      <ActiveWorkspaceProvider value={api}>
        <CodingWorkbenchWindow selectedRoot="/repos/other" />
      </ActiveWorkspaceProvider>,
    );
    await act(async () => finishVerify(reconciliationReport("ws-selected", "healthy")));

    expect(setActiveMock).not.toHaveBeenCalled();
    expect(document.getElementById("coding-workbench-setup-alert")).not.toBeInTheDocument();
  });

  it("stops an approved setup repair before verification when the card re-pairs", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    let finishRepair!: (value: { applied: boolean; driftMarkers: readonly string[] }) => void;
    successfulBind();
    provisionMock.mockRejectedValueOnce(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "reconcile-pointer", operatorActionRequired: false }),
    ]);
    repairMock.mockImplementationOnce(
      () =>
        new Promise<{ applied: boolean; driftMarkers: readonly string[] }>(
          (resolve) => (finishRepair = resolve),
        ),
    );
    renderWorkbench(api, liveState(), "/repos/selected");
    await user.click(await bindable());
    await user.click(await screen.findByRole("button", { name: "Repair and bind" }));
    await waitFor(() => expect(repairMock).toHaveBeenCalledOnce());

    act(() => notifyCodingAppSessionChanged());
    await act(async () => finishRepair({ applied: true, driftMarkers: [] }));

    expect(reconcileMock).not.toHaveBeenCalled();
    expect(setActiveMock).not.toHaveBeenCalled();
    expect(document.getElementById("coding-workbench-setup-alert")).not.toBeInTheDocument();
  });

  it("does not bind an ordinary folder after re-pairing during its selection read", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    let finishSelection!: (available: boolean) => void;
    branchRead.ordinaryFolder = true;
    folderSelectableMock.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (finishSelection = resolve)),
    );
    renderWorkbench(api, liveState(), "/repos/selected");
    await user.click(await bindable());
    await waitFor(() => expect(folderSelectableMock).toHaveBeenCalledOnce());

    act(() => notifyCodingAppSessionChanged());
    await act(async () => finishSelection(true));

    expect(selectFolderMock).not.toHaveBeenCalled();
    expect(provisionMock).not.toHaveBeenCalled();
    expect(document.getElementById("coding-workbench-setup-alert")).not.toBeInTheDocument();
  });

  it("does not publish an already-applied setup activation from a retired card", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    const onBoundRepository = vi.fn();
    let finishActivation!: (active: Record<string, never>) => void;
    successfulBind();
    setActiveMock.mockImplementationOnce(
      () => new Promise<Record<string, never>>((resolve) => (finishActivation = resolve)),
    );
    render(
      <CodingWorkbenchSetup
        selectedRoot="/repos/selected"
        refreshWorkspace={api.refresh}
        onBoundRepository={onBoundRepository}
        runtimePosture="verified"
      />,
    );
    await user.click(await bindable());
    await waitFor(() => expect(setActiveMock).toHaveBeenCalledOnce());
    act(() => notifyCodingAppSessionChanged());
    await act(async () => finishActivation({}));

    expect(onBoundRepository).not.toHaveBeenCalled();
    expect(api.refresh).not.toHaveBeenCalled();
    expect(document.getElementById("coding-workbench-setup-alert")).not.toBeInTheDocument();
  });

  // The 2026-09-03 defect: an existing managed workspace the server could not re-verify was
  // refused with 409 POINTER_DRIFT, the card blamed the path and branch, and the row had no exit.
  it("offers the operator-approved repair for a refused existing workspace, then verifies and activates", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "reconcile-pointer", operatorActionRequired: false }),
    ]);
    repairMock.mockResolvedValue({ applied: true, driftMarkers: [] });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-refused", "healthy"));
    setActiveMock.mockResolvedValue({});
    renderWorkbench(api, liveState(), "/repos/selected");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent("Keiko could not re-verify it");
    expect(alert).toHaveTextContent("nothing is deleted");
    // The approver, not Keiko, supplies the provenance proof here: the retired identity cannot
    // separate the original worktree from a same-path replacement (#3381 review).
    expect(alert).toHaveTextContent("re-registers whatever is on disk there");
    expect(alert).toHaveTextContent("inspect the tree in Task workspaces first");
    expect(alert).not.toHaveTextContent("Review the repository path and target branch.");
    expect(alert).not.toHaveTextContent("sensitive worktree detail");
    expect(listMock).toHaveBeenCalledWith("/repos/selected");
    expect(setActiveMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Repair and bind" }));

    await waitFor(() => {
      expect(api.refresh).toHaveBeenCalledTimes(1);
    });
    // The click is the approval, and it names the strategy the server recommended.
    expect(repairMock).toHaveBeenCalledWith({
      workspaceId: "ws-refused",
      requestedBy: "studio-operator",
      strategy: "reconcile-pointer",
      operatorApproved: true,
    });
    expect(reconcileMock).toHaveBeenCalledWith({ root: "/repos/selected" });
    expect(setActiveMock).toHaveBeenCalledWith({
      workspaceId: "ws-refused",
      requestedBy: "studio-operator",
    });
  });

  // `automaticStrategyOf` returns `recreate-worktree` first for a missing worktree, and the #447
  // repair then prunes the stale registration and rebuilds it. The single sentence keyed to every
  // automatic strategy promised "nothing is deleted" on that path too (#3381 review).
  it("describes the repair by the recommended strategy, not one sentence for all of them", async () => {
    const user = userEvent.setup();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "recreate-worktree", operatorActionRequired: false }),
    ]);
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent("Keiko could not re-verify it");
    expect(alert).toHaveTextContent("rebuilds the worktree from its task branch");
    expect(alert).not.toHaveTextContent("nothing is deleted");
    expect(await screen.findByRole("button", { name: "Repair and bind" })).toBeInTheDocument();
  });

  it("describes a stale-lock repair as touching no worktree", async () => {
    const user = userEvent.setup();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace(
        { strategy: "release-stale-lock", operatorActionRequired: false },
        "lock-stale",
      ),
    ]);
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent("releases the stale lock an interrupted action left behind");
    expect(alert).not.toHaveTextContent("nothing is deleted");
  });

  it("names an operator-required finding without offering a repair", async () => {
    const user = userEvent.setup();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "operator-repair", operatorActionRequired: true }, "head-moved"),
    ]);
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent("Keiko cannot repair it automatically");
    expect(screen.queryByRole("button", { name: "Repair and bind" })).not.toBeInTheDocument();
    expect(repairMock).not.toHaveBeenCalled();
    expect(setActiveMock).not.toHaveBeenCalled();
  });

  it("reports a repair the server did not apply and never activates", async () => {
    const user = userEvent.setup();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockResolvedValue([
      refusedWorkspace({ strategy: "recreate-worktree", operatorActionRequired: false }),
    ]);
    repairMock.mockResolvedValue({ applied: false, driftMarkers: ["branch-deleted"] });
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");

    await user.click(await bindable());
    await user.click(await screen.findByRole("button", { name: "Repair and bind" }));

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    await waitFor(() => {
      expect(alert).toHaveTextContent("Keiko cannot repair it automatically");
    });
    expect(screen.queryByRole("button", { name: "Repair and bind" })).not.toBeInTheDocument();
    expect(reconcileMock).not.toHaveBeenCalled();
    expect(setActiveMock).not.toHaveBeenCalled();
    expect(setupSection()).toBeInTheDocument();
  });

  it("falls back to the finding-free operator sentence when the refused row cannot be listed", async () => {
    const user = userEvent.setup();
    provisionMock.mockRejectedValue(pointerDrift());
    listMock.mockRejectedValue(new Error("HTTP 503"));
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");

    await user.click(await bindable());

    const alert = await screen.findByText((_, node) => node?.id === "coding-workbench-setup-alert");
    expect(alert).toHaveTextContent("its state could not be re-verified");
    expect(screen.queryByRole("button", { name: "Repair and bind" })).not.toBeInTheDocument();
  });

  it("stays reachable with an honest note when the runtime is not confirmed available", () => {
    renderWorkbench(workspaceApi(), liveState(false));

    // #2476 AC4 — the setup no longer disappears behind runtime availability; it renders and honestly
    // explains why starting a run is unavailable so a workspace can still be bound.
    expect(setupSection()).toBeInTheDocument();
    expect(screen.getByTestId("coding-workbench-setup-runtime-note")).toHaveTextContent(
      "Starting a coding run is unavailable on this installation until the coding runtime is active.",
    );
  });

  it.each([
    ["payload-missing", "Files required by the coding runtime are missing", "error"],
    ["payload-tampered", "could not verify the integrity of its coding runtime files", "error"],
    ["managed-runtime-unverified", "could not verify its bundled coding runtime", "error"],
    ["gateway-service-unqualified", "only a release-qualified Keiko package can use", "hint"],
  ] as const)(
    "preserves the known runtime prerequisite in setup: %s",
    (reason, explanation, tone) => {
      render(
        <CodingWorkbenchSetup
          selectedRoot={undefined}
          refreshWorkspace={vi.fn(async () => true)}
          runtimePosture="unavailable"
          runtimeUnavailableReason={reason}
        />,
      );
      const notice = screen.getByTestId("coding-workbench-setup-runtime-note");
      expect(notice).toHaveTextContent(explanation);
      expect(notice).toHaveAttribute("data-tone", tone);
      expect(screen.getAllByRole(tone === "error" ? "alert" : "status")).toContain(notice);
      expect(notice).not.toHaveTextContent(/npm install|darwin|Mac/u);
    },
  );

  it("derives a content-free idempotent task id from the target branch", () => {
    expect(codingWorkbenchSetupTaskId("dev")).toBe("coding-workbench-dev");
    expect(codingWorkbenchSetupTaskId("feat/Native Program")).toBe(
      "coding-workbench-feat-native-program",
    );
    expect(codingWorkbenchSetupTaskId("///")).toBe("coding-workbench");
  });

  it("strips only leading and trailing dashes, keeping interior runs intact", () => {
    expect(stripLeadingAndTrailingDashes("")).toBe("");
    expect(stripLeadingAndTrailingDashes("-")).toBe("");
    expect(stripLeadingAndTrailingDashes("----")).toBe("");
    expect(stripLeadingAndTrailingDashes("-a-")).toBe("a");
    expect(stripLeadingAndTrailingDashes("--a--b--")).toBe("a--b");
    expect(stripLeadingAndTrailingDashes("a-b")).toBe("a-b");
  });

  // SonarCloud S8786 regression: the previous /^-+|-+$/gu alternation of two unbounded
  // quantifiers is provably O(n) here (each side is anchored and can match at most once), but
  // codingWorkbenchSetupTaskId's own pipeline never hands the strip step more than a single
  // leading/trailing "-" — so this guards the extracted helper directly against a raw,
  // adversarially large dash-only input the original regex was designed to handle.
  it("stays fast trimming an adversarially large dash-only string", () => {
    const start = Date.now();
    const result = stripLeadingAndTrailingDashes("-".repeat(20_000));
    if (process.env.KEIKO_ENFORCE_WALL_CLOCK_BUDGETS === "1")
      expect(Date.now() - start).toBeLessThan(1000);
    expect(result).toBe("");
  });

  // #3563 handoff: the bootstrap card's onBoundRepository callback is what tells the parent window
  // to switch its repository selection onto the workspace the operator just bound. Without it, a
  // successful bind flipped the setup card away but the composer chip stayed on the old repo, so
  // the operator saw the setup vanish with no visible confirmation the new binding was in effect.
  it("reports the bound repository to the parent once the shared context refresh settles", async () => {
    const user = userEvent.setup();
    const api = workspaceApi();
    const onBoundRepository = vi.fn();
    provisionMock.mockResolvedValue({ instance: { workspaceId: "ws-9" }, created: true });
    reconcileMock.mockResolvedValue(reconciliationReport("ws-9", "healthy"));
    setActiveMock.mockResolvedValue({});
    render(
      <ActiveWorkspaceProvider value={api}>
        <CodingWorkbenchSetup
          selectedRoot="/repos/keiko-checkout"
          refreshWorkspace={api.refresh}
          runtimePosture="verified"
          onBoundRepository={onBoundRepository}
        />
      </ActiveWorkspaceProvider>,
    );

    await user.click(await bindable());

    await waitFor(() => {
      expect(onBoundRepository).toHaveBeenCalledWith("/repos/keiko-checkout");
    });
  });
});

// Integration pins run the production Window and its automatic location-binding hook. The unit
// setup-card tests above separately cover the explicit bootstrap form.
describe("Workbench automatic binding through the production Window", () => {
  function renderWindow(): ReturnType<typeof render> {
    runtimeHookMock.mockReturnValue({ state: liveState(), actions: actions() });
    return render(
      <ActiveWorkspaceProvider value={workspaceApi()}>
        <CodingWorkbenchWindow
          selectedRoot="/repos/selected"
          selectedBranch="main"
          selectedLocation="worktree"
        />
      </ActiveWorkspaceProvider>,
    );
  }

  it.each(["loading", "failed"])("does not bind when branch inventory is %s", async (status) => {
    branchRead.loading = status === "loading";
    branchRead.error = status === "failed" ? "Branch inventory unavailable" : null;
    renderWindow();
    await flushBindSequence();
    expect(provisionMock).not.toHaveBeenCalled();
    expect(setActiveMock).not.toHaveBeenCalled();
  });

  it("provisions, reconciles and activates through the real Window", async () => {
    successfulBind();
    renderWindow();
    await waitFor(() => expect(setActiveMock).toHaveBeenCalledOnce());
    expect(provisionMock).toHaveBeenCalledOnce();
    expect(reconcileMock).toHaveBeenCalledOnce();
    expect(provisionMock.mock.invocationCallOrder[0]).toBeLessThan(
      reconcileMock.mock.invocationCallOrder[0] ?? 0,
    );
    expect(reconcileMock.mock.invocationCallOrder[0]).toBeLessThan(
      setActiveMock.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it.each(["drifted", "missing"])("does not activate when reconciliation is %s", async (status) => {
    successfulBind();
    reconcileMock.mockResolvedValue({
      entries: status === "missing" ? [] : [{ workspaceId: "ws-selected", status }],
    });
    renderWindow();
    await waitFor(() => expect(reconcileMock).toHaveBeenCalledOnce());
    await flushBindSequence();
    expect(setActiveMock).not.toHaveBeenCalled();
    expect(provisionMock).toHaveBeenCalledOnce();
  });
});

// Owner decision 2026-10-30: the Workbench works in any folder. A registered folder that is not a
// Git repository needs no branch: the card binds it in place, with a hint instead of a failure.
describe("CodingWorkbenchSetup in an ordinary folder", () => {
  function folderMode(): void {
    branchRead.ordinaryFolder = true;
    branchRead.currentBranch = "";
    branchRead.error = null;
  }

  it("enables the bind without a branch, states the folder help and passes axe", async () => {
    folderMode();
    const { container } = renderWorkbench(workspaceApi(), liveState(), "/repos/plain-folder");
    expect(await bindable()).toBeEnabled();
    expect(
      screen.getByText(/Keiko works directly in this folder without a branch\./u),
    ).toBeInTheDocument();
    const report = await axe(container);
    expect(
      report.violations.filter((violation) =>
        ["serious", "critical"].includes(violation.impact ?? ""),
      ),
    ).toEqual([]);
  });

  function FolderSetupWithSlotOwner({
    refreshWorkspace,
    onBoundRepository,
  }: {
    readonly refreshWorkspace: () => Promise<boolean>;
    readonly onBoundRepository: (root: string) => void;
  }): ReactNode {
    const active = useActiveWorkspaceState(3);
    return (
      <WorkbenchSlotProvider slot={3}>
        <CodingWorkbenchSetup
          selectedRoot="/repos/plain-folder"
          refreshWorkspace={refreshWorkspace}
          onBoundRepository={onBoundRepository}
          runtimePosture="verified"
        />
        <output aria-label="Active workspace">
          {active.activeBinding?.workspaceId ?? "unbound"}
        </output>
        {active.readFailed && (
          <button type="button" onClick={() => void active.refresh()}>
            Check active workspace again
          </button>
        )}
      </WorkbenchSlotProvider>
    );
  }

  const boundFolder = folderSelectionViewFixture(
    "/repos/plain-folder",
    "ws-plain-folder",
    "studio-operator",
  );

  async function folderSelectionRoute(): Promise<{
    readonly write: DeferredRequest<Response>;
    readonly settlement: DeferredRequest<Response>;
    readonly retrySettlement: DeferredRequest<Response>;
    readonly fetchImpl: Mock<typeof fetch>;
    readonly apply: () => void;
    readonly beginActiveRead: () => Promise<unknown>;
  }> {
    const route = await vi.importActual<typeof import("@/lib/task-workspace-api")>(
      "@/lib/task-workspace-api",
    );
    const binding = await vi.importActual<typeof import("@/lib/verified-task-workspace-binding")>(
      "@/lib/verified-task-workspace-binding",
    );
    selectFolderMock.mockImplementationOnce(binding.selectFolderWorkspace);
    readActiveMock.mockImplementation(route.getActiveTaskWorkspace);
    listMock.mockResolvedValue([]);
    const write = deferredRequest<Response>();
    const settlement = deferredRequest<Response>();
    const retrySettlement = deferredRequest<Response>();
    let settling = false;
    let active: typeof boundFolder | null = null;
    const fetchImpl = vi.fn<typeof fetch>((path, init) => {
      expect(new Headers(init?.headers).get(WORKBENCH_SLOT_HEADER)).toBe("3");
      if (path === "/api/task-workspaces/folder/attempt")
        return Promise.resolve(Response.json({ attemptToken: "test-folder-attempt" }));
      if (path === "/api/task-workspaces/folder") return write.promise;
      if (path === "/api/task-workspaces/folder/reconcile") {
        if (settling) return retrySettlement.promise;
        settling = true;
        return settlement.promise;
      }
      if (path === "/api/task-workspaces/active") return Promise.resolve(Response.json({ active }));
      throw new Error("Unexpected route in the folder setup fixture.");
    });
    vi.stubGlobal("fetch", fetchImpl);
    const apply = (): void => {
      active = boundFolder;
    };
    return {
      write,
      settlement,
      retrySettlement,
      fetchImpl,
      apply,
      beginActiveRead: () => route.getActiveTaskWorkspace(3),
    };
  }

  async function repairSlotDuringSelection(): Promise<void> {
    await act(async () => notifyCodingAppSessionChanged());
    // The new pairing's initial read completes before the old write reaches a verdict.
    expect(readActiveMock).toHaveBeenCalledExactlyOnceWith(3);
    expect(screen.getByLabelText("Active workspace")).toHaveTextContent("unbound");
    readActiveMock.mockClear();
  }

  it.each([
    { outcome: "a lost response", reads: 1 },
    { outcome: "a successful response", reads: 1 },
    { outcome: "a definite refusal", reads: 0 },
  ])("reconciles the current slot after re-pair for $outcome", async ({ outcome, reads }) => {
    folderMode();
    const user = userEvent.setup();
    const { write, settlement, fetchImpl, apply } = await folderSelectionRoute();
    const refreshWorkspace = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const onBoundRepository = vi.fn();
    render(
      <FolderSetupWithSlotOwner
        refreshWorkspace={refreshWorkspace}
        onBoundRepository={onBoundRepository}
      />,
    );

    await user.click(await bindable());
    await waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledWith(
        "/api/task-workspaces/folder",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            root: "/repos/plain-folder",
            requestedBy: "studio-operator",
            placeChosen: true,
            attemptToken: "test-folder-attempt",
          }),
        }),
      );
    });
    await repairSlotDuringSelection();
    await act(async () => {
      if (reads === 1) apply();
      if (outcome === "a lost response") {
        write.reject(new TypeError("Connection lost"));
        settlement.resolve(Response.json({ settled: true }));
      } else if (outcome === "a definite refusal")
        write.resolve(
          Response.json({ error: { code: "RUN_ACTIVE", message: "Run active" } }, { status: 409 }),
        );
      else write.resolve(Response.json({ active: boundFolder }));
    });

    expect(readActiveMock).toHaveBeenCalledTimes(reads);
    if (reads === 1) expect(readActiveMock).toHaveBeenCalledExactlyOnceWith(3);
    expect(screen.getByLabelText("Active workspace")).toHaveTextContent(
      reads === 1 ? "ws-plain-folder" : "unbound",
    );
    expect(refreshWorkspace).not.toHaveBeenCalled();
    expect(onBoundRepository).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("waits for the retired folder request to settle before the current owner re-reads", async () => {
    folderMode();
    const user = userEvent.setup();
    const { write, settlement, fetchImpl, apply } = await folderSelectionRoute();
    const refreshWorkspace = vi.fn<() => Promise<boolean>>().mockResolvedValue(true);
    const onBoundRepository = vi.fn();
    render(
      <FolderSetupWithSlotOwner
        refreshWorkspace={refreshWorkspace}
        onBoundRepository={onBoundRepository}
      />,
    );

    await user.click(await bindable());
    await waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledWith(
        "/api/task-workspaces/folder",
        expect.objectContaining({ method: "POST" }),
      );
    });
    await repairSlotDuringSelection();
    await act(async () => write.reject(new TypeError("Connection lost")));
    expect(readActiveMock).not.toHaveBeenCalled();
    expect(fetchImpl).toHaveBeenCalledWith(
      "/api/task-workspaces/folder/reconcile",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ attemptToken: "test-folder-attempt" }),
      }),
    );

    await act(async () => {
      apply();
      settlement.resolve(Response.json({ settled: true }));
    });
    expect(readActiveMock).toHaveBeenCalledExactlyOnceWith(3);
    expect(screen.getByLabelText("Active workspace")).toHaveTextContent("ws-plain-folder");
    expect(refreshWorkspace).not.toHaveBeenCalled();
    expect(onBoundRepository).not.toHaveBeenCalled();
  });

  it("does not reuse a pre-settlement active read after the folder attempt closes", async () => {
    folderMode();
    const user = userEvent.setup();
    const { write, settlement, fetchImpl, apply, beginActiveRead } = await folderSelectionRoute();
    render(<FolderSetupWithSlotOwner refreshWorkspace={vi.fn()} onBoundRepository={vi.fn()} />);
    await user.click(await bindable());
    await waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledWith(
        "/api/task-workspaces/folder",
        expect.objectContaining({ method: "POST" }),
      );
    });
    await repairSlotDuringSelection();
    const staleResponse = deferredRequest<Response>();
    fetchImpl.mockImplementationOnce(() => staleResponse.promise);
    const staleRead = beginActiveRead();
    try {
      await act(async () => {
        write.reject(new TypeError("Connection lost"));
        apply();
        settlement.resolve(Response.json({ settled: true }));
      });
      expect(readActiveMock).toHaveBeenCalledExactlyOnceWith(3);
      expect(screen.getByLabelText("Active workspace")).toHaveTextContent("ws-plain-folder");
    } finally {
      await act(async () => {
        staleResponse.resolve(Response.json({ active: null }));
        await staleRead;
      });
    }
  });

  it("retries settlement of the same retired selection after a failed check", async () => {
    folderMode();
    const user = userEvent.setup();
    const { write, settlement, retrySettlement, fetchImpl, apply } = await folderSelectionRoute();
    render(<FolderSetupWithSlotOwner refreshWorkspace={vi.fn()} onBoundRepository={vi.fn()} />);
    await user.click(await bindable());
    await waitFor(() => {
      expect(fetchImpl).toHaveBeenCalledWith(
        "/api/task-workspaces/folder",
        expect.objectContaining({ method: "POST" }),
      );
    });
    await repairSlotDuringSelection();
    await act(async () => {
      write.reject(new TypeError("Connection lost"));
      settlement.reject(new TypeError("Reconciliation connection lost"));
    });
    expect(readActiveMock).not.toHaveBeenCalled();
    await user.click(await screen.findByRole("button", { name: "Check active workspace again" }));
    expect(fetchImpl.mock.calls.map(([path]) => path)).toEqual([
      "/api/task-workspaces/folder/attempt",
      "/api/task-workspaces/folder",
      "/api/task-workspaces/active",
      "/api/task-workspaces/folder/reconcile",
      "/api/task-workspaces/folder/reconcile",
    ]);
    await act(async () => {
      apply();
      retrySettlement.resolve(Response.json({ settled: true }));
    });
    expect(readActiveMock).toHaveBeenCalledExactlyOnceWith(3);
    expect(screen.getByLabelText("Active workspace")).toHaveTextContent("ws-plain-folder");
  });

  it("does not re-read a slot after a retired folder lookup failed before a write", async () => {
    folderMode();
    const user = userEvent.setup();
    const lookup = deferredRequest<boolean>();
    folderSelectableMock.mockReturnValueOnce(lookup.promise);
    readActiveMock.mockResolvedValue(null);
    listMock.mockResolvedValue([]);
    render(<FolderSetupWithSlotOwner refreshWorkspace={vi.fn()} onBoundRepository={vi.fn()} />);
    await user.click(await bindable());
    await waitFor(() => expect(folderSelectableMock).toHaveBeenCalledOnce());

    await repairSlotDuringSelection();
    await act(async () => lookup.reject(new TypeError("Lookup failed")));

    expect(selectFolderMock).not.toHaveBeenCalled();
    expect(readActiveMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("binds the folder in place: no provision, no reconcile, no activation, then a refresh", async () => {
    folderMode();
    const user = userEvent.setup();
    const api = workspaceApi();
    selectFolderMock.mockResolvedValue({});
    renderWorkbench(api, liveState(), "/repos/plain-folder");

    await user.click(await bindable());

    await waitFor(() => {
      expect(api.refresh).toHaveBeenCalledTimes(1);
    });
    expect(selectFolderMock).toHaveBeenCalledExactlyOnceWith(
      {
        root: "/repos/plain-folder",
        requestedBy: "studio-operator",
        placeChosen: true,
      },
      { isCurrent: expect.any(Function), onUnsettled: expect.any(Function) },
    );
    expect(provisionMock).not.toHaveBeenCalled();
    expect(reconcileMock).not.toHaveBeenCalled();
    expect(setActiveMock).not.toHaveBeenCalled();
  });

  it("binds a folder from a further Workbench on that Workbench's own slot", async () => {
    folderMode();
    const user = userEvent.setup();
    const api = workspaceApi();
    selectFolderMock.mockResolvedValue({});
    renderWorkbench(api, liveState(), "/repos/plain-folder", 3);

    await user.click(await bindable());

    await waitFor(() => {
      expect(api.refresh).toHaveBeenCalledTimes(1);
    });
    expect(selectFolderMock).toHaveBeenCalledExactlyOnceWith(
      {
        root: "/repos/plain-folder",
        requestedBy: "studio-operator",
        placeChosen: true,
        workbenchSlot: 3,
      },
      { isCurrent: expect.any(Function), onUnsettled: expect.any(Function) },
    );
  });

  it("names a refused folder binding without exposing server detail, and never refreshes", async () => {
    folderMode();
    const user = userEvent.setup();
    const api = workspaceApi();
    selectFolderMock.mockRejectedValue(new Error("private folder detail"));
    renderWorkbench(api, liveState(), "/repos/plain-folder");

    await user.click(await bindable());

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The folder could not be opened for the Workbench");
    expect(alert).not.toHaveTextContent("private folder detail");
    expect(api.refresh).not.toHaveBeenCalled();
  });

  it("refuses a folder that is no longer a registered, available project", async () => {
    folderMode();
    const user = userEvent.setup();
    folderSelectableMock.mockResolvedValue(false);
    renderWorkbench(workspaceApi(), liveState(), "/repos/plain-folder");

    await user.click(await bindable());

    const notice = await screen.findByText(/not available in Git/u);
    expect(screen.getAllByRole("status")).toContain(notice);
    expect(notice).toHaveAttribute("data-tone", "hint");
    expect(selectFolderMock).not.toHaveBeenCalled();
  });

  it("keeps a repository with a failed branch read blocked (folder mode needs a resolved answer)", async () => {
    branchRead.ordinaryFolder = false;
    branchRead.error = "Branch lookup failed";
    renderWorkbench(workspaceApi(), liveState(), "/repos/selected");
    await flushBindSequence();
    expect(bindButton()).toBeDisabled();
    await userEvent.setup().click(bindButton());
    expect(selectFolderMock).not.toHaveBeenCalled();
    expect(provisionMock).not.toHaveBeenCalled();
  });
});

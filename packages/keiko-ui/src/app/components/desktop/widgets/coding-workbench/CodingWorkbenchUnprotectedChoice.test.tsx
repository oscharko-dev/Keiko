import { useReducer, useRef, type JSX } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import {
  codingWorkbenchRuntimeReducer,
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import {
  useCodingWorkbenchRuntimeMutations,
  type RuntimeMutationActions,
} from "@/lib/coding-workbench-runtime-hooks";
import { CodingWorkbenchRunStatus } from "./CodingWorkbenchRunStatus";
import { resetProtectionNoticeForTests } from "./protectionNoticeState";

const reportClientDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic,
}));

const CHOICE = "coding-runtime-unprotected-choice";
const ROOT = "/work/repository";

/** One running Keiko on a Windows computer that does not start the sandbox helper. */
const keiko = {
  reason: "blocked" as unknown,
  asked: false,
  allowed: false,
  /** A check of the run started before this window's answer. */
  checkBegun: false,
  offline: false,
  /** The answer is sent and never answered. */
  silent: false,
  noticeClosed: true,
  /** A status the answer is refused with, before Keiko looks at it. */
  refuses: undefined as number | undefined,
  /** Holds back the response to a start until the test lets it go. */
  startGate: undefined as Promise<void> | undefined,
  /** Holds back the response to a no until the test lets it go. */
  declineGate: undefined as Promise<void> | undefined,
  starts: [] as string[],
  answers: [] as unknown[],
};

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function answerRequest(init: RequestInit | undefined): Response {
  if (keiko.offline) throw new TypeError("offline");
  expect(init).toMatchObject({ method: "PUT", signal: expect.any(AbortSignal) as AbortSignal });
  if (keiko.refuses !== undefined)
    return json({ error: { code: "REFUSED", message: "Refused" } }, keiko.refuses, {
      "x-keiko-correlation-id": "refused-answer-1",
    });
  const answer = JSON.parse(String(init?.body)) as { decision: string };
  if (!keiko.asked)
    return json({ error: { code: "UNPROTECTED_CHOICE_NOT_ASKED", message: "Not asked" } }, 409);
  keiko.answers.push(answer);
  if (answer.decision === "allow") keiko.allowed = true;
  return json({ answered: true, ...(keiko.checkBegun ? { checkBegun: true } : {}) });
}

function startRequest(init: RequestInit | undefined): Response {
  const { requestId } = JSON.parse(String(init?.body)) as { requestId: string };
  keiko.starts.push(requestId);
  if (keiko.allowed) return json(snapshot({ state: "starting", runId: "run-new" }));
  keiko.asked = true;
  return json(
    {
      error: { code: "CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED", message: "Refused" },
      unprotectedReason: keiko.reason,
    },
    409,
  );
}

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const path = input instanceof Request ? input.url : String(input);
  if (path === "/api/coding-workbench/unprotected-choice") {
    if (keiko.silent)
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(new DOMException("timed out", "TimeoutError")),
        );
      });
    const response = answerRequest(init);
    if (String(init?.body).includes("decline")) await keiko.declineGate;
    return response;
  }
  if (
    path === "/api/coding-workbench/runtime/runs" ||
    path === "/api/coding-workbench/runtime/runs/run-1/retry"
  ) {
    await keiko.startGate;
    return startRequest(init);
  }
  if (path.startsWith("/api/task-workspaces")) throw new TypeError("offline");
  return json({ closed: keiko.noticeClosed, start: "start-1" });
}

function snapshot(
  run: Partial<CodingWorkbenchRuntimeSnapshot> = {},
): CodingWorkbenchRuntimeSnapshot {
  return {
    schemaVersion: "1",
    state: "running",
    revision: 4,
    updatedAt: "2026-12-24T10:00:00.000Z",
    runId: "run-1",
    ...run,
  } as CodingWorkbenchRuntimeSnapshot;
}

interface Workbench {
  readonly refreshRun: Mock<(quiet?: boolean) => Promise<void>>;
  actions: RuntimeMutationActions | undefined;
  state: CodingWorkbenchRuntimeState | undefined;
  /** The interrupted run this Workbench shows, when a test retries it. */
  readonly interrupted?: boolean;
}

/** A Workbench as the product builds it: the real reducer, mutation queue and status line. */
function Bench({ bench }: { readonly bench: Workbench }): JSX.Element {
  const [reduced, dispatch] = useReducer(
    codingWorkbenchRuntimeReducer,
    undefined,
    createInitialCodingWorkbenchRuntimeState,
  );
  // Readiness is another subject: this Workbench could always start.
  const shown = bench.interrupted === true ? snapshot({ state: "recovery-required" }) : null;
  const run = reduced.run.value === null ? { ...reduced.run, value: shown } : reduced.run;
  const state = { ...reduced, run, canStart: true, canRetry: shown !== null };
  const stateRef = useRef(state);
  stateRef.current = state;
  bench.actions = useCodingWorkbenchRuntimeMutations({
    stateRef,
    dispatch,
    refreshRun: bench.refreshRun,
  });
  bench.state = state;
  return (
    <CodingWorkbenchRunStatus
      state={state}
      researchGrant={null}
      phase={null}
      starting={state.mutation.kind === "start" && state.mutation.status === "pending"}
    />
  );
}

function workbench(): Workbench {
  return {
    refreshRun: vi.fn(() => Promise.resolve()),
    actions: undefined,
    state: undefined,
  };
}

async function start(bench: Workbench): Promise<void> {
  await act(async () => {
    void bench.actions?.start("fix the test", {
      projectMemoryEnabled: false,
      expectedWorkspaceRoot: ROOT,
    });
    await Promise.resolve();
  });
}

function runStatus(run: Partial<CodingWorkbenchRuntimeSnapshot>): JSX.Element {
  const state = {
    ...createInitialCodingWorkbenchRuntimeState(),
    run: { status: "ready", value: snapshot(run), error: null } as const,
  };
  return <CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} />;
}

const button = (name: string): HTMLElement => screen.getByRole("button", { name });

beforeEach(() => {
  resetProtectionNoticeForTests();
  Object.assign(keiko, {
    reason: "blocked",
    asked: false,
    allowed: false,
    checkBegun: false,
    offline: false,
    silent: false,
    noticeClosed: true,
    refuses: undefined,
    startGate: undefined,
    declineGate: undefined,
    starts: [],
    answers: [],
  });
  vi.stubGlobal("fetch", vi.fn(serve));
});
afterEach(() => {
  vi.unstubAllGlobals();
  reportClientDiagnostic.mockClear();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("the question before a run works without the Windows sandbox", () => {
  it("asks as an announced warning while the start waits, and shows no failure", async () => {
    const bench = workbench();
    const { container } = render(<Bench bench={bench} />);
    await start(bench);
    const choice = await screen.findByTestId(CHOICE);
    expect(choice).toHaveAttribute("data-tone", "warn");
    expect(choice).toHaveAccessibleName("Run without the Windows sandbox?");
    expect(within(choice).getByRole("status")).toHaveTextContent(
      "keiko-runtime-supervisor.exe doesn’t start on this computer, so the run would have your account’s file and network access. Your mode still applies. A yes holds for every run in every window until Keiko is started again. If the file is blocked, your IT team can allow it.",
    );
    expect(within(choice).getAllByRole("button")).toHaveLength(2);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
      "Your answer is needed",
    );
    expect(screen.getByTestId("coding-runtime-status")).toHaveAttribute("data-attention", "true");
    expect(bench.state?.mutation).toMatchObject({ status: "pending", kind: "start" });
    expect(keiko.starts).toHaveLength(1);
    expect(keiko.answers).toEqual([]);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("names no block where the check got no answer", async () => {
    keiko.reason = "unanswered";
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    const choice = await screen.findByTestId(CHOICE);
    expect(choice).toHaveTextContent("got no answer within a minute");
    expect(choice).not.toHaveTextContent(/doesn’t start on this computer|file is blocked/u);
  });

  it("starts the run after a yes", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await screen.findByTestId(CHOICE);
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() => expect(bench.state?.run.value?.runId).toBe("run-new"));
    expect(keiko.answers).toEqual([{ subject: "run", decision: "allow" }]);
    expect(new Set(keiko.starts).size).toBe(1);
    expect(keiko.starts).toHaveLength(2);
    expect(bench.state?.mutation.acknowledgedRunId).toBe("run-new");
    expect(screen.queryByTestId(CHOICE)).toBeNull();
  });

  it("starts nothing after a no and keeps the draft, without an alert", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    const choice = await screen.findByTestId(CHOICE);
    const decline = within(choice).getByRole("button", { name: "Don’t start" });
    decline.focus();
    fireEvent.click(decline);
    await waitFor(() => expect(screen.queryByTestId(CHOICE)).toBeNull());
    expect(keiko.answers).toEqual([{ subject: "run", decision: "decline" }]);
    expect(keiko.starts).toHaveLength(1);
    expect(bench.state?.mutation).toMatchObject({ status: "idle", cancelled: true });
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench interaction: start-cancelled",
      expect.objectContaining({ correlationId: keiko.starts[0] }),
    );
    expect(reportClientDiagnostic).not.toHaveBeenCalledWith(
      "[keiko] coding workbench run control failed",
      expect.anything(),
    );
    expect(screen.getByTestId("coding-runtime-status")).toHaveFocus();
    // The launch itself may have ended a run before it asked, so the window reads once.
    expect(bench.refreshRun).toHaveBeenCalledExactlyOnceWith(true);
    // The queue is free again: the next start asks once more.
    await start(bench);
    expect(await screen.findByTestId(CHOICE)).toBeVisible();
    expect(keiko.starts).toHaveLength(2);
  });

  describe("asked by a Retry of an interrupted run", () => {
    async function heldRetry(): Promise<Workbench> {
      const bench = { ...workbench(), interrupted: true };
      render(<Bench bench={bench} />);
      await act(async () => {
        void bench.actions?.retry("fix the test", { runId: "run-1", expectedWorkspaceRoot: ROOT });
        await Promise.resolve();
      });
      await screen.findByTestId(CHOICE);
      expect(bench.state?.mutation).toMatchObject({ status: "pending", kind: "retry" });
      return bench;
    }

    it("sends the same Retry again after a yes", async () => {
      const bench = await heldRetry();
      fireEvent.click(button("Run without sandbox"));
      await waitFor(() => expect(bench.state?.mutation.acknowledgedRunId).toBe("run-new"));
      expect(new Set(keiko.starts).size).toBe(1);
      expect(keiko.starts).toHaveLength(2);
    });

    it("gives it up after a no and names the run it followed", async () => {
      const bench = await heldRetry();
      fireEvent.click(button("Don’t start"));
      await waitFor(() => expect(screen.queryByTestId(CHOICE)).toBeNull());
      expect(keiko.starts).toHaveLength(1);
      expect(bench.state?.mutation).toMatchObject({ status: "idle", cancelled: true });
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        "[keiko] coding workbench interaction: start-cancelled",
        expect.objectContaining({ correlationId: keiko.starts[0], parentCorrelationId: "run-1" }),
      );
      expect(bench.refreshRun).toHaveBeenCalledExactlyOnceWith(true);
    });
  });

  it("gives the held start up when the person leaves its task", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await screen.findByTestId(CHOICE);
    act(() => bench.actions?.leaveStart());
    await waitFor(() => expect(screen.queryByTestId(CHOICE)).toBeNull());
    expect(bench.state?.mutation).toMatchObject({ status: "idle", cancelled: true });
    expect(keiko.answers).toEqual([]);
    expect(keiko.starts).toHaveLength(1);
  });

  it("asks nothing when the person left the task before Keiko answered", async () => {
    let answer = (): void => undefined;
    keiko.startGate = new Promise<void>((resolve) => {
      answer = resolve;
    });
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    act(() => bench.actions?.leaveStart());
    expect(bench.state?.mutation.status).toBe("pending");
    answer();
    await waitFor(() => expect(bench.state?.mutation).toMatchObject({ cancelled: true }));
    expect(screen.queryByTestId(CHOICE)).toBeNull();
    expect(keiko.starts).toHaveLength(1);
  });

  it("lets the allowed start go on when the person leaves its task afterwards", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await screen.findByTestId(CHOICE);
    let release = (): void => undefined;
    keiko.startGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() => expect(screen.queryByTestId(CHOICE)).toBeNull());
    act(() => bench.actions?.leaveStart());
    release();
    await waitFor(() => expect(bench.state?.mutation.acknowledgedRunId).toBe("run-new"));
  });

  it("lets a start go on that needs no answer when the person left its task", async () => {
    keiko.allowed = true;
    const bench = workbench();
    render(<Bench bench={bench} />);
    void bench.actions?.start("fix the test", {
      projectMemoryEnabled: false,
      expectedWorkspaceRoot: ROOT,
    });
    act(() => bench.actions?.leaveStart());
    await waitFor(() => expect(bench.state?.mutation.acknowledgedRunId).toBe("run-new"));
  });

  it("ends the question when the person cancels the start", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await screen.findByTestId(CHOICE);
    act(() => bench.actions?.cancelStart());
    await waitFor(() => expect(screen.queryByTestId(CHOICE)).toBeNull());
    expect(keiko.answers).toEqual([]);
    expect(keiko.starts).toHaveLength(1);
    // The given up start leaves nothing behind: the next one asks and starts for itself.
    await start(bench);
    await screen.findByTestId(CHOICE);
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() => expect(bench.state?.run.value?.runId).toBe("run-new"));
    expect(keiko.starts).toHaveLength(3);
  });

  it("takes the question away while the allowed start is on its way", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await screen.findByTestId(CHOICE);
    let release: () => void = () => undefined;
    keiko.startGate = new Promise((resolve) => (release = resolve));
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() => expect(screen.queryByTestId(CHOICE)).toBeNull());
    expect(bench.state?.mutation).toMatchObject({ kind: "start", status: "pending" });
    act(release);
    await waitFor(() => expect(bench.state?.run.value?.runId).toBe("run-new"));
  });

  it.each([403, 500])("keeps the question when Keiko refuses the answer (%s)", async (status) => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    const choice = await screen.findByTestId(CHOICE);
    keiko.refuses = status;
    fireEvent.click(button("Don’t start"));
    expect(button("Don’t start")).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(choice).toHaveTextContent("Please answer again."));
    expect(button("Don’t start")).toHaveAttribute("aria-disabled", "false");
    expect(bench.state?.mutation.status).toBe("pending");
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench unprotected choice not received",
      expect.objectContaining({
        errorKind: expect.any(String) as string,
        errorEvidence: expect.anything() as unknown,
        correlationId: "refused-answer-1",
      }),
    );
  });

  it("gives an answer Keiko never confirms fifteen seconds, then takes the next one", async () => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(limit.signal);
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    const choice = await screen.findByTestId(CHOICE);
    keiko.silent = true;
    fireEvent.click(button("Run without sandbox"));
    expect(timeout).toHaveBeenLastCalledWith(15_000);
    act(() => limit.abort());
    await waitFor(() => expect(choice).toHaveTextContent("Please answer again."));
    expect(button("Run without sandbox")).toHaveAttribute("aria-disabled", "false");
    timeout.mockRestore();
  });

  it("keeps the question when the answer got lost, and takes the next one", async () => {
    const bench = workbench();
    const { container } = render(<Bench bench={bench} />);
    await start(bench);
    const choice = await screen.findByTestId(CHOICE);
    keiko.offline = true;
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() =>
      expect(within(choice).getByRole("status")).toHaveTextContent(
        "Your answer didn’t reach Keiko. Please answer again.",
      ),
    );
    expect(keiko.starts).toHaveLength(1);
    expect(reportClientDiagnostic).toHaveBeenCalledWith(
      "[keiko] coding workbench unprotected choice not received",
      expect.objectContaining({ kind: "other" }),
    );
    expect(await axe(container)).toHaveNoViolations();
    keiko.offline = false;
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() => expect(bench.state?.run.value?.runId).toBe("run-new"));
  });

  it("asks anew when Keiko was started again in between", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await screen.findByTestId(CHOICE);
    keiko.asked = false;
    keiko.reason = "unanswered";
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() =>
      expect(screen.getByTestId(CHOICE)).toHaveTextContent("got no answer within a minute"),
    );
    expect(keiko.answers).toEqual([]);
    expect(bench.state?.run.value).toBeNull();
  });

  it("lets one yes start every waiting Workbench, but a no only its own", async () => {
    const benches = [workbench(), workbench(), workbench()] as const;
    render(
      <>
        {benches.map((bench, index) => (
          <Bench key={index} bench={bench} />
        ))}
      </>,
    );
    for (const bench of benches) await start(bench);
    await waitFor(() => expect(screen.getAllByTestId(CHOICE)).toHaveLength(3));
    fireEvent.click(screen.getAllByRole("button", { name: "Don’t start" })[0] as HTMLElement);
    await waitFor(() => expect(screen.getAllByTestId(CHOICE)).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("button", { name: "Run without sandbox" })[0] as never);
    await waitFor(() => expect(screen.queryByTestId(CHOICE)).toBeNull());
    await waitFor(() => expect(benches[2].state?.run.value?.runId).toBe("run-new"));
    expect(benches[1].state?.run.value?.runId).toBe("run-new");
    expect(benches[0].state?.run.value).toBeNull();
  });

  it("starts nothing the person said no to when another Workbench's yes comes first", async () => {
    let release = (): void => undefined;
    keiko.declineGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const [declined, allowed] = [workbench(), workbench()];
    render(
      <>
        <Bench bench={declined} />
        <Bench bench={allowed} />
      </>,
    );
    await start(declined);
    await start(allowed);
    await waitFor(() => expect(screen.getAllByTestId(CHOICE)).toHaveLength(2));
    fireEvent.click(screen.getAllByRole("button", { name: "Don’t start" })[0] as HTMLElement);
    fireEvent.click(
      screen.getAllByRole("button", { name: "Run without sandbox" })[1] as HTMLElement,
    );
    await waitFor(() => expect(allowed.state?.run.value?.runId).toBe("run-new"));
    release();
    await waitFor(() => expect(declined.state?.mutation).toMatchObject({ cancelled: true }));
    expect(declined.state?.run.value).toBeNull();
    expect(keiko.starts).toHaveLength(3);
  });

  // A server that names a reason this page does not know must not leave the start hanging.
  it("ends the start as a refusal when the reason is unknown", async () => {
    keiko.reason = "something-else";
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await waitFor(() => expect(bench.state?.mutation.status).toBe("error"));
    expect(screen.queryByTestId(CHOICE)).toBeNull();
    expect(bench.state?.mutation.error?.code).toBe("CODING_RUNTIME_UNPROTECTED_CHOICE_REQUIRED");
  });

  it("speaks German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");
    const bench = workbench();
    render(
      <I18nProvider>
        <Bench bench={bench} />
      </I18nProvider>,
    );
    await start(bench);
    const choice = await screen.findByTestId(CHOICE);
    await waitFor(() => expect(choice).toHaveAccessibleName("Ohne Windows-Sandbox ausführen?"));
    expect(button("Ohne Sandbox ausführen")).toBeVisible();
    expect(button("Nicht starten")).toBeVisible();
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
      "Deine Antwort wird benötigt",
    );
  });
});

describe("the question before project checks work without the Windows sandbox", () => {
  it.each([
    ["blocked", "doesn’t start the program that isolates project checks"],
    ["unanswered", "got no answer within a minute"],
  ] as const)("asks for the checks of a running run (%s)", async (unprotectedCheck, text) => {
    keiko.asked = true;
    render(runStatus({ unprotectedCheck }));
    const choice = screen.getByTestId(CHOICE);
    expect(choice).toHaveAccessibleName("Run project checks without the Windows sandbox?");
    expect(choice).toHaveTextContent(text);
    expect(screen.getByTestId("coding-runtime-announcement")).toHaveTextContent(
      "Your answer is needed",
    );
    fireEvent.click(button("Don’t run"));
    await waitFor(() =>
      expect(keiko.answers).toEqual([{ subject: "check", decision: "decline", runId: "run-1" }]),
    );
    expect(choice).toHaveTextContent(
      "A yes holds for all project checks in every window until Keiko is started again.",
    );
  });

  it("takes one answer: the buttons stay off until the question leaves with it", async () => {
    keiko.asked = true;
    render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() => expect(keiko.answers).toHaveLength(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(button("Don’t run")).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(button("Don’t run"));
    expect(keiko.answers).toHaveLength(1);
  });

  it("can be answered again when Keiko no longer asked", async () => {
    render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Run without sandbox"));
    expect(button("Don’t run")).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(button("Don’t run")).toHaveAttribute("aria-disabled", "false"));
    expect(keiko.answers).toEqual([]);
  });

  it("tells the person whose no came after a check had started", async () => {
    keiko.asked = true;
    keiko.checkBegun = true;
    let release = (): void => undefined;
    keiko.declineGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { container, rerender } = render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Don’t run"));
    // The other window's yes takes the question away before the reply is here.
    rerender(runStatus({}));
    expect(screen.queryByTestId(CHOICE)).toBeNull();
    release();
    const notice = await screen.findByTestId("coding-runtime-unprotected-late-no");
    expect(notice).toHaveAttribute("data-tone", "info");
    expect(notice).toHaveAccessibleName("A project check had already started");
    // True for a check that has ended by now as well.
    expect(notice).toHaveTextContent("so your no didn’t stop it");
    expect(notice).toHaveTextContent("No further project check of this run starts");
    expect(await axe(container)).toHaveNoViolations();
    rerender(runStatus({ runId: "run-2" }));
    expect(screen.queryByTestId("coding-runtime-unprotected-late-no")).toBeNull();
    // The check did run, so the end of the run does not take that news away.
    rerender(runStatus({ state: "succeeded" }));
    expect(screen.getByTestId("coding-runtime-unprotected-late-no")).toBeVisible();
    rerender(runStatus({}));
    fireEvent.click(button("Close notice"));
    expect(screen.queryByTestId("coding-runtime-unprotected-late-no")).toBeNull();
  });

  it("tells the person whose no got lost after the question left, and sends it again", async () => {
    keiko.asked = true;
    keiko.refuses = 500;
    let release = (): void => undefined;
    keiko.declineGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const LOST = "coding-runtime-unprotected-lost-no";
    const { container, rerender } = render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Don’t run"));
    rerender(runStatus({}));
    release();
    const notice = await screen.findByTestId(LOST);
    expect(notice).toHaveAttribute("data-tone", "warn");
    expect(notice).toHaveAccessibleName("Your no didn’t reach Keiko");
    expect(await axe(container)).toHaveNoViolations();
    rerender(runStatus({ runId: "run-2" }));
    expect(screen.queryByTestId(LOST)).toBeNull();
    rerender(runStatus({}));
    // Lost once more, and again: each time the live region says so anew, and the button works on.
    const AGAIN = "Your no didn’t get through this time either.";
    expect(screen.getByTestId(LOST)).not.toHaveTextContent(AGAIN);
    for (const failures of [2, 3]) {
      fireEvent.click(button("Send no again"));
      expect(screen.getByTestId(LOST)).not.toHaveTextContent(AGAIN);
      await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalledTimes(failures));
      expect(within(screen.getByTestId(LOST)).getByRole("status")).toHaveTextContent(AGAIN);
    }
    keiko.refuses = undefined;
    fireEvent.click(button("Send no again"));
    await waitFor(() => expect(screen.queryByTestId(LOST)).toBeNull());
    expect(keiko.answers).toEqual([{ subject: "check", decision: "decline", runId: "run-1" }]);
  });

  it("drops the notice of a lost no once its run has ended", async () => {
    keiko.asked = true;
    keiko.refuses = 500;
    const { rerender } = render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Don’t run"));
    rerender(runStatus({}));
    (await screen.findByRole("button", { name: "Send no again" })).focus();
    rerender(runStatus({ state: "succeeded" }));
    expect(screen.queryByTestId("coding-runtime-unprotected-lost-no")).toBeNull();
    expect(screen.getByTestId("coding-runtime-status")).toHaveFocus();
  });

  it("forgets a lost no once the next answer to the open question is taken", async () => {
    keiko.asked = true;
    keiko.refuses = 500;
    const { rerender } = render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Don’t run"));
    await waitFor(() =>
      expect(screen.getByTestId(CHOICE)).toHaveTextContent("Please answer again."),
    );
    expect(screen.queryByTestId("coding-runtime-unprotected-lost-no")).toBeNull();
    keiko.refuses = undefined;
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() => expect(keiko.answers).toHaveLength(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    rerender(runStatus({}));
    expect(screen.queryByTestId("coding-runtime-unprotected-lost-no")).toBeNull();
  });

  it("says nothing more after a no that came in time", async () => {
    keiko.asked = true;
    render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Don’t run"));
    await waitFor(() => expect(keiko.answers).toHaveLength(1));
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    expect(screen.queryByTestId("coding-runtime-unprotected-late-no")).toBeNull();
  });

  it("keeps a start in another Workbench waiting after a yes to checks", async () => {
    const bench = workbench();
    render(<Bench bench={bench} />);
    await start(bench);
    await screen.findByTestId(CHOICE);
    render(runStatus({ unprotectedCheck: "blocked" }));
    const [, checks] = screen.getAllByTestId(CHOICE);
    if (checks === undefined) throw new Error("expected both questions");
    fireEvent.click(within(checks).getByRole("button", { name: "Run without sandbox" }));
    await waitFor(() => expect(keiko.answers).toHaveLength(1));
    expect(keiko.answers).toEqual([{ subject: "check", decision: "allow", runId: "run-1" }]);
    expect(keiko.starts).toHaveLength(1);
    expect(bench.state?.mutation).toMatchObject({
      status: "pending",
      unprotectedReason: "blocked",
    });
  });

  it("shows the question instead of the notice about the run's missing sandbox", async () => {
    keiko.noticeClosed = false;
    const { rerender } = render(runStatus({ processGuardUnavailable: true }));
    expect(await screen.findByTestId("coding-runtime-process-guard")).toBeVisible();
    rerender(runStatus({ processGuardUnavailable: true, unprotectedCheck: "blocked" }));
    expect(screen.getByTestId(CHOICE)).toBeVisible();
    expect(screen.queryByTestId("coding-runtime-process-guard")).toBeNull();
  });

  it("sends one answer for a double click and leaves with the server's state", async () => {
    keiko.asked = true;
    const { rerender } = render(runStatus({ unprotectedCheck: "blocked" }));
    fireEvent.click(button("Run without sandbox"));
    fireEvent.click(button("Run without sandbox"));
    await waitFor(() =>
      expect(keiko.answers).toEqual([{ subject: "check", decision: "allow", runId: "run-1" }]),
    );
    rerender(runStatus({}));
    expect(screen.queryByTestId(CHOICE)).toBeNull();
  });
});

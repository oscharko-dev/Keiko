import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import { createInitialCodingWorkbenchRuntimeState } from "@/lib/coding-workbench-live-state";
import { CodingWorkbenchRunStatus } from "./CodingWorkbenchRunStatus";
import { resetProtectionNoticeForTests } from "./protectionNoticeState";

const reportClientDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic,
}));

const PATH = "/api/coding-workbench/protection-notice";
const WINDOWS = { processGuardUnavailable: true, windowsProcessTracking: true } as const;
const CHOSEN = { ...WINDOWS, windowsSandboxDeclined: true } as const;
const MACOS = { processGuardUnavailable: true } as const;

/** One running Keiko, as every page sees it over HTTP: it remembers the close until `restart`. */
const keiko = {
  commandNoticeSeen: false,
  closed: false,
  start: 1,
  failing: false,
  /** Keiko goes down while the next close arrives and is started again at once. */
  restarting: false,
  requests: [] as string[],
  hold: undefined as Promise<void> | undefined,
  restart(): void {
    this.closed = false;
    this.start += 1;
  },
};

function claimCommandsNotice(): Response {
  const show = !keiko.commandNoticeSeen;
  keiko.commandNoticeSeen = true;
  keiko.requests.push("commands");
  return Response.json({ show });
}

function closeCommandsFallback(body: RequestInit["body"]): void {
  if (keiko.restarting) {
    keiko.restarting = false;
    keiko.restart();
    throw new TypeError("offline");
  }
  keiko.closed = (JSON.parse(String(body)) as { closed: true }).closed;
}

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? "GET";
  if (init?.body === JSON.stringify({ shown: true })) return claimCommandsNotice();
  const path = input instanceof Request ? input.url : String(input);
  if (path !== PATH) throw new TypeError(`unexpected request ${path}`);
  keiko.requests.push(method);
  if (keiko.failing) throw new TypeError("offline");
  // The answer is what the server knew when the request arrived, however late it is delivered.
  if (method === "PUT") closeCommandsFallback(init?.body);
  const body = JSON.stringify({ closed: keiko.closed, start: `start-${String(keiko.start)}` });
  await keiko.hold;
  return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
}

const MAPPED_WINDOWS = {
  status: "ready",
  error: null,
  value: {
    schemaVersion: "1",
    requestedMode: "governed-assist",
    deploymentCeiling: "supervised-coding",
    effectiveMode: "governed-assist",
    runtimeAvailable: true,
    runtimeEvidenceClass: "platform-qualified",
    selectableAgents: ["build"],
    toolProfile: "mapped",
  },
} as const;

const NATIVE_WINDOWS = {
  ...MAPPED_WINDOWS,
  value: { ...MAPPED_WINDOWS.value, toolProfile: "native", windowsNativeCommands: true },
} as const;

function status(
  run: Partial<CodingWorkbenchRuntimeSnapshot>,
  {
    runtime,
    ...extra
  }: {
    readonly runtime?: ReturnType<typeof createInitialCodingWorkbenchRuntimeState>["runtime"];
    readonly starting?: boolean;
    readonly showReadiness?: boolean;
  } = {},
): React.JSX.Element {
  const value = {
    schemaVersion: "1",
    state: "running",
    revision: 4,
    updatedAt: "2026-12-22T10:00:00.000Z",
    runId: "run-1",
    ...run,
  } as CodingWorkbenchRuntimeSnapshot;
  const initial = createInitialCodingWorkbenchRuntimeState();
  const state = {
    ...initial,
    runtime: runtime ?? initial.runtime,
    run: { status: "ready", value, error: null } as const,
  };
  return <CodingWorkbenchRunStatus state={state} researchGrant={null} phase={null} {...extra} />;
}

/** Another browser tab, or the same one after a reload: it knows nothing yet. */
function freshPage(): void {
  resetProtectionNoticeForTests();
}

const NOTICE = "coding-runtime-process-guard";
const closeButton = (): HTMLElement => screen.getByRole("button", { name: "Close notice" });

async function settled(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  freshPage();
  Object.assign(keiko, {
    commandNoticeSeen: false,
    closed: false,
    start: 1,
    failing: false,
    restarting: false,
    requests: [],
    hold: undefined,
  });
  vi.stubGlobal("fetch", vi.fn(serve));
});
afterEach(() => {
  vi.unstubAllGlobals();
  reportClientDiagnostic.mockClear();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("the notice about a run without the Windows sandbox (#4931)", () => {
  it("is a calm, announced info with a link to the explanation and one close control", async () => {
    const { container } = render(status(WINDOWS));
    const notice = await screen.findByTestId(NOTICE);
    expect(notice).toHaveAttribute("data-tone", "info");
    expect(notice).toHaveAccessibleName("This run works without the Windows sandbox");
    const words = within(notice).getByRole("status");
    expect(words).toHaveTextContent(
      "It has your account’s file and network access, and the mode you chose still applies. If keiko-runtime-supervisor.exe is blocked, your IT team can allow it.",
    );
    expect(words).not.toHaveTextContent(/macOS|AppContainer|Job Object/u);
    expect(within(words).queryByRole("button")).toBeNull();
    expect(within(words).queryByRole("link")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      within(notice).getByRole("link", { name: "How Keiko protects runs (opens in a new tab)" }),
    ).toHaveAttribute(
      "href",
      "https://github.com/oscharko-dev/Keiko/blob/dev/docs/security-and-audit-boundaries.md#without-the-windows-sandbox",
    );
    expect(closeButton()).toHaveAttribute("title", "Close notice");
    expect(await axe(container, { rules: { region: { enabled: false } } })).toHaveNoViolations();
  });

  it("says that the check got no answer, not that a program is blocked", async () => {
    render(status({ ...WINDOWS, processGuardUnanswered: true }));
    const words = within(await screen.findByTestId(NOTICE)).getByRole("status");
    expect(words).toHaveTextContent("got no answer within a minute");
    expect(words).not.toHaveTextContent(/blocked/u);
  });

  it("speaks German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");
    render(<I18nProvider>{status(WINDOWS)}</I18nProvider>);
    const notice = await screen.findByTestId(NOTICE);
    await waitFor(() =>
      expect(notice).toHaveAccessibleName("Dieser Lauf arbeitet ohne Windows-Sandbox"),
    );
    expect(within(notice).getByRole("button", { name: "Hinweis schließen" })).toBeVisible();
    expect(
      within(notice).getByRole("link", { name: "So schützt Keiko Läufe (öffnet einen neuen Tab)" }),
    ).toBeVisible();
  });

  it("closes in every Workbench of the page at once and stays closed for the next run", async () => {
    const page = (run: string): React.JSX.Element => (
      <>
        {status({ ...WINDOWS, runId: run })}
        {status({ ...WINDOWS, runId: "run-other" })}
      </>
    );
    const { rerender } = render(page("run-1"));
    expect(await screen.findAllByTestId(NOTICE)).toHaveLength(2);
    fireEvent.click(within(screen.getAllByTestId(NOTICE)[0]!).getByRole("button"));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    await waitFor(() => expect(keiko.closed).toBe(true));
    rerender(page("run-2"));
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it("stays closed in another browser tab, without showing first", async () => {
    keiko.closed = true;
    render(status(WINDOWS));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    await settled();
    expect(keiko.requests).toEqual(["GET"]);
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it("leaves an open tab when the person returns to it after closing it elsewhere", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    keiko.closed = true;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTestId(NOTICE)).toBeNull());
  });

  it("shows again only after Keiko was started again", async () => {
    const { rerender } = render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    fireEvent.click(closeButton());
    await waitFor(() => expect(keiko.closed).toBe(true));
    await settled();
    keiko.restart();
    rerender(status({ ...WINDOWS, runId: "run-2" }));
    expect(await screen.findByTestId(NOTICE)).toBeVisible();
  });

  it("does not reopen on an answer that was on its way before the close", async () => {
    const { rerender } = render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    let deliver = (): void => undefined;
    keiko.hold = new Promise((resolve) => {
      deliver = resolve;
    });
    rerender(status({ ...WINDOWS, runId: "run-2" }));
    fireEvent.click(closeButton());
    keiko.hold = undefined;
    deliver();
    await waitFor(() => expect(keiko.closed).toBe(true));
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(keiko.requests.filter((method) => method === "PUT")).toEqual(["PUT"]);
  });

  it("stays closed here when the close was lost, and hands it over at the next look", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    keiko.failing = true;
    fireEvent.click(closeButton());
    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalledTimes(1));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    keiko.failing = false;
    await settled();
    fireEvent.focus(window);
    await waitFor(() => expect(keiko.closed).toBe(true));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it("does not carry a lost close into the next start of Keiko", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    keiko.failing = true;
    fireEvent.click(closeButton());
    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalledTimes(1));
    keiko.failing = false;
    keiko.restart();
    await settled();
    fireEvent.focus(window);
    expect(await screen.findByTestId(NOTICE)).toBeVisible();
    expect(keiko.closed).toBe(false);
  });

  it("closes at once when Keiko was started again before the click", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    keiko.restart();
    fireEvent.click(closeButton());
    await waitFor(() => expect(keiko.closed).toBe(true));
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it("sends a close made while an older look was failing", async () => {
    keiko.failing = true;
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    let fail = (_: Error): void => undefined;
    const real = globalThis.fetch;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((_, reject) => (fail = reject))),
    );
    fireEvent.focus(window);
    fireEvent.click(closeButton());
    vi.stubGlobal("fetch", real);
    keiko.failing = false;
    fail(new TypeError("offline"));
    await waitFor(() => expect(keiko.closed).toBe(true));
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it("drops a close that got lost while an older look was on its way", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    let deliver = (): void => undefined;
    keiko.hold = new Promise((resolve) => (deliver = resolve));
    fireEvent.focus(window);
    fireEvent.click(closeButton());
    keiko.restarting = true;
    keiko.hold = undefined;
    deliver();
    await waitFor(() =>
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        expect.stringContaining("close failed"),
        expect.anything(),
      ),
    );
    expect(await screen.findByTestId(NOTICE)).toBeVisible();
    expect(keiko.requests.filter((method) => method === "PUT")).toHaveLength(1);
  });

  it("names a failed read as a read once the close was saved", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    fireEvent.click(closeButton());
    await waitFor(() => expect(keiko.closed).toBe(true));
    await settled();
    keiko.failing = true;
    fireEvent.focus(window);
    await waitFor(() =>
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        expect.stringContaining("read failed"),
        expect.anything(),
      ),
    );
  });

  it("does not guess which start a lost close belongs to", async () => {
    keiko.failing = true;
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    fireEvent.click(closeButton());
    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalledTimes(2));
    keiko.failing = false;
    keiko.restart();
    await settled();
    fireEvent.focus(window);
    expect(await screen.findByTestId(NOTICE)).toBeVisible();
    expect(keiko.requests).not.toContain("PUT");
  });

  it("keeps following the server in one Workbench after another one has left", async () => {
    const { rerender } = render(
      <>
        {status(WINDOWS)}
        {status({ ...WINDOWS, runId: "run-2" })}
      </>,
    );
    expect(await screen.findAllByTestId(NOTICE)).toHaveLength(2);
    rerender(<>{status(WINDOWS)}</>);
    await settled();
    keiko.closed = true;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTestId(NOTICE)).toBeNull());
  });

  it("never flashes for the next run when it was closed elsewhere in between", async () => {
    const { rerender } = render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    rerender(status({ runId: "run-2" }));
    keiko.closed = true;
    rerender(status({ ...WINDOWS, runId: "run-3" }));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it("hands the focus to the details when another tab closes the notice", async () => {
    render(status(WINDOWS));
    const notice = await screen.findByTestId(NOTICE);
    within(notice).getByRole("link").focus();
    keiko.closed = true;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.getByText("Readiness details")).toHaveFocus());
    expect(screen.queryByTestId(NOTICE)).toBeNull();
  });

  it("leaves the focus alone when it was not in the notice", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    keiko.closed = true;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByTestId(NOTICE)).toBeNull());
    expect(document.body).toHaveFocus();
  });

  it("shows the fact when the server's answer is lost", async () => {
    keiko.failing = true;
    render(status(WINDOWS));
    expect(await screen.findByTestId(NOTICE)).toBeVisible();
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(1);
  });

  it("moves the focus to the run's details, which explain it in full with the same link", async () => {
    render(status(WINDOWS));
    await screen.findByTestId(NOTICE);
    closeButton().focus();
    fireEvent.click(closeButton());
    const summary = screen.getByText("Readiness details");
    expect(summary).toHaveFocus();
    fireEvent.click(summary);
    const fact = screen.getByTestId("coding-runtime-protection");
    expect(fact).toBeVisible();
    expect(fact).toHaveTextContent("This run works without the Windows sandbox.");
    expect(fact).toHaveTextContent(
      "Keiko’s sandbox helper, keiko-runtime-supervisor.exe, wasn’t available for this run",
    );
    expect(fact).toHaveTextContent("Your mode, approvals and the audit trail still apply.");
    expect(within(fact).getByRole("link")).toHaveAttribute(
      "href",
      expect.stringContaining("#without-the-windows-sandbox"),
    );
    await settled();
  });

  it("hands the focus to the status line where the information panel keeps the details", async () => {
    render(status(WINDOWS, { showReadiness: false }));
    await screen.findByTestId(NOTICE);
    closeButton().focus();
    fireEvent.click(closeButton());
    expect(screen.queryByText("Readiness details")).toBeNull();
    expect(screen.getByTestId("coding-runtime-status")).toHaveFocus();
    await settled();
  });

  it("waits while a new Start is pending and returns with the displayed run", async () => {
    const failed = { ...WINDOWS, state: "failed" } as const;
    const runtime = MAPPED_WINDOWS;
    const { rerender } = render(status(failed, { runtime }));
    await screen.findByTestId(NOTICE);
    rerender(status(failed, { runtime, starting: true }));
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(screen.queryByTestId("coding-runtime-protection")).toBeNull();
    rerender(status(failed, { runtime }));
    expect(await screen.findByTestId(NOTICE)).toBeVisible();
    await settled();
  });

  it("asks nothing and shows nothing for a run with its process guard", async () => {
    render(status({}));
    await settled();
    expect(keiko.requests).toEqual([]);
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(screen.queryByTestId("coding-runtime-protection")).toBeNull();
  });
});

describe("native Windows project commands", () => {
  it("shows one installation notice while a previous Windows run is still in view (N317)", async () => {
    const history = { ...WINDOWS, state: "succeeded" } as const;
    const view = render(
      status(history, { runtime: { status: "loading", value: null, error: null } }),
    );
    await settled();
    expect(keiko.requests).toEqual([]);
    view.rerender(status(history, { runtime: NATIVE_WINDOWS }));
    const notice = await screen.findByTestId(NOTICE);
    expect(notice).toHaveAccessibleName("Commands run without a sandbox on Windows");
    await waitFor(() => {
      expect(notice).not.toHaveTextContent("keiko-runtime-supervisor.exe");
    });
    expect(screen.getByTestId("coding-runtime-protection")).toHaveTextContent(
      "This run works without the Windows sandbox.",
    );
    fireEvent.click(closeButton());
    for (const phase of ["idle", "loading", "unavailable", "error"] as const) {
      view.rerender(status(history, { runtime: { status: phase, value: null, error: null } }));
      await settled();
      expect(screen.queryByTestId(NOTICE)).toBeNull();
    }
    view.rerender(status(CHOSEN, { runtime: NATIVE_WINDOWS }));
    view.rerender(status(history, { runtime: NATIVE_WINDOWS }));
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(keiko.requests).toEqual(["commands"]);
  });

  it("keeps a live run's actual failure visible even if readiness describes native commands", async () => {
    render(status(WINDOWS, { runtime: NATIVE_WINDOWS }));
    const notice = await screen.findByTestId(NOTICE);
    expect(notice).toHaveAccessibleName("This run works without the Windows sandbox");
    expect(keiko.requests).toEqual(["GET"]);
  });

  it("uses the German installation notice even with a stored Windows probe timeout", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");
    render(
      <I18nProvider>
        {status(
          { ...WINDOWS, state: "failed", processGuardUnanswered: true },
          { runtime: NATIVE_WINDOWS },
        )}
      </I18nProvider>,
    );
    const notice = await screen.findByTestId(NOTICE);
    await waitFor(() =>
      expect(notice).toHaveAccessibleName("Unter Windows laufen Befehle ohne Sandbox"),
    );
    await waitFor(() => {
      expect(notice).toHaveTextContent("Rechten deines Windows-Kontos");
    });
    await waitFor(() => {
      expect(notice).toHaveTextContent("wann Keiko um Freigabe fragt");
    });
    expect(keiko.requests).toEqual(["commands"]);
  });

  it("keeps the mode and account explanation after the one-time notice closes", async () => {
    render(status(CHOSEN));
    const notice = await screen.findByTestId(NOTICE);
    expect(notice).toHaveAccessibleName("Commands run without a sandbox on Windows");
    await waitFor(() => {
      expect(notice).toHaveTextContent("your Windows account");
    });
    await waitFor(() => {
      expect(notice).toHaveTextContent("mode you choose");
    });
    expect(within(notice).queryByRole("button", { name: "Change protection" })).toBeNull();
    fireEvent.click(closeButton());
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(screen.getByTestId("coding-runtime-protection")).toHaveTextContent(
      "your Windows account",
    );
    await settled();
  });

  it("keeps the notice closed across a mode change and renewed Windows readiness", async () => {
    const view = render(status(CHOSEN));
    await screen.findByTestId(NOTICE);
    fireEvent.click(closeButton());
    view.rerender(status({}));
    await settled();
    view.rerender(status(CHOSEN));
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(keiko.requests).toEqual(["commands"]);
  });

  it("offers a one-time notice even across two windows and a server restart", async () => {
    const first = render(
      <>
        {status(CHOSEN)}
        {status({ ...CHOSEN, runId: "another" })}
      </>,
    );
    await waitFor(() => expect(screen.getAllByTestId(NOTICE)).toHaveLength(1));
    expect(keiko.requests).toEqual(["commands", "commands"]);
    first.unmount();
    keiko.restart();
    freshPage();
    render(status({ ...CHOSEN, runId: "next" }));
    await settled();
    expect(screen.queryByTestId(NOTICE)).toBeNull();
    expect(screen.getByTestId("coding-runtime-protection")).toHaveTextContent(
      "your Windows account",
    );
  });
});

it("says on macOS that the sandbox still confines the run", async () => {
  render(status(MACOS));
  const notice = await screen.findByTestId(NOTICE);
  expect(notice).toHaveAccessibleName("The macOS sandbox confines this run");
  await waitFor(() => {
    expect(notice).toHaveTextContent("You don’t need to do anything.");
  });
  await waitFor(() => {
    expect(notice).not.toHaveTextContent(/Endpoint Security|Windows/u);
  });
  expect(within(notice).getByRole("link")).toHaveAttribute(
    "href",
    expect.stringContaining("#coding-run-confinement"),
  );
});

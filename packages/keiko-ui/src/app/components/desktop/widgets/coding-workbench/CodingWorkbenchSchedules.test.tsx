import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JSX } from "react";
import type { CodingWorkbenchSchedule } from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api";
import { formatDate } from "@/lib/format";
import {
  I18nProvider,
  I18N_STORAGE_KEY,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
} from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { controlCodingSchedule, fetchCodingSchedules } from "@/lib/coding-schedules-api";
import { CodingWorkbenchPairingHold } from "./codingWorkbenchPairingHold";
import { CodingWorkbenchSchedules } from "./CodingWorkbenchSchedules";

vi.mock("@/lib/coding-schedules-api", () => ({
  controlCodingSchedule: vi.fn(),
  fetchCodingSchedules: vi.fn(),
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));
const pairing = vi.hoisted(() => ({ redemptions: 0 }));
vi.mock("@/lib/coding-app-session-client", () => ({
  useCodingAppSessionRedemptions: (): number => pairing.redemptions,
}));

// Ahead of any clock the suite runs on: a time already passed reads "due now".
const DUE = "2099-11-07T09:30:00.000Z";

function schedule(overrides: Partial<CodingWorkbenchSchedule> = {}): CodingWorkbenchSchedule {
  return { id: "aut_one", status: "active", cadence: "in", runCount: 0, ...overrides };
}

function listed(schedules: readonly CodingWorkbenchSchedule[]): void {
  vi.mocked(fetchCodingSchedules).mockResolvedValue({ taskId: "task-7", schedules });
}

beforeEach(() => {
  vi.resetAllMocks();
  pairing.redemptions = 0;
  vi.mocked(controlCodingSchedule).mockResolvedValue({ status: "paused" });
});

describe("CodingWorkbenchSchedules", () => {
  // #4698: the time follows the language chosen in Keiko, never the browser's (here en-US).
  it("writes the next time in German when Keiko speaks German under an English browser", async () => {
    expect(navigator.language).toBe("en-US");
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      listed([schedule({ id: "aut_a", name: "Nachtlauf", dueAt: DUE })]);
      render(
        <I18nProvider>
          <CodingWorkbenchSchedules taskId="task-7" runActive={false} />
        </I18nProvider>,
      );
      const [item] = await screen.findAllByRole("listitem");
      const german = formatDate(DUE, "de");
      expect(german).toMatch(/Nov\. 2099/u);
      expect(item).toHaveTextContent(`Nachtlauf · nächste ${german}`);
      expect(item).not.toHaveTextContent(new Date(DUE).toLocaleString("en-US"));
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });

  it("renders nothing for an empty list", async () => {
    listed([]);
    const { container } = render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    await waitFor(() => {
      expect(fetchCodingSchedules).toHaveBeenCalledTimes(1);
    });
    expect(container).toBeEmptyDOMElement();
  });

  it("does not fetch without a task id", () => {
    const { container } = render(<CodingWorkbenchSchedules taskId={undefined} runActive={false} />);
    expect(fetchCodingSchedules).not.toHaveBeenCalled();
    expect(container).toBeEmptyDOMElement();
  });

  it("reads the shown task's schedules", async () => {
    listed([schedule()]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    await screen.findByRole("region", { name: "Scheduled continuations" });
    expect(vi.mocked(fetchCodingSchedules).mock.calls[0]?.[0]).toBe("task-7");
  });

  it("shows name or unnamed label with the next time, and paused and done states", async () => {
    listed([
      schedule({ id: "aut_a", name: "Nightly check", dueAt: DUE }),
      schedule({ id: "aut_b", dueAt: DUE }),
      schedule({ id: "aut_c", name: "Held", status: "paused" }),
      schedule({ id: "aut_d", name: "Finished", status: "done" }),
    ]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    const items = await screen.findAllByRole("listitem");
    const time = formatDate(DUE, "en");
    expect(items).toHaveLength(4);
    expect(items[0]).toHaveTextContent(`Nightly check · next ${time}`);
    expect(items[1]).toHaveTextContent(`Scheduled continuation · next ${time}`);
    expect(items[2]).toHaveTextContent("Held · paused");
    expect(items[3]).toHaveTextContent("Finished · done");
    // Several rows hold a Delete button: each one names its schedule.
    expect(
      screen.getAllByRole("button", { name: /^Delete: / }).map((button) => button.textContent),
    ).toEqual(["Delete", "Delete", "Delete", "Delete"]);
    expect(
      screen.getAllByRole("button", { name: /^Delete: / }).map((b) => b.getAttribute("aria-label")),
    ).toEqual([
      "Delete: Nightly check",
      "Delete: Scheduled continuation",
      "Delete: Held",
      "Delete: Finished",
    ]);
  });

  // 2026-11-29 matrix walk: a due schedule that waits for nothing is being fired by its wake run.
  it("shows a due schedule that waits for nothing as due now", async () => {
    listed([
      schedule({ id: "aut_a", name: "Tick", dueAt: new Date(Date.now() - 1_000).toISOString() }),
    ]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    const items = await screen.findAllByRole("listitem");
    expect(items[0]).toHaveTextContent("Tick · due now");
  });

  // #4546: a schedule retained under the previous runtime never wakes the task again.
  it("shows a schedule the runtime update removed, with nothing to change", async () => {
    listed([schedule({ id: "sch_old", status: "removed", cadence: "other" })]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    const items = await screen.findAllByRole("listitem");
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent("Scheduled continuation · removed by the runtime update");
    expect(within(items[0] as HTMLElement).queryAllByRole("button")).toEqual([]);
  });

  it("falls back to the cadence text and shows each wait reason", async () => {
    listed([
      schedule({ id: "aut_a", cadenceText: "30 minutes", wait: "run-active" }),
      schedule({ id: "aut_b", name: "B", wait: "workspace-inactive" }),
      schedule({ id: "aut_c", name: "C", wait: "retrying" }),
    ]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    const items = await screen.findAllByRole("listitem");
    expect(items[0]).toHaveTextContent("30 minutes · due, waits until it can start");
    expect(items[1]).toHaveTextContent("B · due, waits for this task's workspace");
    expect(items[2]).toHaveTextContent("C · due, tries again shortly");
  });

  it("offers Pause on an active row, Resume on a paused row, and Delete on both", async () => {
    listed([
      schedule({ id: "aut_a", name: "Active one" }),
      schedule({ id: "aut_b", name: "Paused one", status: "paused" }),
    ]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    const [active, paused] = await screen.findAllByRole("listitem");
    const names = (item: HTMLElement | undefined): string[] =>
      Array.from(item?.querySelectorAll("button") ?? []).map((b) => b.textContent ?? "");
    expect(names(active)).toEqual(["Pause", "Delete"]);
    expect(names(paused)).toEqual(["Resume", "Delete"]);
  });

  it.each([
    ["Pause", "Active one", "aut_a", "pause"],
    ["Resume", "Paused one", "aut_b", "resume"],
    ["Delete", "Active one", "aut_a", "delete"],
  ] as const)("%s calls the control API and then refreshes", async (label, name, id, action) => {
    listed([
      schedule({ id: "aut_a", name: "Active one" }),
      schedule({ id: "aut_b", name: "Paused one", status: "paused" }),
    ]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    const items = await screen.findAllByRole("listitem");
    const row = items.find((item) => (item.textContent ?? "").startsWith(name));
    if (row === undefined) throw new Error("row not found");
    fireEvent.click(within(row).getByRole("button", { name: `${label}: ${name}` }));
    await waitFor(() => {
      expect(fetchCodingSchedules).toHaveBeenCalledTimes(2);
    });
    expect(controlCodingSchedule).toHaveBeenCalledWith("task-7", id, action);
  });

  it("disables every action while the run is active", async () => {
    listed([schedule({ name: "One" })]);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive />);
    await screen.findByRole("region", { name: "Scheduled continuations" });
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /^Pause: /u }));
    expect(controlCodingSchedule).not.toHaveBeenCalled();
  });

  it("disables the actions while a change is in flight", async () => {
    listed([schedule({ name: "One" })]);
    let finish: () => void = () => undefined;
    vi.mocked(controlCodingSchedule).mockReturnValue(
      new Promise((resolve) => {
        finish = (): void => {
          resolve({ status: "paused" });
        };
      }),
    );
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Pause: /u }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Delete: /u })).toBeDisabled();
    });
    finish();
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /^Delete: /u })).toBeEnabled();
    });
  });

  it("reads again when the run settles", async () => {
    listed([schedule({ name: "One" })]);
    const { rerender } = render(<CodingWorkbenchSchedules taskId="task-7" runActive />);
    await screen.findByRole("region", { name: "Scheduled continuations" });
    rerender(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    await waitFor(() => {
      expect(fetchCodingSchedules).toHaveBeenCalledTimes(2);
    });
  });

  it("shows the error and reports a body-free diagnostic when a change fails", async () => {
    listed([schedule({ id: "aut_secret", name: "Secret name" })]);
    const failure = new ApiError("INTERNAL", "Secret prompt text", 500);
    failure.correlationId = "corr-123";
    vi.mocked(controlCodingSchedule).mockRejectedValue(failure);
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Delete: /u }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The scheduled continuations could not be read or changed. Try again.",
    );
    const [message, context] = vi.mocked(reportClientDiagnostic).mock.calls[0] ?? [];
    expect(message).toContain("delete failed");
    expect(context).toEqual({ correlationId: "corr-123" });
    for (const secret of ["Secret name", "Secret prompt", "aut_secret", "task-7"])
      expect(message).not.toContain(secret);
  });

  it("clears a failed change once the person reads the list again", async () => {
    listed([schedule({ name: "One" })]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(new Error("down"));
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    fireEvent.click(await screen.findByRole("button", { name: /^Delete: /u }));
    await screen.findByRole("alert");
    // The failed change reads the list again by itself, after the alert is already on screen.
    await waitFor(() => expect(fetchCodingSchedules).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(fetchCodingSchedules).toHaveBeenCalledTimes(3));
  });

  it("shows the error when the list cannot be read", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValue(new Error("down"));
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    await waitFor(() => {
      expect(reportClientDiagnostic).toHaveBeenCalledTimes(1);
    });
    expect(vi.mocked(reportClientDiagnostic).mock.calls[0]?.[0]).toContain("list failed");
  });

  it("has no axe violations", async () => {
    listed([
      schedule({ id: "aut_a", name: "Active one", dueAt: DUE }),
      schedule({ id: "aut_b", name: "Paused one", status: "paused" }),
    ]);
    const { container } = render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} />);
    await screen.findByRole("region", { name: "Scheduled continuations" });
    expect(await axe(container)).toHaveNoViolations();
  });
});

// Planned continuations sit behind the task menu: the Workbench has to say that there are some, and
// that they could not be read, while their panel is closed (#4947).
describe("CodingWorkbenchSchedules while its panel is closed", () => {
  const closed = { open: false, onClose: (): void => undefined };

  it("reports how many continuations are planned", async () => {
    const onPlanned = vi.fn();
    listed([
      schedule(),
      schedule({ id: "aut_two" }),
      schedule({ id: "aut_off", status: "paused" }),
    ]);
    const { container, unmount } = render(
      <CodingWorkbenchSchedules
        taskId="task-7"
        runActive={false}
        panel={closed}
        onPlanned={onPlanned}
      />,
    );
    await waitFor(() => {
      expect(onPlanned).toHaveBeenLastCalledWith(2);
    });
    expect(container).toBeEmptyDOMElement();
    unmount();
    expect(onPlanned).toHaveBeenLastCalledWith(0);
  });

  it("exposes each active wait once above the conversation without opening the task menu", async () => {
    listed([
      schedule({ name: "First", wait: "run-active" }),
      schedule({ id: "aut_2", name: "Second", wait: "run-active" }),
      schedule({ id: "aut_3", wait: "workspace-inactive" }),
      schedule({ id: "aut_4", wait: "retrying" }),
      schedule({ id: "aut_5", status: "paused", wait: "unprotected-choice" }),
    ]);
    const view = (open: boolean): JSX.Element => (
      <CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={{ ...closed, open }} />
    );
    const { rerender } = render(view(false));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent("Scheduled continuations");
    expect(status).toHaveTextContent("Waiting until a start is possible.");
    expect(status).toHaveTextContent("Waiting for this task’s workspace.");
    expect(status).toHaveTextContent("Keiko will try again shortly.");
    expect(status).not.toHaveTextContent(/sandbox|First|Second/u);
    expect(screen.getAllByText(/Waiting until a start is possible/u)).toHaveLength(1);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: /Pause:/u })).toBeNull();
    rerender(view(true));
    expect(screen.queryByText(/Waiting for the current run to finish/u)).toBeNull();
    expect(screen.getByText("First · due, waits until it can start")).toBeVisible();
  });

  it("removes the closed wait after a successful read and lets a failed read take priority", async () => {
    const waiting = schedule({ wait: "unprotected-choice" });
    listed([waiting]);
    const view = (runActive: boolean): JSX.Element => (
      <CodingWorkbenchSchedules taskId="task-7" runActive={runActive} panel={closed} />
    );
    const { rerender, container } = render(view(false));
    expect(await screen.findByRole("status")).toHaveTextContent(/sandbox/u);
    vi.mocked(fetchCodingSchedules).mockRejectedValueOnce(new Error("offline"));
    rerender(view(true));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not be read/u);
    expect(screen.queryByText(/sandbox/u)).toBeNull();
    listed([schedule()]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it("holds a wait behind the pairing state and then explains it in German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      listed([schedule({ wait: "workspace-inactive" })]);
      const onPlanned = vi.fn();
      const view = (unpaired: boolean): JSX.Element => (
        <I18nProvider>
          <CodingWorkbenchPairingHold unpaired={unpaired}>
            <CodingWorkbenchSchedules
              taskId="task-7"
              runActive={false}
              panel={closed}
              onPlanned={onPlanned}
            />
          </CodingWorkbenchPairingHold>
        </I18nProvider>
      );
      const { rerender } = render(view(true));
      await waitFor(() => expect(onPlanned).toHaveBeenLastCalledWith(1));
      expect(screen.queryByRole("status")).toBeNull();
      rerender(view(false));
      expect(await screen.findByRole("status")).toHaveTextContent(
        "Wartet auf den Workspace dieser Aufgabe.",
      );
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
      resetLoadedMessageCatalogs();
    }
  });

  it("keeps a confirmed wait outside a failed change after the list answers again", async () => {
    listed([schedule({ name: "One", wait: "retrying" })]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(new Error("refused"));
    const view = (open: boolean): JSX.Element => (
      <CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={{ ...closed, open }} />
    );
    const { rerender } = render(view(true));
    fireEvent.click(await screen.findByRole("button", { name: "Delete: One" }));
    await screen.findByRole("alert");
    await waitFor(() => expect(fetchCodingSchedules).toHaveBeenCalledTimes(2));
    rerender(view(false));
    expect(screen.getByRole("status")).toHaveTextContent(/try again shortly/u);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(view(true));
    expect(screen.getByRole("alert")).toHaveTextContent(/could not be read or changed/u);
    expect(screen.getByText("One · due, tries again shortly")).toBeVisible();
  });

  it("holds the failed read while the window is unpaired", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValue(new Error("offline"));
    render(
      <CodingWorkbenchPairingHold unpaired>
        <CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={closed} />
      </CodingWorkbenchPairingHold>,
    );
    await waitFor(() => {
      expect(fetchCodingSchedules).toHaveBeenCalled();
    });
    await Promise.resolve();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(reportClientDiagnostic).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          codingWorkbenchInteraction: { interaction: "notice-held", notice: "schedules" },
        }),
      );
    });
  });

  it("does not call a browser that has to connect again a failure", async () => {
    const lost = new ApiError("BROWSER_SESSION_REQUIRED", "connect again", 401);
    vi.mocked(fetchCodingSchedules).mockRejectedValue(lost);
    const view = (open: boolean): JSX.Element => (
      <CodingWorkbenchSchedules
        taskId="task-7"
        runActive={false}
        panel={{ open, onClose: (): void => undefined }}
      />
    );
    const { container, rerender } = render(view(true));
    expect(await screen.findByText(/not connected/u)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(screen.queryByText("No continuations are scheduled for this task.")).toBeNull();
    rerender(view(false));
    expect(container).toBeEmptyDOMElement();
  });

  it("says a change was not made that the lost browser session refused", async () => {
    const lost = new ApiError("BROWSER_SESSION_REQUIRED", "connect again", 401);
    listed([schedule({ name: "Nightly" })]);
    const view = (): JSX.Element => <CodingWorkbenchSchedules taskId="task-7" runActive={false} />;
    const { rerender } = render(view());
    const pause = await screen.findByRole("button", { name: "Pause: Nightly" });

    // The session is gone for the change and for the read after it: one calm wait.
    vi.mocked(controlCodingSchedule).mockRejectedValue(lost);
    let refuseList = (_error: unknown): void => undefined;
    vi.mocked(fetchCodingSchedules).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        refuseList = reject;
      }),
    );
    fireEvent.click(pause);
    // The wait stands before the list has answered; no failure is announced on the way to it.
    await waitFor(() => {
      expect(fetchCodingSchedules).toHaveBeenCalledTimes(2);
    });
    expect(await screen.findByText(/not connected/u)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => {
      refuseList(lost);
      await Promise.resolve();
    });
    expect(screen.getByText(/not connected/u)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // Back again, the list still shows the schedule active, and the change is not sent by itself.
    pairing.redemptions = 1;
    rerender(view());
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be read or changed");
    expect(controlCodingSchedule).toHaveBeenCalledTimes(1);
  });

  it("hands the focus of a Retry that worked to the composer", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValueOnce(new Error("offline"));
    listed([]);
    render(
      <>
        <textarea id="coding-workbench-task-intent" aria-label="composer" />
        <CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={closed} />
      </>,
    );
    const retry = await screen.findByRole("button", { name: "Retry" });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => {
      expect(screen.getByRole("textbox", { name: "composer" })).toHaveFocus();
    });
  });

  it("leaves the focus alone once the person went elsewhere after the Retry", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValueOnce(new Error("offline"));
    listed([]);
    render(
      <>
        <textarea id="coding-workbench-task-intent" aria-label="composer" />
        <CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={closed} />
      </>,
    );
    const retry = await screen.findByRole("button", { name: "Retry" });
    retry.focus();
    fireEvent.click(retry);
    fireEvent.pointerDown(document.body);
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
    expect(document.body).toHaveFocus();
  });

  it("reads again after a pairing and does not show the failure from before it", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValue(new Error("offline"));
    const panel = (): JSX.Element => (
      <CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={closed} />
    );
    const { rerender } = render(panel());
    await screen.findByRole("alert");

    vi.mocked(fetchCodingSchedules).mockReturnValue(new Promise(() => undefined));
    pairing.redemptions = 1;
    rerender(panel());

    expect(fetchCodingSchedules).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the failure in the open panel until the read after a pairing has answered", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValue(new Error("offline"));
    const panel = (): JSX.Element => (
      <CodingWorkbenchSchedules
        taskId="task-7"
        runActive={false}
        panel={{ open: true, onClose: (): void => undefined }}
      />
    );
    const { rerender } = render(panel());
    await screen.findByRole("alert");

    vi.mocked(fetchCodingSchedules).mockReturnValue(new Promise(() => undefined));
    pairing.redemptions = 1;
    rerender(panel());

    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText("No continuations are scheduled for this task.")).toBeNull();
  });

  it("keeps the focus in the Workbench when a pairing withdraws the focused Retry", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValue(new Error("offline"));
    const view = (): JSX.Element => (
      <>
        <textarea id="coding-workbench-task-intent" aria-label="composer" />
        <CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={closed} />
      </>
    );
    const { rerender } = render(view());
    act(() => {
      screen.getByRole("textbox", { name: "composer" }).focus();
    });
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => {
      retry.focus();
    });

    vi.mocked(fetchCodingSchedules).mockReturnValue(new Promise(() => undefined));
    pairing.redemptions = 1;
    rerender(view());

    expect(screen.getByRole("textbox", { name: "composer" })).toHaveFocus();
  });

  it("shows a failed read with its retry", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValue(new Error("offline"));
    render(<CodingWorkbenchSchedules taskId="task-7" runActive={false} panel={closed} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The scheduled continuations could not be read");
    listed([]);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UNKNOWN_REPOSITORY_ERROR_CODE } from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import { WindowsRunChoicePanel } from "./WindowsRunChoicePanel";
import { useOpenProtectionChoice, WorkbenchInformationContext } from "./workbenchInformation";

const reportClientDiagnostic = vi.hoisted(() => vi.fn());
vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic,
}));

const PATH = "/api/coding-workbench/windows-run-choice";
const REPOSITORY = "/work/shop & café";
const PANEL = "windows-run-choice";

/** One Keiko with one project; another window can change the choice under this one. */
const keiko = {
  offered: true,
  known: true,
  choice: "sandbox",
  revision: 0,
  failing: false,
  puts: [] as unknown[],
  hold: undefined as Promise<void> | undefined,
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function refusal(code: string): Response {
  return json(409, { error: { code, message: "refused", correlationId: "corr-1" } });
}

function current(): Response {
  if (!keiko.offered) return json(200, { offered: false });
  const { choice, revision } = keiko;
  return json(200, { offered: true, repositoryId: "repo-1", choice, revision, folder: "folder-1" });
}

function put(body: unknown): Response {
  const update = JSON.parse(String(body)) as { choice: string; expectedRevision: number };
  keiko.puts.push(update);
  if (!keiko.known) return refusal(UNKNOWN_REPOSITORY_ERROR_CODE);
  // As on the server: the way back to the sandbox is never refused as stale.
  const stale = update.expectedRevision !== keiko.revision;
  if (update.choice !== "sandbox" && stale) return refusal("CONFLICT");
  keiko.choice = update.choice;
  keiko.revision += 1;
  return current();
}

async function serve(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : String(input), "http://keiko.test");
  if (url.pathname !== PATH) throw new TypeError(`unexpected request ${url.pathname}`);
  await keiko.hold;
  if (keiko.failing) throw new TypeError("offline");
  if (init?.method !== "PUT") {
    const opened = keiko.known && url.searchParams.get("repositoryPath") === REPOSITORY;
    return opened ? current() : refusal(UNKNOWN_REPOSITORY_ERROR_CODE);
  }
  return put(init.body);
}

function panel(
  props: Partial<Parameters<typeof WindowsRunChoicePanel>[0]> = {},
): React.JSX.Element {
  return (
    <WindowsRunChoicePanel
      repositoryPath={props.repositoryPath ?? REPOSITORY}
      windowsSandboxDeclined={props.windowsSandboxDeclined ?? false}
      helperBlocked={props.helperBlocked ?? false}
    />
  );
}

const sandbox = (): HTMLElement => screen.getByRole("radio", { name: "In Keiko’s sandbox" });
const standalone = (): HTMLElement =>
  screen.getByRole("radio", { name: "Like OpenCode alone, with the shell" });
const apply = (): HTMLElement => screen.getByRole("button", { name: "Apply to this project" });

beforeEach(() => {
  Object.assign(keiko, {
    offered: true,
    known: true,
    choice: "sandbox",
    revision: 0,
    failing: false,
    puts: [],
    hold: undefined,
  });
  reportClientDiagnostic.mockClear();
  vi.stubGlobal("fetch", vi.fn(serve));
});

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("the choice of one project on Windows", () => {
  it("shows what applies, and what each way means", async () => {
    const { container } = render(panel());
    await screen.findByTestId(PANEL);
    const group = screen.getByRole("group", { name: "Protection on Windows" });
    expect(group).toHaveAccessibleDescription("For this project, from the next run.");
    expect(sandbox()).toBeChecked();
    expect(sandbox()).toHaveAccessibleDescription(
      "Windows limits which files and which network a run reaches. Keiko can’t use the shell.",
    );
    expect(standalone()).toHaveAccessibleDescription(
      "Windows sets no limit. A command can read and change everything your account can, including the credentials Keiko stores on this computer. With Full access, Keiko doesn’t ask first.",
    );
    // What is stored may be newer than what is shown, so the marked option can be applied too.
    expect(apply()).toHaveAttribute("aria-disabled", "false");
    expect(screen.getByRole("link")).toHaveAttribute(
      "href",
      expect.stringContaining("#protection-on-windows"),
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says when the helper wasn't available, and keeps both ways in place", async () => {
    render(panel({ helperBlocked: true }));
    await screen.findByTestId(PANEL);
    expect(sandbox()).toHaveAccessibleDescription(/wasn’t available for this run/u);
    expect(standalone()).toBeEnabled();
  });

  it("changes nothing by marking, and stores the mark with Apply", async () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    expect(keiko.puts).toEqual([]);
    expect(apply()).toHaveAttribute("aria-disabled", "false");
    fireEvent.click(apply());
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
    expect(scrollIntoView).toHaveBeenCalledExactlyOnceWith({ block: "nearest" });
    expect(keiko.puts).toEqual([
      { repositoryPath: REPOSITORY, choice: "standalone", expectedRevision: 0, folder: "folder-1" },
    ]);
    expect(standalone()).toBeChecked();
    // The way back works from the same panel, against the new revision.
    fireEvent.click(sandbox());
    expect(screen.queryByText("Applied. It counts from the next run.")).toBeNull();
    fireEvent.click(apply());
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
    expect(keiko.choice).toBe("sandbox");
    expect(keiko.puts).toHaveLength(2);
    scrollIntoView.mockRestore();
  });

  it("sends one Apply while the first is on its way, and keeps the mark that was sent", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    let answer = (): void => undefined;
    keiko.hold = new Promise((resolve) => {
      answer = resolve;
    });
    fireEvent.click(apply());
    expect(apply()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(apply());
    // The answer is about what was sent, so nothing else is marked until it is there.
    expect(sandbox()).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(sandbox());
    expect(standalone()).toBeChecked();
    answer();
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
    expect(keiko.puts).toHaveLength(1);
    expect(standalone()).toBeChecked();
    fireEvent.click(sandbox());
    expect(sandbox()).toBeChecked();
  });

  it("names a choice that was not saved and lets the person apply it again", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    vi.mocked(fetch).mockImplementationOnce(() => Promise.reject(new TypeError("offline")));
    fireEvent.click(apply());
    expect(await screen.findByText("Your choice wasn’t saved")).toBeVisible();
    expect(standalone()).toBeChecked();
    expect(reportClientDiagnostic).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(reportClientDiagnostic.mock.calls)).not.toContain("café");
    fireEvent.click(apply());
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
    expect(screen.queryByText("Your choice wasn’t saved")).toBeNull();
  });

  it("shows a calm refusal and the refreshed choice when Keiko can't prove a folder", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    vi.mocked(fetch).mockImplementationOnce(() =>
      Promise.resolve(refusal("WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN")),
    );
    fireEvent.click(apply());
    const title = await screen.findByText("Keiko couldn’t verify the project folder");
    expect(title.closest("section")).toHaveAttribute("data-tone", "hint");
    expect(screen.getByText("This choice wasn’t applied.")).toBeVisible();
    expect(sandbox()).toBeChecked();
    expect(screen.queryByText("Your choice wasn’t saved")).toBeNull();
  });

  it("keeps the confirmed standalone choice when an Apply cannot prove the folder", async () => {
    keiko.choice = "standalone";
    render(panel());
    await screen.findByTestId(PANEL);
    expect(standalone()).toBeChecked();
    vi.mocked(fetch).mockImplementationOnce(() =>
      Promise.resolve(refusal("WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN")),
    );
    fireEvent.click(apply());
    await screen.findByText("Keiko couldn’t verify the project folder");
    expect(standalone()).toBeChecked();
    expect(screen.queryByText("Applied. It counts from the next run.")).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("offers a retry instead of making a protection claim when the refresh fails", async () => {
    keiko.choice = "standalone";
    render(panel());
    await screen.findByTestId(PANEL);
    vi.mocked(fetch)
      .mockImplementationOnce(() => Promise.resolve(refusal("WINDOWS_RUN_CHOICE_FOLDER_UNPROVEN")))
      .mockRejectedValueOnce(new TypeError("offline"));
    fireEvent.click(apply());
    const hint = await screen.findByRole("region", {
      name: "Keiko couldn’t read how this project runs on Windows",
    });
    expect(screen.queryByTestId(PANEL)).toBeNull();
    fireEvent.click(within(hint).getByRole("button", { name: "Try again" }));
    await screen.findByTestId(PANEL);
    expect(standalone()).toBeChecked();
  });

  it("shows what another window chose instead of overwriting it", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    keiko.revision = 4;
    fireEvent.click(apply());
    expect(await screen.findByText("The choice was changed in another window")).toBeVisible();
    expect(sandbox()).toBeChecked();
    fireEvent.click(standalone());
    fireEvent.click(apply());
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
    expect(keiko.puts.at(-1)).toMatchObject({ expectedRevision: 4 });
  });

  it("finds out that the choice was stored although its answer got lost", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    vi.mocked(fetch).mockImplementationOnce(async (input, init) => {
      await serve(input, init);
      throw new TypeError("connection lost");
    });
    fireEvent.click(apply());
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
    expect(standalone()).toBeChecked();
    fireEvent.click(sandbox());
    fireEvent.click(apply());
    await waitFor(() => expect(keiko.puts.at(-1)).toMatchObject({ expectedRevision: 1 }));
  });

  it.each([
    [
      "the connection stays lost",
      (): Promise<Response> => Promise.reject(new TypeError("offline")),
    ],
    ["another window was faster", (): Promise<Response> => Promise.resolve(refusal("CONFLICT"))],
  ])("claims nothing when %s and a second look fails", async (_name, first) => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    vi.mocked(fetch)
      .mockImplementationOnce(first)
      .mockImplementationOnce(() => Promise.reject(new TypeError("offline")));
    fireEvent.click(apply());
    expect(
      await screen.findByText("Keiko couldn’t confirm that your choice was saved"),
    ).toBeVisible();
    expect(standalone()).toBeChecked();
    fireEvent.click(apply());
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
  });

  it("lets the person go back to the sandbox while nobody knows what is stored", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    vi.mocked(fetch)
      .mockImplementationOnce(async (input, init) => {
        await serve(input, init);
        throw new TypeError("connection lost");
      })
      .mockImplementationOnce(() => Promise.reject(new TypeError("offline")));
    fireEvent.click(apply());
    const unsure = "Keiko couldn’t confirm that your choice was saved";
    expect(await screen.findByText(unsure)).toBeVisible();
    expect(keiko.choice).toBe("standalone");
    fireEvent.click(sandbox());
    expect(sandbox()).toBeChecked();
    // Marking settles nothing, so the message stays until the next answer.
    expect(screen.getByText(unsure)).toBeVisible();
    fireEvent.click(apply());
    expect(await screen.findByText("Applied. It counts from the next run.")).toBeVisible();
    expect(screen.queryByText(unsure)).toBeNull();
    expect(keiko.choice).toBe("sandbox");
  });

  it.each([
    ["sandbox", "standalone", "Applied. It counts from the next run."],
    ["standalone", "sandbox", "The choice was changed in another window"],
  ])("applies the shown %s although another window chose %s", async (shown, other, answer) => {
    keiko.choice = shown;
    render(panel());
    await screen.findByTestId(PANEL);
    Object.assign(keiko, { choice: other, revision: 1 });
    fireEvent.click(apply());
    expect(await screen.findByText(answer)).toBeVisible();
    // The shell never comes back over another window's sandbox without a new mark.
    expect(keiko.choice).toBe("sandbox");
    expect(sandbox()).toBeChecked();
  });

  it("takes the control away when the project was removed meanwhile", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    keiko.known = false;
    fireEvent.click(apply());
    await waitFor(() => expect(screen.queryByTestId(PANEL)).toBeNull());
    expect(screen.queryByText("Keiko couldn’t confirm that your choice was saved")).toBeNull();
  });

  it("takes the control away when there is nothing to choose any more", async () => {
    render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    keiko.revision = 2;
    vi.mocked(fetch).mockImplementationOnce((input, init) => {
      keiko.offered = false;
      return serve(input, init);
    });
    fireEvent.click(apply());
    await waitFor(() => expect(screen.queryByTestId(PANEL)).toBeNull());
  });

  it("shows nothing of one project in another", async () => {
    const { container, rerender } = render(panel());
    await screen.findByTestId(PANEL);
    fireEvent.click(standalone());
    rerender(panel({ repositoryPath: "/work/other" }));
    expect(container).toBeEmptyDOMElement();
    rerender(panel());
    await screen.findByTestId(PANEL);
    expect(sandbox()).toBeChecked();
  });

  it("drops the answer of a project that is no longer shown", async () => {
    let answer = (): void => undefined;
    keiko.hold = new Promise((resolve) => {
      answer = resolve;
    });
    const { container, rerender } = render(panel());
    expect(fetch).toHaveBeenCalledOnce();
    const requests = vi.mocked(fetch).mock.calls.length;
    rerender(<p>other</p>);
    await act(async () => {
      answer();
    });
    expect(container).toHaveTextContent("other");
    expect(vi.mocked(fetch).mock.calls).toHaveLength(requests);
    expect(reportClientDiagnostic).not.toHaveBeenCalled();
  });

  it.each([
    ["one way only", { offered: false }],
    ["a folder that is no project yet", { known: false }],
  ])("shows nothing for %s", async (_name, state) => {
    Object.assign(keiko, state);
    const container = document.body.appendChild(document.createElement("div"));
    await act(async () => {
      render(panel({ windowsSandboxDeclined: true }), { container });
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(container).toBeEmptyDOMElement();
    expect(reportClientDiagnostic).not.toHaveBeenCalled();
  });

  const valid = { offered: true, repositoryId: "repo-1", choice: "sandbox", revision: 0 };
  it.each([
    null,
    {},
    { offered: "yes" },
    { ...valid, repositoryId: undefined },
    { ...valid, choice: "none" },
    { ...valid, revision: 0.5 },
  ])("keeps the choice hidden and records the malformed answer %j", async (body) => {
    vi.mocked(fetch).mockImplementationOnce(() => Promise.resolve(json(200, body)));
    const { container } = render(panel());
    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalledOnce());
    expect(container).toBeEmptyDOMElement();
  });

  it("waits for a confirmed offer on a later visit after the first read fails", async () => {
    vi.mocked(fetch).mockRejectedValueOnce(new TypeError("offline"));
    const { container, unmount } = render(panel());
    await waitFor(() => expect(reportClientDiagnostic).toHaveBeenCalledOnce());
    expect(container).toBeEmptyDOMElement();
    expect(keiko.puts).toEqual([]);

    unmount();
    render(panel());
    expect(await screen.findByTestId(PANEL)).toBeVisible();
    expect(sandbox()).toBeChecked();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("offers a calm retry after a recorded decline while the choice is unread", async () => {
    keiko.failing = true;
    render(panel({ windowsSandboxDeclined: true }));
    const hint = await screen.findByRole("region", {
      name: "Keiko couldn’t read how this project runs on Windows",
    });
    expect(hint).toHaveAttribute("data-tone", "hint");
    expect(screen.queryByTestId(PANEL)).toBeNull();
    const again = within(hint).getByRole("button", { name: "Try again" });
    again.focus();
    fireEvent.click(again);
    expect(again).toHaveAttribute("aria-disabled", "true");
    await waitFor(() => expect(again).toHaveAttribute("aria-disabled", "false"));
    expect(again).toHaveFocus();

    keiko.failing = false;
    fireEvent.click(again);
    expect(await screen.findByTestId(PANEL)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("speaks German", async () => {
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");
    render(<I18nProvider>{panel()}</I18nProvider>);
    const shown = await screen.findByTestId(PANEL);
    expect(within(shown).getByRole("group", { name: "Schutz unter Windows" })).toBeVisible();
    expect(within(shown).getByRole("radio", { name: "In Keikos Sandbox" })).toBeChecked();
    expect(
      within(shown).getByRole("button", { name: "Für dieses Projekt übernehmen" }),
    ).toBeVisible();
  });
});

describe("the way from a run's notice", () => {
  function Opener(): React.JSX.Element {
    const open = useOpenProtectionChoice();
    return <button onClick={open}>notice</button>;
  }

  it("pulls nobody out of another control when the choice arrives late", async () => {
    const link = {
      openForChoice: { current: null },
      choiceWanted: { current: true },
      focusChoice: { current: null },
    };
    render(
      <WorkbenchInformationContext.Provider value={link}>
        <Opener />
        {panel()}
      </WorkbenchInformationContext.Provider>,
    );
    const other = screen.getByRole("button", { name: "notice" });
    other.focus();
    await screen.findByTestId(PANEL);
    expect(other).toHaveFocus();
    expect(link.choiceWanted.current).toBe(false);
  });

  it("marks the option again while the panel is already open", async () => {
    const link = {
      openForChoice: { current: vi.fn() },
      choiceWanted: { current: false },
      focusChoice: { current: null },
    };
    render(
      <WorkbenchInformationContext.Provider value={link}>
        <Opener />
        {panel()}
      </WorkbenchInformationContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "notice" }));
    expect(link.openForChoice.current).toHaveBeenCalledTimes(1);
    await screen.findByTestId(PANEL);
    expect(sandbox()).not.toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "notice" }));
    expect(link.openForChoice.current).toHaveBeenCalledTimes(1);
    expect(sandbox()).toHaveFocus();
  });
});

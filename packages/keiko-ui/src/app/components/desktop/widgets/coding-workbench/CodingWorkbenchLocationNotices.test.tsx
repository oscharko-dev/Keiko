import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  GIT_REPOSITORY_STATE_INVALIDATED_EVENT,
  gitRepositoryStateInvalidationRoots,
} from "../cards/git-repository-state-events";
import { I18nProvider, I18N_STORAGE_KEY, resetLoadedMessageCatalogs } from "@/lib/i18n";
import {
  LocationBindingNotices,
  locationBlockerKey,
  NewTaskPlaceNotice,
  type LocationChoiceProps,
} from "./CodingWorkbenchLocationNotices";
import { translateCodingWorkbench } from "./coding-workbench-i18n";
import type { WorkbenchExecutionLocationState } from "./useWorkbenchExecutionLocation";

function state(
  overrides: Partial<WorkbenchExecutionLocationState>,
): WorkbenchExecutionLocationState {
  return {
    ready: false,
    pending: false,
    error: false,
    denied: false,
    unbound: false,
    question: undefined,
    placeOpen: overrides.question !== undefined,
    gitMissing: false,
    requestFreshWorktree: vi.fn(),
    retry: vi.fn(),
    retrySelection: overrides.retry ?? vi.fn(),
    requestSelection: vi.fn(),
    ...overrides,
  };
}

function Notices(
  props: Pick<LocationChoiceProps, "locationState"> & Partial<LocationChoiceProps>,
): ReactNode {
  return (
    <LocationBindingNotices
      repositoryRoot="/repo"
      offeredLocations={undefined}
      onSelectLocation={vi.fn()}
      {...props}
    />
  );
}

const PREPARING = "Preparing the selected checkout…";
const FAILED = "The selected checkout could not be opened. Choose a branch in Git, then try again.";

describe("LocationBindingNotices", () => {
  it("shows nothing for a ready location", () => {
    const { container } = render(<Notices locationState={state({ ready: true })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("keeps the dock quiet during the first checkout read", () => {
    const { container } = render(<Notices locationState={state({ pending: true })} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("shows the error and Retry alone while a reload runs (#4349 Firefox reflow)", () => {
    const retry = vi.fn();
    render(<Notices locationState={state({ pending: true, error: true, retry })} />);
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "danger");
    expect(screen.getByRole("alert")).toHaveTextContent(FAILED);
    expect(screen.queryByText(PREPARING)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("shows a guarded selection refusal and offers deliberate Retry during a hold", () => {
    const retry = vi.fn();
    const retrySelection = vi.fn();
    render(
      <Notices
        locationState={state({ error: true, reason: "run-active", retry, retrySelection })}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(/A Coding run is still active/u);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retrySelection).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();
  });

  it("keeps the same notice when the reload ends, so the selector does not move", () => {
    const { container, rerender } = render(
      <Notices locationState={state({ pending: true, error: true })} />,
    );
    const during = container.innerHTML;
    rerender(<Notices locationState={state({ pending: false, error: true })} />);
    expect(container.innerHTML).toBe(during);
  });
});

// Without Git nobody knows whether the folder is a repository: no text may say that it is none.
it.each([
  ["folder", false, /found no Git repository here/u],
  ["folder", true, /^Git is not installed, so there is no worktree/u],
  ["unsupported", false, /cannot work in this folder/u],
  ["unsupported", true, /^Git is not installed\. .*Install Git/u],
] as const)("explains the %s question, Git missing: %s", (question, gitMissing, text) => {
  const locationState = state({ question, gitMissing });
  expect(translateCodingWorkbench("en", locationBlockerKey(locationState))).toMatch(text);
  if (question === "unsupported") return;
  render(<Notices locationState={locationState} />);
  expect(screen.getByText(text)).toBeVisible();
});

it("treats a failed Git command as a failure and retries the read", () => {
  const retrySelection = vi.fn();
  const locationState = state({ error: true, reason: "git-error", retrySelection });
  const read = vi.fn((event: Event) => gitRepositoryStateInvalidationRoots(event));
  window.addEventListener(GIT_REPOSITORY_STATE_INVALIDATED_EVENT, read, { once: true });
  render(<Notices locationState={locationState} />);
  const alert = screen.getByRole("alert");
  expect(alert).toHaveAttribute("data-tone", "danger");
  expect(alert).toHaveTextContent("The Git command to read branches failed.");
  expect(translateCodingWorkbench("de", locationBlockerKey(locationState))).toMatch(
    /Git-Befehl.*fehlgeschlagen/u,
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(read).toHaveReturnedWith(["/repo"]);
  expect(retrySelection).toHaveBeenCalledOnce();
});

it("falls back to location recovery without a repository to invalidate", () => {
  const retrySelection = vi.fn();
  render(
    <Notices
      repositoryRoot={null}
      locationState={state({ error: true, reason: "git-error", retrySelection })}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(retrySelection).toHaveBeenCalledOnce();
});

// #4404: a closed server code with one plain cause replaces the generic sentence and its guess.
describe("a checkout failure the server named", () => {
  it.each([
    [
      "git-unreadable",
      "Git could not open this checkout. Check that Git is installed and that you chose the repository's top folder, then try again.",
    ],
    [
      "unregistered",
      "Keiko no longer finds this folder among the added folders. Add it again, then try again.",
    ],
    ["unbound", "Reconnect this repository in Git, then choose Retry."],
    [
      "run-active",
      "A Coding run is still active, in this or in another repository. Open that run in the Coding Workbench and choose “Stop run”, then choose Retry.",
    ],
  ] as const)("says the %s cause with Retry and without the branch guess", (reason, text) => {
    render(<Notices locationState={state({ error: true, reason })} />);
    expect(screen.getByRole("alert")).toHaveTextContent(text);
    // Something the person can settle is information, never the red of a failure.
    expect(screen.getByRole("alert")).toHaveAttribute("data-tone", "info");
    expect(screen.queryByText(/Choose a branch in Git/u)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(locationBlockerKey({ ...state({ error: true }), reason })).not.toBe(
      "codingWorkbench.repository.locationError",
    );
  });
});

// #4371: a refused folder is explained once (by the selector's own help, with its way out); the
// notice neither repeats it nor adds the generic sentence that guesses a different cause.
describe("a checkout refused by the server", () => {
  it("adds no second sentence beside the selector's own explanation", () => {
    const { container } = render(<Notices locationState={state({ error: true, denied: true })} />);
    expect(container).toBeEmptyDOMElement();
    expect(screen.queryByText(/Choose a branch in Git/u)).not.toBeInTheDocument();
  });

  it("leaves a repository of another account to the selector's own explanation", () => {
    const reason = "unsafe-repository";
    const { container } = render(<Notices locationState={state({ error: true, reason })} />);
    expect(container).toBeEmptyDOMElement();
    expect(locationBlockerKey(state({ error: true, reason }))).toBe(
      "codingWorkbench.repository.locationUnsafe",
    );
  });

  it("names the one cause the start blocker reports", () => {
    expect(locationBlockerKey(state({ error: true, denied: true }))).toBe(
      "codingWorkbench.repository.deniedBlocker",
    );
    expect(locationBlockerKey(state({ error: true, denied: false }))).toBe(
      "codingWorkbench.repository.locationError",
    );
    expect(locationBlockerKey(state({ error: false, denied: false }))).toBe(
      "codingWorkbench.repository.locationBinding",
    );
  });
});

// #4931: the worktree the window worked in is gone. The person chooses where the next run works;
// the level is "blocked until you act" (design-system/messages.html#mapping), never a failure.
describe("a worktree that is gone", () => {
  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
    resetLoadedMessageCatalogs();
  });

  it("offers a new worktree and the person's own folder, and starts neither by itself", () => {
    const onSelectLocation = vi.fn();
    const locationState = state({ question: "lost" });
    render(<Notices locationState={locationState} onSelectLocation={onSelectLocation} />);
    const notice = screen.getByTestId("coding-worktree-lost");
    expect(notice).toHaveAttribute("data-tone", "warn");
    expect(notice).toHaveTextContent("This worktree is no longer available");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(locationState.requestFreshWorktree).not.toHaveBeenCalled();
    expect(locationState.requestSelection).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "New worktree" }));
    expect(locationState.requestFreshWorktree).toHaveBeenCalledOnce();
    expect(onSelectLocation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Work in Local" }));
    expect(locationState.requestSelection).toHaveBeenCalledExactlyOnceWith({
      kind: "location",
      root: "/repo",
      location: "local",
    });
    expect(onSelectLocation).toHaveBeenCalledExactlyOnceWith("local");
  });

  it("does not offer the own folder where the server does not offer it", () => {
    const locationState = state({ question: "lost-worktree-only" });
    render(<Notices locationState={locationState} offeredLocations={["worktree"]} />);
    expect(screen.getByRole("button", { name: "New worktree" })).toBeInTheDocument();
    expect(screen.getByTestId("coding-worktree-lost")).not.toHaveTextContent("Local");
    expect(locationBlockerKey(locationState)).toBe(
      "codingWorkbench.repository.worktreeLostBodyWorktreeOnly",
    );
    expect(screen.queryByRole("button", { name: "Work in Local" })).not.toBeInTheDocument();
  });

  it("says the same in German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <Notices locationState={state({ question: "lost" })} />
      </I18nProvider>,
    );
    expect(await screen.findByText("Dieser Worktree ist nicht mehr verfügbar")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Neuer Worktree" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Lokal arbeiten" })).toBeInTheDocument();
  });

  it("does not claim a lost worktree where it only does not know the place", () => {
    const { container } = render(<Notices locationState={state({ question: "unknown" })} />);
    expect(screen.getByTestId("coding-worktree-lost")).toHaveAttribute("data-tone", "warn");
    expect(container).toHaveTextContent("Where should the next run work?");
    expect(container).not.toHaveTextContent("no longer");
    expect(screen.getByRole("button", { name: "New worktree" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Work in Local" })).toBeInTheDocument();
  });

  it("offers an ordinary folder itself and no worktree", () => {
    const locationState = state({ question: "folder" });
    render(<Notices locationState={locationState} />);
    expect(screen.getByTestId("coding-worktree-lost")).toHaveTextContent(
      "Work directly in this folder?",
    );
    expect(screen.getAllByRole("button")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Work in Local" }));
    expect(locationState.requestSelection).toHaveBeenCalledOnce();
  });

  it("asks nothing in a folder where no run can work, and names that as the reason", () => {
    const locationState = state({ question: "unsupported" });
    const { container } = render(
      <Notices locationState={locationState} offeredLocations={["worktree"]} />,
    );
    expect(container).toBeEmptyDOMElement();
    expect(locationBlockerKey(locationState)).toBe(
      "codingWorkbench.repository.folderModeUnsupported",
    );
  });

  it("names it as the reason the start waits", () => {
    expect(locationBlockerKey(state({ question: "lost" }))).toBe(
      "codingWorkbench.repository.worktreeLostBody",
    );
  });
});

describe("NewTaskPlaceNotice", () => {
  it("offers only the previous worktree when there is nothing a retry could ask", () => {
    const keepPrevious = vi.fn();
    render(<NewTaskPlaceNotice place={{ busy: undefined, retry: undefined, keepPrevious }} />);

    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Use the previous one" }));
    expect(keepPrevious).toHaveBeenCalledTimes(1);
  });
});

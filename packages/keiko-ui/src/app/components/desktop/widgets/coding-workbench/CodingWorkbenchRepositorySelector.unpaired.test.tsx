import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { notifyCodingAppSessionEstablished } from "@/lib/coding-app-session-client";
import { CodingWorkbenchPairingHold } from "./codingWorkbenchPairingHold";
import { CodingWorkbenchRepositorySelector } from "./CodingWorkbenchRepositorySelector";

const selectableRepositories = vi.hoisted(() => vi.fn());
vi.mock("./codingWorkbenchRepositories", () => ({ selectableRepositories }));

const LOAD_ERROR = /Repositories could not be loaded/u;

function selector(unpaired: boolean): React.ReactElement {
  return (
    <CodingWorkbenchPairingHold unpaired={unpaired}>
      <CodingWorkbenchRepositorySelector
        root={null}
        branch={null}
        location="local"
        locked={false}
        onSelect={vi.fn()}
        onSelectBranch={vi.fn()}
        onSelectLocation={vi.fn()}
        onOpenGit={vi.fn()}
        placement="setup"
      />
    </CodingWorkbenchPairingHold>
  );
}

afterEach(() => {
  vi.clearAllMocks();
});

describe("CodingWorkbenchRepositorySelector without a connected browser", () => {
  it("holds the load failure, then reads the list again once connected", async () => {
    selectableRepositories.mockRejectedValue(new Error("refused"));
    const view = render(selector(true));
    await waitFor(() => expect(selectableRepositories).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(LOAD_ERROR)).toBeNull();

    selectableRepositories.mockResolvedValue([]);
    act(() => notifyCodingAppSessionEstablished());
    view.rerender(selector(false));
    await waitFor(() => expect(selectableRepositories).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(LOAD_ERROR)).toBeNull();
  });

  it("shows the load failure of a connected browser", async () => {
    selectableRepositories.mockRejectedValue(new Error("refused"));
    render(selector(false));
    expect(await screen.findByText(LOAD_ERROR)).toBeVisible();
  });
});

// #4821 — the central embedding-model change in the Knowledge Pods hub: confirmation first, then a
// choice per pod or for all; nothing starts without that choice; deleting needs its own
// acknowledgement; a running change shows each pod's state in words and can be stopped.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmbeddingMigrationStatusResponse } from "@oscharko-dev/keiko-contracts";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import {
  cancelEmbeddingMigration,
  fetchEmbeddingMigration,
  startEmbeddingMigration,
} from "@/lib/local-knowledge-api";
import { EmbeddingMigrationPanel } from "./embedding-migration-panel";

vi.mock("@/lib/local-knowledge-api", () => ({
  fetchEmbeddingMigration: vi.fn(),
  startEmbeddingMigration: vi.fn(),
  cancelEmbeddingMigration: vi.fn(),
}));

const fetchMock = vi.mocked(fetchEmbeddingMigration);
const startMock = vi.mocked(startEmbeddingMigration);
const cancelMock = vi.mocked(cancelEmbeddingMigration);

const TARGET = "qwen3-embedding-8b";

const NEEDED: EmbeddingMigrationStatusResponse = {
  active: { modelId: "old-embed" },
  activeConfigured: true,
  target: { modelId: "qwen3-embedding-8b" },
  needed: true,
  running: false,
  pods: [
    { capsuleId: "cap-a", displayName: "Alpha", documentCount: 3, chunkCount: 9 },
    { capsuleId: "cap-b", displayName: "Beta", documentCount: 2, chunkCount: 4 },
  ],
};

const RUNNING: EmbeddingMigrationStatusResponse = {
  ...NEEDED,
  running: true,
  pods: [
    { ...NEEDED.pods[0]!, choice: "reindex", state: "reindexing", embeddedCount: 4 },
    { ...NEEDED.pods[1]!, choice: "leave", state: "pending" },
  ],
};

beforeEach(() => {
  fetchMock.mockReset();
  startMock.mockReset();
  cancelMock.mockReset();
});

afterEach(() => {
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

async function openDialog(): Promise<ReturnType<typeof userEvent.setup>> {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: "Choose what happens to each pod" }));
  return user;
}

describe("EmbeddingMigrationPanel", () => {
  it("shows nothing while the configured model is the active one", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, pods: [] });
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });

  it("explains the change and confirms with counts before anything happens; Cancel changes nothing", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/changed from old-embed to qwen3-embedding-8b/)).toBeVisible();

    const user = await openDialog();
    const dialog = screen.getByRole("dialog", { name: "Change the search model?" });
    expect(within(dialog).getByText("Knowledge Pods affected: 2. Documents: 5.")).toBeVisible();
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveAttribute("data-variant", "ghost");
    const continueButton = within(dialog).getByRole("button", { name: "Continue" });
    expect(continueButton).toHaveAttribute("data-variant", "primary");
    await waitFor(() => expect(cancel).toHaveFocus());
    await user.tab({ shift: true });
    expect(continueButton).toHaveFocus();
    await user.keyboard("{Escape}");

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
  });

  it("starts only once every pod has a choice, and sends the choice for all pods", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockResolvedValue(RUNNING);
    const onPodsChanged = vi.fn();
    render(<EmbeddingMigrationPanel onPodsChanged={onPodsChanged} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const start = screen.getByRole("button", { name: "Start processing" });
    expect(start).toBeDisabled();
    expect(start).toHaveAttribute("data-variant", "primary");
    expect(start).toHaveAccessibleDescription(
      "Choose an option for every pod to continue. Still open: 2.",
    );

    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    await user.click(start);

    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(TARGET, [
        { capsuleId: "cap-a", choice: "reindex" },
        { capsuleId: "cap-b", choice: "reindex" },
      ]),
    );
    expect(onPodsChanged).toHaveBeenCalled();
  });

  it("requires an explicit acknowledgement before pods are deleted", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    await user.click(within(alpha).getByRole("radio", { name: "Delete" }));
    await user.click(within(beta).getByRole("radio", { name: "Leave as is" }));

    expect(
      screen.getByText(
        "Pods to delete: Alpha. They are deleted as soon as you start, and stopping does not bring them back.",
      ),
    ).toBeVisible();
    const start = screen.getByRole("button", { name: "Start and delete pods (1)" });
    expect(start).toBeDisabled();
    expect(start).toHaveAccessibleDescription("Confirm the deletion to continue.");
    await user.click(
      screen.getByRole("checkbox", {
        name: "Permanently delete these pods and the data Keiko prepared for searching",
      }),
    );
    await user.click(start);

    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(TARGET, [
        { capsuleId: "cap-a", choice: "delete" },
        { capsuleId: "cap-b", choice: "leave" },
      ]),
    );
  });

  // CodeRabbit on #4888: after a refused start, a refreshed status that names another model kept
  // the earlier choices and the deletion acknowledgement for a change nobody confirmed.
  it("asks for confirmation again, with no choice kept, when the model changes while the dialog is open", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(
      new Error("The search model changed since you chose. Review the change again."),
    );
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Delete" }));
    await user.click(
      screen.getByRole("checkbox", {
        name: "Permanently delete these pods and the data Keiko prepared for searching",
      }),
    );
    fetchMock.mockResolvedValue({ ...NEEDED, target: { modelId: "other-embed" } });
    await user.click(screen.getByRole("button", { name: "Start and delete pods (2)" }));

    expect(await screen.findByRole("dialog", { name: "Change the search model?" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.queryByRole("checkbox", { name: /delete these pods/iu })).toBeNull();
    expect(screen.getByRole("button", { name: "Start processing" })).toBeDisabled();
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledWith(TARGET, expect.any(Array));
  });

  it("shows the server's refusal inside the dialog", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new Error("A search model change is already running."));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("already running");
  });

  it("shows each pod's state in words while the change runs, and can stop it", async () => {
    fetchMock.mockResolvedValue(RUNNING);
    cancelMock.mockResolvedValue(NEEDED);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);

    expect(await screen.findByText("Processing: 4 of 9 passages")).toBeVisible();
    expect(screen.getByText("Left as is: needs processing before it can answer")).toBeVisible();
    expect(screen.getByText(/pods processed with old-embed keep answering with it/)).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Stop processing" }));
    await waitFor(() => expect(cancelMock).toHaveBeenCalledTimes(1));
  });

  it("keeps polling after a failed status request and reloads the pods once the run settles", async () => {
    fetchMock
      .mockResolvedValueOnce(RUNNING)
      .mockRejectedValueOnce(new Error("network blip"))
      .mockResolvedValue({ ...NEEDED, needed: false, pods: [] });
    const onPodsChanged = vi.fn();
    render(<EmbeddingMigrationPanel onPodsChanged={onPodsChanged} />);

    await waitFor(() => expect(onPodsChanged).toHaveBeenCalled(), { timeout: 8_000 });
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
  }, 10_000);

  it("refreshes the pod list when the dialog opens and after a refused start", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(
      new Error("Choose whether to process again, delete or leave each Knowledge Pod as it is."),
    );
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await screen.findByRole("button", { name: "Choose what happens to each pod" });
    const before = fetchMock.mock.calls.length;
    const user = await openDialog();
    await waitFor(() => expect(fetchMock.mock.calls).toHaveLength(before + 1));
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    await screen.findByRole("alert");
    await waitFor(() => expect(fetchMock.mock.calls).toHaveLength(before + 2));
  });

  it("asks again for the acknowledgement when a different pod is chosen for deletion", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    await user.click(within(alpha).getByRole("radio", { name: "Delete" }));
    await user.click(within(beta).getByRole("radio", { name: "Leave as is" }));
    const ack = screen.getByRole("checkbox", {
      name: "Permanently delete these pods and the data Keiko prepared for searching",
    });
    await user.click(ack);
    expect(screen.getByRole("button", { name: "Start and delete pods (1)" })).toBeEnabled();

    await user.click(within(alpha).getByRole("radio", { name: "Leave as is" }));
    await user.click(within(beta).getByRole("radio", { name: "Delete" }));

    expect(
      screen.getByText(
        "Pods to delete: Beta. They are deleted as soon as you start, and stopping does not bring them back.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("checkbox", {
        name: "Permanently delete these pods and the data Keiko prepared for searching",
      }),
    ).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Start and delete pods (1)" })).toBeDisabled();
  });

  it("cannot be dismissed while the start is in flight, and moves focus to each step's title", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockReturnValue(new Promise(() => undefined));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(
      screen.getByRole("heading", { name: "What should happen to each Knowledge Pod?" }),
    ).toHaveFocus();
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("names a pod that failed after the run settled", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "failed", errorCode: "incomplete" },
        { ...NEEDED.pods[1]!, choice: "reindex", state: "ready" },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText("Failed: some passages could not be processed")).toBeVisible();
  });

  it("offers a retry after a pod failed, keeping every earlier choice", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "failed", errorCode: "other" },
        { ...NEEDED.pods[1]!, choice: "leave", state: "pending" },
      ],
    });
    startMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/failed for 1 of 2 Knowledge Pods/)).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Knowledge Pods that still need processing: 1.",
    );

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    expect(within(alpha).getByRole("radio", { name: "Process again" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(TARGET, [
        { capsuleId: "cap-a", choice: "reindex" },
        { capsuleId: "cap-b", choice: "leave" },
      ]),
    );
  });

  it("names pods indexed with another model and re-indexes them with one click on Start", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: "qwen3-embedding-8b" },
      needed: false,
      pods: [NEEDED.pods[0]!, { ...NEEDED.pods[1]!, reindexRequired: true }],
    });
    startMock.mockResolvedValue({ ...RUNNING, needed: false });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/can answer again once they are processed/)).toHaveTextContent(
      "Beta",
    );

    const user = userEvent.setup();
    expect(screen.getByText(/used a different search model/)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Process these pods again" }));
    expect(screen.queryByRole("group", { name: "Alpha · 3 documents" })).toBeNull();
    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    expect(within(beta).queryByRole("radio", { name: "Leave as is" })).toBeNull();
    // Re-index is preselected, delete is not: Start needs no further choice.
    expect(within(beta).getByRole("radio", { name: "Process again" })).toBeChecked();
    expect(within(beta).getByRole("radio", { name: "Delete" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(TARGET, [
        { capsuleId: "cap-a", choice: "leave" },
        { capsuleId: "cap-b", choice: "reindex" },
      ]),
    );
  });

  it("never shows a pod that keeps answering as unavailable while a repair runs", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: TARGET },
      needed: false,
      running: true,
      pods: [
        { ...NEEDED.pods[0]!, choice: "leave", state: "pending" },
        { ...NEEDED.pods[1]!, reindexRequired: true, choice: "reindex", state: "reindexing" },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);

    const current = await screen.findByText(`Already on ${TARGET}: keeps answering`);
    expect(current).toBeVisible();
    expect(current.closest("li")).toHaveAttribute("data-tone", "neutral");
    expect(screen.queryByText("Left as is: needs processing before it can answer")).toBeNull();
  });

  it("offers a retry when re-indexing a pod left behind failed", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: "qwen3-embedding-8b" },
      needed: false,
      pods: [
        NEEDED.pods[0]!,
        {
          ...NEEDED.pods[1]!,
          reindexRequired: true,
          choice: "reindex",
          state: "failed",
          errorCode: "other",
        },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/failed for 1 of these Knowledge Pods/)).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Retry" }));
    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    expect(within(beta).getByRole("radio", { name: "Process again" })).toBeChecked();
  });

  it("says in words when stopping failed and gives the button back", async () => {
    fetchMock.mockResolvedValue(RUNNING);
    cancelMock.mockRejectedValue(new Error("offline"));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const stop = await screen.findByRole("button", { name: "Stop processing" });
    expect(screen.getByText(/Pods you chose to delete are already deleted/)).toBeVisible();

    await userEvent.setup().click(stop);

    expect(await screen.findByRole("alert")).toHaveTextContent("could not be stopped");
    expect(screen.getByRole("button", { name: "Stop processing" })).toBeEnabled();
  });

  it("never lets a status read that began before a start overwrite the started run", async () => {
    let answerFirstRead: (value: EmbeddingMigrationStatusResponse) => void = () => undefined;
    fetchMock
      .mockResolvedValueOnce(NEEDED)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          answerFirstRead = resolve;
        }),
      )
      .mockResolvedValue(RUNNING);
    startMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    expect(await screen.findByRole("button", { name: "Stop processing" })).toBeVisible();

    answerFirstRead(NEEDED);

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Stop processing" })).toBeVisible();
  });

  it("says plainly when the old model is gone and the pods cannot answer", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, activeConfigured: false });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/which is no longer configured/)).toBeVisible();
  });

  it("speaks German when the interface does", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    fetchMock.mockResolvedValue(NEEDED);
    render(
      <I18nProvider>
        <EmbeddingMigrationPanel onPodsChanged={vi.fn()} />
      </I18nProvider>,
    );
    expect(await screen.findByRole("button", { name: "Für jeden Pod entscheiden" })).toBeVisible();
  });

  it("is accessible as a banner and as a dialog", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await screen.findByRole("button", { name: "Choose what happens to each pod" });
    expect(await axe(container)).toHaveNoViolations();
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(await axe(document.body)).toHaveNoViolations();
  });
});

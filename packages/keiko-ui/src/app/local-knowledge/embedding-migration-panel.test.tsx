// #4821 — the central embedding-model change in the Knowledge Pods hub: confirmation first, then a
// choice per pod or for all; nothing starts without that choice; deleting needs its own
// acknowledgement; a running change shows each pod's state in words and can be stopped.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { SearchModelSettingsContext } from "./search-model-settings-context";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmbeddingMigrationStatusResponse } from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api";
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

const TARGET = { modelId: "qwen3-embedding-8b", revision: "rev-qwen" };
const OTHER = { modelId: "other-embed", revision: "rev-other" };

const NEEDED: EmbeddingMigrationStatusResponse = {
  active: { modelId: "old-embed" },
  activeConfigured: true,
  target: TARGET,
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
  run: { id: "run-1", target: { modelId: TARGET.modelId } },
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
    expect(within(dialog).getByText("2 Knowledge Pods · 5 documents")).toBeVisible();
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

  it("explains an empty group only after different choices have been made", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    const first = screen.getByRole("group", { name: "Alpha · 3 documents" });
    const second = screen.getByRole("group", { name: "Beta · 2 documents" });
    expect(all).not.toHaveAttribute("aria-describedby");
    await user.click(within(first).getByRole("radio", { name: "Leave as is" }));
    expect(all).not.toHaveAttribute("aria-describedby");
    await user.click(within(second).getByRole("radio", { name: "Process again" }));
    expect(all).toHaveAccessibleDescription("The pods have different choices.");
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    expect(all).not.toHaveAttribute("aria-describedby");
  });

  it("counts one document as one in the choice of each pod", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [{ ...NEEDED.pods[0]!, documentCount: 1 }],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    expect(screen.getByText("1 Knowledge Pod · 1 document")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByRole("group", { name: "Alpha · 1 document" })).toBeVisible();
  });

  it("requires an explicit acknowledgement before pods are deleted", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    await user.click(within(alpha).getByRole("radio", { name: "Delete pod" }));
    await user.click(within(beta).getByRole("radio", { name: "Leave as is" }));

    expect(
      screen.getByText(
        "Pods to delete: Alpha (3 documents). They are deleted as soon as you start, and stopping does not bring them back.",
      ),
    ).toBeVisible();
    expect(screen.getByRole("alertdialog")).toBeVisible();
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
    fetchMock.mockResolvedValue({ ...NEEDED, target: OTHER });
    await user.click(screen.getByRole("button", { name: "Start and delete pods (2)" }));

    expect(await screen.findByRole("dialog", { name: "Change the search model?" })).toBeVisible();
    // The dialog starts over because of the refusal, so it says what was refused.
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The search model changed since you chose.",
    );
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.queryByRole("checkbox", { name: /delete these pods/iu })).toBeNull();
    expect(screen.getByRole("button", { name: "Start processing" })).toBeDisabled();
    expect(startMock).toHaveBeenCalledTimes(1);
    expect(startMock).toHaveBeenCalledWith(TARGET, expect.any(Array));
  });

  // FU-1219-22.5: without a refusal nothing else says why the dialog started over.
  const NOTE = "The search model settings changed. Check the change again.";

  async function chooseAndStart(user: ReturnType<typeof userEvent.setup>): Promise<void> {
    await user.click(await screen.findByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));
  }

  it("says why the dialog started over when the model settings changed while it was open", async () => {
    fetchMock.mockResolvedValueOnce(NEEDED).mockResolvedValue({ ...NEEDED, target: OTHER });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await openDialog();

    const dialog = await screen.findByRole("dialog", { name: "Change the search model?" });
    await waitFor(() => expect(dialog).toHaveTextContent(NOTE));
    expect(screen.getByRole("dialog")).toHaveAccessibleDescription(NOTE);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still says why it started over after a refusal about something else, until the next start", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock
      .mockRejectedValueOnce(new Error("A search model change is already running."))
      .mockReturnValue(new Promise(() => undefined));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    fetchMock.mockResolvedValue({ ...NEEDED, target: OTHER });
    await chooseAndStart(user);

    expect(await screen.findByText(NOTE)).toBeVisible();
    await chooseAndStart(user);
    expect(screen.queryByText(NOTE)).toBeNull();
  });

  it("adds no second explanation when a refused start already says why", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock
      .mockRejectedValueOnce(new ApiError("MIGRATION_TARGET_CHANGED", "changed", 409))
      .mockReturnValue(new Promise(() => undefined));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    fetchMock.mockResolvedValue({ ...NEEDED, target: OTHER });
    await chooseAndStart(user);

    expect(await screen.findByRole("alert")).toHaveTextContent("The search model changed");
    await screen.findByRole("button", { name: "Continue" });
    expect(screen.queryByText(NOTE)).toBeNull();
    await chooseAndStart(user);
    expect(screen.queryByText(NOTE)).toBeNull();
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

  it("announces progress for the one pod chosen for processing", async () => {
    fetchMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText("Processing: 0 of 1 pod ready.")).toBeInTheDocument();
  });

  it("shows each pod's state in words while the change runs, and can stop it", async () => {
    fetchMock.mockResolvedValueOnce(RUNNING).mockResolvedValue(NEEDED);
    cancelMock.mockResolvedValue(NEEDED);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);

    expect(await screen.findByText("Processing: 4 of 9 passages")).toBeVisible();
    expect(
      screen.getByText("Left as is: answers until the change is complete, then needs processing"),
    ).toBeVisible();
    expect(screen.queryByText("Left as is: needs processing before it can answer")).toBeNull();
    expect(screen.getByText(/pods processed with old-embed keep answering with it/)).toBeVisible();
    await userEvent.setup().click(screen.getByRole("button", { name: "Stop processing" }));
    await waitFor(() => expect(cancelMock).toHaveBeenCalledExactlyOnceWith("run-1"));
    await waitFor(() => expect(screen.queryByText("Processing: 4 of 9 passages")).toBeNull());
    expect(screen.queryByText("Stopped")).toBeNull();
    expect(screen.queryByRole("button", { name: "Stop processing" })).toBeNull();
  });

  it("suspends running polls while hidden and catches up once on return", async () => {
    fetchMock.mockResolvedValue(RUNNING);
    const visibility = vi.spyOn(document, "visibilityState", "get");
    vi.useFakeTimers();
    try {
      render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(screen.getByText("Processing: 4 of 9 passages")).toBeVisible();
      visibility.mockReturnValue("hidden");
      fireEvent(document, new Event("visibilitychange"));
      await act(() => vi.advanceTimersByTimeAsync(6_000));
      expect(fetchMock).toHaveBeenCalledTimes(1);
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(2_000));
      expect(fetchMock).toHaveBeenCalledTimes(3);
    } finally {
      visibility.mockRestore();
      vi.useRealTimers();
    }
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
    await user.click(within(alpha).getByRole("radio", { name: "Delete pod" }));
    await user.click(within(beta).getByRole("radio", { name: "Leave as is" }));
    const ack = screen.getByRole("checkbox", {
      name: "Permanently delete these pods and the data Keiko prepared for searching",
    });
    await user.click(ack);
    expect(screen.getByRole("button", { name: "Start and delete pods (1)" })).toBeEnabled();

    await user.click(within(alpha).getByRole("radio", { name: "Leave as is" }));
    await user.click(within(beta).getByRole("radio", { name: "Delete pod" }));

    expect(
      screen.getByText(
        "Pods to delete: Beta (2 documents). They are deleted as soon as you start, and stopping does not bring them back.",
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

  it("keeps the third-model notice while processing beside a pod already on target", async () => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      pods: [
        { ...RUNNING.pods[0]!, onTargetModel: true, reindexRequired: true, state: "ready" },
        { ...RUNNING.pods[1]!, reindexRequired: true },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/Pods left on an earlier search model/u)).toBeVisible();
  });

  it("explains why pods left on a third model cannot answer before the change starts", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [NEEDED.pods[0]!, { ...NEEDED.pods[1]!, reindexRequired: true }],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(
        /Pods left on an earlier search model cannot answer during this change[.]/u,
      ),
    ).toBeVisible();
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
    expect(within(beta).getByRole("radio", { name: "Delete pod" })).not.toBeChecked();
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(TARGET, [
        { capsuleId: "cap-a", choice: "leave" },
        { capsuleId: "cap-b", choice: "reindex" },
      ]),
    );
  });

  it.each([
    ["its model is no longer configured", { activeConfigured: false }, {}],
    ["an earlier change already left it behind", {}, { reindexRequired: true }],
  ])("says that a pod left as is cannot answer when %s", async (_why, status, pod) => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      ...status,
      pods: [RUNNING.pods[0]!, { ...RUNNING.pods[1]!, ...pod }],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText("Left as is: needs processing before it can answer"),
    ).toBeVisible();
  });

  it("names missing stored text as the reason, with the step that helps", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [
        {
          ...NEEDED.pods[0]!,
          choice: "reindex",
          state: "failed",
          errorCode: "chunk-text-unavailable",
        },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(/^Failed: part of its stored text is missing\. .*Full rebuild/),
    ).toBeVisible();
  });

  it("names the way out when the earlier model is gone and stored text is missing", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      activeConfigured: false,
      pods: [
        {
          ...NEEDED.pods[0]!,
          choice: "reindex",
          state: "failed",
          errorCode: "chunk-text-unavailable",
        },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(/^Failed: .*Retry and leave this pod as is\. Then .*Full rebuild/),
    ).toBeVisible();
  });

  it("claims no answers from an empty pod that was left as it is", async () => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      pods: [RUNNING.pods[0]!, { ...RUNNING.pods[1]!, documentCount: 0, chunkCount: 0 }],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText("Left as is: needs processing before it can answer"),
    ).toBeVisible();
  });

  it("names the run's model, and claims no answers, once the search model was removed", async () => {
    const { target: _target, ...unconfigured } = NEEDED;
    fetchMock.mockResolvedValue({
      ...unconfigured,
      active: { modelId: TARGET.modelId },
      activeConfigured: false,
      needed: false,
      run: { id: "run-1", target: { modelId: TARGET.modelId } },
      pods: [
        { ...NEEDED.pods[0]!, choice: "leave", state: "pending" },
        { ...NEEDED.pods[1]!, reindexRequired: true, choice: "reindex", state: "failed" },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(`Already on ${TARGET.modelId}`)).toBeVisible();
    expect(screen.queryByText(/keeps answering/)).toBeNull();
  });

  // While the model of this window's own start is checked, the server reports a running change.
  it("keeps the dialog of its own start open and shows the refusal in it", async () => {
    let refuse: (cause: Error) => void = () => undefined;
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockReturnValue(
      new Promise((_resolve, reject) => {
        refuse = reject;
      }),
    );
    const { rerender } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    fetchMock.mockResolvedValue(RUNNING);
    const before = fetchMock.mock.calls.length;
    rerender(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} overviewRevision={1} />);
    await waitFor(() => expect(fetchMock.mock.calls.length).toBeGreaterThan(before));
    expect(
      await screen.findByRole("button", { name: "Stop processing", hidden: true }),
    ).toBeTruthy();
    expect(screen.getByRole("dialog")).toBeVisible();

    // The next status read fails, too: the last one still says running.
    fetchMock.mockRejectedValueOnce(new Error("offline"));
    fetchMock.mockResolvedValue(NEEDED);
    refuse(new Error("The search model did not answer."));
    expect(
      await screen.findByText(/could not be checked|may be out of date/iu),
    ).toBeInTheDocument();
    expect(await within(screen.getByRole("dialog")).findByRole("alert")).toHaveTextContent(
      "The search model did not answer.",
    );
  });

  it("does not come back with an old refusal after another window's change ended", async () => {
    const onPodsChanged = vi.fn();
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new Error("A search model change is already running."));
    const { rerender } = render(<EmbeddingMigrationPanel onPodsChanged={onPodsChanged} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    fetchMock.mockResolvedValue(RUNNING);
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    expect(await screen.findByRole("button", { name: "Stop processing" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();

    fetchMock.mockResolvedValue({
      ...RUNNING,
      running: false,
      pods: [{ ...RUNNING.pods[0]!, state: "failed", errorCode: "other" }, RUNNING.pods[1]!],
    });
    rerender(<EmbeddingMigrationPanel onPodsChanged={onPodsChanged} overviewRevision={1} />);
    expect(await screen.findByRole("button", { name: "Retry" })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByText(/already running/)).toBeNull();
  });

  it("never shows a pod that keeps answering as unavailable while a repair runs", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: TARGET.modelId },
      needed: false,
      running: true,
      pods: [
        { ...NEEDED.pods[0]!, choice: "leave", state: "pending" },
        { ...NEEDED.pods[1]!, reindexRequired: true, choice: "reindex", state: "reindexing" },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);

    const current = await screen.findByText(`Already on ${TARGET.modelId}: keeps answering`);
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
    expect(screen.getByText(/Stopping does not bring deleted pods back/)).toBeVisible();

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

  it("names the running change's own model while the configuration already names another", async () => {
    fetchMock.mockResolvedValue({ ...RUNNING, target: OTHER });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);

    expect(
      await screen.findByText(/Processing Knowledge Pods again with qwen3-embedding-8b/),
    ).toBeVisible();
    expect(screen.queryByText(/other-embed/)).toBeNull();
  });

  it("asks to confirm again, not to retry, when the failed change had another target", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      target: OTHER,
      run: { id: "run-1", target: { modelId: TARGET.modelId } },
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "failed", errorCode: "other" },
        { ...NEEDED.pods[1]!, choice: "leave", state: "pending" },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/Processing with qwen3-embedding-8b failed/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();

    await openDialog();

    const dialog = screen.getByRole("dialog", { name: "Change the search model?" });
    expect(within(dialog).getByText(/ready pods answer with other-embed/)).toBeVisible();
  });

  it("asks again when the same model name moved to another connection", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new Error("The search model changed since you chose."));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    fetchMock.mockResolvedValue({ ...NEEDED, target: { ...TARGET, revision: "rev-moved" } });
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    expect(await screen.findByRole("dialog", { name: "Change the search model?" })).toBeVisible();
  });

  // #4885: a "leave" stored by the change was sent again by the repair, which does not offer it.
  it("does not reuse a stored leave for a pod a repair names", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: TARGET.modelId },
      needed: false,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "ready" },
        { ...NEEDED.pods[1]!, reindexRequired: true, choice: "leave", state: "pending" },
      ],
    });
    startMock.mockResolvedValue({ ...RUNNING, needed: false });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Process these pods again" }));
    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    expect(within(beta).getByRole("radio", { name: "Process again" })).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    await waitFor(() =>
      expect(startMock).toHaveBeenCalledWith(TARGET, [
        { capsuleId: "cap-a", choice: "leave" },
        { capsuleId: "cap-b", choice: "reindex" },
      ]),
    );
  });

  // #4885: the choices of the change dialog survived into the repair that replaced it.
  it("starts over when a change turns into a repair while the dialog is open", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValueOnce(new Error("The change completed elsewhere."));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    await user.click(within(alpha).getByRole("radio", { name: "Process again" }));
    await user.click(within(beta).getByRole("radio", { name: "Leave as is" }));
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: TARGET.modelId },
      needed: false,
      pods: [NEEDED.pods[0]!, { ...NEEDED.pods[1]!, reindexRequired: true }],
    });
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Alpha · 3 documents" })).toBeNull(),
    );

    startMock.mockResolvedValue({ ...RUNNING, needed: false });
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    await waitFor(() =>
      expect(startMock).toHaveBeenLastCalledWith(TARGET, [
        { capsuleId: "cap-a", choice: "leave" },
        { capsuleId: "cap-b", choice: "reindex" },
      ]),
    );
  });

  it("keeps a route to settings after the last configured model disappears", async () => {
    const { target: _target, ...missing } = NEEDED;
    fetchMock.mockResolvedValue({ ...missing, needed: false, activeConfigured: false });
    render(
      <SearchModelSettingsContext.Provider value={vi.fn()}>
        <EmbeddingMigrationPanel onPodsChanged={vi.fn()} />
      </SearchModelSettingsContext.Provider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("old-embed");
    expect(screen.getByRole("button", { name: "Open Settings › Models" })).toBeVisible();
  });

  it("announces a missing active model and opens its settings", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, activeConfigured: false });
    const onOpenModelSettings = vi.fn();
    render(
      <SearchModelSettingsContext.Provider value={onOpenModelSettings}>
        <EmbeddingMigrationPanel onPodsChanged={vi.fn()} />
      </SearchModelSettingsContext.Provider>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("old-embed");
    await userEvent.setup().click(screen.getByRole("button", { name: "Open Settings › Models" }));
    expect(onOpenModelSettings).toHaveBeenCalledOnce();
  });

  it("offers no start while no search model is configured", async () => {
    const { target: _target, ...unconfigured } = NEEDED;
    fetchMock.mockResolvedValue({
      ...unconfigured,
      needed: false,
      pods: [{ ...NEEDED.pods[0]!, reindexRequired: true }],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);

    expect(await screen.findByText(/No search model is configured/)).toBeVisible();
    expect(screen.getByText(/processed again before they can answer: Alpha\.$/)).toBeVisible();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says that a pod already on the new model keeps answering when it is left", async () => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      pods: [
        RUNNING.pods[0]!,
        { ...NEEDED.pods[1]!, choice: "leave", state: "pending", onTargetModel: true },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText("Already on qwen3-embedding-8b: keeps answering")).toBeVisible();
    expect(screen.queryByText("Left as is: needs processing before it can answer")).toBeNull();
  });

  // Questions are asked with the old model until the change is complete: this pod refuses them.
  it("does not promise answers from a pod on the new model before the change is complete", async () => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      pods: [
        RUNNING.pods[0]!,
        {
          ...NEEDED.pods[1]!,
          choice: "leave",
          state: "pending",
          onTargetModel: true,
          reindexRequired: true,
        },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText("Already on qwen3-embedding-8b: answers once the change is complete"),
    ).toBeVisible();
    expect(screen.queryByText(/keeps answering/u)).toBeNull();
  });

  it("says why the change waits while a pod's documents are being processed", async () => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "pending", waitingForProcessing: true },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText("Waiting: documents of this pod are being processed"),
    ).toBeVisible();
  });

  it("shows the current change instead of an error when the seen run is already over", async () => {
    fetchMock.mockResolvedValueOnce(RUNNING).mockResolvedValue({
      ...RUNNING,
      run: { id: "run-2", target: { modelId: TARGET.modelId } },
    });
    cancelMock.mockRejectedValue(
      new ApiError("MIGRATION_RUN_CHANGED", "This search model change is no longer running.", 409),
    );
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Stop processing" }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Stop processing" })).toBeEnabled(),
    );
    expect(screen.queryByRole("alert")).toBeNull();
    cancelMock.mockResolvedValue(NEEDED);
    await user.click(screen.getByRole("button", { name: "Stop processing" }));
    expect(cancelMock).toHaveBeenLastCalledWith("run-2");
  });

  it("says calmly that the first check failed and checks again on request", async () => {
    fetchMock.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(NEEDED);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("Keiko could not check the search model");
    expect(notice).toHaveAttribute("data-tone", "hint");
    expect(screen.queryByRole("alert")).toBeNull();

    await userEvent.setup().click(screen.getByRole("button", { name: "Check again" }));

    expect(
      await screen.findByRole("button", { name: "Choose what happens to each pod" }),
    ).toBeVisible();
    expect(screen.queryByText("Keiko could not check the search model")).toBeNull();
  });

  // An answer the hub got earlier is not the current state once a later check failed.
  it("says beside the change that what it shows may be out of date", async () => {
    fetchMock.mockResolvedValueOnce(NEEDED).mockRejectedValueOnce(new Error("offline"));
    const { rerender } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await screen.findByRole("button", { name: "Choose what happens to each pod" });

    rerender(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} overviewRevision={1} />);
    expect(await screen.findByText(/What is shown below may be out of date/)).toBeVisible();
    expect(screen.getByText(/changed from old-embed to qwen3-embedding-8b/)).toBeVisible();

    fetchMock.mockResolvedValue(NEEDED);
    await userEvent.setup().click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(screen.queryByText(/may be out of date/)).toBeNull());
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

  it("shows a bar with the counted passages under the pod being processed only", async () => {
    fetchMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const bar = await screen.findByRole("progressbar", { name: "Alpha" });
    expect(bar).toHaveAttribute("value", "4");
    expect(bar).toHaveAttribute("max", "9");
    expect(screen.getAllByRole("progressbar")).toHaveLength(1);
  });

  it("says that the new model is checked before anything is processed", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, running: true, starting: true, run: RUNNING.run! });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText("Checking qwen3-embedding-8b before processing starts."),
    ).toBeVisible();
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.getByRole("button", { name: "Stop processing" })).toBeEnabled();
    expect(screen.queryByText(/Stopping keeps/)).toBeNull();
  });

  it("offers to discard a change that is still open though nothing is left to choose", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      needed: false,
      run: { id: "run-7", target: { modelId: TARGET.modelId } },
    });
    cancelMock.mockResolvedValue({ ...NEEDED, needed: false, pods: [] });
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/A change to qwen3-embedding-8b did not finish/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Choose what happens to each pod" })).toBeNull();
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, pods: [] });
    await userEvent.click(screen.getByRole("button", { name: "Discard this change" }));
    expect(cancelMock).toHaveBeenCalledWith("run-7");
    // The banner is gone with the change: the panel says what happened, and the notice closes.
    expect(await screen.findByText("The change was discarded.")).toBeVisible();
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "The change was discarded." })).toHaveFocus();
    });
    expect(screen.queryByRole("button", { name: "Discard this change" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Close notice" }));
    expect(container).toBeEmptyDOMElement();
  });

  it("claims no discard when the change was already over", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      needed: false,
      run: { id: "run-9", target: { modelId: TARGET.modelId } },
    });
    cancelMock.mockRejectedValue(new ApiError("MIGRATION_RUN_CHANGED", "gone", 409));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const discard = await screen.findByRole("button", { name: "Discard this change" });
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, pods: [] });
    await userEvent.click(discard);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Discard this change" })).toBeNull(),
    );
    expect(screen.queryByText("The change was discarded.")).toBeNull();
    expect(screen.getByRole("heading", { name: "This change had already ended." })).toHaveFocus();
  });

  it("says it starts over when the model settings changed since the open change", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      run: { id: "run-8", target: { modelId: TARGET.modelId } },
      keepsWork: false,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "failed", errorCode: "target-changed" },
        NEEDED.pods[1]!,
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/so processing starts over/)).toBeVisible();
    expect(screen.queryByText(/continue where it stopped/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(screen.getByRole("button", { name: "Choose what happens to each pod" })).toBeEnabled();
  });

  it.each([
    ["changed-during-migration", /the pod changed during processing/],
    ["interrupted", /the change was interrupted/],
    ["target-changed", /search model settings changed/],
    ["target-not-configured", /search model settings changed/],
  ])("shows a run ended by %s in amber, not as a failure", async (errorCode, reason) => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "failed", errorCode },
        NEEDED.pods[1]!,
      ],
    });
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const state = await screen.findByText(/^Not finished: /);
    expect(state).toHaveTextContent(reason);
    expect(state.closest("li")).toHaveAttribute("data-tone", "warn");
    expect(container.querySelector("section")).toHaveAttribute("data-tone", "warn");
  });

  it("explains a mismatched staged index without blaming the connection", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [
        {
          ...NEEDED.pods[0]!,
          choice: "reindex",
          state: "failed",
          errorCode: "shadow-identity-mismatch",
        },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(/the new index did not match the selected search model/iu),
    ).toBeVisible();
  });

  it("names an error of Keiko's own instead of blaming the model", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "failed", errorCode: "unexpected" },
        NEEDED.pods[1]!,
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/processing ended with an error in Keiko/)).toBeVisible();
  });

  it("leaves a local-only pod alone in a repair instead of asking to delete it", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: TARGET.modelId },
      needed: false,
      pods: NEEDED.pods.map((pod, index) => ({
        ...pod,
        reindexRequired: true,
        externalEmbeddingsDenied: index === 0,
      })),
    });
    startMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(
        /processed with qwen3-embedding-8b: Beta\. .*keep their content on this computer.*: Alpha\./,
      ),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Process these pods again" }));
    await userEvent.click(screen.getByRole("button", { name: "Start processing" }));
    expect(startMock).toHaveBeenCalledWith(TARGET, [
      { capsuleId: NEEDED.pods[0]!.capsuleId, choice: "leave" },
      { capsuleId: NEEDED.pods[1]!.capsuleId, choice: "reindex" },
    ]);
  });

  it("says which pod could not be deleted after the start", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockResolvedValue({ ...RUNNING, notDeleted: ["Contracts"] });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    expect(
      await screen.findByText("These pods could not be deleted and stay as they are: Contracts."),
    ).toBeVisible();
  });

  it("keeps a refusal readable when it closes the dialog", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new ApiError("MIGRATION_NOT_NEEDED", "not needed", 409));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, pods: [] });
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText(/already in use/)).toBeVisible();
  });

  it("does not offer to process a pod whose content stays on this computer", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [{ ...NEEDED.pods[0]!, externalEmbeddingsDenied: true }, NEEDED.pods[1]!],
    });
    startMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    expect(within(alpha).queryByRole("radio", { name: "Process again" })).toBeNull();
    expect(alpha).toHaveAccessibleDescription(/content on this computer/);
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    expect(screen.getByRole("button", { name: "Start processing" })).toBeDisabled();
    await user.click(within(alpha).getByRole("radio", { name: "Leave as is" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    expect(startMock).toHaveBeenCalledWith(TARGET, [
      { capsuleId: "cap-a", choice: "leave" },
      { capsuleId: "cap-b", choice: "reindex" },
    ]);
  });

  it("says a refused start in the person's language and describes the button with it", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(
      new ApiError("MIGRATION_RUNNING", "A search model change is already running.", 409),
    );
    render(
      <I18nProvider>
        <EmbeddingMigrationPanel onPodsChanged={vi.fn()} />
      </I18nProvider>,
    );
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Für jeden Pod entscheiden" }));
    await user.click(screen.getByRole("button", { name: "Weiter" }));
    const dialog = screen.getByRole("dialog");
    const [all] = within(dialog).getAllByRole("group");
    await user.click(within(all!).getByRole("radio", { name: "Neu einlesen" }));
    const start = within(dialog).getByRole("button", { name: /starten/i });
    await user.click(start);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Ein Wechsel des Suchmodells läuft bereits.",
    );
    expect(start).toHaveAccessibleDescription(/läuft bereits/);
  });

  it("says when the list of pods changed while the choice was open", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    const { rerender } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.queryByText(/list of Knowledge Pods changed/)).toBeNull();
    fetchMock.mockResolvedValue({ ...NEEDED, pods: [NEEDED.pods[0]!] });
    rerender(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} overviewRevision={1} />);
    expect(await screen.findByText(/list of Knowledge Pods changed/)).toBeVisible();
  });

  it("shows a run that was interrupted in amber and says what a retry keeps", async () => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      running: false,
      pods: [{ ...RUNNING.pods[0]!, state: "failed", errorCode: "interrupted" }, RUNNING.pods[1]!],
    });
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(
        "Processing with qwen3-embedding-8b did not finish. Try again: Keiko checks the model first and keeps what was already processed if it still fits.",
      ),
    ).toBeVisible();
    expect(container.querySelector("section")).toHaveAttribute("data-tone", "warn");
    expect(screen.getByText(/^Not finished: the change was interrupted/)).toBeVisible();
    expect(screen.queryByText(/failed for/)).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  const RUN = { id: "run-1", target: { modelId: TARGET.modelId } };
  const FAILED_PODS = NEEDED.pods.map((pod) => ({
    ...pod,
    choice: "reindex" as const,
    state: "failed" as const,
    errorCode: "other",
  }));
  const ALL_LOCAL: EmbeddingMigrationStatusResponse = {
    ...NEEDED,
    active: { modelId: TARGET.modelId },
    needed: false,
    pods: NEEDED.pods.map((pod) => ({
      ...pod,
      reindexRequired: true,
      externalEmbeddingsDenied: true,
    })),
  };

  it("keeps an unfinished change with failed pods amber and lists no pod", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, run: RUN, pods: FAILED_PODS });
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/A change to qwen3-embedding-8b did not finish/)).toBeVisible();
    expect(container.querySelector("section")).toHaveAttribute("data-tone", "warn");
    expect(screen.queryByRole("list")).toBeNull();
    expect(screen.queryByText(/still need processing/)).toBeNull();
  });

  it("offers to discard a change after it failed", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, run: RUN, pods: FAILED_PODS });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByRole("button", { name: "Discard this change" })).toBeEnabled();
  });

  it("says in words when discarding failed and gives the button back", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, run: RUN });
    cancelMock.mockRejectedValue(new Error("offline"));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const discard = await screen.findByRole("button", { name: "Discard this change" });

    await userEvent.setup().click(discard);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The change could not be discarded. Try again.",
    );
    expect(screen.getByRole("button", { name: "Discard this change" })).toBeEnabled();
  });

  it("says that an interrupted repair did not finish", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      active: { modelId: TARGET.modelId },
      needed: false,
      pods: [
        NEEDED.pods[0]!,
        { ...FAILED_PODS[1]!, reindexRequired: true, errorCode: "interrupted" },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(/^Processing with qwen3-embedding-8b did not finish\./),
    ).toBeVisible();
  });

  it("summarizes no progress to a screen reader while the model is still checked", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, running: true, starting: true, run: RUN });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await screen.findByText("Checking qwen3-embedding-8b before processing starts.");
    expect(screen.queryByText(/pods ready/)).toBeNull();
  });

  it("keeps a local-only pod's own choice when one is set for all pods", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [{ ...NEEDED.pods[0]!, externalEmbeddingsDenied: true }, NEEDED.pods[1]!],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    await user.click(within(alpha).getByRole("radio", { name: "Leave as is" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));

    expect(within(alpha).getByRole("radio", { name: "Leave as is" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Start processing" })).toBeEnabled();
  });

  it("words the deletion warning for one document and sums the documents of several pods", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [{ ...NEEDED.pods[0]!, documentCount: 1 }, NEEDED.pods[1]!],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const alpha = screen.getByRole("group", { name: "Alpha · 1 document" });
    await user.click(within(alpha).getByRole("radio", { name: "Delete pod" }));
    expect(screen.getByText(/^Pods to delete: Alpha \(1 document\)\./)).toBeVisible();

    const beta = screen.getByRole("group", { name: "Beta · 2 documents" });
    await user.click(within(beta).getByRole("radio", { name: "Delete pod" }));
    expect(screen.getByText(/^Pods to delete: Alpha, Beta \(3 documents\)\./)).toBeVisible();
  });

  it.each([
    ["NO_EMBEDDING_MODEL", "No search model is configured. Choose one in Settings › Models."],
    [
      "MIGRATION_CHOICES_INCOMPLETE",
      "The choices no longer fit the pods. Check them and start again.",
    ],
    [
      "MIGRATION_POD_UNKNOWN",
      "A chosen Knowledge Pod no longer exists. Check your choices and start again.",
    ],
    [
      "MIGRATION_POD_NOT_LEFT_BEHIND",
      "A chosen Knowledge Pod no longer needs this repair. Check your choices and start again.",
    ],
    ["MIGRATION_CANCELLED", "The change was stopped before it started."],
    [
      "LOCAL_KNOWLEDGE_CONFLICT",
      "The search model could not be checked, so nothing was changed. Check the model connection and start again.",
    ],
    [
      "MIGRATION_TARGET_CHANGED",
      "The search model changed since you chose. Check the change again.",
    ],
  ])("says the refusal %s in the interface's words", async (code, text) => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new ApiError(code, "server wording", 409));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));

    const alert = await within(screen.getByRole("dialog")).findByRole("alert");
    expect(alert).toHaveTextContent(text);
  });

  it("does not bring back a refusal notice that stopped being true", async () => {
    const onPodsChanged = vi.fn();
    const settled = { ...NEEDED, needed: false, pods: [] };
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new ApiError("MIGRATION_NOT_NEEDED", "not needed", 409));
    const { rerender } = render(<EmbeddingMigrationPanel onPodsChanged={onPodsChanged} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    fetchMock.mockResolvedValue(settled);
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    // The dialog says the same sentence until the reload closes it: the panel's notice comes after.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText(/already in use/)).toBeVisible();

    fetchMock.mockResolvedValue(NEEDED);
    rerender(<EmbeddingMigrationPanel onPodsChanged={onPodsChanged} overviewRevision={1} />);
    expect(
      await screen.findByRole("button", { name: "Choose what happens to each pod" }),
    ).toBeVisible();
    expect(screen.queryByText(/already in use/)).toBeNull();

    fetchMock.mockResolvedValue(settled);
    rerender(<EmbeddingMigrationPanel onPodsChanged={onPodsChanged} overviewRevision={2} />);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Choose what happens to each pod" })).toBeNull(),
    );
    expect(screen.queryByText(/already in use/)).toBeNull();
  });

  it("offers to apply, not to process, when a repair only has local-only pods", async () => {
    fetchMock.mockResolvedValue(ALL_LOCAL);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await openDialog();
    const all = screen.getByRole("group", { name: "For all pods" });
    expect(within(all).queryByRole("radio", { name: "Process again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Apply choices" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Start processing" })).toBeNull();
  });

  it("points to no setting when only local-only pods are left and no model is configured", async () => {
    const { target: _target, ...unconfigured } = ALL_LOCAL;
    fetchMock.mockResolvedValue(unconfigured);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText(/keep their content on this computer/)).toBeVisible();
    expect(screen.queryByText(/Choose one in Settings/)).toBeNull();
  });

  const LOCAL: EmbeddingMigrationStatusResponse = {
    ...NEEDED,
    pods: [NEEDED.pods[0]!, { ...NEEDED.pods[1]!, externalEmbeddingsDenied: true }],
  };

  it("shows a 'for all pods' answer although one pod cannot take it", async () => {
    fetchMock.mockResolvedValue(LOCAL);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    const beta = screen.getByRole("group", { name: /^Beta/ });

    await user.click(within(all).getByRole("radio", { name: "Delete" }));
    expect(within(beta).getByRole("radio", { name: "Delete pod" })).toBeChecked();
    await user.click(within(all).getByRole("radio", { name: "Process again" }));

    expect(within(all).getByRole("radio", { name: "Process again" })).toBeChecked();
    // The pod that cannot be processed does not keep the earlier "delete".
    expect(within(beta).getByRole("radio", { name: "Delete pod" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Start processing" })).toBeDisabled();
  });

  it.each([
    ["policy-denied", "neutral"],
    ["source-refused", "warn"],
  ])("shows a pod blocked by %s calmly, never as failed", async (errorCode, tone) => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      pods: [
        { ...NEEDED.pods[0]!, choice: "reindex", state: "failed", errorCode },
        NEEDED.pods[1]!,
      ],
    });
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const state = await screen.findByText(/^Not processed: /);
    expect(state.closest("li")).toHaveAttribute("data-tone", tone);
    expect(container.querySelector("section")).toHaveAttribute("data-tone", "warn");
    expect(screen.getByText(/not processed with qwen3-embedding-8b: 1\./)).toBeVisible();
    expect(screen.queryByText(/failed for/)).toBeNull();
  });

  const INTERRUPTED = {
    ...NEEDED.pods[1]!,
    choice: "reindex",
    state: "failed",
    errorCode: "interrupted",
  } as const;

  it.each([
    ["another pod was interrupted", INTERRUPTED, true, /did not finish\. Try again: /],
    ["processing starts over", NEEDED.pods[1]!, false, /did not finish\. .* starts over\. /],
  ])("says next to a blocked pod that %s", async (_case, other, keepsWork, unfinished) => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      run: RUN,
      keepsWork,
      pods: [
        {
          ...NEEDED.pods[0]!,
          choice: "reindex",
          state: "failed",
          errorCode: "source-refused",
        },
        other,
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const banner = await screen.findByText(/not processed with qwen3-embedding-8b: 1\./);
    expect(banner).toHaveTextContent(unfinished);
  });

  it("asks again for a pod that turned local-only since it was chosen to be processed", async () => {
    fetchMock.mockResolvedValue({
      ...NEEDED,
      run: RUN,
      pods: [{ ...FAILED_PODS[0]!, externalEmbeddingsDenied: true }, FAILED_PODS[1]!],
    });
    startMock.mockResolvedValue(RUNNING);
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Retry" }));
    const start = screen.getByRole("button", { name: "Start processing" });
    expect(start).toBeDisabled();
    expect(start).toHaveAccessibleDescription(/Still open: 1\./);
    const alpha = screen.getByRole("group", { name: "Alpha · 3 documents" });
    await user.click(within(alpha).getByRole("radio", { name: "Leave as is" }));
    await user.click(start);
    expect(startMock).toHaveBeenCalledWith(TARGET, [
      { capsuleId: "cap-a", choice: "leave" },
      { capsuleId: "cap-b", choice: "reindex" },
    ]);
  });

  it("says why the dialog closed when the search model was removed meanwhile", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockRejectedValue(new ApiError("NO_EMBEDDING_MODEL", "server wording", 409));
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Leave as is" }));
    const { target: _target, ...removed } = NEEDED;
    fetchMock.mockResolvedValue(removed);
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(
      screen.getByRole("heading", {
        name: "No search model is configured. Choose one in Settings › Models.",
      }),
    ).toHaveFocus();
  });

  it("says what stopping drops when the previous model is no longer configured", async () => {
    fetchMock.mockResolvedValue({ ...RUNNING, activeConfigured: false });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(
      await screen.findByText(
        /^If you stop, what this change already processed with qwen3-embedding-8b is dropped/,
      ),
    ).toBeVisible();
  });

  it("promises nothing about a later start when no search model is configured", async () => {
    const { target: _target, ...unconfigured } = NEEDED;
    fetchMock.mockResolvedValue({
      ...unconfigured,
      run: RUN,
      keepsWork: false,
      pods: [{ ...FAILED_PODS[0]!, errorCode: "interrupted" }, NEEDED.pods[1]!],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText("A change to qwen3-embedding-8b did not finish.")).toBeVisible();
    expect(screen.queryByText(/processing starts over/)).toBeNull();
  });

  it("claims no answering pods for an unfinished change without a configured model", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, activeConfigured: false, run: RUN });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    expect(await screen.findByText("A change to qwen3-embedding-8b did not finish.")).toBeVisible();
    expect(screen.queryByText(/answer as before/)).toBeNull();
  });

  it("shows no bar for a pod without passages or one left as it is", async () => {
    fetchMock.mockResolvedValue({
      ...RUNNING,
      pods: [
        { ...RUNNING.pods[0]!, chunkCount: 0 },
        { ...RUNNING.pods[1]!, state: "reindexing" },
      ],
    });
    render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await screen.findByRole("list");
    expect(screen.queryByRole("progressbar")).toBeNull();
  });

  it("does not carry a failed discard over to the next change", async () => {
    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, run: RUN });
    cancelMock.mockRejectedValue(new Error("offline"));
    const { rerender } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Discard this change" }));
    expect(await screen.findByRole("alert")).toBeVisible();

    fetchMock.mockResolvedValue({ ...NEEDED, needed: false, run: { ...RUN, id: "run-2" } });
    rerender(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} overviewRevision={1} />);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByRole("button", { name: "Discard this change" })).toBeEnabled();
  });

  it("hands the focus of a closed notice to the banner and keeps its markup valid", async () => {
    fetchMock.mockResolvedValue(NEEDED);
    startMock.mockResolvedValue({ ...RUNNING, notDeleted: ["Beta"] });
    const { container } = render(<EmbeddingMigrationPanel onPodsChanged={vi.fn()} />);
    const user = await openDialog();
    await user.click(screen.getByRole("button", { name: "Continue" }));
    const all = screen.getByRole("group", { name: "For all pods" });
    await user.click(within(all).getByRole("radio", { name: "Process again" }));
    await user.click(screen.getByRole("button", { name: "Start processing" }));
    expect(await screen.findByText(/could not be deleted/)).toBeVisible();
    expect(container.querySelector("output h2")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Close notice" }));

    expect(screen.getByRole("heading", { name: "Search model change" })).toHaveFocus();
  });
});

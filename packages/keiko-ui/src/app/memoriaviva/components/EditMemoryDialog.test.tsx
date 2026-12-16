// Issues #211 and #4214 — tests for EditMemoryDialog: the one text field a person corrects a memory
// with, save, cancel, validation, focus trap.

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { EditMemoryDialog } from "./EditMemoryDialog";
import { MemoryDetail } from "./MemoryDetail";
import { ApiError } from "@/lib/api-shared-primitives";
import { editMemory, type MemoryDetailResponse } from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import { deferred } from "./__tests__/test-support";
import type { MemoryRecord, MemoryId } from "@oscharko-dev/keiko-contracts";

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "mem-edit-1" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "global" },
    type: "preference",
    body: "Original body text",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: 1_700_000_000_000,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity: { validFrom: 1_700_000_000_000 },
    status: "accepted",
    pinned: false,
    tags: ["typescript", "style"],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("EditMemoryDialog — rendering", () => {
  it.each(["updated", "edited"] as const)(
    "keeps a newer local %s notification ahead of an earlier pin response",
    async (kind) => {
      const record = makeRecord();
      const latest = makeRecord({ body: "Confirmed latest text", updatedAt: record.updatedAt + 2 });
      const stale = makeRecord({
        body: "Stale saved text",
        pinned: true,
        updatedAt: record.updatedAt + 1,
      });
      const refresh = deferred<MemoryDetailResponse>();
      const delayedPin = deferred<Response>();
      const load = vi
        .fn()
        .mockResolvedValueOnce({ memory: record })
        .mockReturnValue(refresh.promise);
      const pinPath = `/api/memory/${record.id}/pin`;
      const network = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation((input) =>
          input === pinPath ? delayedPin.promise : Promise.resolve(Response.json({})),
        );
      const user = userEvent.setup();
      try {
        render(<MemoryDetail id={record.id} fetchMemoryImpl={load} />);
        await user.click(await screen.findByRole("button", { name: /^Pin /u }));
        expect(network).toHaveBeenCalledWith(pinPath, expect.anything());
        act(() => notifyMemoryVaultViewChange({ kind, ids: [record.id] }));
        expect(screen.queryByText(record.body)).not.toBeInTheDocument();
        await act(async () => delayedPin.resolve(Response.json({ memory: stale })));
        expect(screen.queryByText(stale.body)).not.toBeInTheDocument();
        await act(async () => refresh.resolve({ memory: latest }));
        expect(await screen.findByText(latest.body)).toBeInTheDocument();
      } finally {
        network.mockRestore();
      }
    },
  );

  it("retries a failed canonical read inside the open modal and restores the verified draft", async () => {
    const record = makeRecord();
    const verify = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: record })
      .mockRejectedValueOnce(new ApiError("INTERNAL", "unavailable", 503))
      .mockReturnValueOnce(verify.promise);
    const user = userEvent.setup();
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} />);
    await user.click(await screen.findByRole("button", { name: "Correct this memory" }));
    const dialog = within(screen.getByRole("dialog"));
    const input = dialog.getByRole("textbox", { name: "What Keiko knows" });
    await user.type(input, "!");
    act(() => notifyMemoryVaultViewChange({ kind: "edited", ids: [record.id] }));
    const retry = await dialog.findByRole("button", { name: "Retry" });
    expect(input).toHaveValue("");
    await user.click(retry);
    expect(input).toHaveFocus();
    expect(input).toHaveValue("");
    expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
    await act(async () => verify.resolve({ memory: record }));
    expect(input).toHaveValue(`${record.body}!`);
    expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("reclassifies an existing memory and changes its tags without replacing its wording", async () => {
    const original = makeRecord();
    const updated = {
      ...original,
      tags: ["workshop"],
      provenance: { ...original.provenance, sensitivity: "confidential" as const },
    };
    const edit = vi.fn().mockResolvedValue({ memory: updated });
    const correct = vi.fn();
    const saved = vi.fn();
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={original}
        onClose={vi.fn()}
        onSave={saved}
        editMemoryImpl={edit}
        correctMemoryImpl={correct}
      />,
    );
    await user.click(screen.getByText("Tags and sensitivity"));
    await user.selectOptions(
      await screen.findByRole("combobox", { name: "Sensitivity" }),
      "confidential",
    );
    const tags = screen.getByRole("textbox", { name: "Tags" });
    await user.clear(tags);
    await user.type(tags, "workshop");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(edit).toHaveBeenCalledExactlyOnceWith(original.id, {
      sensitivity: "confidential",
      tags: ["workshop"],
      expectedUpdatedAt: original.updatedAt,
      expectedStatus: "accepted",
    });
    expect(correct).not.toHaveBeenCalled();
    expect(saved).toHaveBeenCalledWith(updated);
  });
  it("keeps focus on the saved successor when the prior record reload finishes late", async () => {
    const original = makeRecord();
    const edited = {
      ...original,
      id: "successor" as MemoryId,
      body: "Revised keyboard note",
      updatedAt: original.updatedAt + 1,
    };
    const refresh = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: original })
      .mockReturnValue(refresh.promise);
    const user = userEvent.setup();
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ correction: edited }));
    try {
      render(<MemoryDetail id={original.id} fetchMemoryImpl={load} />);
      const trigger = await screen.findByRole("button", { name: "Correct this memory" });
      trigger.focus();
      await user.keyboard("{Enter}");
      const field = screen.getByRole("textbox", { name: "What Keiko knows" });
      await user.clear(field);
      await user.type(field, edited.body);
      await user.click(screen.getByRole("button", { name: /^save/i }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(trigger).toHaveFocus());
      expect(screen.queryByText(original.body)).not.toBeInTheDocument();
      await act(async () => {
        refresh.resolve({ memory: original });
      });
      expect(await screen.findByText(edited.body)).toBeInTheDocument();
      expect(trigger).toHaveFocus();
      expect(trigger).toHaveAttribute("aria-disabled", "false");
    } finally {
      network.mockRestore();
    }
  });

  it("hides the draft until a revision changed by pinning is explicitly reloaded", async () => {
    const proposed = makeRecord();
    const accepted = {
      ...proposed,
      pinned: true,
      updatedAt: proposed.updatedAt + 1,
    };
    const refresh = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: proposed })
      .mockReturnValueOnce(refresh.promise);
    const user = userEvent.setup();
    render(<MemoryDetail id={proposed.id} fetchMemoryImpl={load} onBack={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Correct this memory" }));
    const input = screen.getByRole("textbox", { name: "What Keiko knows" });
    await user.clear(input);
    await user.type(input, "My unsaved replacement");
    await act(async () => {
      notifyMemoryVaultViewChange({ kind: "updated", ids: [proposed.id] });
    });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue("");
    await act(async () => refresh.resolve({ memory: accepted }));
    expect(input).toHaveFocus();
    expect(input).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(input).toHaveValue("My unsaved replacement");
    expect(input).toHaveFocus();
  });

  // #4698 review: a change another tab announces names nothing, so it never unmounts the dialog.
  it("keeps the open form and its typed draft when another tab announces a memory change", async () => {
    const record = makeRecord();
    const refresh = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: record })
      .mockReturnValueOnce(refresh.promise);
    const user = userEvent.setup();
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} onBack={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: "Correct this memory" }));
    const input = screen.getByRole("textbox", { name: "What Keiko knows" });
    await user.type(input, "!");
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    } finally {
      otherTab.close();
    }
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue("");
    await act(async () => refresh.resolve({ memory: record }));
    expect(input).toHaveFocus();
    expect(input).toHaveValue(`${record.body}!`);
  });

  it.each([false, true])(
    "hides the opened wording after a confirmed content change (typed: %s)",
    async (typed) => {
      const previous = makeRecord();
      const edited = { ...previous, body: "Other window edit", updatedAt: previous.updatedAt + 1 };
      const load = vi
        .fn()
        .mockResolvedValueOnce({ memory: previous })
        .mockResolvedValueOnce({ memory: edited });
      const user = userEvent.setup();
      render(<MemoryDetail id={previous.id} fetchMemoryImpl={load} onBack={vi.fn()} />);
      await user.click(await screen.findByRole("button", { name: "Correct this memory" }));
      const input = screen.getByRole("textbox", { name: "What Keiko knows" });
      if (typed) await user.type(input, "!");
      await act(async () => {
        await editMemory(previous.id, { body: edited.body }, async () => ({ memory: edited }));
      });
      expect(input).toBeInTheDocument();
      expect(input).toHaveValue("");
      expect(await screen.findByRole("alert")).toHaveTextContent(/changed/i);
      expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
      await user.click(
        screen.getByRole("button", { name: typed ? "Discard and reload" : "Reload" }),
      );
      expect(input).toHaveValue(edited.body);
      expect(input).toHaveFocus();
    },
  );

  it("binds the write to the newly accepted revision after an explicit reload", async () => {
    const record = makeRecord();
    const latest = makeRecord({ updatedAt: record.updatedAt + 1, pinned: true });
    const saved = makeRecord({ updatedAt: latest.updatedAt + 1, body: "New wording" });
    const correct = vi.fn().mockResolvedValue({ memory: saved });
    const onClose = vi.fn();
    const onSave = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <EditMemoryDialog
        record={record}
        correctMemoryImpl={correct}
        onClose={onClose}
        onSave={onSave}
      />,
    );
    const field = screen.getByRole("textbox", { name: "What Keiko knows" });
    await user.clear(field);
    await user.type(field, saved.body);
    rerender(
      <EditMemoryDialog
        record={latest}
        correctMemoryImpl={correct}
        onClose={onClose}
        onSave={onSave}
      />,
    );
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Reload" }));
    expect(field).toHaveValue(saved.body);
    await user.click(save);
    expect(correct).toHaveBeenCalledExactlyOnceWith(latest.id, {
      expectedUpdatedAt: latest.updatedAt,
      expectedStatus: "accepted",
      body: saved.body,
    });
    expect(onSave).toHaveBeenCalledWith(saved);
  });

  it.each([false, true])(
    "hides stale vault text when a confirmed entry was superseded (typed: %s)",
    async (typed) => {
      const record = makeRecord();
      const onClose = vi.fn();
      const onSave = vi.fn();
      const edit = vi.fn();
      const user = userEvent.setup();
      const { rerender } = render(
        <EditMemoryDialog
          record={record}
          editMemoryImpl={edit}
          onClose={onClose}
          onSave={onSave}
        />,
      );
      const field = screen.getByRole("textbox", { name: "What Keiko knows" });
      if (typed) await user.type(field, "!");
      const current = { ...record, status: "superseded" as const, updatedAt: record.updatedAt + 1 };
      rerender(
        <EditMemoryDialog
          record={current}
          editMemoryImpl={edit}
          onClose={onClose}
          onSave={onSave}
        />,
      );
      expect(field).toHaveValue("");
      const save = screen.getByRole("button", { name: "Save" });
      expect(save).toBeDisabled();
      await user.click(save);
      expect(edit).not.toHaveBeenCalled();
    },
  );

  it("puts the wording first and keeps metadata available under a disclosure", () => {
    render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={vi.fn()}
        onClose={vi.fn()}
        correctMemoryImpl={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading", { name: "Correct memory" })).toBeInTheDocument();
    expect(screen.getByLabelText("What Keiko knows")).toHaveValue("Original body text");
    expect(screen.getByText("Tags and sensitivity")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Tags" })).toBeNull();
    expect(screen.queryByRole("combobox", { name: "Sensitivity" })).toBeNull();
  });
});

describe("EditMemoryDialog — interaction", () => {
  it("locks workspace shell interactions while the modal is mounted", () => {
    const view = render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={vi.fn()}
        onClose={vi.fn()}
        correctMemoryImpl={vi.fn()}
      />,
    );

    expect(document.documentElement).toHaveAttribute("data-keiko-modal-open", "true");

    view.unmount();
    expect(document.documentElement).not.toHaveAttribute("data-keiko-modal-open");
  });

  it("calls onClose when Cancel is clicked", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={vi.fn()}
        onClose={onClose}
        correctMemoryImpl={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: /cancel/i }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("calls onClose when Escape is pressed", async () => {
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={vi.fn()}
        onClose={onClose}
        correctMemoryImpl={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByLabelText("What Keiko knows")).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("traps Tab and Shift+Tab within the dialog", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button type="button">Before</button>
        <EditMemoryDialog
          record={makeRecord()}
          onSave={vi.fn()}
          onClose={vi.fn()}
          correctMemoryImpl={vi.fn()}
        />
        <button type="button">After</button>
      </div>,
    );

    const body = screen.getByLabelText("What Keiko knows");
    const cancel = screen.getByRole("button", { name: /cancel/i });
    const save = screen.getByRole("button", { name: /^save$/i });

    await waitFor(() => {
      expect(body).toHaveFocus();
    });
    await user.tab();
    expect(screen.getByText("Tags and sensitivity")).toHaveFocus();
    await user.tab();
    expect(cancel).toHaveFocus();
    await user.tab();
    expect(save).toHaveFocus();
    await user.tab();
    expect(body).toHaveFocus();
    await user.tab({ shift: true });
    expect(save).toHaveFocus();
  });

  it("shows validation error when body is cleared", async () => {
    const editImpl = vi.fn();
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={vi.fn()}
        onClose={vi.fn()}
        correctMemoryImpl={editImpl}
      />,
    );
    await user.clear(screen.getByLabelText("What Keiko knows"));
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(editImpl).not.toHaveBeenCalled();
  });

  it("calls correctMemoryImpl with updated values and then onSave", async () => {
    const updatedRecord = makeRecord({ body: "Updated body" });
    const editImpl = vi.fn().mockResolvedValue({ memory: updatedRecord });
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={onSave}
        onClose={vi.fn()}
        correctMemoryImpl={editImpl}
      />,
    );
    await user.clear(screen.getByLabelText("What Keiko knows"));
    await user.type(screen.getByLabelText("What Keiko knows"), "Updated body");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(updatedRecord);
    });
    expect(editImpl).toHaveBeenCalledWith("mem-edit-1", {
      body: "Updated body",
      expectedUpdatedAt: updatedRecord.updatedAt,
      expectedStatus: "accepted",
    });
  });

  it("masks the opened text and saves nothing while it is not vouched for, keeping what was typed (#4698)", async () => {
    const record = makeRecord();
    const save = vi.fn().mockResolvedValue({ memory: record });
    const onSave = vi.fn();
    const user = userEvent.setup();
    const { rerender } = render(
      <EditMemoryDialog
        record={record}
        correctMemoryImpl={save}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    const field = screen.getByRole("textbox", { name: "What Keiko knows" });
    expect(field).toHaveValue(record.body);
    rerender(
      <EditMemoryDialog
        record={record}
        textHidden
        correctMemoryImpl={save}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    expect(field).toHaveValue("");
    expect(field).toHaveAttribute("readonly");
    expect(screen.queryByDisplayValue(record.body)).not.toBeInTheDocument();
    const saveButton = screen.getByRole("button", { name: /^save$/i });
    expect(saveButton).toBeDisabled();
    await user.click(saveButton);
    expect(save).not.toHaveBeenCalled();
    expect(onSave).not.toHaveBeenCalled();
    rerender(
      <EditMemoryDialog
        record={record}
        correctMemoryImpl={save}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    await user.clear(field);
    await user.type(field, "My own new wording");
    rerender(
      <EditMemoryDialog
        record={record}
        textHidden
        correctMemoryImpl={save}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    expect(field).toHaveValue("");
    expect(saveButton).toBeDisabled();
    rerender(
      <EditMemoryDialog
        record={record}
        correctMemoryImpl={save}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    expect(field).toHaveValue("My own new wording");
  });

  it.each([
    [true, "Loading memory..."],
    [false, "Memory content is unavailable"],
  ] as const)(
    "masks the tags and says why the text is hidden (reading: %s) (#4698)",
    async (reading, placeholder) => {
      const record = makeRecord({ tags: ["private-project"] });
      const user = userEvent.setup();
      render(
        <EditMemoryDialog
          record={record}
          textHidden
          textReading={reading}
          onSave={vi.fn()}
          onClose={vi.fn()}
        />,
      );
      expect(screen.getByRole("textbox", { name: "What Keiko knows" })).toHaveAttribute(
        "placeholder",
        placeholder,
      );
      await user.click(screen.getByText("Tags and sensitivity"));
      const tags = await screen.findByRole("textbox", { name: "Tags" });
      expect(tags).toHaveValue("");
      expect(tags).toHaveAttribute("readonly");
      const sensitivity = screen.getByRole("combobox", { name: "Sensitivity" });
      expect(sensitivity).toBeDisabled();
      expect(sensitivity).toHaveValue("");
      expect(screen.queryByDisplayValue(/private-project/u)).not.toBeInTheDocument();
    },
  );

  it("closes an unchanged form without writing a new revision", async () => {
    const record = makeRecord();
    const save = vi.fn().mockResolvedValue({ memory: record });
    const onSave = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={record}
        correctMemoryImpl={save}
        onSave={onSave}
        onClose={onClose}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    expect(save).not.toHaveBeenCalled();
    // A true no-op publishes no record as newer than what the view holds (#4698 review).
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("retains the draft when the server detects a newer edit before a view notification arrives", async () => {
    const record = makeRecord();
    const edit = vi.fn().mockRejectedValue(new ApiError("CONFLICT", "Version changed", 409));
    const onSave = vi.fn();
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={record}
        correctMemoryImpl={edit}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );
    const input = screen.getByRole("textbox", { name: "What Keiko knows" });
    await user.clear(input);
    await user.type(input, "My pending edit");
    const save = screen.getByRole("button", { name: /^save$/i });
    await user.click(save);
    expect(edit).toHaveBeenCalledExactlyOnceWith(
      record.id,
      expect.objectContaining({
        body: "My pending edit",
        expectedUpdatedAt: record.updatedAt,
        expectedStatus: "accepted",
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Memory content is unavailable");
    expect(input).toHaveValue("");
    expect(save).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("shows error alert when correctMemoryImpl rejects", async () => {
    const editImpl = vi.fn().mockRejectedValue(new Error("save failed"));
    const user = userEvent.setup();
    render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={vi.fn()}
        onClose={vi.fn()}
        correctMemoryImpl={editImpl}
      />,
    );
    await user.type(screen.getByRole("textbox", { name: "What Keiko knows" }), " edited");
    await user.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong. Try again.");
      expect(screen.queryByText(/save failed/i)).toBeNull();
    });
  });
});

describe("EditMemoryDialog — a11y", () => {
  it("jest-axe: dialog has no violations", async () => {
    const { container } = render(
      <EditMemoryDialog
        record={makeRecord()}
        onSave={vi.fn()}
        onClose={vi.fn()}
        correctMemoryImpl={vi.fn()}
      />,
    );
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { MemoryActions } from "./MemoryActions";
import type { MemoryRecord, MemoryId } from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "mem-actions-1" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "global" },
    type: "preference",
    body: "Prefer strict typing.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: 1_700_000_000_000,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity: { validFrom: 1_700_000_000_000 },
    status: "accepted",
    pinned: false,
    tags: ["typescript"],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("MemoryActions", () => {
  it("exposes native labeled action grouping without user-agent padding or borders", () => {
    render(<MemoryActions record={makeRecord()} onRecordChange={vi.fn()} />);
    const group = screen.getByRole("group", { name: "Actions" });
    expect(group.tagName).toBe("FIELDSET");
    expect(group).toHaveStyle({ margin: "0px", padding: "0px" });
    expect(group.style.border).toBe("0px");
    expect(screen.getByRole("button", { name: "Delete this memory" })).toBeEnabled();
  });

  it("offers only correct, pin and delete: nothing to approve, reject, archive or forget", () => {
    render(<MemoryActions record={makeRecord()} onRecordChange={vi.fn()} />);
    expect(
      screen
        .getAllByRole("button")
        .map((button) => button.getAttribute("aria-label"))
        .sort(),
    ).toEqual(
      ["Correct this memory", "Delete this memory", `Pin ${makeRecord().body.slice(0, 60)}`].sort(),
    );
    // #4710: a guide step finds each of the three by the message key of its label.
    expect(screen.getByRole("button", { name: "Correct this memory" })).toHaveAttribute(
      "data-help-target",
      "memoria.actions.correct",
    );
    expect(screen.getByRole("button", { name: /^Pin /u })).toHaveAttribute(
      "data-help-target",
      "memoria.actions.pin",
    );
    expect(screen.getByRole("button", { name: "Delete this memory" })).toHaveAttribute(
      "data-help-target",
      "memoria.deleteRecord",
    );
  });

  // #4214: an old proposed record is never accepted from here; it offers delete only.
  it("offers a proposed (unused) record delete only, with no accept", () => {
    render(<MemoryActions record={makeRecord({ status: "proposed" })} onRecordChange={vi.fn()} />);
    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName("Delete this memory");
    expect(screen.queryByRole("button", { name: /approve|accept|correct|pin/i })).toBeNull();
  });

  it.each(["certain", "possible"] as const)(
    "passes on that a running Coding task keeps the deleted memory (%s)",
    async (held) => {
      const deleteImpl = vi.fn().mockResolvedValue({ deleted: true, liveCodingSessionKeeps: held });
      const onRecordChange = vi.fn();
      const user = userEvent.setup();
      render(
        <MemoryActions
          record={makeRecord()}
          onRecordChange={onRecordChange}
          deleteImpl={deleteImpl}
        />,
      );

      await user.click(screen.getByRole("button", { name: "Delete this memory" }));

      await waitFor(() => expect(onRecordChange).toHaveBeenCalledWith(null, held));
    },
  );

  it("deletes at once with no confirmation and reports the record as gone", async () => {
    const deleteImpl = vi.fn().mockResolvedValue({ deleted: true });
    const onRecordChange = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryActions
        record={makeRecord()}
        onRecordChange={onRecordChange}
        deleteImpl={deleteImpl}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Delete this memory" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(deleteImpl).toHaveBeenCalledWith("mem-actions-1", undefined, makeRecord().updatedAt);
      expect(onRecordChange).toHaveBeenCalledWith(null, undefined);
    });
  });

  it("keeps the record and says in plain words that a delete failed", async () => {
    const deleteImpl = vi
      .fn()
      .mockRejectedValue(new ApiError("GOVERNANCE_ERROR", "Selected memory is pinned", 403));
    const onRecordChange = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryActions
        record={makeRecord()}
        onRecordChange={onRecordChange}
        deleteImpl={deleteImpl}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Delete this memory" }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This entry could not be deleted. Try again.");
    expect(alert).not.toHaveTextContent(/GOVERNANCE_ERROR|pinned|\(/);
    expect(onRecordChange).not.toHaveBeenCalled();
  });

  it("says an entry was changed elsewhere and reloads it when a pin conflicts", async () => {
    const pinImpl = vi.fn().mockRejectedValue(new ApiError("CONFLICT", "stale", 409));
    const seen = vi.fn();
    const { subscribeMemoryVaultViewChanges } = await import("@/lib/memory-vault-view-changes");
    const unsubscribe = subscribeMemoryVaultViewChanges(seen);
    const user = userEvent.setup();
    try {
      render(<MemoryActions record={makeRecord()} onRecordChange={vi.fn()} pinImpl={pinImpl} />);
      await user.click(screen.getByRole("button", { name: /^Pin /u }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("This entry was changed elsewhere. It has been reloaded.");
      expect(alert).not.toHaveTextContent(/CONFLICT/);
      expect(seen).toHaveBeenCalledWith({ kind: "updated", ids: ["mem-actions-1"] });
    } finally {
      unsubscribe();
    }
  });

  it("uses the generic sentence for a pin failure and keeps the code off screen", async () => {
    const pinImpl = vi.fn().mockRejectedValue(new ApiError("INTERNAL", "HTTP 500", 500));
    const user = userEvent.setup();
    render(<MemoryActions record={makeRecord()} onRecordChange={vi.fn()} pinImpl={pinImpl} />);
    await user.click(screen.getByRole("button", { name: /^Pin /u }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Something went wrong. Try again.");
    expect(alert).not.toHaveTextContent(/INTERNAL|500/);
  });

  it("explains a failed delete in German without a code", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const deleteImpl = vi.fn().mockRejectedValue(new ApiError("GOVERNANCE_ERROR", "x", 403));
    const user = userEvent.setup();
    try {
      render(
        <I18nProvider>
          <MemoryActions record={makeRecord()} onRecordChange={vi.fn()} deleteImpl={deleteImpl} />
        </I18nProvider>,
      );
      await user.click(await screen.findByRole("button", { name: "Diese Erinnerung löschen" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        "Dieser Eintrag konnte nicht gelöscht werden. Versuche es noch einmal.",
      );
      expect(alert).not.toHaveTextContent(/GOVERNANCE_ERROR/);
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("offers Delete for a pinned entry and reports it gone when the delete succeeds", async () => {
    const deleteImpl = vi.fn().mockResolvedValue({ deleted: true });
    const onRecordChange = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryActions
        record={makeRecord({ pinned: true })}
        onRecordChange={onRecordChange}
        deleteImpl={deleteImpl}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Delete this memory" }));
    await waitFor(() => {
      expect(deleteImpl).toHaveBeenCalledWith("mem-actions-1", undefined, makeRecord().updatedAt);
      expect(onRecordChange).toHaveBeenCalledWith(null, undefined);
    });
  });

  it("pins an unpinned memory", async () => {
    const pinned = makeRecord({ pinned: true });
    const pinImpl = vi.fn().mockResolvedValue({ memory: pinned });
    const onRecordChange = vi.fn();
    const user = userEvent.setup();

    render(
      <MemoryActions
        record={makeRecord({ pinned: false })}
        onRecordChange={onRecordChange}
        pinImpl={pinImpl}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^Pin /u }));

    await waitFor(() => {
      expect(pinImpl).toHaveBeenCalledWith("mem-actions-1");
      expect(onRecordChange).toHaveBeenCalledWith(pinned);
    });
  });

  it("hands back the view's invalidation count a pin started under (#4698)", async () => {
    const pinned = makeRecord({ pinned: true });
    let epoch = 3;
    const pinImpl = vi.fn().mockImplementation(async () => {
      // Another tab's change arrives while the pin is under way.
      epoch = 4;
      return { memory: pinned };
    });
    const onRecordChange = vi.fn();
    const user = userEvent.setup();
    render(
      <MemoryActions
        record={makeRecord({ pinned: false })}
        onRecordChange={onRecordChange}
        viewEpoch={() => epoch}
        pinImpl={pinImpl}
      />,
    );
    await user.click(screen.getByRole("button", { name: /^Pin /u }));
    await waitFor(() => {
      expect(onRecordChange).toHaveBeenCalledWith(pinned, undefined, 3);
    });
  });

  it("unpins a pinned memory", async () => {
    const unpinned = makeRecord({ pinned: false });
    const unpinImpl = vi.fn().mockResolvedValue({ memory: unpinned });
    const onRecordChange = vi.fn();
    const user = userEvent.setup();

    render(
      <MemoryActions
        record={makeRecord({ pinned: true })}
        onRecordChange={onRecordChange}
        unpinImpl={unpinImpl}
      />,
    );

    // #4710: "Unpin" is the pin control in its other state, so it keeps the pin target.
    expect(screen.getByRole("button", { name: /^Unpin /u })).toHaveAttribute(
      "data-help-target",
      "memoria.actions.pin",
    );
    await user.click(screen.getByRole("button", { name: /^Unpin /u }));

    await waitFor(() => {
      expect(unpinImpl).toHaveBeenCalledWith("mem-actions-1");
      expect(onRecordChange).toHaveBeenCalledWith(unpinned);
    });
  });

  // #4698: text changed elsewhere and not read again is shown by no control, not even a label.
  it("neither names nor opens hidden text for correction", async () => {
    const user = userEvent.setup();
    const record = makeRecord();
    render(<MemoryActions record={record} textHidden onRecordChange={vi.fn()} />);
    for (const button of screen.getAllByRole("button")) {
      expect(button.getAttribute("aria-label") ?? "").not.toContain(record.body);
    }
    expect(screen.getByRole("button", { name: "Pin" })).toBeInTheDocument();
    const correct = screen.getByRole("button", { name: "Correct this memory" });
    expect(correct).toHaveAttribute("aria-disabled", "true");
    await user.click(correct);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
  });

  it("keeps an open correction draft while the text hides and offers the text again once read", async () => {
    const user = userEvent.setup();
    const record = makeRecord();
    const { rerender } = render(<MemoryActions record={record} onRecordChange={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Correct this memory" }));
    rerender(<MemoryActions record={record} textHidden onRecordChange={vi.fn()} />);
    expect(screen.getByRole("dialog", { name: "Correct memory" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    rerender(<MemoryActions record={record} onRecordChange={vi.fn()} />);
    expect(screen.getByRole("button", { name: `Pin ${record.body}` })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Correct this memory" }));
    expect(screen.getByRole("dialog", { name: "Correct memory" })).toBeInTheDocument();
  });

  it("opens the correction dialog and closes it via the cancel control", async () => {
    const user = userEvent.setup();
    render(<MemoryActions record={makeRecord()} onRecordChange={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Correct this memory" }));
    expect(screen.getByRole("dialog", { name: "Correct memory" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("saves through the correction route and reports the accepted successor", async () => {
    const corrected = makeRecord({
      id: "successor" as MemoryRecord["id"],
      body: "Prefer strict typing everywhere.",
    });
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ correction: corrected }));
    const onRecordChange = vi.fn();
    const user = userEvent.setup();
    try {
      render(<MemoryActions record={makeRecord()} onRecordChange={onRecordChange} />);
      await user.click(screen.getByRole("button", { name: "Correct this memory" }));
      const field = screen.getByRole("textbox", { name: "What Keiko knows" });
      await user.clear(field);
      await user.type(field, corrected.body);
      await user.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => {
        expect(onRecordChange).toHaveBeenCalledWith(corrected);
      });
      const [url, init] = network.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("/api/memory/mem-actions-1/correct");
      expect(init.method).toBe("POST");
      expect(JSON.parse(String(init.body))).toEqual({
        body: corrected.body,
        expectedUpdatedAt: 1_700_000_000_000,
        expectedStatus: "accepted",
      });
    } finally {
      network.mockRestore();
    }
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<MemoryActions record={makeRecord()} onRecordChange={vi.fn()} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});

import { render, screen, within, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type {
  MemoryListResponse,
  MemoryRecentCapturesResponse,
  MemoryDetailResponse,
} from "@/lib/memory-api";
import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts";
import {
  setClientDiagnosticWriter,
  resetClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import { MemoriaVivaWindow } from "./MemoriaVivaWindow";

const MEMORY_ALLOWED = { operator: "on", person: true, effective: true, decidedBy: "none" };

function makeListResponse(memories: readonly MemoryRecord[] = []): MemoryListResponse {
  return { memories, total: memories.length, limit: 50, offset: 0 };
}

function fetchEmptyCaptures() {
  const result: MemoryRecentCapturesResponse = {
    captures: [],
    total: 0,
    limit: 50,
    since: 0,
    order: "desc",
  };
  return vi.fn().mockResolvedValue(result);
}

function makeRecord(): MemoryRecord {
  return {
    id: "mem-1" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "global" },
    type: "preference",
    body: "Prefers short answers.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: 1_700_000_000_000,
      confidence: 0.9,
      sensitivity: "public",
    },
    validity: { validFrom: 1_700_000_000_000 },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
  };
}

describe("MemoriaVivaWindow", () => {
  it("persists the person's memory switch without closing the memory window", async () => {
    const user = userEvent.setup();
    const read = MEMORY_ALLOWED;
    const write = {
      ...read,
      person: false,
      effective: false,
      decidedBy: "person",
    };
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation((_input, init) =>
        Promise.resolve(Response.json(init?.method === "PUT" ? write : read)),
      );
    try {
      render(
        <MemoriaVivaWindow fetchMemoriesImpl={vi.fn().mockResolvedValue(makeListResponse())} />,
      );
      const toggle = await screen.findByRole("switch", { name: "Allow memory" });
      expect(toggle.closest("header")).toContainElement(
        screen.getByRole("button", { name: "Journal" }),
      );
      expect(toggle).toBeChecked();
      // #4698 review: the switch says what it changes and what a running coding task keeps.
      expect(toggle).toHaveAccessibleDescription(
        "Applies from the next message. A coding task that is already running keeps what it already received until its run ends.",
      );
      await user.tab();
      expect(toggle).toHaveFocus();
      await user.keyboard(" ");
      await waitFor(() => expect(toggle).not.toBeChecked());
      expect(toggle).toHaveFocus();
      // Off is final in this version: the switch says so and a second press sends nothing.
      expect(toggle).toHaveAttribute("aria-disabled", "true");
      expect(toggle).toHaveAccessibleDescription(
        "Memory is off and cannot be switched on in this version.",
      );
      await user.keyboard(" ");
      expect(request.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
      expect(request).toHaveBeenCalledWith(
        "/api/memory/enablement",
        expect.objectContaining({ method: "PUT", body: JSON.stringify({ enabled: false }) }),
      );
      expect(screen.getByRole("heading", { name: "MemoriaViva" })).toBeVisible();
    } finally {
      request.mockRestore();
    }
  });

  it("explains an operator shutdown alongside the saved personal setting", async () => {
    const request = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(() =>
        Promise.resolve(Response.json({ ...MEMORY_ALLOWED, operator: "off", effective: false })),
      );
    try {
      render(
        <MemoriaVivaWindow fetchMemoriesImpl={vi.fn().mockResolvedValue(makeListResponse())} />,
      );
      const toggle = await screen.findByRole("switch", { name: "Allow memory" });
      expect(toggle).toBeChecked();
      expect(toggle).toHaveAccessibleDescription("Your operator has turned memory off.");
      expect(screen.getByRole("button", { name: "Journal" })).toBeVisible();
    } finally {
      request.mockRestore();
    }
  });

  it("is one plain place: no autonomy mode, budget, review queue, consolidation or health scan", async () => {
    render(<MemoriaVivaWindow fetchMemoriesImpl={vi.fn().mockResolvedValue(makeListResponse())} />);

    expect(await screen.findByTestId("memory-empty-state")).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).toBeNull();
    expect(screen.queryByLabelText("Memory context budget")).toBeNull();
    expect(screen.queryByText(/autonomy/i)).toBeNull();
    expect(screen.queryByText(/review queue/i)).toBeNull();
    expect(screen.queryByText(/consolidation/i)).toBeNull();
    expect(screen.queryByText(/health scan/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Journal" })).toBeInTheDocument();
  });

  it("opens the Memory Journal inside the existing window and returns to the list", async () => {
    const user = userEvent.setup();
    render(
      <MemoriaVivaWindow
        fetchMemoriesImpl={vi.fn().mockResolvedValue(makeListResponse())}
        fetchRecentCapturesImpl={fetchEmptyCaptures()}
      />,
    );

    await user.click(await screen.findByRole("button", { name: "Journal" }));
    expect(screen.getByRole("heading", { name: "Memory Journal" })).toBeInTheDocument();
    expect(await screen.findByTestId("memory-journal-empty")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "MemoriaViva" })).toBeInTheDocument();
  });

  it("opens an entry from the list and comes back to it", async () => {
    const user = userEvent.setup();
    const record = makeRecord();
    const detail: MemoryDetailResponse = { memory: record };
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      return Promise.resolve(Response.json(url.includes("/api/memory/mem-1") ? detail : {}));
    });
    render(
      <MemoriaVivaWindow
        fetchMemoriesImpl={vi.fn().mockResolvedValue(makeListResponse([record]))}
      />,
    );
    await user.click(await screen.findByRole("button", { name: /^Prefers short answers/ }));
    expect(await screen.findByRole("heading", { name: "Memory" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("heading", { name: "MemoriaViva" })).toBeInTheDocument();
    vi.restoreAllMocks();
  });
});

it("shows the server profile and records requesting, cancelling and confirming a bulk deletion without text or IDs", async () => {
  const writer = vi.fn<ClientDiagnosticWriter>();
  setClientDiagnosticWriter(writer);
  const revision = "a".repeat(64);
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) =>
      Promise.resolve(
        Response.json(
          init?.method === "POST"
            ? { forgotten: true, memoryIds: ["one"], count: 1 }
            : String(input).includes("summary=clear")
              ? { count: 1, revision }
              : MEMORY_ALLOWED,
        ),
      ),
    );
  const user = userEvent.setup();
  try {
    render(
      <MemoriaVivaWindow
        fetchMemoriesImpl={vi.fn().mockResolvedValue({
          ...makeListResponse(),
          profile: [{ memoryId: "one", text: "A clipped profile fact", pinned: true }],
        })}
      />,
    );
    const profile = await screen.findByRole("region", { name: "What Keiko knows about you" });
    expect(await within(profile).findByText("A clipped profile fact")).toBeVisible();
    expect(screen.queryByTestId("memory-empty-state")).toBeNull();
    expect(
      screen.getAllByRole("status").filter((node) => node.textContent === "1 memory found"),
    ).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Delete everything" }));
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() =>
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    expect(within(dialog).getByText("1 entry will be deleted.")).toBeVisible();
    // #4698 review: deleting cannot take back what a running coding task already received.
    expect(dialog).toHaveAccessibleDescription(
      "1 entry will be deleted. A coding task that is already running keeps what it already received until its run ends.",
    );
    expect(
      request.mock.calls.filter(([, init]) => ![undefined, "GET"].includes(init?.method)),
    ).toEqual([]);
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Delete everything" }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", {
        name: "Delete everything",
      }),
    );
    expect(request).toHaveBeenCalledWith(
      "/api/memory/forget",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          acknowledged: true,
          selector: { kind: "all-in-window" },
          expectedRevision: revision,
        }),
      }),
    );
    const actions = writer.mock.calls
      .map(([, meta]) => meta?.stageReport)
      .filter((report) => report?.phase === "settled")
      .map((report) => report?.stage);
    expect(actions).toEqual(
      expect.arrayContaining([
        "memory window opened",
        "memory clear requested",
        "memory clear cancelled",
        "memory entries cleared",
      ]),
    );
    expect(JSON.stringify(writer.mock.calls)).not.toContain("A clipped profile fact");
    expect(JSON.stringify(writer.mock.calls)).not.toContain('"one"');
  } finally {
    request.mockRestore();
    resetClientDiagnosticWriter();
  }
});

it("keeps the deletion receipt visible when the refreshed list already has a new entry", async () => {
  const prior = makeRecord();
  const next = { ...prior, id: "mem-new" as MemoryId, body: "Likes checked examples." };
  const read = vi
    .fn()
    .mockResolvedValueOnce(makeListResponse([prior]))
    .mockResolvedValue(makeListResponse([next]));
  const request = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) =>
    Promise.resolve(
      Response.json(
        init?.method === "POST"
          ? {
              forgotten: true,
              memoryIds: [prior.id],
              count: 1,
              liveCodingSessionKeeps: "certain",
            }
          : String(input).includes("summary=clear")
            ? { count: 1, revision: "a".repeat(64) }
            : MEMORY_ALLOWED,
      ),
    ),
  );
  try {
    const user = userEvent.setup();
    render(<MemoriaVivaWindow fetchMemoriesImpl={read} />);
    expect(await screen.findByText(prior.body)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Delete everything" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete everything" }));

    expect(await screen.findByText(next.body)).toBeVisible();
    expect(screen.queryByText(prior.body)).toBeNull();
    const receipt = screen.getByText("The memories and unused proposals have been deleted.");
    expect(receipt).toBeVisible();
    expect(receipt.closest('[role="status"]')).toHaveTextContent(
      "A running coding task already received some of these memories.",
    );
  } finally {
    request.mockRestore();
  }
});

it.each([
  {
    outcome: "the preview count is zero",
    count: 0,
    message: "There are no memories or unused proposals to delete.",
  },
  {
    outcome: "the confirmation returns no IDs",
    count: 1,
    message: "The memories and unused proposals have been deleted.",
  },
])("refreshes an already-cleared window and profile when $outcome", async ({ count, message }) => {
  const record = makeRecord();
  const read = vi
    .fn()
    .mockResolvedValueOnce({
      ...makeListResponse([record]),
      profile: [{ memoryId: "pinned", text: "A stale profile fact", pinned: true }],
    })
    .mockResolvedValue(makeListResponse());
  const request = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation((input, init) =>
      Promise.resolve(
        Response.json(
          init?.method === "POST"
            ? { forgotten: true, memoryIds: [], count: 0 }
            : String(input).includes("summary=clear")
              ? { count, revision: "a".repeat(64) }
              : MEMORY_ALLOWED,
        ),
      ),
    );
  try {
    const user = userEvent.setup();
    render(<MemoriaVivaWindow fetchMemoriesImpl={read} />);
    expect(await screen.findByText(record.body)).toBeVisible();
    expect(screen.getByText("A stale profile fact")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Delete everything" }));
    if (count > 0) {
      const confirmation = await screen.findByRole("alertdialog");
      await user.click(within(confirmation).getByRole("button", { name: "Delete everything" }));
    }
    expect(await screen.findByText(message)).toBeVisible();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(record.body)).toBeNull();
    expect(screen.queryByText("A stale profile fact")).toBeNull();
  } finally {
    request.mockRestore();
  }
});

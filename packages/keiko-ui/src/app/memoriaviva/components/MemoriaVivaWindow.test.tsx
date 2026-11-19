import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type {
  MemoryListResponse,
  MemoryRecentCapturesResponse,
  MemoryDetailResponse,
} from "@/lib/memory-api";
import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts";
import { MemoriaVivaWindow } from "./MemoriaVivaWindow";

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

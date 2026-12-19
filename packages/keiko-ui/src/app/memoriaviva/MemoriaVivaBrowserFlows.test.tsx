// Issues #211 and #4214 — browser-tier MemoriaViva flows.
//
// The release branch uses Vitest + Testing Library as its browser-tier UI harness. These tests
// exercise the one-place journey of #4214 (find, correct, delete) in the same DOM event model used
// by the component tests.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { MemoryId, MemoryRecord } from "@oscharko-dev/keiko-contracts";
import { MemoriaVivaWindow } from "./components/MemoriaVivaWindow";
import { MemoryListContent } from "./components/MemoryList";
import { EditMemoryDialog } from "./components/EditMemoryDialog";
import { MemoryDetail } from "./components/MemoryDetail";
import { MemoryActions } from "./components/MemoryActions";
import type { MemoryListResponse } from "@/lib/memory-api";
import { ApiError } from "@/lib/api-shared-primitives";
import { resetClientDiagnosticWriter } from "@/lib/client-diagnostics";

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

function makeMemory(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: "mem-browser-1" as MemoryId,
    schemaVersion: "1",
    scope: { kind: "global" },
    type: "preference",
    body: "Prefer strict TypeScript in production code.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: 1_700_000_000_000,
      confidence: 0.87,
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

function listResponse(records: readonly MemoryRecord[]): MemoryListResponse {
  return { memories: records, total: records.length, limit: 50, offset: 0 };
}

describe("MemoriaViva browser-tier flows", () => {
  afterEach(() => {
    resetClientDiagnosticWriter();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(["immediate", "after Retry"] as const)(
    "offers a way back after an unchanged correction refusal is confirmed %s",
    async (confirmation) => {
      const user = userEvent.setup();
      const record = makeMemory({
        validity: { validFrom: 1_700_000_000_000, validUntil: 1_700_000_000_001 },
      });
      const read = vi.fn().mockResolvedValueOnce({ memory: record });
      if (confirmation === "after Retry")
        read.mockRejectedValueOnce(new ApiError("UNAVAILABLE", "read failed", 503));
      read.mockResolvedValue({ memory: record });
      const write = vi.fn(() =>
        Promise.resolve(
          Response.json(
            { error: { code: "CONFLICT", message: "memory cannot be edited" } },
            { status: 409 },
          ),
        ),
      );
      vi.stubGlobal("fetch", (path: string, init?: RequestInit): Promise<Response> => {
        if (path === `/api/memory/${record.id}/correct` && init?.method === "POST") return write();
        return Promise.resolve(Response.json({}, { status: 404 }));
      });
      render(<MemoryDetail id={record.id} fetchMemoryImpl={read} />);

      const trigger = await screen.findByRole("button", { name: "Correct this memory" });
      await user.click(trigger);
      const dialog = within(screen.getByRole("dialog", { name: "Correct memory" }));
      const body = dialog.getByRole("textbox", { name: "What Keiko knows" });
      await user.clear(body);
      await user.type(body, "My pending correction");
      await user.click(dialog.getByRole("button", { name: "Save" }));
      if (confirmation === "after Retry")
        await user.click(await dialog.findByRole("button", { name: "Retry" }));

      const back = await dialog.findByRole("button", { name: "Return to memory" });
      expect(body).toHaveValue("");
      expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();
      expect(dialog.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      expect(read).toHaveBeenCalledTimes(confirmation === "after Retry" ? 3 : 2);
      expect(write).toHaveBeenCalledOnce();
      await user.click(back);
      expect(screen.queryByRole("dialog", { name: "Correct memory" })).not.toBeInTheDocument();
      await waitFor(() => expect(trigger).toHaveFocus());
    },
  );

  it("covers search and empty-state behavior on the MemoriaViva route", async () => {
    const user = userEvent.setup();
    const fetchMemoriesImpl = vi.fn().mockResolvedValue(listResponse([]));
    const onQueryChange = vi.fn();

    render(
      <MemoryListContent
        query=""
        onQueryChange={onQueryChange}
        fetchMemoriesImpl={fetchMemoriesImpl}
        showWorkspaceBackLink
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId("memory-empty-state")).toBeInTheDocument();
    });
    expect(screen.getByText("No memories found")).toBeInTheDocument();

    // The search still dispatches through onQueryChange: the caller (a desktop window) owns what
    // happens next. It is the only filter left.
    await user.type(screen.getByRole("searchbox", { name: "Search" }), "x");
    await waitFor(() => {
      expect(onQueryChange).toHaveBeenLastCalledWith("x");
    });
  });

  it("covers the correct and delete controls without local file edits", async () => {
    const user = userEvent.setup();
    const record = makeMemory();
    const successor = makeMemory({
      id: "mem-browser-2" as MemoryId,
      body: "Prefer strict TypeScript and explicit return types.",
      updatedAt: record.updatedAt + 1,
    });
    const onSave = vi.fn();
    const correctMemoryImpl = vi.fn().mockResolvedValue({ memory: successor });

    const editView = render(
      <EditMemoryDialog
        record={record}
        onSave={onSave}
        onClose={vi.fn()}
        correctMemoryImpl={correctMemoryImpl}
      />,
    );

    await user.clear(screen.getByLabelText("What Keiko knows"));
    await user.type(screen.getByLabelText("What Keiko knows"), successor.body);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      expect(correctMemoryImpl).toHaveBeenCalledExactlyOnceWith(record.id, {
        body: successor.body,
        expectedUpdatedAt: record.updatedAt,
        expectedStatus: "accepted",
      });
      expect(onSave).toHaveBeenCalledWith(successor);
    });
    editView.unmount();

    const onRecordChange = vi.fn();
    const deleteImpl = vi
      .fn()
      .mockResolvedValue({ deleted: true as const, memoryIds: [successor.id], count: 1 });

    render(
      <MemoryActions record={successor} onRecordChange={onRecordChange} deleteImpl={deleteImpl} />,
    );

    // One click deletes: there is no confirmation step.
    await user.click(screen.getByRole("button", { name: "Delete this memory" }));

    await waitFor(() => {
      expect(deleteImpl).toHaveBeenCalledExactlyOnceWith(
        successor.id,
        undefined,
        successor.updatedAt,
      );
      expect(onRecordChange).toHaveBeenCalledWith(null, undefined);
    });
  });

  // The journey of #4214: a person who has never seen the window finds an entry, reads where it
  // came from, deletes it from its own page and lands somewhere sensible.
  it("opens an entry, deletes it from the detail view and hands focus to Back", async () => {
    const user = userEvent.setup();
    const record = makeMemory();
    const network = vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : (input as Request).url;
      if (init?.method === "DELETE") {
        return Promise.resolve(
          Response.json({ deleted: true, memoryId: record.id, memoryIds: [record.id], count: 1 }),
        );
      }
      return Promise.resolve(
        Response.json(url.includes("/api/memory/mem-browser-1") ? { memory: record } : {}),
      );
    });
    render(<MemoriaViva records={[record]} />);
    await user.click(await screen.findByRole("button", { name: /^Prefer strict TypeScript/ }));
    expect(await screen.findByText(/^Learned on /)).toBeInTheDocument();

    await user.click(await screen.findByRole("button", { name: "Delete this memory" }));

    expect(await screen.findByText("Memory removed")).toBeInTheDocument();
    expect(network).toHaveBeenCalledWith(
      "/api/memory/mem-browser-1",
      expect.objectContaining({
        method: "DELETE",
        body: JSON.stringify({ acknowledged: true, expectedUpdatedAt: record.updatedAt }),
      }),
    );
    await waitFor(() => {
      expect(screen.getByRole("button", { name: "Back to MemoriaViva" })).toHaveFocus();
    });
  });
});

function MemoriaViva({ records }: { readonly records: readonly MemoryRecord[] }): ReactNode {
  return <MemoriaVivaWindow fetchMemoriesImpl={vi.fn().mockResolvedValue(listResponse(records))} />;
}

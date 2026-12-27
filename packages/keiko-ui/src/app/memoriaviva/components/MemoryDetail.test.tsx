// Issues #211 and #4214 — tests for MemoryDetail: loading, error/retry, not-found, and the success
// state in plain words (when and where it was learned, the person's own words on request, no ids,
// scopes, confidence or model details).

import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticWriter,
} from "@/lib/client-diagnostics";
import { MemoryDetail } from "./MemoryDetail";
import { ApiError } from "@/lib/api-shared-primitives";
import { deferred } from "./__tests__/test-support";
import {
  correctMemory,
  deleteMemory,
  editMemory,
  type fetchMemory,
  type MemoryDetailResponse,
} from "@/lib/memory-api";
import { notifyMemoryVaultViewChange } from "@/lib/memory-vault-view-changes";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import type { MemoryRecord, MemoryId } from "@oscharko-dev/keiko-contracts";

// ---------------------------------------------------------------------------
// next/navigation + next/link mocks (required because MemoryDetail renders
// RecordHeader which contains a <Link> pointing back to /memoriaviva)
// ---------------------------------------------------------------------------

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  useSearchParams: () => ({ get: vi.fn().mockReturnValue(null) }),
}));

vi.mock("next/link", () => ({
  default: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

// ---------------------------------------------------------------------------
// MemoryActions mock — the component pulls in EditMemoryDialog which has its own heavy
// dependencies. Stub at the
// module boundary so tests stay fast and focused on MemoryDetail behaviour.
// ---------------------------------------------------------------------------

const memoryActions = vi.hoisted(() => ({
  useActual: false,
  onRecordChange: undefined as
    | ((
        updated: MemoryRecord | null,
        liveCodingSessionKeeps?: "certain" | "possible",
        startedEpoch?: number,
      ) => void)
    | undefined,
  textHidden: undefined as boolean | undefined,
  viewEpoch: undefined as (() => number) | undefined,
}));

vi.mock("./MemoryActions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MemoryActions")>();
  return {
    MemoryActions: (props: Parameters<typeof actual.MemoryActions>[0]) => {
      if (memoryActions.useActual) return <actual.MemoryActions {...props} />;
      memoryActions.onRecordChange = props.onRecordChange;
      memoryActions.textHidden = props.textHidden;
      memoryActions.viewEpoch = props.viewEpoch;
      return <div data-testid="memory-actions" />;
    },
  };
});

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function makeMemoryId(raw: string): MemoryId {
  return raw as MemoryId;
}

function makeRecord(overrides: Partial<MemoryRecord> = {}): MemoryRecord {
  return {
    id: makeMemoryId("mem-001"),
    schemaVersion: "1",
    scope: { kind: "global" },
    type: "preference",
    body: "Always use TypeScript strict mode.",
    provenance: {
      sourceKind: "explicit-user-instruction",
      capturedAt: 1_700_000_000_000,
      confidence: 0.75,
      sensitivity: "public",
      modelIdentity: { provider: "anthropic", modelId: "claude-opus-4" },
    },
    validity: { validFrom: 1_700_000_000_000 },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

function makeDetailResponse(record: MemoryRecord): MemoryDetailResponse {
  return { memory: record };
}

// ---------------------------------------------------------------------------
// fetchMemoryImpl helpers
// ---------------------------------------------------------------------------

function neverResolves(): Promise<MemoryDetailResponse> {
  return new Promise(() => undefined);
}

function resolvesWith(record: MemoryRecord) {
  return vi.fn().mockResolvedValue(makeDetailResponse(record));
}

function resolvesWithNull() {
  // The BFF returns { memory: null } when the record is not found.
  // MemoryDetail sets record = res.memory which becomes null.
  return vi.fn().mockResolvedValue({ memory: null } as unknown as MemoryDetailResponse);
}

function rejectsWith(message: string) {
  return vi.fn().mockRejectedValue(new Error(message));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

afterEach(() => {
  memoryActions.useActual = false;
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

it("reports opening the source words without the memory, evidence or source chat", async () => {
  const recorder = vi.fn<ClientDiagnosticWriter>();
  setClientDiagnosticWriter(recorder);
  // A standing clock: the reported duration must not depend on how busy the machine is.
  const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
  try {
    const base = makeRecord();
    const record = {
      ...base,
      sourceChatTitle: "Source chat fixture",
      provenance: {
        ...base.provenance,
        evidenceSpan: "Synthetic evidence words.",
        sourceSurface: "voice" as const,
      },
    };
    render(<MemoryDetail id={base.id} fetchMemoryImpl={resolvesWith(record)} />);
    const user = userEvent.setup();
    const control = await screen.findByRole("button", { name: /show what you said/i });
    recorder.mockClear();
    await user.click(control);
    const calls = recorder.mock.calls;
    expect(calls.map(([, meta]) => meta?.stageReport)).toEqual([
      { stage: "memory evidence shown", phase: "started", ordinal: 1 },
      { stage: "memory evidence shown", phase: "settled", ordinal: 1, durationMs: 0 },
    ]);
    const correlation = calls[0]?.[1]?.correlationId;
    expect(correlation).toEqual(expect.any(String));
    expect(calls[1]?.[1]?.correlationId).toBe(correlation);
    const evidence = JSON.stringify(calls);
    for (const privateValue of [
      record.id,
      record.body,
      record.provenance.evidenceSpan,
      record.sourceChatTitle,
    ]) {
      expect(evidence).not.toContain(privateValue);
    }
    await user.click(control);
    expect(recorder).toHaveBeenCalledTimes(2);
  } finally {
    clock.mockRestore();
    resetClientDiagnosticWriter();
  }
});

describe("MemoryDetail — loading state", () => {
  it("renders role=status with 'Loading memory...' while fetchImpl is pending", () => {
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={() => neverResolves()} />);

    const status = screen
      .getAllByRole("status")
      .find((node) => node.textContent === "Loading memory...");
    expect(status).toBeInTheDocument();
  });

  it("does NOT render role=alert or MemoryActions while still loading", () => {
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={() => neverResolves()} />);

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("memory-actions")).not.toBeInTheDocument();
  });
});

describe("MemoryDetail — live vault state", () => {
  it("keeps the selected record when a slower read returns for a prior selection", async () => {
    const first = makeRecord({ body: "Previous selection" });
    const second = makeRecord({ id: makeMemoryId("mem-002"), body: "Current selection" });
    const pending = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ memory: second });
    const { rerender } = render(<MemoryDetail id={first.id} fetchMemoryImpl={load} />);
    rerender(<MemoryDetail id={second.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(second.body)).toBeInTheDocument();

    await act(async () => {
      pending.resolve({ memory: first });
    });

    expect(screen.getByText(second.body)).toBeInTheDocument();
    expect(screen.queryByText(first.body)).not.toBeInTheDocument();
  });

  it("shows a confirmed edit instead of a prior in-flight detail read", async () => {
    const original = makeRecord({ body: "Use the original value" });
    const edited = {
      ...original,
      body: "Use the updated value",
      updatedAt: original.updatedAt + 1,
    };
    const pending = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ memory: edited });
    render(<MemoryDetail id={original.id} fetchMemoryImpl={load} />);

    await act(async () => {
      await editMemory(original.id, { body: edited.body }, async () => ({ memory: edited }));
      pending.resolve({ memory: original });
    });

    expect(screen.getByText(edited.body)).toBeInTheDocument();
    expect(screen.queryByText(original.body)).not.toBeInTheDocument();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps a saved correction when the read of the corrected entry settles before the render", async () => {
    const original = makeRecord({ body: "Before the correction" });
    const successor = makeRecord({ id: makeMemoryId("mem-002"), body: "After the correction" });
    const stale = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: original })
      .mockReturnValueOnce(stale.promise);
    render(<MemoryDetail id={original.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(original.body)).toBeInTheDocument();

    await act(async () => {
      // correctMemory announces the edit of the old entry before the dialog hands over the
      // successor, so a read of the old entry is already in flight when the successor arrives.
      const saved = await correctMemory(original.id, { body: successor.body }, async () => ({
        correction: successor,
      }));
      memoryActions.onRecordChange?.(saved.memory);
      stale.resolve({ memory: original });
    });

    expect(screen.getByText(successor.body)).toBeInTheDocument();
    expect(screen.queryByText(original.body)).not.toBeInTheDocument();
  });

  // #4698 review: a running Coding task keeps what it already received, so the removal never
  // promises more than holds.
  it.each([
    ["certain", "A running coding task already received this memory."],
    ["possible", "A running coding task may have received this memory."],
    [undefined, undefined],
  ] as const)(
    "says after a deletion whether a running Coding task keeps the memory (held: %s)",
    async (held, sentence) => {
      const record = makeRecord();
      render(<MemoryDetail id={record.id} fetchMemoryImpl={async () => ({ memory: record })} />);
      await screen.findByText(record.body);
      // The region is there before the deletion, so its outcome is announced (#4698 review).
      const status = screen.getAllByRole("status").find((node) => node.textContent === "");
      expect(status).toBeDefined();

      act(() => {
        memoryActions.onRecordChange?.(null, held);
      });

      expect(status).toHaveTextContent("The memory is deleted. No new chat or task will use it.");
      if (sentence === undefined) expect(status).not.toHaveTextContent(/coding task/u);
      else {
        // The warning is its own paragraph after the storage confirmation.
        const warning = within(status!).getByText(new RegExp(`^${sentence}`, "u"));
        expect(warning.tagName).toBe("P");
        expect(warning).toHaveTextContent("Stop the task in its Workbench");
      }
    },
  );

  // #4698 review: a record another tab deleted reads as removed, never as a failed load.
  it("shows a record another tab deleted as removed after the cross-tab reload", async () => {
    const record = makeRecord({ body: "Removed in another tab" });
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: record })
      .mockRejectedValueOnce(new ApiError("MEMORY_NOT_FOUND", "not found", 404));
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(record.body)).toBeInTheDocument();
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      expect(await screen.findByText("Memory removed")).toBeInTheDocument();
    } finally {
      otherTab.close();
    }
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByTestId("memory-actions")).not.toBeInTheDocument();
  });

  it("does not carry a deletion's running-task warning over to a record removed later elsewhere", async () => {
    const first = makeRecord({ body: "Deleted here" });
    const second = makeRecord({ id: makeMemoryId("mem-002"), body: "Deleted in another tab" });
    const load = vi.fn((id: MemoryId) =>
      id === second.id && load.mock.calls.length > 2
        ? Promise.reject(new ApiError("MEMORY_NOT_FOUND", "not found", 404))
        : Promise.resolve({ memory: id === second.id ? second : first }),
    );
    const { rerender } = render(<MemoryDetail id={first.id} fetchMemoryImpl={load} />);
    await screen.findByText(first.body);
    act(() => {
      memoryActions.onRecordChange?.(null, "certain");
    });
    expect(await screen.findByText(/coding task/u)).toBeInTheDocument();

    rerender(<MemoryDetail id={second.id} fetchMemoryImpl={load} />);
    await screen.findByText(second.body);
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      expect(await screen.findByText("Memory removed")).toBeInTheDocument();
    } finally {
      otherTab.close();
    }
    expect(screen.queryByText(/coding task/u)).not.toBeInTheDocument();
  });

  it("keeps stale text hidden behind the error when the cross-tab reload fails, until Retry reads it", async () => {
    const record = makeRecord({ body: "Before the other tab" });
    const changed = { ...record, body: "After the other tab", updatedAt: record.updatedAt + 1 };
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: record })
      .mockRejectedValueOnce(new ApiError("INTERNAL", "unavailable", 503))
      .mockResolvedValueOnce({ memory: changed });
    const user = userEvent.setup();
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(record.body)).toBeInTheDocument();
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      expect(await screen.findByRole("alert")).toBeInTheDocument();
    } finally {
      otherTab.close();
    }
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
    expect(screen.getByText("Memory content is unavailable")).toBeInTheDocument();
    // The actions show and edit no text the detail itself hides.
    expect(memoryActions.textHidden).toBe(true);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(changed.body)).toBeInTheDocument();
    expect(memoryActions.textHidden).toBe(false);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reads again instead of showing a write a newer invalidation superseded (#4698)", async () => {
    const record = makeRecord({ body: "Before the other tab" });
    const changed = { ...record, body: "After the other tab", updatedAt: record.updatedAt + 1 };
    const verify = deferred<MemoryDetailResponse>();
    const reread = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: record })
      .mockReturnValueOnce(verify.promise)
      .mockReturnValueOnce(reread.promise);
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(record.body)).toBeInTheDocument();
    const startedEpoch = memoryActions.viewEpoch?.();
    const otherTab = new BroadcastChannel("keiko-memory-vault-view");
    try {
      otherTab.postMessage("invalidated");
      await waitFor(() => expect(memoryActions.textHidden).toBe(true));
    } finally {
      otherTab.close();
    }
    act(() => {
      // A save that started before the other tab's change returns afterwards.
      memoryActions.onRecordChange?.(record, undefined, startedEpoch);
    });
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
    expect(memoryActions.textHidden).toBe(true);
    await waitFor(() => expect(load).toHaveBeenCalledTimes(3));
    await act(async () => {
      verify.resolve({ memory: record });
      reread.resolve({ memory: changed });
      await reread.promise;
    });
    expect(await screen.findByText(changed.body)).toBeInTheDocument();
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
  });

  it("reads a successor fresh when its save was superseded by a newer invalidation (#4698)", async () => {
    const record = makeRecord({ body: "Before the correction" });
    const successor = makeRecord({ id: makeMemoryId("mem-009"), body: "Corrected elsewhere too" });
    const fresh = deferred<MemoryDetailResponse>();
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: record })
      .mockResolvedValueOnce({ memory: record })
      .mockReturnValueOnce(fresh.promise);
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(record.body)).toBeInTheDocument();
    const startedEpoch = memoryActions.viewEpoch?.();
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
    act(() => {
      memoryActions.onRecordChange?.(
        { ...successor, body: "Saved under the old view" },
        undefined,
        startedEpoch,
      );
    });
    await waitFor(() => expect(load).toHaveBeenLastCalledWith(successor.id));
    expect(screen.queryByText("Saved under the old view")).not.toBeInTheDocument();
    await act(async () => {
      fresh.resolve({ memory: successor });
      await fresh.promise;
    });
    expect(await screen.findByText(successor.body)).toBeInTheDocument();
  });

  it("keeps the text hidden when the read after a Memory setting change fails (#4698)", async () => {
    const record = makeRecord({ body: "Shown before the setting change" });
    const load = vi
      .fn()
      .mockResolvedValueOnce({ memory: record })
      .mockRejectedValueOnce(new ApiError("INTERNAL", "unavailable", 503))
      .mockResolvedValueOnce({ memory: record });
    const user = userEvent.setup();
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(record.body)).toBeInTheDocument();
    act(() => {
      notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
    });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
    expect(memoryActions.textHidden).toBe(true);
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText(record.body)).toBeInTheDocument();
  });

  it("does not restore a confirmed deletion when a prior detail read settles", async () => {
    const original = makeRecord({ body: "Deleted live record" });
    const pending = deferred<MemoryDetailResponse>();
    render(<MemoryDetail id={original.id} fetchMemoryImpl={() => pending.promise} />);

    await act(async () => {
      await deleteMemory(original.id, async () => ({
        deleted: true,
        memoryId: original.id,
        memoryIds: [original.id],
        count: 1,
      }));
      pending.resolve({ memory: original });
    });

    expect(screen.getByText("Memory removed")).toBeInTheDocument();
    expect(screen.queryByText(original.body)).not.toBeInTheDocument();
    expect(screen.queryByTestId("memory-actions")).not.toBeInTheDocument();
  });

  it("keeps keyboard focus on the same Back control while the record is hidden and reread", async () => {
    const record = makeRecord({ pinned: true });
    const pending = deferred<MemoryDetailResponse>();
    const load = vi
      .fn<typeof fetchMemory>()
      .mockResolvedValueOnce({ memory: record })
      .mockReturnValueOnce(pending.promise);
    render(<MemoryDetail id={record.id} fetchMemoryImpl={load} onBack={vi.fn()} />);
    expect(await screen.findByText(record.body)).toBeInTheDocument();
    const back = screen.getByRole("button", { name: /back/i });
    back.focus();

    act(() => notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] }));
    expect(screen.queryByText(record.body)).not.toBeInTheDocument();
    expect(screen.queryByText("Pinned")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /back/i })).toBe(back);
    expect(back).toHaveFocus();

    await act(async () => pending.resolve({ memory: record }));
    expect(await screen.findByText(record.body)).toBeInTheDocument();
    expect(back).toHaveFocus();
  });

  it("keeps the record's frame when it is invalidated the moment it appears", async () => {
    const record = makeRecord();
    const load = vi
      .fn<typeof fetchMemory>()
      .mockResolvedValueOnce({ memory: record })
      .mockReturnValueOnce(new Promise<MemoryDetailResponse>(() => undefined));
    const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean | undefined };
    const before = actEnvironment.IS_REACT_ACT_ENVIRONMENT;
    // Outside act, React commits as in the browser: the change can arrive between the commit and
    // the passive effects that follow it.
    actEnvironment.IS_REACT_ACT_ENVIRONMENT = false;
    try {
      const shown = new Promise<void>((resolve) => {
        const observer = new MutationObserver(() => {
          if (screen.queryByText(record.body) === null) return;
          observer.disconnect();
          notifyMemoryVaultViewChange({ kind: "invalidated", ids: [] });
          resolve();
        });
        observer.observe(document.body, { subtree: true, childList: true, characterData: true });
      });
      render(<MemoryDetail id={record.id} fetchMemoryImpl={load} onBack={vi.fn()} />);
      await shown;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(load).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: /back/i })).toBeInTheDocument();
    } finally {
      actEnvironment.IS_REACT_ACT_ENVIRONMENT = before;
    }
  });

  it("returns focus from the portaled editor to Back when the edited record is removed", async () => {
    memoryActions.useActual = true;
    const record = makeRecord();
    const user = userEvent.setup();
    render(<MemoryDetail id={record.id} fetchMemoryImpl={resolvesWith(record)} onBack={vi.fn()} />);
    await user.click(await screen.findByRole("button", { name: /correct this memory/i }));
    const dialog = screen.getByRole("dialog");
    expect(screen.getByRole("article")).not.toContainElement(dialog);
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));

    act(() => notifyMemoryVaultViewChange({ kind: "removed", ids: [record.id] }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText("Memory removed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /back/i })).toHaveFocus();
  });

  it.each([true, false])(
    "restores focus after a removal only when the detail owned it (inside: %s)",
    async (inside) => {
      const record = makeRecord();
      render(
        <>
          <input aria-label="Other chat" />
          <MemoryDetail id={record.id} fetchMemoryImpl={resolvesWith(record)} onBack={vi.fn()} />
        </>,
      );
      expect(await screen.findByText(record.body)).toBeInTheDocument();
      const chatInput = screen.getByRole("textbox", { name: "Other chat" });
      const back = screen.getByRole("button", { name: /back/i });
      (inside ? back : chatInput).focus();
      await act(async () => {
        await deleteMemory(record.id, async () => ({
          deleted: true,
          memoryId: record.id,
          memoryIds: [record.id],
          count: 1,
        }));
      });
      expect(screen.getByText("Memory removed")).toBeInTheDocument();
      expect(inside ? screen.getByRole("button", { name: /back/i }) : chatInput).toHaveFocus();
    },
  );

  it("does not reopen a deleted detail when an earlier edit confirmation arrives later", async () => {
    const original = makeRecord({ body: "Before the edit" });
    const edited = { ...original, body: "Earlier edit result" };
    const pending = deferred<MemoryDetailResponse>();
    const load = resolvesWith(original);
    render(<MemoryDetail id={original.id} fetchMemoryImpl={load} />);
    expect(await screen.findByText(original.body)).toBeInTheDocument();
    const editing = editMemory(original.id, { body: edited.body }, () => pending.promise);

    await act(async () => {
      await deleteMemory(original.id, async () => ({
        deleted: true,
        memoryId: original.id,
        memoryIds: [original.id],
        count: 1,
      }));
      pending.resolve({ memory: edited });
      await editing;
    });

    expect(screen.getByText("Memory removed")).toBeInTheDocument();
    expect(screen.queryByText(original.body)).not.toBeInTheDocument();
    expect(screen.queryByText(edited.body)).not.toBeInTheDocument();
    expect(load).toHaveBeenCalledOnce();
  });
});

describe("MemoryDetail — error state", () => {
  it("renders role=alert with the rejection message when fetchImpl rejects", async () => {
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={rejectsWith("network timeout")} />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    // A plain sentence, never the server text or a code.
    expect(screen.getByRole("alert")).toHaveTextContent("Something went wrong. Try again.");
    expect(screen.queryByText(/network timeout/i)).toBeNull();
  });

  it("renders a Retry button in the error state", async () => {
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={rejectsWith("fetch failed")} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    });
  });

  it("clicking Retry re-invokes fetchImpl (called twice total)", async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new Error("first failure"))
      .mockRejectedValue(new Error("second failure"));

    const user = userEvent.setup();
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={fetchMock} />);

    await waitFor(() => {
      expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
    });
    await user.click(screen.getByRole("button", { name: /retry/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });

  it("does NOT render MemoryActions in the error state", async () => {
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={rejectsWith("some error")} />);

    await waitFor(() => {
      expect(screen.getByRole("alert")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("memory-actions")).not.toBeInTheDocument();
  });
});

describe("MemoryDetail — not-found state", () => {
  it("renders 'Memory not found' when fetchImpl resolves to null record", async () => {
    render(<MemoryDetail id="mem-missing" fetchMemoryImpl={resolvesWithNull()} />);

    await waitFor(() => {
      expect(screen.getByText("Memory not found")).toBeInTheDocument();
    });
  });

  it("does NOT render MemoryActions when record is null", async () => {
    render(<MemoryDetail id="mem-missing" fetchMemoryImpl={resolvesWithNull()} />);

    await waitFor(() => {
      expect(screen.getByText("Memory not found")).toBeInTheDocument();
    });
    expect(screen.queryByTestId("memory-actions")).not.toBeInTheDocument();
  });
});

describe("MemoryDetail — success state", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the record body text", async () => {
    const record = makeRecord({ body: "Always use TypeScript strict mode." });
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(record)} />);

    expect(await screen.findByText("Always use TypeScript strict mode.")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent("Memory");
    expect(screen.getByTestId("memory-actions")).toBeInTheDocument();
  });

  it("uses the project-standard Back button text in the desktop detail header", async () => {
    const onBack = vi.fn();
    render(
      <MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(makeRecord())} onBack={onBack} />,
    );

    const back = await screen.findByRole("button", { name: "Back" });
    expect(back).toHaveClass("mc-back-link");
    expect(back).not.toHaveTextContent("←");
  });

  it("tells when and where it was learned in words and shows no ids, scopes, scores or models", async () => {
    const record = makeRecord({
      scope: { kind: "workspace", workspaceId: "ws-secret" as never },
      tags: ["release"],
      staleReason: "internal stale marker",
      provenance: {
        sourceKind: "explicit-user-instruction",
        sourceConversationId: "conv-secret-id" as never,
        capturedAt: Date.UTC(2026, 2, 3, 12),
        confidence: 0.75,
        sensitivity: "confidential",
        modelIdentity: { provider: "anthropic", modelId: "claude-opus-4" },
        captureRationale: "internal rationale",
      },
    });
    const { container } = render(
      <MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(record)} />,
    );

    expect(await screen.findByText(/^Learned in a chat on /)).toBeInTheDocument();
    expect(screen.getByText("You asked Keiko to remember it")).toBeInTheDocument();
    const text = container.textContent;
    for (const hidden of [
      "mem-001",
      "ws-secret",
      "conv-secret-id",
      "explicit-user-instruction",
      "75%",
      "claude-opus-4",
      "internal rationale",
      "internal stale marker",
      "release",
      "Confidential",
    ]) {
      expect(text).not.toContain(hidden);
    }
  });

  it("shows the person's own words only on request", async () => {
    const user = userEvent.setup();
    const record = makeRecord({
      provenance: {
        sourceKind: "explicit-user-instruction",
        capturedAt: 1_700_000_000_000,
        confidence: 0.9,
        sensitivity: "public",
        evidenceSpan: "I always want short answers.",
      },
    });
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(record)} />);

    const toggle = await screen.findByRole("button", { name: "Show what you said" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("I always want short answers.")).not.toBeVisible();

    await user.click(toggle);

    expect(screen.getByRole("button", { name: "Hide what you said" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByText("I always want short answers.")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Hide what you said" }));
    expect(screen.queryByText("I always want short answers.")).not.toBeVisible();
  });

  it("offers no evidence control when the record carries none", async () => {
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(makeRecord())} />);
    await screen.findByTestId("memory-actions");
    expect(screen.queryByRole("button", { name: /what you said/i })).toBeNull();
  });

  it("marks an old proposed record as not used", async () => {
    render(
      <MemoryDetail
        id="mem-001"
        fetchMemoryImpl={resolvesWith(makeRecord({ status: "proposed" }))}
      />,
    );
    expect(await screen.findByText(/Keiko does not use this/)).toBeInTheDocument();
    expect(screen.getByText("Global")).toBeVisible();
  });

  it("does not say a kept record is unused", async () => {
    render(<MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(makeRecord())} />);
    await screen.findByTestId("memory-actions");
    expect(screen.queryByText(/Keiko does not use this/)).toBeNull();
  });

  it("shows a pinned badge for a pinned record", async () => {
    render(
      <MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(makeRecord({ pinned: true }))} />,
    );
    expect(await screen.findByText("Pinned")).toBeInTheDocument();
  });

  it("renders in German with the informal tone when the locale is German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const record = makeRecord({
      provenance: {
        sourceKind: "explicit-user-instruction",
        sourceConversationId: "conv-1" as never,
        capturedAt: 1_700_000_000_000,
        confidence: 0.9,
        sensitivity: "public",
        evidenceSpan: "Bitte kurz.",
      },
    });
    render(
      <I18nProvider>
        <MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(record)} onBack={vi.fn()} />
      </I18nProvider>,
    );

    expect(
      await screen.findByRole("heading", { level: 1, name: "Erinnerung" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zurück" })).toBeInTheDocument();
    expect(await screen.findByRole("region", { name: "Woher Keiko das weiß" })).toBeInTheDocument();
    expect(screen.getByText(/^Im Chat gelernt am /)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Zeig, was du gesagt hast" })).toBeInTheDocument();
  });

  it("has no accessibility violations, with the evidence open", async () => {
    const user = userEvent.setup();
    const record = makeRecord({
      provenance: {
        sourceKind: "explicit-user-instruction",
        capturedAt: 1_700_000_000_000,
        confidence: 0.9,
        sensitivity: "public",
        evidenceSpan: "I always want short answers.",
      },
    });
    const { container } = render(
      <MemoryDetail id="mem-001" fetchMemoryImpl={resolvesWith(record)} onBack={vi.fn()} />,
    );
    await user.click(await screen.findByRole("button", { name: "Show what you said" }));
    expect(await axe(container)).toHaveNoViolations();
  });
});

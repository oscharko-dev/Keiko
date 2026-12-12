import { StrictMode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "@/lib/client-diagnostics";
import { AddRepositoryDialog } from "./AddRepositoryDialog";
import { DEFAULT_GIT_CLIENT, type GitClientSeam } from "./git-client-seam";

const PROJECT = {
  path: "/repos/alpha",
  name: "alpha",
  favorite: false,
  createdAt: 0,
  lastOpenedAt: 0,
  available: true,
  workspaceAvailable: true,
};

type AddMode = "open" | "clone";

function pendingProject(): {
  promise: Promise<{ project: typeof PROJECT }>;
  resolve: (value: { project: typeof PROJECT }) => void;
  reject: (reason: unknown) => void;
} {
  let resolve!: (value: { project: typeof PROJECT }) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<{ project: typeof PROJECT }>((accept, refuse) => {
    resolve = accept;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function submitRepository(mode: AddMode): void {
  if (mode === "open") {
    fireEvent.change(screen.getByLabelText("Local repository path"), {
      target: { value: PROJECT.path },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open repository" }));
    return;
  }
  fireEvent.change(screen.getByLabelText("Repository URL"), {
    target: { value: "https://example.test/private/repo.git" },
  });
  fireEvent.change(screen.getByLabelText("Clone to folder"), {
    target: { value: PROJECT.path },
  });
  fireEvent.click(screen.getAllByRole("button", { name: "Clone repository" }).at(-1)!);
}

function renderDialog(
  mode: AddMode,
  client: GitClientSeam,
): {
  onAdded: ReturnType<typeof vi.fn>;
  onClose: ReturnType<typeof vi.fn>;
  unmount: () => void;
} {
  const onAdded = vi.fn();
  const onClose = vi.fn();
  const view = render(
    <StrictMode>
      <AddRepositoryDialog client={client} initialMode={mode} onAdded={onAdded} onClose={onClose} />
    </StrictMode>,
  );
  return { onAdded, onClose, unmount: view.unmount };
}

afterEach(resetClientDiagnosticWriter);

describe.each<AddMode>(["open", "clone"])("AddRepositoryDialog lifecycle: %s", (mode) => {
  it("applies a successful response after StrictMode replays the mount effect", async () => {
    const diagnostic = vi.fn<(message: string, meta?: ClientDiagnosticMeta) => void>();
    setClientDiagnosticWriter(diagnostic);
    const pending = pendingProject();
    const request = vi.fn(() => pending.promise);
    const view = renderDialog(mode, {
      ...DEFAULT_GIT_CLIENT,
      registerRepository: request,
      cloneRepository: request,
    });
    submitRepository(mode);
    expect(screen.getByRole("button", { name: "Adding…" })).toBeDisabled();
    await act(async () => pending.resolve({ project: PROJECT }));
    expect(view.onAdded).toHaveBeenCalledExactlyOnceWith(PROJECT);
    expect(view.onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Adding…" })).not.toBeInTheDocument();
    // Modal stages use their own correlation ids on the same diagnostic sink.
    const operations = diagnostic.mock.calls.filter(
      ([, meta]) => meta?.gitClientOperation !== undefined,
    );
    const correlationId = operations[0]?.[1]?.correlationId;
    expect(correlationId).toEqual(expect.any(String));
    expect(request).toHaveBeenCalledWith(
      expect.any(Object),
      correlationId,
      // Only a clone streams progress and can be stopped; opening a folder is one plain request.
      ...(mode === "clone" ? [expect.objectContaining({ signal: expect.any(AbortSignal) })] : []),
    );
    expect(operations.map((call) => call[1]?.gitClientOperation?.outcome)).toEqual([
      "started",
      "succeeded",
    ]);
    expect(operations[1]?.[1]?.correlationId).toBe(correlationId);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(PROJECT.path);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("example.test");
    expect(diagnostic).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        gitClientOperation: expect.objectContaining({ outcome: "discarded-succeeded" }),
      }),
    );
  });

  it("shows a rejected response and permits retry after StrictMode replays the mount effect", async () => {
    const diagnostic = vi.fn<(message: string, meta?: ClientDiagnosticMeta) => void>();
    setClientDiagnosticWriter(diagnostic);
    const pending = pendingProject();
    const request = vi.fn(() => pending.promise);
    const view = renderDialog(mode, {
      ...DEFAULT_GIT_CLIENT,
      registerRepository: request,
      cloneRepository: request,
    });
    submitRepository(mode);
    await act(async () => pending.reject(new ApiError("INTERNAL", "Registration failed", 500)));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Keiko could not add this repository. Try again.",
    );
    expect(screen.queryByRole("button", { name: "Adding…" })).not.toBeInTheDocument();
    expect(view.onAdded).not.toHaveBeenCalled();
    expect(view.onClose).not.toHaveBeenCalled();
    const operations = diagnostic.mock.calls.filter(
      ([, meta]) => meta?.gitClientOperation !== undefined,
    );
    expect(operations.map((call) => call[1]?.gitClientOperation?.outcome)).toEqual([
      "started",
      "failed",
    ]);
    expect(operations[1]?.[1]).toMatchObject({
      correlationId: operations[0]?.[1]?.correlationId,
      gitClientOperation: { outcome: "failed" },
      errorKind: "internal",
      errorEvidence: { errorClass: "ApiError" },
    });
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("Registration failed");
    request.mockResolvedValueOnce({ project: PROJECT });
    await act(async () => submitRepository(mode));
    expect(request).toHaveBeenCalledTimes(2);
    expect(view.onAdded).toHaveBeenCalledExactlyOnceWith(PROJECT);
  });

  it("still discards a successful response after a real unmount", async () => {
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const pending = pendingProject();
    const request = vi.fn(() => pending.promise);
    const view = renderDialog(mode, {
      ...DEFAULT_GIT_CLIENT,
      registerRepository: request,
      cloneRepository: request,
    });
    submitRepository(mode);
    view.unmount();
    await act(async () => pending.resolve({ project: PROJECT }));
    expect(view.onAdded).not.toHaveBeenCalled();
    expect(view.onClose).not.toHaveBeenCalled();
    expect(diagnostic).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        gitClientOperation: {
          operation: mode === "open" ? "repository-register" : "repository-clone",
          outcome: "discarded-succeeded",
        },
      }),
    );
  });
});

describe("AddRepositoryDialog while a clone runs (#4659 finding 29)", () => {
  function startClone(): ReturnType<typeof renderDialog> & { abort: () => boolean } {
    const pending = pendingProject();
    let signal: AbortSignal | undefined;
    const cloneRepository = vi.fn((_input, _id, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      return pending.promise;
    });
    const view = renderDialog("clone", {
      ...DEFAULT_GIT_CLIENT,
      cloneRepository: cloneRepository as unknown as GitClientSeam["cloneRepository"],
    });
    submitRepository("clone");
    return { ...view, abort: () => signal?.aborted === true };
  }

  it("ignores Escape and a backdrop click, so a long clone is not aborted silently", () => {
    const view = startClone();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    const overlay = screen.getByRole("dialog").parentElement;
    if (overlay === null) throw new Error("the dialog has no overlay");
    fireEvent.pointerDown(overlay);
    expect(view.onClose).not.toHaveBeenCalled();
    expect(view.abort()).toBe(false);
  });

  it("still lets the person cancel it explicitly", () => {
    const view = startClone();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(view.onClose).toHaveBeenCalledOnce();
  });

  it("stays open with the notice when filters were skipped, and closes on Done", async () => {
    const cloneRepository = vi.fn(() =>
      Promise.resolve({ project: PROJECT, notice: "filters-skipped" as const }),
    );
    const view = renderDialog("clone", {
      ...DEFAULT_GIT_CLIENT,
      cloneRepository: cloneRepository as unknown as GitClientSeam["cloneRepository"],
    });
    submitRepository("clone");
    await screen.findByText(/pointer files/u);
    expect(view.onAdded).not.toHaveBeenCalled();
    expect(view.onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(view.onAdded).toHaveBeenCalledExactlyOnceWith(PROJECT);
    expect(view.onClose).toHaveBeenCalledOnce();
  });
});

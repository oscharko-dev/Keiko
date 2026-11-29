import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES,
  CODING_WORKBENCH_PROMPT_REFERENCES_MAX,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

const searchMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, fetchFilesSearch: searchMock };
});

import { Harness, ROOT, actions, searchResult, textbox } from "./_composerPromptTestSupport";

// 2026-11-29 owner order: images reach the Workbench composer by the button, by a drop and by a
// paste, as in the chat; each is sent with the prompt as an attached file the server checks.

const IMAGE_MODEL: ModelCapability = {
  id: "gemma-image",
  kind: "chat",
  contextWindow: 128_000,
  maxOutputTokens: 16_384,
  toolCalling: true,
  structuredOutput: true,
  streaming: true,
  supportsImageInput: true,
  supportsDocumentInput: false,
  workflowEligible: true,
  costClass: "medium",
  latencyClass: "standard",
  throughputHint: "standard",
  preferredUseCases: ["Coding"],
  knownLimitations: [],
  reasoningEfforts: [],
};

const TEXT_MODEL: ModelCapability = { ...IMAGE_MODEL, id: "text-only", supportsImageInput: false };
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function png(name = "image.png", bytes: Uint8Array<ArrayBuffer> = PNG_BYTES): File {
  return new File([bytes], name, { type: "image/png" });
}

function renderComposer(
  model: ModelCapability = IMAGE_MODEL,
  runState = "idle" as const,
): {
  readonly taskActions: ReturnType<typeof actions>;
} {
  const taskActions = actions();
  render(
    <Harness
      runState={runState}
      taskActions={taskActions}
      initialDraft="What does this screenshot show?"
      overrides={{ models: [model], selectedModelId: model.id }}
      clearButton
    />,
  );
  return { taskActions };
}

async function paste(files: readonly File[]): Promise<void> {
  await act(async () => {
    fireEvent.paste(textbox(), { clipboardData: { files, items: [], getData: (): string => "" } });
    await Promise.resolve();
  });
}

beforeEach(() => {
  searchMock.mockReset();
  searchMock.mockResolvedValue({ root: "/", query: "", results: [], truncated: false });
  let next = 0;
  vi.stubGlobal("URL", {
    ...URL,
    createObjectURL: vi.fn(() => `blob:preview-${String((next += 1))}`),
    revokeObjectURL: vi.fn(),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("attaching images to a Workbench prompt", () => {
  it("shows a pasted screenshot as a chip and sends its bytes with the task", async () => {
    const { taskActions } = renderComposer();
    await paste([png()]);
    await waitFor(() => {
      expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("image.png");
    });
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart).toHaveBeenCalledWith("What does this screenshot show?", {
      references: [
        {
          attached: { name: "image.png", data: Buffer.from(PNG_BYTES).toString("base64") },
        },
      ],
    });
    // An accepted prompt empties the draft and takes its files along; the next starts without them.
    fireEvent.click(screen.getByRole("button", { name: /Clear draft from outside/ }));
    await waitFor(() => {
      expect(screen.queryByRole("list", { name: /attach/i })).toBeNull();
    });
  });

  // Audit 2026-11-29: a refused or failed send keeps the draft, and its files stay with it.
  it("keeps the files of a send that was not accepted, for another try", async () => {
    const { taskActions } = renderComposer();
    await paste([png("kept.png")]);
    await screen.findByText("kept.png");
    fireEvent.submit(textbox().closest("form")!);
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("kept.png");
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart).toHaveBeenCalledTimes(2);
    expect(taskActions.onStart.mock.calls[1]?.[1]?.references).toHaveLength(1);
  });

  it("sends a file name the contract admits, whatever the file was called", async () => {
    const { taskActions } = renderComposer();
    await paste([png("shots\\a\u0007.png")]);
    await screen.findByText("shots_a.png");
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
      { attached: { name: "shots_a.png", data: Buffer.from(PNG_BYTES).toString("base64") } },
    ]);
  });

  it("offers the attach button for an image model and attaches what it picks", async () => {
    const { taskActions } = renderComposer();
    const button = screen.getByRole("button", { name: "Attach file" });
    const input = button.previousElementSibling as HTMLInputElement;
    expect(input.accept).toBe("image/png,image/jpeg,image/gif,image/webp");
    await act(async () => {
      fireEvent.change(input, { target: { files: [png("diagram.png")] } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("diagram.png");
    });
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toHaveLength(1);
  });

  it("takes a dropped image like a pasted one", async () => {
    renderComposer();
    act(() => {
      window.dispatchEvent(
        Object.assign(new Event("dragenter"), { dataTransfer: { types: ["Files"] } }),
      );
    });
    const zone = document.querySelector(".attach-drop-zone");
    expect(zone).not.toBeNull();
    await act(async () => {
      fireEvent.drop(zone!, { dataTransfer: { files: [png("dropped.png")] } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("dropped.png");
    });
  });

  it("offers nothing to attach to a model without image input, and refuses a paste there", async () => {
    const { taskActions } = renderComposer(TEXT_MODEL);
    expect(screen.queryByRole("button", { name: "Attach file" })).toBeNull();
    await paste([png()]);
    expect(screen.queryByRole("list", { name: /attach/i })).toBeNull();
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart).toHaveBeenCalledWith("What does this screenshot show?");
  });

  it("names why a file was not added, and keeps the ones that fit", async () => {
    renderComposer();
    await paste([png("ok.png"), new File(["x"], "notes.txt", { type: "text/plain" })]);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("This file type cannot be attached here");
    });
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("ok.png");
  });

  it("refuses an image it cannot draw smaller than one attachment's bound", async () => {
    renderComposer();
    const large = new Uint8Array(CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES + 1);
    large.set(PNG_BYTES);
    // jsdom has no image decoder, so the oversized picture cannot be drawn smaller.
    await paste([png("huge.png", large)]);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("larger than 512 KiB");
    });
  });

  it("holds at most the files one prompt may carry", async () => {
    renderComposer();
    const many = Array.from({ length: CODING_WORKBENCH_PROMPT_REFERENCES_MAX + 1 }, (_, index) =>
      png(`shot-${String(index)}.png`),
    );
    await paste(many);
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("at most 16 files");
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(CODING_WORKBENCH_PROMPT_REFERENCES_MAX);
  });

  // Review 2026-11-29: a screenshot still being prepared was left behind by a prompt sent at once,
  // and then rode along with the next one.
  it("holds a send until the added files are prepared", async () => {
    const { taskActions } = renderComposer();
    fireEvent.paste(textbox(), {
      clipboardData: { files: [png("late.png")], items: [], getData: (): string => "" },
    });
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart).not.toHaveBeenCalled();
    expect(
      screen.getByText("Your files are still being prepared. Send again in a moment."),
    ).toBeInTheDocument();
    await screen.findByText("late.png");
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toHaveLength(1);
  });

  // Review 2026-11-29: accepting a prompt cleared a file added while it was on its way.
  it("keeps a file added after the send for the next prompt", async () => {
    renderComposer();
    await paste([png("sent.png")]);
    await screen.findByText("sent.png");
    fireEvent.submit(textbox().closest("form")!);
    await paste([png("next.png")]);
    await screen.findByText("next.png");
    fireEvent.click(screen.getByRole("button", { name: /Clear draft from outside/ }));
    await waitFor(() => {
      expect(screen.queryByText("sent.png")).toBeNull();
    });
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("next.png");
  });

  // Review 2026-11-29: workspace references and attached files share the prompt's one bound.
  it.each([
    [CODING_WORKBENCH_PROMPT_REFERENCES_MAX - 1, true],
    [CODING_WORKBENCH_PROMPT_REFERENCES_MAX, false],
  ])("with %i workspace files beside one attached file, sends: %s", async (count, sends) => {
    const paths = Array.from({ length: count }, (_, index) => `f${String(index)}.ts`);
    searchMock.mockImplementation((_root: string, query: string) =>
      Promise.resolve({
        root: ROOT,
        query,
        results: paths
          .filter((path) => path === query || path.startsWith(`${query}.`))
          .map((path) => searchResult(path)),
        truncated: false,
        scannedFileCount: paths.length,
      }),
    );
    const { taskActions } = renderComposer();
    const user = userEvent.setup();
    await user.click(textbox());
    for (const path of paths) {
      await user.type(textbox(), ` @${path.replace(/\.ts$/u, "")}`);
      await screen.findByRole("button", { name: `Reference ${path}` });
      await user.keyboard("{Enter}");
    }
    await paste([png("shot.png")]);
    await screen.findByText("shot.png");
    fireEvent.submit(textbox().closest("form")!);
    if (sends) {
      expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toHaveLength(count + 1);
      return;
    }
    expect(taskActions.onStart).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("at most 16 files");
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("shot.png");
  });

  it("removes a chip with its remove button", async () => {
    renderComposer();
    await paste([png("one.png")]);
    const remove = await screen.findByRole("button", { name: /one\.png/ });
    fireEvent.click(remove);
    expect(screen.queryByRole("list", { name: /attach/i })).toBeNull();
  });
});

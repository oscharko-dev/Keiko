import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { openComposerMenu } from "../../composer/_composerMenuTestSupport";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";
import {
  CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES,
  CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES,
  CODING_WORKBENCH_PROMPT_REFERENCES_MAX,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

const searchMock = vi.hoisted(() => vi.fn());
const readTextMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api")>();
  return { ...actual, fetchFilesSearch: searchMock, readAttachmentText: readTextMock };
});

import { StrictMode, createRef, type ReactElement, type ReactNode } from "react";
import { setClientDiagnosticWriter, resetClientDiagnosticWriter } from "@/lib/client-diagnostics";
import type { ClientDiagnosticMeta } from "@/lib/client-diagnostics";
import { sha256Hex } from "../../hooks/canonical-voice-hasher-runtime";
import { Harness, ROOT, actions, searchResult, textbox } from "./_composerPromptTestSupport";
import { useCodingWorkbenchAttachments } from "./useCodingWorkbenchAttachments";
import type { ComposerHandle } from "./CodingWorkbenchSections";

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
// A PNG whose header names a 4 × 3 picture: the composer reads that size before anything decodes it.
const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 4,
  0, 0, 0, 3, 8, 6, 0, 0, 0,
]);

function png(name = "image.png", bytes: Uint8Array<ArrayBuffer> = PNG_BYTES): File {
  return new File([bytes], name, { type: "image/png" });
}

function renderComposer(
  model: ModelCapability = IMAGE_MODEL,
  runState = "idle" as const,
): {
  readonly taskActions: ReturnType<typeof actions>;
  readonly handle: { readonly current: ComposerHandle | null };
} {
  const taskActions = actions();
  const handle = createRef<ComposerHandle>();
  render(
    <Harness
      runState={runState}
      taskActions={taskActions}
      initialDraft="What does this screenshot show?"
      overrides={{ models: [model], selectedModelId: model.id }}
      clearButton
      handle={handle}
    />,
  );
  return { taskActions, handle };
}

const attachedNames = (references: readonly unknown[] | undefined): readonly string[] =>
  (references ?? []).flatMap((one) =>
    typeof one === "object" && one !== null && "attached" in one
      ? [(one as { attached: { name: string } }).attached.name]
      : [],
  );

/** A picture whose bytes arrive only when the test lets them. */
function deferredPng(name: string): { readonly file: File; readonly release: () => void } {
  const file = png(name);
  let release = (): void => undefined;
  const bytes = new Promise<ArrayBuffer>((resolve) => {
    release = (): void => resolve(PNG_BYTES.buffer);
  });
  Object.defineProperty(file, "arrayBuffer", { value: () => bytes });
  return { file, release: () => release() };
}

/** The file's card once the model gets its text; the card keeps the name the person knows. */
async function cardSentAsText(name: string, timeout = 1000): Promise<void> {
  const sentAsText = (): void => {
    expect(screen.getByText(name).closest("li")).toHaveAttribute("data-sent-as", "text");
  };
  await waitFor(sentAsText, { timeout });
}

async function paste(files: readonly File[]): Promise<void> {
  await act(async () => {
    fireEvent.paste(textbox(), { clipboardData: { files, items: [], getData: (): string => "" } });
    await Promise.resolve();
  });
}

beforeEach(() => {
  readTextMock.mockReset();
  readTextMock.mockResolvedValue({ outcome: "unsupported-format" });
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

describe("files of a held draft", () => {
  // Review of #4923: only typing was locked; files could still be added to and removed from a draft
  // whose task is not on screen.
  it("neither takes nor removes a file, and refuses a Retry's references", async () => {
    const handle = createRef<ComposerHandle>();
    const composer = (draftHeld: boolean): ReactElement => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="What does this screenshot show?"
        overrides={{ models: [IMAGE_MODEL], selectedModelId: IMAGE_MODEL.id, draftHeld }}
        handle={handle}
      />
    );
    const { rerender } = render(composer(false));
    await paste([png("kept.png")]);
    expect(await screen.findByRole("button", { name: /remove.*kept\.png/iu })).toBeVisible();
    rerender(composer(true));
    expect(screen.getByText("kept.png")).toBeVisible();
    expect(screen.queryByRole("button", { name: /remove.*kept\.png/iu })).toBeNull();
    expect(screen.queryByRole("button", { name: /attach/iu })).toBeNull();
    // Nothing is said before anything is pasted.
    expect(screen.queryByText(/takes no files at the moment/u)).toBeNull();
    await paste([png("late.png")]);
    expect(screen.queryByRole("button", { name: /remove.*late\.png/iu })).toBeNull();
    // The pasted file is refused by name; it does not vanish without a word.
    expect(screen.getByText("late.png was not attached.")).toBeVisible();
    expect(screen.getByText(/takes no files at the moment/u)).toBeVisible();
    expect(handle.current?.retryReferences()).toBeUndefined();
    rerender(composer(false));
    expect(screen.queryByText(/takes no files at the moment/u)).toBeNull();
    expect(screen.getByRole("button", { name: /remove.*kept\.png/iu })).toBeVisible();
    // Held again later, the old refusal does not come back.
    rerender(composer(true));
    expect(screen.queryByText("late.png was not attached.")).toBeNull();
  });
});

describe("a refused paste once files are taken again", () => {
  it("is not said in any render after that", () => {
    const seen: (string | undefined)[] = [];
    const hook = renderHook(
      ({ enabled }: { readonly enabled: boolean }) => {
        const files = useCodingWorkbenchAttachments({ enabled, model: IMAGE_MODEL });
        if (enabled) seen.push(files.rejection);
        return files;
      },
      { initialProps: { enabled: false } },
    );
    act(() => hook.result.current.add([png("aside.png")]));
    expect(hook.result.current.rejection).toBe("off");
    hook.rerender({ enabled: true });
    expect(seen).not.toContain("off");
    expect(seen.length).toBeGreaterThan(0);
  });
});

describe("a refused paste once another draft is shown", () => {
  it.each(["owner", "shown"] as const)("is not said in any render of the new %s", (key) => {
    const seen: (readonly string[])[] = [];
    const hook = renderHook(
      ({ draft }: { readonly draft: string }) => {
        const files = useCodingWorkbenchAttachments({
          enabled: false,
          model: IMAGE_MODEL,
          [key]: draft,
        });
        if (draft === "next") seen.push(files.refused);
        return files;
      },
      { initialProps: { draft: "first" } },
    );
    act(() => hook.result.current.add([png("aside.png")]));
    expect(hook.result.current.refused).toEqual(["aside.png"]);
    hook.rerender({ draft: "next" });
    expect(seen.flat()).toEqual([]);
    expect(seen.length).toBeGreaterThan(0);
  });
});

describe("a refused send after a refused paste", () => {
  it("is the refusal that is shown", () => {
    const hook = renderHook(() =>
      useCodingWorkbenchAttachments({ enabled: false, model: IMAGE_MODEL }),
    );
    act(() => hook.result.current.add([png("aside.png")]));
    expect(hook.result.current.rejection).toBe("off");
    act(() => hook.result.current.refuse("model-changed"));
    expect(hook.result.current.rejection).toBe("model-changed");
  });
});

describe("attaching images to a Workbench prompt", () => {
  it("forgets a refused paste with the draft it was pasted on, and reports only its count", async () => {
    const written: string[] = [];
    setClientDiagnosticWriter((message) => written.push(message));
    try {
      render(
        <Harness
          runState="idle"
          taskActions={actions()}
          initialDraft="Run the check again"
          overrides={{
            models: [IMAGE_MODEL],
            selectedModelId: IMAGE_MODEL.id,
            temporaryDraft: true,
          }}
          clearButton
        />,
      );
      await paste([png("secret-name.png")]);
      expect(screen.getByText("secret-name.png was not attached.")).toBeVisible();
      expect(written).toEqual(["[keiko] coding workbench composer takes no files, refused: 1"]);
      fireEvent.click(screen.getByRole("button", { name: /leave/iu }));
      expect(screen.queryByText("secret-name.png was not attached.")).toBeNull();
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("keeps the draft's own refusal waiting while a paste is refused elsewhere", async () => {
    const composer = (temporaryDraft: boolean): ReactNode => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="Run the check again"
        overrides={{ models: [IMAGE_MODEL], selectedModelId: IMAGE_MODEL.id, temporaryDraft }}
      />
    );
    const view = render(composer(false));
    await paste([png("empty.png", new Uint8Array())]);
    expect(await screen.findByText("empty.png was not attached.")).toBeVisible();
    view.rerender(composer(true));
    expect(screen.queryByText("empty.png was not attached.")).toBeNull();
    // Neither is the reason the draft's file was refused for.
    expect(screen.queryByText(/empty/iu)).toBeNull();
    await paste([png("aside.png")]);
    expect(screen.getByText("aside.png was not attached.")).toBeVisible();
    expect(screen.queryByText("empty.png was not attached.")).toBeNull();
    view.rerender(composer(false));
    expect(screen.getByText("empty.png was not attached.")).toBeVisible();
    expect(screen.queryByText("aside.png was not attached.")).toBeNull();
    // Taking no files again starts clean.
    view.rerender(composer(true));
    expect(screen.queryByText("aside.png was not attached.")).toBeNull();
  });

  it("forgets a refused paste with its draft where no file is taken at all", async () => {
    const composer = (temporaryDraft: boolean): ReactNode => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="Run the check again"
        overrides={{
          models: [IMAGE_MODEL],
          selectedModelId: IMAGE_MODEL.id,
          temporaryDraft,
          runtimePreference: "codex-subscription",
        }}
      />
    );
    const view = render(composer(true));
    await paste([png("aside.png")]);
    expect(screen.getByText("aside.png was not attached.")).toBeVisible();
    view.rerender(composer(false));
    expect(screen.queryByText("aside.png was not attached.")).toBeNull();
  });

  // Review of #4923: the saved draft's files were shown beside, and sent with, a summary request.
  it("neither shows nor sends the draft's files with a temporary request, and keeps them", async () => {
    const taskActions = actions();
    const onAttachmentsPresent = vi.fn();
    const composer = (temporaryDraft: boolean): ReactNode => (
      <Harness
        runState="idle"
        taskActions={taskActions}
        initialDraft="Run the check again"
        overrides={{
          models: [IMAGE_MODEL],
          selectedModelId: IMAGE_MODEL.id,
          temporaryDraft,
          onAttachmentsPresent,
        }}
      />
    );
    const view = render(composer(false));
    await paste([png()]);
    await screen.findByRole("list", { name: /attach/i });

    view.rerender(composer(true));
    expect(screen.queryByRole("list", { name: /attach/i })).toBeNull();
    // A file pasted onto the temporary request is refused, not dropped without a word.
    await paste([png("aside.png")]);
    expect(screen.getByText("aside.png was not attached.")).toBeVisible();
    // Neither is one still being read, and it does not hold the request.
    view.rerender(composer(false));
    expect(screen.queryByText("aside.png was not attached.")).toBeNull();
    await paste([deferredPng("late.png").file]);
    view.rerender(composer(true));
    expect(screen.queryByText("Reading …")).toBeNull();
    expect(onAttachmentsPresent).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByRole("button", { name: "Start coding run" }));
    expect(taskActions.onStart).toHaveBeenCalledExactlyOnceWith("Run the check again");

    view.rerender(composer(false));
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("image.png");
  });

  it("shows a pasted screenshot as a chip and sends its bytes with the task", async () => {
    const { taskActions } = renderComposer();
    await paste([png()]);
    const chips = await screen.findByRole("list", { name: /attach/i });
    expect(chips).toHaveTextContent("image.png");
    expect(
      chips.compareDocumentPosition(textbox()) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart).toHaveBeenCalledWith("What does this screenshot show?", {
      references: [
        {
          attached: { name: "image.png", data: Buffer.from(PNG_BYTES).toString("base64") },
        },
      ],
    });
    // An accepted prompt takes its files along; the next starts without them.
    fireEvent.click(screen.getByRole("button", { name: "Accept the send" }));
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
    const input = document.querySelector('input[type="file"]') as HTMLInputElement;
    const opened = vi.spyOn(input, "click");
    fireEvent.click(openComposerMenu().getByRole("button", { name: "Attach file" }));
    expect(opened).toHaveBeenCalledOnce();
    // Owner decision 2026-11-29: the picker offers every file.
    expect(input.hasAttribute("accept")).toBe(false);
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

  // Owner decision 2026-11-29: a model without image input still takes files as their text; only
  // a picture, which it cannot see, is refused, and the notice says so.
  it("takes a text file for a model without image input, and refuses a pasted picture there", async () => {
    const { taskActions } = renderComposer(TEXT_MODEL);
    expect(openComposerMenu().getByRole("button", { name: "Attach file" })).toBeEnabled();
    await paste([png()]);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("cannot see images");
    });
    await paste([new File(["a = 1\n"], "notes.txt", { type: "text/plain" })]);
    await screen.findByText("notes.txt");
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
      { attached: { name: "notes.txt", data: Buffer.from("a = 1\n").toString("base64") } },
    ]);
    expect(readTextMock).not.toHaveBeenCalled();
  });

  // Review of #4581: a text file is decoded as strict UTF-8 from its own bytes, so Latin-1 bytes
  // are refused rather than sent as U+FFFD, and a byte-order mark is no cut.
  it("refuses a Latin-1 text file and sends a small file with a byte-order mark uncut", async () => {
    const { taskActions } = renderComposer();
    const latin1 = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);
    await paste([new File([latin1], "latin1.txt", { type: "text/plain" })]);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("No text could be read from this file");
    });
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x68, 0x69]);
    await paste([new File([bom], "bom.txt", { type: "text/plain" })]);
    await screen.findByText("bom.txt");
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
      { attached: { name: "bom.txt", data: btoa("hi") } },
    ]);
    expect(readTextMock).not.toHaveBeenCalled();
  });

  // Review of #4581: HTML and CSV go through Keiko's reader under every type the system names.
  it.each([
    ["page.html", "text/html"],
    ["rows.csv", ""],
  ])("reads %s typed %j through Keiko's reader", async (name, type) => {
    readTextMock.mockResolvedValue({ outcome: "extracted", format: "html", text: "Policy" });
    const { taskActions } = renderComposer();
    await paste([new File(["<h1>Policy</h1>"], name, { type })]);
    await cardSentAsText(name);
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
      { attached: { name: `${name}.txt`, data: btoa("Policy") } },
    ]);
    expect(readTextMock).toHaveBeenCalledTimes(1);
  });

  it("names why a file was not added, and keeps the ones that fit", async () => {
    renderComposer();
    await paste([png("ok.png"), new File([new Uint8Array([0, 1, 2])], "blob.bin")]);
    const notice = await screen.findByRole("status");
    expect(notice).toHaveAttribute("data-tone", "warning");
    expect(notice).toHaveTextContent(
      "blob.bin was not attached. No text could be read from this file",
    );
    expect(notice).not.toHaveTextContent("Also not attached");
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("ok.png");
    expect(readTextMock).toHaveBeenCalledTimes(1);
  });

  // A PDF goes as itself to a model that reads PDFs, and as its text to one that does not.
  it.each([
    [false, "report.pdf.txt"],
    [true, "report.pdf"],
  ])("sends a PDF for a model whose PDF input is %s as %s", async (pdf, name) => {
    readTextMock.mockResolvedValue({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
    const { taskActions } = renderComposer({ ...IMAGE_MODEL, supportsDocumentInput: pdf });
    const bytes = new TextEncoder().encode("%PDF-1.7\n");
    await paste([new File([bytes], "report.pdf", { type: "application/pdf" })]);
    if (pdf) await screen.findByText(name);
    else await cardSentAsText("report.pdf");
    fireEvent.submit(textbox().closest("form")!);
    const data = pdf ? Buffer.from(bytes).toString("base64") : btoa("Revenue 42");
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
      { attached: { name, data } },
    ]);
    expect(readTextMock).toHaveBeenCalledTimes(pdf ? 0 : 1);
  });

  // Owner question 2026-11-29: an SVG file is XML text; it goes as that text, read in the browser,
  // under any type the browser names for it, and never as a picture, even for an image model.
  it.each(["", "image/svg+xml"])(
    "sends an SVG file typed %j as its text, never as a picture",
    async (type) => {
      const { taskActions } = renderComposer(IMAGE_MODEL);
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>V7</text></svg>';
      await paste([new File([svg], "logo.svg", { type })]);
      await screen.findByText("logo.svg");
      expect(screen.queryByRole("img")).toBeNull();
      fireEvent.submit(textbox().closest("form")!);
      expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
        { attached: { name: "logo.svg", data: Buffer.from(svg).toString("base64") } },
      ]);
      expect(readTextMock).not.toHaveBeenCalled();
    },
  );

  it("names a protected document without claiming a password, and a scan without text", async () => {
    renderComposer();
    readTextMock.mockResolvedValueOnce({ outcome: "encrypted" });
    await paste([new File(["x"], "locked.docx", { type: "application/msword" })]);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent(
        "protected (password or certificate) or stored in an old Office format",
      );
    });
    readTextMock.mockResolvedValueOnce({ outcome: "no-text-layer" });
    await paste([new File(["x"], "scan.pdf", { type: "application/pdf" })]);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("holds no readable text");
    });
    expect(screen.queryByRole("list", { name: /attach/i })).toBeNull();
  });

  it("cuts a long text to one attached text file's bound and marks the cut", async () => {
    const { taskActions } = renderComposer();
    const long = "a".repeat(CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES + 10);
    await paste([new File([long], "long.log", { type: "text/plain" })]);
    await screen.findByText("long.log");
    expect(screen.getByText("Only the beginning")).toBeInTheDocument();
    fireEvent.submit(textbox().closest("form")!);
    const [reference] = taskActions.onStart.mock.calls[0]?.[1]?.references ?? [];
    const sent = Buffer.from((reference as { attached: { data: string } }).attached.data, "base64");
    expect(sent.length).toBeLessThanOrEqual(CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES);
    expect(sent.toString("utf8").endsWith("\n…[truncated]")).toBe(true);
  });

  it("refuses text beyond what one prompt's text files may add up to", async () => {
    renderComposer();
    const full = "a".repeat(CODING_WORKBENCH_PROMPT_ATTACHMENT_TEXT_MAX_BYTES);
    const files = [1, 2, 3, 4].map(
      (index) => new File([full], `part-${String(index)}.txt`, { type: "text/plain" }),
    );
    await paste(files);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("more than 192 KiB");
    });
    expect(screen.getAllByRole("listitem")).toHaveLength(3);
  });

  it("refuses an image it cannot draw smaller than one attachment's bound", async () => {
    renderComposer();
    const large = new Uint8Array(CODING_WORKBENCH_PROMPT_ATTACHMENT_MAX_BYTES + 1);
    large.set(PNG_BYTES);
    // jsdom has no image decoder, so the oversized picture cannot be drawn smaller.
    await paste([png("huge.png", large)]);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("too large to attach");
    });
  });

  it("holds at most the files one prompt may carry", async () => {
    renderComposer();
    const many = Array.from({ length: CODING_WORKBENCH_PROMPT_REFERENCES_MAX + 1 }, (_, index) =>
      png(`shot-${String(index)}.png`),
    );
    await paste(many);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("at most 16 files");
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
    await waitFor(() => {
      expect(screen.queryByText("Reading …")).toBeNull();
    });
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toHaveLength(1);
  });

  it("shows a file as a card while it is read, and keeps the card and its focus when ready", async () => {
    renderComposer();
    const late = deferredPng("late.png");
    await paste([late.file, png("next.png")]);
    const cards = within(screen.getByRole("list", { name: "Attached files" }));
    expect(cards.getAllByText("Reading …")).toHaveLength(2);
    const remove = cards.getByRole("button", { name: "Remove late.png" });
    remove.focus();
    late.release();
    await waitFor(() => {
      expect(cards.queryByText("Reading …")).toBeNull();
    });
    expect(remove).toHaveFocus();
  });

  it("leaves out a file whose card was taken away while it was read", async () => {
    const { taskActions } = renderComposer();
    const late = deferredPng("late.png");
    const unread = png("unread.png");
    const read = vi.spyOn(unread, "arrayBuffer");
    await paste([late.file, unread, png("kept.png")]);
    fireEvent.click(screen.getByRole("button", { name: "Remove late.png" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove unread.png" }));
    late.release();
    await waitFor(() => {
      expect(screen.queryByText("Reading …")).toBeNull();
    });
    expect(read).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.submit(textbox().closest("form")!);
    expect(attachedNames(taskActions.onStart.mock.calls[0]?.[1]?.references)).toEqual(["kept.png"]);
  });

  it("makes each file ready as soon as it is read", async () => {
    renderComposer();
    const late = deferredPng("late.png");
    await paste([png("first.png"), late.file]);
    await screen.findByRole("button", { name: "Open first.png large" });
    expect(screen.getAllByText("Reading …")).toHaveLength(1);
    late.release();
    await screen.findByRole("button", { name: "Open late.png large" });
  });

  it("gives the room of a card taken away while it was read to the next file", async () => {
    renderComposer();
    const late = deferredPng("late.png");
    const others = Array.from({ length: CODING_WORKBENCH_PROMPT_REFERENCES_MAX - 1 }, (_, index) =>
      png(`shot-${String(index)}.png`),
    );
    await paste([late.file, ...others]);
    fireEvent.click(screen.getByRole("button", { name: "Remove late.png" }));
    await paste([png("instead.png")]);
    expect(screen.queryByRole("status")).toBeNull();
    late.release();
    await screen.findByRole("button", { name: "Open instead.png large" });
    expect(screen.getAllByRole("listitem")).toHaveLength(CODING_WORKBENCH_PROMPT_REFERENCES_MAX);
  });

  it("releases the preview of a file whose card was taken away while it was read", async () => {
    renderComposer();
    const late = deferredPng("late.png");
    await paste([late.file]);
    fireEvent.click(screen.getByRole("button", { name: "Remove late.png" }));
    late.release();
    await waitFor(() => {
      expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:preview-1");
    });
  });

  it("counts the files still being read when it says which no longer fit", async () => {
    renderComposer();
    const late = deferredPng("late.png");
    const others = Array.from({ length: CODING_WORKBENCH_PROMPT_REFERENCES_MAX - 1 }, (_, index) =>
      png(`shot-${String(index)}.png`),
    );
    await paste([late.file, ...others]);
    const tooMany = png("too-many.png");
    const read = vi.spyOn(tooMany, "arrayBuffer");
    await paste([tooMany]);
    expect(screen.getByRole("status")).toHaveTextContent("too-many.png");
    late.release();
    await screen.findByRole("button", { name: "Open late.png large" });
    expect(read).not.toHaveBeenCalled();
  });

  it("keeps naming the files not added when another file is taken away", async () => {
    renderComposer();
    await paste([png("kept.png"), new File([], "empty.txt")]);
    await screen.findByRole("button", { name: "Open kept.png large" });
    fireEvent.click(screen.getByRole("button", { name: "Remove kept.png" }));
    expect(screen.getByRole("status")).toHaveTextContent("empty.txt was not attached.");
  });

  it("names the refused files of overlapping additions together, and starts anew after", async () => {
    renderComposer();
    const late = deferredPng("late.png");
    await paste([late.file, new File([], "empty-1.txt")]);
    await paste([new File([], "empty-2.txt"), png("kept.png")]);
    late.release();
    await screen.findByRole("button", { name: "Open kept.png large" });
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent(/^empty-1\.txt was not attached\./u);
    expect(notice).toHaveTextContent("Also not attached: empty-2.txt.");
    await paste([png("next.png")]);
    await screen.findByRole("button", { name: "Open next.png large" });
    expect(screen.queryByRole("status")).toBeNull();
  });

  // Review 2026-11-29: accepting a prompt cleared a file added while it was on its way.
  it("keeps a file added after the send for the next prompt", async () => {
    renderComposer();
    await paste([png("sent.png")]);
    await screen.findByText("sent.png");
    fireEvent.submit(textbox().closest("form")!);
    await paste([png("next.png")]);
    await screen.findByText("next.png");
    fireEvent.click(screen.getByRole("button", { name: "Accept the send" }));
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
    expect(screen.getByRole("status")).toHaveTextContent("at most 16 files");
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("shot.png");
  });

  it("removes a chip with its remove button", async () => {
    renderComposer();
    await paste([png("one.png")]);
    const remove = await screen.findByRole("button", { name: "Remove one.png" });
    fireEvent.click(remove);
    expect(screen.queryByRole("list", { name: /attach/i })).toBeNull();
  });

  // Review 2026-11-29 (P1): files staged in one task rode along with the next task's first prompt.
  it("discards a ready file when the task is left, and the next prompt carries none", async () => {
    const { taskActions } = renderComposer();
    await paste([png("old-task.png")]);
    await screen.findByText("old-task.png");
    fireEvent.click(screen.getByRole("button", { name: "Leave the task" }));
    await waitFor(() => {
      expect(screen.queryByText("old-task.png")).toBeNull();
    });
    fireEvent.change(textbox(), { target: { value: "A new task" } });
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart).toHaveBeenCalledWith("A new task");
  });

  it("never shows a file whose read finishes after the task was left", async () => {
    renderComposer();
    const late = deferredPng("late-old.png");
    await paste([late.file]);
    fireEvent.click(screen.getByRole("button", { name: "Leave the task" }));
    await act(async () => {
      late.release();
      await Promise.resolve();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText("late-old.png")).toBeNull();
    // The intake of the left task no longer holds a send.
    fireEvent.change(textbox(), { target: { value: "Next" } });
    expect(screen.queryByText(/still being prepared/)).toBeNull();
  });

  // Review 2026-11-29: the files follow the answer to the send, never the draft's text.
  it("keeps the file of a refused send although the draft text was deleted", async () => {
    const { taskActions } = renderComposer();
    await paste([png("keep.png")]);
    await screen.findByText("keep.png");
    fireEvent.submit(textbox().closest("form")!);
    fireEvent.click(screen.getByRole("button", { name: "Refuse the send" }));
    fireEvent.click(screen.getByRole("button", { name: /Clear draft from outside/ }));
    expect(screen.getByRole("list", { name: /attach/i })).toHaveTextContent("keep.png");
    fireEvent.change(textbox(), { target: { value: "Rewritten" } });
    fireEvent.submit(textbox().closest("form")!);
    expect(attachedNames(taskActions.onStart.mock.calls[1]?.[1]?.references)).toEqual(["keep.png"]);
  });

  it("takes the files of an accepted send along although the draft text changed meanwhile", async () => {
    const { taskActions } = renderComposer();
    await paste([png("gone.png")]);
    await screen.findByText("gone.png");
    fireEvent.submit(textbox().closest("form")!);
    fireEvent.change(textbox(), { target: { value: "dictated while sending" } });
    fireEvent.click(screen.getByRole("button", { name: "Accept the send" }));
    await waitFor(() => {
      expect(screen.queryByText("gone.png")).toBeNull();
    });
    fireEvent.submit(textbox().closest("form")!);
    expect(taskActions.onStart.mock.calls[1]?.[1]).toBeUndefined();
  });

  // Review 2026-11-29 (P1): the Issue Retry reused the first start's files after the person changed
  // them; it now sends what the composer shows.
  it("retries a start with the files shown now, not those of the failed start", async () => {
    const { taskActions, handle } = renderComposer();
    await paste([png("a.png")]);
    await screen.findByText("a.png");
    fireEvent.submit(textbox().closest("form")!);
    fireEvent.click(screen.getByRole("button", { name: "Refuse the send" }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove a.png" }));
    await paste([png("b.png")]);
    await screen.findByText("b.png");
    act(() => handle.current?.submit());
    expect(attachedNames(taskActions.onStart.mock.calls[1]?.[1]?.references)).toEqual(["b.png"]);
  });

  // #3877, relocated with the Issue Retry: a retried start records the digests of the shown and
  // the submitted text, like a typed start.
  it("records the submitted task's digests on the Issue Retry", () => {
    const submissions: ClientDiagnosticMeta["composerSubmission"][] = [];
    setClientDiagnosticWriter((_message, meta) => {
      if (meta?.composerSubmission !== undefined) submissions.push(meta.composerSubmission);
    });
    try {
      const { taskActions, handle } = renderComposer();
      act(() => handle.current?.submit());
      const submitted = taskActions.onStart.mock.calls[0]?.[0] ?? "";
      expect(submissions).toEqual([
        expect.objectContaining({
          kind: "start",
          outcome: "attempted",
          displayedDigest: sha256Hex("What does this screenshot show?"),
          submittedDigest: sha256Hex(submitted),
          draftMatchesInput: true,
        }),
      ]);
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  // Review 2026-11-29: the Recovery Retry started without the files the composer showed.
  it("gives the Recovery Retry the shown files and records them as sent", async () => {
    const { handle } = renderComposer();
    await paste([png("recover.png")]);
    await screen.findByText("recover.png");
    let references: readonly unknown[] | undefined;
    act(() => {
      references = handle.current?.retryReferences();
    });
    expect(attachedNames(references)).toEqual(["recover.png"]);
    fireEvent.click(screen.getByRole("button", { name: "Accept the send" }));
    await waitFor(() => {
      expect(screen.queryByText("recover.png")).toBeNull();
    });
  });

  it("holds the Recovery Retry while a file is still being prepared", () => {
    const { handle } = renderComposer();
    fireEvent.paste(textbox(), {
      clipboardData: {
        files: [deferredPng("slow.png").file],
        items: [],
        getData: (): string => "",
      },
    });
    let references: readonly unknown[] | undefined = [];
    act(() => {
      references = handle.current?.retryReferences();
    });
    expect(references).toBeUndefined();
    expect(screen.getByText(/still being prepared/)).toBeInTheDocument();
  });

  // Review 2026-11-29: each intake ran on its own, so a later, faster batch took the room of an
  // earlier one and several pictures decoded at once.
  it("admits intakes in the order they were added, one picture at a time", async () => {
    renderComposer();
    const first = deferredPng("first.png");
    const second = png("second.png");
    const secondRead = vi.spyOn(second, "arrayBuffer");
    await paste([first.file]);
    await paste([second]);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(secondRead).not.toHaveBeenCalled();
    await act(async () => {
      first.release();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toEqual([
        expect.stringContaining("first.png"),
        expect.stringContaining("second.png"),
      ]);
    });
  });

  // Review 2026-11-29: a batch whose draft was left kept reading and drawing its other files.
  it("stops reading the rest of a batch once its task is left", async () => {
    renderComposer();
    const first = deferredPng("first.png");
    const rest = [png("rest-1.png"), png("rest-2.png")];
    const restReads = rest.map((file) => vi.spyOn(file, "arrayBuffer"));
    await paste([first.file, ...rest]);
    fireEvent.click(screen.getByRole("button", { name: "Leave the task" }));
    await act(async () => {
      first.release();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(restReads.every((spy) => spy.mock.calls.length === 0)).toBe(true);
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  // Review 2026-11-29: the compressed size does not bound a picture's pixels, and a decode holds them
  // all; the header's own size is read first.
  it("refuses a picture whose header names more pixels than may be decoded, before any decode", async () => {
    const reencode = vi.fn(() => Promise.resolve(undefined));
    renderComposer();
    const huge = new Uint8Array(PNG_BYTES);
    new DataView(huge.buffer).setUint32(16, 20_000);
    new DataView(huge.buffer).setUint32(20, 20_000);
    const file = png("huge-canvas.png", huge);
    const read = vi.spyOn(file, "arrayBuffer");
    await paste([file]);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("more than 8192 × 8192 pixels");
    });
    expect(read).not.toHaveBeenCalled();
    expect(reencode).not.toHaveBeenCalled();
    expect(URL.createObjectURL).not.toHaveBeenCalled();
  });

  it("reports a picture whose header names no size as unreadable, without drawing it", async () => {
    renderComposer();
    await paste([png("renamed.png", new TextEncoder().encode("this is a text file"))]);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("The file could not be read");
    });
    expect(URL.createObjectURL).not.toHaveBeenCalled();
    expect(screen.queryByRole("listitem")).toBeNull();
  });

  it.each(["picture.png", "notes.txt"])(
    "says that %s is empty, not that it is a scan",
    async (name) => {
      renderComposer();
      await paste([
        new File([], name, { type: name.endsWith("png") ? "image/png" : "text/plain" }),
      ]);
      await waitFor(() => {
        expect(screen.getByRole("status")).toHaveTextContent(
          `${name} was not attached. Empty file.`,
        );
      });
    },
  );

  // Review 2026-11-29: a model chosen after a file was added may not take it; the server would refuse
  // the prompt, so the composer names the conflict and keeps the draft and its files. A PDF goes as
  // its text instead (below); this one yields none.
  it("holds a send whose file the model chosen since no longer takes", async () => {
    const taskActions = actions();
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const view = render(
      <Harness
        runState="idle"
        taskActions={taskActions}
        initialDraft="Summarise the report"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId: pdfModel.id }}
        clearButton
      />,
    );
    const pdf = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
    await paste([pdf]);
    await screen.findByText("report.pdf");
    view.rerender(
      <Harness
        runState="idle"
        taskActions={taskActions}
        initialDraft="Summarise the report"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId: IMAGE_MODEL.id }}
        clearButton
      />,
    );
    // The PDF is tried as text for the new model first; once that settled, a send is held.
    await waitFor(() => {
      expect(readTextMock).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    fireEvent.submit(textbox().closest("form")!);
    expect(await screen.findByRole("status")).toHaveTextContent(
      "The selected model does not accept a file you added",
    );
    expect(readTextMock).toHaveBeenCalledTimes(1);
    expect(taskActions.onStart).not.toHaveBeenCalled();
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(textbox()).toHaveValue("Summarise the report");
  });

  it("keeps PDFs as they are for a held model that reads PDFs", async () => {
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (held: boolean): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="Summarise the report"
        overrides={{
          models: held ? [IMAGE_MODEL] : [pdfModel, IMAGE_MODEL],
          heldModel: held ? pdfModel : undefined,
          selectedModelId: pdfModel.id,
        }}
        clearButton
      />
    );
    const view = render(harness(false));
    await paste([new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" })]);
    await screen.findByText("report.pdf");
    view.rerender(harness(true));
    await paste([new File(["%PDF-1.4"], "second.pdf", { type: "application/pdf" })]);
    await screen.findByText("second.pdf");
    expect(readTextMock).not.toHaveBeenCalled();
  });

  // Review of #4581: a PDF added for a model that reads PDFs goes as its text once the chosen model
  // does not, as it would when added now; removing and re-adding it is no longer needed.
  it("sends a staged PDF as its text after a switch to a model without PDF input", async () => {
    readTextMock.mockResolvedValue({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
    const taskActions = actions();
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (selectedModelId: string): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={taskActions}
        initialDraft="Summarise the report"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId }}
        clearButton
      />
    );
    const view = render(harness(pdfModel.id));
    await paste([new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" })]);
    await screen.findByText("report.pdf");
    expect(readTextMock).not.toHaveBeenCalled();
    view.rerender(harness(IMAGE_MODEL.id));
    await cardSentAsText("report.pdf");
    fireEvent.submit(textbox().closest("form")!);
    await waitFor(() => {
      expect(taskActions.onStart).toHaveBeenCalledTimes(1);
    });
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
      { attached: { name: "report.pdf.txt", data: btoa("Revenue 42") } },
    ]);
  });

  // Review of #4581 (P1): a conversion that finished after the person removed its PDF put the PDF
  // back, and the next prompt sent the removed file.
  it("keeps a removed PDF out when its conversion finishes afterwards", async () => {
    let finish = (): void => undefined;
    readTextMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = (): void => resolve({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
        }),
    );
    const taskActions = actions();
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (selectedModelId: string): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={taskActions}
        initialDraft="Summarise"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId }}
        clearButton
      />
    );
    const view = render(harness(pdfModel.id));
    await paste([
      new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" }),
      new File(["kept"], "notes.txt", { type: "text/plain" }),
    ]);
    await screen.findByText("notes.txt");
    view.rerender(harness(IMAGE_MODEL.id));
    await waitFor(() => {
      expect(readTextMock).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove report.pdf" }));
    await act(async () => {
      finish();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.queryByText("report.pdf")).toBeNull();
    fireEvent.submit(textbox().closest("form")!);
    await waitFor(() => {
      expect(taskActions.onStart).toHaveBeenCalledTimes(1);
    });
    expect(attachedNames(taskActions.onStart.mock.calls[0]?.[1]?.references)).toEqual([
      "notes.txt",
    ]);
  });

  // Review of #4581: four PDFs fit the run's bytes, but their texts exceed the prompt's text budget;
  // the conversion dropped the fourth file from the draft.
  it("keeps every file when the converted texts exceed the prompt's text budget", async () => {
    readTextMock.mockResolvedValue({
      outcome: "extracted",
      format: "pdf",
      text: "x".repeat(70_000),
    });
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (selectedModelId: string): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="Summarise"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId }}
        clearButton
      />
    );
    const view = render(harness(pdfModel.id));
    const names = ["a.pdf", "b.pdf", "c.pdf", "d.pdf"];
    await paste(names.map((name) => new File(["%PDF-1.4"], name, { type: "application/pdf" })));
    await screen.findByText("d.pdf");
    view.rerender(harness(IMAGE_MODEL.id));
    expect(await screen.findByRole("status")).toHaveTextContent("more than 192 KiB");
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    expect(screen.getByText("d.pdf")).toBeInTheDocument();
  });

  // Review of #4581: a PDF whose text did not fit the budget was marked as tried for good, so it
  // stayed a PDF the model does not read even after the person freed room.
  it("sends a PDF as its text once room is freed after a text budget refusal, reading it once", async () => {
    readTextMock.mockResolvedValue({
      outcome: "extracted",
      format: "pdf",
      text: "x".repeat(70_000),
    });
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (selectedModelId: string): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="Summarise"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId }}
        clearButton
      />
    );
    const view = render(harness(pdfModel.id));
    const names = ["a.pdf", "b.pdf", "c.pdf", "d.pdf"];
    await paste(names.map((name) => new File(["%PDF-1.4"], name, { type: "application/pdf" })));
    await screen.findByText("d.pdf");
    view.rerender(harness(IMAGE_MODEL.id));
    expect(await screen.findByRole("status")).toHaveTextContent("more than 192 KiB");
    expect(screen.getByText("d.pdf")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove a.pdf" }));
    await cardSentAsText("d.pdf");
    expect(readTextMock).toHaveBeenCalledTimes(4);
  });

  // Review of #4581: a reader that failed once (a timeout, a dropped connection) was cached like a
  // document without text, so the staged PDF stayed blocked until it was added again.
  it("sends a PDF as its text after the reader failed once and recovered", async () => {
    readTextMock
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValue({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (selectedModelId: string): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="Summarise"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId }}
        clearButton
      />
    );
    const view = render(harness(pdfModel.id));
    await paste([new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" })]);
    await screen.findByText("report.pdf");
    view.rerender(harness(IMAGE_MODEL.id));
    await cardSentAsText("report.pdf", 3000);
    expect(readTextMock).toHaveBeenCalledTimes(2);
  });

  // Review of #4581: a damaged PDF was read as a reader failure, so it was read three times and again
  // on every later model change; a PDF removed, or read by the model again, was still retried; and
  // each elapsed retry pause left an abort listener on the draft's signal.
  describe("the reader's retry", () => {
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (selectedModelId: string): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={actions()}
        initialDraft="Summarise"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId }}
        clearButton
      />
    );
    const settle = async (): Promise<void> => {
      await act(() => vi.advanceTimersByTimeAsync(5000));
    };
    const stagedThenSwitched = async (): Promise<ReturnType<typeof render>> => {
      const view = render(harness(pdfModel.id));
      await paste([new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" })]);
      await screen.findByText("report.pdf");
      view.rerender(harness(IMAGE_MODEL.id));
      await waitFor(() => {
        expect(readTextMock).toHaveBeenCalledTimes(1);
      });
      return view;
    };

    beforeEach(() => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("reads a damaged PDF once and never again", async () => {
      readTextMock.mockResolvedValue({ outcome: "malformed" });
      const view = await stagedThenSwitched();
      await settle();
      expect(readTextMock).toHaveBeenCalledTimes(1);
      view.rerender(harness(pdfModel.id));
      view.rerender(harness(IMAGE_MODEL.id));
      await settle();
      expect(readTextMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText("report.pdf")).toBeInTheDocument();
    });

    it("keeps naming the files not added when a PDF becomes its text", async () => {
      readTextMock.mockResolvedValue({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
      const view = render(harness(pdfModel.id));
      const pdf = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
      await paste([pdf, new File([], "empty.txt")]);
      await screen.findByRole("status");
      view.rerender(harness(IMAGE_MODEL.id));
      await cardSentAsText("report.pdf");
      expect(screen.getByRole("status")).toHaveTextContent("empty.txt was not attached.");
    });

    it("does not read a PDF again once the person removed it", async () => {
      readTextMock.mockRejectedValue(new Error("connection reset"));
      await stagedThenSwitched();
      fireEvent.click(screen.getByRole("button", { name: "Remove report.pdf" }));
      await settle();
      expect(readTextMock).toHaveBeenCalledTimes(1);
    });

    it("does not read a PDF again once the chosen model reads it itself", async () => {
      readTextMock.mockRejectedValue(new Error("connection reset"));
      const view = await stagedThenSwitched();
      view.rerender(harness(pdfModel.id));
      await settle();
      expect(readTextMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText("report.pdf")).toBeInTheDocument();
    });

    it("leaves no abort listener behind after its pauses ran out", async () => {
      const live = new Set<unknown>();
      const add = vi.spyOn(AbortSignal.prototype, "addEventListener");
      const remove = vi.spyOn(AbortSignal.prototype, "removeEventListener");
      add.mockImplementation(function (this: AbortSignal, type, listener) {
        if (type === "abort") live.add(listener);
      });
      remove.mockImplementation(function (this: AbortSignal, type, listener) {
        if (type === "abort") live.delete(listener);
      });
      try {
        readTextMock
          .mockRejectedValueOnce(new Error("connection reset"))
          .mockRejectedValueOnce(new Error("connection reset"))
          .mockResolvedValue({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
        const before = live.size;
        await stagedThenSwitched();
        await settle();
        await cardSentAsText("report.pdf");
        expect(readTextMock).toHaveBeenCalledTimes(3);
        expect(live.size).toBe(before);
      } finally {
        add.mockRestore();
        remove.mockRestore();
      }
    });
  });

  // Review of #4581: a PDF still being read when the model changed was admitted as a PDF the new
  // model does not read, and the prompt was refused.
  it("sends a PDF as its text when the model changed while it was still being read", async () => {
    readTextMock.mockResolvedValue({ outcome: "extracted", format: "pdf", text: "Revenue 42" });
    const taskActions = actions();
    const pdfModel = { ...IMAGE_MODEL, id: "pdf-and-image", supportsDocumentInput: true };
    const harness = (selectedModelId: string): React.JSX.Element => (
      <Harness
        runState="idle"
        taskActions={taskActions}
        initialDraft="Summarise"
        overrides={{ models: [pdfModel, IMAGE_MODEL], selectedModelId }}
        clearButton
      />
    );
    const pdf = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
    let release = (): void => undefined;
    const bytes = new Promise<ArrayBuffer>((resolve) => {
      release = (): void => resolve(new TextEncoder().encode("%PDF-1.4").buffer);
    });
    Object.defineProperty(pdf, "arrayBuffer", { value: () => bytes });
    const view = render(harness(pdfModel.id));
    await paste([pdf]);
    view.rerender(harness(IMAGE_MODEL.id));
    await act(async () => {
      release();
      await Promise.resolve();
    });
    await cardSentAsText("report.pdf");
    fireEvent.submit(textbox().closest("form")!);
    await waitFor(() => {
      expect(taskActions.onStart).toHaveBeenCalledTimes(1);
    });
    expect(taskActions.onStart.mock.calls[0]?.[1]?.references).toEqual([
      { attached: { name: "report.pdf.txt", data: btoa("Revenue 42") } },
    ]);
  });

  // Review of #4581: leaving a task kept the old draft's upload and parse running, and the next
  // task's file waited behind them.
  it("stops the reader's upload when the task is left, and the next task's file goes at once", async () => {
    const signals: AbortSignal[] = [];
    readTextMock.mockImplementation(
      (_input: unknown, signal?: AbortSignal) =>
        new Promise((resolve, reject) => {
          if (signal !== undefined) signals.push(signal);
          if (signals.length > 1) {
            resolve({ outcome: "extracted", format: "docx", text: "second" });
            return;
          }
          signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    renderComposer();
    const docx = (name: string): File =>
      new File(["PK"], name, {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      });
    await paste([docx("old.docx")]);
    await waitFor(() => {
      expect(signals).toHaveLength(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Leave the task" }));
    expect(signals[0]?.aborted).toBe(true);
    await paste([docx("new.docx")]);
    await cardSentAsText("new.docx");
    expect(signals[1]?.aborted).toBe(false);
    expect(screen.queryByText("old.docx")).toBeNull();
  });

  it("stops the reader's upload when the card is taken away, and goes on with the next file", async () => {
    const signals: AbortSignal[] = [];
    readTextMock.mockImplementation(
      (_input: unknown, signal?: AbortSignal) =>
        new Promise((_resolve, reject) => {
          if (signal !== undefined) signals.push(signal);
          signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );
    renderComposer();
    await paste([new File(["PK"], "stuck.docx"), png("next.png")]);
    await waitFor(() => {
      expect(signals).toHaveLength(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove stuck.docx" }));
    expect(signals[0]?.aborted).toBe(true);
    await screen.findByRole("button", { name: "Open next.png large" });
    expect(screen.queryByRole("status")).toBeNull();
  });

  // Audit 2026-11-29: StrictMode mounts, unmounts and mounts again; the unmount aborted the one
  // controller for good, so every later read went out with an aborted signal and failed.
  it("reads a file through the reader after a StrictMode remount", async () => {
    const signals: AbortSignal[] = [];
    readTextMock.mockImplementation((_input: unknown, signal?: AbortSignal) => {
      if (signal !== undefined) signals.push(signal);
      return Promise.resolve({ outcome: "extracted", format: "docx", text: "strict" });
    });
    const taskActions = actions();
    render(
      <StrictMode>
        <Harness
          runState="idle"
          taskActions={taskActions}
          initialDraft="What does this document say?"
          overrides={{ models: [IMAGE_MODEL], selectedModelId: IMAGE_MODEL.id }}
          clearButton
        />
      </StrictMode>,
    );
    await paste([
      new File(["PK"], "strict.docx", {
        type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      }),
    ]);
    await cardSentAsText("strict.docx");
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(false);
  });

  // Review 2026-11-29: a batch over the bound decoded every file before refusing the excess.
  it("never reads the files of a batch beyond the list's room", async () => {
    renderComposer();
    const files = Array.from({ length: CODING_WORKBENCH_PROMPT_REFERENCES_MAX + 4 }, (_, index) =>
      png(`batch-${String(index)}.png`),
    );
    const reads = files.map((file) => vi.spyOn(file, "arrayBuffer"));
    await paste(files);
    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("at most 16 files");
    });
    expect(screen.getByRole("status")).toHaveTextContent(
      /^batch-16\.png was not attached\..*Also not attached: batch-17\.png, batch-18\.png, batch-19\.png\.$/u,
    );
    const read = reads.filter((spy) => spy.mock.calls.length > 0).length;
    expect(read).toBe(CODING_WORKBENCH_PROMPT_REFERENCES_MAX);
    // A second batch into a full list reads nothing at all.
    const extra = png("extra.png");
    const extraRead = vi.spyOn(extra, "arrayBuffer");
    await paste([extra]);
    expect(extraRead).not.toHaveBeenCalled();
  });
});

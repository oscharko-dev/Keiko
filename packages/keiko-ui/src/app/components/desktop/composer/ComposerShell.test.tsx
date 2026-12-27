import { useRef, type ReactNode } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { ComposerShell, composerEnterSubmits, useComposerAutoGrow } from "./ComposerShell";

function renderShell(onSubmit: () => void, value = "draft"): void {
  render(
    <main>
      <ComposerShell
        value={value}
        placeholder="Ask"
        ariaLabel="Message"
        onChange={() => undefined}
        onKeyDown={(event) => {
          if (composerEnterSubmits(event)) onSubmit();
        }}
        footer={<button type="button">Send</button>}
      />
    </main>,
  );
}

describe("ComposerShell", () => {
  it("submits on Enter and inserts a newline on Shift+Enter", () => {
    const onSubmit = vi.fn();
    renderShell(onSubmit);
    const textarea = screen.getByRole("textbox", { name: "Message" });
    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(onSubmit).not.toHaveBeenCalled();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });

  it("never submits while an IME composition is being confirmed (uiux-fix F041 C206)", () => {
    const onSubmit = vi.fn();
    renderShell(onSubmit);
    const textarea = screen.getByRole("textbox", { name: "Message" });
    fireEvent.keyDown(textarea, { key: "Enter", isComposing: true });
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("renders the shared input stack and footer row and opts into shell chords", async () => {
    renderShell(() => undefined);
    const textarea = screen.getByRole("textbox", { name: "Message" });
    expect(textarea).toHaveAttribute("data-shell-chord-bypass", "");
    expect(textarea.closest(".cmp-input-combobox")).not.toBeNull();
    expect(textarea.closest(".cmp-input-stack")).not.toBeNull();
    expect(screen.getByRole("button", { name: "Send" }).closest(".cmp-footer-row")).not.toBeNull();
    expect(await axe(document.body)).toHaveNoViolations();
  });
});

// 2026-11-29: a screenshot pasted into the composer is an attachment, in the chat and the Workbench.
describe("ComposerShell paste of files", () => {
  const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], "image.png", {
    type: "image/png",
  });

  function renderPasting(
    onPasteFiles?: (files: readonly File[]) => void,
    input?: ReactNode,
  ): HTMLElement {
    render(
      <ComposerShell
        value=""
        placeholder="Ask"
        ariaLabel="Message"
        onChange={() => undefined}
        footer={null}
        onPasteFiles={onPasteFiles}
        input={input}
      />,
    );
    return screen.getByRole("textbox", { name: "Message" });
  }

  it("hands the files of a paste to the surface and keeps them out of the text", () => {
    const onPasteFiles = vi.fn();
    const textarea = renderPasting(onPasteFiles);
    const pasted = fireEvent.paste(textarea, {
      clipboardData: { files: [image], items: [], getData: (): string => "" },
    });
    expect(onPasteFiles).toHaveBeenCalledWith([image]);
    expect(pasted).toBe(false);
  });

  const markdownBesideImage = {
    files: [image],
    items: [],
    getData: (type: string): string => (type === "text/markdown" ? "# Notes" : ""),
  };

  // Review 2026-11-29: the rich editor pastes Markdown even where no plain text comes along, and an
  // editor that already handled the paste keeps it; no file may ride along with that text.
  it("leaves Markdown beside a file to the rich editor, and a paste the editor already handled", () => {
    const onPasteFiles = vi.fn();
    const editor = renderPasting(onPasteFiles, <div role="textbox" aria-label="Message" />);
    fireEvent.paste(editor, { clipboardData: markdownBesideImage });
    cleanup();
    const textarea = renderPasting(onPasteFiles);
    const handled = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(handled, "clipboardData", {
      value: { files: [image], items: [], getData: (): string => "" },
    });
    textarea.addEventListener("paste", (event) => event.preventDefault());
    textarea.dispatchEvent(handled);
    expect(onPasteFiles).not.toHaveBeenCalled();
  });

  // Review 2026-11-29: the plain text field pastes no Markdown, so Markdown alone beside a
  // screenshot would leave both the text and the picture out; the picture is taken instead.
  it("takes the file of a Markdown-only paste into the plain text field", () => {
    const onPasteFiles = vi.fn();
    const textarea = renderPasting(onPasteFiles);
    const pasted = fireEvent.paste(textarea, { clipboardData: markdownBesideImage });
    expect(onPasteFiles).toHaveBeenCalledWith([image]);
    expect(pasted).toBe(false);
  });

  it("takes a screenshot the clipboard carries only as a file item", () => {
    const onPasteFiles = vi.fn();
    const textarea = renderPasting(onPasteFiles);
    fireEvent.paste(textarea, {
      clipboardData: {
        files: [],
        items: [
          { kind: "string", getAsFile: (): null => null },
          { kind: "file", getAsFile: (): File => image },
        ],
        getData: (): string => "",
      },
    });
    expect(onPasteFiles).toHaveBeenCalledWith([image]);
  });

  it("leaves a paste of text alone, and every paste where the surface takes no files", () => {
    const onPasteFiles = vi.fn();
    const textarea = renderPasting(onPasteFiles);
    const text = fireEvent.paste(textarea, {
      clipboardData: {
        files: [],
        items: [{ kind: "string", getAsFile: (): null => null }],
        getData: (): string => "pasted words",
      },
    });
    expect(text).toBe(true);
    const cells = fireEvent.paste(textarea, {
      clipboardData: { files: [image], items: [], getData: (): string => "A1\tB1" },
    });
    expect(cells).toBe(true);
    expect(onPasteFiles).not.toHaveBeenCalled();
    cleanup();
    const plain = renderPasting();
    expect(
      fireEvent.paste(plain, {
        clipboardData: { files: [image], items: [], getData: (): string => "" },
      }),
    ).toBe(true);
  });
});

describe("useComposerAutoGrow", () => {
  function Draft({ value }: { readonly value: string }): ReactNode {
    const input = useRef<HTMLTextAreaElement>(null);
    useComposerAutoGrow(input, value);
    return (
      <div data-testid="frame">
        <textarea ref={input} readOnly value={value} aria-label="Draft" />
      </div>
    );
  }

  // A scrolling region around the composer lost its place whenever the input shrank to be measured.
  it("keeps the height around the input while it measures the draft", () => {
    const held: string[] = [];
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(186);
    vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockImplementation(function (
      this: HTMLElement,
    ) {
      held.push(this.parentElement?.style.minHeight ?? "");
      return 209;
    });
    try {
      const { rerender } = render(<Draft value="one" />);
      rerender(<Draft value={"one\ntwo"} />);
      expect(held).toEqual(["186px", "186px"]);
      expect(screen.getByRole("textbox", { name: "Draft" })).toHaveStyle({ height: "209px" });
      expect(screen.getByTestId("frame").style.minHeight).toBe("");
      rerender(<Draft value="" />);
      expect(screen.getByRole("textbox", { name: "Draft" }).style.height).toBe("auto");
      expect(screen.getByTestId("frame").style.minHeight).toBe("");
    } finally {
      vi.restoreAllMocks();
    }
  });
});

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import { AttachedFiles, SentFiles } from "./FileCard";
import { FileTypeIcon } from "./FileTypeIcon";
import type { ReadPicture, ShownFile } from "./file-model";

const REPORT = "Quarterly report.pdf";
const PDF: ShownFile = { id: "pdf", name: REPORT, kind: "document", sizeBytes: 1536 };

function picture(id: string, from: ShownFile["picture"] = [`blob:${id}`]): ShownFile {
  return { id, name: `${id}.png`, kind: "image", sizeBytes: 2048, picture: from };
}

function from(read: () => Promise<string | undefined>): ReadPicture {
  return { read, notDrawn: vi.fn() };
}

function opener(id: string): HTMLElement {
  return screen.getByRole("button", { name: `Open ${id}.png large` });
}

afterEach(() => {
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

// The colour of a file type's drawing, as the icon component paints an image that nothing mutes.
function paint(root: ParentNode): string | null | undefined {
  return root.querySelector("svg[data-file-type] use")?.getAttribute("class");
}

function imagePaint(): string {
  const { container, unmount } = render(<FileTypeIcon name="image.png" />);
  const painted = paint(container) ?? "";
  unmount();
  expect(painted).not.toBe("");
  return painted;
}

describe("AttachedFiles", () => {
  it("names a document's type and size, keeps its ending in view, and removes it", async () => {
    const onRemove = vi.fn();
    const { container } = render(<AttachedFiles files={[PDF]} onRemove={onRemove} />);
    const list = screen.getByRole("list", { name: "Attached files" });
    expect(within(list).getByRole("listitem")).toHaveTextContent("PDF document · 1.5 KB");
    expect(within(list).getByText(REPORT)).toHaveClass("sr-only");
    expect(within(list).getByText("ort.pdf")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(screen.getByRole("button", { name: `Remove ${REPORT}` }));
    expect(onRemove).toHaveBeenCalledExactlyOnceWith("pdf");
  });

  it("offers no remove while the draft may not change, and shows nothing without files", () => {
    const { container, rerender } = render(<AttachedFiles files={[PDF]} onRemove={undefined} />);
    expect(screen.queryByRole("button")).toBeNull();
    rerender(<AttachedFiles files={[]} onRemove={undefined} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("brings a file just added into view, and stays put when one is taken away", () => {
    const three = [PDF, picture("one"), picture("two")];
    const { rerender } = render(<AttachedFiles files={three} onRemove={vi.fn()} />);
    const list = screen.getByRole("list", { name: "Attached files" });
    Object.defineProperty(list, "scrollHeight", { value: 240 });
    rerender(<AttachedFiles files={[...three, picture("three")]} onRemove={vi.fn()} />);
    expect(list.scrollTop).toBe(240);
    list.scrollTop = 0;
    rerender(<AttachedFiles files={three} onRemove={vi.fn()} />);
    expect(list.scrollTop).toBe(0);
  });

  it("says that a file is still being read, and that only its beginning goes", () => {
    render(
      <AttachedFiles
        files={[
          { ...picture("shot"), reading: true },
          { ...PDF, shortened: true },
        ]}
        onRemove={vi.fn()}
      />,
    );
    const [reading, shortened] = screen.getAllByRole("listitem");
    expect(reading).toHaveAttribute("aria-busy", "true");
    expect(reading).toHaveTextContent("Reading …");
    expect(screen.queryByRole("button", { name: "Open shot.png large" })).toBeNull();
    expect(shortened).toHaveTextContent("Only the beginning");
    expect(shortened).toHaveTextContent("too long to send in full");
  });

  it("falls back to the picture icon when the preview does not show", () => {
    render(<AttachedFiles files={[picture("broken")]} onRemove={vi.fn()} />);
    fireEvent.error(opener("broken").querySelector("img")!);
    expect(screen.queryByRole("button", { name: "Open broken.png large" })).toBeNull();
    expect(screen.getByRole("button", { name: "Remove broken.png" })).toBeInTheDocument();
  });
});

describe("SentFiles", () => {
  it("shows pictures first, then the documents, without a remove", async () => {
    const { container } = render(<SentFiles files={[PDF, picture("chart")]} />);
    const items = within(screen.getByRole("group", { name: "Sent with this message" }));
    const [first, second] = items.getAllByRole("listitem");
    expect(within(first!).getByRole("button", { name: "Open chart.png large" })).toBeVisible();
    expect(second).toHaveTextContent(REPORT);
    expect(items.queryByRole("button", { name: /Remove/u })).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("never cuts a letter of a long name apart", () => {
    // Seven letters from the end stands a family of three, joined by invisible characters.
    const name = "Ausflug der \u{1F468}\u200D\u{1F469}\u200D\u{1F467}am.png";
    const { container } = render(<AttachedFiles files={[{ ...PDF, name }]} onRemove={undefined} />);
    const parts = Array.from(container.querySelectorAll('[aria-hidden="true"] > span'));
    expect(parts.map(({ textContent }) => textContent)).toEqual([
      "Ausflug der ",
      "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}am.png",
    ]);
  });

  it("tries the next place when one shows nothing, and then says the picture is gone", async () => {
    const read = vi.fn().mockResolvedValue(undefined);
    render(<SentFiles files={[picture("old", ["blob:local", "/stored", from(read)])]} />);
    expect(opener("old").querySelector("img")).toHaveAttribute("src", "blob:local");
    fireEvent.error(opener("old").querySelector("img")!);
    expect(opener("old").querySelector("img")).toHaveAttribute("src", "/stored");
    fireEvent.error(opener("old").querySelector("img")!);
    expect(await screen.findByText("Preview no longer available")).toBeInTheDocument();
    expect(read).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button")).toBeNull();
    // A missing picture is still a picture: its icon keeps the format colour (files.html#history).
    expect(paint(screen.getByRole("listitem"))).toBe(imagePaint());
    const tileIcon = screen.getByRole("listitem").querySelector("svg[data-file-type]");
    expect(tileIcon).toHaveAttribute("width", "28");
  });

  it("offers a picture that could not be read again, and keeps the focus in its tile", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("offline"));
    read.mockResolvedValue("blob:found");
    const { container } = render(<SentFiles files={[picture("lost", [from(read)])]} />);
    expect(screen.getByText("Loading image …")).toBeInTheDocument();
    const again = await screen.findByRole("button", {
      name: "lost.png: Image could not be loaded. Try again",
    });
    expect(await axe(container)).toHaveNoViolations();
    expect(paint(again)).toBe(imagePaint());
    await userEvent.click(again);
    await waitFor(() => {
      expect(opener("lost").querySelector("img")).toHaveAttribute("src", "blob:found");
    });
    // The button that opens the picture takes the focus over from the one that was pressed.
    expect(opener("lost")).toHaveFocus();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("tells a stored picture that is gone from one the server could not send", async () => {
    const held = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    render(<SentFiles files={[picture("kept", [{ address: "/stored", held }])]} />);
    fireEvent.error(opener("kept").querySelector("img")!);
    await userEvent.click(await screen.findByRole("button", { name: /Try again/u }));
    expect(opener("kept").querySelector("img")).toHaveAttribute("src", "/stored");
    fireEvent.error(opener("kept").querySelector("img")!);
    expect(await screen.findByText("Preview no longer available")).toBeInTheDocument();
    expect(held.mock.calls).toEqual([["/stored"], ["/stored"]]);
  });

  it("offers another try when the server could not be asked whether it holds the picture", async () => {
    const held = vi.fn().mockRejectedValue(new Error("offline"));
    render(<SentFiles files={[picture("asked", [{ address: "/stored", held }])]} />);
    fireEvent.error(opener("asked").querySelector("img")!);
    expect(await screen.findByRole("button", { name: /Try again/u })).toBeInTheDocument();
  });

  it("offers another try each time, with the focus on its button", async () => {
    render(
      <SentFiles files={[picture("again", [from(() => Promise.reject(new Error("off")))])]} />,
    );
    await userEvent.click(await screen.findByRole("button", { name: /Try again/u }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Try again/u })).toHaveFocus();
    });
  });

  it("does not call a picture gone that was read and could not be drawn", async () => {
    const read = vi.fn().mockResolvedValue("data:image/png;base64,AAAA");
    const notDrawn = vi.fn();
    render(<SentFiles files={[picture("damaged", [{ read, notDrawn }])]} />);
    fireEvent.error(
      (await screen.findByRole("button", { name: "Open damaged.png large" })).querySelector("img")!,
    );
    expect(await screen.findByRole("button", { name: /Try again/u })).toBeInTheDocument();
    expect(screen.queryByText("Preview no longer available")).toBeNull();
    expect(notDrawn).toHaveBeenCalledOnce();
  });

  it("keeps showing the stored picture when the page's own copy leaves the list", () => {
    const stored = { address: "/stored", held: vi.fn() };
    const { rerender } = render(<SentFiles files={[picture("both", ["blob:local", stored])]} />);
    fireEvent.error(opener("both").querySelector("img")!);
    rerender(<SentFiles files={[picture("both", [stored])]} />);
    expect(opener("both").querySelector("img")).toHaveAttribute("src", "/stored");
  });

  it("shows each file its own picture when one takes the place of another", async () => {
    const reads = ["one", "two"].map((id) => vi.fn().mockResolvedValue(`blob:${id}`));
    const show = (at: number): ShownFile => ({
      ...picture("same", [from(reads[at]!)]),
      id: String(at),
    });
    const { rerender } = render(<AttachedFiles files={[show(0)]} onRemove={undefined} />);
    await waitFor(() => {
      expect(opener("same").querySelector("img")).toHaveAttribute("src", "blob:one");
    });
    rerender(<AttachedFiles files={[show(1)]} onRemove={undefined} />);
    await waitFor(() => {
      expect(opener("same").querySelector("img")).toHaveAttribute("src", "blob:two");
    });
  });

  it("speaks German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <SentFiles files={[PDF, picture("bild")]} />
      </I18nProvider>,
    );
    expect(screen.getByRole("group", { name: "Mit dieser Nachricht gesendet" })).toHaveTextContent(
      "PDF-Dokument · 1,5 KB",
    );
    expect(screen.getByRole("button", { name: "bild.png groß anzeigen" })).toBeInTheDocument();
  });
});

describe("the large view", () => {
  function shown(): HTMLElement {
    return within(screen.getByRole("dialog")).getByRole("img");
  }

  it("keeps each picture's own state when an answer about the last one comes late", async () => {
    let answer: (held: boolean) => void = () => undefined;
    const late = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
    const lost = vi.fn().mockRejectedValue(new Error("offline"));
    const files = [picture("one", [{ address: "/one", held: late }]), picture("two", [from(lost)])];
    render(<SentFiles files={files} />);
    await screen.findByRole("button", { name: /^two\.png: .*Try again/u });
    await userEvent.click(opener("one"));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.error(shown());
    await userEvent.click(dialog.getByRole("button", { name: "Next image" }));
    await dialog.findByRole("button", { name: "Try again" });
    const reads = lost.mock.calls.length;
    await act(async () => {
      answer(false);
      await Promise.resolve();
    });
    expect(dialog.getByRole("button", { name: "Try again" })).toBeVisible();
    expect(lost).toHaveBeenCalledTimes(reads);
  });

  it("reads a tile's picture again once the large view has shown it", async () => {
    const read = vi.fn().mockRejectedValueOnce(new Error("offline"));
    read.mockResolvedValue("blob:two");
    render(<SentFiles files={[picture("one"), picture("two", [from(read)])]} />);
    await screen.findByRole("button", { name: /^two\.png: .*Try again/u });
    await userEvent.click(opener("one"));
    await userEvent.click(screen.getByRole("button", { name: "Next image" }));
    await waitFor(() => {
      expect(shown()).toHaveAttribute("src", "blob:two");
    });
    await userEvent.keyboard("{Escape}");
    await waitFor(() => {
      expect(opener("two").querySelector("img")).toHaveAttribute("src", "blob:two");
    });
  });

  it("opens by a click, names the picture's facts, and gives the focus back", async () => {
    render(<SentFiles files={[picture("chart")]} />);
    await userEvent.click(opener("chart"));
    const dialog = screen.getByRole("dialog", { name: /chart\.png/u });
    Object.defineProperties(shown(), {
      naturalWidth: { value: 1600 },
      naturalHeight: { value: 1073 },
    });
    fireEvent.load(shown());
    expect(dialog).toHaveTextContent("Image · 1600 × 1073 · 2.0 KB");
    expect(within(dialog).queryByRole("button", { name: "Next image" })).toBeNull();
    expect(within(dialog).getByRole("link", { name: "Download" })).toHaveAttribute(
      "download",
      "chart.png",
    );
    expect(await axe(dialog)).toHaveNoViolations();
    await userEvent.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => {
      expect(opener("chart")).toHaveFocus();
    });
  });

  it("goes round several pictures with the arrow keys and the header's buttons", async () => {
    render(<SentFiles files={[picture("one"), picture("two"), picture("three")]} />);
    await userEvent.click(opener("one"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("1 of 3");
    Object.defineProperties(shown(), {
      naturalWidth: { value: 1600 },
      naturalHeight: { value: 1073 },
    });
    fireEvent.load(shown());
    expect(dialog).toHaveTextContent("1600 × 1073");
    fireEvent.keyDown(within(dialog).getByRole("group"), { key: "ArrowLeft" });
    expect(shown()).toHaveAttribute("alt", "three.png");
    // The next picture never carries the size of the one before it.
    expect(dialog).not.toHaveTextContent("1600 × 1073");
    await userEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Next image" }));
    expect(shown()).toHaveAttribute("alt", "two.png");
    await userEvent.click(within(dialog).getByRole("button", { name: "Previous image" }));
    expect(dialog).toHaveTextContent("1 of 3");
  });

  it("hears the arrow keys on every control of the view, but not with a modifier", async () => {
    render(<SentFiles files={[picture("one"), picture("two"), picture("three")]} />);
    await userEvent.click(opener("one"));
    await userEvent.click(screen.getByRole("button", { name: "Next image" }));
    await userEvent.keyboard("{ArrowRight}");
    expect(shown()).toHaveAttribute("alt", "three.png");
    await userEvent.keyboard("{Alt>}{ArrowLeft}{/Alt}{Meta>}{ArrowLeft}{/Meta}{ArrowDown}");
    expect(shown()).toHaveAttribute("alt", "three.png");
  });

  it("scrolls the original size with the arrow keys right after its button was pressed", async () => {
    render(<SentFiles files={[picture("one"), picture("two")]} />);
    await userEvent.click(opener("one"));
    await userEvent.click(screen.getByRole("button", { name: "Original size" }));
    const stage = within(screen.getByRole("dialog")).getByRole("group");
    const scrollBy = vi.fn();
    stage.scrollBy = scrollBy;
    await userEvent.keyboard("{ArrowDown}{ArrowLeft}");
    expect(scrollBy.mock.calls).toEqual([[{ left: 0, top: 40 }], [{ left: -40, top: 0 }]]);
    stage.focus();
    await userEvent.keyboard("{ArrowDown}");
    expect(scrollBy).toHaveBeenCalledTimes(2);
    expect(shown()).toHaveAttribute("alt", "one.png");
  });

  it("reads a picture again from the large view", async () => {
    const held = vi.fn().mockResolvedValue(true);
    render(<SentFiles files={[picture("late", [{ address: "/stored", held }])]} />);
    await userEvent.click(opener("late"));
    fireEvent.error(shown());
    const dialog = screen.getByRole("dialog");
    await userEvent.click(await within(dialog).findByRole("button", { name: "Try again" }));
    expect(within(dialog).getByRole("group")).toHaveFocus();
    expect(shown()).toHaveAttribute("src", "/stored");
  });

  it("leaves the arrow keys to scrolling at the original size", async () => {
    render(<SentFiles files={[picture("one"), picture("two")]} />);
    await userEvent.click(opener("one"));
    await userEvent.click(screen.getByRole("button", { name: "Original size" }));
    const stage = within(screen.getByRole("dialog")).getByRole("group");
    expect(stage).toHaveAttribute("data-original", "true");
    stage.focus();
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    expect(shown()).toHaveAttribute("alt", "one.png");
    await userEvent.click(screen.getByRole("button", { name: "Fit window" }));
    fireEvent.keyDown(stage, { key: "ArrowRight" });
    expect(shown()).toHaveAttribute("alt", "two.png");
  });

  it("says that the picture is gone instead of showing a broken image", async () => {
    render(<SentFiles files={[picture("late")]} />);
    await userEvent.click(opener("late"));
    fireEvent.error(shown());
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("Preview no longer available");
    expect(within(dialog).queryByRole("link", { name: "Download" })).toBeNull();
    expect(paint(within(dialog).getByText("Preview no longer available").parentElement!)).toBe(
      imagePaint(),
    );
  });

  it("closes when its file leaves the list", async () => {
    const { rerender } = render(
      <AttachedFiles files={[picture("one"), PDF]} onRemove={undefined} />,
    );
    await userEvent.click(opener("one"));
    rerender(<AttachedFiles files={[PDF]} onRemove={undefined} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(<AttachedFiles files={[picture("one"), PDF]} onRemove={undefined} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

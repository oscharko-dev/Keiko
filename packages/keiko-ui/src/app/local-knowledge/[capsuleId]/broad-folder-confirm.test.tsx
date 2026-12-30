// Where the broad-folder question lands (design-system/knowledge-pods.html#create): it opens below the
// Add documents button or a source's path field, often past the lower edge of a default-size window,
// so it comes into sight whole and the keyboard never waits on a control nobody can see.
//
// jsdom has no layout. `usePodWindow` gives the page one: the window body is the scroll container and
// every element sits at a fixed place in its content. `focus` and `scrollIntoView` scroll it as a
// browser does: by the least distance, not at all for what already shows, and not for `preventScroll`.
// What is higher than the window cannot show whole: from below, it comes in with its upper edge first.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { KnowledgeCapsuleId } from "@oscharko-dev/keiko-contracts";
import type { SourceIndexStats } from "@/lib/local-knowledge-api";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import { AddDocuments } from "./add-documents";
import { BroadFolderConfirm } from "./broad-folder-confirm";
import { SourceRebindControl } from "./source-rebind-control";
import { translateLocalKnowledge } from "../local-knowledge-i18n";

vi.mock("@/lib/native-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/native-file-dialog")>();
  return {
    ...actual,
    nativeFileDialogSupported: vi.fn(async () => true),
    nativeFileDialogCapability: vi.fn(async () => ({
      supported: true,
      modes: ["open-file", "open-files", "open-directory"],
    })),
    pickWithNativeDialog: vi.fn(async () => ({
      kind: "picked",
      paths: ["/Users/dev/Desktop"],
    })),
  };
});

const POD = "cap-42" as KnowledgeCapsuleId;
const BROAD = {
  confirmationRequired: { reason: "location", fileCount: 40, capped: false },
} as const;
const QUESTION = "“Desktop” is a whole top-level folder";
const SOURCE: SourceIndexStats = {
  sourceId: "src-1",
  displayName: "Docs",
  scope: { kind: "folder", rootPath: "/Users/dev/docs", recursive: true },
  indexedCount: 1,
  failedCount: 0,
  skippedCount: 0,
};

interface Place {
  readonly top: number;
  readonly bottom: number;
}

const VIEW_HEIGHT = 500;
/** Lower than the question (140), higher than its answers (32). */
const LOW_VIEW_HEIGHT = 120;

function isQuestion(element: Element): boolean {
  return element.matches('section[data-tone="hint"]');
}

/** The question starts just above the lower edge and ends below it, its answers last. */
function placeOf(element: Element): Place {
  if (isQuestion(element)) return { top: 480, bottom: 620 };
  const question = element.closest('section[data-tone="hint"]');
  if (question !== null) return { top: 576, bottom: 608 };
  return { top: 80, bottom: 112 };
}

interface PodWindow {
  readonly shows: (element: Element) => boolean;
  readonly scrollTo: (top: number) => void;
}

function usePodWindow(
  place: (element: Element) => Place = placeOf,
  viewHeight = VIEW_HEIGHT,
): PodWindow {
  let scrollTop = 0;
  const shows = (element: Element): boolean => {
    const { top, bottom } = place(element);
    return top >= scrollTop && bottom <= scrollTop + viewHeight;
  };
  const reveal = (element: Element): void => {
    const { top, bottom } = place(element);
    const above = top < scrollTop;
    const below = bottom > scrollTop + viewHeight;
    // Neither edge is out of sight, or both are: `block: "nearest"` leaves the window alone.
    if (above === below) return;
    const higherThanWindow = bottom - top > viewHeight;
    scrollTop = above === higherThanWindow ? bottom - viewHeight : top;
  };
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (
    this: HTMLElement,
  ): void {
    reveal(this);
  });
  const focus = HTMLElement.prototype.focus;
  vi.spyOn(HTMLElement.prototype, "focus").mockImplementation(function (
    this: HTMLElement,
    options?: FocusOptions,
  ): void {
    focus.call(this, options);
    if (options?.preventScroll !== true && document.activeElement === this) reveal(this);
  });
  return {
    shows,
    scrollTo: (top): void => {
      scrollTop = top;
    },
  };
}

function addDocuments(): ReactNode {
  return (
    <AddDocuments
      capsuleId={POD}
      empty={false}
      disabled={false}
      onAdded={vi.fn()}
      connectImpl={vi.fn().mockResolvedValue(BROAD)}
    />
  );
}

function rebindForm(): ReactNode {
  return (
    <SourceRebindControl
      capsuleId={POD}
      source={SOURCE}
      opened
      onRebound={vi.fn()}
      rebindImpl={vi.fn().mockResolvedValue(BROAD)}
    />
  );
}

async function askByAdding(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  render(addDocuments());
  const add = await screen.findByRole("button", { name: "Add documents" });
  await waitFor(() => expect(add).toBeEnabled());
  await user.click(add);
  await user.click(screen.getByRole("menuitem", { name: "Folder…" }));
}

async function askByRebinding(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  render(rebindForm());
  const input = screen.getByRole("textbox");
  await user.clear(input);
  await user.type(input, "/Users/dev/Desktop{Enter}");
}

const ENTRY_PATHS = [
  [
    "Add documents",
    askByAdding,
    (): HTMLElement => screen.getByRole("button", { name: "Add documents" }),
  ],
  ["Choose folder again", askByRebinding, (): HTMLElement => screen.getByRole("textbox")],
] as const;

let podWindow: PodWindow;

beforeEach(() => {
  podWindow = usePodWindow();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(ENTRY_PATHS)("the broad-folder question after %s", (_name, ask, entryPoint) => {
  it("comes into sight whole, with the focused Cancel in it", async () => {
    await ask(userEvent.setup());

    const question = await screen.findByRole("region", { name: QUESTION });
    const cancel = within(question).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(podWindow.shows(question)).toBe(true);
    expect(podWindow.shows(cancel)).toBe(true);
  });

  it("brings the focused Cancel into sight in a window lower than the question", async () => {
    vi.restoreAllMocks();
    podWindow = usePodWindow(placeOf, LOW_VIEW_HEIGHT);
    await ask(userEvent.setup());

    const question = await screen.findByRole("region", { name: QUESTION });
    const cancel = within(question).getByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(podWindow.shows(cancel)).toBe(true);
    // Only the focus can have done that: scrolled to the question alone, the window cuts Cancel off.
    podWindow.scrollTo(0);
    question.scrollIntoView({ block: "nearest" });
    expect(podWindow.shows(cancel)).toBe(false);
  });

  it("hands the keyboard back to a control that is in sight", async () => {
    const user = userEvent.setup();
    await ask(user);
    const question = await screen.findByRole("region", { name: QUESTION });
    // The person scrolled on: where adding starts is above the upper edge now.
    podWindow.scrollTo(300);

    await user.click(within(question).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(entryPoint()).toHaveFocus());
    expect(podWindow.shows(entryPoint())).toBe(true);
  });
});

describe("the broad-folder question", () => {
  it("offers one confirmation and disables both answers while it is submitted", async () => {
    const user = userEvent.setup();
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const view = (busy: boolean): ReactNode => (
      <BroadFolderConfirm
        folderPath="/fixtures/Desktop"
        confirmation={BROAD.confirmationRequired}
        busy={busy}
        onCancel={onCancel}
        onConfirm={onConfirm}
        returnFocus={() => null}
        t={(key, values) => translateLocalKnowledge("en", key, values)}
      />
    );
    const { rerender } = render(view(false));
    const question = screen.getByRole("region", { name: QUESTION });
    const confirm = within(question).getByRole("button", { name: "Add this folder" });
    const cancel = within(question).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    await user.click(confirm);
    expect(onConfirm).toHaveBeenCalledOnce();
    rerender(view(true));
    expect(confirm).toHaveAttribute("aria-busy", "true");
    expect(cancel).toBeDisabled();
    await user.click(confirm);
    await user.click(cancel);
    expect(onConfirm).toHaveBeenCalledOnce();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it.each([
    [
      "en",
      "“Records” is a whole top-level folder",
      "Include the whole folder and its subfolders",
      "Cancel",
    ],
    [
      "de",
      "„Records“ ist ein ganzer Hauptordner",
      "Den ganzen Ordner mit allen Unterordnern",
      "Abbrechen",
    ],
  ] as const)(
    "asks about a location without claiming a count in %s",
    (locale, title, copy, cancel) => {
      render(
        <BroadFolderConfirm
          folderPath="/fixtures/Records"
          confirmation={{ reason: "location", fileCount: 0, capped: true }}
          busy={false}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
          returnFocus={() => null}
          t={(key, values) => translateLocalKnowledge(locale, key, values)}
        />,
      );
      const question = screen.getByRole("region", { name: title });
      expect(question).toHaveTextContent(copy);
      expect(within(question).getByRole("button", { name: cancel })).toHaveFocus();
    },
  );
  it.each([
    ["en", "Keiko could only check part of “Records”", "at least 1 file.", "Cancel"],
    ["de", "Keiko konnte „Records“ nur teilweise prüfen", "mindestens 1 Datei.", "Abbrechen"],
  ] as const)(
    "describes a capped count of one accurately in %s",
    (locale, title, count, cancel) => {
      render(
        <BroadFolderConfirm
          folderPath="/fixtures/Records"
          confirmation={{ reason: "file-count", fileCount: 1, capped: true }}
          busy={false}
          onCancel={vi.fn()}
          onConfirm={vi.fn()}
          returnFocus={() => null}
          t={(key, values) => translateLocalKnowledge(locale, key, values)}
        />,
      );
      const question = screen.getByRole("region", { name: title });
      expect(question).toHaveTextContent(count);
      expect(within(question).getByRole("button", { name: cancel })).toHaveFocus();
    },
  );
  it.each([
    ["de", "12.345"],
    ["en", "12,345"],
  ] as const)("groups a large folder count in %s", async (locale, grouped) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      render(
        <I18nProvider>
          <BroadFolderConfirm
            folderPath="/fixtures/Records"
            confirmation={{ reason: "file-count", fileCount: 12345, capped: false }}
            busy={false}
            onCancel={vi.fn()}
            onConfirm={vi.fn()}
            returnFocus={() => null}
            t={(key, values) => translateLocalKnowledge(locale, key, values)}
          />
        </I18nProvider>,
      );
      await waitFor(() => expect(screen.getByRole("region")).toHaveTextContent(grouped));
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
  it("leaves the window where it is when the question already shows", async () => {
    vi.restoreAllMocks();
    const place = { top: 80, bottom: 112 };
    podWindow = usePodWindow(() => place);
    podWindow.scrollTo(40);
    await askByAdding(userEvent.setup());
    await screen.findByRole("region", { name: QUESTION });

    // Scrolled by nothing: 40 still shows a line at 40, one pixel further down would not.
    place.top = 40;
    expect(podWindow.shows(screen.getByRole("region", { name: QUESTION }))).toBe(true);
    place.top = 39;
    expect(podWindow.shows(screen.getByRole("region", { name: QUESTION }))).toBe(false);
  });
});

describe("the Choose folder again form", () => {
  it("opens with its focused path field in sight", () => {
    vi.restoreAllMocks();
    podWindow = usePodWindow(() => ({ top: 700, bottom: 732 }));
    render(rebindForm());

    const input = screen.getByRole("textbox");
    expect(input).toHaveFocus();
    expect(podWindow.shows(input)).toBe(true);
  });
});

describe("the broad-folder question about a folder with one file", () => {
  it("does not count one file in the plural", async () => {
    const one = { confirmationRequired: { ...BROAD.confirmationRequired, fileCount: 1 } };
    const user = userEvent.setup();
    render(
      <AddDocuments
        capsuleId={POD}
        empty={false}
        disabled={false}
        onAdded={vi.fn()}
        connectImpl={vi.fn().mockResolvedValue(one)}
      />,
    );
    const add = await screen.findByRole("button", { name: "Add documents" });
    await waitFor(() => expect(add).toBeEnabled());
    await user.click(add);
    await user.click(screen.getByRole("menuitem", { name: "Folder…" }));

    const question = await screen.findByRole("region", { name: QUESTION });
    expect(question).toHaveTextContent("that is 1 file.");
  });
});

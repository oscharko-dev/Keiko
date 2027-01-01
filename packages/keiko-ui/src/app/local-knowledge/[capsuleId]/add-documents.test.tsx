// One "Add documents" button (design-system/knowledge-pods.html#create). The server's capability
// decides the picker: the combined macOS panel, the Windows/Linux two-item menu, or path entry where
// no system dialog exists. The path-mapping helpers stay REAL so the root/relative-files folding is
// exercised; only the capability and the pick call are mocked.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { LOCAL_KNOWLEDGE_FILE_FILTERS } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-file-selection";
import type {
  KnowledgeCapsuleId,
  NativeFileDialogCapability,
  NativeFileDialogMode,
} from "@oscharko-dev/keiko-contracts";
import type { CapsuleDetailResponse, connectCapsuleSource } from "@/lib/local-knowledge-api";
import { translateLocalKnowledge, type I18nTranslate } from "../local-knowledge-i18n";
import { AddDocuments, addedLabel, scopesFromSelections } from "./add-documents";

vi.mock("@/lib/native-file-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/native-file-dialog")>();
  return {
    ...actual,
    nativeFileDialogSupported: vi.fn(async () => true),
    nativeFileDialogCapability: vi.fn(async () => ({ supported: true, modes: [] })),
    pickWithNativeDialog: vi.fn(async () => ({ kind: "cancelled" }) as const),
  };
});

import {
  nativeFileDialogCapability,
  nativeFileDialogSupported,
  pickWithNativeDialog,
} from "@/lib/native-file-dialog";

const mockPick = vi.mocked(pickWithNativeDialog);
const mockSupported = vi.mocked(nativeFileDialogSupported);
const mockCapability = vi.mocked(nativeFileDialogCapability);

const t: I18nTranslate = (key, values) => translateLocalKnowledge("en", key, values);

const SEPARATE: readonly NativeFileDialogMode[] = ["open-file", "open-files", "open-directory"];
const NATIVE_DOCUMENT_FILTERS = LOCAL_KNOWLEDGE_FILE_FILTERS.map((filter) => ({
  name: t(`localKnowledge.detail.connect.filter.${filter.id}`),
  extensions: filter.extensions,
}));
const POD = "cap-42" as KnowledgeCapsuleId;

function useHost(capability: NativeFileDialogCapability): void {
  mockSupported.mockResolvedValue(capability.supported);
  mockCapability.mockResolvedValue(capability);
}

type ConnectMock = Mock<typeof connectCapsuleSource>;

function connected(): ConnectMock {
  return vi
    .fn<typeof connectCapsuleSource>()
    .mockResolvedValue({ capsule: { id: POD } } as unknown as CapsuleDetailResponse);
}

interface Rendered {
  readonly connectImpl: ConnectMock;
  readonly onAdded: Mock<(label: string) => void>;
  readonly container: HTMLElement;
}

/** The closed options line under Add documents: "Options: name, code repository". */
const OPTIONS_SUMMARY = new RegExp(`^${t("localKnowledge.add.options")}:`, "u");

function optionsSummary(): HTMLElement {
  return screen.getByText(OPTIONS_SUMMARY);
}

function renderAdd(
  overrides: { readonly empty?: boolean; readonly disabled?: boolean } = {},
): Rendered {
  const connectImpl = connected();
  const onAdded = vi.fn<(label: string) => void>();
  const { container } = render(
    <AddDocuments
      capsuleId={POD}
      empty={overrides.empty ?? false}
      disabled={overrides.disabled ?? false}
      onAdded={onAdded}
      connectImpl={connectImpl}
    />,
  );
  return { connectImpl, onAdded, container };
}

async function addButton(): Promise<HTMLElement> {
  const button = await screen.findByRole("button", { name: t("localKnowledge.add.button") });
  await waitFor(() => expect(button).toBeEnabled());
  return button;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockPick.mockResolvedValue({ kind: "cancelled" });
  useHost({ supported: true, modes: SEPARATE });
});

describe("AddDocuments — a server that still lists the combined dialog", () => {
  // The combined files-and-folders panel was withdrawn: opened from the server it did not take the
  // keyboard focus on a real Mac, so files could not be picked and Open returned the shown folder.
  // An older server may still list the mode; the button never opens it.
  beforeEach(() => useHost({ supported: true, modes: [...SEPARATE, "open-files-or-directories"] }));

  it("opens Folder… and Files… instead of the combined panel", async () => {
    const user = userEvent.setup();
    renderAdd();

    await user.click(await addButton());

    expect(screen.getByRole("menu", { name: t("localKnowledge.add.menu") })).toBeVisible();
    expect(mockPick).not.toHaveBeenCalled();
  });

  it("sends the optional display name when one source is added", async () => {
    const user = userEvent.setup();
    mockPick.mockResolvedValueOnce({ kind: "picked", paths: ["/docs/manuals"] });
    const { connectImpl } = renderAdd();

    const add = await addButton();
    await user.click(optionsSummary());
    await user.type(screen.getByLabelText(/display name \(optional\)/i), "Engineering Manuals");
    await user.click(add);
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.folder") }));

    await waitFor(() =>
      expect(connectImpl).toHaveBeenCalledWith(
        POD,
        { kind: "folder", rootPath: "/docs/manuals", recursive: true },
        "Engineering Manuals",
      ),
    );
  });
});

describe("AddDocuments — Windows and Linux: Folder… and Files…", () => {
  it("opens a two-item menu from the same button", async () => {
    const user = userEvent.setup();
    renderAdd();

    await user.click(await addButton());

    const menu = screen.getByRole("menu", { name: t("localKnowledge.add.menu") });
    expect(menu).toBeVisible();
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      t("localKnowledge.add.folder"),
      t("localKnowledge.add.files"),
    ]);
    expect(mockPick).not.toHaveBeenCalled();
  });

  it("adds a folder source through Folder…", async () => {
    const user = userEvent.setup();
    mockPick.mockResolvedValueOnce({ kind: "picked", paths: ["/repo/docs"] });
    const { connectImpl, onAdded } = renderAdd();

    await user.click(await addButton());
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.folder") }));

    expect(mockPick).toHaveBeenCalledWith({
      mode: "open-directory",
      title: t("localKnowledge.detail.connect.chooseFolder"),
    });
    await waitFor(() =>
      expect(connectImpl).toHaveBeenCalledWith(POD, {
        kind: "folder",
        rootPath: "/repo/docs",
        recursive: true,
      }),
    );
    expect(onAdded).toHaveBeenCalledWith("docs");
  });

  it("folds files picked through Files… into a shared root and relative file list", async () => {
    const user = userEvent.setup();
    mockPick.mockResolvedValueOnce({
      kind: "picked",
      paths: ["/repo/README.md", "/repo/CHANGELOG.md"],
    });
    const { connectImpl } = renderAdd();

    await user.click(await addButton());
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.files") }));

    expect(mockPick).toHaveBeenCalledWith({
      mode: "open-files",
      title: t("localKnowledge.detail.connect.chooseFiles"),
      filters: NATIVE_DOCUMENT_FILTERS,
    });
    await waitFor(() =>
      expect(connectImpl).toHaveBeenCalledWith(POD, {
        kind: "files",
        rootPath: "/repo",
        files: ["README.md", "CHANGELOG.md"],
      }),
    );
  });

  it("counts the individual files kept when a later folder fails", async () => {
    const user = userEvent.setup();
    mockPick.mockResolvedValueOnce({
      kind: "picked",
      paths: ["/fixtures/left/a.pdf", "/fixtures/left/b.pdf", "/fixtures/right/c.pdf"],
    });
    const { connectImpl, onAdded } = renderAdd();
    connectImpl.mockResolvedValueOnce({ capsule: { id: POD } } as unknown as CapsuleDetailResponse);
    connectImpl.mockRejectedValueOnce(new Error("Pick failed"));
    await user.click(await addButton());
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.files") }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("2 of 3 items added.");
    expect(alert).toHaveTextContent("Pick failed");
    expect(connectImpl).toHaveBeenCalledTimes(2);
    expect(onAdded).toHaveBeenCalledOnce();
  });

  it("keeps the valid subset of a mixed pick and says how many were skipped (#2906)", async () => {
    const user = userEvent.setup();
    mockPick.mockResolvedValueOnce({
      kind: "picked",
      paths: ["/home/user/Desktop/Inside Agentic AI.pdf"],
      rejectedCount: 1,
    });
    const { connectImpl } = renderAdd();

    await user.click(await addButton());
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.files") }));

    await waitFor(() =>
      expect(connectImpl).toHaveBeenCalledWith(POD, {
        kind: "files",
        rootPath: "/home/user/Desktop",
        files: ["Inside Agentic AI.pdf"],
      }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "1 selected item could not be added and was skipped.",
    );
  });

  it("surfaces a calm message when the dialog is busy and adds nothing", async () => {
    const user = userEvent.setup();
    mockPick.mockResolvedValueOnce({ kind: "busy" });
    const { connectImpl } = renderAdd();

    await user.click(await addButton());
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.folder") }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "A native dialog is already open. Close it first.",
    );
    expect(connectImpl).not.toHaveBeenCalled();
  });

  it("disables Files… in repository mode and says why", async () => {
    const user = userEvent.setup();
    renderAdd();

    const add = await addButton();
    await user.click(optionsSummary());
    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));
    await user.click(add);

    expect(screen.getByRole("menuitem", { name: /Files…/u })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    expect(
      screen.getByText(t("localKnowledge.detail.connect.repositoryFilesDisabledNote")),
    ).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: t("localKnowledge.add.folder") }),
    ).not.toHaveAttribute("aria-disabled");
  });
});

describe("AddDocuments — no system dialog: path entry", () => {
  beforeEach(() => useHost({ supported: false, modes: [] }));

  /** Path entry waits behind the one Add documents button; this opens it. */
  async function openPathEntry(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
    await user.click(await addButton());
    return screen.findByLabelText(/folder or file/i);
  }

  it("keeps the empty pod's one primary button and opens path entry behind it", async () => {
    const user = userEvent.setup();
    renderAdd({ empty: true });
    // The same card as with a system dialog: the primary button and what it adds (#create).
    const add = await addButton();
    expect(add).toHaveAttribute("data-variant", "primary");
    expect(add).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText(t("localKnowledge.add.empty.pick"))).toBeVisible();
    expect(screen.queryByLabelText(/folder or file/i)).toBeNull();
    const input = await openPathEntry(user);
    expect(input).toBeVisible();
    // The path is the one step; the rest waits, closed, behind Options, and nothing on the way is
    // raw English or a code example.
    const more = optionsSummary().closest("details");
    expect(more).not.toBeNull();
    expect(more).not.toHaveAttribute("open");
    expect(more).not.toContainElement(input);
    expect(input).toHaveAttribute("placeholder", t("localKnowledge.add.manual.placeholder"));
  });

  it("keeps path entry closed behind the one Add documents button on a pod with documents", async () => {
    const user = userEvent.setup();
    renderAdd();
    const add = await addButton();
    expect(add).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByLabelText(/folder or file/i)).toBeNull();
    expect(screen.queryByText(OPTIONS_SUMMARY)).toBeNull();

    await user.click(add);
    expect(add).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByLabelText(/folder or file/i)).toBeVisible();

    await user.click(add);
    expect(screen.queryByLabelText(/folder or file/i)).toBeNull();
  });

  it("closes path entry again once the documents were added", async () => {
    const user = userEvent.setup();
    const { onAdded } = renderAdd();
    await user.type(await openPathEntry(user), "/docs/manuals");
    await user.click(screen.getByRole("button", { name: t("localKnowledge.add.manual.add") }));
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("manuals"));
    expect(screen.queryByLabelText(/folder or file/i)).toBeNull();
    expect(await addButton()).toHaveAttribute("aria-expanded", "false");
  });

  it("connects a folder scope by default", async () => {
    const user = userEvent.setup();
    const { connectImpl, onAdded } = renderAdd();

    await user.type(await openPathEntry(user), "/docs/manuals");
    await user.click(screen.getByRole("button", { name: t("localKnowledge.add.manual.add") }));

    await waitFor(() =>
      expect(connectImpl).toHaveBeenCalledWith(POD, {
        kind: "folder",
        rootPath: "/docs/manuals",
        recursive: true,
      }),
    );
    expect(onAdded).toHaveBeenCalledWith("manuals");
  });

  it("builds a file-list source when relative document paths are provided", async () => {
    const user = userEvent.setup();
    const { connectImpl } = renderAdd();

    await user.type(await openPathEntry(user), "/repo");
    await user.type(
      screen.getByLabelText(/process only specific documents/i),
      "src/app.ts{enter}README.md{enter}src/app.ts",
    );
    await user.click(screen.getByRole("button", { name: t("localKnowledge.add.manual.add") }));

    await waitFor(() =>
      expect(connectImpl).toHaveBeenCalledWith(POD, {
        kind: "files",
        rootPath: "/repo",
        files: ["src/app.ts", "README.md"],
      }),
    );
  });

  it("clears a pending file list and connects a repository when repository mode is on", async () => {
    const user = userEvent.setup();
    const { connectImpl } = renderAdd();

    await user.type(await openPathEntry(user), "/repo/keiko");
    const files = screen.getByLabelText(/process only specific documents/i);
    await user.type(files, "src/app.ts");
    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));

    expect(files).toHaveValue("");
    expect(files).toBeDisabled();
    await user.click(screen.getByRole("button", { name: t("localKnowledge.add.manual.add") }));
    await waitFor(() =>
      expect(connectImpl).toHaveBeenCalledWith(POD, {
        kind: "repository",
        repositoryRoot: "/repo/keiko",
      }),
    );
  });

  it("keeps a failed connect visible and calls nothing added", async () => {
    const user = userEvent.setup();
    const connectImpl = vi.fn().mockRejectedValue(new Error("folder is outside the workspace"));
    const onAdded = vi.fn();
    render(
      <AddDocuments
        capsuleId={POD}
        empty={false}
        disabled={false}
        onAdded={onAdded}
        connectImpl={connectImpl}
      />,
    );

    await user.type(await openPathEntry(user), "/elsewhere");
    await user.click(screen.getByRole("button", { name: t("localKnowledge.add.manual.add") }));

    expect(await screen.findByRole("alert")).toHaveTextContent("folder is outside the workspace");
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("jest-axe: the open path entry with repository mode has no violations", async () => {
    const user = userEvent.setup();
    const { container } = renderAdd({ empty: true });
    await user.type(await openPathEntry(user), "/repo/keiko");
    await user.click(screen.getByRole("checkbox", { name: /connect as a code repository/i }));
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("AddDocuments — the empty pod", () => {
  it("is the page's one step: a title, the size limit and the primary button", async () => {
    renderAdd({ empty: true });
    expect(screen.getByText(t("localKnowledge.add.empty.title"))).toBeVisible();
    expect(screen.getByText(/up to 1\.0 GB per file/u)).toBeVisible();
    expect(await addButton()).toHaveAttribute("data-variant", "primary");
  });

  it("stays unavailable while another run owns the pod", async () => {
    renderAdd({ disabled: true });
    const button = await screen.findByRole("button", { name: t("localKnowledge.add.button") });
    // The capability answer arrives, yet the button stays disabled.
    await waitFor(() => expect(mockCapability).toHaveBeenCalled());
    expect(button).toBeDisabled();
  });

  it("jest-axe: the empty card has no violations", async () => {
    const { container } = renderAdd({ empty: true });
    await addButton();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("scopesFromSelections and addedLabel", () => {
  it("keeps folders first in pick order and groups files by their folder", () => {
    expect(
      scopesFromSelections(
        [
          { path: "/a/x.md", kind: "file" },
          { path: "/b", kind: "directory" },
          { path: "/a/y.md", kind: "file" },
        ],
        false,
      ),
    ).toEqual([
      { kind: "folder", rootPath: "/b", recursive: true },
      { kind: "files", rootPath: "/a", files: ["x.md", "y.md"] },
    ]);
  });

  it("turns picked folders into repository sources in repository mode", () => {
    expect(scopesFromSelections([{ path: "/repo", kind: "directory" }], true)).toEqual([
      { kind: "repository", repositoryRoot: "/repo" },
    ]);
  });

  it("names one file, one folder, or how many were added", () => {
    const en = t;
    expect(addedLabel([{ kind: "files", rootPath: "/a", files: ["x.md"] }], en)).toBe("x.md");
    expect(addedLabel([{ kind: "folder", rootPath: "C:\\docs\\specs", recursive: true }], en)).toBe(
      "specs",
    );
    expect(
      addedLabel(
        [
          { kind: "folder", rootPath: "/a", recursive: true },
          { kind: "folder", rootPath: "/b", recursive: true },
        ],
        en,
      ),
    ).toBe("2 folders and files");
  });
});

describe("AddDocuments — a broad folder asks once with its file count", () => {
  const BROAD = {
    confirmationRequired: { reason: "location", fileCount: 40, capped: false },
  } as const;

  async function pickFolder(path: string): Promise<ReturnType<typeof userEvent.setup>> {
    const user = userEvent.setup();
    mockPick.mockResolvedValueOnce({ kind: "picked", paths: [path] });
    await user.click(await addButton());
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.folder") }));
    return user;
  }

  it("shows the count calmly, focuses Cancel and adds nothing until confirmed", async () => {
    const { connectImpl, onAdded, container } = renderAdd();
    connectImpl.mockResolvedValueOnce(BROAD);

    await pickFolder("/Users/olli/Desktop");

    const title = t("localKnowledge.add.broad.title.location", { folder: "Desktop" });
    const question = await screen.findByRole("region", { name: title });
    expect(question).toHaveTextContent(t("localKnowledge.add.broad.text.exact", { count: 40 }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: t("common.cancel") })).toHaveFocus();
    });
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onAdded).not.toHaveBeenCalled();
    // A second pick cannot silently drop the open question.
    expect(screen.getByRole("button", { name: t("localKnowledge.add.button") })).toBeDisabled();
    expect(await axe(container)).toHaveNoViolations();
  });

  // `location` covers a home, a drive and every folder directly in home alike (source-breadth.ts), so
  // its title may only say what is true for all of them.
  it("does not call an ordinary folder in home a user or drive folder", async () => {
    const { connectImpl } = renderAdd();
    connectImpl.mockResolvedValueOnce({
      confirmationRequired: { reason: "location", fileCount: 12, capped: false },
    });

    await pickFolder("/Users/dev/keiko-docs");

    expect(
      await screen.findByRole("region", { name: "“keiko-docs” is a whole top-level folder" }),
    ).toHaveTextContent("With all its subfolders that is 12 files.");
    expect(
      translateLocalKnowledge("de", "localKnowledge.add.broad.title.location", {
        folder: "keiko-docs",
      }),
    ).toBe("„keiko-docs“ ist ein ganzer Hauptordner");
  });

  it("confirms only the named folder when a picker returns two broad folders", async () => {
    const { connectImpl, onAdded } = renderAdd();
    const user = userEvent.setup();
    const paths = ["/fixtures/first", "/fixtures/second"];
    mockPick.mockResolvedValueOnce({
      kind: "picked",
      paths,
      selections: paths.map((path) => ({ path, kind: "directory" })),
    });
    connectImpl
      .mockResolvedValueOnce(BROAD)
      .mockImplementationOnce(connected())
      .mockResolvedValueOnce(BROAD);
    await user.click(await addButton());
    await user.click(screen.getByRole("menuitem", { name: t("localKnowledge.add.folder") }));
    await user.click(
      await screen.findByRole("button", { name: t("localKnowledge.add.broad.confirm") }),
    );
    expect(
      await screen.findByRole("region", {
        name: t("localKnowledge.add.broad.title.location", { folder: "second" }),
      }),
    ).toBeVisible();
    expect(connectImpl).toHaveBeenLastCalledWith(POD, {
      kind: "folder",
      rootPath: "/fixtures/second",
      recursive: true,
    });
    await user.click(screen.getByRole("button", { name: t("common.cancel") }));
    expect(connectImpl).toHaveBeenCalledTimes(3);
    expect(onAdded).toHaveBeenCalledWith("first");
  });

  it("adds the folder with the confirmation once the person says Add all", async () => {
    const { connectImpl, onAdded } = renderAdd();
    connectImpl.mockResolvedValueOnce(BROAD);
    const user = await pickFolder("/Users/olli/Desktop");

    await user.click(
      await screen.findByRole("button", { name: t("localKnowledge.add.broad.confirm") }),
    );

    await waitFor(() =>
      expect(connectImpl).toHaveBeenLastCalledWith(
        POD,
        { kind: "folder", rootPath: "/Users/olli/Desktop", recursive: true },
        undefined,
        { confirmBroadFolder: true },
      ),
    );
    expect(onAdded).toHaveBeenCalledWith("Desktop");
    expect(
      screen.queryByRole("button", { name: t("localKnowledge.add.broad.confirm") }),
    ).toBeNull();
  });

  it("adds nothing when the person cancels", async () => {
    const { connectImpl, onAdded } = renderAdd();
    connectImpl.mockResolvedValueOnce(BROAD);
    const user = await pickFolder("/Users/olli/Desktop");

    await user.click(await screen.findByRole("button", { name: t("common.cancel") }));

    expect(connectImpl).toHaveBeenCalledTimes(1);
    expect(onAdded).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: t("localKnowledge.add.broad.confirm") }),
    ).toBeNull();
    // The question took the focus with it; the keyboard goes on where adding starts.
    expect(await addButton()).toHaveFocus();
  });

  it("puts the keyboard back on Add documents when the confirmed folder cannot be added", async () => {
    const { connectImpl, onAdded } = renderAdd();
    connectImpl.mockResolvedValueOnce(BROAD);
    const user = await pickFolder("/Users/olli/Desktop");
    connectImpl.mockRejectedValueOnce(new Error("refused"));

    await user.click(
      await screen.findByRole("button", { name: t("localKnowledge.add.broad.confirm") }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("refused");
    expect(onAdded).not.toHaveBeenCalled();
    const add = await addButton();
    await waitFor(() => {
      expect(add).toHaveFocus();
    });
  });

  it("goes back to the typed path after a cancelled question", async () => {
    useHost({ supported: false, modes: [] });
    const { connectImpl } = renderAdd();
    connectImpl.mockResolvedValueOnce(BROAD);
    const user = userEvent.setup();
    await user.click(await addButton());
    const input = await screen.findByLabelText(/folder or file/i);
    await user.type(input, "/Users/olli/Desktop");
    await user.click(screen.getByRole("button", { name: t("localKnowledge.add.manual.add") }));
    await user.click(await screen.findByRole("button", { name: t("common.cancel") }));

    expect(input).toHaveFocus();
    expect(input).toHaveValue("/Users/olli/Desktop");
  });

  it("drops the open question once the typed path changes", async () => {
    useHost({ supported: false, modes: [] });
    const { connectImpl, onAdded } = renderAdd();
    connectImpl.mockResolvedValueOnce(BROAD);
    const user = userEvent.setup();
    await user.click(await addButton());
    const input = await screen.findByLabelText(/folder or file/i);
    await user.type(input, "/Users/olli/Desktop");
    await user.click(screen.getByRole("button", { name: t("localKnowledge.add.manual.add") }));
    const title = t("localKnowledge.add.broad.title.location", { folder: "Desktop" });
    expect(await screen.findByRole("region", { name: title })).toBeVisible();

    await user.type(input, "/Kunde");
    await user.type(input, "{Backspace>6/}");

    expect(screen.queryByRole("region", { name: title })).toBeNull();
    expect(input).toHaveFocus();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("says “at least” when the count was capped", async () => {
    const { connectImpl } = renderAdd();
    connectImpl.mockResolvedValueOnce({
      confirmationRequired: { reason: "file-count", fileCount: 500, capped: true },
    });

    await pickFolder("/data/archive");

    expect(
      await screen.findByText(t("localKnowledge.add.broad.text.more", { count: 500 })),
    ).toBeVisible();
    expect(
      screen.getByText(t("localKnowledge.add.broad.title.partial", { folder: "archive" })),
    ).toBeVisible();
  });
});

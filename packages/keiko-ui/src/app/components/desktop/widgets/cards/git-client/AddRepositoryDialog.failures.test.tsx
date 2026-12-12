// A failed addition reads as a localized sentence of the person's own language: never the server's
// English message or an internal code. The folder chooser and the mode tabs behave under the same
// rules while a request or the capability check is still pending.

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { OPTIONAL_WIDGET_EN_MESSAGES as en } from "@/lib/i18n-messages.optional.en";
import { OPTIONAL_WIDGET_DE_MESSAGES as de } from "@/lib/i18n-messages.optional.de";
import type { NativeDialogPickOutcome } from "@/lib/native-file-dialog";
import type { ProjectWithAvailability } from "@/lib/types";
import {
  AddRepositoryDialog,
  cloneDestinationIn,
  repositoryFolderName,
} from "./AddRepositoryDialog";
import { DEFAULT_GIT_CLIENT, type GitClientSeam } from "./git-client-seam";

const native = vi.hoisted(() => ({
  supported: vi.fn<() => Promise<boolean>>(),
  pick: vi.fn<() => Promise<NativeDialogPickOutcome>>(),
}));

vi.mock("@/lib/native-file-dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/native-file-dialog")>()),
  nativeFileDialogSupported: native.supported,
  pickWithNativeDialog: native.pick,
}));

const PROJECT: ProjectWithAvailability = {
  path: "/repos/alpha",
  name: "alpha",
  favorite: false,
  createdAt: 0,
  lastOpenedAt: 0,
  available: true,
  workspaceAvailable: true,
};

function client(overrides: Partial<GitClientSeam>): GitClientSeam {
  return { ...DEFAULT_GIT_CLIENT, ...overrides };
}

beforeEach(() => {
  native.supported.mockResolvedValue(true);
  native.pick.mockResolvedValue({ kind: "cancelled" });
});

afterEach(() => {
  localStorage.removeItem(I18N_STORAGE_KEY);
  vi.clearAllMocks();
});

async function cloneWith(
  cloneRepository: GitClientSeam["cloneRepository"],
  labels: { readonly url: string; readonly folder: string },
): Promise<void> {
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <AddRepositoryDialog
        client={client({ cloneRepository })}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        initialMode="clone"
      />
    </I18nProvider>,
  );
  await user.type(screen.getByLabelText(labels.url), "https://host.test/o/r.git");
  await user.type(screen.getByLabelText(labels.folder), "/work/target{Enter}");
}

const CODES: readonly (readonly [string, number, string])[] = [
  ["GIT_CLONE_CANCELLED", 499, "gitClientWindow.addRepository.code.cancelled"],
  ["BAD_REQUEST", 400, "gitClientWindow.addRepository.code.badRequest"],
  ["PAYLOAD_TOO_LARGE", 413, "gitClientWindow.addRepository.code.tooLarge"],
  ["PROJECT_EXISTS", 409, "gitClientWindow.addRepository.code.alreadyAdded"],
  ["PROJECT_IDENTITY_CHANGED", 409, "gitClientWindow.addRepository.code.identityChanged"],
  ["PROJECT_LOCATION_UNREADABLE", 409, "gitClientWindow.addRepository.code.locationUnreadable"],
  ["INVALID_PATH", 400, "gitClientWindow.addRepository.refusal.folder-invalid"],
  ["PATH_NOT_FOUND", 400, "gitClientWindow.addRepository.refusal.folder-not-found"],
  ["GIT_CLONE_AUTH_FAILED", 409, "gitClientWindow.addRepository.code.authFailed"],
  ["GIT_CLONE_PRIVATE_NEEDS_POD", 409, "gitClientWindow.addRepository.code.needsPod"],
  [
    "GIT_CLONE_CONNECTION_UNAVAILABLE",
    409,
    "gitClientWindow.addRepository.code.connectionUnavailable",
  ],
  [
    "GIT_CLONE_CERTIFICATE_NOT_TRUSTED",
    409,
    "gitClientWindow.addRepository.code.certificateNotTrusted",
  ],
  ["GIT_CLONE_POD_AMBIGUOUS", 409, "gitClientWindow.addRepository.code.podAmbiguous"],
  ["GIT_CLONE_TIMEOUT", 504, "gitClientWindow.addRepository.code.timeout"],
  ["GIT_CLONE_UNSAFE_REPOSITORY", 409, "gitClientWindow.addRepository.code.unsafeRepository"],
  ["SOMETHING_NEW", 500, "gitClientWindow.addRepository.code.generic"],
];

describe.each([
  ["en", en, { url: "Repository URL", folder: "Clone to folder" }],
  ["de", de, { url: "Repository-URL", folder: "In Ordner klonen" }],
] as const)("a failed clone in %s", (locale, catalog, labels) => {
  beforeEach(async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
  });

  it.each(CODES)("shows %s as its own localized sentence", async (code, status, key) => {
    await cloneWith(
      vi.fn(() => Promise.reject(new ApiError(code, "English server text", status))),
      labels,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(catalog[key as keyof typeof catalog]);
    expect(alert).not.toHaveTextContent("English server text");
    expect(alert).not.toHaveTextContent(code);
  });
});

describe.each([
  ["en", en, { url: "Repository URL", folder: "Clone to folder" }],
  ["de", de, { url: "Repository-URL", folder: "In Ordner klonen" }],
] as const)("a clone kept after a failed move in %s", (locale, catalog, labels) => {
  beforeEach(async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
  });

  it("says that the clone was kept and where, as a fact and not as raw text", async () => {
    const kept = "/work/.keiko-clone-abc123";
    const failure = new ApiError(
      "GIT_CLONE_PUBLISH_FAILED",
      `English server text. The finished clone is kept at ${kept}.`,
      409,
    );
    failure.keptClone = { folder: kept, reason: "busy" };
    await cloneWith(
      vi.fn(() => Promise.reject(failure)),
      labels,
    );
    const sentence = catalog["gitClientWindow.addRepository.code.publishFailed"].replace(
      "{location}",
      kept,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(sentence);
    expect(alert).not.toHaveTextContent("English server text");
    expect(alert).not.toHaveTextContent("GIT_CLONE_PUBLISH_FAILED");
    // The tab the sentence sends the person to still shows where the clone is.
    await userEvent.click(
      screen.getByRole("button", { name: catalog["gitClientWindow.addRepository.openLocal"] }),
    );
    expect(screen.getByRole("alert")).toHaveTextContent(sentence);
  });
});

describe("the sentences of the refusals that were worded wrongly", () => {
  it("sends a refused sign-in to the connection, not to a missing repository", () => {
    expect(en["gitClientWindow.addRepository.code.authFailed"]).toMatch(/GitHub connection/u);
    expect(en["gitClientWindow.addRepository.code.timeout"]).not.toMatch(/did not answer/u);
    expect(en["gitClientWindow.addRepository.code.unsafeRepository"]).not.toMatch(
      /check the address/iu,
    );
    expect(en["gitClientWindow.addRepository.refusal.repository-host-unverified"]).toMatch(
      /does not clone from addresses of this kind/u,
    );
  });
});

describe("the folder chooser and the mode tabs", () => {
  function open(extra: Partial<GitClientSeam> = {}): void {
    render(
      <AddRepositoryDialog
        client={client(extra)}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        initialMode="open"
      />,
    );
  }

  it("shows a localized sentence for a chooser error that is not a refusal", async () => {
    native.pick.mockResolvedValue({ kind: "error", message: "The native dialog request failed." });
    open();
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose local repository" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(en["gitClientWindow.addRepository.pickerFailed"]);
    expect(alert).not.toHaveTextContent("native dialog request failed");
  });

  it("asks the capability when it is still unknown instead of saying it is unavailable", async () => {
    let answer: (supported: boolean) => void = () => undefined;
    native.supported.mockReturnValue(
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
    );
    native.pick.mockResolvedValue({ kind: "picked", paths: ["/repos/alpha"] });
    open();
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose local repository" }));
    expect(screen.queryByRole("alert")).toBeNull();
    answer(true);
    await waitFor(() => expect(native.pick).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByLabelText("Local repository path")).toHaveValue("/repos/alpha"),
    );
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says the chooser is unavailable only once the capability answered no", async () => {
    native.supported.mockResolvedValue(false);
    open();
    await userEvent.setup().click(screen.getByRole("button", { name: "Choose local repository" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      en["gitClientWindow.addRepository.pickerUnsupported"],
    );
    expect(native.pick).not.toHaveBeenCalled();
  });

  it("disables the mode tabs while a request is pending, so its answer lands in its own tab", async () => {
    let settle: (value: { project: ProjectWithAvailability }) => void = () => undefined;
    const registerRepository = vi.fn(
      () =>
        new Promise<{ project: ProjectWithAvailability }>((resolve) => {
          settle = resolve;
        }),
    );
    open({ registerRepository });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Local repository path"), "/repos/alpha{Enter}");
    expect(screen.getByRole("button", { name: "Clone repository" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Open local repository" })).toBeDisabled();
    settle({ project: PROJECT });
  });

  it("keeps the chooser closed while a request is pending", async () => {
    let settle: (value: { project: ProjectWithAvailability }) => void = () => undefined;
    const registerRepository = vi.fn(
      () =>
        new Promise<{ project: ProjectWithAvailability }>((resolve) => {
          settle = resolve;
        }),
    );
    open({ registerRepository });
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Local repository path"), "/repos/alpha{Enter}");
    const chooser = screen.getByRole("button", { name: "Choose local repository" });
    expect(chooser).toHaveAttribute("aria-disabled", "true");
    await user.click(chooser);
    expect(native.pick).not.toHaveBeenCalled();
    settle({ project: PROJECT });
  });

  it("clears a refusal once the person edits the field it was about", async () => {
    open({
      registerRepository: vi.fn(() =>
        Promise.reject(new ApiError("PATH_NOT_FOUND", "English server text", 400)),
      ),
    });
    const user = userEvent.setup();
    const field = screen.getByLabelText("Local repository path");
    await user.type(field, "/repos/missing{Enter}");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.type(field, "x");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears a refusal once the person edits a clone field", async () => {
    render(
      <AddRepositoryDialog
        client={client({
          cloneRepository: vi.fn(() =>
            Promise.reject(new ApiError("GIT_CLONE_TIMEOUT", "English server text", 504)),
          ),
        })}
        onAdded={vi.fn()}
        onClose={vi.fn()}
        initialMode="clone"
      />,
    );
    const user = userEvent.setup();
    await user.type(screen.getByLabelText("Repository URL"), "https://host.test/o/r.git");
    await user.type(screen.getByLabelText("Clone to folder"), "/work/target{Enter}");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Repository URL"), "x");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.type(screen.getByLabelText("Clone to folder"), "{Enter}");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.type(screen.getByLabelText("Clone to folder"), "y");
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("AddRepositoryDialog keyboard after a refusal", () => {
  it("keeps focus in the dialog while the request runs, so Escape and Tab still work after a refusal", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(
      <I18nProvider>
        <AddRepositoryDialog
          client={client({
            cloneRepository: vi.fn(() =>
              Promise.reject(new ApiError("REPOSITORY_URL_INVALID", "English server text", 400)),
            ),
          })}
          onAdded={vi.fn()}
          onClose={onClose}
          initialMode="clone"
        />
      </I18nProvider>,
    );
    await user.type(screen.getByLabelText("Repository URL"), "ftp://10.1.2.3/team/repo.git");
    await user.type(screen.getByLabelText("Clone to folder"), "/Users/me/Work/repo");
    const dialog = screen.getByRole("dialog");
    const submit = screen.getAllByRole("button", { name: "Clone repository" }).at(-1);
    if (submit === undefined) throw new Error("the dialog has no submit button");
    await user.click(submit);
    // The submit button is disabled while the request runs; focus stays on the dialog.
    expect(dialog).toHaveFocus();
    await screen.findByRole("alert");
    await user.tab();
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(dialog).not.toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("AddRepositoryDialog clone destination", () => {
  function openClone(cloneRepository: GitClientSeam["cloneRepository"]): void {
    render(
      <I18nProvider>
        <AddRepositoryDialog
          client={client({ cloneRepository })}
          onAdded={vi.fn()}
          onClose={vi.fn()}
          initialMode="clone"
        />
      </I18nProvider>,
    );
  }

  it("takes the destination from the system folder chooser and adds the repository's name", async () => {
    const user = userEvent.setup();
    const cloneRepository = vi.fn<GitClientSeam["cloneRepository"]>().mockResolvedValue({
      project: PROJECT,
    });
    native.pick.mockResolvedValue({ kind: "picked", paths: ["/Users/me/Work"] });
    openClone(cloneRepository);
    await user.type(screen.getByLabelText("Repository URL"), "https://github.com/acme/report.git");
    await user.click(screen.getByRole("button", { name: "Select folder" }));
    const destination = screen.getByLabelText("Clone to folder");
    await waitFor(() => expect(destination).toHaveValue("/Users/me/Work/report"));
    expect(native.pick).toHaveBeenCalledWith(expect.objectContaining({ mode: "open-directory" }));
    // The destination follows the address until the person edits it by hand.
    await user.clear(screen.getByLabelText("Repository URL"));
    await user.type(screen.getByLabelText("Repository URL"), "git@github.com:acme/ledger.git");
    expect(destination).toHaveValue("/Users/me/Work/ledger");
    await user.clear(destination);
    await user.type(destination, "/Users/me/Work/books");
    await user.type(screen.getByLabelText("Repository URL"), "x");
    expect(destination).toHaveValue("/Users/me/Work/books");
  });

  it("shows the end of a long destination, the repository's own folder, and the whole path on hover", async () => {
    const scrolled = new WeakMap<HTMLInputElement, number>();
    Object.defineProperty(HTMLInputElement.prototype, "scrollWidth", {
      configurable: true,
      get: () => 900,
    });
    Object.defineProperty(HTMLInputElement.prototype, "scrollLeft", {
      configurable: true,
      get(this: HTMLInputElement): number {
        return scrolled.get(this) ?? 0;
      },
      set(this: HTMLInputElement, left: number) {
        scrolled.set(this, left);
      },
    });
    try {
      const user = userEvent.setup();
      native.pick.mockResolvedValue({ kind: "picked", paths: ["/Users/me/Work/clients/2026"] });
      openClone(vi.fn());
      await user.type(
        screen.getByLabelText("Repository URL"),
        "https://github.com/acme/report.git",
      );
      await user.click(screen.getByRole("button", { name: "Select folder" }));
      const destination = screen.getByLabelText("Clone to folder");
      await waitFor(() => expect(destination).toHaveValue("/Users/me/Work/clients/2026/report"));
      expect(destination.scrollLeft).toBe(900);
      expect(destination).toHaveAttribute("title", "/Users/me/Work/clients/2026/report");
    } finally {
      Reflect.deleteProperty(HTMLInputElement.prototype, "scrollWidth");
      Reflect.deleteProperty(HTMLInputElement.prototype, "scrollLeft");
    }
  });

  it("keeps a Windows folder's separator and changes nothing when the chooser is cancelled", async () => {
    const user = userEvent.setup();
    openClone(vi.fn());
    await user.type(
      screen.getByLabelText("Repository URL"),
      "https://git.example.invalid/team/app/",
    );
    await user.click(screen.getByRole("button", { name: "Select folder" }));
    expect(screen.getByLabelText("Clone to folder")).toHaveValue("");
    native.pick.mockResolvedValue({ kind: "picked", paths: ["C:\\Users\\me\\Work\\"] });
    await user.click(screen.getByRole("button", { name: "Select folder" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Clone to folder")).toHaveValue("C:\\Users\\me\\Work\\app"),
    );
  });

  it("names the folder after the address typed while the system chooser was still open", async () => {
    const user = userEvent.setup();
    let pickFolder: (outcome: NativeDialogPickOutcome) => void = () => undefined;
    native.pick.mockReturnValue(
      new Promise<NativeDialogPickOutcome>((resolve) => {
        pickFolder = resolve;
      }),
    );
    openClone(vi.fn());
    await user.click(screen.getByRole("button", { name: "Select folder" }));
    // The chooser is a separate system window; the person types the address meanwhile.
    await user.type(screen.getByLabelText("Repository URL"), "https://github.com/acme/report.git");
    pickFolder({ kind: "picked", paths: ["/Users/me/Work"] });
    await waitFor(() =>
      expect(screen.getByLabelText("Clone to folder")).toHaveValue("/Users/me/Work/report"),
    );
  });
});

describe("clone destination name", () => {
  it.each([
    ["https://github.com/acme/report.git", "report"],
    ["git@github.com:acme/ledger.git", "ledger"],
    ["https://git.example.invalid/team/app/", "app"],
    ["https://host/team/..", "repository"],
    ["https://host/team/.", "repository"],
    ["https://host/team/.git", "repository"],
    ["https://host/org/..\\..\\AppData\\evil", "evil"],
    ["", "repository"],
  ])("names %j one folder: %s", (address, name) => {
    expect(repositoryFolderName(address)).toBe(name);
  });

  it("keeps a clone inside the chosen folder whatever the address ends with", () => {
    expect(cloneDestinationIn("/Users/me/Work", "https://host/team/..")).toBe(
      "/Users/me/Work/repository",
    );
    expect(
      cloneDestinationIn("C:\\Users\\me\\Work", "https://host/org/..\\..\\AppData\\evil"),
    ).toBe("C:\\Users\\me\\Work\\evil");
  });
});

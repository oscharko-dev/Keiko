// A running clone shows git's progress in the person's language, and closing the dialog stops it.

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { OPTIONAL_WIDGET_EN_MESSAGES as en } from "@/lib/i18n-messages.optional.en";
import { OPTIONAL_WIDGET_DE_MESSAGES as de } from "@/lib/i18n-messages.optional.de";
import { AddRepositoryDialog } from "./AddRepositoryDialog";
import { DEFAULT_GIT_CLIENT, type GitClientSeam } from "./git-client-seam";

afterEach(() => {
  localStorage.removeItem(I18N_STORAGE_KEY);
  vi.clearAllMocks();
});

describe.each([
  ["en", en, { url: "Repository URL", folder: "Clone to folder", cancel: "Cancel" }],
  ["de", de, { url: "Repository-URL", folder: "In Ordner klonen", cancel: "Abbrechen" }],
] as const)("a running clone in %s", (locale, catalog, labels) => {
  beforeEach(async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
  });

  it("shows the phase and percentage, and aborts the request when the dialog is cancelled", async () => {
    let signal: AbortSignal | undefined;
    const cloneRepository: GitClientSeam["cloneRepository"] = vi.fn((_input, _id, options) => {
      signal = options?.signal;
      options?.onProgress?.({ phase: "receiving", percent: 42 });
      return new Promise<never>(() => undefined);
    });
    const onClose = vi.fn();
    const user = userEvent.setup();
    const view = render(
      <I18nProvider>
        <AddRepositoryDialog
          client={{ ...DEFAULT_GIT_CLIENT, cloneRepository }}
          onAdded={vi.fn()}
          onClose={onClose}
          initialMode="clone"
        />
      </I18nProvider>,
    );
    await user.type(screen.getByLabelText(labels.url), "https://host.test/o/r.git");
    await user.type(screen.getByLabelText(labels.folder), "/work/target{Enter}");

    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(
      catalog["gitClientWindow.addRepository.progress.receiving"].replace("{percent}", "42"),
    );
    expect(signal?.aborted).toBe(false);

    await user.click(screen.getByRole("button", { name: labels.cancel }));
    expect(onClose).toHaveBeenCalled();
    // The parent unmounts the dialog on close; the unmount is what stops the clone.
    view.unmount();
    await waitFor(() => {
      expect(signal?.aborted).toBe(true);
    });
  });

  it("names where a redirected address really connects", async () => {
    const cloneRepository: GitClientSeam["cloneRepository"] = vi.fn((_input, _id, options) => {
      options?.onRedirect?.("https://mirror.test/o/r.git");
      return new Promise<never>(() => undefined);
    });
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <AddRepositoryDialog
          client={{ ...DEFAULT_GIT_CLIENT, cloneRepository }}
          onAdded={vi.fn()}
          onClose={vi.fn()}
          initialMode="clone"
        />
      </I18nProvider>,
    );
    await user.type(screen.getByLabelText(labels.url), "https://host.test/o/r.git");
    await user.type(screen.getByLabelText(labels.folder), "/work/target{Enter}");

    expect(
      await screen.findByText(
        catalog["gitClientWindow.addRepository.redirected"].replace(
          "{address}",
          "https://mirror.test/o/r.git",
        ),
      ),
    ).toBeVisible();
  });

  it("says it is connecting before git reports anything", async () => {
    const cloneRepository: GitClientSeam["cloneRepository"] = vi.fn(
      () => new Promise<never>(() => undefined),
    );
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <AddRepositoryDialog
          client={{ ...DEFAULT_GIT_CLIENT, cloneRepository }}
          onAdded={vi.fn()}
          onClose={vi.fn()}
          initialMode="clone"
        />
      </I18nProvider>,
    );
    await user.type(screen.getByLabelText(labels.url), "https://host.test/o/r.git");
    await user.type(screen.getByLabelText(labels.folder), "/work/target{Enter}");
    expect(await screen.findByRole("status")).toHaveTextContent(
      catalog["gitClientWindow.addRepository.progress.starting"],
    );
  });
  it("announces the phase to a screen reader, not every percent", async () => {
    let report: ((progress: { phase: "receiving"; percent: number }) => void) | undefined;
    const cloneRepository: GitClientSeam["cloneRepository"] = vi.fn((_input, _id, options) => {
      report = options?.onProgress;
      options?.onProgress?.({ phase: "receiving", percent: 42 });
      return new Promise<never>(() => undefined);
    });
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <AddRepositoryDialog
          client={{ ...DEFAULT_GIT_CLIENT, cloneRepository }}
          onAdded={vi.fn()}
          onClose={vi.fn()}
          initialMode="clone"
        />
      </I18nProvider>,
    );
    await user.type(screen.getByLabelText(labels.url), "https://host.test/o/r.git");
    await user.type(screen.getByLabelText(labels.folder), "/work/target{Enter}");
    const status = await screen.findByRole("status");
    const announced = (): string =>
      [...status.children]
        .filter((child) => child.getAttribute("aria-hidden") !== "true")
        .map((child) => child.textContent)
        .join(" ");
    const phase = catalog["gitClientWindow.addRepository.progress.phase.receiving"];
    expect(announced()).toBe(phase);
    // The percent is still shown, but it is hidden from the announcement.
    expect(status).toHaveTextContent("42");
    act(() => {
      report?.({ phase: "receiving", percent: 43 });
    });
    expect(announced()).toBe(phase);
    expect(status).toHaveTextContent("43");
  });
});

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/browser-approval-api";
import * as restart from "@/lib/server-restart";
import { codingAppSessionPairingSettled } from "@/lib/coding-app-session-client";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages, type Locale } from "@/lib/i18n";
import { openLauncherBrowser } from "@/lib/launcher-browser-client";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { BrowserApprovalNotice } from "./BrowserApprovalNotice";

vi.mock("@/lib/launcher-browser-client", () => ({ openLauncherBrowser: vi.fn() }));
vi.mock("@/lib/browser-approval-api", () => ({ inspectBrowserApprovals: vi.fn() }));
vi.mock("@/lib/coding-app-session-client", async (original) => ({
  ...(await original<typeof import("@/lib/coding-app-session-client")>()),
  codingAppSessionPairingSettled: vi.fn(),
}));
vi.mock("@/lib/server-restart", () => ({
  noteConnectedServerInstance: vi.fn(),
  sessionEndedByRestart: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.mocked(codingAppSessionPairingSettled).mockResolvedValue(false);
  vi.mocked(api.inspectBrowserApprovals).mockResolvedValue({ state: "unavailable" });
  vi.mocked(restart.sessionEndedByRestart).mockResolvedValue(false);
  setClientDiagnosticWriter(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
  resetClientDiagnosticWriter();
});

const elapse = (milliseconds: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });

async function show(locale: Locale): Promise<HTMLElement> {
  window.localStorage.setItem(I18N_STORAGE_KEY, locale);
  // Both catalogs arrive by a real import, which the fake timers do not wait for.
  await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
  const { container } = render(
    <I18nProvider>
      <BrowserApprovalNotice compact />
    </I18nProvider>,
  );
  await elapse(0);
  return container;
}

const STATES = {
  failed: async (): Promise<void> => {
    vi.mocked(api.inspectBrowserApprovals).mockRejectedValue(new TypeError("down"));
    fireEvent.focus(window);
    await elapse(0);
  },
  launchFailed: async (): Promise<void> => {
    vi.mocked(openLauncherBrowser).mockRejectedValue(new TypeError("down"));
    fireEvent.click(screen.getByRole("button"));
    await elapse(0);
  },
  openedElsewhere: async (): Promise<void> => {
    vi.mocked(openLauncherBrowser).mockResolvedValue("opened");
    fireEvent.click(screen.getByRole("button"));
    await elapse(0);
    await elapse(15_000);
  },
  notConnected: async (): Promise<void> => undefined,
  // Decided before the page asks, below.
  restarted: async (): Promise<void> => undefined,
};

// A narrow header hides the banner's line (Banner.styles.test.ts); the short line stands in for it.
describe("the state in a narrow header", () => {
  it.each([
    ["failed", "en", "Connection not verified", "Retry"],
    ["failed", "de", "Verbindung nicht bestätigt", "Erneut versuchen"],
    ["launchFailed", "en", "Connection failed", "Retry"],
    ["launchFailed", "de", "Verbindung fehlgeschlagen", "Erneut versuchen"],
    ["openedElsewhere", "en", "Opened elsewhere", "Retry"],
    ["openedElsewhere", "de", "Anderswo geöffnet", "Erneut versuchen"],
    ["notConnected", "en", "Not connected", "Connect browser"],
    ["notConnected", "de", "Nicht verbunden", "Browser verbinden"],
    ["restarted", "en", "Keiko was restarted", "Connect browser"],
    ["restarted", "de", "Keiko wurde neu gestartet", "Browser verbinden"],
  ] as const)("names %s in %s", async (state, locale, words, button) => {
    vi.mocked(restart.sessionEndedByRestart).mockResolvedValue(state === "restarted");
    await show(locale);
    await STATES[state]();

    const short = screen.getByText(words);
    const action = screen.getByRole("button", { name: button });
    expect(short).toHaveAttribute("title", action.title);
    // Assistive technology keeps the whole line and does not hear the state twice.
    expect(short.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(short.closest('[role="alert"]')).toBeNull();
  });

  it("announces the whole message once and has no accessibility violations", async () => {
    const container = await show("en");
    await STATES.failed();

    expect(screen.getByRole("alert")).toHaveTextContent(
      /^The browser connection could not be verified\. Retry without closing your unsaved work\.$/u,
    );
    vi.useRealTimers();
    expect(await axe(container)).toHaveNoViolations();
  });
});

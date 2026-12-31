import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onBrowserConnectRequest, publishBrowserConnectState } from "@/lib/browser-connect-request";
import { notifyCodingAppSessionEstablished } from "@/lib/coding-app-session-client";
import { ANSWER_ENDED_WITH_SESSION } from "@/lib/api-shared-primitives";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { BrowserSessionWait } from "./BrowserSessionWait";
import { ErrorNoticeFromError } from "./ErrorNotice";

afterEach(() => {
  act(() => publishBrowserConnectState("unknown"));
});

function renderCard(holds = false): void {
  render(
    <I18nProvider>
      <BrowserSessionWait draft holds={holds} />
    </I18nProvider>,
  );
}

const TITLE = "Connect the browser to send";

describe("an answer that stopped with the browser's session", () => {
  async function renderNotice(locale: "en" | "de", onDismiss = vi.fn()): Promise<void> {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    render(
      <I18nProvider>
        <ErrorNoticeFromError
          error={ANSWER_ENDED_WITH_SESSION}
          fallback="Failed"
          onDismiss={onDismiss}
        />
      </I18nProvider>,
    );
  }

  afterEach(() => {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  });

  it("offers the connection while it waits, and goes on to say what comes next", async () => {
    const dismiss = vi.fn();
    act(() => publishBrowserConnectState("disconnected"));
    await renderNotice("en", dismiss);
    const card = screen.getByRole("region", { name: "Answer interrupted" });
    expect(card).toHaveAttribute("data-tone", "warn");
    expect(card).toHaveTextContent("Connect it again, then ask your question once more.");
    expect(screen.getByRole("button", { name: "Connect browser" })).toBeEnabled();

    act(() => publishBrowserConnectState("connected"));

    expect(card).toHaveAttribute("data-tone", "hint");
    expect(card).toHaveTextContent("It is connected again. Ask your question once more.");
    expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(dismiss).toHaveBeenCalledOnce();
  });

  it("speaks German and never shows its own mark", async () => {
    act(() => publishBrowserConnectState("connected"));
    await renderNotice("de");
    const card = screen.getByRole("region", { name: "Antwort unterbrochen" });
    expect(card).toHaveTextContent("Er ist jetzt wieder verbunden.");
    expect(card).not.toHaveTextContent(ANSWER_ENDED_WITH_SESSION);
  });
});

describe("BrowserSessionWait follows the header's connect flow", () => {
  it("shows the progress of the connection and takes no second press while it runs", () => {
    const connect = vi.fn();
    const stop = onBrowserConnectRequest(connect);
    renderCard();

    act(() => publishBrowserConnectState("connecting"));
    const button = screen.getByRole("button", { name: "Connecting…" });
    fireEvent.click(button);
    stop();

    expect(button).toBeDisabled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("offers another try after a failed connection", () => {
    renderCard();

    act(() => publishBrowserConnectState("failed"));

    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("goes when the browser is connected and comes back when it is lost again", () => {
    renderCard();

    act(() => {
      notifyCodingAppSessionEstablished();
      publishBrowserConnectState("connected");
    });
    expect(screen.queryByText(TITLE)).toBeNull();

    act(() => publishBrowserConnectState("disconnected"));
    expect(screen.getByText(TITLE)).toBeVisible();
  });

  it("stays while the caller still knows the wait holds", () => {
    renderCard(true);

    act(() => notifyCodingAppSessionEstablished());

    expect(screen.getByText(TITLE)).toBeVisible();
  });
});

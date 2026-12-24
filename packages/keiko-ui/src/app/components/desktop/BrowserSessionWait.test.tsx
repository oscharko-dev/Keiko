import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { onBrowserConnectRequest, publishBrowserConnectState } from "@/lib/browser-connect-request";
import { notifyCodingAppSessionEstablished } from "@/lib/coding-app-session-client";
import { I18nProvider } from "@/lib/i18n";
import { BrowserSessionWait } from "./BrowserSessionWait";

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

import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { bffFetchJson } from "@/lib/http";
import { HEALTH_POLL_INTERVAL_MS } from "./hooks/useBackendHealth";
import { RegistryLoginNotice } from "./RegistryLoginNotice";

vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));
vi.mock("@/lib/http", () => ({ bffFetchJson: vi.fn() }));

describe("registry sign-in notices", () => {
  it("renders no server-supplied words or identifiers", async () => {
    vi.mocked(bffFetchJson).mockResolvedValueOnce({ notice: { kind: "foreign", id: "fixture" } });
    const { container } = render(
      <I18nProvider>
        <RegistryLoginNotice />
      </I18nProvider>,
    );
    await vi.waitFor(() => expect(bffFetchJson).toHaveBeenCalled());
    expect(container).toBeEmptyDOMElement();
  });
  it("keeps a failed acknowledgement alive after immediate close", async () => {
    vi.useFakeTimers();
    try {
      const http = vi.mocked(bffFetchJson).mockReset();
      http
        .mockResolvedValueOnce({ notice: { kind: "internal-http", id: "missing" } })
        .mockRejectedValueOnce(new Error("lost receipt"))
        .mockResolvedValue({ notice: null });
      const view = render(
        <I18nProvider>
          <RegistryLoginNotice />
        </I18nProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      fireEvent.click(screen.getByRole("button", { name: "Close registry notice" }));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(
        http.mock.calls.filter(([, init]) => init?.body === JSON.stringify({ shown: "missing" })),
      ).toHaveLength(2);
      expect(screen.queryByText("Your registry uses HTTP")).toBeNull();
      view.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries receipt and polls only for an urgent hint while a notice is displayed", async () => {
    vi.useFakeTimers();
    try {
      const http = vi.mocked(bffFetchJson);
      http.mockReset();
      http
        .mockResolvedValueOnce({ notice: { kind: "internal-http", id: "first" } })
        .mockRejectedValueOnce(new Error("reply lost"));
      const rendered = render(
        <I18nProvider>
          <RegistryLoginNotice />
        </I18nProvider>,
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("Your registry uses HTTP")).toBeVisible();
      http.mockResolvedValue({ notice: null });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS);
      });
      const sent = http.mock.calls.map(([, init]) => init?.body);
      expect(sent.filter((body) => body === JSON.stringify({ shown: "first" }))).toHaveLength(2);
      expect(sent).toContain(JSON.stringify({ refused: true }));
      http.mockResolvedValueOnce({ notice: { kind: "https-required", id: "second" } });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(HEALTH_POLL_INTERVAL_MS);
      });
      expect(screen.getByText("Registry sign-in needs HTTPS")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Close registry notice" }));
      expect(screen.getByText("Your registry uses HTTP")).toBeVisible();
      rendered.unmount();
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([
    ["internal-http", "Your registry uses HTTP", "info"],
    ["https-required", "Registry sign-in needs HTTPS", "hint"],
  ])("offers an accessible next step for %s", async (kind, title, tone) => {
    vi.mocked(bffFetchJson)
      .mockReset()
      .mockResolvedValueOnce({ notice: { kind, id: "fixture" } })
      .mockResolvedValueOnce({ notice: null });
    render(
      <I18nProvider>
        <RegistryLoginNotice />
      </I18nProvider>,
    );
    const message = await screen.findByText(title);
    expect(message.closest("[data-tone]")).toHaveAttribute("data-tone", tone);
    expect(screen.getByText(/Switch the registry URL to HTTPS/u)).toBeVisible();
    expect(bffFetchJson).toHaveBeenCalledWith(
      "/api/workspace/registry-login-notice",
      expect.objectContaining({ method: "PUT" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Close registry notice" }));
    expect(bffFetchJson).toHaveBeenCalledWith(
      "/api/workspace/registry-login-notice",
      expect.objectContaining({ body: JSON.stringify({ shown: "fixture" }) }),
    );
    expect(message).not.toBeInTheDocument();
  });
});

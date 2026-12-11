// Issue #2245 — the standalone route mount: renders the connector panel with its own I18nProvider
// and the default same-origin client (fetch stubbed to empty lists). Covers the route entry and the
// default-client path the injected-client component tests do not exercise.

import type { ReactNode } from "react";
import { act, render, screen } from "@testing-library/react";
import { notifyCodingAppSessionChanged } from "@/lib/coding-app-session-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import AtlassianConnectorsApp from "./AtlassianConnectorsApp";
import AtlassianConnectorsPage from "./page";

// The connection flow itself is covered by its own tests; here only its presence matters.
vi.mock("@/app/components/desktop/browser/BrowserApprovalNotice", () => ({
  BrowserApprovalNotice: (): ReactNode => <button type="button">Connect browser</button>,
}));

// The page's pairing boot strips a redeemed fragment through the router.
vi.mock("next/navigation", () => ({
  useRouter: (): { replace: () => void } => ({ replace: vi.fn() }),
}));

function stubEmptyFetch(): void {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string): Promise<Response> =>
      url === "/api/workspace/state"
        ? Promise.resolve(
            new Response(JSON.stringify({ workspace: { storageId: "c".repeat(64) } })),
          )
        : Promise.resolve({
            ok: true,
            status: 200,
            headers: { get: (): string | null => null },
            json: (): Promise<unknown> =>
              Promise.resolve(
                url.includes("action-approvals") ? { approvals: [] } : { credentials: [] },
              ),
          } as unknown as Response),
    ),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("AtlassianConnectorsApp route", () => {
  it("mounts the connector panel with its own i18n provider and default client", async () => {
    stubEmptyFetch();
    render(<AtlassianConnectorsApp />);
    expect(await screen.findByText("Atlassian connectors")).toBeInTheDocument();
    expect(await screen.findByText(/No connectors yet/i)).toBeInTheDocument();
  });

  // #4673: a direct cold visit without a browser session gets the connection flow, not the panel's
  // ordinary data error, and the panel issues no connector request before the browser is paired.
  it("offers the browser connection on a direct visit without a session", async () => {
    const fetchMock = vi.fn(() => Promise.resolve(new Response("{}", { status: 401 })));
    vi.stubGlobal("fetch", fetchMock);
    render(<AtlassianConnectorsApp />);
    expect(await screen.findByRole("button", { name: "Connect browser" })).toBeInTheDocument();
    expect(screen.queryByTestId("acx-panel")).not.toBeInTheDocument();
    const urls = fetchMock.mock.calls.map((call: unknown[]) => String(call[0]));
    expect(urls).toContain("/api/workspace/state");
    expect(urls.filter((url) => url.includes("atlassian"))).toEqual([]);
  });

  // #4673: once the browser pairs without a page load (a launcher fragment opened in this tab),
  // the same visit re-reads its workspace and mounts the panel instead of staying on the notice.
  it("mounts the panel once the browser pairs during a direct visit", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}", { status: 401 }))),
    );
    render(<AtlassianConnectorsApp />);
    expect(await screen.findByRole("button", { name: "Connect browser" })).toBeInTheDocument();

    stubEmptyFetch();
    act(() => {
      notifyCodingAppSessionChanged();
    });

    expect(await screen.findByTestId("acx-panel")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect browser" })).not.toBeInTheDocument();
  });

  it("renders through the route page entry", async () => {
    stubEmptyFetch();
    render(<AtlassianConnectorsPage />);
    expect(await screen.findByTestId("acx-panel")).toBeInTheDocument();
  });
});

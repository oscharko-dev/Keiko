import type { ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18N_STORAGE_KEY } from "@/lib/i18n";
import CapsuleDetailLayout from "./layout";
import CapsuleDetailPage, { metadata } from "./page";

// The connection flow itself is covered by its own tests; here only its presence matters.
vi.mock("@/app/components/desktop/browser/BrowserApprovalNotice", () => ({
  BrowserApprovalNotice: (): ReactNode => <button type="button">Connect browser</button>,
}));

// The page's pairing boot strips a redeemed fragment through the router.
vi.mock("next/navigation", () => ({
  useRouter: (): { replace: () => void } => ({ replace: vi.fn() }),
}));

vi.mock("../[capsuleId]/capsule-detail", () => ({
  CapsuleDetail: (): ReactNode => <section aria-label="Knowledge Pod detail client" />,
}));

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CapsuleDetailPage", () => {
  it("exposes the static Knowledge Pod detail route shell and mounts the client", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ workspace: { storageId: "d".repeat(64) } }))),
      ),
    );
    render(<CapsuleDetailPage />);

    expect(metadata.title).toBe("Knowledge Pod Detail — Keiko");
    expect(await screen.findByRole("main", { name: "Knowledge Pod detail" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Knowledge Pod detail client" })).toBeInTheDocument();
  });

  // FU-1223-04.45: the page is no part of the desktop shell, so its own layout supplies the language.
  it("shows the page in German when the workspace is set to German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ workspace: { storageId: "d".repeat(64) } }))),
      ),
    );
    render(
      <CapsuleDetailLayout>
        <CapsuleDetailPage />
      </CapsuleDetailLayout>,
    );

    expect(
      await screen.findByRole("main", { name: "Knowledge Pod-Detailansicht" }),
    ).toBeInTheDocument();
  });

  // #4673: a direct cold visit without a browser session gets the connection flow before the
  // detail client mounts.
  it("offers the browser connection on a direct visit without a session", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}", { status: 401 }))),
    );
    render(<CapsuleDetailPage />);

    expect(await screen.findByRole("button", { name: "Connect browser" })).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Knowledge Pod detail client" })).toBeNull();
  });
});

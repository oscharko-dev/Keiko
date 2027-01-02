import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchModels, setupGateway } from "@/lib/api";
import { GatewaySetupDialog } from "./GatewaySetupDialog";
import { FirstRunGatewaySetup } from "./FirstRunGatewaySetup";

vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  fetchConfig: vi.fn().mockResolvedValue({ configPresent: false }),
  setupGateway: vi.fn(),
  fetchModels: vi.fn(),
  fetchGatewayCertificate: vi.fn().mockResolvedValue({ added: false }),
}));

function Dialog({
  onAwaitingContinue,
}: {
  readonly onAwaitingContinue?: (() => void) | undefined;
}): ReactNode {
  return (
    <button type="button" onClick={onAwaitingContinue}>
      findings
    </button>
  );
}

describe("FirstRunGatewaySetup", () => {
  it("leaves if setup finishes elsewhere before this dialog has a result", () => {
    const { rerender } = render(<FirstRunGatewaySetup needed Dialog={Dialog} />);
    rerender(<FirstRunGatewaySetup needed={false} Dialog={Dialog} />);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("stays while a result with findings waits to be read", async () => {
    // The catalog refresh unmounted the dialog, findings and all.
    const { rerender } = render(<FirstRunGatewaySetup needed Dialog={Dialog} />);
    await userEvent.click(screen.getByRole("button"));
    rerender(<FirstRunGatewaySetup needed={false} Dialog={Dialog} />);
    expect(screen.getByRole("button", { name: "findings" })).toBeInTheDocument();
  });
});

describe("first connection results", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  async function save(existing = false): Promise<void> {
    vi.mocked(setupGateway).mockResolvedValueOnce({
      ok: true,
      testedModelId: "answered",
      testedModelIds: ["answered"],
      providerCount: 1,
      models: [],
      config: {
        providers: [],
        circuitBreaker: { failureThreshold: 5, cooldownMs: 30_000, halfOpenProbes: 2 },
      },
    });
    if (existing) {
      render(<GatewaySetupDialog preserveExisting />);
      await userEvent.click(screen.getByText("Replace model gateway settings"));
      await userEvent.type(screen.getByLabelText(/^api token/i), "rotated-token");
      await userEvent.click(screen.getByRole("button", { name: /test & save/i }));
      return;
    }
    const { rerender } = render(<FirstRunGatewaySetup needed Dialog={GatewaySetupDialog} />);
    await userEvent.type(screen.getByLabelText(/base url/i), "https://gateway.example.com/v1");
    await userEvent.type(screen.getByLabelText(/api token/i), "example-token");
    await userEvent.click(screen.getByRole("button", { name: /test & save/i }));
    rerender(<FirstRunGatewaySetup needed={false} Dialog={GatewaySetupDialog} />);
  }

  it("reloads by itself after a clean edit to an existing connection", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    await save(true);
    await waitFor(() => expect(reload).toHaveBeenCalledOnce(), { timeout: 3_000 });
    expect(screen.queryByRole("button", { name: /^continue$/i })).not.toBeInTheDocument();
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it("holds a clean save through catalog refresh until the person reads the roles", async () => {
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    vi.mocked(fetchModels).mockResolvedValueOnce({
      models: [],
      newChatModelId: "answered",
      embeddingModelId: "selected-search",
    });
    await save();
    expect(await screen.findByText("New chats: answered")).toBeInTheDocument();
    expect(fetchModels).toHaveBeenCalledWith(expect.any(String));
    expect(screen.getByText("Search model: selected-search")).toBeInTheDocument();
    expect(screen.getByText("Reranker: Off")).toBeInTheDocument();
    const next = screen.getByRole("button", { name: /^continue$/i });
    await waitFor(() => expect(next).toHaveFocus());
    expect(reload).not.toHaveBeenCalled();
    await userEvent.click(next);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("waits for the readiness check before declaring a chat model missing", async () => {
    vi.mocked(fetchModels)
      .mockResolvedValueOnce({ models: [], startupReadinessPending: true })
      .mockResolvedValueOnce({ models: [], newChatModelId: "ready-after-check" });
    await save();
    expect(await screen.findByText("New chats: ready-after-check")).toBeInTheDocument();
    expect(fetchModels).toHaveBeenLastCalledWith(undefined, false, {
      waitForStartup: true,
      signal: expect.any(AbortSignal),
    });
  });

  it("distinguishes missing roles from a catalog that could not be read", async () => {
    vi.mocked(fetchModels).mockResolvedValueOnce({ models: [] });
    await save();
    expect(await screen.findByText("New chats: No ready model")).toBeInTheDocument();
    expect(screen.getByText("Search model: Needs setup")).toBeInTheDocument();
  });

  it("keeps the successful save and Continue available if the catalog read fails", async () => {
    vi.mocked(fetchModels).mockRejectedValueOnce(new Error("private diagnostic"));
    await save();
    expect(await screen.findByText(/check model roles in settings/i)).toBeInTheDocument();
    expect(screen.queryByText(/private diagnostic/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^continue$/i })).toBeEnabled();
  });
});

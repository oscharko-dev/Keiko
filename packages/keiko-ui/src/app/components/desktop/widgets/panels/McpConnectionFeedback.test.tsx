import { waitFor } from "@testing-library/react";
import { bffFetchJson } from "@/lib/http";
import type { McpSettingsSnapshot } from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { I18nProvider } from "@/lib/i18n";
import { McpSettingsPanel } from "./McpSettingsPanel";
import { useContext, type ReactElement } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api-shared-primitives";
import { claimWindowsCommandsNotice } from "@/lib/protection-notice-api";
import {
  McpConnectionFeedback,
  McpFeedbackContext,
  connectionProblem,
} from "./McpConnectionFeedback";

vi.mock("@/lib/protection-notice-api", () => ({ claimWindowsCommandsNotice: vi.fn() }));

function Fixture(): ReactElement {
  const report = useContext(McpFeedbackContext);
  return (
    <button type="button" onClick={() => report?.({ tracked: true, problem: undefined })}>
      Connect
    </button>
  );
}

it("claims once only for a connected tracked worker and dismisses without a question", async () => {
  vi.mocked(claimWindowsCommandsNotice).mockResolvedValueOnce(true);
  render(
    <McpConnectionFeedback>
      <Fixture />
    </McpConnectionFeedback>,
  );
  expect(claimWindowsCommandsNotice).not.toHaveBeenCalled();
  const connect = screen.getByRole("button", { name: "Connect" });
  fireEvent.click(connect);
  const close = await screen.findByRole("button", { name: "Close notice" });
  const more = screen.getByRole("link", { name: "How Keiko stops local servers" });
  fireEvent.click(more);
  const summary = screen.getByText("How Keiko stops local servers", { selector: "summary" });
  expect(summary).toHaveFocus();
  expect(summary.closest("details")).toHaveAttribute("open");
  close.focus();
  fireEvent.click(close);
  fireEvent.click(connect);
  expect(screen.queryByText(/Windows helper/)).toBeNull();
  expect(claimWindowsCommandsNotice).toHaveBeenCalledExactlyOnceWith(true);
});

it("uses a closed reason and never a message from the server", () => {
  expect(connectionProblem(new ApiError("MCP_LOCAL_START_FAILED", "private", 502), true)).toEqual({
    reason: "MCP_LOCAL_START_FAILED",
    saved: true,
  });
  expect(connectionProblem(new ApiError("private", "private", 502), false)).toBeUndefined();
});
vi.mock("@/lib/http", async (original) => ({
  ...(await original<typeof import("@/lib/http")>()),
  bffFetchJson: vi.fn(),
  isDeniedError: vi.fn().mockReturnValue(false),
}));
vi.mock("@/lib/coding-app-session-client", () => ({
  codingAppSessionPairingSettled: (): Promise<boolean> => Promise.resolve(true),
  useCodingAppSessionRedemptions: (): number => 0,
}));
const api = vi.mocked(bffFetchJson);
const empty: McpSettingsSnapshot = { revision: "a".repeat(64), servers: [] };
const saved: McpSettingsSnapshot = {
  revision: "b".repeat(64),
  servers: [
    {
      name: "notes",
      enabled: true,
      description: undefined,
      discovery: "automatic",
      transport: {
        kind: "remote",
        url: "https://synthetic.example.test/mcp",
        headers: { Authorization: { secretEnv: "KEIKO_MCP_SECRET_EXISTING", prefix: "Bearer " } },
      },
      tools: {},
    },
  ],
};
async function remoteForm(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: "Add MCP server" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save and connect" })).toBeEnabled(),
  );
  await waitFor(() => expect(screen.getByLabelText("Server name")).toBeEnabled());
  fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "notes" } });
  fireEvent.change(screen.getByLabelText("Server address (HTTPS)"), {
    target: { value: "https://synthetic.example.test/mcp" },
  });
}

it.each([true, false])(
  "shows actionable connection feedback on the Settings path saved=%s",
  async (afterSave) => {
    api.mockReset();
    api.mockResolvedValueOnce(afterSave ? empty : saved);
    if (afterSave) api.mockResolvedValueOnce(saved);
    api.mockRejectedValueOnce(
      new ApiError(afterSave ? "MCP_CONNECTION_FAILED" : "MCP_LOCAL_START_FAILED", "private", 502),
    );
    render(
      <I18nProvider>
        <McpConnectionFeedback>
          <McpSettingsPanel />
        </McpConnectionFeedback>
      </I18nProvider>,
    );
    if (afterSave) await remoteForm();
    fireEvent.click(
      await screen.findByRole("button", {
        name: afterSave ? "Save and connect" : "Check connection",
      }),
    );
    expect(
      await screen.findByText(afterSave ? /review the server settings/i : /program location/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/private/)).toBeNull();
  },
);

it("offers location and permission checks when the worker closes before MCP setup", async () => {
  api.mockReset();
  api
    .mockResolvedValueOnce(saved)
    .mockRejectedValueOnce(new ApiError("MCP_LOCAL_HANDSHAKE_FAILED", "private", 502));
  render(
    <I18nProvider>
      <McpConnectionFeedback>
        <McpSettingsPanel />
      </McpConnectionFeedback>
    </I18nProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Check connection" }));
  expect(await screen.findByText(/permission to run/i)).toHaveTextContent(/arguments/);
});

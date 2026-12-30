import { deferred } from "@/app/memoriaviva/components/__tests__/test-support";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { axe } from "jest-axe";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18nProvider, I18N_STORAGE_KEY } from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffFetchJson, isDeniedError } from "@/lib/http";
import type {
  McpSettingsSnapshot,
  McpSettingsUpdate,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { useMcpServerChoices } from "../../useMcpServerChoices";
import { McpSettingsPanel } from "./McpSettingsPanel";

vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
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
function connectedSnapshot(count: number): { snapshot: McpSettingsSnapshot; toolCount: number } {
  return {
    snapshot: { ...saved, connections: [{ name: "notes", state: "connected", toolCount: count }] },
    toolCount: count,
  };
}
function panel(): ReturnType<typeof render> {
  return render(
    <I18nProvider>
      <McpSettingsPanel />
    </I18nProvider>,
  );
}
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
beforeEach(() => {
  api.mockReset();
  vi.mocked(isDeniedError).mockReturnValue(false);
});

describe("MCP Settings", () => {
  it.each([
    ["Server name", "Invalid name", /start the name/i, empty],
    ["Server name", "notes", /already uses this name/i, saved],
    ["Server address (HTTPS)", "http://example.test/mcp", /enter a valid https/i, empty],
  ] as const)(
    "describes the error on %s after submitting %s",
    async (label, value, error, data) => {
      api.mockResolvedValueOnce(data);
      panel();
      await remoteForm();
      const input = screen.getByLabelText(label);
      const help = input.getAttribute("aria-describedby");
      expect(help).toBeTruthy();
      fireEvent.change(input, { target: { value } });
      fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(error);
      expect(input).toHaveAttribute("aria-invalid", "true");
      expect(input).toHaveAccessibleDescription(error);
      expect(input.getAttribute("aria-describedby")?.split(" ")).toContain(help);
      fireEvent.change(input, {
        target: { value: label === "Server name" ? "docs" : "https://example.test/mcp" },
      });
      expect(input).toHaveAttribute("aria-describedby", help);
      expect(input).toHaveAttribute("aria-invalid", "false");
    },
  );

  it("describes local program and settings file errors on their respective inputs", async () => {
    api.mockResolvedValueOnce(empty);
    panel();
    await remoteForm();
    fireEvent.change(screen.getByLabelText("Connection type"), { target: { value: "local" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
    const program = screen.getByLabelText("Start program");
    expect(await screen.findByRole("alert")).toHaveTextContent(/enter the full path/i);
    expect(program).toHaveAttribute("aria-invalid", "true");
    expect(program).toHaveAccessibleDescription(/for example \/opt\/tools\/node/i);

    const settingsFile = screen.getByLabelText("Settings file (.env)");
    const file = new File(["x".repeat(64 * 1024 + 1)], "fixture.env");
    fireEvent.change(settingsFile, { target: { files: [file] } });
    expect(await screen.findByRole("alert")).toHaveTextContent(/smaller than 64 KB/i);
    expect(settingsFile).toHaveAttribute("aria-invalid", "true");
    expect(settingsFile).toHaveAccessibleDescription(/smaller than 64 KB/i);
    expect(program).toHaveAttribute("aria-invalid", "false");
  });

  it("edits OAuth definitions without dropping their issuer, scopes or tool admission", async () => {
    const previous = saved.servers[0];
    if (previous === undefined) throw new Error("Missing fixture server");
    const oauth: McpSettingsSnapshot = {
      ...saved,
      servers: [
        {
          ...previous,
          transport: {
            kind: "remote",
            url: "https://synthetic.example.test/mcp",
            oauth: {
              issuer: "https://identity.example.test",
              clientId: "synthetic-public",
              scope: "tools.read",
            },
          },
          tools: { search: "read" },
        },
      ],
    };
    api.mockResolvedValueOnce(oauth).mockResolvedValueOnce(oauth);
    panel();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Expected OAuth issuer (HTTPS)")).toHaveValue(
      "https://identity.example.test",
    );
    expect(screen.getByLabelText("Public client ID (optional)")).toHaveValue("synthetic-public");
    fireEvent.click(screen.getByRole("button", { name: /^Save$/u }));
    await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
    const update = JSON.parse(String(api.mock.calls[1]?.[1]?.body)) as McpSettingsUpdate;
    expect(update.servers[0]?.transport).toEqual(oauth.servers[0]?.transport);
    expect(update.servers[0]?.tools).toEqual({ search: "read" });
  });
  it("saves token references, connects only after saving, and clears the password field", async () => {
    api
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(connectedSnapshot(2));
    const { container } = panel();
    await remoteForm();
    fireEvent.change(screen.getByLabelText("Access token (optional)"), {
      target: { value: "synthetic-private-ui-token" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
    await screen.findByText("Connected · Tools: 2");
    expect(api.mock.calls.map(([path, init]) => [path, init?.method ?? "GET"])).toEqual([
      ["/api/mcp/servers", "GET"],
      ["/api/mcp/servers", "PUT"],
      ["/api/mcp/servers/notes/connect", "POST"],
    ]);
    const mutation = JSON.parse(String(api.mock.calls[1]?.[1]?.body)) as McpSettingsUpdate;
    expect(Object.values(mutation.secrets)).toEqual([
      { server: "notes", value: "synthetic-private-ui-token" },
    ]);
    expect(JSON.stringify(mutation.servers)).not.toContain("synthetic-private-ui-token");
    expect(screen.queryByLabelText("Access token (optional)")).not.toBeInTheDocument();
    expect(container.textContent).not.toContain("synthetic-private-ui-token");
    expect(await axe(container)).toHaveNoViolations();
  });
  it("leaves the saved catalog readable during a slow connection test", async () => {
    const probe = deferred<ReturnType<typeof connectedSnapshot>>();
    api
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(saved)
      .mockReturnValueOnce(probe.promise);
    panel();
    await remoteForm();
    fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
    await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
    const read = vi
      .fn()
      .mockResolvedValueOnce(saved)
      .mockResolvedValue(connectedSnapshot(2).snapshot);
    const { result } = renderHook(() => useMcpServerChoices(read));
    try {
      await waitFor(() => expect(result.current.catalogStatus).toBe("confirmed"));
      expect(result.current.servers[0]?.state).toBe("idle");
    } finally {
      await act(async () => probe.resolve(connectedSnapshot(2)));
    }
    await waitFor(() => expect(result.current.servers[0]?.state).toBe("connected"));
  });

  it("keeps a saved server unverified when connection fails, without replaying the mutation", async () => {
    api
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce(saved)
      .mockRejectedValueOnce(new Error("unavailable"));
    panel();
    await remoteForm();
    fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Server saved. Connection failed.");
    expect(screen.getByText("notes")).toBeInTheDocument();
    expect(screen.getByText("Status unavailable")).toBeInTheDocument();
    expect(api).toHaveBeenCalledTimes(3);
    expect(screen.queryByText(/Connected ·/)).not.toBeInTheDocument();
  });
  it("retains existing credential references when editing with a blank token", async () => {
    api
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(saved)
      .mockResolvedValueOnce(connectedSnapshot(1));
    panel();
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    expect(screen.getByLabelText("Server name")).toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
    await screen.findByText("Connected · Tools: 1");
    const mutation = JSON.parse(String(api.mock.calls[1]?.[1]?.body)) as McpSettingsUpdate;
    expect(mutation.secrets).toEqual({});
    expect(mutation.servers[0]?.transport).toEqual(saved.servers[0]?.transport);
  });
  it("suppresses duplicate submissions while the initial save is pending", async () => {
    let resolveSave: ((snapshot: McpSettingsSnapshot) => void) | undefined;
    api
      .mockResolvedValueOnce(empty)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSave = resolve;
          }),
      )
      .mockResolvedValueOnce(connectedSnapshot(1));
    const { container } = panel();
    await remoteForm();
    const form = container.querySelector("form");
    if (form === null) throw new Error("Missing form");
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api).toHaveBeenCalledTimes(2);
    resolveSave?.(saved);
    await screen.findByText("Connected · Tools: 1");
    expect(api).toHaveBeenCalledTimes(3);
  });
});

it("offers sign-out for stored OAuth credentials while the server is disabled", async () => {
  api.mockResolvedValueOnce({
    ...saved,
    servers: saved.servers.map((server) => ({
      ...server,
      enabled: false,
      transport: {
        kind: "remote",
        url: "https://synthetic.example.test/mcp",
        oauth: { issuer: "https://identity.example.test", clientId: "synthetic-client" },
      },
    })),
    connections: [
      { name: "notes", state: "disabled", toolCount: null, authentication: "authorized" },
    ],
  });
  panel();
  expect(await screen.findByRole("button", { name: "Sign out" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Check connection" })).toBeDisabled();
});

it("keeps a disabled server disabled when editing and does not start its transport", async () => {
  const disabled = {
    ...saved,
    servers: saved.servers.map((server) => ({ ...server, enabled: false })),
  };
  api.mockResolvedValueOnce(disabled).mockResolvedValueOnce(disabled);
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Server address (HTTPS)"), {
    target: { value: "https://changed.example.test/mcp" },
  });
  fireEvent.change(screen.getByLabelText("Access token (optional)"), {
    target: { value: "synthetic-replacement" },
  });
  fireEvent.click(screen.getByRole("button", { name: /^(Save|Save and connect)$/ }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument(),
  );
  const mutation = JSON.parse(String(api.mock.calls[1]?.[1]?.body)) as McpSettingsUpdate;
  expect(mutation.servers[0]?.enabled).toBe(false);
  expect(api).toHaveBeenCalledTimes(2);
  expect(screen.getByText("Disabled")).toBeInTheDocument();
});

it("keeps connection fields editable during a load failure and preserves the draft on reload", async () => {
  api.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce(empty);
  panel();
  await screen.findByRole("alert");
  expect(reportClientDiagnostic).toHaveBeenCalledWith(
    "MCP servers could not be loaded.",
    expect.objectContaining({ kind: "other" }),
  );
  expect(screen.queryByLabelText("Server name")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Add MCP server" }));
  const name = screen.getByLabelText("Server name");
  expect(name).toBeEnabled();
  fireEvent.change(name, { target: { value: "draft-server" } });
  fireEvent.change(screen.getByLabelText("Server address (HTTPS)"), {
    target: { value: "https://synthetic.example.test/mcp" },
  });
  expect(screen.getByRole("button", { name: "Save and connect" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save and connect" })).toBeEnabled(),
  );
  expect(name).toHaveValue("draft-server");
  expect(api).toHaveBeenCalledTimes(2);
});

it("explains an expired browser session without presenting a broken MCP configuration", async () => {
  vi.mocked(isDeniedError).mockReturnValue(true);
  api.mockRejectedValueOnce(new Error("denied"));
  panel();
  expect(await screen.findByText("Connect this browser to Keiko")).toBeInTheDocument();
  expect(screen.getByRole("alert")).toHaveTextContent("browser connection has expired");
});

it("shows saved servers first and only opens the form on demand", async () => {
  api.mockResolvedValueOnce(saved);
  const { container } = panel();
  expect(await screen.findByRole("list", { name: "Your servers" })).toHaveTextContent("notes");
  expect(screen.queryByLabelText("Server name")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  expect(screen.getByLabelText("Server name")).toHaveValue("notes");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(screen.queryByLabelText("Server name")).not.toBeInTheDocument();
  expect(await axe(container)).toHaveNoViolations();
});

it("requires confirmation before removing a saved server and supports cancellation", async () => {
  api.mockResolvedValueOnce(saved).mockResolvedValueOnce(empty);
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  expect(screen.getByRole("group", { name: "Remove notes" })).toBeInTheDocument();
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(api).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove server" }));
  await screen.findByText("No servers yet");
  expect(JSON.parse(String(api.mock.calls[1]?.[1]?.body)).servers).toEqual([]);
});

it("shows the server-owned connection state on initial load", async () => {
  api.mockResolvedValueOnce(connectedSnapshot(3).snapshot);
  panel();
  expect(await screen.findByText("Connected · Tools: 3")).toBeInTheDocument();
  expect(api).toHaveBeenCalledTimes(1);
});

it("names the tools Keiko set aside on a connected server, with the reason, and keeps the rest", async () => {
  api.mockResolvedValueOnce({
    ...saved,
    connections: [
      {
        name: "notes",
        state: "connected",
        toolCount: 3,
        refusedTools: [
          { name: "unsafe_note", reason: "unsupported-input-schema" },
          { reason: "invalid-name" },
        ],
      },
    ],
  });
  const { container } = panel();
  expect(await screen.findByText("Connected · Tools: 3")).toBeInTheDocument();
  const note = screen.getByRole("note");
  expect(note).toHaveTextContent("Not usable in Keiko (2). The server's other tools work.");
  expect(note).toHaveTextContent("unsafe_note · Keiko does not accept its input description");
  expect(note).toHaveTextContent("A tool without a valid name · its name is not a valid tool name");
  expect(await axe(container)).toHaveNoViolations();
});

it("states the full set-aside count past the bounded list and says when no tool is usable", async () => {
  api.mockResolvedValueOnce({
    ...saved,
    connections: [
      {
        name: "notes",
        state: "connected",
        toolCount: 0,
        refusedTools: Array.from({ length: 32 }, () => ({ reason: "invalid-name" as const })),
        refusedToolCount: 40,
      },
    ],
  });
  panel();
  expect(await screen.findByText("Connected · Tools: 0")).toBeInTheDocument();
  const note = screen.getByRole("note");
  expect(note).toHaveTextContent("None of this server's tools is usable in Keiko (40).");
  expect(note).not.toHaveTextContent("The server's other tools work.");
  expect(note).toHaveTextContent("and 8 more");
});

it("does not keep a green connection badge after the connection can no longer be verified", async () => {
  api
    .mockResolvedValueOnce(connectedSnapshot(3).snapshot)
    .mockRejectedValueOnce(new Error("connection lost"));
  panel();
  await screen.findByText("Connected · Tools: 3");
  fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
  await screen.findByRole("alert");
  expect(screen.queryByText("Connected · Tools: 3")).not.toBeInTheDocument();
  expect(screen.getByText("Status unavailable")).toBeInTheDocument();
});

// ADR-0043 D21: only a Windows server reports `outsideSandbox`; the list says it once, calmly.
function localSnapshot(outside: boolean): McpSettingsSnapshot {
  const names = ["docs", "files"];
  return {
    ...saved,
    servers: names.map((name) => ({
      name,
      enabled: true,
      description: undefined,
      transport: { kind: "local", command: ["/synthetic/runtime"], environment: {} },
      tools: {},
    })),
    connections: names.map((name) => ({
      name,
      state: "idle",
      toolCount: null,
      ...(outside ? { outsideSandbox: true as const } : {}),
    })),
  };
}

it.each([
  ["en", "Local servers run outside the sandbox.", /with your user rights/u],
  ["de", "Lokale Server laufen außerhalb der Sandbox.", /mit deinen Benutzerrechten/u],
] as const)(
  "says once, in %s, that local servers run outside the sandbox, with details on click",
  async (locale, line, details) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      api.mockResolvedValueOnce(localSnapshot(true));
      const { container } = panel();
      const summary = await screen.findByText(line);
      expect(screen.getAllByText(line)).toHaveLength(1);
      const disclosure = summary.closest("details");
      expect(disclosure).not.toHaveAttribute("open");
      fireEvent.click(summary);
      expect(disclosure).toHaveAttribute("open");
      expect(screen.getByText(details)).toBeVisible();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(await axe(container)).toHaveNoViolations();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  },
);

it("says nothing about the sandbox where no server reports it", async () => {
  api.mockResolvedValueOnce(localSnapshot(false));
  panel();
  expect(await screen.findByRole("heading", { name: "docs" })).toBeInTheDocument();
  expect(screen.queryByText(/outside the sandbox/u)).not.toBeInTheDocument();
});

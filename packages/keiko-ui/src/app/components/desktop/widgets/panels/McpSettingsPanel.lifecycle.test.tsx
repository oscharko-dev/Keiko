import { deferred } from "@/app/memoriaviva/components/__tests__/test-support";
import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { bffFetchJson } from "@/lib/http";
import type {
  McpServerDefinition,
  McpSettingsSnapshot,
  McpSettingsUpdate,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { McpSettingsPanel } from "./McpSettingsPanel";
import { useMcpServerChoices } from "../../useMcpServerChoices";

vi.mock("@/lib/http", () => ({
  bffFetchJson: vi.fn(),
  isDeniedError: vi.fn().mockReturnValue(false),
}));
vi.mock("@/lib/coding-app-session-client", () => ({
  codingAppSessionPairingSettled: (): Promise<boolean> => Promise.resolve(true),
  useCodingAppSessionRedemptions: (): number => 0,
}));
const api = vi.mocked(bffFetchJson);
const empty: McpSettingsSnapshot = { revision: "b".repeat(64), servers: [] };
const remote: McpServerDefinition = {
  name: "synthetic",
  description: undefined,
  enabled: true,
  transport: {
    kind: "remote",
    url: "https://synthetic.example.invalid/mcp",
    headers: {
      Authorization: { secretEnv: "KEIKO_MCP_SECRET_AUTH", prefix: "Bearer " },
      "X-Workspace": { secretEnv: "KEIKO_MCP_SECRET_WORKSPACE" },
    },
  },
  tools: { get_status: "read" },
};
function snapshot(server: McpServerDefinition = remote): McpSettingsSnapshot {
  return { revision: "a".repeat(64), servers: [server] };
}
function panel(): ReturnType<typeof render> {
  return render(
    <I18nProvider>
      <McpSettingsPanel />
    </I18nProvider>,
  );
}
function mutation(): McpSettingsUpdate {
  const call = api.mock.calls.find(([, init]) => init?.method === "PUT");
  if (call === undefined) throw new Error("Expected Settings save");
  return JSON.parse(String(call[1]?.body)) as McpSettingsUpdate;
}
async function editAndSave(change?: () => void): Promise<void> {
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  change?.();
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Save and connect" })).not.toBeInTheDocument(),
  );
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
}
beforeEach(() => api.mockReset());

it.each(["Disable", "Remove", "Check connection"])(
  "refreshes mapped pick admission after Settings runs %s",
  async (action) => {
    const saved = deferred<unknown>();
    const read = deferred<McpSettingsSnapshot>();
    const server: McpServerDefinition = {
      ...remote,
      discovery: "automatic",
      transport: { kind: "remote", url: "https://synthetic.example.invalid/mcp" },
    };
    const current = snapshot(server);
    const changed =
      action === "Check connection"
        ? snapshot({ ...server, tools: {} })
        : action === "Remove"
          ? empty
          : snapshot({ ...server, enabled: false });
    api.mockImplementation((_, init) =>
      init?.method === "PUT" || init?.method === "POST" ? saved.promise : Promise.resolve(current),
    );
    const fetchChoices = vi.fn().mockResolvedValueOnce(current).mockReturnValueOnce(read.promise);
    const choices = renderHook(() => useMcpServerChoices(fetchChoices));
    await waitFor(() => expect(choices.result.current.admitMappedPick(server.name)).toBe(true));
    panel();
    fireEvent.click(await screen.findByRole("button", { name: action }));
    if (action === "Remove") fireEvent.click(screen.getByRole("button", { name: "Remove server" }));
    // A health probe leaves the committed definition readable. Writes invalidate it immediately.
    const probing = action === "Check connection";
    expect(choices.result.current.catalogStatus).toBe(probing ? "confirmed" : "checking");
    expect(choices.result.current.admitMappedPick(server.name)).toBe(probing);
    expect(fetchChoices).toHaveBeenCalledTimes(1);
    await act(async () => {
      saved.resolve(probing ? { snapshot: changed, toolCount: 0 } : changed);
    });
    expect(fetchChoices).toHaveBeenCalledTimes(2);
    expect(choices.result.current.catalogStatus).toBe("checking");
    expect(choices.result.current.admitMappedPick(server.name)).toBe(false);
    await act(async () => read.resolve(changed));
    expect(choices.result.current.catalogStatus).toBe("confirmed");
    expect(choices.result.current.admitMappedPick(server.name)).toBe(false);
  },
);

it("rereads mapped choices after both edit save and a failed discovery acknowledgement", async () => {
  const saved = deferred<McpSettingsSnapshot>();
  const discoveryFailure = deferred<Error>();
  const refresh = deferred<McpSettingsSnapshot>();
  const current = snapshot({ ...remote, discovery: "automatic" });
  const changed = snapshot({ ...remote, tools: {}, discovery: "automatic" });
  api.mockImplementation((_, init) => {
    if (init?.method === "PUT") return saved.promise;
    if (init?.method === "POST")
      return discoveryFailure.promise.then((error) => {
        throw error;
      });
    return Promise.resolve(current);
  });
  const fetchChoices = vi
    .fn()
    .mockResolvedValueOnce(current)
    .mockResolvedValueOnce(current)
    .mockReturnValueOnce(refresh.promise);
  const choices = renderHook(() => useMcpServerChoices(fetchChoices));
  await waitFor(() => expect(choices.result.current.admitMappedPick(remote.name)).toBe(true));
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(choices.result.current.admitMappedPick(remote.name)).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  expect(choices.result.current.catalogStatus).toBe("checking");
  await act(async () => saved.resolve(current));
  expect(api.mock.calls.some(([, init]) => init?.method === "POST")).toBe(true);
  expect(fetchChoices).toHaveBeenCalledTimes(2);
  expect(choices.result.current.catalogStatus).toBe("confirmed");
  expect(choices.result.current.admitMappedPick(remote.name)).toBe(true);
  await act(async () => discoveryFailure.resolve(new TypeError("Synthetic lost acknowledgement")));
  expect(fetchChoices).toHaveBeenCalledTimes(3);
  expect(choices.result.current.catalogStatus).toBe("checking");
  expect(choices.result.current.admitMappedPick(remote.name)).toBe(false);
  await act(async () => refresh.resolve(changed));
  await waitFor(() => expect(choices.result.current.catalogStatus).toBe("confirmed"));
  expect(choices.result.current.admitMappedPick(remote.name)).toBe(false);
  expect(choices.result.current.servers[0]?.mappedEligibility).toBe("named-tools-required");
});

it("preserves other credential headers when replacing only the Bearer token", async () => {
  api
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce({ snapshot: snapshot(), toolCount: 1 });
  await editAndSave(() =>
    fireEvent.change(screen.getByLabelText("Access token (optional)"), {
      target: { value: "synthetic-replacement-token" },
    }),
  );
  const transport = mutation().servers[0]?.transport;
  if (transport?.kind !== "remote") throw new Error("Expected remote definition");
  expect(transport.headers?.["X-Workspace"]).toEqual({ secretEnv: "KEIKO_MCP_SECRET_WORKSPACE" });
});

it("does not widen a manually selected tool set when saving an unchanged server", async () => {
  api
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce({ snapshot: snapshot(), toolCount: 1 });
  await editAndSave();
  expect(mutation().servers[0]?.discovery).toBeUndefined();
  expect(mutation().servers[0]?.tools).toEqual({ get_status: "read" });
});

it("drops the imported environment payload when changing from local to remote", async () => {
  const local: McpServerDefinition = {
    name: "synthetic",
    description: undefined,
    enabled: true,
    discovery: "automatic",
    tools: {},
    transport: { kind: "local", command: ["/synthetic/mcp"], environment: {} },
  };
  api
    .mockResolvedValueOnce(snapshot(local))
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce({ snapshot: snapshot(), toolCount: 1 });
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const file = new File(["TOKEN=synthetic"], "synthetic.env");
  Object.defineProperty(file, "text", {
    value: (): Promise<string> => Promise.resolve("TOKEN=synthetic"),
  });
  fireEvent.change(screen.getByLabelText("Settings file (.env)"), { target: { files: [file] } });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save and connect" })).toBeEnabled(),
  );
  fireEvent.change(screen.getByLabelText("Connection type"), { target: { value: "remote" } });
  fireEvent.change(screen.getByLabelText("Server address (HTTPS)"), {
    target: { value: "https://synthetic.example.invalid/mcp" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await waitFor(() => expect(api.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  expect(mutation().environmentFiles).toBeUndefined();
});

it("does not restore a removed server from a reload response started before deletion", async () => {
  let finishReload: ((value: McpSettingsSnapshot) => void) | undefined;
  api
    .mockResolvedValueOnce(snapshot())
    .mockRejectedValueOnce(new Error("Synthetic offline"))
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishReload = resolve;
        }),
    )
    .mockResolvedValueOnce(empty);
  panel();
  fireEvent.click(await screen.findByRole("button", { name: /^(Connect|Check connection)$/ }));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove server" }));
  await screen.findByText("No servers yet");
  await act(async () => {
    finishReload?.(snapshot());
  });
  expect(screen.getByText("No servers yet")).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "synthetic" })).not.toBeInTheDocument();
});

it("refuses retargeting retained remote credentials before persisting the changed endpoint", async () => {
  api
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce({ snapshot: snapshot(), toolCount: 1 });
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Server address (HTTPS)"), {
    target: { value: "https://another.example.invalid/mcp" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await act(async () => undefined);
  expect(api.mock.calls.filter(([, init]) => init?.method === "PUT")).toEqual([]);
});

it("requires replacing every bound header when retargeting, not just the Bearer token", async () => {
  api
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce({ snapshot: snapshot(), toolCount: 1 });
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Server address (HTTPS)"), {
    target: { value: "https://another.example.invalid/mcp" },
  });
  fireEvent.change(screen.getByLabelText("Access token (optional)"), {
    target: { value: "synthetic-replacement-token" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await act(async () => undefined);
  expect(api.mock.calls.filter(([, init]) => init?.method === "PUT")).toEqual([]);
});

it("refuses a changed local command while its bound environment credentials remain unchanged", async () => {
  const local: McpServerDefinition = {
    name: "synthetic",
    description: undefined,
    enabled: true,
    discovery: "automatic",
    tools: {},
    transport: {
      kind: "local",
      command: ["/synthetic/mcp"],
      environment: {},
      secretEnvironment: { TOKEN: { secretEnv: "KEIKO_MCP_SECRET_LOCAL" } },
    },
  };
  api
    .mockResolvedValueOnce(snapshot(local))
    .mockResolvedValueOnce(snapshot(local))
    .mockResolvedValueOnce({ snapshot: snapshot(local), toolCount: 1 });
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Start program"), {
    target: { value: "/synthetic/other-mcp" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await act(async () => undefined);
  expect(api.mock.calls.filter(([, init]) => init?.method === "PUT")).toEqual([]);
});

it("does not carry old target-bound secret references into a changed command with a replacement env file", async () => {
  const local: McpServerDefinition = {
    name: "synthetic",
    description: undefined,
    enabled: true,
    discovery: "automatic",
    tools: {},
    transport: {
      kind: "local",
      command: ["/synthetic/mcp"],
      environment: {},
      secretEnvironment: {
        TOKEN: { secretEnv: "KEIKO_MCP_SECRET_LOCAL" },
        OTHER: { secretEnv: "KEIKO_MCP_SECRET_OTHER" },
      },
    },
  };
  api
    .mockResolvedValueOnce(snapshot(local))
    .mockResolvedValueOnce(snapshot(local))
    .mockResolvedValueOnce({ snapshot: snapshot(local), toolCount: 1 });
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.change(screen.getByLabelText("Start program"), {
    target: { value: "/synthetic/other-mcp" },
  });
  const file = new File(["TOKEN=synthetic-replacement"], "synthetic.env");
  Object.defineProperty(file, "text", {
    value: (): Promise<string> => Promise.resolve("TOKEN=synthetic-replacement"),
  });
  fireEvent.change(screen.getByLabelText("Settings file (.env)"), { target: { files: [file] } });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save and connect" })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await waitFor(() => expect(api.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  const changed = mutation();
  const transport = changed.servers[0]?.transport;
  if (transport?.kind !== "local") throw new Error("Expected local definition");
  expect(Object.keys(transport.secretEnvironment ?? {})).toEqual([]);
  expect(changed.environmentFiles).toEqual({ synthetic: "TOKEN=synthetic-replacement" });
});

it("returns focus to the actual form opener after cancelling add and edit", async () => {
  api.mockResolvedValueOnce(snapshot());
  panel();
  const edit = await screen.findByRole("button", { name: "Edit" });
  fireEvent.click(edit);
  await waitFor(() => expect(screen.getByLabelText("Server name")).toHaveFocus());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(edit).toHaveFocus());
  const add = screen.getByRole("button", { name: "Add MCP server" });
  fireEvent.click(add);
  await waitFor(() => expect(screen.getByLabelText("Server name")).toHaveFocus());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(add).toHaveFocus());
});

it("focuses safe cancellation first and returns focus after abandoning removal", async () => {
  api.mockResolvedValueOnce(snapshot());
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  const cancel = screen.getByRole("button", { name: "Cancel" });
  await waitFor(() => expect(cancel).toHaveFocus());
  fireEvent.click(cancel);
  await waitFor(() => expect(screen.getByRole("button", { name: "Remove" })).toHaveFocus());
  expect(api).toHaveBeenCalledTimes(1);
});

it("sends exactly one deletion while its first response is pending", async () => {
  let finish: ((value: McpSettingsSnapshot) => void) | undefined;
  api.mockResolvedValueOnce(snapshot()).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Remove" }));
  const confirm = screen.getByRole("button", { name: "Remove server" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  expect(api.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  await act(async () => {
    finish?.(empty);
  });
  await screen.findByText("No servers yet");
});

it("still accepts the initial server list after a local env import during loading", async () => {
  let finishLoad: ((value: McpSettingsSnapshot) => void) | undefined;
  api.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishLoad = resolve;
      }),
  );
  panel();
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Add MCP server" }));
  fireEvent.change(screen.getByLabelText("Connection type"), { target: { value: "local" } });
  const file = new File(["TOKEN=synthetic"], "synthetic.env");
  Object.defineProperty(file, "text", {
    value: (): Promise<string> => Promise.resolve("TOKEN=synthetic"),
  });
  fireEvent.change(screen.getByLabelText("Settings file (.env)"), { target: { files: [file] } });
  await waitFor(() => expect(screen.getByLabelText("Start program")).toBeEnabled());
  await act(async () => {
    finishLoad?.(empty);
  });
  expect(screen.getByRole("button", { name: "Save and connect" })).toBeEnabled();
});

it("keeps a draft from recreating a server deleted while it was open", async () => {
  api
    .mockResolvedValueOnce(snapshot())
    .mockRejectedValueOnce(new Error("Conflict"))
    .mockResolvedValueOnce(empty);
  panel();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  await screen.findByText("No servers yet");
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This server changed while you were editing",
  );
  expect(api.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  expect(screen.getByLabelText("Server name")).toHaveValue(remote.name);
});

it("retains the registry order when editing a server", async () => {
  const together = { ...snapshot(), servers: [remote, { ...remote, name: "another" }] };
  api
    .mockResolvedValueOnce(together)
    .mockResolvedValueOnce(together)
    .mockResolvedValueOnce({ snapshot: together, toolCount: 1 });
  panel();
  fireEvent.click((await screen.findAllByRole("button", { name: "Edit" }))[0] as HTMLElement);
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await waitFor(() => expect(api).toHaveBeenCalledTimes(3));
  expect(mutation().servers.map(({ name }) => name)).toEqual(["synthetic", "another"]);
});

it("never saves a previous .env file after its replacement could not be used", async () => {
  api
    .mockResolvedValueOnce(empty)
    .mockResolvedValueOnce(snapshot())
    .mockResolvedValueOnce({ snapshot: snapshot(), toolCount: 1 });
  panel();
  await screen.findByText("No servers yet");
  fireEvent.click(screen.getByRole("button", { name: "Add MCP server" }));
  fireEvent.change(screen.getByLabelText("Connection type"), { target: { value: "local" } });
  fireEvent.change(screen.getByLabelText("Server name"), { target: { value: "synthetic" } });
  fireEvent.change(screen.getByLabelText("Start program"), {
    target: { value: "/synthetic/mcp" },
  });
  const settingsFile = screen.getByLabelText("Settings file (.env)");
  const envFile = (contents: string): File => {
    const file = new File([contents], "synthetic.env");
    Object.defineProperty(file, "text", {
      value: (): Promise<string> => Promise.resolve(contents),
    });
    return file;
  };
  fireEvent.change(settingsFile, { target: { files: [envFile("TOKEN=synthetic-first")] } });
  await waitFor(() => expect(screen.getByLabelText("Start program")).toBeEnabled());
  const oversized = new File(["x".repeat(64 * 1024 + 1)], "synthetic.env");
  fireEvent.change(settingsFile, { target: { files: [oversized] } });
  expect(await screen.findByRole("alert")).toHaveTextContent(/smaller than 64 KB/i);

  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  });
  expect(api.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(false);
  expect(screen.getByRole("alert")).toHaveTextContent(/smaller than 64 KB/i);

  fireEvent.change(settingsFile, { target: { files: [envFile("TOKEN=synthetic-second")] } });
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save and connect" })).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Save and connect" }));
  await waitFor(() => expect(api.mock.calls.some(([, init]) => init?.method === "PUT")).toBe(true));
  expect(mutation().environmentFiles).toEqual({ synthetic: "TOKEN=synthetic-second" });
});

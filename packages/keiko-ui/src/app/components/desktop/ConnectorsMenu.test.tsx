import type { ReactNode } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  parseMcpServerRegistry,
  type McpServerDefinition,
} from "@oscharko-dev/keiko-contracts/runtime/mcp-servers";
import { useCodingWorkbenchConnectors } from "./widgets/coding-workbench/useCodingWorkbenchConnectors";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import {
  ConnectorsMenu,
  selectedConnectorCount,
  nextServerSelection,
  type ConnectorsMenuProps,
} from "./ConnectorsMenu";
import type { McpServerChoice } from "./useMcpServerChoices";
import type { PodChoice } from "./useJiraPodChoices";

const SERVERS: readonly McpServerChoice[] = [
  { name: "wiki", state: "connected" },
  { name: "build", state: "attention" },
  { name: "alpha", state: "idle" },
];
const PODS: readonly PodChoice[] = [
  { id: "pod-one", name: "Lab Jira", ready: true },
  { id: "pod-two", name: "Staging Jira", ready: false },
];
afterEach(() => {
  localStorage.removeItem(I18N_STORAGE_KEY);
  vi.unstubAllGlobals();
});

function props(overrides: Partial<ConnectorsMenuProps> = {}): ConnectorsMenuProps {
  return {
    servers: SERVERS,
    selectedServers: undefined,
    pods: PODS,
    boundPodId: undefined,
    loading: false,
    busy: false,
    failed: false,
    podsLoading: false,
    podsFailed: false,
    onServersChange: vi.fn(),
    onPodChange: vi.fn(),
    ...overrides,
  };
}

async function openMenu(
  user: ReturnType<typeof userEvent.setup>,
  name: string | RegExp = /Connectors/,
): Promise<HTMLElement> {
  await user.click(screen.getByRole("button", { name }));
  return screen.getByRole("region", { name: "Connectors" });
}

function settingsServers(wikiAutomatic = false): readonly McpServerDefinition[] {
  const transport = { kind: "remote", url: "https://synthetic.example.test/mcp" };
  const registry = parseMcpServerRegistry({
    schemaVersion: 1,
    servers: [
      {
        name: "wiki",
        transport,
        ...(wikiAutomatic ? { discovery: "automatic", tools: {} } : { tools: { list: "read" } }),
      },
      { name: "docs", transport, tools: { open: "read" } },
      { name: "automatic", transport, discovery: "automatic", tools: {} },
      { name: "oversized", transport, tools: { ["t".repeat(128)]: "read" } },
    ],
  });
  if (!registry.ok) throw new Error("Invalid configured server fixture");
  return registry.servers;
}

function installMappedSettings(
  servers: () => readonly McpServerDefinition[] | Promise<readonly McpServerDefinition[]>,
): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string): Promise<Response> =>
      Response.json(
        url === "/api/mcp/servers"
          ? { revision: "settings-revision", servers: await servers() }
          : { pods: [], connectors: [], capsules: [], capsuleSets: [] },
      ),
    ),
  );
}

function MappedWorkbenchConnectors(): ReactNode {
  const { menu } = useCodingWorkbenchConnectors(undefined, "explicit");
  return <ConnectorsMenu {...menu} busy={false} />;
}

// A row that waits (a change being saved, a list being checked again) does nothing but keeps focus.
function expectWaiting(control: HTMLElement): void {
  expect(control).toHaveAttribute("aria-disabled", "true");
  expect(control).toBeEnabled();
}

describe("mapped configured MCP choices from Settings", () => {
  it.each([
    ["automatic", "Add named tools in MCP Settings."],
    ["oversized", "Choose shorter tool names or rename the server in MCP Settings."],
  ] as const)(
    "shows %s as unavailable while keeping eligible rows selectable",
    async (name, hint) => {
      installMappedSettings(() => settingsServers());
      const user = userEvent.setup();
      render(<MappedWorkbenchConnectors />);
      const section = within(await openMenu(user, "Connectors")).getByRole("region", {
        name: "MCP servers",
      });
      const unavailable = await within(section).findByRole("switch", {
        name: new RegExp(name, "u"),
      });
      expect(unavailable).toBeDisabled();
      expect(unavailable).not.toBeChecked();
      expect(unavailable).toHaveTextContent(hint);
      await user.click(unavailable);
      expect(screen.getByRole("button", { name: "Connectors" })).toBeVisible();

      const eligible = within(section).getByRole("switch", { name: "wiki" });
      await user.click(eligible);
      expect(eligible).toBeChecked();
      expect(screen.getByRole("button", { name: "Connectors: 1 selected" })).toBeVisible();
    },
  );

  it("waits for a confirmed Settings read before adding a mapped server and allows removal throughout", async () => {
    let failRead!: (reason: Error) => void;
    const pending = new Promise<readonly McpServerDefinition[]>((_resolve, reject) => {
      failRead = reject;
    });
    let outcome: "ready" | "pending" = "ready";
    installMappedSettings(() => (outcome === "ready" ? settingsServers() : pending));
    const user = userEvent.setup();
    render(<MappedWorkbenchConnectors />);
    const initial = await openMenu(user, "Connectors");
    const wiki = await within(initial).findByRole("switch", { name: "wiki" });
    await user.click(wiki);
    expect(wiki).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Connectors: 1 selected" }));

    outcome = "pending";
    const panel = await openMenu(user, "Connectors: 1 selected");
    const mcp = within(within(panel).getByRole("region", { name: "MCP servers" }));
    expect(mcp.getByRole("status")).toHaveTextContent(
      "Checking which MCP servers this runtime can use…",
    );
    const waiting = mcp.getByRole("switch", { name: /^docs/u });
    expectWaiting(waiting);
    await user.click(waiting);
    expect(waiting).not.toBeChecked();
    expect(mcp.getByRole("switch", { name: /^wiki/u })).not.toHaveAttribute("aria-disabled");
    expect(mcp.queryByText("Check whether this server is enabled in MCP Settings.")).toBeNull();

    failRead(new Error("synthetic Settings read failure"));
    const retry = await mcp.findByRole("button", { name: /: Load again$/ });
    expect(mcp.getByRole("switch", { name: "docs" })).toBeDisabled();
    const held = mcp.getByRole("switch", { name: "wiki" });
    await user.click(held);
    expect(held).not.toBeChecked();
    expect(held).toBeDisabled();

    outcome = "ready";
    await user.click(retry);
    await waitFor(() =>
      expect(mcp.getByRole("switch", { name: "docs" })).not.toHaveAttribute("aria-disabled"),
    );
    expect(mcp.getByRole("switch", { name: "docs" })).toBeEnabled();
  });

  it.each(["ineligible", "unlisted"] as const)(
    "keeps a selected row removable when its Settings definition becomes %s",
    async (change) => {
      let settingsChanged = false;
      installMappedSettings(() => {
        const servers = settingsServers(settingsChanged && change === "ineligible");
        return settingsChanged && change === "unlisted"
          ? servers.filter(({ name }) => name !== "wiki")
          : servers;
      });
      const user = userEvent.setup();
      render(<MappedWorkbenchConnectors />);

      const initial = await openMenu(user, "Connectors");
      const wiki = await within(initial).findByRole("switch", { name: "wiki" });
      await user.click(wiki);
      expect(wiki).toBeChecked();
      await user.click(screen.getByRole("button", { name: "Connectors: 1 selected" }));
      settingsChanged = true;

      const reopened = await openMenu(user, "Connectors: 1 selected");
      const label = change === "ineligible" ? /^wiki.*Add named tools/u : /^wiki.*Check whether/u;
      const held = await within(reopened).findByRole("switch", { name: label });
      expect(held).toBeChecked();
      expect(held).toBeEnabled();

      const docs = within(reopened).getByRole("switch", { name: "docs" });
      await user.click(docs);
      expect(held).toBeChecked();
      expect(screen.getByRole("button", { name: "Connectors: 2 selected" })).toBeVisible();
      await user.click(held);
      if (change === "ineligible") {
        expect(held).not.toBeChecked();
        expect(held).toBeDisabled();
      } else {
        expect(within(reopened).queryByRole("switch", { name: label })).not.toBeInTheDocument();
      }
      expect(docs).toHaveFocus();
      expect(screen.getByRole("button", { name: "Connectors: 1 selected" })).toBeVisible();
    },
  );
});

describe("nextServerSelection", () => {
  it("returns null once every enabled server is selected", () => {
    expect(nextServerSelection(SERVERS, ["alpha", "build"], "wiki", true)).toBeNull();
    expect(nextServerSelection(SERVERS, undefined, "wiki", true)).toBeNull();
  });

  it("stores a narrower selection sorted when a server is switched off from the default", () => {
    expect(nextServerSelection(SERVERS, undefined, "build", false)).toEqual(["alpha", "wiki"]);
  });

  it("adds a server to a narrower selection and keeps it sorted", () => {
    expect(nextServerSelection(SERVERS, ["wiki"], "alpha", true)).toEqual(["alpha", "wiki"]);
  });

  it("removes the last selected server into an empty selection", () => {
    expect(nextServerSelection(SERVERS, ["wiki"], "wiki", false)).toEqual([]);
  });

  it("drops stored names that are no longer enabled servers", () => {
    expect(nextServerSelection(SERVERS, ["gone", "wiki"], "alpha", true)).toEqual([
      "alpha",
      "wiki",
    ]);
    expect(nextServerSelection(SERVERS, ["gone", "wiki"], "wiki", false)).toEqual([]);
  });

  it("treats a switch that changes nothing as unchanged", () => {
    expect(nextServerSelection(SERVERS, ["wiki"], "wiki", true)).toEqual(["wiki"]);
    expect(nextServerSelection(SERVERS, ["wiki"], "alpha", false)).toEqual(["wiki"]);
  });

  it("returns null for an empty server list because nothing is left unselected", () => {
    expect(nextServerSelection([], undefined, "wiki", true)).toBeNull();
    expect(nextServerSelection([], [], "wiki", false)).toBeNull();
  });
});

describe("selectedConnectorCount", () => {
  it("counts every enabled server when nothing is selected explicitly", () => {
    expect(selectedConnectorCount(SERVERS, undefined, undefined)).toBe(3);
  });

  it("counts only selected servers that exist", () => {
    expect(selectedConnectorCount(SERVERS, ["wiki", "gone"], undefined)).toBe(1);
    expect(selectedConnectorCount(SERVERS, [], undefined)).toBe(0);
  });

  it("adds the bound pod", () => {
    expect(selectedConnectorCount(SERVERS, [], "pod-one")).toBe(1);
    expect(selectedConnectorCount(SERVERS, undefined, "pod-one")).toBe(4);
    expect(selectedConnectorCount([], undefined, undefined)).toBe(0);
  });
});

describe("ConnectorsMenu", () => {
  it.each(["en", "de"] as const)(
    "separates instance administration from Full access in %s",
    async (locale) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      const user = userEvent.setup();
      const onJiraAdministrationChange = vi.fn();
      const onMode = vi.fn();
      render(
        <I18nProvider>
          <ConnectorsMenu
            {...props({
              boundPodId: "pod-one",
              onJiraAdministrationChange,
              mode: {
                value: "autonomous-delivery",
                ceiling: "autonomous-delivery",
                onChange: onMode,
              },
            })}
          />
        </I18nProvider>,
      );
      await user.click(
        screen.getByRole("button", {
          name: locale === "en" ? "Connectors: 4 selected" : "Konnektoren: 4 ausgewählt",
        }),
      );
      const toggle = screen.getByRole("switch", {
        name: locale === "en" ? "Administer the Jira instance" : "Jira-Instanz administrieren",
      });
      expect(toggle).not.toBeChecked();
      expect(toggle).toHaveAccessibleDescription(
        locale === "en"
          ? "Separately allow changes to shared Jira configuration, such as screens and monitoring, for this selected Pod. Ordinary Jira writes continue to follow the chosen mode. Full access does not enable instance administration; Jira's own permissions still apply."
          : "Änderungen an gemeinsamer Jira-Konfiguration, etwa Masken und Monitoring, für diesen ausgewählten Pod gesondert erlauben. Gewöhnliche Jira-Schreibaktionen folgen weiterhin dem gewählten Modus. Vollzugriff aktiviert die Instanzverwaltung nicht; Jiras eigene Berechtigungen gelten weiterhin.",
      );
      await user.click(toggle);
      expect(onJiraAdministrationChange).toHaveBeenCalledExactlyOnceWith(true);
      expect(onMode).not.toHaveBeenCalled();
      expect(toggle).not.toBeChecked();
      expect(
        await axe(
          screen.getByRole("region", { name: locale === "en" ? "Connectors" : "Konnektoren" }),
        ),
      ).toHaveNoViolations();
    },
  );

  it("does not offer administration without a selected Pod and blocks an unready selection", async () => {
    const user = userEvent.setup();
    const onJiraAdministrationChange = vi.fn();
    const { rerender } = render(<ConnectorsMenu {...props({ onJiraAdministrationChange })} />);
    await openMenu(user);
    expect(screen.queryByRole("switch", { name: "Administer the Jira instance" })).toBeNull();
    rerender(
      <ConnectorsMenu
        {...props({
          boundPodId: "pod-two",
          jiraAdministrationEnabled: true,
          onJiraAdministrationChange,
        })}
      />,
    );
    // #4698 review: a stored grant for a Pod that is not ready right now stays shown as stored and
    // revocable, with the Pod's state as its hint; it is never presented as usable.
    const toggle = screen.getByRole("switch", { name: /^Administer the Jira instance/ });
    expect(toggle).toBeChecked();
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveTextContent("The Jira Pod is not ready right now.");
    await user.click(toggle);
    expect(onJiraAdministrationChange).toHaveBeenLastCalledWith(false);
    // A grant that is not stored cannot be switched on for that Pod.
    onJiraAdministrationChange.mockClear();
    rerender(
      <ConnectorsMenu
        {...props({
          boundPodId: "pod-two",
          jiraAdministrationEnabled: false,
          onJiraAdministrationChange,
        })}
      />,
    );
    const off = screen.getByRole("switch", { name: /^Administer the Jira instance/ });
    expect(off).not.toBeChecked();
    expect(off).toBeDisabled();
    expect(off).not.toHaveTextContent("The Jira Pod is not ready right now.");
    await user.click(off);
    expect(onJiraAdministrationChange).not.toHaveBeenCalled();
  });

  it("labels the trigger with the active count and plain when none is active", () => {
    const { rerender } = render(<ConnectorsMenu {...props()} />);
    expect(screen.getByRole("button", { name: "Connectors: 3 selected" })).toHaveTextContent("3");
    rerender(<ConnectorsMenu {...props({ selectedServers: [] })} />);
    const trigger = screen.getByRole("button", { name: "Connectors" });
    expect(trigger).not.toHaveTextContent(/\d/u);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
  });

  it("opens a labelled panel with both sections, reports the open and toggles it shut", async () => {
    const user = userEvent.setup();
    const onOpen = vi.fn();
    render(<ConnectorsMenu {...props({ onOpen })} />);
    const panel = await openMenu(user);
    expect(onOpen).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: /Connectors/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(within(panel).getByRole("region", { name: "MCP servers" })).toBeVisible();
    expect(within(panel).getByRole("region", { name: "Jira Pods" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Connectors/ }));
    expect(screen.queryByRole("region", { name: "Connectors" })).toBeNull();
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("opens without an onOpen callback", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props()} />);
    expect(await openMenu(user)).toBeVisible();
  });

  it("shows every server as on by default and flags one that needs attention", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props()} />);
    const panel = await openMenu(user);
    for (const name of ["wiki", "build", "alpha"]) {
      expect(within(panel).getByRole("switch", { name: new RegExp(name) })).toBeChecked();
    }
    expect(within(panel).getByRole("switch", { name: /build/ })).toHaveTextContent("Check");
    expect(within(panel).getByRole("switch", { name: /wiki/ })).not.toHaveTextContent("Check");
  });

  it("emits the exact list when an explicit-only chooser selects its only server", async () => {
    const user = userEvent.setup();
    const onServersChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          servers: [{ name: "wiki", state: "connected", mappedEligibility: "eligible" }],
          pods: [],
          onServersChange,
        })}
        configuredMcpSelection="explicit"
      />,
    );

    const panel = await openMenu(user, "Connectors");
    const wiki = within(panel).getByRole("switch", { name: "wiki" });
    expect(wiki).not.toBeChecked();
    await user.click(wiki);
    expect(onServersChange).toHaveBeenCalledExactlyOnceWith(["wiki"]);
  });

  it("shows why configured MCP is unavailable and omits the switches and count", async () => {
    const user = userEvent.setup();
    render(
      <ConnectorsMenu
        {...props({ servers: [{ name: "wiki", state: "connected" }], pods: [] })}
        configuredMcpSelection="unavailable"
      />,
    );
    const section = within(await openMenu(user, "Connectors")).getByRole("region", {
      name: "MCP servers",
    });
    expect(within(section).queryByRole("switch", { name: "wiki" })).not.toBeInTheDocument();
    expect(within(section).getByRole("status")).toHaveTextContent(
      "This runtime cannot use configured MCP servers.",
    );
  });

  const serverHelp = "The task uses only the servers switched on here.";

  // FU-1221-31.19: a fresh window showed every switch off and inert before the runtime had said
  // whether servers start on or off, and never said what a switched-off server means for the task.
  it("says a fresh window is still checking which servers the runtime starts with", async () => {
    const user = userEvent.setup();
    render(
      <ConnectorsMenu
        {...props({ serverHelp, selectedServers: [], serverSelectionPending: true, pods: [] })}
      />,
    );
    const mcp = within(within(await openMenu(user)).getByRole("region", { name: "MCP servers" }));
    expect(mcp.getByRole("status")).toHaveTextContent(
      "Checking which MCP servers this runtime can use…",
    );
    for (const { name } of SERVERS) {
      const row = mcp.getByRole("switch", { name: new RegExp(`^${name}`, "u") });
      expectWaiting(row);
      expect(row).toHaveTextContent("Checking…");
    }
    expect(mcp.queryByText(serverHelp)).toBeNull();
  });

  it.each(["implicit", "explicit"] as const)(
    "says in a fresh %s window that the task uses only the servers switched on",
    async (configuredMcpSelection) => {
      const user = userEvent.setup();
      const { container } = render(
        <ConnectorsMenu {...props({ serverHelp, configuredMcpSelection })} />,
      );
      const panel = await openMenu(user);
      const mcp = within(within(panel).getByRole("region", { name: "MCP servers" }));
      const row = mcp.getByRole("switch", { name: /^wiki/u });
      expect(row).toHaveAttribute("aria-checked", String(configuredMcpSelection === "implicit"));
      expect(row).toHaveAccessibleDescription(serverHelp);
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it("shows no help without a caller's text or without a server", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ConnectorsMenu {...props({ configuredMcpSelection: "implicit" })} />,
    );
    await openMenu(user);
    expect(screen.queryByText(serverHelp)).toBeNull();
    rerender(
      <ConnectorsMenu
        {...props({ serverHelp, servers: [], configuredMcpSelection: "implicit" })}
      />,
    );
    expect(screen.queryByText(serverHelp)).toBeNull();
  });

  it("reflects an explicit server selection", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props({ selectedServers: ["wiki"] })} />);
    const panel = await openMenu(user);
    expect(within(panel).getByRole("switch", { name: /wiki/ })).toBeChecked();
    expect(within(panel).getByRole("switch", { name: /build/ })).not.toBeChecked();
  });

  it("switching a server off from the default reports the sorted remaining selection", async () => {
    const user = userEvent.setup();
    const onServersChange = vi.fn();
    render(<ConnectorsMenu {...props({ onServersChange })} />);
    const panel = await openMenu(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    expect(onServersChange).toHaveBeenCalledExactlyOnceWith(["alpha", "wiki"]);
  });

  it("switching the last missing server on reports no selection", async () => {
    const user = userEvent.setup();
    const onServersChange = vi.fn();
    render(<ConnectorsMenu {...props({ selectedServers: ["alpha", "wiki"], onServersChange })} />);
    const panel = await openMenu(user);
    await user.click(within(panel).getByRole("switch", { name: /build/ }));
    expect(onServersChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("shows the empty hints only when nothing is offered and nothing is loading", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ConnectorsMenu {...props({ servers: [], pods: [] })} />);
    const panel = await openMenu(user);
    expect(within(panel).getByText("No MCP servers set up")).toBeVisible();
    expect(within(panel).getByText("No Jira Pods yet")).toBeVisible();
    rerender(
      <ConnectorsMenu {...props({ servers: [], pods: [], loading: true, podsLoading: true })} />,
    );
    expect(screen.queryByText("No MCP servers set up")).toBeNull();
    expect(screen.queryByText("No Jira Pods yet")).toBeNull();
  });

  it("binds a ready pod, unbinds the bound one and disables a not-ready unbound pod", async () => {
    const user = userEvent.setup();
    const onPodChange = vi.fn();
    const { rerender } = render(<ConnectorsMenu {...props({ onPodChange })} />);
    let panel = await openMenu(user);
    expect(within(panel).getByRole("switch", { name: /Lab Jira/ })).not.toBeChecked();
    const notReady = within(panel).getByRole("switch", { name: /Staging Jira/ });
    expect(notReady).toBeDisabled();
    expect(notReady).toHaveTextContent("Verification required");
    await user.click(within(panel).getByRole("switch", { name: /Lab Jira/ }));
    expect(onPodChange).toHaveBeenLastCalledWith("pod-one");

    rerender(<ConnectorsMenu {...props({ onPodChange, boundPodId: "pod-one" })} />);
    panel = screen.getByRole("region", { name: "Connectors" });
    await user.click(within(panel).getByRole("switch", { name: /Lab Jira/ }));
    expect(onPodChange).toHaveBeenLastCalledWith(null);
    expect(onPodChange).toHaveBeenCalledTimes(2);
  });

  it("keeps a bound pod that is not ready switchable so it can be unbound", async () => {
    const user = userEvent.setup();
    const onPodChange = vi.fn();
    render(<ConnectorsMenu {...props({ onPodChange, boundPodId: "pod-two" })} />);
    const panel = await openMenu(user);
    const bound = within(panel).getByRole("switch", { name: /Staging Jira/ });
    expect(bound).toBeEnabled();
    expect(bound).toBeChecked();
    await user.click(bound);
    expect(onPodChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("offers an unavailable bound pod as an on row that unbinds, also while the list still loads", async () => {
    const user = userEvent.setup();
    const onPodChange = vi.fn();
    const { rerender } = render(
      <ConnectorsMenu {...props({ onPodChange, pods: [], boundPodId: "deleted-pod" })} />,
    );
    const panel = await openMenu(user);
    const row = within(panel).getByRole("switch", { name: /Current Pod unavailable/ });
    expect(row).toBeChecked();
    expect(within(panel).queryByText("No Jira Pods yet")).toBeNull();
    await user.click(row);
    expect(onPodChange).toHaveBeenCalledExactlyOnceWith(null);

    // #4698 review: a held pick is shown, as pending, during the first read too, and stays removable.
    rerender(
      <ConnectorsMenu
        {...props({
          onPodChange,
          pods: [],
          boundPodId: "deleted-pod",
          loading: true,
          podsLoading: true,
        })}
      />,
    );
    const pending = screen.getByRole("switch", { name: /Current Pod unavailable/ });
    expect(pending).toBeChecked();
    expect(pending).toHaveTextContent("Checking…");
    await user.click(pending);
    expect(onPodChange).toHaveBeenLastCalledWith(null);
  });

  it("changes nothing while a change is being saved, on any switch", async () => {
    const user = userEvent.setup();
    const onServersChange = vi.fn();
    const onPodChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({ busy: true, boundPodId: "pod-two", onServersChange, onPodChange })}
      />,
    );
    const panel = await openMenu(user);
    for (const row of within(panel).getAllByRole("switch")) {
      expectWaiting(row);
      await user.click(row);
    }
    expect(onServersChange).not.toHaveBeenCalled();
    expect(onPodChange).not.toHaveBeenCalled();
  });

  it("shows the failure alert only after a failed save", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ConnectorsMenu {...props()} />);
    await openMenu(user);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<ConnectorsMenu {...props({ failed: true })} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Not saved. Try again.");
  });

  it("renders no access group without a mode", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props()} />);
    const panel = await openMenu(user);
    expect(within(panel).queryByRole("radiogroup")).toBeNull();
  });

  it("offers the three modes, marks the current one and reports a change", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          mode: { value: "governed-assist", ceiling: "autonomous-delivery", onChange },
        })}
      />,
    );
    const panel = await openMenu(user);
    const group = within(panel).getByRole("radiogroup", { name: "Access" });
    const radios = within(group).getAllByRole("radio");
    expect(radios.map((radio) => radio.textContent)).toEqual([
      "Ask for approval",
      "Supervised workspace",
      "Full access",
    ]);
    expect(within(group).getByRole("radio", { name: "Ask for approval" })).toBeChecked();
    expect(within(group).getByRole("radio", { name: "Full access" })).not.toBeChecked();
    await user.click(within(group).getByRole("radio", { name: "Full access" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("autonomous-delivery");
  });

  it("disables modes above the ceiling and changes no mode while busy", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    const mode = { value: "supervised-coding", ceiling: "supervised-coding", onChange } as const;
    const { rerender } = render(<ConnectorsMenu {...props({ mode })} />);
    const panel = await openMenu(user);
    expect(within(panel).getByRole("radio", { name: "Full access" })).toBeDisabled();
    expect(within(panel).getByRole("radio", { name: "Supervised workspace" })).toBeEnabled();
    await user.click(within(panel).getByRole("radio", { name: "Full access" }));
    expect(onChange).not.toHaveBeenCalled();
    rerender(<ConnectorsMenu {...props({ mode, busy: true })} />);
    expect(within(panel).getByRole("radio", { name: "Full access" })).toBeDisabled();
    const ask = within(panel).getByRole("radio", { name: "Ask for approval" });
    expectWaiting(ask);
    await user.click(ask);
    expect(onChange).not.toHaveBeenCalled();
  });

  it("renders a Manage button per section only when its handler is given", async () => {
    const user = userEvent.setup();
    const onManageServers = vi.fn();
    const onManagePods = vi.fn();
    const { rerender } = render(<ConnectorsMenu {...props()} />);
    await openMenu(user);
    expect(screen.queryByRole("button", { name: /: Manage/ })).toBeNull();

    rerender(<ConnectorsMenu {...props({ onManageServers, onManagePods })} />);
    const servers = screen.getByRole("region", { name: "MCP servers" });
    const pods = screen.getByRole("region", { name: "Jira Pods" });
    await user.click(within(servers).getByRole("button", { name: "MCP servers: Manage" }));
    expect(onManageServers).toHaveBeenCalledOnce();
    expect(onManagePods).not.toHaveBeenCalled();
    await user.click(within(pods).getByRole("button", { name: "Jira Pods: Manage" }));
    expect(onManagePods).toHaveBeenCalledOnce();
  });

  it("shows a Manage button for one section only", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props({ onManagePods: vi.fn() })} />);
    await openMenu(user);
    expect(
      within(screen.getByRole("region", { name: "MCP servers" })).queryByRole("button", {
        name: "MCP servers: Manage",
      }),
    ).toBeNull();
    expect(
      within(screen.getByRole("region", { name: "Jira Pods" })).getByRole("button", {
        name: "Jira Pods: Manage",
      }),
    ).toBeVisible();
  });

  it("closes on Escape and returns focus to the trigger", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props()} />);
    const panel = await openMenu(user);
    within(panel).getAllByRole("switch")[0]?.focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("region", { name: "Connectors" })).toBeNull();
    expect(screen.getByRole("button", { name: /Connectors/ })).toHaveFocus();
  });

  it("closes on a pointer press outside and stays open for one inside", async () => {
    const user = userEvent.setup();
    render(
      <div>
        <button type="button">outside</button>
        <ConnectorsMenu {...props()} />
      </div>,
    );
    const panel = await openMenu(user);
    await user.click(within(panel).getAllByRole("switch")[0] as HTMLElement);
    expect(screen.getByRole("region", { name: "Connectors" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "outside" }));
    expect(screen.queryByRole("region", { name: "Connectors" })).toBeNull();
  });

  it("has no axe violations closed, open, with an access group and with a failure", async () => {
    const user = userEvent.setup();
    const mode = {
      value: "governed-assist",
      ceiling: "autonomous-delivery",
      onChange: vi.fn(),
    } as const;
    const { container, rerender } = render(<ConnectorsMenu {...props()} />);
    expect(await axe(container)).toHaveNoViolations();
    await openMenu(user);
    rerender(
      <ConnectorsMenu
        {...props({
          mode,
          failed: true,
          boundPodId: "pod-one",
          onManageServers: vi.fn(),
          onManagePods: vi.fn(),
        })}
      />,
    );
    expect(await axe(document.body)).toHaveNoViolations();
  });
});

describe("ConnectorsMenu Knowledge Pods", () => {
  const knowledge = (
    overrides: Partial<NonNullable<ConnectorsMenuProps["knowledge"]>> = {},
  ): NonNullable<ConnectorsMenuProps["knowledge"]> => ({
    pods: [
      { id: "capsule:specs", name: "Product specs", ready: true },
      { id: "capsule-set:all", name: "All requirements", ready: true },
      { id: "capsule:new", name: "New uploads", ready: false },
    ],
    selected: [],
    loading: false,
    failed: false,
    limit: 16,
    onToggle: vi.fn(),
    ...overrides,
  });

  it("switches several Pods on, counts them and keeps a not-ready Pod off", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const { container } = render(
      <ConnectorsMenu
        {...props({
          servers: [],
          knowledge: knowledge({ onToggle, selected: ["capsule:specs", "capsule-set:all"] }),
        })}
      />,
    );
    const panel = await openMenu(user, "Connectors: 2 selected");
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    expect(within(section).getByRole("switch", { name: /Product specs/ })).toBeChecked();
    expect(within(section).getByRole("switch", { name: /All requirements/ })).toBeChecked();
    const notReady = within(section).getByRole("switch", { name: /New uploads/ });
    expect(notReady).toBeDisabled();
    expect(notReady).toHaveTextContent("Not ready yet");
    expect(notReady).toHaveAccessibleDescription("The task reads only the Pods switched on here.");
    await user.click(within(section).getByRole("switch", { name: /Product specs/ }));
    expect(onToggle).toHaveBeenLastCalledWith("capsule:specs", false);
    expect(await axe(container)).toHaveNoViolations();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("disables only the unchecked switches at the limit and says how to free a place", async () => {
    const user = userEvent.setup();
    render(
      <ConnectorsMenu
        {...props({
          servers: [],
          knowledge: knowledge({ limit: 1, selected: ["capsule:specs"] }),
        })}
      />,
    );
    const panel = await openMenu(user, "Connectors: 1 selected");
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    const chosen = within(section).getByRole("switch", { name: /Product specs/ });
    expect(chosen).toBeChecked();
    expect(chosen).toBeEnabled();
    expect(within(section).getByRole("switch", { name: /All requirements/ })).toBeDisabled();
    expect(chosen).toHaveAccessibleDescription(
      "Limit: 1 Knowledge Pods per task. Switch one off to choose another.",
    );
  });

  it("shows a chosen Pod that is unavailable for now switched on, counted as selected, and free to switch off", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          servers: [],
          knowledge: knowledge({
            limit: 2,
            selected: ["capsule:specs"],
            held: ["capsule:new"],
            onToggle,
          }),
        })}
      />,
    );
    // The badge counts every chosen Pod, held ones included (#4698 review).
    const panel = await openMenu(user, "Connectors: 2 selected");
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    const held = within(section).getByRole("switch", { name: /New uploads/ });
    expect(held).toBeChecked();
    expect(held).toBeEnabled();
    // Two places are taken, so a third Pod waits until one is switched off.
    expect(within(section).getByRole("switch", { name: /All requirements/ })).toBeDisabled();
    await user.click(held);
    expect(onToggle).toHaveBeenCalledWith("capsule:new", false);
  });

  it("names a Pod whose policy keeps models from reading it", async () => {
    const user = userEvent.setup();
    const view = (failed: boolean): ReactNode => (
      <ConnectorsMenu
        {...props({
          servers: [],
          knowledge: knowledge({
            failed,
            pods: [
              {
                id: "capsule:sealed",
                name: "Sealed specs",
                ready: false,
                unavailable: "policy-denied",
              },
            ],
          }),
        })}
      />
    );
    const { rerender } = render(view(false));
    const panel = await openMenu(user);
    const sealed = within(panel).getByRole("switch", { name: /Sealed specs/ });
    expect(sealed).toBeDisabled();
    expect(sealed).toHaveTextContent("Its policy keeps models from reading it");
    // The rows of the last good read stay after a failed one; what they said then may be outdated.
    rerender(view(true));
    expect(sealed).toHaveTextContent(/^Sealed specs$/u);
  });

  it("says when there are no Pods, and disables every switch when the list failed", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ConnectorsMenu {...props({ knowledge: knowledge({ pods: [] }) })} />,
    );
    const panel = await openMenu(user);
    expect(within(panel).getByText("No Knowledge Pods yet")).toBeInTheDocument();
    rerender(<ConnectorsMenu {...props({ knowledge: knowledge({ failed: true }) })} />);
    const section = within(screen.getByRole("region", { name: "Connectors" })).getByRole("region", {
      name: "Knowledge Pods",
    });
    for (const row of within(section).getAllByRole("switch")) expect(row).toBeDisabled();
    // A partly failed list still names the failure, and never as a failed save.
    expect(within(section).getByText("Knowledge Pods could not be loaded.")).toBeInTheDocument();
    expect(within(section).queryByText("Not saved. Try again.")).toBeNull();
    rerender(<ConnectorsMenu {...props({ knowledge: knowledge({ pods: [], failed: true }) })} />);
    expect(within(section).getByText("Knowledge Pods could not be loaded.")).toBeInTheDocument();
    expect(within(section).queryByText("No Knowledge Pods yet")).toBeNull();
  });

  it("admits no new server from a list that could not be read, and says nothing about its health", async () => {
    const user = userEvent.setup();
    const onServersChange = vi.fn();
    const view = (overrides: Partial<ConnectorsMenuProps>): ReactNode => (
      <ConnectorsMenu {...props({ selectedServers: ["wiki"], onServersChange, ...overrides })} />
    );
    const { rerender } = render(view({ serversFailed: true, onRetryServers: vi.fn() }));
    const panel = await openMenu(user);
    const server = (name: string): HTMLElement =>
      within(panel).getByRole("switch", { name: new RegExp(`^${name}`, "u") });
    const tones = (): readonly (string | undefined)[] =>
      ["wiki", "build"].map(
        (name) => server(name).querySelector<HTMLElement>("[data-tone]")?.dataset["tone"],
      );
    expect(server("build")).toBeDisabled();
    expect(tones()).toEqual(["idle", "idle"]);
    expect(server("wiki")).toHaveTextContent(/^wiki$/u);
    await user.click(server("wiki"));
    expect(onServersChange).toHaveBeenCalledExactlyOnceWith([]);
    // Read again after the failure: a press waits, and keeps the focus.
    rerender(view({ loading: true, onRetryServers: vi.fn() }));
    expect(server("build")).toHaveAttribute("aria-disabled", "true");
    expect(tones()).toEqual(["idle", "idle"]);
    await user.click(server("build"));
    expect(onServersChange).toHaveBeenCalledOnce();
    rerender(view({}));
    await user.click(within(panel).getByRole("switch", { name: /^build/u }));
    expect(onServersChange).toHaveBeenLastCalledWith(["build", "wiki"]);
  });

  it("shows no green administration dot for a Jira Pod that is not ready", async () => {
    const user = userEvent.setup();
    render(
      <ConnectorsMenu
        {...props({
          servers: [],
          pods: [{ id: "pod-one", name: "Lab Jira", ready: false }],
          boundPodId: "pod-one",
          jiraAdministrationEnabled: false,
          onJiraAdministrationChange: vi.fn(),
        })}
      />,
    );
    const dots = (await openMenu(user)).querySelectorAll<HTMLElement>("[data-tone]");
    expect([...dots].map((dot) => dot.dataset["tone"])).toEqual(["attention", "attention"]);
  });

  it.each([
    ["is read again", { podsLoading: true }],
    ["could not be read", { podsFailed: true }],
  ] as const)("shows no Jira health while the Pod list %s", async (_when, list) => {
    const user = userEvent.setup();
    render(
      <ConnectorsMenu
        {...props({
          servers: [],
          boundPodId: "pod-one",
          jiraAdministrationEnabled: true,
          onJiraAdministrationChange: vi.fn(),
          ...list,
        })}
      />,
    );
    const panel = await openMenu(user);
    const dots = panel.querySelectorAll<HTMLElement>("[data-tone]");
    expect([...dots].map((dot) => dot.dataset["tone"])).toEqual(["idle", "idle", "idle"]);
  });

  it("says that a Pod needs attention only while its list could be read", async () => {
    const user = userEvent.setup();
    const { rerender } = render(<ConnectorsMenu {...props({ knowledge: knowledge() })} />);
    const panel = await openMenu(user);
    const rows = (): readonly HTMLElement[] => [
      within(panel).getByRole("switch", { name: /Staging Jira/u }),
      within(panel).getByRole("switch", { name: /New uploads/u }),
    ];
    const hinted = rows().map((row) => row.textContent);
    rerender(
      <ConnectorsMenu {...props({ podsFailed: true, knowledge: knowledge({ failed: true }) })} />,
    );
    expect(rows().map((row) => row.textContent)).toEqual(["Staging Jira", "New uploads"]);
    expect(hinted).not.toContain("Staging Jira");
    expect(hinted).not.toContain("New uploads");
  });

  // #4698: a chosen Pod stays chosen while its list cannot be read, shown and removable.
  it("shows a chosen Pod the failed list cannot name as unavailable and lets it be removed", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          knowledge: knowledge({ pods: [], failed: true, held: ["capsule:gone"], onToggle }),
        })}
      />,
    );
    const panel = await openMenu(user);
    const row = within(panel).getByRole("switch", { name: "Knowledge Pod unavailable" });
    expect(row).toBeChecked();
    expect(row).toBeEnabled();
    await user.click(row);
    expect(onToggle).toHaveBeenCalledWith("capsule:gone", false);
  });

  it("lets chosen Pods the list cannot name wait, focusable, while a change is saved", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const held = ["capsule:gone", "capsule:lost"];
    const view = (busy: boolean): ReactNode => (
      <ConnectorsMenu {...props({ busy, knowledge: knowledge({ pods: [], held, onToggle }) })} />
    );
    const { rerender } = render(view(true));
    const panel = await openMenu(user);
    const row = within(panel).getByRole("switch", { name: "Knowledge Pod unavailable 1" });
    const clear = within(panel).getByRole("button", { name: "Clear unavailable choices" });
    for (const control of [row, clear]) {
      expectWaiting(control);
      control.focus();
      await user.keyboard("[Enter]");
      expect(control).toHaveFocus();
    }
    expect(onToggle).not.toHaveBeenCalled();
    rerender(view(false));
    await user.click(clear);
    expect(onToggle.mock.calls).toEqual(held.map((id) => [id, false]));
  });

  it("says of every Pod that its list is being read", async () => {
    const user = userEvent.setup();
    render(
      <ConnectorsMenu
        {...props({
          knowledge: knowledge({
            loading: true,
            pods: [{ id: "capsule:x", name: "Denied", ready: false, unavailable: "policy-denied" }],
          }),
        })}
      />,
    );
    const row = within(await openMenu(user)).getByRole("switch", { name: /Denied/ });
    expect(row).toHaveTextContent("Checking…");
  });

  it("lets a held GitHub Pod be removed while its list failed, but takes no new pick", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          github: {
            pods: [{ id: "gh-other", name: "Other GitHub", ready: true }],
            boundPodId: "gh-gone",
            loading: false,
            failed: true,
            onChange,
          },
        })}
      />,
    );
    const panel = await openMenu(user);
    expect(within(panel).getByRole("switch", { name: "Other GitHub" })).toBeDisabled();
    const held = within(panel).getByRole("switch", { name: "GitHub Pod unavailable" });
    expect(held).toBeChecked();
    await user.click(held);
    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("renders no Knowledge section where the surface offers none", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props()} />);
    const panel = await openMenu(user);
    expect(within(panel).queryByRole("region", { name: "Knowledge Pods" })).toBeNull();
  });

  it.each(["de"] as const)("names the section and its help in %s", async (locale) => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
    const user = userEvent.setup();
    render(
      <I18nProvider>
        <ConnectorsMenu {...props({ knowledge: knowledge() })} />
      </I18nProvider>,
    );
    await user.click(screen.getByRole("button", { name: /Konnektoren/ }));
    expect(screen.getByRole("region", { name: "Knowledge Pods" })).toHaveTextContent(
      "Die Aufgabe liest nur die hier eingeschalteten Pods.",
    );
    expect(screen.getByRole("switch", { name: /New uploads/ })).toHaveTextContent(
      "Noch nicht bereit",
    );
  });
});

// #4698 review: one truthful state per provider while a list loads, fails or keeps old rows.
describe("ConnectorsMenu catalog states (#4698 review)", () => {
  const knowledgeMenu = (
    overrides: Partial<NonNullable<ConnectorsMenuProps["knowledge"]>> = {},
  ): NonNullable<ConnectorsMenuProps["knowledge"]> => ({
    pods: [{ id: "capsule:specs", name: "Product specs", ready: true }],
    selected: [],
    loading: false,
    failed: false,
    limit: 16,
    onToggle: vi.fn(),
    ...overrides,
  });

  it.each(["GitHub", "Knowledge"] as const)(
    "keeps focus on a %s switch through a refresh and blocks its activation until confirmed",
    async (provider) => {
      const user = userEvent.setup();
      const pick = vi.fn();
      const choices = (loading: boolean, failed = false): ConnectorsMenuProps =>
        props({
          github: {
            pods: [{ id: "github-pod", name: "App repo", ready: true }],
            boundPodId: undefined,
            loading,
            failed,
            onChange: pick,
            onRetry: vi.fn(),
          },
          knowledge: knowledgeMenu({ loading, failed, onToggle: pick, onRetry: vi.fn() }),
        });
      const { rerender } = render(<ConnectorsMenu {...choices(false)} />);
      const panel = await openMenu(user);
      const toggle = within(panel).getByRole("switch", {
        name: provider === "GitHub" ? /App repo/ : /Product specs/,
      });
      toggle.focus();
      rerender(<ConnectorsMenu {...choices(true)} />);
      expect(toggle).toHaveFocus();
      expect(toggle).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("[Space]");
      expect(pick).not.toHaveBeenCalled();
      rerender(<ConnectorsMenu {...choices(false)} />);
      expect(toggle).toHaveFocus();
      expect(toggle).not.toHaveAttribute("aria-disabled");
      await user.keyboard("[Space]");
      expect(pick).toHaveBeenCalledTimes(1);
      rerender(<ConnectorsMenu {...choices(true)} />);
      rerender(<ConnectorsMenu {...choices(false, true)} />);
      const section = within(panel).getByRole("region", { name: `${provider} Pods` });
      expect(within(section).getByRole("button", { name: /: Load again$/ })).toHaveFocus();
    },
  );

  it("moves focus to Manage when the last Knowledge row leaves after a reload", async () => {
    const user = userEvent.setup();
    const onManagePods = vi.fn();
    const { rerender } = render(
      <ConnectorsMenu {...props({ knowledge: knowledgeMenu(), onManagePods })} />,
    );
    const panel = await openMenu(user);
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    within(section).getByRole("switch", { name: "Product specs" }).focus();
    rerender(
      <ConnectorsMenu {...props({ knowledge: knowledgeMenu({ loading: true }), onManagePods })} />,
    );
    rerender(
      <ConnectorsMenu {...props({ knowledge: knowledgeMenu({ pods: [] }), onManagePods })} />,
    );
    expect(within(section).getByRole("button", { name: "Knowledge Pods: Manage" })).toHaveFocus();
  });

  it("names a failed GitHub read beside the rows it kept, offers a new read and blocks new picks", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const onChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          github: {
            pods: [
              { id: "gh-one", name: "Docs repo", ready: true },
              { id: "gh-two", name: "App repo", ready: true },
            ],
            boundPodId: "gh-one",
            loading: false,
            failed: true,
            onChange,
            onRetry,
          },
        })}
      />,
    );
    const panel = await openMenu(user);
    const section = within(panel).getByRole("region", { name: "GitHub Pods" });
    expect(within(section).getByRole("status")).toHaveTextContent(
      "GitHub Pods could not be loaded.",
    );
    expect(within(section).getByRole("switch", { name: /App repo/ })).toBeDisabled();
    const held = within(section).getByRole("switch", { name: /Docs repo/ });
    expect(held).toBeEnabled();
    await user.click(within(section).getByRole("button", { name: /: Load again$/ }));
    expect(onRetry).toHaveBeenCalledOnce();
    await user.click(held);
    expect(onChange).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("blocks a new Jira pick from a failed read while a held pick stays removable", async () => {
    const user = userEvent.setup();
    const onPodChange = vi.fn();
    const onRetryPods = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          pods: [
            { id: "pod-one", name: "Lab Jira", ready: true },
            { id: "pod-three", name: "Ops Jira", ready: true },
          ],
          boundPodId: "pod-one",
          podsFailed: true,
          onRetryPods,
          onPodChange,
        })}
      />,
    );
    const panel = await openMenu(user);
    const section = within(panel).getByRole("region", { name: "Jira Pods" });
    expect(within(section).getByRole("status")).toHaveTextContent("Jira Pods could not be loaded.");
    expect(within(section).getByRole("switch", { name: /Ops Jira/ })).toBeDisabled();
    await user.click(within(section).getByRole("switch", { name: /Lab Jira/ }));
    expect(onPodChange).toHaveBeenCalledExactlyOnceWith(null);
    await user.click(within(section).getByRole("button", { name: /: Load again$/ }));
    expect(onRetryPods).toHaveBeenCalledOnce();
  });

  it("allows only clearing a Jira pick while Retry still shows the last ready rows", async () => {
    const user = userEvent.setup();
    const onPodChange = vi.fn();
    const choices = {
      pods: [
        { id: "pod-one", name: "Lab Jira", ready: true },
        { id: "pod-three", name: "Ops Jira", ready: true },
      ],
      boundPodId: "pod-one",
      onPodChange,
    };
    const { rerender } = render(<ConnectorsMenu {...props({ ...choices, podsLoading: true })} />);
    const section = within(await openMenu(user)).getByRole("region", { name: "Jira Pods" });
    const newPick = within(section).getByRole("switch", { name: /Ops Jira/ });
    expectWaiting(newPick);
    await user.click(newPick);
    expect(onPodChange).not.toHaveBeenCalled();
    await user.click(within(section).getByRole("switch", { name: /Lab Jira/ }));
    expect(onPodChange).toHaveBeenCalledExactlyOnceWith(null);

    rerender(<ConnectorsMenu {...props(choices)} />);
    expect(newPick).not.toHaveAttribute("aria-disabled");
    await user.click(newPick);
    expect(onPodChange).toHaveBeenLastCalledWith("pod-three");
  });

  it("shows a held administration grant switched on while the list loads, and lets it be cleared", async () => {
    const user = userEvent.setup();
    const onJiraAdministrationChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          pods: [],
          boundPodId: "pod-one",
          loading: true,
          podsLoading: true,
          jiraAdministrationEnabled: true,
          onJiraAdministrationChange,
        })}
      />,
    );
    const panel = await openMenu(user);
    const grant = within(panel).getByRole("switch", { name: /Administer the Jira instance/ });
    expect(grant).toBeChecked();
    expect(grant).toBeEnabled();
    await user.click(grant);
    expect(onJiraAdministrationChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("keeps a pending Knowledge Pod's row when the list resolves it, and its focus when cleared", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    const { rerender } = render(
      <ConnectorsMenu
        {...props({
          servers: [],
          knowledge: knowledgeMenu({ pods: [], held: ["capsule:specs"], loading: true, onToggle }),
        })}
      />,
    );
    const panel = await openMenu(user);
    const pending = within(panel).getByRole("switch", { name: /Knowledge Pod unavailable/ });
    expect(pending).toHaveTextContent("Checking…");
    rerender(
      <ConnectorsMenu
        {...props({
          servers: [],
          knowledge: knowledgeMenu({ selected: ["capsule:specs"], onToggle }),
        })}
      />,
    );
    // The same element, now named: identity and focus survive the read.
    expect(within(panel).getByRole("switch", { name: /Product specs/ })).toBe(pending);
  });

  it("moves focus to the next control when a cleared unavailable row leaves, and clears several at once", async () => {
    const user = userEvent.setup();
    let held = ["capsule:gone-one", "capsule:gone-two"];
    const onToggle = vi.fn((key: string) => {
      held = held.filter((entry) => entry !== key);
    });
    const view = (): ReactNode => (
      <ConnectorsMenu {...props({ servers: [], knowledge: knowledgeMenu({ held, onToggle }) })} />
    );
    const { rerender } = render(view());
    const panel = await openMenu(user);
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    const first = within(section).getByRole("switch", { name: "Knowledge Pod unavailable 1" });
    first.focus();
    await user.keyboard(" ");
    rerender(view());
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    const remaining = within(section).getByRole("switch", { name: "Knowledge Pod unavailable" });
    expect(remaining).toHaveFocus();
    held = ["capsule:gone-one", "capsule:gone-two"];
    rerender(view());
    await user.click(within(section).getByRole("button", { name: "Clear unavailable choices" }));
    expect(onToggle).toHaveBeenCalledWith("capsule:gone-one", false);
    expect(onToggle).toHaveBeenCalledWith("capsule:gone-two", false);
  });
  // #4698 review: a parent may render the change frames later (it waits for its store); the
  // hand-off still happens on that render instead of a frame that came before it.
  // #4698 review: a row switched off that stays leaves the hand-off pending; focus the person puts
  // anywhere else, in another section or outside the menu, is never pulled back to it.
  it.each(["another section", "outside the menu"] as const)(
    "leaves focus the person moved to %s where it is after a row that stays",
    async (where) => {
      const user = userEvent.setup();
      let selected = ["capsule:specs"];
      const pods = [
        { id: "capsule:specs", name: "Product specs", ready: true },
        { id: "capsule:notes", name: "Notes", ready: true },
      ];
      const onToggle = vi.fn((key: string, on: boolean) => {
        selected = on ? [...selected, key] : selected.filter((entry) => entry !== key);
      });
      const view = (): ReactNode => (
        <>
          <ConnectorsMenu {...props({ knowledge: knowledgeMenu({ pods, selected, onToggle }) })} />
          <button type="button">Outside</button>
        </>
      );
      const { rerender } = render(view());
      const panel = await openMenu(user);
      const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
      const specs = within(section).getByRole("switch", { name: /Product specs/ });
      specs.focus();
      await user.keyboard(" ");
      expect(onToggle).toHaveBeenCalled();
      const elsewhere =
        where === "outside the menu"
          ? screen.getByRole("button", { name: "Outside" })
          : within(panel)
              .getAllByRole("switch")
              .find((control) => !section.contains(control));
      if (elsewhere === undefined) throw new Error("expected a control outside the section");
      elsewhere.focus();
      rerender(view());
      rerender(view());
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      expect(elsewhere).toHaveFocus();
      expect(within(section).getByRole("switch", { name: /Product specs/ })).not.toHaveFocus();
    },
  );

  it("shows only the Knowledge Pod picker when the mapped runtime offers it", async () => {
    const user = userEvent.setup();
    const onToggle = vi.fn();
    render(
      <ConnectorsMenu
        {...props({ knowledgeOnly: true, knowledge: knowledgeMenu({ onToggle }) })}
      />,
    );
    const panel = await openMenu(user);
    expect(within(panel).queryByRole("region", { name: "Jira Pods" })).toBeNull();
    expect(within(panel).queryByRole("region", { name: "GitHub Pods" })).toBeNull();
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    await user.click(within(section).getByRole("switch", { name: /Product specs/ }));
    expect(onToggle).toHaveBeenCalledExactlyOnceWith("capsule:specs", true);
  });

  // #4698 review: a runtime without Pod tools shows one line in place of every Pod list.
  it("says why no Pod is offered on a runtime that cannot serve Pods", async () => {
    const user = userEvent.setup();
    render(<ConnectorsMenu {...props({ podsUnsupported: true, pods: [] })} />);
    const panel = await openMenu(user);
    expect(within(panel).getByText("This coding runtime does not offer Pods.")).toBeInTheDocument();
    expect(within(panel).getByRole("region", { name: "Pods" })).toBeInTheDocument();
    expect(within(panel).queryByRole("region", { name: "Jira Pods" })).toBeNull();
    expect(within(panel).queryByRole("region", { name: "Knowledge Pods" })).toBeNull();
  });

  it("hands focus on when the cleared row leaves several frames after the switch", async () => {
    const user = userEvent.setup();
    let held = ["capsule:gone-one", "capsule:gone-two"];
    const onToggle = vi.fn((key: string) => {
      held = held.filter((entry) => entry !== key);
    });
    const view = (): ReactNode => (
      <ConnectorsMenu {...props({ servers: [], knowledge: knowledgeMenu({ held, onToggle }) })} />
    );
    const { rerender } = render(view());
    const panel = await openMenu(user);
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    within(section).getByRole("switch", { name: "Knowledge Pod unavailable 1" }).focus();
    await user.keyboard(" ");
    for (let frame = 0; frame < 3; frame += 1)
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    rerender(view());
    expect(
      within(section).getByRole("switch", { name: "Knowledge Pod unavailable" }),
    ).toHaveFocus();
  });
  it("moves focus off a row that a failed read leaves disabled, and never moves a focus the row did not hold", async () => {
    const user = userEvent.setup();
    let selected = ["capsule:specs"];
    const pods = [
      { id: "capsule:specs", name: "Product specs", ready: true },
      { id: "capsule:notes", name: "Notes", ready: true },
    ];
    const onToggle = vi.fn((key: string, on: boolean) => {
      selected = on ? [...selected, key] : selected.filter((entry) => entry !== key);
    });
    const view = (): ReactNode => (
      <ConnectorsMenu
        {...props({
          servers: [],
          knowledge: knowledgeMenu({ pods, selected, failed: true, onToggle, onRetry: vi.fn() }),
        })}
      />
    );
    const { rerender } = render(view());
    const panel = await openMenu(user);
    const section = within(panel).getByRole("region", { name: "Knowledge Pods" });
    const specs = within(section).getByRole("switch", { name: /Product specs/ });
    specs.focus();
    await user.keyboard(" ");
    rerender(view());
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(specs).toBeDisabled();
    expect(document.activeElement).not.toBe(specs);
    expect(section.contains(document.activeElement)).toBe(true);
    // A pointer that never focused the row: focus stays where it was.
    selected = ["capsule:specs"];
    rerender(view());
    const outside = screen.getByRole("button", { name: /Connectors/ });
    outside.focus();
    fireEvent.click(within(section).getByRole("switch", { name: /Product specs/ }));
    rerender(view());
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    expect(outside).toHaveFocus();
  });
  // #4698 lab audit: the Jira rows and the grant read the Jira list's own state only.
  it("keeps the Jira grant usable after a refused change and while only the MCP list fails", async () => {
    const user = userEvent.setup();
    const onJiraAdministrationChange = vi.fn();
    const menu = (overrides: Partial<ConnectorsMenuProps>): ReactNode => (
      <ConnectorsMenu
        {...props({ boundPodId: "pod-one", onJiraAdministrationChange, ...overrides })}
      />
    );
    // A refused change (failed) with a ready Pod: the grant can still be switched on.
    const { rerender } = render(menu({ failed: true, jiraAdministrationEnabled: false }));
    const panel = await openMenu(user);
    const grant = (): HTMLElement =>
      within(panel).getByRole("switch", { name: /Administer the Jira instance/ });
    expect(grant()).toBeEnabled();
    await user.click(grant());
    expect(onJiraAdministrationChange).toHaveBeenLastCalledWith(true);
    // The MCP list failed, the Jira list shows the Pod not ready: a saved grant stays stored,
    // revocable and says the Pod is not ready (#4698 review).
    rerender(
      menu({
        serversFailed: true,
        pods: [{ id: "pod-one", name: "Lab Jira", ready: false }],
        jiraAdministrationEnabled: true,
      }),
    );
    expect(grant()).toBeChecked();
    expect(grant()).toBeEnabled();
    expect(grant()).toHaveTextContent("The Jira Pod is not ready right now.");
    expect(within(panel).getByText("MCP servers could not be loaded.")).toBeInTheDocument();
    // A list that could not be read is no refused change: no save alert.
    expect(within(panel).queryByRole("alert")).toBeNull();
  });

  it("keeps the administration switch focusable while the Jira list is read again", async () => {
    const user = userEvent.setup();
    const onJiraAdministrationChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({ boundPodId: "pod-one", podsLoading: true, onJiraAdministrationChange })}
      />,
    );
    const grant = within(await openMenu(user)).getByRole("switch", {
      name: /Administer the Jira instance/,
    });
    expectWaiting(grant);
    grant.focus();
    await user.keyboard("[Space]");
    expect(grant).toHaveFocus();
    expect(onJiraAdministrationChange).not.toHaveBeenCalled();
  });

  it("lets a mapped server wait, focusable, while Settings are checked quietly", async () => {
    const user = userEvent.setup();
    const onServersChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          configuredMcpSelection: "explicit",
          selectedServers: [],
          mappedCatalogStatus: "checking",
          servers: [{ name: "wiki", state: "connected", mappedEligibility: "eligible" }],
          onServersChange,
        })}
      />,
    );
    const row = within(await openMenu(user)).getByRole("switch", { name: /wiki/ });
    expectWaiting(row);
    row.focus();
    await user.keyboard("[Space]");
    expect(row).toHaveFocus();
    expect(onServersChange).not.toHaveBeenCalled();
  });

  it("holds an off server while the list is read again, in an implicit selection too", async () => {
    const user = userEvent.setup();
    const onServersChange = vi.fn();
    render(
      <ConnectorsMenu
        {...props({
          selectedServers: [],
          mcpCatalogChecking: true,
          servers: [{ name: "wiki", state: "connected" }],
          onServersChange,
        })}
      />,
    );
    const row = within(await openMenu(user)).getByRole("switch", { name: /wiki/ });
    expectWaiting(row);
    row.focus();
    await user.keyboard("[Space]");
    expect(row).toHaveFocus();
    expect(onServersChange).not.toHaveBeenCalled();
  });

  it("shows Checking… on a held Jira row only while the Jira list loads", async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ConnectorsMenu {...props({ pods: [], boundPodId: "pod-one", loading: true })} />,
    );
    const panel = await openMenu(user);
    const row = within(panel).getByRole("switch", { name: /Current Pod unavailable/ });
    expect(row).not.toHaveTextContent("Checking…");
    rerender(
      <ConnectorsMenu
        {...props({ pods: [], boundPodId: "pod-one", loading: true, podsLoading: true })}
      />,
    );
    expect(row).toHaveTextContent("Checking…");
  });
});

// FU-1214-03.2, FU-1214-03.3: every provider's list says the same way that it is read, could not be
// read or is empty, and none of these changes takes the keyboard out of its section.
describe("ConnectorsMenu list states, one rule for every provider", () => {
  interface ListState {
    readonly loading?: boolean;
    readonly failed?: boolean;
    readonly rows?: boolean;
  }
  interface Handlers {
    readonly onRetry: () => void;
    readonly onPick: () => void;
    readonly onManage?: (() => void) | undefined;
    readonly busy?: boolean;
  }
  const READY = { id: "one", name: "First", ready: true };
  const section = (
    provider: string,
    { loading = false, failed = false, rows = false }: ListState,
    { onRetry, onPick, onManage, busy = false }: Handlers,
  ): ConnectorsMenuProps => {
    const list = { loading, failed, onRetry };
    const pods = rows ? [READY] : [];
    const base = props({
      servers: [],
      pods: [],
      busy,
      onManageServers: onManage,
      onManagePods: onManage,
    });
    if (provider === "MCP servers")
      return {
        ...base,
        servers: rows ? [{ name: "First", state: "connected" }] : [],
        selectedServers: [],
        loading,
        serversFailed: failed,
        onRetryServers: onRetry,
        onServersChange: onPick,
      };
    if (provider === "Jira Pods")
      return {
        ...base,
        pods,
        podsLoading: loading,
        podsFailed: failed,
        onRetryPods: onRetry,
        onPodChange: onPick,
      };
    if (provider === "GitHub Pods")
      return { ...base, github: { ...list, pods, boundPodId: undefined, onChange: onPick } };
    return { ...base, knowledge: { ...list, pods, selected: [], limit: 16, onToggle: onPick } };
  };
  const PROVIDERS = [
    ["MCP servers", "No MCP servers set up"],
    ["Jira Pods", "No Jira Pods yet"],
    ["GitHub Pods", "No GitHub Pods yet"],
    ["Knowledge Pods", "No Knowledge Pods yet"],
  ] as const;

  it.each(PROVIDERS)("%s: says that a first read runs, then what it found", async (name, empty) => {
    const user = userEvent.setup();
    const handlers = { onRetry: vi.fn(), onPick: vi.fn() };
    const { rerender } = render(<ConnectorsMenu {...section(name, { loading: true }, handlers)} />);
    const region = within(await openMenu(user)).getByRole("region", { name });
    const status = within(region).getByRole("status");
    expect(status).toHaveTextContent("Loading…");
    expect(within(region).queryByText(empty)).toBeNull();
    expect(await axe(document.body)).toHaveNoViolations();
    rerender(<ConnectorsMenu {...section(name, {}, handlers)} />);
    expect(status).toHaveTextContent(empty);
    rerender(<ConnectorsMenu {...section(name, { rows: true }, handlers)} />);
    // The same live line stays for the next change, without text and without taking a place.
    expect(within(region).getByRole("status")).toBe(status);
    expect(status).toBeEmptyDOMElement();
  });

  it.each(PROVIDERS)(
    "%s: keeps focus reachable when Retry leaves with the failure",
    async (name) => {
      const user = userEvent.setup();
      const onRetry = vi.fn();
      const onManage = vi.fn();
      const view = (state: ListState, manage?: () => void): ReactNode => (
        <ConnectorsMenu {...section(name, state, { onRetry, onPick: vi.fn(), onManage: manage })} />
      );
      const { rerender } = render(view({ failed: true }, onManage));
      const region = within(await openMenu(user)).getByRole("region", { name });
      within(region)
        .getByRole("button", { name: /: Load again$/ })
        .focus();
      await user.keyboard("[Enter]");
      expect(onRetry).toHaveBeenCalledOnce();
      // Retry stays in place, inert, while its read runs, and works again if that read fails too.
      const retry = within(region).getByRole("button", { name: `${name}: Load again` });
      rerender(view({ loading: true }, onManage));
      expect(retry).toHaveFocus();
      expect(retry).toHaveAttribute("aria-disabled", "true");
      expect(within(region).getByRole("status")).toHaveTextContent("Loading…");
      await user.keyboard("[Enter]");
      expect(onRetry).toHaveBeenCalledOnce();
      rerender(view({ failed: true }, onManage));
      expect(retry).toHaveFocus();
      expect(retry).not.toHaveAttribute("aria-disabled");
      rerender(view({ loading: true }, onManage));
      rerender(view({}, onManage));
      expect(retry).not.toBeInTheDocument();
      expect(within(region).getByRole("button", { name: `${name}: Manage` })).toHaveFocus();
      // A later read the person did not ask for brings no Retry back.
      rerender(view({ loading: true }, onManage));
      expect(within(region).queryByRole("button", { name: /: Load again$/ })).toBeNull();
      // Without any control left, the section itself holds the focus and names itself.
      rerender(view({ failed: true }));
      within(region)
        .getByRole("button", { name: /: Load again$/ })
        .focus();
      rerender(view({ loading: true }));
      rerender(view({}));
      expect(region).toHaveFocus();
      if (name === PROVIDERS[0][0]) {
        await user.tab({ shift: true });
        expect(screen.getByRole("button", { name: /^Connectors/ })).toHaveFocus();
      }
    },
  );

  it.each(PROVIDERS)("%s: says over the rows it kept that Retry reads again", async (name) => {
    const user = userEvent.setup();
    const handlers = { onRetry: vi.fn(), onPick: vi.fn() };
    const view = (state: ListState): ReactNode => (
      <ConnectorsMenu {...section(name, { rows: true, ...state }, handlers)} />
    );
    // A refresh nobody asked for stays quiet in this line: the rows say themselves that they wait.
    const { rerender } = render(view({ loading: true }));
    const region = within(await openMenu(user)).getByRole("region", { name });
    const status = within(region).getByRole("status");
    expect(status).toBeEmptyDOMElement();
    const row = within(region).getByRole("switch", { name: /First/u });
    expect(row).toHaveTextContent("Checking…");
    // The rows are busy, never what surrounds the status: a reader may hold back what is said there.
    expect(row).toHaveAttribute("aria-busy", "true");
    expect(status.closest("[aria-busy]")).toBeNull();
    rerender(view({ failed: true }));
    expect(status).not.toBeEmptyDOMElement();
    rerender(view({ loading: true }));
    expect(status).toHaveTextContent("Loading…");
  });

  it("finishes an MCP catalog retry while the runtime decision is still pending", async () => {
    const user = userEvent.setup();
    const onRetry = vi.fn();
    const view = (serversFailed: boolean, loading: boolean): ReactNode => (
      <ConnectorsMenu
        {...props({
          serversFailed,
          loading,
          serverSelectionPending: true,
          onRetryServers: onRetry,
        })}
      />
    );
    const { rerender } = render(view(true, false));
    const menu = await openMenu(user);
    const retry = within(menu).getByRole("button", { name: /MCP.*Load again/u });
    await user.click(retry);
    expect(onRetry).toHaveBeenCalledOnce();
    rerender(view(false, true));
    expect(retry).toHaveAttribute("aria-disabled", "true");
    rerender(view(false, false));
    expect(retry).not.toBeInTheDocument();
    expect(
      within(menu).getByText("Checking which MCP servers this runtime can use…"),
    ).toBeVisible();
  });

  it.each(PROVIDERS)("%s: keeps focus on the switch while its change is saved", async (name) => {
    const user = userEvent.setup();
    const onPick = vi.fn();
    const view = (busy: boolean): ReactNode => (
      <ConnectorsMenu
        {...section(name, { rows: true }, { onRetry: vi.fn(), onPick, onManage: vi.fn(), busy })}
      />
    );
    const { rerender } = render(view(false));
    const region = within(await openMenu(user)).getByRole("region", { name });
    const row = within(region).getByRole("switch", { name: /First/ });
    row.focus();
    await user.keyboard("[Space]");
    expect(onPick).toHaveBeenCalledOnce();
    rerender(view(true));
    expect(row).toHaveFocus();
    expectWaiting(row);
    // A run may hold its connectors for hours: such a row waits, but nothing in it is being read.
    expect(row).not.toHaveAttribute("aria-busy");
    await user.keyboard("[Space]");
    expect(onPick).toHaveBeenCalledOnce();
    rerender(view(false));
    expect(row).toHaveFocus();
    expect(row).not.toHaveAttribute("aria-disabled");
  });

  it.each(PROVIDERS)("%s: hands focus on when a new read drops the focused row", async (name) => {
    const user = userEvent.setup();
    const handlers = { onRetry: vi.fn(), onPick: vi.fn() };
    const { rerender } = render(<ConnectorsMenu {...section(name, { rows: true }, handlers)} />);
    const region = within(await openMenu(user)).getByRole("region", { name });
    within(region).getByRole("switch", { name: /First/ }).focus();
    rerender(<ConnectorsMenu {...section(name, {}, handlers)} />);
    expect(region).toHaveFocus();
  });

  it("never pulls focus back once the person dropped it", async () => {
    const user = userEvent.setup();
    const handlers = { onRetry: vi.fn(), onPick: vi.fn(), onManage: vi.fn() };
    const { rerender } = render(
      <ConnectorsMenu {...section("Jira Pods", { rows: true }, handlers)} />,
    );
    const region = within(await openMenu(user)).getByRole("region", { name: "Jira Pods" });
    const row = within(region).getByRole("switch", { name: /First/ });
    row.focus();
    row.blur();
    rerender(<ConnectorsMenu {...section("Jira Pods", {}, handlers)} />);
    expect(document.body).toHaveFocus();
  });
});

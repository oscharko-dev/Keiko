// Issue #2245 — the top-level connector management surface: lists connectors, adds one (write-only
// token flow), verifies, manages (scope + sync), and deletes with confirmation. Whole-panel axe
// runs in light AND dark.

import * as diagnostics from "@/lib/client-diagnostics";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import podRowStyles from "@/app/local-knowledge/pod-row.module.css";
import { AtlassianConnectorsPanel } from "./AtlassianConnectorsPanel";
import {
  ATLASSIAN_CONNECTORS_CHANGED_EVENT,
  type AtlassianConnectorMetadata,
  type AtlassianConnectorsClient,
} from "@/lib/atlassian-connectors-api";

const DOCS: AtlassianConnectorMetadata = {
  schemaVersion: "1",
  authRef: "atlassian-cred:AAAAAAAAAAAAAAAAAAAAAA",
  provider: "confluence",
  displayName: "Docs",
  baseUrl: "https://x.atlassian.net",
  authScheme: "basic-api-token",
  createdAt: 1_700_000_000_000,
};

const NEWONE: AtlassianConnectorMetadata = {
  ...DOCS,
  authRef: "atlassian-cred:BBBBBBBBBBBBBBBBBBBBBB",
  displayName: "Ops",
};

function makeClient(overrides: Partial<AtlassianConnectorsClient> = {}): AtlassianConnectorsClient {
  return {
    listConnectors: vi.fn(async () => [DOCS]),
    createConnector: vi.fn(async () => NEWONE),
    updateConnector: vi.fn(async () => DOCS),
    deleteConnector: vi.fn(async () => ({ ok: true as const })),
    verifyConnector: vi.fn(async () => ({ authRef: DOCS.authRef, status: "ok" as const })),
    startSync: vi.fn(async () => ({ job: { jobId: "j", status: "pending" } as never })),
    getSyncJob: vi.fn(async () => ({ job: { jobId: "j", status: "pending" } as never })),
    cancelSyncJob: vi.fn(async () => ({ job: { jobId: "j", status: "cancelled" } as never })),
    listActivity: vi.fn(async () => []),
    listApprovals: vi.fn(async () => []),
    getApproval: vi.fn(async () => ({}) as never),
    approveAction: vi.fn(async () => ({ disposition: "review-required" as const })),
    rejectAction: vi.fn(async () => ({
      approvalId: "x",
      disposition: "review-required" as const,
      outcome: "cancelled" as const,
    })),
    ...overrides,
  };
}

describe("AtlassianConnectorsPanel", () => {
  it.each([false, true])(
    "suppresses empty claims after a failed fetch (Jira Live: %s)",
    async (jiraLive) => {
      const client = makeClient({
        listConnectors: vi
          .fn()
          .mockRejectedValueOnce(new Error("network error"))
          .mockResolvedValue([]),
      });
      render(<AtlassianConnectorsPanel client={client} jiraLive={jiraLive} />);
      const section = screen.getByRole("region", {
        name: jiraLive ? "Jira Live Pods" : "Connectors",
      });
      expect(await screen.findByRole("alert")).toBeInTheDocument();
      expect(section.querySelector(".acx-empty")).toBeNull();
      act(() => window.dispatchEvent(new Event(ATLASSIAN_CONNECTORS_CHANGED_EVENT)));
      await waitFor(() => expect(section.querySelector(".acx-empty")).toBeInTheDocument());
      expect(screen.queryByRole("alert")).toBeNull();
    },
  );

  it("keeps Retry and the focus in the overview's Jira group until the list was read", async () => {
    const answers: ((read: Promise<readonly AtlassianConnectorMetadata[]>) => void)[] = [];
    const listConnectors = vi.fn(
      () =>
        new Promise<readonly AtlassianConnectorMetadata[]>((resolve) => {
          answers.push(resolve);
        }),
    );
    const settle = async (read: Promise<readonly AtlassianConnectorMetadata[]>): Promise<void> => {
      await act(async () => {
        answers.at(-1)?.(read);
        await read.catch(() => undefined);
      });
    };
    const lost = (): Promise<never> => Promise.reject(new Error("Synthetic listing failure"));
    const user = userEvent.setup();
    render(
      <AtlassianConnectorsPanel
        client={makeClient({ listConnectors })}
        jiraLive
        createRequest={0}
      />,
    );
    expect(screen.queryByRole("region", { name: "Jira" })).toBeNull();
    await settle(lost());
    expect(await screen.findByRole("alert")).toHaveTextContent("Jira Pods could not be loaded.");
    const retry = screen.getByRole("button", { name: "Retry" });
    retry.focus();
    await user.keyboard("[Enter]");
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.keyboard("[Enter]");
    expect(listConnectors).toHaveBeenCalledTimes(2);
    await settle(lost());
    expect(await screen.findByRole("alert")).toBeVisible();
    await waitFor(() => {
      expect(retry).toHaveFocus();
    });
    await user.keyboard("[Enter]");
    await settle(Promise.resolve([]));
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    const group = screen.getByRole("region", { name: "Jira" });
    expect(group).toHaveFocus();
    expect(group).toHaveTextContent("No Jira Pods yet.");
  });
  it("leaves a failed read for Retry when focus returns as the alert appears", async () => {
    const client = makeClient({
      listConnectors: vi.fn().mockRejectedValue(new Error("Synthetic listing failure")),
    });
    // The observer runs right after the commit that shows the alert, before passive effects do.
    const focusOnAlert = new MutationObserver(() => {
      if (screen.queryByRole("alert") === null) return;
      focusOnAlert.disconnect();
      window.dispatchEvent(new Event("focus"));
    });
    focusOnAlert.observe(document.body, { childList: true, subtree: true });
    render(<AtlassianConnectorsPanel client={client} />);
    const alert = await screen.findByRole("alert");
    expect(client.listConnectors).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toBe(alert);
  });
  it.each([
    [true, "Jira Pods could not be loaded."],
    [false, "Connectors could not be loaded."],
  ])(
    "says what did not load and offers to load it again (Jira Live: %s, #4905)",
    async (jiraLive, sentence) => {
      const diagnostic = vi.spyOn(diagnostics, "reportClientDiagnostic");
      const client = makeClient({
        listConnectors: vi
          .fn()
          .mockRejectedValueOnce(new Error("network error"))
          .mockResolvedValue([]),
      });
      render(<AtlassianConnectorsPanel client={client} jiraLive={jiraLive} />);
      expect(await screen.findByRole("alert")).toHaveTextContent(sentence);
      expect(diagnostic).toHaveBeenCalledWith(sentence, expect.objectContaining({ kind: "other" }));
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      expect(client.listConnectors).toHaveBeenCalledTimes(1);
      expect(screen.getByRole("alert")).toHaveTextContent(sentence);
      await userEvent.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(client.listConnectors).toHaveBeenCalledTimes(2);
      diagnostic.mockRestore();
    },
  );

  it("keeps cached connectors visible when a reload fails", async () => {
    const client = makeClient({
      listConnectors: vi
        .fn()
        .mockResolvedValueOnce([DOCS])
        .mockRejectedValue(new Error("network error")),
    });
    render(<AtlassianConnectorsPanel client={client} />);
    expect(await screen.findByText("Docs")).toBeInTheDocument();
    act(() => window.dispatchEvent(new Event(ATLASSIAN_CONNECTORS_CHANGED_EVENT)));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByText("Docs")).toBeInTheDocument();
  });

  it("lists configured connectors with provider, label, and base URL", async () => {
    render(<AtlassianConnectorsPanel client={makeClient()} pollIntervalMs={100000} />);
    const card = await screen.findByTestId("acx-connector");
    await waitFor(() => {
      expect(card).toHaveTextContent("Docs");
      expect(card).toHaveTextContent("Confluence");
      expect(card).toHaveTextContent("https://x.atlassian.net");
    });
  });

  it("adds a connector and shows it in the list", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<AtlassianConnectorsPanel client={client} pollIntervalMs={100000} />);
    await screen.findByTestId("acx-connector");
    await user.click(screen.getByRole("button", { name: "Add connector" }));
    await user.type(screen.getByLabelText("Name", { exact: true }), "Ops");
    await user.type(screen.getByLabelText("Address"), "https://x.atlassian.net");
    await user.type(screen.getByLabelText("Account email"), "me@example.com");
    await user.type(screen.getByLabelText("Access token"), "tok");
    await user.click(screen.getByRole("button", { name: "Save connector" }));
    expect(await screen.findByText("Ops")).toBeInTheDocument();
  });
  it("retains a newly created connector when an earlier list response arrives late", async () => {
    let finish: ((value: readonly AtlassianConnectorMetadata[]) => void) | undefined;
    const client = makeClient({
      listConnectors: vi.fn(
        () =>
          new Promise<readonly AtlassianConnectorMetadata[]>((resolve) => {
            finish ??= resolve;
          }),
      ),
    });
    const user = userEvent.setup();
    render(<AtlassianConnectorsPanel client={client} />);
    await user.click(screen.getByRole("button", { name: "Add connector" }));
    await user.type(screen.getByLabelText("Name", { exact: true }), "Ops");
    await user.type(screen.getByLabelText("Address"), "https://x.atlassian.net");
    await user.type(screen.getByLabelText("Account email"), "me@example.com");
    await user.type(screen.getByLabelText("Access token"), "synthetic-pat");
    await user.click(screen.getByRole("button", { name: "Save connector" }));
    expect(await screen.findByText("Ops")).toBeVisible();
    await act(async () => {
      finish?.([]);
    });
    expect(screen.getByText("Ops")).toBeVisible();
  });
  it("reads the list again when a connector is added while the list could not be read", async () => {
    let finish!: (connectors: readonly AtlassianConnectorMetadata[]) => void;
    const listConnectors = vi
      .fn()
      .mockRejectedValueOnce(new Error("Synthetic listing failure"))
      .mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
    const user = userEvent.setup();
    render(<AtlassianConnectorsPanel client={makeClient({ listConnectors })} />);
    await screen.findByRole("alert");
    await user.click(screen.getByRole("button", { name: "Add connector" }));
    await user.type(screen.getByLabelText("Name", { exact: true }), "Ops");
    await user.type(screen.getByLabelText("Address"), "https://x.atlassian.net");
    await user.type(screen.getByLabelText("Account email"), "me@example.com");
    await user.type(screen.getByLabelText("Access token"), "synthetic-pat");
    await user.click(screen.getByRole("button", { name: "Save connector" }));
    // The new one shows at once; that the others are still being read is said, not passed over.
    expect(await screen.findByText("Ops")).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toHaveAttribute("aria-disabled", "true");
    await act(async () => finish([NEWONE, DOCS]));
    expect(screen.getByText("Docs")).toBeVisible();
    expect(screen.getByText("Ops")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("ignores the failure of an earlier read once a newer one answered", async () => {
    let lose!: (reason: Error) => void;
    const listConnectors = vi
      .fn()
      .mockReturnValueOnce(
        new Promise<never>((_resolve, reject) => {
          lose = reject;
        }),
      )
      .mockResolvedValue([DOCS]);
    render(<AtlassianConnectorsPanel client={makeClient({ listConnectors })} />);
    act(() => window.dispatchEvent(new Event(ATLASSIAN_CONNECTORS_CHANGED_EVENT)));
    expect(await screen.findByText("Docs")).toBeVisible();
    // A list that shows a connector never says beside it that there is none.
    expect(screen.queryByText(/^No connectors yet/u)).toBeNull();
    await act(async () => lose(new Error("Synthetic late failure")));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [false, "Connectors could not be loaded"],
    [true, "Jira Pods could not be loaded."],
  ] as const)("names what could not be read (Jira Live: %s)", async (jiraLive, sentence) => {
    const listConnectors = vi.fn().mockRejectedValue(new Error("Synthetic listing failure"));
    render(
      <AtlassianConnectorsPanel client={makeClient({ listConnectors })} jiraLive={jiraLive} />,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(sentence);
  });

  it("observes credential changes through an authoritative GET", async () => {
    const client = makeClient({
      listConnectors: vi.fn().mockResolvedValueOnce([DOCS]).mockResolvedValue([]),
    });
    render(<AtlassianConnectorsPanel client={client} />);
    expect(await screen.findByText("Docs")).toBeVisible();
    act(() => {
      window.dispatchEvent(new Event(ATLASSIAN_CONNECTORS_CHANGED_EVENT));
    });
    await waitFor(() => expect(screen.queryByText("Docs")).toBeNull());
    expect(client.listConnectors).toHaveBeenCalledTimes(2);
    expect(client.deleteConnector).not.toHaveBeenCalled();
  });

  it("verifies a connector inline and reveals the sync surface on manage", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<AtlassianConnectorsPanel client={client} pollIntervalMs={100000} />);
    await screen.findByTestId("acx-connector");
    await user.click(screen.getByRole("button", { name: "Verify connection" }));
    await waitFor(() => expect(vi.mocked(client.verifyConnector)).toHaveBeenCalled());
    await waitFor(() => {
      expect(screen.getByTestId("acx-verify-status")).toHaveAttribute("data-status", "ok");
    });
    await user.click(screen.getByRole("button", { name: "Manage" }));
    expect(screen.getByTestId("acx-sync")).toBeInTheDocument();
  });

  it("deletes a connector after confirmation", async () => {
    const user = userEvent.setup();
    const client = makeClient();
    render(<AtlassianConnectorsPanel client={client} pollIntervalMs={100000} />);
    await screen.findByTestId("acx-connector");
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete connector" }));
    await waitFor(() =>
      expect(vi.mocked(client.deleteConnector)).toHaveBeenCalledWith(DOCS.authRef),
    );
    await waitFor(() => expect(screen.queryByText("Docs")).toBeNull());
  });

  it("has no axe violations across the loaded panel (light and dark)", async () => {
    for (const theme of ["light", "dark"] as const) {
      document.documentElement.setAttribute("data-theme", theme);
      const { container, unmount } = render(
        <AtlassianConnectorsPanel client={makeClient()} pollIntervalMs={100000} />,
      );
      await screen.findByTestId("acx-connector");
      expect(await axe(container)).toHaveNoViolations();
      unmount();
    }
    document.documentElement.removeAttribute("data-theme");
  });
});

const LIVE: AtlassianConnectorMetadata = {
  ...DOCS,
  provider: "jira",
  deployment: "data-center",
  authScheme: "bearer-pat",
  generation: 1,
  displayName: "Live Jira",
  livePod: {
    kind: "jira-live",
    podId: "pod-one",
    authenticationGeneration: 1,
    verificationRevision: 1,
    verificationStatus: "ok",
    verificationInProgress: false,
    capabilities: ["live-read"],
  },
};

it("keeps the Jira overview heading and list out of the standalone connector stack", async () => {
  render(
    <AtlassianConnectorsPanel
      client={makeClient({ listConnectors: vi.fn(async () => [LIVE]) })}
      jiraLive
      createRequest={0}
    />,
  );
  const row = await screen.findByTestId("acx-connector");
  const heading = screen.getByRole("heading", { name: "Jira" });
  expect(heading.nextElementSibling).toBe(row.parentElement);
  expect(heading.parentElement).not.toHaveClass("acx-section");
});

it("shows only owned Live Pods in the Hub without sync or legacy approvals", async () => {
  const user = userEvent.setup();
  const client = makeClient({ listConnectors: vi.fn(async () => [DOCS, LIVE]) });
  const { container } = render(<AtlassianConnectorsPanel client={client} jiraLive />);
  const card = await screen.findByTestId("acx-connector");
  await waitFor(() => {
    expect(card).toHaveTextContent("Live Jira");
  });
  // A verified Live Pod is "Connected": it is read live, never "Ready" after an indexing run.
  expect(within(card).getByTestId("acx-pod-state")).toHaveTextContent("Connected");
  await waitFor(() => {
    expect(card).not.toHaveTextContent("Ready");
    expect(card).not.toHaveTextContent(LIVE.baseUrl);
  });
  // One quiet next step on the row; placing on the canvas moved into the menu.
  const useInChat = within(card).getByRole("button", { name: "Use in chat: Live Jira" });
  expect(useInChat).toBeVisible();
  // The quiet next step is the shared secondary button of every pod row, never the primary one.
  expect(useInChat).toHaveClass(podRowStyles.cmpNext ?? "cmpNext");
  expect(useInChat).toHaveAttribute("data-variant", "default");
  expect(within(card).getByRole("button", { name: "Delete Live Jira" })).toBeEnabled();
  const jiraLogo = within(card).getByRole("img", { name: "Jira" });
  expect(jiraLogo).toHaveAttribute("src", "/assets/brands/jira.svg?v=ad20a139");
  expect(jiraLogo).toHaveAttribute("width", "15");
  expect(jiraLogo).toHaveAttribute("height", "15");
  expect(jiraLogo.parentElement).toHaveClass("lk-capsule-icon");
  expect(within(card).getByText("Live Jira")).toHaveClass("lk-capsule-name");
  expect(jiraLogo.closest("button")).toHaveAttribute("draggable", "true");
  expect(jiraLogo.closest("button")).toHaveAccessibleName(
    "Drag Jira Pod Live Jira to the workspace",
  );
  const workspace = document.createElement("main");
  workspace.className = "workspace";
  document.body.appendChild(workspace);
  const elementFromPoint = document.elementFromPoint;
  document.elementFromPoint = vi.fn(() => workspace);
  const onDrop = vi.fn();
  window.addEventListener("keiko:local-knowledge-connector-drop", onDrop);
  try {
    const handle = within(card).getByRole("button", {
      name: "Drag Jira Pod Live Jira to the workspace",
    });
    fireEvent.pointerDown(handle, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.pointerMove(window, { clientX: 80, clientY: 90 });
    fireEvent.pointerUp(window, { clientX: 120, clientY: 140 });
    expect(onDrop).toHaveBeenCalledTimes(1);
    expect(onDrop.mock.calls[0]?.[0].detail).toEqual({
      payload: { kind: "jira-live", id: "pod-one", label: "Live Jira" },
      clientX: 120,
      clientY: 140,
      dragged: true,
    });
  } finally {
    window.removeEventListener("keiko:local-knowledge-connector-drop", onDrop);
    document.elementFromPoint = elementFromPoint;
    workspace.remove();
  }
  expect(screen.queryByText("Docs")).toBeNull();
  expect(screen.queryByRole("button", { name: /manage/i })).toBeNull();
  expect(client.listApprovals).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Create Jira Pod" })).toBeVisible();
  await user.click(screen.getByRole("button", { name: "More actions: Live Jira" }));
  await user.click(screen.getByRole("menuitem", { name: "Verify connection" }));
  await waitFor(() => expect(client.listConnectors).toHaveBeenCalledTimes(2));
  expect(await axe(container)).toHaveNoViolations();
});

it("renders the live Jira Pods as one Knowledge Pods page section", async () => {
  render(
    <AtlassianConnectorsPanel
      jiraLive
      client={makeClient({ listConnectors: vi.fn(async () => []) })}
      pollIntervalMs={100000}
    />,
  );
  await screen.findByText("No Jira Pods yet.");
  // A page section heading like the pod list's, without a nested "Connectors" heading.
  const heading = screen.getByRole("heading", { level: 2, name: "Jira Live Pods" });
  const create = screen.getByRole("button", { name: "Create Jira Pod" });
  expect(heading).toBeVisible();
  expect(heading).toHaveClass("lk-title");
  expect(heading.closest("section")).toHaveClass("acx-section");
  expect(create).toHaveAttribute("data-variant", "primary");
  expect(create).toHaveAttribute("data-size", "md");
  expect(create.parentElement).toBe(heading.parentElement);
  expect(
    create.compareDocumentPosition(screen.getByText("No Jira Pods yet.")) &
      Node.DOCUMENT_POSITION_FOLLOWING,
  ).not.toBe(0);
  expect(screen.queryByRole("heading", { name: "Connectors" })).toBeNull();
  expect(screen.getByRole("region", { name: "Jira Live Pods" })).toBeVisible();
  expect(screen.getByTestId("acx-panel")).toHaveProperty(
    "className",
    expect.stringMatching(/cmpEmbedded/),
  );
});

it("describes an empty live Jira Hub without offering a connector sync", async () => {
  render(
    <AtlassianConnectorsPanel
      jiraLive
      client={makeClient({ listConnectors: vi.fn(async () => []) })}
      pollIntervalMs={100000}
    />,
  );
  expect(await screen.findByText("No Jira Pods yet.")).toBeVisible();
  expect(screen.queryByText(/sync Confluence spaces/u)).toBeNull();
});

import { Profiler, type ReactNode } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import {
  defaultAtlassianConnectorsClient,
  type AtlassianConnectorMetadata,
  type AtlassianConnectorsClient,
} from "@/lib/atlassian-connectors-api";
import { AtlassianConnectorsPanel } from "./AtlassianConnectorsPanel";
import { ApiError } from "@/lib/api";
import { I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { ConnectorCard } from "./ConnectorCard";
import { VerifyAnnouncement, type LivePodState } from "./LivePodCard";
import * as diagnostics from "@/lib/client-diagnostics";
import { expectDiagnosticWireAccepted } from "@/test-utils/diagnostic-wire";

const LIVE: AtlassianConnectorMetadata = {
  schemaVersion: "1",
  authRef: "atlassian-cred:AAAAAAAAAAAAAAAAAAAAAA",
  provider: "jira",
  deployment: "data-center",
  authScheme: "bearer-pat",
  generation: 1,
  displayName: "Lab Jira",
  baseUrl: "https://jira.example.invalid",
  createdAt: 1000,
  livePod: {
    kind: "jira-live",
    podId: "11111111-1111-4111-8111-111111111111",
    authenticationGeneration: 1,
    verificationRevision: 1,
    verificationInProgress: false,
    verificationStatus: "ok",
    capabilities: ["live-read", "live-write"],
  },
};
function client(overrides: Partial<AtlassianConnectorsClient> = {}): AtlassianConnectorsClient {
  return {
    ...defaultAtlassianConnectorsClient,
    listConnectors: vi.fn(async () => [LIVE]),
    updateConnector: vi.fn(async () => LIVE),
    verifyConnector: vi.fn(async () => ({ authRef: LIVE.authRef, status: "ok" as const })),
    deleteConnector: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  };
}
function rotatedWith(
  status: "unverified" | "ok" | "auth-failed" | "tls-failed",
): AtlassianConnectorMetadata {
  if (LIVE.deployment !== "data-center" || LIVE.livePod === undefined)
    throw new Error("Invalid fixture");
  return {
    ...LIVE,
    generation: 2,
    livePod: {
      ...LIVE.livePod,
      authenticationGeneration: 2,
      verificationRevision: 2,
      verificationStatus: status,
    },
  };
}
function rotated(): AtlassianConnectorMetadata {
  return rotatedWith("unverified");
}
async function podAction(name: string, menu = "More actions: Lab Jira"): Promise<void> {
  await userEvent.click(await screen.findByRole("button", { name: menu }));
  await userEvent.click(screen.getByRole("menuitem", { name }));
}
describe("Jira Pod lifecycle in the existing Hub", () => {
  it.each([
    { capabilities: ["live-read"] as const },
    { capabilities: ["live-read", "live-write"] as const },
  ])(
    "shows a ready Pod as name, address and one chip without explanatory text ($capabilities)",
    async ({ capabilities }) => {
      if (LIVE.deployment !== "data-center" || LIVE.livePod === undefined)
        throw new TypeError("Missing Live Pod fixture");
      const connector = { ...LIVE, livePod: { ...LIVE.livePod, capabilities } };
      render(
        <ConnectorCard
          connector={connector}
          client={client()}
          onDeleted={vi.fn()}
          onUpdated={vi.fn()}
        />,
      );
      const card = await screen.findByTestId("acx-connector");
      expect(within(card).getByTestId("acx-pod-state")).toHaveTextContent("Ready");
      await waitFor(() => {
        expect(card).toHaveTextContent("Lab Jirahttps://jira.example.invalidReady");
        expect(card).not.toHaveTextContent(/consent|Connection verified|Added|Health/u);
      });
      expect(within(card).getByTestId("acx-verify-status")).toBeEmptyDOMElement();
      expect(within(card).getByRole("button", { name: "Add to workspace" })).toHaveAttribute(
        "data-variant",
        "primary",
      );
    },
  );
  it("keeps secondary actions in one keyboard-operable menu", async () => {
    const user = userEvent.setup();
    const { container } = render(<AtlassianConnectorsPanel client={client()} jiraLive />);
    const trigger = await screen.findByRole("button", { name: "More actions: Lab Jira" });
    expect(screen.queryByRole("button", { name: "Rename Pod" })).toBeNull();
    trigger.focus();
    await user.keyboard("{Enter}");
    const menu = screen.getByRole("menu", { name: "More actions: Lab Jira" });
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Verify connection",
      "Refresh status",
      "Rename Pod",
      "Replace token",
      "Remove Pod",
      "Place on canvas",
    ]);
    expect(within(menu).getByRole("menuitem", { name: "Verify connection" })).toHaveFocus();
    await user.keyboard("{ArrowUp}");
    expect(within(menu).getByRole("menuitem", { name: "Place on canvas" })).toHaveFocus();
    expect(await axe(container)).toHaveNoViolations();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });
  it("puts the repair action first when a Pod still needs verification", async () => {
    render(
      <ConnectorCard
        connector={rotated()}
        client={client()}
        onDeleted={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    const card = await screen.findByTestId("acx-connector");
    expect(within(card).getByTestId("acx-pod-state")).toHaveTextContent("Not verified yet");
    expect(within(card).getByRole("button", { name: "Verify connection" })).toHaveAttribute(
      "data-variant",
      "primary",
    );
    expect(within(card).getByRole("button", { name: "Add to workspace" })).toHaveAttribute(
      "data-variant",
      "ghost",
    );
    await userEvent.click(within(card).getByRole("button", { name: "More actions: Lab Jira" }));
    expect(screen.queryByRole("menuitem", { name: "Verify connection" })).toBeNull();
  });
  it("tells the person where compatibility facts are missing and that re-verifying obtains them (#4353)", async () => {
    if (LIVE.deployment !== "data-center" || LIVE.livePod === undefined)
      throw new TypeError("Missing Live Pod fixture");
    const legacy = {
      ...LIVE,
      livePod: { ...LIVE.livePod, compatibilityFacts: "missing" as const },
    };
    const { unmount } = render(
      <ConnectorCard
        connector={legacy}
        client={client()}
        onDeleted={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    const notice = await screen.findByTestId("acx-compatibility-missing");
    expect(notice).toHaveAttribute("data-tone", "hint");
    await waitFor(() =>
      expect(notice).toHaveTextContent(
        "Verify the connection again to obtain them; no permission is added.",
      ),
    );
    unmount();
    render(
      <ConnectorCard connector={LIVE} client={client()} onDeleted={vi.fn()} onUpdated={vi.fn()} />,
    );
    await screen.findByTestId("acx-connector");
    expect(screen.queryByTestId("acx-compatibility-missing")).toBeNull();
  });
  it("names a failed verification in the chip with one remediation line", async () => {
    if (LIVE.deployment !== "data-center" || LIVE.livePod === undefined)
      throw new TypeError("Missing Live Pod fixture");
    const failed = {
      ...LIVE,
      livePod: { ...LIVE.livePod, verificationStatus: "auth-failed" as const },
    };
    render(
      <ConnectorCard
        connector={failed}
        client={client()}
        onDeleted={vi.fn()}
        onUpdated={vi.fn()}
      />,
    );
    const card = await screen.findByTestId("acx-connector");
    expect(within(card).getByTestId("acx-pod-state")).toHaveTextContent("Renew access");
    await waitFor(() =>
      expect(card).toHaveTextContent(
        "The token was rejected. It may have expired or been revoked. Create a new token in Jira, replace it here, then verify again.",
      ),
    );
    expect(within(card).getByTestId("acx-verify-status")).toBeEmptyDOMElement();
  });
  it.each([
    { status: "unverified" as const, label: "Not verified yet", repair: "Verify connection" },
    { status: "auth-failed" as const, label: "Renew access", repair: "Replace token" },
    { status: "forbidden" as const, label: "Renew access", repair: "Replace token" },
  ])(
    "keeps $label and its repair action visible in the embedded overview",
    async ({ status, label, repair }) => {
      if (LIVE.deployment !== "data-center" || LIVE.livePod === undefined)
        throw new TypeError("Missing Live Pod fixture");
      const connector = { ...LIVE, livePod: { ...LIVE.livePod, verificationStatus: status } };
      render(
        <AtlassianConnectorsPanel
          client={client({ listConnectors: vi.fn(async () => [connector]) })}
          jiraLive
        />,
      );
      const card = await screen.findByTestId("acx-connector");
      expect(within(card).getByTestId("acx-pod-state")).toHaveTextContent(label);
      await waitFor(() => {
        expect(card).not.toHaveTextContent(connector.baseUrl);
      });
      // The repair is the row's one next step; Use in chat waits until the Pod is connected.
      expect(within(card).getByRole("button", { name: `${repair}: Lab Jira` })).toBeVisible();
      expect(within(card).queryByRole("button", { name: /Use in chat/u })).toBeNull();
      expect(within(card).getByRole("button", { name: "Delete Lab Jira" })).toBeVisible();
    },
  );
  it("opens the token form as the one next step when the token no longer works", async () => {
    if (LIVE.deployment !== "data-center" || LIVE.livePod === undefined)
      throw new TypeError("Missing Live Pod fixture");
    const rejected = {
      ...LIVE,
      livePod: { ...LIVE.livePod, verificationStatus: "auth-failed" as const },
    };
    render(
      <AtlassianConnectorsPanel
        client={client({ listConnectors: vi.fn(async () => [rejected]) })}
        jiraLive
      />,
    );
    const card = await screen.findByTestId("acx-connector");
    await userEvent.click(within(card).getByRole("button", { name: "Replace token: Lab Jira" }));
    expect(screen.getByRole("form", { name: /token/iu })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: /Cancel|Keep/u }));
    await userEvent.click(within(card).getByRole("button", { name: "More actions: Lab Jira" }));
    expect(screen.getByRole("menuitem", { name: "Verify connection" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Replace token" })).toBeNull();
  });
  it("exposes Live actions without Data indexing, sync, export or invented storage state", async () => {
    render(<AtlassianConnectorsPanel client={client()} jiraLive />);
    const card = await screen.findByTestId("acx-connector");
    expect(within(card).getByRole("button", { name: "Use in chat: Lab Jira" })).toBeVisible();
    await userEvent.click(within(card).getByRole("button", { name: "More actions: Lab Jira" }));
    expect(screen.getByRole("menuitem", { name: "Rename Pod" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Place on canvas" })).toBeVisible();
    expect(
      within(card).queryByRole("button", { name: /\b(?:index|reindex|sync|export|capsule)\b/iu }),
    ).not.toBeInTheDocument();
    expect(card).not.toHaveTextContent(/\b(?:storage|indexed|vectors?|chunks?|capsules?)\b/iu);
  });
  it("uses the canonical Pod card as the sole verification owner after Jira creation", async () => {
    const api = client({
      listConnectors: vi.fn().mockResolvedValueOnce([]).mockResolvedValue([LIVE]),
      createConnector: vi.fn(async () => LIVE),
    });
    const user = userEvent.setup();
    render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await user.click(screen.getByRole("button", { name: "Create Jira Pod" }));
    await user.type(screen.getByLabelText("Name", { exact: true }), "Lab Jira");
    await user.type(screen.getByLabelText("Address"), "https://jira.example.invalid");
    await user.type(screen.getByLabelText("Access token"), "synthetic-pat");
    await user.click(screen.getByRole("button", { name: "Create Jira Pod" }));
    expect(await screen.findByTestId("acx-connector")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "More actions: Lab Jira" }));
    expect(screen.getAllByRole("menuitem", { name: "Verify connection" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Verify connection" })).toBeNull();
  });
  it("renames through the generation-bound credential API and retains the Pod identity", async () => {
    const api = client({
      updateConnector: vi.fn(async () => ({ ...LIVE, displayName: "Renamed Jira" })),
    });
    render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await podAction("Rename Pod");
    const name = screen.getByLabelText("Name", { exact: true });
    await userEvent.clear(name);
    await userEvent.type(name, "Renamed Jira");
    await userEvent.click(screen.getByRole("button", { name: "Save name" }));
    expect(await screen.findByText("Renamed Jira")).toBeVisible();
    expect(api.updateConnector).toHaveBeenCalledExactlyOnceWith(LIVE.authRef, {
      expectedGeneration: 1,
      displayName: "Renamed Jira",
    });
    // A rename leaves the verification intact, so nothing is verified afterwards (#4353).
    expect(api.verifyConnector).not.toHaveBeenCalled();
    expect(screen.getByTestId("acx-connector")).toHaveAttribute("data-auth-ref", LIVE.authRef);
    expect(screen.queryByRole("button", { name: "Manage" })).toBeNull();
  });
  it("clears a replacement PAT at dispatch and prevents duplicates while the replacement is saved", async () => {
    let finish: ((value: AtlassianConnectorMetadata) => void) | undefined;
    const api = client({
      updateConnector: vi.fn(
        () =>
          new Promise<AtlassianConnectorMetadata>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const { container } = render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await podAction("Replace token");
    expect(screen.getByLabelText("New access token")).toHaveAccessibleDescription(
      /The Pod and its Chat connections stay/u,
    );
    const tokenField = screen.getByLabelText("New access token");
    fireEvent.submit(screen.getByRole("form", { name: "Replace Jira token" }));
    expect(tokenField).toHaveAccessibleDescription("Paste the access token.");
    await userEvent.type(tokenField, "synthetic-replacement-pat");
    expect(tokenField).toHaveAccessibleDescription(/The Pod and its Chat connections stay/u);
    expect(tokenField).toHaveAttribute("aria-invalid", "false");
    const form = screen.getByRole("form", { name: "Replace Jira token" });
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(api.updateConnector).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("New access token")).toHaveValue("");
    expect(container.innerHTML).not.toContain("synthetic-replacement-pat");
    await act(async () => {
      finish?.(rotatedWith("ok"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("acx-verify-status")).toHaveTextContent("Connection verified"),
    );
    expect(api.verifyConnector).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("New access token")).toBeNull();
    expect(api.updateConnector).toHaveBeenCalledWith(LIVE.authRef, {
      expectedGeneration: 1,
      apiToken: "synthetic-replacement-pat",
    });
  });
  async function submitReplacement(api: AtlassianConnectorsClient): Promise<void> {
    render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await podAction("Replace token");
    await userEvent.type(screen.getByLabelText("New access token"), "synthetic-replacement-pat");
    await userEvent.click(screen.getByRole("button", { name: "Save token" }));
  }
  it("shows only Verifying while the server stores and verifies a replaced token, then the state it reports (#4353)", async () => {
    let finish: ((value: AtlassianConnectorMetadata) => void) | undefined;
    const api = client({
      updateConnector: vi.fn(
        () =>
          new Promise<AtlassianConnectorMetadata>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    await submitReplacement(api);
    // One request stores and verifies: the chip and the button say the same single state, and the
    // person is never shown "Not verified yet" or a second "Saving changes…" beside it.
    await waitFor(() =>
      expect(screen.getByTestId("acx-pod-state")).toHaveTextContent("Verifying…"),
    );
    expect(screen.getByRole("button", { name: "Verifying…" })).toBeDisabled();
    expect(screen.queryByText("Saving changes…")).toBeNull();
    expect(screen.queryByText("Verify the connection before using this Pod.")).toBeNull();
    await act(async () => {
      finish?.(rotatedWith("ok"));
    });
    await waitFor(() =>
      expect(screen.getByTestId("acx-verify-status")).toHaveTextContent("Connection verified"),
    );
    expect(screen.queryByText("Verify the connection before using this Pod.")).toBeNull();
    // The server's answer is the state: no second call follows the replacement.
    expect(api.updateConnector).toHaveBeenCalledOnce();
    expect(api.verifyConnector).not.toHaveBeenCalled();
  });
  it("leaves a Pod whose replaced token failed verification plainly failed with its repair action (#4353)", async () => {
    const api = client({ updateConnector: vi.fn(async () => rotatedWith("auth-failed")) });
    await submitReplacement(api);
    const card = await screen.findByTestId("acx-connector");
    expect(await within(card).findByText("Renew access")).toBeVisible();
    await waitFor(() => expect(card).toHaveTextContent("The token was rejected."));
    expect(within(card).getByRole("button", { name: "Replace token: Lab Jira" })).toBeVisible();
    expect(api.verifyConnector).not.toHaveBeenCalled();
  });
  it.each(["ok", "auth-failed"] as const)(
    "does not call a Pod last seen as %s verified when a proxy answered the check (#4905)",
    async (before) => {
      const api = client({
        listConnectors: vi.fn(async () => [rotatedWith(before)]),
        verifyConnector: vi.fn(async () => ({
          authRef: LIVE.authRef,
          status: "auth-unverified" as const,
        })),
      });
      render(<AtlassianConnectorsPanel client={api} jiraLive />);
      await podAction("Verify connection");
      const status = await screen.findByTestId("acx-verify-status");
      await waitFor(() => {
        expect(status).toHaveAttribute("data-status", "auth-unverified");
        expect(status).not.toHaveTextContent("Connection verified");
      });
    },
  );
  it("keeps a ready Pod ready when Jira was busy, and says the check did not happen", async () => {
    const api = client({
      verifyConnector: vi.fn(async () => ({ authRef: LIVE.authRef, status: "busy" as const })),
    });
    render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await podAction("Verify connection");
    const status = await screen.findByTestId("acx-verify-status");
    await waitFor(() => expect(status).toHaveAttribute("data-status", "busy"));
    const card = screen.getByTestId("acx-connector");
    expect(within(card).getByTestId("acx-pod-state")).toHaveTextContent("Connected");
    expect(card.querySelector('[data-tone="warn"][aria-hidden="true"]')).toHaveTextContent(
      /the connection was not checked/iu,
    );
    expect(within(card).queryByRole("button", { name: "Verify connection: Lab Jira" })).toBeNull();
  });
  it("shows what a later refresh found instead of the older busy answer", async () => {
    const api = client({
      listConnectors: vi
        .fn()
        .mockResolvedValueOnce([LIVE])
        .mockResolvedValueOnce([LIVE])
        .mockResolvedValue([
          {
            ...LIVE,
            livePod: {
              ...LIVE.livePod,
              verificationRevision: 2,
              verificationStatus: "auth-failed",
            },
          } as typeof LIVE,
        ]),
      verifyConnector: vi.fn(async () => ({ authRef: LIVE.authRef, status: "busy" as const })),
    });
    render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await podAction("Verify connection");
    const status = await screen.findByTestId("acx-verify-status");
    await waitFor(() => expect(status).toHaveAttribute("data-status", "busy"));
    await podAction("Refresh status");
    await waitFor(() => expect(screen.queryByText(/the connection was not checked/iu)).toBeNull());
    expect(screen.getByRole("button", { name: "Replace token: Lab Jira" })).toBeVisible();
  });
  it("shows a Pod the server left unverified as not verified with its repair action (#4353)", async () => {
    const api = client({ updateConnector: vi.fn(async () => rotated()) });
    await submitReplacement(api);
    const card = await screen.findByTestId("acx-connector");
    expect(await within(card).findByText("Not verified yet")).toBeVisible();
    expect(within(card).getByRole("button", { name: "Verify connection: Lab Jira" })).toBeVisible();
    expect(api.verifyConnector).not.toHaveBeenCalled();
  });
  it("announces only the current state, never the previous result beside a running check (#4353)", () => {
    const commits: string[] = [];
    let kind: LivePodState["kind"] = "verifying";
    const root = document.createElement("div");
    // The profiler reports every commit of the subtree, also those caused by the announcement's own
    // state, after the DOM changed: it sees exactly what each render showed.
    const view = (state: LivePodState): ReactNode => (
      <Profiler
        id="announcement"
        onRender={() => {
          commits.push(`${kind}:${root.querySelector("output")?.textContent ?? ""}`);
        }}
      >
        <VerifyAnnouncement state={state} />
      </Profiler>
    );
    const { rerender } = render(view({ kind: "verifying" }), { container: root });
    for (const state of [
      { kind: "failed", status: "auth-failed" },
      { kind: "verifying" },
      { kind: "ready" },
    ] as const) {
      kind = state.kind;
      rerender(view(state));
    }
    expect(commits.some((commit) => commit.startsWith("failed:Authentication failed"))).toBe(true);
    expect(
      commits.filter((commit) => commit.startsWith("verifying:") && commit !== "verifying:"),
    ).toEqual([]);
  });
  it.each([
    {
      locale: "en" as const,
      menu: "More actions: Lab Jira",
      sentence:
        "Until it verifies, this Pod stays saved but cannot be used; you can also remove it.",
    },
    {
      locale: "de" as const,
      menu: "Weitere Aktionen: Lab Jira",
      sentence:
        "Bis zur erfolgreichen Prüfung bleibt der Pod gespeichert, ist aber nicht nutzbar; du kannst ihn auch entfernen.",
    },
  ])(
    "tells a Pod that failed on the certificate what that means and the way out, in one sentence, in $locale (#4353)",
    async ({ locale, menu, sentence }) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      window.localStorage.setItem("keiko.locale", locale);
      const failed = rotatedWith("tls-failed");
      const { container, unmount } = render(
        <I18nProvider>
          <AtlassianConnectorsPanel
            client={client({ listConnectors: vi.fn(async () => [failed]) })}
            jiraLive
          />
        </I18nProvider>,
      );
      try {
        const card = await screen.findByTestId("acx-connector");
        // The entry stays, with its repair action. The remedy already says to verify again, so the
        // way out adds only what the state means and the removal; it never suggests turning
        // verification off and never repeats the instruction.
        await waitFor(() => expect(card).toHaveTextContent(sentence));
        expect(sentence).not.toMatch(/turn|off|disable|abschalt|deaktivier/iu);
        expect(card.textContent?.match(/verifiziere erneut|verify again/giu) ?? []).toHaveLength(1);
        expect(within(card).getByTestId("acx-pod-state")).toBeVisible();
        expect(within(card).getByTestId("acx-verify-status")).toBeEmptyDOMElement();
        await userEvent.click(await screen.findByRole("button", { name: menu }));
        expect(screen.getAllByRole("menuitem").length).toBeGreaterThanOrEqual(2);
        expect(await axe(container)).toHaveNoViolations();
      } finally {
        unmount();
        window.localStorage.removeItem("keiko.locale");
        document.documentElement.lang = "en";
      }
    },
  );
  it("does not restore readiness from a late verification reply after token rotation", async () => {
    let finish: ((value: { authRef: string; status: "ok" }) => void) | undefined;
    const api = client({
      verifyConnector: vi.fn(
        () =>
          new Promise<{ authRef: string; status: "ok" }>((resolve) => {
            finish = resolve;
          }),
      ),
    });
    const onUpdated = vi.fn();
    const { rerender } = render(
      <ConnectorCard connector={LIVE} client={api} onDeleted={vi.fn()} onUpdated={onUpdated} />,
    );
    await podAction("Verify connection");
    rerender(
      <ConnectorCard
        connector={rotated()}
        client={api}
        onDeleted={vi.fn()}
        onUpdated={onUpdated}
      />,
    );
    await act(async () => {
      finish?.({ authRef: LIVE.authRef, status: "ok" });
    });
    expect(screen.queryByText("Connection verified")).toBeNull();
    expect(onUpdated).not.toHaveBeenCalled();
  });
  it("requires state refresh after an uncertain replacement without displaying reflected secrets or replaying the write", async () => {
    const diagnostic = vi.spyOn(diagnostics, "reportClientDiagnostic");
    const failure = new ApiError("INTERNAL", "synthetic-replacement-pat", 500);
    failure.correlationId = "jira-rotation-request-1";
    const api = client({
      listConnectors: vi.fn().mockResolvedValueOnce([LIVE]).mockResolvedValue([rotated()]),
      updateConnector: vi.fn(async () => {
        throw failure;
      }),
    });
    const { container } = render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await podAction("Replace token");
    await userEvent.type(screen.getByLabelText("New access token"), "synthetic-replacement-pat");
    await userEvent.click(screen.getByRole("button", { name: "Save token" }));
    const failureNotice = await screen.findByRole("alert");
    expect(failureNotice).toHaveTextContent("could not be confirmed");
    expect(failureNotice.closest("[data-tone]")).toHaveAttribute("data-tone", "danger");
    expect(diagnostic).toHaveBeenCalledWith(
      "Connector operation failed.",
      expect.objectContaining({
        correlationId: failure.correlationId,
        kind: "other",
      }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(failure.message);
    await expectDiagnosticWireAccepted(
      diagnostic.mock.calls.map(([message, meta]) => ({ message, meta })),
    );
    expect(container.innerHTML).not.toContain("synthetic-replacement-pat");
    expect(screen.queryByText("Connection verified")).toBeNull();
    expect(screen.getByRole("button", { name: "Save token" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("form", { name: "Replace Jira token" }));
    expect(api.updateConnector).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByRole("button", { name: "Refresh status" }));
    expect(await screen.findByText("Verify the connection before using this Pod.")).toBeVisible();
    expect(screen.queryByLabelText("New access token")).toBeNull();
    expect(api.updateConnector).toHaveBeenCalledOnce();
  });
  it("supports keyboard name editing and clears a replacement token when cancelled", async () => {
    const api = client();
    const user = userEvent.setup();
    const { container } = render(<AtlassianConnectorsPanel client={api} jiraLive />);
    (await screen.findByRole("button", { name: "More actions: Lab Jira" })).focus();
    await user.keyboard("{Enter}{ArrowDown}{ArrowDown}{Enter}");
    expect(screen.getByLabelText("Name", { exact: true })).toHaveFocus();
    expect(await axe(container)).toHaveNoViolations();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await podAction("Replace token");
    expect(screen.getByLabelText("New access token")).toHaveFocus();
    await user.type(screen.getByLabelText("New access token"), "synthetic-cancelled-pat");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(container.innerHTML).not.toContain("synthetic-cancelled-pat");
    await podAction("Replace token");
    expect(screen.getByLabelText("New access token")).toHaveValue("");
    expect(api.updateConnector).not.toHaveBeenCalled();
  });
  it("explains removal of all Chat bindings, focuses the safe choice and requires confirmation", async () => {
    const api = client();
    const { container } = render(<AtlassianConnectorsPanel client={api} jiraLive />);
    await podAction("Remove Pod");
    const confirm = screen.getByRole("alertdialog");
    expect(confirm).toHaveTextContent("Connected Chats are disconnected");
    expect(within(confirm).getByRole("button", { name: "Keep Pod" })).toHaveFocus();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(within(confirm).getByRole("button", { name: "Remove Pod" }));
    await waitFor(() => expect(screen.queryByText("Lab Jira")).toBeNull());
    expect(api.deleteConnector).toHaveBeenCalledExactlyOnceWith(LIVE.authRef);
  });
  it("explains token rotation and removal in German with labelled keyboard controls", async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    window.localStorage.setItem("keiko.locale", "de");
    const { container, unmount } = render(
      <I18nProvider>
        <AtlassianConnectorsPanel client={client()} jiraLive />
      </I18nProvider>,
    );
    try {
      await podAction("Token ersetzen", "Weitere Aktionen: Lab Jira");
      expect(screen.getByLabelText("Neues Zugriffstoken")).toHaveFocus();
      expect(screen.getByText(/Tokenwechsel stoppt den aktuellen Zugriff/u)).toBeVisible();
      expect(await axe(container)).toHaveNoViolations();
      await userEvent.click(screen.getByRole("button", { name: "Abbrechen" }));
      await podAction("Pod entfernen", "Weitere Aktionen: Lab Jira");
      expect(screen.getByRole("alertdialog")).toHaveTextContent("Verbundene Chats werden getrennt");
      expect(screen.getByRole("button", { name: "Pod behalten" })).toHaveFocus();
    } finally {
      unmount();
      window.localStorage.removeItem("keiko.locale");
      document.documentElement.lang = "en";
    }
  });
});

"use client";

import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
// Issue #2245 (Epic #2238, ADR-0128) — the Atlassian connector management surface.
//
// Top-level composition: lists configured connectors (provider, label, base URL, added-at, health
// from the last verify), hosts the add-connector flow (write-only token + inline verify), exposes
// per-connector scope selection and sync, and renders the write-action approval surface. The API
// client is injectable (`client` prop) so tests substitute a mock; production binds the real
// same-origin BFF client.

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import {
  ATLASSIAN_CONNECTORS_CHANGED_EVENT,
  defaultAtlassianConnectorsClient,
  type AtlassianConnectorMetadata,
  type AtlassianConnectorsClient,
} from "@/lib/atlassian-connectors-api";
import { PodGroupHeading } from "@/app/local-knowledge/pod-row";
import { AddConnectorForm } from "./AddConnectorForm";
import { ConnectDialog } from "./ConnectDialog";
import { JiraMark } from "@/app/local-knowledge/pod-icon";
import { ConnectorApprovalsPanel } from "./ConnectorApprovalsPanel";
import { ConnectorCard } from "./ConnectorCard";
import styles from "./connectors.module.css";

export interface AtlassianConnectorsPanelProps {
  readonly client?: AtlassianConnectorsClient;
  readonly pollIntervalMs?: number;
  readonly jiraLive?: boolean;
  /**
   * Set by the Knowledge Pods overview, which owns the one Create pod menu: each change opens the
   * add flow. The section then shows as the overview's Jira group, only while it has a pod.
   */
  readonly createRequest?: number;
  /** Told how many Jira pods the overview group shows, so the overview knows it is not empty. */
  readonly onPodCount?: (count: number) => void;
}

interface ConnectorsController {
  readonly reload: () => void;
  readonly connectors: readonly AtlassianConnectorMetadata[];
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly onCreated: (metadata: AtlassianConnectorMetadata) => void;
  readonly onDeleted: (authRef: string) => void;
}

interface ConnectorListState {
  readonly connectors: readonly AtlassianConnectorMetadata[];
  readonly loading: boolean;
  readonly error?: string;
}
function useCredentialChanges(reload: () => void): void {
  useEffect(() => {
    window.addEventListener(ATLASSIAN_CONNECTORS_CHANGED_EVENT, reload);
    window.addEventListener("focus", reload);
    return (): void => {
      window.removeEventListener(ATLASSIAN_CONNECTORS_CHANGED_EVENT, reload);
      window.removeEventListener("focus", reload);
    };
  }, [reload]);
}
function useConnectors(client: AtlassianConnectorsClient): ConnectorsController {
  const t = useTranslate();
  const fallback = t("atlassianConnectors.retry");
  const requestRevision = useRef(0);
  const [view, setView] = useState<ConnectorListState>({ connectors: [], loading: true });
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    const request = ++requestRevision.current;
    const current = (): boolean => active && request === requestRevision.current;
    setView((old) => ({ connectors: old.connectors, loading: true }));
    client
      .listConnectors()
      .then((connectors) => {
        if (current()) setView({ connectors, loading: false });
      })
      .catch(() => {
        if (current()) setView((old) => ({ ...old, loading: false, error: fallback }));
      });
    return (): void => {
      active = false;
    };
  }, [client, revision, fallback]);
  return {
    ...view,
    error: view.error,
    onCreated: (metadata): void => {
      requestRevision.current += 1;
      setView((old) => ({
        connectors: [metadata, ...old.connectors.filter((c) => c.authRef !== metadata.authRef)],
        loading: false,
      }));
    },
    onDeleted: (authRef): void => {
      requestRevision.current += 1;
      setView((old) => ({
        connectors: old.connectors.filter((c) => c.authRef !== authRef),
        loading: false,
      }));
    },
    reload: (): void => {
      requestRevision.current += 1;
      setRevision((value) => value + 1);
    },
  };
}
function ConnectorList({
  connectors,
  client,
  ctrl,
  pollIntervalMs,
  embedded,
}: {
  readonly connectors: readonly AtlassianConnectorMetadata[];
  readonly client: AtlassianConnectorsClient;
  readonly ctrl: ConnectorsController;
  readonly pollIntervalMs: number | undefined;
  readonly embedded: boolean;
}): ReactNode {
  return (
    <ul className={`acx-list ${styles.cmpPodList}`}>
      {connectors.map((connector) => (
        <ConnectorCard
          key={connector.authRef}
          connector={connector}
          client={client}
          onDeleted={ctrl.onDeleted}
          onUpdated={ctrl.onCreated}
          embedded={embedded}
          {...(pollIntervalMs === undefined ? {} : { pollIntervalMs })}
        />
      ))}
    </ul>
  );
}

function AddConnectorButton({
  jiraLive,
  setAdding,
}: {
  readonly jiraLive: boolean;
  readonly setAdding: (adding: boolean) => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <button
      type="button"
      className={
        jiraLive
          ? `lk-btn lk-btn-primary lk-btn-lg ${styles.cmpCreatePodButton}`
          : "lk-btn lk-btn-primary"
      }
      onClick={() => setAdding(true)}
    >
      {t(jiraLive ? "atlassianConnectors.live.add" : "atlassianConnectors.add.open")}
    </button>
  );
}

function AddConnectorAction({
  client,
  ctrl,
  jiraLive,
  adding,
  setAdding,
}: {
  readonly client: AtlassianConnectorsClient;
  readonly ctrl: ConnectorsController;
  readonly jiraLive: boolean;
  readonly adding: boolean;
  readonly setAdding: (adding: boolean) => void;
}): ReactNode {
  const t = useTranslate();
  if (adding) {
    const close = (): void => {
      setAdding(false);
      ctrl.reload();
    };
    const form = (
      <AddConnectorForm
        client={client}
        onCreated={ctrl.onCreated}
        jiraLive={jiraLive}
        onClose={close}
      />
    );
    if (!jiraLive) return form;
    return (
      <ConnectDialog
        mark={<JiraMark size={18} />}
        title={t("atlassianConnectors.connect.title")}
        onClose={close}
      >
        {form}
      </ConnectDialog>
    );
  }
  if (jiraLive) return null;
  return (
    <div className="acx-actions">
      <AddConnectorButton jiraLive={false} setAdding={setAdding} />
    </div>
  );
}

function ConnectorsHeading({
  jiraLive,
  hub,
  headingId,
  adding,
  setAdding,
}: {
  readonly jiraLive: boolean;
  readonly hub: boolean;
  readonly headingId: string;
  readonly adding: boolean;
  readonly setAdding: (adding: boolean) => void;
}): ReactNode {
  const t = useTranslate();
  if (hub)
    return (
      <PodGroupHeading id={headingId}>
        {/* i18n-exempt: Jira is a product trademark. */ "Jira"}
      </PodGroupHeading>
    );
  if (!jiraLive)
    return (
      <h2 className="acx-section-title" id={headingId}>
        {t("atlassianConnectors.section.connectors")}
      </h2>
    );
  return (
    <header className={`lk-header ${styles.cmpEmbeddedToolbar}`}>
      <h2 className={`lk-title ${styles.cmpPodTitle}`} id={headingId}>
        {t("atlassianConnectors.live.title")}
      </h2>
      {adding ? null : <AddConnectorButton jiraLive setAdding={setAdding} />}
    </header>
  );
}

function ConnectorsFeedback({
  state,
  empty,
  jiraLive,
  hub,
}: {
  readonly state: Pick<ConnectorsController, "error" | "loading">;
  readonly empty: boolean;
  readonly jiraLive: boolean;
  readonly hub: boolean;
}): ReactNode {
  const t = useTranslate();
  // In the overview an empty or loading group is simply not there; a failure still speaks.
  if (hub)
    return state.error === undefined ? null : (
      <p className="acx-error" role="alert">
        {state.error}
      </p>
    );
  return (
    <>
      {state.error !== undefined ? (
        <p className="acx-error" role="alert">
          {state.error}
        </p>
      ) : null}
      {state.loading ? <p className="acx-muted">{t("atlassianConnectors.loading")}</p> : null}
      {!state.loading && state.error === undefined && empty ? (
        <p className={`acx-empty ${styles.cmpPodEmpty}`}>
          {t(jiraLive ? "atlassianConnectors.live.empty" : "atlassianConnectors.empty")}
        </p>
      ) : null}
    </>
  );
}

function shownConnectors(
  connectors: readonly AtlassianConnectorMetadata[],
  jiraLive: boolean,
): readonly AtlassianConnectorMetadata[] {
  return connectors.filter(
    (item) => !jiraLive || (item.deployment === "data-center" && item.livePod !== undefined),
  );
}

/** Opens the add flow on each overview request; true when the section is the overview's group. */
function useCreateRequest(
  request: number | undefined,
  setAdding: (adding: boolean) => void,
): boolean {
  useEffect(() => {
    if (request !== undefined && request > 0) setAdding(true);
  }, [request, setAdding]);
  return request !== undefined;
}

interface ConnectorsSectionState {
  readonly ctrl: ReturnType<typeof useConnectors>;
  readonly connectors: ReturnType<typeof shownConnectors>;
  readonly headingId: string;
  readonly adding: boolean;
  readonly setAdding: (adding: boolean) => void;
  readonly hub: boolean;
}

/** The section's state: its connectors, the add form and whether it sits in the overview. */
function useConnectorsSection({
  client,
  jiraLive,
  createRequest,
  onPodCount,
}: ConnectorsSectionProps): ConnectorsSectionState {
  const ctrl = useConnectors(client);
  useCredentialChanges(ctrl.reload);
  const headingId = useId();
  const connectors = shownConnectors(ctrl.connectors, jiraLive);
  useEffect(() => {
    onPodCount?.(connectors.length);
  }, [connectors.length, onPodCount]);
  const [adding, setAdding] = useState(false);
  const hub = useCreateRequest(createRequest, setAdding);
  return { ctrl, connectors, headingId, adding, setAdding, hub };
}

interface ConnectorsSectionProps {
  readonly client: AtlassianConnectorsClient;
  readonly pollIntervalMs: number | undefined;
  readonly jiraLive: boolean;
  readonly createRequest?: number | undefined;
  readonly onPodCount?: ((count: number) => void) | undefined;
}

function ConnectorsSection(props: ConnectorsSectionProps): ReactNode {
  const { client, pollIntervalMs, jiraLive } = props;
  const { ctrl, connectors, headingId, adding, setAdding, hub } = useConnectorsSection(props);
  if (hub && connectors.length === 0 && !adding && ctrl.error === undefined) return null;
  return (
    <section className={`acx-section ${styles.cmpPodSection}`} aria-labelledby={headingId}>
      <ConnectorsHeading
        jiraLive={jiraLive}
        hub={hub}
        headingId={headingId}
        adding={adding}
        setAdding={setAdding}
      />
      <ConnectorsFeedback
        state={ctrl}
        empty={connectors.length === 0 && !adding}
        jiraLive={jiraLive}
        hub={hub}
      />
      <ConnectorList
        connectors={connectors}
        client={client}
        ctrl={ctrl}
        pollIntervalMs={pollIntervalMs}
        embedded={jiraLive}
      />
      <AddConnectorAction
        client={client}
        ctrl={ctrl}
        jiraLive={jiraLive}
        adding={adding}
        setAdding={setAdding}
      />
    </section>
  );
}

/**
 * The Jira Live Pods section of the Knowledge Pods page: one page section among the pod list and
 * the pod sets, in the page's own section-heading style. It takes only the height of its content
 * and scrolls with the page; the standalone panel below fills and scrolls its own window.
 */
function JiraLivePodsSection({
  client,
  pollIntervalMs,
  createRequest,
  onPodCount,
}: {
  readonly client: AtlassianConnectorsClient;
  readonly pollIntervalMs: number | undefined;
  readonly createRequest: number | undefined;
  readonly onPodCount: ((count: number) => void) | undefined;
}): ReactNode {
  return (
    <div className={`acx-panel ${styles.scope} ${styles.cmpEmbedded}`} data-testid="acx-panel">
      <ConnectorsSection
        client={client}
        pollIntervalMs={pollIntervalMs}
        jiraLive
        createRequest={createRequest}
        onPodCount={onPodCount}
      />
    </div>
  );
}

export function AtlassianConnectorsPanel({
  client = defaultAtlassianConnectorsClient,
  pollIntervalMs,
  jiraLive = false,
  createRequest,
  onPodCount,
}: AtlassianConnectorsPanelProps): ReactNode {
  const t = useTranslate();
  if (jiraLive)
    return (
      <JiraLivePodsSection
        client={client}
        pollIntervalMs={pollIntervalMs}
        createRequest={createRequest}
        onPodCount={onPodCount}
      />
    );
  return (
    <div className={`acx-panel ${styles.scope}`} data-testid="acx-panel">
      <header>
        <h1 className="acx-title">{t("atlassianConnectors.title")}</h1>
        <p className="acx-subtitle">{t("atlassianConnectors.subtitle")}</p>
      </header>
      <ConnectorsSection client={client} pollIntervalMs={pollIntervalMs} jiraLive={false} />
      <ConnectorApprovalsPanel client={client} />
    </div>
  );
}

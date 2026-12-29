"use client";

import { ConnectorMessage } from "./ConnectorMessage";
import { Button } from "../shared/Button";
// One Jira Pod (owner decision 2026-11-02): its name, base URL and a status chip in one row, one
// visible primary action, and the secondary actions behind a single "…" menu. A healthy Pod shows
// no explanatory text; a Pod that needs attention shows one remediation line and the action that
// resolves it. In the Knowledge Pods overview the card takes the one row shape of every pod
// (design-system/knowledge-pods.html#overview): name with its address host, state as glyph and
// word, one next step, delete, more. Standalone connector settings keep the chip.

import { useEffect, useRef, useState, type ReactNode } from "react";
import { PodDragHandle } from "@/app/local-knowledge/pod-drag-handle";
import { PodIcon } from "@/app/local-knowledge/pod-icon";
import {
  PodRowActions,
  PodStateLabel,
  PodTrashButton,
  placeOnCanvasItems,
  podRowStyles,
} from "@/app/local-knowledge/pod-row";
import type { PodRowGlyph, PodRowTone } from "@/app/local-knowledge/pod-row-state";
import { type LocalKnowledgeConnectorDragPayload } from "@/app/local-knowledge/connector-drag";
import { dispatchUseInChat } from "@/app/local-knowledge/use-in-chat-request";
import { useLocalKnowledgeTranslate } from "@/app/local-knowledge/local-knowledge-i18n";
import {
  useOptionalWidgetTranslate as useTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";
import type {
  AtlassianConnectorMetadata,
  AtlassianConnectorVerifyStatus,
} from "@/lib/atlassian-connectors-api";
import { JiraPodWorkspaceAction } from "../cards/JiraPodWorkspaceAction";
import {
  verifyStatusCopyKey,
  verifyStatusLabelKey,
  verifyStatusTone,
  needsNewToken,
} from "./connector-labels";
import { ActionsMenu, type ActionsMenuItem } from "../shared/ActionsMenu";
import type { CardController } from "./useConnectorCard";
import styles from "./connectors.module.css";

/** The one state the chip names; it also decides which repair action is shown outside the menu. */
export type LivePodState =
  | { readonly kind: "verifying" }
  | { readonly kind: "unknown" }
  | { readonly kind: "unverified" }
  // `unchecked`: a check in this view proved nothing, so the Pod keeps its last proven state.
  | { readonly kind: "ready"; readonly unchecked?: AtlassianConnectorVerifyStatus }
  | { readonly kind: "failed"; readonly status: AtlassianConnectorVerifyStatus };

export function livePodState(
  verifying: boolean,
  unconfirmed: boolean,
  status: AtlassianConnectorVerifyStatus | undefined,
  unchecked?: AtlassianConnectorVerifyStatus,
): LivePodState {
  if (verifying) return { kind: "verifying" };
  if (unconfirmed) return { kind: "unknown" };
  if (status === undefined) return { kind: "unverified" };
  if (status !== "ok") return { kind: "failed", status };
  return unchecked === undefined ? { kind: "ready" } : { kind: "ready", unchecked };
}

type LiveBadge = "indexing" | "stale" | "draft" | "renew" | "ready" | "error";

function liveStateView(
  state: LivePodState,
  t: ReturnType<typeof useTranslate>,
): { readonly badge: LiveBadge; readonly label: string } {
  if (state.kind === "verifying")
    return { badge: "indexing", label: t("atlassianConnectors.verify.verifying") };
  if (state.kind === "unknown")
    return { badge: "stale", label: t("atlassianConnectors.live.state.unknown") };
  if (state.kind === "unverified")
    return { badge: "draft", label: t("atlassianConnectors.list.healthUnknown") };
  if (state.kind === "ready")
    return { badge: "ready", label: t("atlassianConnectors.live.state.ready") };
  if (needsNewToken(state.status))
    return { badge: "renew", label: t("atlassianConnectors.live.state.renewAccess") };
  return {
    badge: verifyStatusTone(state.status) === "warning" ? "stale" : "error",
    label: t(verifyStatusLabelKey(state.status)),
  };
}

function StatusChip({ state }: { readonly state: LivePodState }): ReactNode {
  const t = useTranslate();
  const view = liveStateView(state, t);
  return (
    <span
      className={`lk-badge ${styles.cmpPodChip}`}
      data-state={view.badge === "renew" ? "stale" : view.badge}
      data-testid="acx-pod-state"
    >
      {view.label}
    </span>
  );
}

// The overview row says its state as glyph and word, like every other pod row. A check that was
// never run is a to-do (amber), a refused check is red only when it is a real failure.
const ROW_LEVEL: Readonly<
  Record<LiveBadge, { readonly tone: PodRowTone; readonly glyph: PodRowGlyph }>
> = {
  indexing: { tone: "run", glyph: "clock" },
  stale: { tone: "warn", glyph: "alert" },
  draft: { tone: "warn", glyph: "alert" },
  renew: { tone: "warn", glyph: "key" },
  ready: { tone: "ok", glyph: "success" },
  error: { tone: "danger", glyph: "error" },
};

function EmbeddedStatus({ state }: { readonly state: LivePodState }): ReactNode {
  const t = useTranslate();
  const lk = useLocalKnowledgeTranslate();
  const view = liveStateView(state, t);
  const level = ROW_LEVEL[view.badge];
  // A working Jira Pod is connected; its other states keep the connection page's words.
  const label = state.kind === "ready" ? lk("localKnowledge.pod.state.connected") : view.label;
  return (
    <PodStateLabel tone={level.tone} glyph={level.glyph} label={label} testId="acx-pod-state" />
  );
}

// What a failed check means for the Pod and the two ways out. A certificate refusal never fixes
// itself and its own remedy is a setting outside the card, so the saved entry says what it is.
function useFailureGuidance(status: AtlassianConnectorVerifyStatus): string {
  const t = useTranslate();
  const copy = t(verifyStatusCopyKey(status));
  return status === "tls-failed"
    ? `${copy} ${t("atlassianConnectors.live.tlsFailed.wayOut")}`
    : copy;
}

function FailedHint({ status }: { readonly status: AtlassianConnectorVerifyStatus }): ReactNode {
  return (
    <ConnectorMessage
      tone={verifyStatusTone(status) === "danger" ? "danger" : "warn"}
      hiddenFromReader
    >
      {useFailureGuidance(status)}
    </ConnectorMessage>
  );
}

function StatusHint({ state }: { readonly state: LivePodState }): ReactNode {
  const t = useTranslate();
  if (state.kind === "failed") return <FailedHint status={state.status} />;
  if (state.kind === "ready" && state.unchecked !== undefined)
    return <FailedHint status={state.unchecked} />;
  if (state.kind === "unknown") {
    return (
      <ConnectorMessage tone="hint">
        {t("atlassianConnectors.live.refreshRequired")}
      </ConnectorMessage>
    );
  }
  if (state.kind === "unverified") {
    return (
      <ConnectorMessage tone="hint">
        {t("atlassianConnectors.live.verifyRequired")}
      </ConnectorMessage>
    );
  }
  return null;
}

function verifiedStatus(state: LivePodState): AtlassianConnectorVerifyStatus | undefined {
  if (state.kind === "ready") return state.unchecked ?? "ok";
  return state.kind === "failed" ? state.status : undefined;
}

// The outcome of a check run in this view; a state loaded with the card is not news.
function useCheckedStatus(state: LivePodState): AtlassianConnectorVerifyStatus | undefined {
  const [checked, setChecked] = useState<AtlassianConnectorVerifyStatus>();
  const previous = useRef(state.kind);
  const status = verifiedStatus(state);
  useEffect(() => {
    if (state.kind === "verifying") setChecked(undefined);
    else if (previous.current === "verifying") setChecked(status);
    previous.current = state.kind;
  }, [state.kind, status]);
  // A later refresh may have found something else: the older answer is then no longer news.
  return checked === status ? checked : undefined;
}

// The one live region of the card. It exists before a check and announces only the CURRENT state:
// the previous result is dropped the moment a new check runs, not one render later. A check run in
// this view that ended well is also shown, not only announced: the person who just connected a Pod
// must see that it is connected, in the words of the connection page (#4371). Every other outcome
// stays announced only, with its guidance; the visible card keeps its chip and one failure line.
export function VerifyAnnouncement({ state }: { readonly state: LivePodState }): ReactNode {
  const t = useTranslate();
  const checked = useCheckedStatus(state);
  const status = state.kind === "verifying" ? undefined : checked;
  const guidance = useFailureGuidance(status ?? "ok");
  const shown = status === "ok";
  return (
    <output
      className={shown ? "acx-notice" : "sr-only"}
      data-tone={shown ? verifyStatusTone("ok") : undefined}
      data-status={status}
      data-testid="acx-verify-status"
    >
      {verifyAnnouncementContent(status, guidance, shown, t)}
    </output>
  );
}

function verifyAnnouncementContent(
  status: AtlassianConnectorVerifyStatus | undefined,
  guidance: string,
  shown: boolean,
  t: ReturnType<typeof useTranslate>,
): ReactNode {
  if (status === undefined) return null;
  if (!shown) return `${t(verifyStatusLabelKey(status))}. ${guidance}`;
  return (
    <>
      <span className="acx-notice-label">{t(verifyStatusLabelKey(status))}</span>
      <span>{guidance}</span>
    </>
  );
}

/** The one repair a live pod row offers, if any. */
type RepairAction = "verify" | "replace-token" | "refresh" | undefined;

function repairAction(state: LivePodState): RepairAction {
  if (state.kind === "unknown") return "refresh";
  if (state.kind === "failed") return needsNewToken(state.status) ? "replace-token" : "verify";
  return state.kind === "unverified" ? "verify" : undefined;
}

const REPAIR_LABEL: Readonly<Record<Exclude<RepairAction, undefined>, WidgetMessageKey>> = {
  verify: "atlassianConnectors.verify.button",
  "replace-token": "atlassianConnectors.live.replaceToken",
  refresh: "atlassianConnectors.live.refresh",
};

function runRepair(repair: Exclude<RepairAction, undefined>, ctrl: CardController): void {
  if (repair === "verify") ctrl.verify();
  else if (repair === "refresh") ctrl.refresh();
  else ctrl.edit("rotate");
}

function useMenuItems(ctrl: CardController, repair: RepairAction): ActionsMenuItem[] {
  const t = useTranslate();
  const items: ActionsMenuItem[] = [];
  if (repair !== "verify") {
    items.push({
      key: "verify",
      label: t("atlassianConnectors.verify.button"),
      onSelect: ctrl.verify,
    });
  }
  if (repair !== "refresh") {
    items.push({
      key: "refresh",
      label: t("atlassianConnectors.live.refresh"),
      onSelect: ctrl.refresh,
    });
  }
  items.push({
    key: "rename",
    label: t("atlassianConnectors.live.rename"),
    onSelect: () => ctrl.edit("rename"),
  });
  if (repair !== "replace-token") {
    items.push({
      key: "rotate",
      label: t("atlassianConnectors.live.replaceToken"),
      onSelect: () => ctrl.edit("rotate"),
    });
  }
  items.push({
    key: "remove",
    label: t("atlassianConnectors.live.remove"),
    danger: true,
    onSelect: ctrl.askDelete,
  });
  return items;
}

function livePodPayload(
  connector: AtlassianConnectorMetadata,
): LocalKnowledgeConnectorDragPayload | undefined {
  if (connector.deployment !== "data-center" || connector.livePod === undefined) return undefined;
  return { kind: "jira-live", id: connector.livePod.podId, label: connector.displayName };
}

// The overview row of a Jira Pod (design-system/knowledge-pods.html#overview): one next step
// (the repair while one is needed, Use in chat when connected), a visible delete that opens the
// card's own remove confirmation, and Place on canvas in the menu.
function embeddedNextLabel(
  repair: RepairAction,
  t: ReturnType<typeof useTranslate>,
  lk: ReturnType<typeof useLocalKnowledgeTranslate>,
): string {
  if (repair !== undefined) return t(REPAIR_LABEL[repair]);
  return lk("localKnowledge.pod.action.useInChat");
}

function runEmbeddedNext(
  repair: RepairAction,
  ctrl: CardController,
  payload: LocalKnowledgeConnectorDragPayload | undefined,
): void {
  if (repair !== undefined) runRepair(repair, ctrl);
  else if (payload !== undefined) dispatchUseInChat(payload);
}

function EmbeddedLivePodActions({
  connector,
  ctrl,
  repair,
  items,
}: {
  readonly connector: AtlassianConnectorMetadata;
  readonly ctrl: CardController;
  readonly repair: RepairAction;
  readonly items: ActionsMenuItem[];
}): ReactNode {
  const t = useTranslate();
  const lk = useLocalKnowledgeTranslate();
  const payload = livePodPayload(connector);
  const name = connector.displayName;
  const nextLabel = embeddedNextLabel(repair, t, lk);
  return (
    <PodRowActions
      next={{
        label: nextLabel,
        ariaLabel: lk("localKnowledge.pod.action.named", { action: nextLabel, name }),
        disabled: ctrl.busy || (repair === undefined && payload === undefined),
        onClick: () => runEmbeddedNext(repair, ctrl, payload),
      }}
      trash={
        <PodTrashButton
          label={lk("localKnowledge.pod.action.delete", { name })}
          title={lk("common.delete")}
          disabled={ctrl.busy}
          onClick={ctrl.askDelete}
        />
      }
      menuLabel={t("atlassianConnectors.live.more", { name })}
      menuItems={[
        ...items,
        ...placeOnCanvasItems(payload, lk("localKnowledge.pod.menu.placeOnCanvas")),
      ]}
      busy={ctrl.busy}
    />
  );
}

export function LivePodActions({
  connector,
  ctrl,
  state,
  embedded,
}: {
  readonly connector: AtlassianConnectorMetadata;
  readonly ctrl: CardController;
  readonly state: LivePodState;
  readonly embedded: boolean;
}): ReactNode {
  const t = useTranslate();
  const repair = repairAction(state);
  const items = useMenuItems(ctrl, repair);
  if (embedded)
    return (
      <EmbeddedLivePodActions connector={connector} ctrl={ctrl} repair={repair} items={items} />
    );
  return (
    <div className={`acx-actions ${styles.cmpPodActions}`}>
      <JiraPodWorkspaceAction
        connector={connector}
        disabled={ctrl.busy}
        primary={repair === undefined}
      />
      {repair === undefined ? null : (
        <Button
          type="button"
          variant="primary"
          disabled={ctrl.busy}
          onClick={() => runRepair(repair, ctrl)}
        >
          {t(REPAIR_LABEL[repair])}
        </Button>
      )}
      <ActionsMenu
        label={t("atlassianConnectors.live.more", { name: connector.displayName })}
        items={items}
        disabled={ctrl.busy}
      />
    </div>
  );
}

/** The address in the row's meta line: the host only, as the person typed it. */
function addressHost(baseUrl: string): string {
  // A malformed stored address is shown as stored; the card's checks report it.
  return URL.canParse(baseUrl) ? new URL(baseUrl).host : baseUrl;
}

function LivePodIdentity({
  connector,
  embedded,
}: {
  readonly connector: AtlassianConnectorMetadata;
  readonly embedded: boolean;
}): ReactNode {
  const t = useLocalKnowledgeTranslate();
  if (!embedded)
    return (
      <div className={styles.cmpPodIdentity}>
        <p className="acx-card-title">{connector.displayName}</p>
        <p className={`acx-meta ${styles.cmpPodUrl}`} title={connector.baseUrl}>
          {connector.baseUrl}
        </p>
      </div>
    );
  if (connector.deployment === "data-center" && connector.livePod !== undefined)
    return (
      <PodDragHandle
        payload={{ kind: "jira-live", id: connector.livePod.podId, label: connector.displayName }}
        name={connector.displayName}
        meta={addressHost(connector.baseUrl)}
        label={t("localKnowledge.row.dragJiraPod", { name: connector.displayName })}
      />
    );
  return (
    <div className={`${styles.cmpPodIdentity} ${styles.cmpPodEmbeddedIdentity}`}>
      <span className="lk-capsule-icon">
        <PodIcon kind="jira-live" />
      </span>
      <span className="lk-capsule-name">{connector.displayName}</span>
    </div>
  );
}

export function LivePodHeader({
  connector,
  state,
  actions,
  embedded,
}: {
  readonly connector: AtlassianConnectorMetadata;
  readonly state: LivePodState;
  readonly actions: ReactNode;
  readonly embedded: boolean;
}): ReactNode {
  return (
    <>
      <div className={embedded ? podRowStyles.cmpPodRow : styles.cmpPodHead}>
        <LivePodIdentity connector={connector} embedded={embedded} />
        {embedded ? <EmbeddedStatus state={state} /> : <StatusChip state={state} />}
        {actions}
      </div>
      <StatusHint state={state} />
      <VerifyAnnouncement state={state} />
    </>
  );
}

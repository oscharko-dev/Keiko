"use client";

import { ConnectorMessage } from "./ConnectorMessage";
import { Button } from "../shared/Button";
// One GitHub Pod, built like a Jira Pod card: its name, a status chip only while something needs
// attention, one visible action and the remaining actions behind a single "…" menu. The connection
// behind the Pod is managed from here too, because it has no page of its own.
import {
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
  type SubmitEvent,
} from "react";
import type {
  GitHubConnectionView,
  GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { PodDragHandle } from "@/app/local-knowledge/pod-drag-handle";
import { useLocale, type Locale } from "@/lib/i18n";
import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";
import { dispatchUseInChat } from "@/app/local-knowledge/use-in-chat-request";
import { useLocalKnowledgeTranslate } from "@/app/local-knowledge/local-knowledge-i18n";
import {
  PodRowActions,
  PodStateLabel,
  PodTrashButton,
  placeOnCanvasItems,
  podRowStyles,
  type PodNextAction,
} from "@/app/local-knowledge/pod-row";
import type { PodRowGlyph, PodRowTone } from "@/app/local-knowledge/pod-row-state";
import { githubFailureMessage } from "../panels/githubFailureMessage";
import { useSettingsTranslate } from "../panels/settings-i18n";
import { verifyStatusTone } from "./connector-labels";
import { repositoryLabel } from "./GitHubRepositoryPicker";
import type { ActionsMenuItem } from "../shared/ActionsMenu";
import { TextField } from "./TextField";
import {
  isAccessRefusal,
  useGitHubPodCard,
  type GitHubPodCardController,
  type GitHubTokenReplacementNotice,
} from "./useGitHubPodCard";
import styles from "./connectors.module.css";

/** A token that ends within this many days is announced on the card. */
const EXPIRY_NOTICE_DAYS = 14;
const DAY_MS = 86_400_000;

type GitHubPodState = "working" | "missing" | "update" | "expired" | "refused" | "ready";

export interface GitHubPodCardProps {
  readonly pod: GitHubPodView;
  /** The saved connection behind the Pod; absent while unknown or once it was removed. */
  readonly connection: GitHubConnectionView | undefined;
  readonly connectionsKnown: boolean;
  readonly onEdit: () => void;
}

function expiryTime(connection: GitHubConnectionView | undefined): number | undefined {
  if (connection?.expiresAt === undefined) return undefined;
  const time = Date.parse(connection.expiresAt);
  return Number.isNaN(time) ? undefined : time;
}

function gitHubPodState(
  props: Pick<GitHubPodCardProps, "pod" | "connection" | "connectionsKnown">,
  ctrl: Pick<GitHubPodCardController, "operation" | "tokenRefused">,
  now: number,
): GitHubPodState {
  if (ctrl.operation !== undefined && ctrl.operation !== "remove") return "working";
  if (props.connectionsKnown && props.connection === undefined) return "missing";
  // The server reports an expired token as a connection that is no longer current. Expiry is
  // therefore decided first: only a new token repairs it, a rebind would use the expired one.
  const expiry = expiryTime(props.connection);
  if (expiry !== undefined && expiry <= now) return "expired";
  if (ctrl.tokenRefused) return "refused";
  return props.pod.connectionCurrent ? "ready" : "update";
}

// The state in glyph and word, like every pod row. A missing connection, an update or an expired
// token is something the person does (amber), never a red failure ("Red only for real errors").
const CHIP: Record<
  GitHubPodState,
  {
    readonly tone: PodRowTone;
    readonly glyph: PodRowGlyph;
    readonly label: WidgetMessageKey | "connected";
  }
> = {
  working: { tone: "run", glyph: "clock", label: "atlassianConnectors.verify.verifying" },
  missing: { tone: "warn", glyph: "alert", label: "githubPods.state.connectionMissing" },
  update: { tone: "warn", glyph: "alert", label: "githubPods.state.updateRequired" },
  expired: { tone: "warn", glyph: "key", label: "githubPods.state.tokenExpired" },
  refused: { tone: "warn", glyph: "key", label: "githubPods.state.tokenRefused" },
  ready: { tone: "ok", glyph: "success", label: "connected" },
};

const HINT: Partial<Record<GitHubPodState, WidgetMessageKey>> = {
  missing: "githubPods.hint.connectionMissing",
  update: "githubPods.hint.updateRequired",
  expired: "githubPods.hint.tokenExpired",
  refused: "githubPods.hint.tokenRefused",
};

function StatusChip({ state }: { readonly state: GitHubPodState }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const lk = useLocalKnowledgeTranslate();
  const view = CHIP[state];
  return (
    <PodStateLabel
      tone={view.tone}
      glyph={view.glyph}
      label={view.label === "connected" ? lk("localKnowledge.pod.state.connected") : t(view.label)}
      // Tests and the support view read a state that needs attention under its own id.
      {...(state === "ready" ? {} : { testId: "github-pod-state" })}
    />
  );
}

/** A token's end date in the language Keiko is shown in, not in the browser's own. */
function expiryDate(expiry: number, locale: Locale): string {
  return new Date(expiry).toLocaleDateString(locale, { dateStyle: "medium" });
}

function expiryLine(
  connection: GitHubConnectionView | undefined,
  now: number,
  t: ReturnType<typeof useOptionalWidgetTranslate>,
  locale: Locale,
): string | undefined {
  const expiry = expiryTime(connection);
  if (expiry === undefined || expiry <= now) return undefined;
  if (expiry - now > EXPIRY_NOTICE_DAYS * DAY_MS) return undefined;
  return t("githubPods.tokenExpires", { time: expiryDate(expiry, locale) });
}

function StatusHint({
  state,
  connection,
  rotation,
  now,
  podName,
}: {
  readonly podName: string;
  readonly state: GitHubPodState;
  readonly connection: GitHubConnectionView | undefined;
  /** A paused token replacement of this Pod's connection, when the server reports one. */
  readonly rotation: GitHubPodView["rotation"];
  readonly now: number;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  const key = HINT[state];
  const paused =
    rotation === undefined ? undefined : t("githubPods.hint.replacementPaused", { ...rotation });
  const text = key === undefined ? (paused ?? expiryLine(connection, now, t, locale)) : t(key);
  return text === undefined ? null : (
    <ConnectorMessage
      tone={key === undefined && paused === undefined ? "hint" : "warn"}
      subject={podName}
    >
      {text}
    </ConnectorMessage>
  );
}

// The token action of a connected Pod. While a replacement that already moved Pods is paused, it
// is continued or ended, not started again: ending it keeps the Pods it has not moved on their
// working token.
function tokenItem(
  ctrl: GitHubPodCardController,
  state: GitHubPodState,
  rotation: GitHubPodView["rotation"],
  t: ReturnType<typeof useOptionalWidgetTranslate>,
): ActionsMenuItem | undefined {
  if (rotation !== undefined && rotation.moved > 0)
    return { key: "end", label: t("githubPods.endReplacement"), onSelect: ctrl.end };
  if (state !== "ready" && state !== "update") return undefined;
  return {
    key: "rotate",
    label: t("atlassianConnectors.live.replaceToken"),
    onSelect: () => ctrl.open("rotate"),
  };
}

function useMenuItems(
  ctrl: GitHubPodCardController,
  state: GitHubPodState,
  onEdit: () => void,
  connected: boolean,
  rotation: GitHubPodView["rotation"],
): ActionsMenuItem[] {
  const t = useOptionalWidgetTranslate();
  const items: ActionsMenuItem[] = [];
  // A refused token can be checked again: GitHub may accept it after an outage of its own.
  if (connected && (state === "ready" || state === "refused")) {
    items.push({
      key: "verify",
      label: t("atlassianConnectors.verify.button"),
      onSelect: ctrl.verify,
    });
  }
  if (state !== "missing") {
    items.push({ key: "edit", label: t("githubPods.edit"), onSelect: onEdit });
  }
  const token = connected ? tokenItem(ctrl, state, rotation, t) : undefined;
  if (token !== undefined) items.push(token);
  items.push({
    key: "remove",
    label: t("atlassianConnectors.live.remove"),
    danger: true,
    onSelect: () => ctrl.open("confirm"),
  });
  return items;
}

interface Repair {
  readonly label: WidgetMessageKey;
  readonly run: () => void;
}

function repairAction(
  state: GitHubPodState,
  ctrl: GitHubPodCardController,
  onEdit: () => void,
  paused: boolean,
): Repair | undefined {
  if (state === "missing") return { label: "githubPods.edit", run: onEdit };
  // A paused token replacement goes on from any Pod of either of its two connections.
  if (paused) return { label: "githubPods.resumeReplacement", run: ctrl.resume };
  if (state === "update") return { label: "githubPods.updateConnection", run: ctrl.rebind };
  if (state === "expired" || state === "refused")
    return { label: "atlassianConnectors.live.replaceToken", run: () => ctrl.open("rotate") };
  return undefined;
}

function nextAction(
  pod: GitHubPodView,
  repair: Repair | undefined,
  state: GitHubPodState,
  copy: {
    readonly repair: (key: WidgetMessageKey) => string;
    readonly use: string;
    readonly named: (action: string) => string;
  },
  busy: boolean,
): PodNextAction | undefined {
  const step = nextStep(pod, repair, state, copy);
  if (step === undefined) return undefined;
  return {
    label: step.label,
    ariaLabel: copy.named(step.label),
    disabled: busy,
    onClick: step.run,
  };
}

function nextStep(
  pod: GitHubPodView,
  repair: Repair | undefined,
  state: GitHubPodState,
  copy: { readonly repair: (key: WidgetMessageKey) => string; readonly use: string },
): { readonly label: string; readonly run: () => void } | undefined {
  if (repair !== undefined) return { label: copy.repair(repair.label), run: repair.run };
  if (state !== "ready") return undefined;
  const payload = { kind: "github-live", id: pod.id, label: pod.displayName } as const;
  return { label: copy.use, run: () => dispatchUseInChat(payload) };
}

// The overview row's actions: one next step (the repair while one is needed, Use in chat when
// connected), a visible delete that opens the card's remove confirmation, and the rest in the menu.
function PodActions({
  pod,
  ctrl,
  state,
  onEdit,
  connected,
}: {
  readonly pod: GitHubPodView;
  readonly ctrl: GitHubPodCardController;
  readonly state: GitHubPodState;
  readonly onEdit: () => void;
  /** The saved connection is known, so it can be checked and its token replaced. */
  readonly connected: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const lk = useLocalKnowledgeTranslate();
  const repair = repairAction(state, ctrl, onEdit, connected && pod.rotation !== undefined);
  const items = useMenuItems(ctrl, state, onEdit, connected, pod.rotation);
  const name = pod.displayName;
  const copy = {
    repair: (key: WidgetMessageKey): string => t(key),
    use: lk("localKnowledge.pod.action.useInChat"),
    named: (action: string): string => lk("localKnowledge.pod.action.named", { action, name }),
  };
  const next = nextAction(pod, repair, state, copy, ctrl.busy);
  const place = placeOnCanvasItems(
    state === "ready" ? { kind: "github-live", id: pod.id, label: name } : undefined,
    lk("localKnowledge.pod.menu.placeOnCanvas"),
  );
  return (
    <PodRowActions
      next={next}
      trash={
        <PodTrashButton
          label={lk("localKnowledge.pod.action.delete", { name })}
          title={lk("common.delete")}
          disabled={ctrl.busy}
          onClick={() => ctrl.open("confirm")}
        />
      }
      menuLabel={t("atlassianConnectors.live.more", { name })}
      menuItems={[...items, ...place]}
      busy={ctrl.busy}
    />
  );
}

function RemoveConfirm({ ctrl }: { readonly ctrl: GitHubPodCardController }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const id = useId();
  const cancel = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    cancel.current?.focus();
  }, []);
  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape-to-cancel on the alertdialog container mirrors the Cancel button for keyboard users
    <div
      className="acx-notice"
      data-tone="danger"
      role="alertdialog"
      aria-labelledby={id}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || ctrl.busy) return;
        event.stopPropagation();
        ctrl.close();
      }}
    >
      <span id={id}>{t("githubPods.removeConfirm")}</span>
      <div className="acx-actions">
        <Button type="button" variant="danger" disabled={ctrl.busy} onClick={ctrl.remove}>
          {t("atlassianConnectors.live.remove")}
        </Button>
        <Button
          ref={cancel}
          type="button"
          variant="default"
          disabled={ctrl.busy}
          onClick={ctrl.close}
        >
          {t("atlassianConnectors.live.keep")}
        </Button>
      </div>
    </div>
  );
}

function permissionsLine(
  connection: GitHubConnectionView,
  t: ReturnType<typeof useOptionalWidgetTranslate>,
): string {
  const { permissions } = connection;
  if (permissions.state === "not-yet-verified") return t("githubPods.permissions.unknown");
  if (permissions.scopes.length === 0) return t("githubPods.permissions.classicEmpty");
  return t("githubPods.permissions.classic", { scopes: permissions.scopes.join(", ") });
}

/** What Keiko knows about the token in use: the account, its end date and its observed scopes. */
function ConnectionFacts({ connection }: { readonly connection: GitHubConnectionView }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  const expiry = expiryTime(connection);
  return (
    <p className="acx-meta" data-testid="github-pod-connection">
      {t("githubPods.account", { account: connection.accountLogin, baseUrl: connection.baseUrl })}
      {expiry === undefined ? null : (
        <>
          <br />
          {t("githubPods.tokenExpires", { time: expiryDate(expiry, locale) })}
        </>
      )}
      <br />
      {permissionsLine(connection, t)}
    </p>
  );
}

function RotateButtons({
  ctrl,
  empty,
}: {
  readonly ctrl: GitHubPodCardController;
  readonly empty: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <div className="acx-actions">
      <Button type="submit" variant="primary" disabled={ctrl.busy || empty}>
        {t(
          ctrl.busy ? "atlassianConnectors.verify.verifying" : "atlassianConnectors.live.saveToken",
        )}
      </Button>
      <Button type="button" variant="default" disabled={ctrl.busy} onClick={ctrl.close}>
        {t("atlassianConnectors.add.cancel")}
      </Button>
    </div>
  );
}

function RotateForm({
  ctrl,
  connection,
}: {
  readonly ctrl: GitHubPodCardController;
  readonly connection: GitHubConnectionView;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const id = useId();
  const form = useRef<HTMLFormElement | null>(null);
  const [token, setToken] = useState("");
  useEffect(() => {
    form.current?.querySelector("input")?.focus();
  }, []);
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (ctrl.busy || token.length === 0) return;
    const secret = token;
    setToken("");
    ctrl.rotate(secret);
  };
  return (
    <form
      ref={form}
      className="acx-form"
      aria-label={t("githubPods.rotateTitle")}
      onSubmit={submit}
    >
      <ConnectionFacts connection={connection} />
      <TextField
        id={id}
        labelKey="atlassianConnectors.live.newToken"
        hintKey="githubPods.rotateHint"
        type="password"
        autoComplete="new-password"
        value={token}
        onChange={setToken}
        disabled={ctrl.busy}
      />
      <RotateButtons ctrl={ctrl} empty={token.length === 0} />
    </form>
  );
}

// A token replacement that did not reach every Pod says exactly what is now true and what the
// person can do about it.
function replacementNotice(
  t: ReturnType<typeof useOptionalWidgetTranslate>,
  notice: Exclude<
    GitHubTokenReplacementNotice,
    { readonly kind: "candidate-kept" | "different-account" }
  >,
): string {
  if (notice.kind === "partly-replaced") {
    const counts = { moved: notice.moved, total: notice.total };
    return t(
      notice.paused === undefined
        ? "githubPods.tokenPartlyReplaced"
        : "githubPods.tokenReplacementPaused",
      counts,
    );
  }
  return t(
    notice.kind === "not-replaced"
      ? "githubPods.tokenNotReplaced"
      : "githubPods.unusedConnectionKept",
  );
}

function CardProblem({
  ctrl,
  account,
  podName,
}: {
  readonly podName: string;
  readonly ctrl: GitHubPodCardController;
  /** The GitHub account the Pod reads as, when its connection is known. */
  readonly account: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const settings = useSettingsTranslate();
  const locale = useLocale();
  const { problem } = ctrl;
  if (problem === undefined) return null;
  const text = (shown: NonNullable<typeof problem>): string => {
    if (shown === "request") return t("githubPods.operationFailed");
    if (!("kind" in shown)) return githubFailureMessage(settings, shown, locale);
    // Both outcomes are said: why no Pod took the new token, and that it is still stored.
    if (shown.kind === "candidate-kept")
      return `${text(shown.cause)} ${t("githubPods.candidateTokenKept")}`;
    if (shown.kind === "different-account")
      return t("githubPods.tokenOtherAccount", { account: account ?? "" });
    // GitHub's own words about its limit, with the time it reported, follow the count.
    if (shown.kind === "partly-replaced" && shown.paused !== undefined)
      return `${replacementNotice(t, shown)} ${text(shown.paused)}`;
    return replacementNotice(t, shown);
  };
  const paused =
    typeof problem !== "string" &&
    "kind" in problem &&
    problem.kind === "partly-replaced" &&
    problem.paused !== undefined;
  return (
    <ConnectorMessage tone={paused ? "warn" : "danger"} urgent subject={podName}>
      {text(problem)}
    </ConnectorMessage>
  );
}

// The one live region of the card. A check that ended well is shown, not only announced: the
// person who just checked a Pod must see that it is connected.
function VerifiedNotice({
  shown,
  podName,
}: {
  readonly shown: boolean;
  readonly podName: string;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <output
      className={shown ? "acx-notice" : "sr-only"}
      data-tone={shown ? verifyStatusTone("ok") : undefined}
      data-testid="github-pod-verified"
    >
      {shown ? (
        <>
          <span className="sr-only">{podName}: </span>
          {t("githubPods.verified")}
        </>
      ) : null}
    </output>
  );
}

function CardPanel({
  ctrl,
  connection,
}: {
  readonly ctrl: GitHubPodCardController;
  readonly connection: GitHubConnectionView | undefined;
}): ReactNode {
  if (ctrl.panel === "confirm") return <RemoveConfirm ctrl={ctrl} />;
  if (ctrl.panel === "rotate" && connection !== undefined)
    return <RotateForm ctrl={ctrl} connection={connection} />;
  return null;
}

/** The longest delay a timer takes; a later end is approached in steps. */
const MAX_TIMER_MS = 2_147_483_647;

// The current time, kept current across the moment a shown token ends: a card that stays open must
// turn to "token expired" when that moment passes, not only when it is mounted again.
function useClockUntil(expiry: number | undefined): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (expiry === undefined || expiry <= now) return;
    // The delay is measured from the real time, not from the cached one: an expiry that arrives
    // with a refreshed connection may already lie in the past.
    const remaining = Math.max(0, expiry - Date.now() + 1);
    const timer = setTimeout(
      () => {
        setNow(Date.now());
      },
      Math.min(remaining, MAX_TIMER_MS),
    );
    return (): void => {
      clearTimeout(timer);
    };
  }, [expiry, now]);
  return now;
}

// A panel replaces the card's actions while it is open. When it closes, the keyboard focus it
// held would fall to the page; it goes back to the card's actions button instead, as soon as that
// button can take it. A focus the person has moved elsewhere in the meantime is left alone.
function useFocusBackToActions(
  card: RefObject<HTMLLIElement | null>,
  panel: GitHubPodCardController["panel"],
  busy: boolean,
): void {
  const previous = useRef(panel);
  const owed = useRef(false);
  useEffect(() => {
    if (previous.current !== undefined && panel === undefined) owed.current = true;
    previous.current = panel;
    if (!owed.current || busy) return;
    owed.current = false;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    card.current?.querySelector<HTMLButtonElement>('button[aria-haspopup="menu"]')?.focus();
  }, [card, panel, busy]);
}

export function GitHubPodCard(props: GitHubPodCardProps): ReactNode {
  const { pod, connection, onEdit } = props;
  const t = useOptionalWidgetTranslate();
  const ctrl = useGitHubPodCard(pod, connection);
  const now = useClockUntil(expiryTime(connection));
  const state = gitHubPodState(props, ctrl, now);
  const card = useRef<HTMLLIElement | null>(null);
  useFocusBackToActions(card, ctrl.panel, ctrl.busy);
  return (
    <li ref={card} className={`acx-card ${styles.cmpPodCard}`} data-testid="github-pod">
      <div className={podRowStyles.cmpPodRow}>
        <PodDragHandle
          payload={{ kind: "github-live", id: pod.id, label: pod.displayName }}
          name={pod.displayName}
          meta={pod.repositories.map(repositoryLabel).join(", ")}
          label={t("githubPods.drag", { name: pod.displayName })}
        />
        <StatusChip state={state} />
        {ctrl.panel === undefined ? (
          <PodActions
            pod={pod}
            ctrl={ctrl}
            state={state}
            onEdit={onEdit}
            connected={connection !== undefined}
          />
        ) : null}
      </div>
      <StatusHint
        // Right after the check the card's own notice names the refused token already.
        state={state === "refused" && isAccessRefusal(ctrl.problem) ? "ready" : state}
        connection={connection}
        // The card's own notice says the same right after the replacement paused.
        rotation={ctrl.problem === undefined ? pod.rotation : undefined}
        now={now}
        podName={pod.displayName}
      />
      <VerifiedNotice shown={ctrl.verified} podName={pod.displayName} />
      <CardProblem ctrl={ctrl} account={connection?.accountLogin} podName={pod.displayName} />
      <CardPanel ctrl={ctrl} connection={connection} />
    </li>
  );
}

"use client";
import { useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeReadiness,
} from "@oscharko-dev/keiko-contracts";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import { autonomyOptions } from "./autonomyOptions";
import { useContextDisclosure } from "./useContextDisclosure";
import type { McpServerCatalogStatus, McpServerChoice } from "./useMcpServerChoices";
import type { PodChoice } from "./useJiraPodChoices";
import { jiraFailureKey } from "./jiraFailureText";
import { useFocusFallback } from "./useFocusFallback";
import { admitsJiraPick, type JiraPodSnapshot } from "./podPickAdmission";
import styles from "./ConnectorsMenu.module.css";

interface ConnectorsMenuMode {
  readonly value: CodingWorkbenchMode;
  readonly ceiling: CodingWorkbenchMode;
  readonly onChange: (mode: CodingWorkbenchMode) => void;
}

export interface GitHubPodSelectionMenu {
  readonly pods: readonly PodChoice[];
  readonly boundPodId: string | undefined;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly onChange: (podId: string | null) => void;
  /** Reads the list again after a failed read. */
  readonly onRetry?: (() => void) | undefined;
}

/** A Knowledge Pod as the menu offers it; `unavailable` names why a listed Pod cannot be used. */
export interface KnowledgePodChoice extends PodChoice {
  readonly unavailable?: "policy-denied";
}

export interface KnowledgePodSelectionMenu {
  readonly pods: readonly KnowledgePodChoice[];
  readonly selected: readonly string[];
  /**
   * Chosen Pods that are unavailable for now: shown switched on (with their hint) and counted
   * against the limit, never read while unavailable; switching one off frees its place.
   */
  readonly held?: readonly string[] | undefined;
  readonly loading: boolean;
  readonly failed: boolean;
  /** How many Pods one task may read; at the limit only switching one off frees a place. */
  readonly limit: number;
  readonly onToggle: (podId: string, on: boolean) => void;
  /** Reads the list again after a failed read. */
  readonly onRetry?: (() => void) | undefined;
}

function knowledgePodHint(
  pod: KnowledgePodChoice,
  t: ReturnType<typeof useTranslate>,
): string | undefined {
  if (pod.unavailable === "policy-denied") return t("chat.connectors.knowledgePolicyDenied");
  return pod.ready ? undefined : t("chat.connectors.knowledgeNotReady");
}

export interface ConnectorsMenuProps {
  readonly servers: readonly McpServerChoice[];
  /** Absent defaults to every enabled server unless this runtime requires explicit picks. */
  readonly selectedServers: readonly string[] | undefined;
  readonly configuredMcpSelection?: CodingWorkbenchRuntimeReadiness["configuredMcpSelection"];
  readonly serverSelectionPending?: boolean | undefined;
  readonly mappedCatalogStatus?: McpServerCatalogStatus | undefined;
  readonly pods: readonly PodChoice[];
  readonly boundPodId: string | undefined;
  readonly github?: GitHubPodSelectionMenu | undefined;
  /** Knowledge Pods a Coding run may read; several may be switched on at once. */
  readonly knowledge?: KnowledgePodSelectionMenu | undefined;
  /** Explicit selection for the currently bound Jira Pod; absent never grants administration. */
  readonly jiraAdministrationEnabled?: boolean | undefined;
  readonly onJiraAdministrationChange?: ((enabled: boolean) => void) | undefined;
  /** The MCP server list is being read. */
  readonly loading: boolean;
  readonly busy: boolean;
  /**
   * A change the person made was not saved. Only a refused change raises the save alert; a list
   * that could not be read says so in its own section (#4698 review).
   */
  readonly failed: boolean;
  /** The MCP server list could not be read: its section says so and offers the read again. */
  readonly serversFailed?: boolean | undefined;
  readonly onRetryServers?: (() => void) | undefined;
  /**
   * The Jira Pod list's own state, never combined with the MCP list or a refused change: the Jira
   * rows and the administration grant read only these (#4698 lab audit).
   */
  readonly podsLoading: boolean;
  /** The Jira Pod list could not be read: nothing new can be picked there, a pick stays removable. */
  readonly podsFailed: boolean;
  /** Reads the Jira Pod list again after a failed read. */
  readonly onRetryPods?: (() => void) | undefined;
  /** The closed code of the failed change, when it came with one: it decides the sentence. */
  readonly failureCode?: string | undefined;
  readonly mode?: ConnectorsMenuMode | undefined;
  readonly onServersChange: (selection: readonly string[] | null) => void;
  readonly onPodChange: (podId: string | null) => void;
  readonly onOpen?: () => void;
  readonly onManageServers?: (() => void) | undefined;
  readonly onManagePods?: (() => void) | undefined;
  /**
   * The runtime cannot serve Pods (#4698 review): no Pod list is offered, one line says why, and
   * the MCP servers stay as they are.
   */
  readonly podsUnsupported?: boolean | undefined;
}

type MappedChoiceRefusal = Exclude<NonNullable<McpServerChoice["mappedEligibility"]>, "eligible">;

function mappedChoiceRefusal(
  server: McpServerChoice | undefined,
  selection: ConnectorsMenuProps["configuredMcpSelection"],
  catalogStatus: McpServerCatalogStatus = "confirmed",
): MappedChoiceRefusal | "unconfirmed" | undefined {
  if (selection !== "explicit") return undefined;
  if (catalogStatus !== "confirmed") return "unconfirmed";
  if (server?.mappedEligibility === "eligible") return undefined;
  return server?.mappedEligibility ?? "unavailable";
}

/**
 * The next server selection after one switch. An implicit chooser stores `null` when every enabled
 * server is selected. An explicit chooser always stores the sorted names themselves.
 */
export function nextServerSelection(
  servers: readonly McpServerChoice[],
  selected: readonly string[] | undefined,
  name: string,
  on: boolean,
  configuredMcpSelection?: ConnectorsMenuProps["configuredMcpSelection"],
  mappedCatalogStatus?: McpServerCatalogStatus,
): readonly string[] | null {
  if (configuredMcpSelection === "unavailable") return [];
  const known = servers.map((server) => server.name);
  const implicit = configuredMcpSelection !== "explicit";
  const picks = selected ?? (implicit ? known : []);
  const current = new Set(implicit ? picks.filter((entry) => known.includes(entry)) : picks);
  if (!on) current.delete(name);
  else if (
    mappedChoiceRefusal(
      servers.find((server) => server.name === name),
      configuredMcpSelection,
      mappedCatalogStatus,
    ) === undefined
  )
    current.add(name);
  if (implicit && known.every((entry) => current.has(entry))) return null;
  return [...current].sort((left, right) => left.localeCompare(right));
}

/**
 * How many connectors the selection names (#4698 review): every chosen server and Pod, whether it is
 * ready, pending or unavailable, so the badge means the same for every provider.
 */
export function selectedConnectorCount(
  servers: readonly McpServerChoice[],
  selected: readonly string[] | undefined,
  boundPodId: string | undefined,
  githubPodId?: string,
  knowledgePodCount = 0,
): number {
  const chosen = selected === undefined ? undefined : new Set(selected);
  const mcp = servers.filter((server) => chosen?.has(server.name) ?? true).length;
  return (
    mcp + Number(boundPodId !== undefined) + Number(githubPodId !== undefined) + knowledgePodCount
  );
}

// The trigger badge: every selected connector, Knowledge Pods chosen or held included.
function menuConnectorCount(body: ConnectorsPanelBodyProps): number {
  const knowledge = new Set([...(body.knowledge?.selected ?? []), ...(body.knowledge?.held ?? [])]);
  return selectedConnectorCount(
    body.configuredMcpSelection === "unavailable" ? [] : body.servers,
    body.selectedServers,
    body.boundPodId,
    body.github?.boundPodId,
    knowledge.size,
  );
}

function ConnectorsIcon(): ReactNode {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M9 3v4M15 3v4M7 7h10v4a5 5 0 0 1-10 0V7ZM12 16v5" />
    </svg>
  );
}

function SwitchRow({
  label,
  checked,
  disabled,
  checking,
  hint,
  tone,
  describedBy,
  onFocus,
  onToggle,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly checking?: boolean | undefined;
  readonly hint?: string | undefined;
  readonly tone?: McpServerChoice["state"] | undefined;
  readonly describedBy?: string | undefined;
  readonly onFocus?: ((row: HTMLButtonElement) => void) | undefined;
  readonly onToggle: (next: boolean, row: HTMLButtonElement) => void;
}): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-disabled={checking || undefined}
      aria-describedby={describedBy}
      className={styles.cmpRow}
      disabled={disabled}
      onFocus={onFocus === undefined ? undefined : (event): void => onFocus(event.currentTarget)}
      onClick={(event) => {
        if (!checking) onToggle(!checked, event.currentTarget);
      }}
    >
      <span className={styles.cmpDot} data-tone={tone ?? "connected"} aria-hidden="true" />
      <span className={styles.cmpLabel}>{label}</span>
      {hint === undefined ? null : <span className={styles.cmpHint}>{hint}</span>}
      <span className={styles.cmpSwitch} aria-hidden="true" />
    </button>
  );
}

function SectionHeader({
  title,
  manageLabel,
  onManage,
}: {
  readonly title: string;
  readonly manageLabel: string;
  readonly onManage: (() => void) | undefined;
}): ReactNode {
  return (
    <div className={styles.cmpSectionHead}>
      <h3>{title}</h3>
      {onManage === undefined ? null : (
        <button
          type="button"
          className={styles.cmpManage}
          aria-label={`${title}: ${manageLabel}`}
          onClick={onManage}
        >
          {manageLabel}
        </button>
      )}
    </div>
  );
}

type ServerSectionProps = Pick<
  ConnectorsMenuProps,
  | "servers"
  | "selectedServers"
  | "configuredMcpSelection"
  | "serverSelectionPending"
  | "mappedCatalogStatus"
  | "loading"
  | "busy"
  | "serversFailed"
  | "onRetryServers"
  | "onServersChange"
  | "onManageServers"
>;

type PodSectionProps = Pick<
  ConnectorsMenuProps,
  | "pods"
  | "boundPodId"
  | "busy"
  | "onPodChange"
  | "onManagePods"
  | "podsLoading"
  | "podsFailed"
  | "onRetryPods"
  | "jiraAdministrationEnabled"
  | "onJiraAdministrationChange"
>;

type ConnectorsPanelBodyProps = Omit<ConnectorsMenuProps, "onOpen">;

function ServerSection(props: ServerSectionProps): ReactNode {
  const t = useTranslate();
  const focus = useFocusFallback();
  return (
    <section className={styles.cmpSection} aria-label={t("chat.connectors.mcp")}>
      <div ref={focus.ref} className={styles.cmpRows}>
        <SectionHeader
          title={t("chat.connectors.mcp")}
          manageLabel={t("chat.connectors.manage")}
          onManage={props.onManageServers}
        />
        {props.configuredMcpSelection === "unavailable" ? (
          <output className={styles.cmpEmpty}>{t("chat.connectors.mcpUnavailable")}</output>
        ) : (
          <ServerChoices {...props} leaving={focus.leaving} />
        )}
      </div>
    </section>
  );
}

const MAPPED_MCP_CHOICE_HINTS = {
  "named-tools-required": "chat.connectors.mcpMappedNamedTools",
  "mapped-name-too-long": "chat.connectors.mcpMappedNameTooLong",
  "mapped-name-unsupported": "chat.connectors.mcpMappedNameUnsupported",
  unavailable: "chat.connectors.mcpMappedServerMissing",
} as const satisfies Record<MappedChoiceRefusal, Parameters<ReturnType<typeof useTranslate>>[0]>;

interface ServerChoiceRowProps {
  readonly server: McpServerChoice;
  readonly checked: boolean;
  readonly section: ServerSectionProps;
  readonly leaving: (from: Element) => void;
}

function ServerChoiceRow({ server, checked, section, leaving }: ServerChoiceRowProps): ReactNode {
  const t = useTranslate();
  const refusal = mappedChoiceRefusal(
    server,
    section.configuredMcpSelection,
    section.mappedCatalogStatus,
  );
  let hint = server.state === "attention" ? t("chat.connectors.attention") : undefined;
  let tone = server.state;
  if (refusal === "unconfirmed") {
    hint = undefined;
    tone = "idle";
  } else if (refusal !== undefined) {
    hint = t(MAPPED_MCP_CHOICE_HINTS[refusal]);
    tone = "attention";
  }
  return (
    <SwitchRow
      label={server.name}
      checked={checked}
      disabled={
        section.busy ||
        section.serverSelectionPending === true ||
        (!checked && refusal !== undefined)
      }
      tone={tone}
      hint={hint}
      onToggle={(on, from) => {
        if (!on && refusal !== undefined) leaving(from);
        section.onServersChange(
          nextServerSelection(
            section.servers,
            section.selectedServers,
            server.name,
            on,
            section.configuredMcpSelection,
            section.mappedCatalogStatus,
          ),
        );
      }}
    />
  );
}

function ServerChoices({
  leaving,
  ...props
}: ServerSectionProps & { readonly leaving: (from: Element) => void }): ReactNode {
  const t = useTranslate();
  const chosen = props.selectedServers === undefined ? undefined : new Set(props.selectedServers);
  return (
    <div className={styles.cmpRows}>
      {props.mappedCatalogStatus === "checking" ? (
        <output className={styles.cmpEmpty}>{t("chat.connectors.mcpMappedChecking")}</output>
      ) : null}
      {props.serversFailed === true ? (
        <CatalogFailure text={t("chat.connectors.mcpLoadFailed")} onRetry={props.onRetryServers} />
      ) : null}
      {props.servers.length === 0 && !props.loading && props.serversFailed !== true ? (
        <p className={styles.cmpEmpty}>{t("chat.connectors.noServers")}</p>
      ) : null}
      {props.servers.map((server) => (
        <ServerChoiceRow
          key={server.name}
          server={server}
          checked={chosen?.has(server.name) ?? true}
          section={props}
          leaving={leaving}
        />
      ))}
    </div>
  );
}

interface PodSwitchesProps {
  readonly pods: readonly PodChoice[];
  readonly boundPodId: string | undefined;
  readonly loading: boolean;
  readonly busy: boolean;
  /** The list could not be read: nothing new can be picked, but a held pick can still be removed. */
  readonly failed?: boolean | undefined;
  readonly unavailableLabel: string;
  readonly emptyLabel: string;
  readonly failedLabel: string;
  readonly repairHint: string;
  readonly canPick?: (pod: PodChoice | undefined) => boolean;
  readonly trackFocus?: (row: HTMLButtonElement) => void;
  readonly onChange: (id: string | null) => void;
  readonly onRetry?: (() => void) | undefined;
}

// One keyed row per Pod: a held pick the list does not show (yet) is a row of its own with the same
// key, so it keeps its identity and focus when a read resolves it (#4698 review).
function podRows(props: PodSwitchesProps): readonly (PodChoice | { readonly id: string })[] {
  const { boundPodId, pods } = props;
  const unlisted = boundPodId !== undefined && !pods.some((pod) => pod.id === boundPodId);
  return unlisted ? [...pods, { id: boundPodId }] : pods;
}

function podSwitchAvailability(
  props: PodSwitchesProps,
  bound: boolean,
  canPick: boolean,
  checking: boolean,
): { readonly disabled: boolean; readonly checking: boolean } {
  const keepFocus = !bound && checking && props.trackFocus !== undefined;
  return { disabled: props.busy || (!bound && !canPick && !keepFocus), checking: keepFocus };
}

function checkingPodHint(t: ReturnType<typeof useTranslate>): string {
  return t("chat.connectors.checking");
}

function PodSwitches(props: PodSwitchesProps): ReactNode {
  const t = useTranslate();
  const focus = useFocusFallback();
  const rows = podRows(props);
  const checking = props.canPick !== undefined && props.loading;
  const confirmed = props.canPick === undefined || (!checking && props.failed !== true);
  const admits =
    props.canPick ??
    ((pod: PodChoice | undefined): boolean => props.failed !== true && pod?.ready === true);
  return (
    <div ref={focus.ref} className={styles.cmpRows}>
      {props.failed === true ? (
        <CatalogFailure text={props.failedLabel} onRetry={props.onRetry} />
      ) : null}
      {rows.length === 0 && !props.loading && props.failed !== true ? (
        <p className={styles.cmpEmpty}>{props.emptyLabel}</p>
      ) : null}
      {rows.map((row) => {
        const bound = row.id === props.boundPodId;
        const pod = "ready" in row ? row : undefined;
        const tone = pod?.ready === true ? "connected" : "attention";
        const canPick = admits(pod);
        return (
          <SwitchRow
            key={row.id}
            label={pod?.name ?? props.unavailableLabel}
            checked={bound}
            {...podSwitchAvailability(props, bound, canPick, checking)}
            onFocus={props.trackFocus}
            tone={confirmed ? tone : undefined}
            hint={checking ? checkingPodHint(t) : podRowHint(pod, props, t)}
            onToggle={(on, from) => {
              if (on && !canPick) return;
              if (!on) focus.leaving(from);
              props.onChange(on ? row.id : null);
            }}
          />
        );
      })}
    </div>
  );
}

function podRowHint(
  pod: PodChoice | undefined,
  props: Pick<PodSwitchesProps, "loading" | "repairHint">,
  t: ReturnType<typeof useTranslate>,
): string | undefined {
  if (pod === undefined) return props.loading ? checkingPodHint(t) : undefined;
  return pod.ready ? undefined : props.repairHint;
}

// A list that could not be read says so on its own line, whatever rows are still shown, and offers
// the same read again (#4698 review).
function CatalogFailure({
  text,
  onRetry,
}: {
  readonly text: string;
  readonly onRetry: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  return (
    <div className={styles.cmpStatus}>
      <output>{text}</output>
      {onRetry === undefined ? null : (
        <button type="button" className={styles.cmpManage} onClick={onRetry}>
          {t("chat.connectors.reloadList")}
        </button>
      )}
    </div>
  );
}

function jiraSnapshot(props: PodSectionProps): JiraPodSnapshot {
  return { pods: props.pods, loading: props.podsLoading, failed: props.podsFailed };
}

function PodSection(props: PodSectionProps): ReactNode {
  const t = useTranslate();
  const snapshot = jiraSnapshot(props);
  return (
    <section className={styles.cmpSection} aria-label={t("chat.connectors.jira")}>
      <SectionHeader
        title={t("chat.connectors.jira")}
        manageLabel={t("chat.connectors.manage")}
        onManage={props.onManagePods}
      />
      <PodSwitches
        pods={props.pods}
        boundPodId={props.boundPodId}
        loading={props.podsLoading}
        busy={props.busy}
        failed={props.podsFailed}
        unavailableLabel={t("chat.jira.podUnavailable")}
        emptyLabel={t("chat.connectors.noPods")}
        failedLabel={t("chat.connectors.jiraLoadFailed")}
        repairHint={t("chat.jira.verifyRequired")}
        canPick={(pod) => pod !== undefined && admitsJiraPick(snapshot, pod.id)}
        onChange={props.onPodChange}
        onRetry={props.onRetryPods}
      />
      <JiraAdministrationControl {...props} />
    </section>
  );
}

function GitHubPodSection({
  menu,
  busy,
  onManage,
}: {
  readonly menu: GitHubPodSelectionMenu;
  readonly busy: boolean;
  readonly onManage: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const focus = useFocusFallback<HTMLElement>();
  return (
    <section
      ref={focus.ref}
      tabIndex={-1}
      className={styles.cmpSection}
      aria-label={t("chat.connectors.github")}
    >
      <SectionHeader
        title={t("chat.connectors.github")}
        manageLabel={t("chat.connectors.manage")}
        onManage={onManage}
      />
      <PodSwitches
        {...menu}
        busy={busy}
        unavailableLabel={t("chat.connectors.githubUnavailable")}
        emptyLabel={t("githubPods.empty")}
        failedLabel={t("githubPods.loadFailed")}
        repairHint={t("chat.connectors.githubVerify")}
        canPick={(pod) => !menu.loading && !menu.failed && pod?.ready === true}
        trackFocus={focus.leaving}
      />
    </section>
  );
}

// The section's help: at the limit it says how to free a place, otherwise what the task reads.
function KnowledgePodHelp({
  id,
  atLimit,
  limit,
}: {
  readonly id: string;
  readonly atLimit: boolean;
  readonly limit: number;
}): ReactNode {
  const t = useTranslate();
  return (
    <p id={id} className={styles.cmpEmpty}>
      {atLimit
        ? t("chat.connectors.knowledgeLimit", { limit })
        : t("chat.connectors.knowledgeHelp")}
    </p>
  );
}

// One keyed row per chosen or listed Pod: a chosen Pod the list cannot show (not read yet, or
// failed) stays chosen and removable under its own key, so it never goes to the server unseen and
// keeps its identity and focus when a read resolves it (#4698).
function knowledgeRows(
  menu: KnowledgePodSelectionMenu,
  chosen: ReadonlySet<string>,
): { readonly listed: readonly KnowledgePodChoice[]; readonly unlisted: readonly string[] } {
  const unlisted = [...chosen].filter((key) => !menu.pods.some((pod) => pod.id === key));
  return { listed: menu.pods, unlisted };
}

function ClearUnavailableButton({
  busy,
  onClear,
}: {
  readonly busy: boolean;
  readonly onClear: (from: Element) => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <button
      type="button"
      className={styles.cmpManage}
      disabled={busy}
      onClick={(event) => {
        onClear(event.currentTarget);
      }}
    >
      {t("chat.connectors.clearUnavailable")}
    </button>
  );
}

// A chosen Pod the list cannot show stays removable under its own key.
function unlistedKnowledgeRows(
  menu: KnowledgePodSelectionMenu,
  unlisted: readonly string[],
  busy: boolean,
  leaving: (from: Element) => void,
  t: ReturnType<typeof useTranslate>,
): readonly ReactNode[] {
  const unavailable = t("chat.connectors.knowledgeUnavailable");
  return unlisted.map((key, index) => (
    <SwitchRow
      key={key}
      label={unlisted.length === 1 ? unavailable : `${unavailable} ${String(index + 1)}`}
      checked
      disabled={busy}
      onFocus={leaving}
      tone="attention"
      hint={menu.loading ? checkingPodHint(t) : undefined}
      onToggle={(_on, from) => {
        leaving(from);
        menu.onToggle(key, false);
      }}
    />
  ));
}

// Listed and unlisted Pods are ONE keyed array of the same element type, so a pending Pod keeps
// its node (and focus) when the list resolves it (#4698 review).
function knowledgeSwitchRows({
  menu,
  chosen,
  atLimit,
  busy,
  helpId,
  leaving,
  t,
}: {
  readonly menu: KnowledgePodSelectionMenu;
  readonly chosen: ReadonlySet<string>;
  readonly atLimit: boolean;
  readonly busy: boolean;
  readonly helpId: string;
  readonly leaving: (from: Element) => void;
  readonly t: ReturnType<typeof useTranslate>;
}): readonly ReactNode[] {
  const { listed, unlisted } = knowledgeRows(menu, chosen);
  return [
    ...listed.map((pod) => {
      const on = chosen.has(pod.id);
      return (
        <SwitchRow
          key={pod.id}
          label={pod.name}
          checked={on}
          disabled={busy || (!on && !menu.loading && (menu.failed || !pod.ready || atLimit))}
          checking={!on && menu.loading}
          onFocus={leaving}
          tone={pod.ready ? "connected" : "attention"}
          hint={menu.loading ? checkingPodHint(t) : knowledgePodHint(pod, t)}
          describedBy={helpId}
          onToggle={(next, from) => {
            if (!next) leaving(from);
            menu.onToggle(pod.id, next);
          }}
        />
      );
    }),
    ...unlistedKnowledgeRows(menu, unlisted, busy, leaving, t),
  ];
}

function KnowledgePodSection({
  menu,
  busy,
  onManage,
}: {
  readonly menu: KnowledgePodSelectionMenu;
  readonly busy: boolean;
  readonly onManage: (() => void) | undefined;
}): ReactNode {
  const t = useTranslate();
  const title = t("chat.connectors.knowledge");
  const helpId = useId();
  const focus = useFocusFallback<HTMLElement>();
  const chosen = new Set([...menu.selected, ...(menu.held ?? [])]);
  const atLimit = chosen.size >= menu.limit;
  const { listed, unlisted } = knowledgeRows(menu, chosen);
  return (
    <section ref={focus.ref} tabIndex={-1} className={styles.cmpSection} aria-label={title}>
      <SectionHeader title={title} manageLabel={t("chat.connectors.manage")} onManage={onManage} />
      <div className={styles.cmpRows}>
        {menu.failed ? (
          <CatalogFailure text={t("chat.connectors.knowledgeLoadFailed")} onRetry={menu.onRetry} />
        ) : null}
        {listed.length === 0 && unlisted.length === 0 && !menu.loading && !menu.failed ? (
          <p className={styles.cmpEmpty}>{t("chat.connectors.noKnowledgePods")}</p>
        ) : null}
        {knowledgeSwitchRows({ menu, chosen, atLimit, busy, helpId, leaving: focus.leaving, t })}
        {unlisted.length > 1 ? (
          <ClearUnavailableButton
            busy={busy}
            onClear={(from) => {
              focus.leaving(from);
              for (const key of unlisted) menu.onToggle(key, false);
            }}
          />
        ) : null}
      </div>
      {listed.length === 0 ? null : (
        <KnowledgePodHelp id={helpId} atLimit={atLimit} limit={menu.limit} />
      )}
    </section>
  );
}

/** A read Jira list shows the granted Pod not ready right now (a loading or failed list proves nothing). */
function grantWaits(
  ready: boolean,
  list: Pick<PodSectionProps, "podsLoading" | "podsFailed">,
): boolean {
  return !ready && !list.podsLoading && !list.podsFailed;
}

function JiraAdministrationControl(props: PodSectionProps): ReactNode {
  const t = useTranslate();
  const helpId = useId();
  if (props.boundPodId === undefined || props.onJiraAdministrationChange === undefined) return null;
  const boundPodId = props.boundPodId;
  const ready = props.pods.some((pod) => pod.id === boundPodId && pod.ready);
  // A stored grant is always shown as stored and stays revocable, whatever the Jira list says about
  // the Pod right now (#4698 review): a Pod its custody re-verifies is briefly not ready, and the
  // grant applies again once it is. A read list that shows the Pod not ready adds that state as a
  // hint. Switching it on requires the same confirmed snapshot as a new Jira Pod pick.
  const granted = props.jiraAdministrationEnabled === true;
  const waiting = granted && grantWaits(ready, props);
  const canSwitchOn = admitsJiraPick(jiraSnapshot(props), boundPodId);
  return (
    <>
      <SwitchRow
        label={t("chat.connectors.jiraAdministration")}
        checked={granted}
        disabled={props.busy || (!granted && !canSwitchOn)}
        tone={waiting ? "attention" : undefined}
        hint={waiting ? t("chat.connectors.jiraAdministrationWaiting") : undefined}
        describedBy={helpId}
        onToggle={(next) => {
          if (!next || canSwitchOn) props.onJiraAdministrationChange?.(next);
        }}
      />
      <p id={helpId} className={styles.cmpEmpty}>
        {t("chat.connectors.jiraAdministrationHelp")}
      </p>
    </>
  );
}

function ModeSection({
  mode,
  busy,
}: {
  readonly mode: ConnectorsMenuMode;
  readonly busy: boolean;
}): ReactNode {
  const t = useTranslate();
  return (
    <section className={styles.cmpSection} aria-label={t("chat.connectors.access")}>
      <div className={styles.cmpSectionHead}>
        <h3>{t("chat.connectors.access")}</h3>
      </div>
      <div role="radiogroup" aria-label={t("chat.connectors.access")} className={styles.cmpModes}>
        {autonomyOptions(t, undefined, mode.ceiling).map((option) => (
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={option.value === mode.value}
            className={styles.cmpMode}
            disabled={busy || option.disabled}
            onClick={() => mode.onChange(option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
    </section>
  );
}

function ConnectorsPanelBody(props: ConnectorsPanelBodyProps): ReactNode {
  const t = useTranslate();
  return (
    <>
      <ServerSection {...props} />
      {props.podsUnsupported === true ? (
        <section className={styles.cmpSection} aria-label={t("chat.connectors.pods")}>
          <SectionHeader
            title={t("chat.connectors.pods")}
            manageLabel={t("chat.connectors.manage")}
            onManage={undefined}
          />
          <p className={styles.cmpEmpty}>{t("chat.connectors.podsUnsupported")}</p>
        </section>
      ) : (
        <PodSection {...props} />
      )}
      {props.github === undefined ? null : (
        <GitHubPodSection menu={props.github} busy={props.busy} onManage={props.onManagePods} />
      )}
      {props.knowledge === undefined ? null : (
        <KnowledgePodSection
          menu={props.knowledge}
          busy={props.busy}
          onManage={props.onManagePods}
        />
      )}
      {props.mode === undefined ? null : <ModeSection mode={props.mode} busy={props.busy} />}
      {props.failed ? (
        <p role="alert" className={styles.cmpError}>
          {t(jiraFailureKey(props.failureCode, "chat.connectors.failed"))}
        </p>
      ) : null}
    </>
  );
}

/**
 * The per-Chat and per-run connector selection (owner decision 2026-11-02): one switch per
 * centrally configured MCP server and per Jira Pod. What is switched off is not offered to the
 * model at all: no tools, no context.
 */
export function ConnectorsMenu({ onOpen, ...input }: ConnectorsMenuProps): ReactNode {
  const t = useTranslate();
  const id = useId();
  const disclosure = useContextDisclosure();
  const body =
    input.configuredMcpSelection === "explicit" && input.selectedServers === undefined
      ? { ...input, selectedServers: [] }
      : input;
  const count = menuConnectorCount(body);
  const label = t("chat.connectors.title");
  return (
    <div className={styles.cmpRoot}>
      <button
        type="button"
        ref={disclosure.trigger}
        className={`${styles.cmpTrigger} ui-tip`}
        aria-label={count === 0 ? label : t("chat.connectors.active", { count })}
        data-tip={disclosure.open ? undefined : label}
        aria-controls={disclosure.open ? id : undefined}
        aria-expanded={disclosure.open}
        onClick={() => {
          if (!disclosure.open) onOpen?.();
          disclosure.toggle();
        }}
      >
        <ConnectorsIcon />
        {count === 0 ? null : <span className={styles.cmpCount}>{count}</span>}
      </button>
      {disclosure.open
        ? createPortal(
            <section
              ref={disclosure.panel}
              id={id}
              className={styles.cmpPanel}
              style={disclosure.position}
              aria-label={label}
              aria-busy={
                (body.configuredMcpSelection !== "unavailable" && body.loading) || body.busy
              }
            >
              <ConnectorsPanelBody {...body} />
            </section>,
            document.body,
          )
        : null}
    </div>
  );
}

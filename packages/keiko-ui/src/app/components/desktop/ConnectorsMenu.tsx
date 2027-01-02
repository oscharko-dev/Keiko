"use client";
import { createContext, useContext, useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchRuntimeReadiness,
} from "@oscharko-dev/keiko-contracts";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import { autonomyOptions } from "./autonomyOptions";
import { useContextDisclosure } from "./useContextDisclosure";
import { McpTrackingInformation } from "./widgets/panels/McpConnectionFeedback";
import type { McpServerCatalogStatus, McpServerChoice } from "./useMcpServerChoices";
import type { PodChoice } from "./useJiraPodChoices";
import { jiraFailureKey } from "./jiraFailureText";
import { useFocusFallback } from "./useFocusFallback";
import { useReadAfterFailure } from "./useReadAfterFailure";
import { admitsJiraPick, admitsNewPick, type JiraPodSnapshot } from "./podPickAdmission";
import { COMPOSER_ICON_WIDTH } from "./composer/composerBarPlan";
import { useComposerControl } from "./composer/ComposerBar";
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
  menu: Pick<KnowledgePodSelectionMenu, "loading" | "failed">,
  t: ReturnType<typeof useTranslate>,
): string | undefined {
  if (menu.loading) return t("chat.connectors.checking");
  if (menu.failed) return undefined;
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
  /** What the switches mean for the caller, shown once the runtime reported its policy. */
  readonly serverHelp?: string | undefined;
  /** Why no server can be switched: shown in place of the switches, never as a running check. */
  readonly serversUnavailable?: string | undefined;
  /** The MCP list is being read again, also quietly: no server can be switched on until it is. */
  readonly mcpCatalogChecking?: boolean | undefined;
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
  /** The mapped runtime offers local Knowledge without the Jira or GitHub pickers. */
  readonly knowledgeOnly?: boolean | undefined;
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

/**
 * One switch. `waiting` ends by itself (a change being saved, a list being checked again, a run that
 * holds its connectors): the row does nothing meanwhile but keeps keyboard focus, so the person goes
 * on from where they were. `disabled` is a row that cannot be switched until something else changes.
 */
function SwitchRow({
  label,
  checked,
  disabled,
  waiting,
  reading = false,
  hint,
  tone,
  describedBy,
  onToggle,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled?: boolean | undefined;
  readonly waiting: boolean;
  /** The list this row belongs to is being read, so what the row says may change. */
  readonly reading?: boolean | undefined;
  readonly hint?: string | undefined;
  readonly tone?: McpServerChoice["state"] | undefined;
  readonly describedBy?: string | undefined;
  readonly onToggle: (next: boolean) => void;
}): ReactNode {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-disabled={waiting || undefined}
      aria-busy={reading || undefined}
      aria-describedby={describedBy}
      className={styles.cmpRow}
      disabled={!waiting && disabled === true}
      onClick={() => {
        if (!waiting) onToggle(!checked);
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

/** The section a repeated action belongs to, so its name says what it acts on. */
const SectionTitle = createContext("");

/**
 * One provider's section. It owns the keyboard focus of everything in it: whichever control leaves
 * or stops working while it holds focus (a switch, Retry, a clear action), focus goes to the
 * control that takes its place, then to the one before it, then to the section itself. No row or
 * action has to announce that it may leave.
 */
function ConnectorSection({
  title,
  onManage,
  children,
}: {
  readonly title: string;
  readonly onManage: (() => void) | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const t = useTranslate();
  const focus = useFocusFallback<HTMLElement>();
  return (
    <section {...focus} tabIndex={-1} className={styles.cmpSection} aria-label={title}>
      <SectionHeader title={title} manageLabel={t("chat.connectors.manage")} onManage={onManage} />
      <SectionTitle value={title}>{children}</SectionTitle>
    </section>
  );
}

interface CatalogStatusProps {
  readonly loading: boolean;
  readonly failed: boolean;
  /** Whether the section shows any row; rows being read again say so themselves. */
  readonly empty: boolean;
  readonly pendingLabel?: string | undefined;
  readonly failedLabel: string;
  readonly emptyLabel: string;
  readonly onRetry: (() => void) | undefined;
}

function catalogStatusText(props: CatalogStatusProps, loadingLabel: string): string | undefined {
  if (props.failed) return props.failedLabel;
  if (props.pendingLabel !== undefined) return props.pendingLabel;
  if (props.loading) return props.empty ? loadingLabel : undefined;
  return props.empty ? props.emptyLabel : undefined;
}

/** Reads a list again after a failed read; inert while that read runs. */
function RetryButton({
  reading,
  onRetry,
}: {
  readonly reading: boolean;
  readonly onRetry: () => void;
}): ReactNode {
  const label = useTranslate()("chat.connectors.reloadList");
  return (
    <button
      type="button"
      className={styles.cmpManage}
      aria-label={`${useContext(SectionTitle)}: ${label}`}
      aria-disabled={reading || undefined}
      onClick={() => {
        if (!reading) onRetry();
      }}
    >
      {label}
    </button>
  );
}

/**
 * The one status line of a provider's list: being read, not readable (with the read again) or
 * empty. It stays mounted without text and outside whatever is marked busy (the rows being read), so a
 * screen reader hears each change of it.
 */
function CatalogStatus(props: CatalogStatusProps): ReactNode {
  const t = useTranslate();
  const reading = useReadAfterFailure(props);
  const loadingLabel = t("githubPods.loading");
  const text = catalogStatusText(props, loadingLabel) ?? (reading ? loadingLabel : undefined);
  return (
    <div className={text === undefined ? styles.cmpStatusIdle : styles.cmpStatus}>
      <output>{text}</output>
      {(props.failed || reading) && props.onRetry !== undefined ? (
        <RetryButton reading={reading} onRetry={props.onRetry} />
      ) : null}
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
  | "serverHelp"
  | "serversUnavailable"
  | "mcpCatalogChecking"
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
  const unavailable =
    props.configuredMcpSelection === "unavailable"
      ? t("chat.connectors.mcpUnavailable")
      : props.serversUnavailable;
  return (
    <ConnectorSection title={t("chat.connectors.mcp")} onManage={props.onManageServers}>
      {unavailable === undefined &&
        props.servers.some((server) => server.windowsTracked === true) && (
          <McpTrackingInformation />
        )}
      {unavailable === undefined ? (
        <ServerChoices {...props} />
      ) : (
        <output className={styles.cmpEmpty}>{unavailable}</output>
      )}
    </ConnectorSection>
  );
}

const MAPPED_MCP_CHOICE_HINTS = {
  "named-tools-required": "chat.connectors.mcpMappedNamedTools",
  "mapped-name-too-long": "chat.connectors.mcpMappedNameTooLong",
  "mapped-name-unsupported": "chat.connectors.mcpMappedNameUnsupported",
  unavailable: "chat.connectors.mcpMappedServerMissing",
} as const satisfies Record<MappedChoiceRefusal, Parameters<ReturnType<typeof useTranslate>>[0]>;

interface ServerChoiceRowProps {
  readonly describedBy: string | undefined;
  readonly server: McpServerChoice;
  readonly checked: boolean;
  readonly section: ServerSectionProps;
}

/** What a row says about its server: that the list is read again, else a refusal, else health. */
function serverRowState(
  server: McpServerChoice,
  refusal: MappedChoiceRefusal | "unconfirmed" | undefined,
  list: Pick<ServerSectionProps, "loading" | "serversFailed" | "serverSelectionPending">,
  t: ReturnType<typeof useTranslate>,
): { readonly tone: McpServerChoice["state"]; readonly hint: string | undefined } {
  // Until the runtime says whether servers start on or off, no switch position is a selection.
  if (list.loading || list.serverSelectionPending === true)
    return { tone: "idle", hint: t("chat.connectors.checking") };
  if (list.serversFailed === true || refusal === "unconfirmed")
    return { tone: "idle", hint: undefined };
  if (refusal !== undefined)
    return { tone: "attention", hint: t(MAPPED_MCP_CHOICE_HINTS[refusal]) };
  return {
    tone: server.state,
    hint: server.state === "attention" ? t("chat.connectors.attention") : undefined,
  };
}

function serversChecking(section: ServerSectionProps): boolean {
  return (
    section.loading ||
    section.mcpCatalogChecking === true ||
    (section.configuredMcpSelection === "explicit" && section.mappedCatalogStatus === "checking")
  );
}

function ServerChoiceRow({
  describedBy,
  server,
  checked,
  section,
}: ServerChoiceRowProps): ReactNode {
  const t = useTranslate();
  const refusal = mappedChoiceRefusal(
    server,
    section.configuredMcpSelection,
    section.mappedCatalogStatus,
  );
  const unread = section.loading || section.serversFailed === true;
  const canPick = refusal === undefined && !unread;
  return (
    <SwitchRow
      label={server.name}
      checked={checked}
      waiting={
        section.busy ||
        section.serverSelectionPending === true ||
        (!checked && serversChecking(section))
      }
      reading={section.loading}
      describedBy={describedBy}
      disabled={!checked && !canPick}
      {...serverRowState(server, refusal, section, t)}
      onToggle={(on) => {
        if (on && !canPick) return;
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

function ServerChoices(props: ServerSectionProps): ReactNode {
  const t = useTranslate();
  const helpId = useId();
  const chosen = props.selectedServers === undefined ? undefined : new Set(props.selectedServers);
  const help =
    props.configuredMcpSelection !== undefined && props.servers.length > 0
      ? props.serverHelp
      : undefined;
  const deciding =
    props.serverSelectionPending === true || props.mappedCatalogStatus === "checking";
  return (
    <div className={styles.cmpRows}>
      <CatalogStatus
        loading={props.loading}
        failed={props.serversFailed === true}
        empty={props.servers.length === 0}
        pendingLabel={deciding ? t("chat.connectors.mcpMappedChecking") : undefined}
        failedLabel={t("chat.connectors.mcpLoadFailed")}
        emptyLabel={t("chat.connectors.noServers")}
        onRetry={props.onRetryServers}
      />
      {props.servers.map((server) => (
        <ServerChoiceRow
          key={server.name}
          describedBy={help === undefined ? undefined : helpId}
          server={server}
          checked={chosen?.has(server.name) ?? true}
          section={props}
        />
      ))}
      {help === undefined ? null : (
        <p id={helpId} className={styles.cmpEmpty}>
          {help}
        </p>
      )}
    </div>
  );
}

interface PodSwitchesProps {
  readonly pods: readonly PodChoice[];
  readonly boundPodId: string | undefined;
  readonly loading: boolean;
  readonly busy: boolean;
  /** The list could not be read: nothing new can be picked, but a held pick can still be removed. */
  readonly failed: boolean;
  readonly unavailableLabel: string;
  readonly emptyLabel: string;
  readonly failedLabel: string;
  readonly repairHint: string;
  readonly onChange: (id: string | null) => void;
  readonly onRetry: (() => void) | undefined;
}

// One keyed row per Pod: a held pick the list does not show (yet) is a row of its own with the same
// key, so it keeps its identity and focus when a read resolves it (#4698 review).
function podRows(props: PodSwitchesProps): readonly (PodChoice | { readonly id: string })[] {
  const { boundPodId, pods } = props;
  const unlisted = boundPodId !== undefined && !pods.some((pod) => pod.id === boundPodId);
  return unlisted ? [...pods, { id: boundPodId }] : pods;
}

function PodSwitches(props: PodSwitchesProps): ReactNode {
  const t = useTranslate();
  const rows = podRows(props);
  return (
    <div className={styles.cmpRows}>
      <CatalogStatus {...props} empty={rows.length === 0} />
      {rows.map((row) => {
        const bound = row.id === props.boundPodId;
        const pod = "ready" in row ? row : undefined;
        const canPick = !props.loading && admitsNewPick(props, row.id);
        return (
          <SwitchRow
            key={row.id}
            label={pod?.name ?? props.unavailableLabel}
            checked={bound}
            waiting={props.busy || (!bound && props.loading)}
            reading={props.loading}
            disabled={!bound && !canPick}
            tone={podTone(pod, props)}
            hint={podRowHint(pod, props, t)}
            onToggle={(on) => {
              if (!on || canPick) props.onChange(on ? row.id : null);
            }}
          />
        );
      })}
    </div>
  );
}

// Only a read list says that a Pod works or needs attention, in its dot and in its hint: one that
// is being read or could not be read says neither.
function podTone(
  pod: PodChoice | undefined,
  list: { readonly loading: boolean; readonly failed: boolean },
): McpServerChoice["state"] {
  if (list.failed || list.loading) return "idle";
  return pod?.ready === true ? "connected" : "attention";
}

function podRowHint(
  pod: PodChoice | undefined,
  props: Pick<PodSwitchesProps, "loading" | "failed" | "repairHint">,
  t: ReturnType<typeof useTranslate>,
): string | undefined {
  if (props.loading) return t("chat.connectors.checking");
  return pod === undefined || pod.ready || props.failed ? undefined : props.repairHint;
}

function jiraSnapshot(props: PodSectionProps): JiraPodSnapshot {
  return { pods: props.pods, loading: props.podsLoading, failed: props.podsFailed };
}

function PodSection(props: PodSectionProps): ReactNode {
  const t = useTranslate();
  return (
    <ConnectorSection title={t("chat.connectors.jira")} onManage={props.onManagePods}>
      <PodSwitches
        pods={props.pods}
        boundPodId={props.boundPodId}
        loading={props.podsLoading}
        failed={props.podsFailed}
        busy={props.busy}
        unavailableLabel={t("chat.jira.podUnavailable")}
        emptyLabel={t("chat.connectors.noPods")}
        failedLabel={t("chat.connectors.jiraLoadFailed")}
        repairHint={t("chat.jira.verifyRequired")}
        onChange={props.onPodChange}
        onRetry={props.onRetryPods}
      />
      <JiraAdministrationControl {...props} />
    </ConnectorSection>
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
  return (
    <ConnectorSection title={t("chat.connectors.github")} onManage={onManage}>
      <PodSwitches
        {...menu}
        onRetry={menu.onRetry}
        busy={busy}
        unavailableLabel={t("chat.connectors.githubUnavailable")}
        emptyLabel={t("githubPods.empty")}
        failedLabel={t("githubPods.loadFailed")}
        repairHint={t("chat.connectors.githubVerify")}
      />
    </ConnectorSection>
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
  readonly onClear: () => void;
}): ReactNode {
  const t = useTranslate();
  return (
    <button
      type="button"
      className={styles.cmpManage}
      aria-disabled={busy || undefined}
      onClick={() => {
        if (!busy) onClear();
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
  t: ReturnType<typeof useTranslate>,
): readonly ReactNode[] {
  const unavailable = t("chat.connectors.knowledgeUnavailable");
  return unlisted.map((key, index) => (
    <SwitchRow
      key={key}
      label={unlisted.length === 1 ? unavailable : `${unavailable} ${String(index + 1)}`}
      checked
      waiting={busy}
      reading={menu.loading}
      tone={podTone(undefined, menu)}
      hint={menu.loading ? t("chat.connectors.checking") : undefined}
      onToggle={() => {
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
  t,
}: {
  readonly menu: KnowledgePodSelectionMenu;
  readonly chosen: ReadonlySet<string>;
  readonly atLimit: boolean;
  readonly busy: boolean;
  readonly helpId: string;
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
          waiting={busy || (!on && menu.loading)}
          reading={menu.loading}
          disabled={!on && (menu.failed || !pod.ready || atLimit)}
          tone={podTone(pod, menu)}
          hint={knowledgePodHint(pod, menu, t)}
          describedBy={helpId}
          onToggle={(next) => {
            menu.onToggle(pod.id, next);
          }}
        />
      );
    }),
    ...unlistedKnowledgeRows(menu, unlisted, busy, t),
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
  const helpId = useId();
  const chosen = new Set([...menu.selected, ...(menu.held ?? [])]);
  const atLimit = chosen.size >= menu.limit;
  const { listed, unlisted } = knowledgeRows(menu, chosen);
  return (
    <ConnectorSection title={t("chat.connectors.knowledge")} onManage={onManage}>
      <div className={styles.cmpRows}>
        <CatalogStatus
          loading={menu.loading}
          failed={menu.failed}
          empty={listed.length + unlisted.length === 0}
          failedLabel={t("chat.connectors.knowledgeLoadFailed")}
          emptyLabel={t("chat.connectors.noKnowledgePods")}
          onRetry={menu.onRetry}
        />
        {knowledgeSwitchRows({ menu, chosen, atLimit, busy, helpId, t })}
        {unlisted.length > 1 ? (
          <ClearUnavailableButton
            busy={busy}
            onClear={() => {
              for (const key of unlisted) menu.onToggle(key, false);
            }}
          />
        ) : null}
      </div>
      {listed.length === 0 ? null : (
        <KnowledgePodHelp id={helpId} atLimit={atLimit} limit={menu.limit} />
      )}
    </ConnectorSection>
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
  const bound = props.pods.find((pod) => pod.id === boundPodId);
  // A stored grant is always shown as stored and stays revocable, whatever the Jira list says about
  // the Pod right now (#4698 review): a Pod its custody re-verifies is briefly not ready, and the
  // grant applies again once it is. A read list that shows the Pod not ready adds that state as a
  // hint. Switching it on requires the same confirmed snapshot as a new Jira Pod pick.
  const granted = props.jiraAdministrationEnabled === true;
  const waiting = granted && grantWaits(bound?.ready === true, props);
  const canSwitchOn = admitsJiraPick(jiraSnapshot(props), boundPodId);
  return (
    <>
      <SwitchRow
        label={t("chat.connectors.jiraAdministration")}
        checked={granted}
        waiting={props.busy || (!granted && props.podsLoading)}
        reading={props.podsLoading}
        disabled={!granted && !canSwitchOn}
        tone={podTone(bound, { loading: props.podsLoading, failed: props.podsFailed })}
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
            disabled={option.disabled}
            aria-disabled={busy || undefined}
            onClick={() => {
              if (!busy) mode.onChange(option.value);
            }}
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
        <ConnectorSection title={t("chat.connectors.pods")} onManage={undefined}>
          <p className={styles.cmpEmpty}>{t("chat.connectors.podsUnsupported")}</p>
        </ConnectorSection>
      ) : null}
      {props.podsUnsupported === true || props.knowledgeOnly === true ? null : (
        <PodSection {...props} />
      )}
      {props.knowledgeOnly === true || props.github === undefined ? null : (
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

interface ConnectorsPlace {
  readonly inMenu: boolean;
  readonly disclosure: ReturnType<typeof useContextDisclosure>;
  readonly press: () => void;
}

// In a composer row the button stands there while there is room, with a count while something is on;
// the plus menu always opens the same panel (design-system/components.html#composer).
function useConnectorsPlace(
  count: number,
  label: string,
  onOpen: ConnectorsMenuProps["onOpen"],
): ConnectorsPlace {
  const { reduced, plus } = useComposerControl({
    id: "connectors",
    width: count === 0 ? COMPOSER_ICON_WIDTH : COMPOSER_ICON_WIDTH + 14,
    always: true,
    menu: {
      label,
      icon: <ConnectorsIcon />,
      detail: count === 0 ? undefined : String(count),
      active: count > 0,
      onSelect: () => {
        press();
      },
    },
  });
  const inMenu = plus !== undefined && reduced;
  const disclosure = useContextDisclosure(inMenu ? plus : undefined, inMenu);
  const press = (): void => {
    if (!disclosure.open) onOpen?.();
    disclosure.toggle();
  };
  return { inMenu, disclosure, press };
}

/**
 * The per-Chat and per-run connector selection (owner decision 2026-11-02): one switch per
 * centrally configured MCP server and per Jira Pod. What is switched off is not offered to the
 * model at all: no tools, no context.
 */
export function ConnectorsMenu({ onOpen, ...input }: ConnectorsMenuProps): ReactNode {
  const t = useTranslate();
  const id = useId();
  const body =
    input.configuredMcpSelection === "explicit" && input.selectedServers === undefined
      ? { ...input, selectedServers: [] }
      : input;
  const count = menuConnectorCount(body);
  const label = t("chat.connectors.title");
  const { inMenu, disclosure, press } = useConnectorsPlace(count, label, onOpen);
  return (
    <div className={styles.cmpRoot} hidden={inMenu}>
      <button
        type="button"
        ref={disclosure.trigger}
        className={`${styles.cmpTrigger} ui-tip`}
        aria-label={count === 0 ? label : t("chat.connectors.active", { count })}
        data-tip={disclosure.open ? undefined : label}
        aria-controls={disclosure.open ? id : undefined}
        aria-expanded={disclosure.open}
        onClick={press}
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
            >
              <ConnectorsPanelBody {...body} />
            </section>,
            document.body,
          )
        : null}
    </div>
  );
}

"use client";
import { useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { CodingWorkbenchMode } from "@oscharko-dev/keiko-contracts";
import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
import { autonomyOptions } from "./autonomyOptions";
import { useContextDisclosure } from "./useContextDisclosure";
import type { McpServerChoice } from "./useMcpServerChoices";
import type { PodChoice } from "./useJiraPodChoices";
import { jiraFailureKey } from "./jiraFailureText";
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
  /** Absent: every enabled server is offered. */
  readonly selectedServers: readonly string[] | undefined;
  readonly pods: readonly PodChoice[];
  readonly boundPodId: string | undefined;
  readonly github?: GitHubPodSelectionMenu | undefined;
  /** Knowledge Pods a Coding run may read; several may be switched on at once. */
  readonly knowledge?: KnowledgePodSelectionMenu | undefined;
  /** Explicit selection for the currently bound Jira Pod; absent never grants administration. */
  readonly jiraAdministrationEnabled?: boolean | undefined;
  readonly onJiraAdministrationChange?: ((enabled: boolean) => void) | undefined;
  readonly loading: boolean;
  readonly busy: boolean;
  readonly failed: boolean;
  /** The closed code of the failed change, when it came with one: it decides the sentence. */
  readonly failureCode?: string | undefined;
  readonly mode?: ConnectorsMenuMode | undefined;
  readonly onServersChange: (selection: readonly string[] | null) => void;
  readonly onPodChange: (podId: string | null) => void;
  readonly onOpen?: () => void;
  readonly onManageServers?: (() => void) | undefined;
  readonly onManagePods?: (() => void) | undefined;
}

/**
 * The next server selection after one switch. Selecting every enabled server stores no selection
 * (`null`), so a server added centrally later is offered too; anything narrower is stored sorted.
 */
export function nextServerSelection(
  servers: readonly McpServerChoice[],
  selected: readonly string[] | undefined,
  name: string,
  on: boolean,
): readonly string[] | null {
  const known = servers.map((server) => server.name);
  const current = new Set((selected ?? known).filter((entry) => known.includes(entry)));
  if (on) current.add(name);
  else current.delete(name);
  if (known.every((entry) => current.has(entry))) return null;
  return [...current].sort((left, right) => left.localeCompare(right));
}

export function activeConnectorCount(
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
  hint,
  tone,
  describedBy,
  onToggle,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled: boolean;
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
      aria-describedby={describedBy}
      className={styles.cmpRow}
      disabled={disabled}
      onClick={() => onToggle(!checked)}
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
  "servers" | "selectedServers" | "loading" | "busy" | "onServersChange" | "onManageServers"
>;

type PodSectionProps = Pick<
  ConnectorsMenuProps,
  | "pods"
  | "boundPodId"
  | "loading"
  | "busy"
  | "failed"
  | "onPodChange"
  | "onManagePods"
  | "jiraAdministrationEnabled"
  | "onJiraAdministrationChange"
>;

type ConnectorsPanelBodyProps = Omit<ConnectorsMenuProps, "onOpen">;

function ServerSection(props: ServerSectionProps): ReactNode {
  const t = useTranslate();
  const chosen = props.selectedServers === undefined ? undefined : new Set(props.selectedServers);
  return (
    <section className={styles.cmpSection} aria-label={t("chat.connectors.mcp")}>
      <SectionHeader
        title={t("chat.connectors.mcp")}
        manageLabel={t("chat.connectors.manage")}
        onManage={props.onManageServers}
      />
      {props.servers.length === 0 && !props.loading ? (
        <p className={styles.cmpEmpty}>{t("chat.connectors.noServers")}</p>
      ) : null}
      {props.servers.map((server) => (
        <SwitchRow
          key={server.name}
          label={server.name}
          checked={chosen?.has(server.name) ?? true}
          disabled={props.busy}
          tone={server.state}
          hint={server.state === "attention" ? t("chat.connectors.attention") : undefined}
          onToggle={(on) =>
            props.onServersChange(
              nextServerSelection(props.servers, props.selectedServers, server.name, on),
            )
          }
        />
      ))}
    </section>
  );
}

interface PodSwitchesProps {
  readonly pods: readonly PodChoice[];
  readonly boundPodId: string | undefined;
  readonly loading: boolean;
  readonly busy: boolean;
  /** The list could not be read: nothing new can be picked, but a held pick can still be removed. */
  readonly failed?: boolean;
  readonly unavailableLabel: string;
  readonly emptyLabel: string;
  readonly repairHint: string;
  readonly onChange: (id: string | null) => void;
}

function PodSwitches(props: PodSwitchesProps): ReactNode {
  const unknownBound =
    props.boundPodId !== undefined && !props.pods.some((pod) => pod.id === props.boundPodId);
  return (
    <>
      {props.pods.length === 0 && !props.loading && !unknownBound ? (
        <p className={styles.cmpEmpty}>{props.emptyLabel}</p>
      ) : null}
      {unknownBound && !(props.loading && props.pods.length === 0) ? (
        <SwitchRow
          label={props.unavailableLabel}
          checked
          disabled={props.busy}
          tone="attention"
          onToggle={() => props.onChange(null)}
        />
      ) : null}
      {props.pods.map((pod) => {
        const bound = pod.id === props.boundPodId;
        return (
          <SwitchRow
            key={pod.id}
            label={pod.name}
            checked={bound}
            disabled={props.busy || (!bound && (props.failed === true || !pod.ready))}
            tone={pod.ready ? "connected" : "attention"}
            hint={pod.ready ? undefined : props.repairHint}
            onToggle={(on) => props.onChange(on ? pod.id : null)}
          />
        );
      })}
    </>
  );
}

function PodSection(props: PodSectionProps): ReactNode {
  const t = useTranslate();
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
        loading={props.loading}
        busy={props.busy}
        unavailableLabel={t("chat.jira.podUnavailable")}
        emptyLabel={t("chat.connectors.noPods")}
        repairHint={t("chat.jira.verifyRequired")}
        onChange={props.onPodChange}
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
  return (
    <section className={styles.cmpSection} aria-label={t("chat.connectors.github")}>
      <SectionHeader
        title={t("chat.connectors.github")}
        manageLabel={t("chat.connectors.manage")}
        onManage={onManage}
      />
      <PodSwitches
        {...menu}
        busy={busy}
        unavailableLabel={t("chat.connectors.githubUnavailable")}
        emptyLabel={t(menu.failed ? "githubPods.loadFailed" : "githubPods.empty")}
        repairHint={t("chat.connectors.githubVerify")}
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

// A chosen Pod the list cannot show (not read yet, or failed) stays chosen and removable, so it
// never goes to the server unseen (#4698). Only a first load with nothing listed hides it.
function HeldKnowledgePods({
  menu,
  chosen,
  busy,
}: {
  readonly menu: KnowledgePodSelectionMenu;
  readonly chosen: ReadonlySet<string>;
  readonly busy: boolean;
}): ReactNode {
  const t = useTranslate();
  if (menu.loading && menu.pods.length === 0) return null;
  const unlisted = [...chosen].filter((key) => !menu.pods.some((pod) => pod.id === key));
  const label = t("chat.connectors.knowledgeUnavailable");
  return unlisted.map((key, index) => (
    <SwitchRow
      key={key}
      label={unlisted.length === 1 ? label : `${label} ${String(index + 1)}`}
      checked
      disabled={busy}
      tone="attention"
      onToggle={() => {
        menu.onToggle(key, false);
      }}
    />
  ));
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
  return (
    <section className={styles.cmpSection} aria-label={t("chat.connectors.knowledge")}>
      <SectionHeader
        title={t("chat.connectors.knowledge")}
        manageLabel={t("chat.connectors.manage")}
        onManage={onManage}
      />
      {menu.failed ? (
        <p className={styles.cmpEmpty}>{t("chat.connectors.knowledgeLoadFailed")}</p>
      ) : null}
      {menu.pods.length === 0 && !menu.loading && !menu.failed ? (
        <p className={styles.cmpEmpty}>{t("chat.connectors.noKnowledgePods")}</p>
      ) : null}
      {menu.pods.map((pod) => {
        const on = chosen.has(pod.id);
        return (
          <SwitchRow
            key={pod.id}
            label={pod.name}
            checked={on}
            disabled={busy || (!on && (menu.failed || !pod.ready || atLimit))}
            tone={pod.ready ? "connected" : "attention"}
            hint={knowledgePodHint(pod, t)}
            describedBy={helpId}
            onToggle={(next) => {
              menu.onToggle(pod.id, next);
            }}
          />
        );
      })}
      <HeldKnowledgePods menu={menu} chosen={chosen} busy={busy} />
      {menu.pods.length === 0 ? null : (
        <KnowledgePodHelp id={helpId} atLimit={atLimit} limit={menu.limit} />
      )}
    </section>
  );
}

function JiraAdministrationControl(props: PodSectionProps): ReactNode {
  const t = useTranslate();
  const helpId = useId();
  if (props.boundPodId === undefined || props.onJiraAdministrationChange === undefined) return null;
  const ready = props.pods.some((pod) => pod.id === props.boundPodId && pod.ready);
  return (
    <>
      <SwitchRow
        label={t("chat.connectors.jiraAdministration")}
        checked={ready && props.jiraAdministrationEnabled === true}
        disabled={props.busy || props.loading || props.failed || !ready}
        describedBy={helpId}
        onToggle={props.onJiraAdministrationChange}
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
      <PodSection {...props} />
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
export function ConnectorsMenu({ onOpen, ...body }: ConnectorsMenuProps): ReactNode {
  const t = useTranslate();
  const id = useId();
  const disclosure = useContextDisclosure();
  const count = activeConnectorCount(
    body.servers,
    body.selectedServers,
    body.boundPodId,
    body.github?.boundPodId,
    body.knowledge?.selected.length,
  );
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
              aria-busy={body.loading || body.busy}
            >
              <ConnectorsPanelBody {...body} />
            </section>,
            document.body,
          )
        : null}
    </div>
  );
}

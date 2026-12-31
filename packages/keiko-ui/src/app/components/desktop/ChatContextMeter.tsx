"use client";

import { useId, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useContextDisclosure } from "./useContextDisclosure";
import type {
  ChatContextConnectorWire,
  ChatContextSegmentWire,
  ChatContextStatusWire,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { useLocale } from "@/lib/i18n";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { Icons } from "./Icons";
import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
import { COMPOSER_ICON_WIDTH } from "./composer/composerBarPlan";
import { useComposerControl } from "./composer/ComposerBar";
import styles from "./ChatContextMeter.module.css";

const ChevronIcon = Icons.chevronR;

const LockIcon = Icons.lock;
const UNCOMPACTED_SEGMENTS = new Set<ChatContextSegmentWire["id"]>([
  "system",
  "skill",
  "tools",
  "knowledge",
]);

export interface ChatContextMeterProps {
  readonly status: ChatContextStatusWire | undefined;
  readonly busy: boolean;
  readonly compacting: boolean;
  readonly error: boolean;
  readonly onCompact: () => void;
  readonly onRetry: () => void;
}

function contextTone(ratio: number | undefined): string {
  if (ratio === undefined) return "unknown";
  if (ratio >= 0.9) return "critical";
  if (ratio >= 0.8) return "warning";
  return "normal";
}

function ContextMetrics({ status }: { readonly status: ChatContextStatusWire }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const number = (value: number): string => value.toLocaleString(locale);
  const rows = [
    [t("chat.context.used"), number(status.estimatedInputTokens)],
    [t("chat.context.inputBudget"), number(status.inputBudgetTokens)],
    [t("chat.context.window"), number(status.contextWindowTokens)],
    [t("chat.context.outputReserve"), number(status.reservedOutputTokens)],
    [t("chat.context.safetyMargin"), number(status.safetyMarginTokens)],
  ];
  return (
    <dl className={styles.cmpMetrics}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

// ─── Window breakdown (field report 1.1.13) ──────────────────────────────────────────────────
// One bar over the whole window and one legend row per share, in the order the server stacks them.
// Input shares use the design system's categorical data colours; space that is not input (free,
// compaction buffer, reserves) is drawn neutral or hatched, never distinguished by colour alone.

function segmentLabel(
  t: I18nTranslate,
  segment: ChatContextSegmentWire,
  grounded: boolean,
): string {
  const labels: Record<ChatContextSegmentWire["id"], string> = {
    system: t("chat.context.segment.system"),
    skill: t("chat.context.segment.skill"),
    tools: t("chat.context.segment.tools"),
    summary: t("chat.context.segment.summary"),
    messages: t("chat.context.segment.messages"),
    knowledge: t("chat.context.segment.knowledge"),
    free: t(grounded ? "chat.context.segment.conversationFree" : "chat.context.segment.free"),
    "compaction-buffer": t("chat.context.segment.compactionBuffer"),
    "source-capacity": t("chat.context.segment.sourceCapacity"),
    "input-capacity-unavailable": t("chat.context.segment.inputUnavailable"),
    "output-reserve": t("chat.context.outputReserve"),
    "safety-margin": t("chat.context.safetyMargin"),
  };
  return labels[segment.id];
}

function segmentDetail(
  t: I18nTranslate,
  segment: ChatContextSegmentWire,
  status: ChatContextStatusWire,
): string | undefined {
  const count = segment.count ?? 0;
  if (segment.id === "messages" && count > 0)
    return t(count === 1 ? "chat.context.count.messages.one" : "chat.context.count.messages", {
      count,
    });
  if (segment.id === "summary" && count > 0)
    return t(count === 1 ? "chat.context.count.summary.one" : "chat.context.count.summary", {
      count,
    });
  const sources = status.knowledgeSources;
  if (segment.id !== "knowledge" || sources === undefined) return undefined;
  return t("chat.context.count.references", {
    sent: sources.sentReferenceCount,
    available: sources.availableReferenceCount,
  });
}

function visibleSegments(segments: readonly ChatContextSegmentWire[]): ChatContextSegmentWire[] {
  // An empty summary is noise; every other share stays listed so the window always adds up.
  return segments.filter((segment) => segment.id !== "summary" || segment.tokens > 0);
}

function SegmentBar({
  segments,
  window,
}: {
  readonly segments: readonly ChatContextSegmentWire[];
  readonly window: number;
}): ReactNode {
  return (
    <div className={styles.cmpBar} aria-hidden="true">
      {segments.map((segment) => (
        <span
          key={segment.id}
          className={styles.cmpBarSegment}
          data-segment={segment.id}
          style={{ flexGrow: segment.tokens / Math.max(1, window) }}
        />
      ))}
    </div>
  );
}

function CompactionProtection({ id }: { readonly id: ChatContextSegmentWire["id"] }): ReactNode {
  const t = useTranslate();
  if (!UNCOMPACTED_SEGMENTS.has(id)) return null;
  const label = t("chat.context.notCompacted");
  return (
    <span className={styles.cmpProtected} role="img" aria-label={label} title={label}>
      <LockIcon size={13} />
    </span>
  );
}

function SegmentRow({
  segment,
  status,
}: {
  readonly segment: ChatContextSegmentWire;
  readonly status: ChatContextStatusWire;
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const detail = segmentDetail(t, segment, status);
  const share = (segment.tokens / Math.max(1, status.contextWindowTokens)) * 100;
  return (
    <li className={styles.cmpLegendRow} data-segment={segment.id}>
      <span className={styles.cmpSwatch} data-segment={segment.id} aria-hidden="true" />
      <span className={styles.cmpLegendLabel}>
        {segmentLabel(t, segment, status.conversationInputBudgetTokens !== undefined)}
        <CompactionProtection id={segment.id} />
        {detail === undefined ? null : <span className={styles.cmpLegendDetail}>{detail}</span>}
      </span>
      <span className={styles.cmpLegendValue}>{segment.tokens.toLocaleString(locale)}</span>
      <span className={styles.cmpLegendShare}>
        {t("chat.context.percent", { percent: formatContextPercent(share, locale) })}
      </span>
    </li>
  );
}

function ConnectorRow({ connector }: { readonly connector: ChatContextConnectorWire }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const kind = t(
    (
      {
        jira: "chat.context.connector.jira",
        github: "chat.context.connector.github",
        mcp: "chat.context.connector.mcp",
        knowledge: "chat.context.connector.knowledge",
      } as const
    )[connector.kind],
  );
  const count = connector.toolCount;
  return (
    <li className={styles.cmpConnectorRow} data-kind={connector.kind}>
      <span className={styles.cmpLegendLabel}>
        {connector.name ?? kind}
        {connector.name === undefined ? null : (
          <span className={styles.cmpLegendDetail}>{kind}</span>
        )}
      </span>
      {count === undefined ? (
        <span className={styles.cmpLegendShare}>{t("chat.context.connector.idle")}</span>
      ) : (
        <>
          <span className={styles.cmpLegendShare}>
            {t(count === 1 ? "chat.context.connector.tools.one" : "chat.context.connector.tools", {
              count: count.toLocaleString(locale),
            })}
          </span>
          <span className={styles.cmpLegendValue}>
            {t("chat.context.connector.tokens", {
              tokens: (connector.tokens ?? 0).toLocaleString(locale),
            })}
          </span>
        </>
      )}
    </li>
  );
}

function ConnectorList({
  connectors,
}: {
  readonly connectors: readonly ChatContextConnectorWire[] | undefined;
}): ReactNode {
  const t = useTranslate();
  if (connectors === undefined || connectors.length === 0) return null;
  return (
    <>
      <h4 className={styles.cmpConnectorsHeading}>{t("chat.context.connectors")}</h4>
      <ul className={styles.cmpConnectors} aria-label={t("chat.context.connectors")}>
        {connectors.map((connector) => (
          <ConnectorRow key={`${connector.kind}:${connector.name ?? ""}`} connector={connector} />
        ))}
      </ul>
    </>
  );
}

function ContextBreakdown({
  status,
  segments,
}: {
  readonly status: ChatContextStatusWire;
  readonly segments: readonly ChatContextSegmentWire[];
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const shown = visibleSegments(segments);
  return (
    <>
      <p className={styles.cmpTotal}>
        {t("chat.context.total", {
          used: status.estimatedInputTokens.toLocaleString(locale),
          usable: status.inputBudgetTokens.toLocaleString(locale),
          window: status.contextWindowTokens.toLocaleString(locale),
        })}
      </p>
      <SegmentBar segments={shown} window={status.contextWindowTokens} />
      <ul className={styles.cmpLegend} aria-label={t("chat.context.breakdown")}>
        {shown.map((segment) => (
          <SegmentRow key={segment.id} segment={segment} status={status} />
        ))}
      </ul>
      <ConnectorList connectors={status.connectors} />
    </>
  );
}

// Compare the last provider measurement with that request's admission estimate.
// The current breakdown estimates the next request separately.
function lastRequestText(
  t: I18nTranslate,
  number: (value: number) => string,
  request: NonNullable<ChatContextStatusWire["lastRequest"]>,
): string {
  const tokens = number(request.promptTokens);
  if (!request.measured) return t("chat.context.lastRequestEstimated", { tokens });
  if (request.estimatedTokens === undefined || request.estimatedTokens === request.promptTokens) {
    return t("chat.context.lastRequestMeasured", { tokens });
  }
  return t("chat.context.lastRequestMeasuredWithEstimate", {
    tokens,
    estimated: number(request.estimatedTokens),
  });
}

function SourceCapacityWarning({ status }: { readonly status: ChatContextStatusWire }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const sources = status.knowledgeSources;
  const trimmed =
    sources !== undefined && sources.sentReferenceCount < sources.availableReferenceCount;
  return trimmed ? (
    <p className={styles.cmpWarning} role="note">
      {t("chat.context.referencesTrimmed", {
        sent: sources.sentReferenceCount.toLocaleString(locale),
        available: sources.availableReferenceCount.toLocaleString(locale),
      })}
    </p>
  ) : null;
}

function ContextNotes({ status }: { readonly status: ChatContextStatusWire }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const number = (value: number): string => value.toLocaleString(locale);
  const until =
    status.autoCompactionAtTokens === undefined
      ? undefined
      : Math.max(0, status.autoCompactionAtTokens - status.estimatedInputTokens);
  return (
    <>
      {status.lastRequest === undefined ? null : (
        <p className={styles.cmpHelp}>{lastRequestText(t, number, status.lastRequest)}</p>
      )}
      {until === undefined ? null : (
        <p className={styles.cmpHelp}>
          {t(
            status.conversationInputBudgetTokens === undefined
              ? "chat.context.untilCompaction"
              : "chat.context.untilConversationCompaction",
            { tokens: number(until) },
          )}
        </p>
      )}
    </>
  );
}

function ContextSummary({ status }: { readonly status: ChatContextStatusWire }): ReactNode {
  return (
    <>
      {status.segments === undefined ? (
        <ContextMetrics status={status} />
      ) : (
        <ContextBreakdown status={status} segments={status.segments} />
      )}
      <SourceCapacityWarning status={status} />
      <ContextFootnotes status={status} />
    </>
  );
}

function DeclaredInputLimit({ status }: { readonly status: ChatContextStatusWire }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const restricted = status.segments?.some(
    (segment) => segment.id === "input-capacity-unavailable" && segment.tokens > 0,
  );
  return status.inputLimitTokens === undefined || restricted !== true ? null : (
    <p className={styles.cmpHelp}>
      {t("chat.context.declaredInputLimit", {
        tokens: status.inputLimitTokens.toLocaleString(locale),
      })}
    </p>
  );
}

// Savings, pending compaction and the assumed-window hint, shared by both presentations.
function ContextFootnotes({ status }: { readonly status: ChatContextStatusWire }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const number = (value: number): string => value.toLocaleString(locale);
  return (
    <>
      {status.compaction === undefined ? null : (
        <p className={styles.cmpSavings}>
          {t(
            status.compaction.messagesCompacted === 1
              ? "chat.context.saved.one"
              : "chat.context.saved",
            {
              tokens: number(status.compaction.tokensSaved),
              count: number(status.compaction.messagesCompacted),
            },
          )}
        </p>
      )}
      {status.pendingCompaction === undefined ? null : (
        <p className={styles.cmpSavings}>
          {t("chat.context.pending", {
            before: number(status.pendingCompaction.tokensBefore),
            after: number(status.pendingCompaction.tokensAfter),
          })}
        </p>
      )}
      {status.contextWindowAssumed === true ? (
        <p className={styles.cmpHelp}>{t("chat.context.windowAssumed")}</p>
      ) : null}
    </>
  );
}

function AutomaticCompactionNote({
  status,
}: {
  readonly status: ChatContextStatusWire | undefined;
}): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const tokens = status?.conversationInputBudgetTokens;
  return (
    <p className={styles.cmpHelp}>
      {t(tokens === undefined ? "chat.context.automatic" : "chat.context.automaticGrounded", {
        tokens: tokens?.toLocaleString(locale) ?? "",
      })}
    </p>
  );
}

function SourcesPolicyNote({ status }: { readonly status: ChatContextStatusWire }): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const tokens = status.conversationInputBudgetTokens;
  return (
    <p className={styles.cmpHelp}>
      {t(
        tokens === undefined ? "chat.context.sourcesPolicy" : "chat.context.sourcesPolicyGrounded",
        { tokens: tokens?.toLocaleString(locale) ?? "" },
      )}
    </p>
  );
}

function ContextExplanation({
  status,
}: {
  readonly status: ChatContextMeterProps["status"];
}): ReactNode {
  const t = useTranslate();
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const toggle = (): void => {
    setExpanded(!expanded);
    reportClientDiagnostic("Keiko context explanation visibility changed.", {
      composerActivity: expanded ? "context-details-collapsed" : "context-details-expanded",
    });
  };
  return (
    <div className={styles.cmpExplanation}>
      <button
        type="button"
        className={styles.cmpDetailsToggle}
        aria-expanded={expanded}
        aria-controls={id}
        onClick={toggle}
      >
        <span className={styles.cmpChevron} aria-hidden="true">
          <ChevronIcon size={14} />
        </span>
        {t("chat.context.details")}
      </button>
      <div id={id} hidden={!expanded}>
        <p className={styles.cmpHelp}>{t("chat.context.estimate")}</p>
        <AutomaticCompactionNote status={status} />
        <p className={styles.cmpHelp}>{t("chat.context.retained")}</p>
        {status?.knowledgeSources === undefined ? null : <SourcesPolicyNote status={status} />}
        {status === undefined ? null : <ContextNotes status={status} />}
        {status === undefined ? null : <DeclaredInputLimit status={status} />}
      </div>
    </div>
  );
}

function ContextDetails(props: ChatContextMeterProps): ReactNode {
  const t = useTranslate();
  return (
    <>
      {props.status === undefined ? (
        <p>{t("chat.context.unavailable")}</p>
      ) : (
        <ContextSummary status={props.status} />
      )}
      {props.error ? (
        <p>
          <output>
            {t("chat.context.error")}{" "}
            <button type="button" onClick={props.onRetry}>
              {t("chat.context.retry")}
            </button>
          </output>
        </p>
      ) : null}
      <button
        type="button"
        className={styles.cmpCompact}
        disabled={props.busy || props.compacting || props.status?.canCompact !== true}
        onClick={props.onCompact}
      >
        {t(props.compacting ? "chat.context.compacting" : "chat.context.compact")}
      </button>
      {props.busy ? <p className={styles.cmpHelp}>{t("chat.context.wait")}</p> : null}
      <ContextExplanation status={props.status} />
    </>
  );
}

function ContextRing({
  percent,
  compacting,
  size = 20,
}: {
  readonly percent: number | undefined;
  readonly compacting: boolean;
  readonly size?: number;
}): ReactNode {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      aria-hidden="true"
      className={compacting ? styles.cmpSpinning : undefined}
    >
      <circle className={styles.cmpTrack} cx="12" cy="12" r="9" fill="none" strokeWidth="3" />
      <circle
        className={styles.cmpFill}
        cx="12"
        cy="12"
        r="9"
        fill="none"
        strokeWidth="3"
        pathLength="100"
        strokeDasharray="100"
        strokeDashoffset={100 - Math.min(100, percent ?? 0)}
        transform="rotate(-90 12 12)"
      />
    </svg>
  );
}

/** The meter's place in the row, and its panel, which the plus menu opens once the ring gave way. */
function useMeterPlace(
  percent: number | undefined,
  detail: string | undefined,
  active: boolean,
  compacting: boolean,
): { readonly reduced: boolean; readonly disclosure: ReturnType<typeof useContextDisclosure> } {
  const t = useTranslate();
  const { reduced, plus } = useComposerControl({
    id: "context",
    width: COMPOSER_ICON_WIDTH,
    menu: {
      label: t("chat.context.title"),
      icon: <ContextRing percent={percent} compacting={compacting} size={16} />,
      detail,
      active,
      onSelect: () => {
        disclosure.toggle();
      },
    },
  });
  const disclosure = useContextDisclosure(reduced ? plus : undefined, reduced);
  return { reduced, disclosure };
}

function meterWords(
  percent: string | undefined,
  t: ReturnType<typeof useTranslate>,
): { readonly label: string; readonly heading: string } {
  if (percent === undefined) {
    return { label: t("chat.context.unavailable"), heading: t("chat.context.title") };
  }
  return {
    label: t("chat.context.label", { percent }),
    heading: t("chat.context.heading", { percent }),
  };
}

export function ChatContextMeter(props: ChatContextMeterProps): ReactNode {
  const t = useTranslate();
  const locale = useLocale();
  const id = useId();
  const ratio = contextRatio(props.status);
  const tone = contextTone(ratio);
  const percent = ratio === undefined ? undefined : ratio * 100;
  const percentLabel = percent === undefined ? undefined : formatContextPercent(percent, locale);
  const { label, heading } = meterWords(percentLabel, t);
  const { reduced, disclosure } = useMeterPlace(
    percent,
    percentLabel === undefined ? undefined : `${percentLabel} %`,
    tone === "warning" || tone === "critical",
    props.compacting,
  );
  return (
    <div className={styles.cmpRoot} data-tone={tone} aria-busy={props.compacting} hidden={reduced}>
      <button
        type="button"
        ref={disclosure.trigger}
        className={styles.cmpTrigger}
        aria-label={label}
        title={label}
        aria-controls={disclosure.open ? id : undefined}
        aria-expanded={disclosure.open}
        onClick={disclosure.toggle}
      >
        <ContextRing percent={percent} compacting={props.compacting} />
      </button>
      {disclosure.open
        ? createPortal(
            <section
              ref={disclosure.panel}
              id={id}
              className={styles.cmpPanel}
              style={disclosure.position}
              aria-label={t("chat.context.title")}
            >
              <h3>{heading}</h3>
              <ContextDetails {...props} />
            </section>,
            document.body,
          )
        : null}
    </div>
  );
}

function formatContextPercent(percent: number, locale: string): string {
  if (percent > 0 && percent < 0.1) return `<${(0.1).toLocaleString(locale)}`;
  return percent.toLocaleString(locale, { maximumFractionDigits: 1 });
}

function contextRatio(status: ChatContextMeterProps["status"]): number | undefined {
  return status === undefined
    ? undefined
    : status.estimatedInputTokens / Math.max(1, status.inputBudgetTokens);
}

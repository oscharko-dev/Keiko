"use client";

import { formatClockTime } from "@/lib/format";
import type { CSSProperties, ReactElement } from "react";

import { useLocale } from "@/lib/i18n";
import {
  useOptionalWidgetTranslate,
  type OptionalWidgetTranslate,
  type WidgetMessageKey,
} from "@/lib/optional-widget-i18n";

import { useActivitySubscription, type ActivityEvent } from "../shared/activityBus";
import styles from "./TimelinePanel.module.css";

const KIND_COLOR: Record<ActivityEvent["type"], string> = {
  step: "var(--accent-cyan, #4fd1e5)",
  approval: "var(--accent-amber, #e7b84b)",
  approved: "var(--state-success, #55c68b)",
  rejected: "var(--state-danger, #e46b6b)",
  stopped: "var(--text-tertiary)",
  open: "var(--accent-violet, #9b8cf0)",
  run: "var(--accent-cyan, #4fd1e5)",
  delivery: "var(--state-success, #55c68b)",
};

const KIND_LABEL_KEYS: Record<ActivityEvent["type"], WidgetMessageKey> = {
  step: "activity.kind.step",
  approval: "activity.kind.approval",
  approved: "activity.kind.approved",
  rejected: "activity.kind.rejected",
  stopped: "activity.kind.stopped",
  open: "activity.kind.open",
  run: "activity.kind.run",
  delivery: "activity.kind.delivery",
};

function eventText(event: ActivityEvent, translate: OptionalWidgetTranslate): string {
  if (event.labelKey !== undefined) return translate(event.labelKey);
  return event.text ?? translate("activity.event.unknown");
}

function eventTime(time: number, locale: string): string {
  return formatClockTime(time, locale);
}

function TimelineEvent({
  event,
  translate,
}: {
  readonly event: ActivityEvent;
  readonly translate: OptionalWidgetTranslate;
}): ReactElement {
  const locale = useLocale();
  const style = { "--activity-color": KIND_COLOR[event.type] } as CSSProperties;
  return (
    <li className="tl-row" style={style}>
      <span className="tl-dot" aria-hidden="true" />
      <div className="tl-body">
        <span className={`visually-hidden ${styles.kind}`}>
          {translate(KIND_LABEL_KEYS[event.type])}
        </span>
        <span className="tl-text">{eventText(event, translate)}</span>
        <span className="tl-meta">
          {event.agent ?? event.tool ?? translate("activity.actor.workspace")}
          {" · "}
          <time dateTime={new Date(event.time).toISOString()}>{eventTime(event.time, locale)}</time>
        </span>
      </div>
    </li>
  );
}

export function TimelinePanel(): ReactElement {
  const events = useActivitySubscription();
  const translate = useOptionalWidgetTranslate();

  return (
    <section
      className={`${styles.lazyWidgetScope} tl`}
      role="log"
      aria-label={translate("activity.timeline.label")}
    >
      {events.length === 0 ? (
        <div className="tl-empty">
          <strong>{translate("activity.empty.title")}</strong>
          <span>{translate("activity.empty.description")}</span>
        </div>
      ) : (
        <ol className={styles.timeline}>
          {events.map((event, index) => (
            <TimelineEvent
              key={event.id ?? `${event.time}-${index}`}
              event={event}
              translate={translate}
            />
          ))}
        </ol>
      )}
    </section>
  );
}

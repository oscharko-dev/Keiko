"use client";
// What a person needs to know before they create the token: which kind, which permissions for
// which use, and where to create it. The permissions are the ones the connector's operations
// declare (docs/guides/connecting-github.md carries the same table).
import type { ReactNode } from "react";
import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";
import { ConnectorMessage } from "./ConnectorMessage";
import styles from "./connectors.module.css";
import { DisclosureSummary } from "../shared/DisclosureSummary";
import { githubTokenCreationUrl } from "./githubTokenUrl";

const READ_PERMISSIONS = [
  "githubPods.tokenGuide.read.pullRequests",
  "githubPods.tokenGuide.read.contents",
  "githubPods.tokenGuide.read.issues",
  "githubPods.tokenGuide.read.checks",
] as const satisfies readonly WidgetMessageKey[];

const WRITE_PERMISSIONS = [
  "githubPods.tokenGuide.write.pullRequests",
  "githubPods.tokenGuide.write.issues",
  "githubPods.tokenGuide.write.contents",
  "githubPods.tokenGuide.write.actions",
] as const satisfies readonly WidgetMessageKey[];

function PermissionList({
  heading,
  keys,
}: {
  readonly heading: WidgetMessageKey;
  readonly keys: readonly WidgetMessageKey[];
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <>
      <p className={styles.cmpTokenGuideHeading}>{t(heading)}</p>
      <ul className={styles.cmpTokenGuideList}>
        {keys.map((key) => (
          <li key={key}>{t(key)}</li>
        ))}
      </ul>
    </>
  );
}

export function GitHubTokenGuidance({ baseUrl }: { readonly baseUrl: string }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const href = githubTokenCreationUrl(baseUrl);
  return (
    <details className={styles.cmpTokenGuide}>
      <DisclosureSummary>{t("githubPods.tokenGuide.summary")}</DisclosureSummary>
      <ConnectorMessage
        tone="hint"
        details={
          <>
            <PermissionList heading="githubPods.tokenGuide.readHeading" keys={READ_PERMISSIONS} />
            <p>{t("githubPods.tokenGuide.checksNote")}</p>
            <PermissionList heading="githubPods.tokenGuide.writeHeading" keys={WRITE_PERMISSIONS} />
            <p>{t("githubPods.tokenGuide.access")}</p>
            {href === undefined ? null : (
              <p>
                <a href={href} className="sm-link" target="_blank" rel="noopener noreferrer">
                  {t("githubPods.tokenGuide.create")}
                </a>
              </p>
            )}
          </>
        }
      >
        {t("githubPods.tokenGuide.type")}
      </ConnectorMessage>
    </details>
  );
}

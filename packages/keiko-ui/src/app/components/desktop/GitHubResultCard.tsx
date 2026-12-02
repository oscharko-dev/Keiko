"use client";
import { useId, useRef, useState, type ReactNode } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { addGitHubPodRepository, notifyGitHubConnectorsChanged } from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";
import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";
import {
  gitHubPullRequestHref,
  gitHubResultCount,
  gitHubResultText,
  type GitHubResultRecord,
  type GitHubResultView,
  type GitHubScopeAdd,
} from "./github-result-view";
import styles from "./JiraChatTools.module.css";
import githubStyles from "./GitHubResults.module.css";

const ITEM_COUNTS: readonly (readonly [string, WidgetMessageKey])[] = [
  ["fileCount", "githubResults.fileCount"],
  ["commentCount", "githubResults.commentCount"],
  ["reviewCount", "githubResults.reviewCommentCount"],
  ["commitCount", "githubResults.commitCount"],
  ["additions", "githubResults.additions"],
  ["deletions", "githubResults.deletions"],
  ["byteCount", "githubResults.byteCount"],
  ["line", "githubResults.line"],
];

const STATES = new Map<string, WidgetMessageKey>([
  ["open", "githubResults.open"],
  ["closed", "githubResults.closed"],
  ["success", "githubResults.passed"],
  ["failure", "githubResults.failed"],
  ["error", "githubResults.failed"],
  ["cancelled", "githubResults.cancelled"],
  ["timed_out", "githubResults.timedOut"],
  ["pending", "githubResults.pending"],
  ["queued", "githubResults.pending"],
  ["in_progress", "githubResults.inProgress"],
  ["completed", "githubResults.completed"],
  ["skipped", "githubResults.skipped"],
  ["neutral", "githubResults.neutral"],
  ["approved", "githubResults.approved"],
  ["changes_requested", "githubResults.changesRequested"],
  ["commented", "githubResults.commented"],
  ["dismissed", "githubResults.dismissed"],
]);

function stateLabel(item: GitHubResultRecord): WidgetMessageKey | undefined {
  if (item.merged === true) return "githubResults.merged";
  if (item.draft === true) return "githubResults.draft";
  if (typeof item.resolved === "boolean")
    return item.resolved ? "githubResults.resolved" : "githubResults.unresolved";
  const state = item.conclusion ?? item.state ?? item.status;
  return typeof state === "string" ? STATES.get(state.toLowerCase()) : undefined;
}

function resultItemKey(item: GitHubResultRecord): string {
  return (
    gitHubResultText(item.id ?? item.path ?? item.commit) ??
    String(gitHubResultCount(item.number) ?? "combined-patch")
  );
}

function ItemHeading({
  item,
  repository,
}: {
  readonly item: GitHubResultRecord;
  readonly repository: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const number = gitHubResultCount(item.number);
  const name = gitHubResultText(item.title ?? item.name ?? item.path);
  const label = number === undefined ? name : `#${String(number)} ${name ?? ""}`.trimEnd();
  if (label === undefined) return null;
  const href = gitHubPullRequestHref(item, repository);
  return (
    <strong className={styles.cmpResultTitle}>
      {href === undefined ? (
        label
      ) : (
        <a href={href} target="_blank" rel="noopener noreferrer" className="sm-link">
          {label}
          <span className="sr-only"> {t("githubResults.newTab")}</span>
        </a>
      )}
    </strong>
  );
}

function ItemFacts({ item }: { readonly item: GitHubResultRecord }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const state = stateLabel(item);
  const author = gitHubResultText(item.author);
  const metadata = ITEM_COUNTS.flatMap(([field, key]) => {
    const count = gitHubResultCount(item[field]);
    return count === undefined ? [] : [t(key, { count })];
  });
  const facts = [state === undefined ? undefined : t(state), author, ...metadata].filter(
    (part) => part !== undefined,
  );
  return facts.length === 0 ? null : <p>{facts.join(" · ")}</p>;
}

function ResultItem({
  item,
  repository,
  paginated,
}: {
  readonly item: GitHubResultRecord;
  readonly repository: string | undefined;
  readonly paginated: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const body = gitHubResultText(item.text);
  const patch = gitHubResultText(item.patch);
  return (
    <li className={githubStyles.cmpEntry}>
      <ItemHeading item={item} repository={repository} />
      <ItemFacts item={item} />
      {body === undefined ? null : <p className={styles.cmpResultText}>{body}</p>}
      {patch === undefined ? null : (
        <details className={styles.cmpResultMore}>
          <summary>{t("githubResults.showDiff")}</summary>
          <pre className={githubStyles.cmpPatch}>
            <code>{patch}</code>
          </pre>
        </details>
      )}
      {item.patchState === "omitted" ? (
        <p>
          {t(item.type === "file" ? "githubResults.fileOmitted" : "githubResults.patchOmitted")}
        </p>
      ) : null}
      {paginated && item.patchState === "trimmed" ? <p>{t("githubResults.trimmed")}</p> : null}
    </li>
  );
}

const REFUSALS = new Map<string, WidgetMessageKey>([
  ["repository-outside-scope", "githubResults.outsideScope"],
  ["connector-scope-missing", "githubResults.scopeMissing"],
  ["github-diff-unavailable", "githubResults.diffRefused"],
  ["invalid-or-expired-token", "githubResults.tokenExpired"],
  ["missing-permission", "githubResults.permissionMissing"],
  ["primary-rate-limit", "githubResults.rateLimit"],
  ["secondary-rate-limit", "githubResults.rateLimit"],
  ["repository-unavailable", "githubResults.repositoryUnavailable"],
  ["sso-authorization-required", "githubResults.ssoRequired"],
]);

function ResultNotices({ view }: { readonly view: GitHubResultView }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const reason = view.reason === undefined ? undefined : REFUSALS.get(view.reason);
  return (
    <>
      {view.reason === undefined ? null : <p>{t(reason ?? "githubResults.refused")}</p>}
      {view.trimmed ? (
        <p>{t(view.more ? "githubResults.morePages" : "githubResults.trimmed")}</p>
      ) : null}
      {view.nativeRefused && view.reason !== "github-diff-unavailable" ? (
        <p>{t("githubResults.nativeRefused")}</p>
      ) : null}
      {view.hiddenContentCount > 0 ? (
        <p>{t("githubResults.hidden", { count: view.hiddenContentCount })}</p>
      ) : null}
    </>
  );
}

function AddRepository({ target }: { readonly target: GitHubScopeAdd }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locked = useRef(false);
  const [state, setState] = useState<"available" | "pending" | "added" | "failed">("available");
  const add = (): void => {
    if (locked.current || state === "added") return;
    locked.current = true;
    setState("pending");
    void addGitHubPodRepository(
      { id: target.podId, revision: target.expectedRevision },
      target.repository,
    )
      .then((result) => {
        if (result.status !== "saved") {
          setState("failed");
          return;
        }
        notifyGitHubConnectorsChanged();
        setState("added");
      })
      .catch((error: unknown) => {
        reportClientDiagnostic("GitHub repository scope addition failed.", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
        });
        setState("failed");
      })
      .finally(() => {
        locked.current = false;
      });
  };
  if (state === "added") return <output>{t("githubResults.scopeAdded")}</output>;
  return (
    <div className={styles.cmpActions}>
      <button
        type="button"
        className="lk-btn lk-btn-primary"
        onClick={add}
        disabled={state === "pending"}
      >
        {t("githubResults.addRepository", { repository: target.repository })}
      </button>
      {state === "failed" ? <p role="alert">{t("githubResults.scopeAddFailed")}</p> : null}
    </div>
  );
}

export function GitHubResultCard({
  view,
  currentGitHubPodId,
}: {
  readonly view: GitHubResultView;
  readonly currentGitHubPodId: string | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const headingId = useId();
  return (
    <section className={styles.cmpCard} aria-labelledby={headingId}>
      <h4 id={headingId} className={githubStyles.cmpHeading}>
        {t(view.title)}
      </h4>
      {view.repository === undefined ? null : <p>{view.repository}</p>}
      <ResultNotices view={view} />
      {view.items.length === 0 && view.reason === undefined ? (
        <p>{t("githubResults.empty")}</p>
      ) : null}
      {view.items.length === 0 ? null : (
        <ul className={styles.cmpResultItems} aria-label={t("githubResults.items")}>
          {view.items.map((row) => (
            <ResultItem
              key={resultItemKey(row)}
              item={row}
              repository={view.repository}
              paginated={view.more}
            />
          ))}
        </ul>
      )}
      {view.scopeAdd !== undefined && view.scopeAdd.podId === currentGitHubPodId ? (
        <AddRepository target={view.scopeAdd} />
      ) : null}
    </section>
  );
}

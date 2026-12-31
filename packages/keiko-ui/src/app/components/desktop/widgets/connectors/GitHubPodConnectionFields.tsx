"use client";

import { ConnectorMessage } from "./ConnectorMessage";
import { Button } from "../shared/Button";
// A GitHub Pod is created like a Jira Pod: label, base URL and token in one form. The token is
// write-only. It rides one verification request and is cleared from component state before that
// request starts; the saved connection is then selected for the repository choice.
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import type {
  GitHubConnectionFailure,
  GitHubConnectionIdentity,
  GitHubConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { removeGitHubConnection, saveGitHubConnection } from "@/lib/github-connectors-api";
import { bffRequestErrorKind } from "@/lib/http";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { GitHubTokenGuidance } from "./GitHubTokenGuidance";
import { TextField } from "./TextField";

const GITHUB_COM = "https://github.com";

/** What GitHub or Keiko answered, a refusal, or no answer: only then is the outcome unknown. */
export type GitHubSaveFailure = GitHubConnectionFailure | "refused" | "unanswered";

export function githubSaveFailure(error: unknown): GitHubSaveFailure {
  return error instanceof ApiError ? "refused" : "unanswered";
}

export interface NewGitHubConnection {
  readonly baseUrl: string;
  readonly token: string;
  readonly busy: boolean;
  readonly ready: boolean;
  readonly problem: GitHubSaveFailure | undefined;
  readonly setBaseUrl: (value: string) => void;
  readonly setToken: (value: string) => void;
  readonly connect: () => void;
}

function recordFailure(error: unknown): void {
  reportClientDiagnostic("GitHub connection request failed.", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    correlationId: error instanceof ApiError ? error.correlationId : undefined,
  });
}

export interface UnusedConnectionCleanup {
  /** A connection this form saved. */
  readonly track: (connection: GitHubConnectionView) => void;
  /** The connection the saved Pod uses; it stays. */
  readonly keep: (connectionId: string) => void;
  /** A connection the person removed by hand; nothing is left to clean up. */
  readonly forget: (connectionId: string) => void;
}

// A connection has no page of its own. One that a form saved and then left without a Pod would
// keep a stored token that no card shows, so the form removes it when it closes.
export function useUnusedConnectionCleanup(): UnusedConnectionCleanup {
  const created = useRef(new Map<string, GitHubConnectionView>());
  const kept = useRef<string | undefined>(undefined);
  const closed = useRef(false);
  const discard = (connection: GitHubConnectionView): void => {
    void removeGitHubConnection(connection).catch(recordFailure);
  };
  useEffect(() => {
    const saved = created.current;
    closed.current = false;
    return (): void => {
      closed.current = true;
      for (const connection of saved.values()) {
        if (connection.id !== kept.current) discard(connection);
      }
      saved.clear();
    };
  }, []);
  return {
    // A check that ends after the form is gone has nobody left to use its connection.
    track: (connection): void => {
      if (closed.current) discard(connection);
      else created.current.set(connection.id, connection);
    },
    keep: (connectionId): void => {
      kept.current = connectionId;
    },
    forget: (connectionId): void => {
      created.current.delete(connectionId);
    },
  };
}

export function useNewGitHubConnection(
  onConnected: (connection: GitHubConnectionView) => void,
): NewGitHubConnection {
  const [baseUrl, setBaseUrl] = useState(GITHUB_COM);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<NewGitHubConnection["problem"]>();
  const locked = useRef(false);
  const ready = baseUrl.trim().length > 0 && token.length > 0;
  const connect = (): void => {
    if (locked.current || !ready) return;
    locked.current = true;
    const secret = token;
    setToken("");
    setBusy(true);
    setProblem(undefined);
    void saveGitHubConnection(baseUrl.trim(), secret)
      .then((result) => {
        if (result.status === "saved") onConnected(result.connection);
        else setProblem(result);
      })
      .catch((error: unknown) => {
        recordFailure(error);
        setProblem(githubSaveFailure(error));
      })
      .finally(() => {
        locked.current = false;
        setBusy(false);
      });
  };
  return { baseUrl, token, busy, ready, problem, setBaseUrl, setToken, connect };
}

export function NewGitHubConnectionFields({
  draft,
  disabled,
}: {
  readonly draft: NewGitHubConnection;
  readonly disabled: boolean;
}): ReactNode {
  const prefix = useId();
  return (
    <>
      <TextField
        id={`${prefix}-url`}
        labelKey="atlassianConnectors.add.baseUrl"
        placeholderKey="githubPods.baseUrlPlaceholder"
        value={draft.baseUrl}
        onChange={draft.setBaseUrl}
        disabled={disabled}
      />
      <TextField
        id={`${prefix}-token`}
        labelKey="atlassianConnectors.add.token"
        placeholderKey="atlassianConnectors.add.tokenPlaceholder"
        hintKey="githubPods.tokenHint"
        type="password"
        autoComplete="new-password"
        value={draft.token}
        onChange={draft.setToken}
        disabled={disabled}
      />
      <GitHubTokenGuidance baseUrl={draft.baseUrl} />
    </>
  );
}

// A saved connection that no Pod uses holds a token for nothing, for example after the window was
// closed between the check and the Pod. The form that lists it is the place to remove it.
export function UnusedConnectionRemoval({
  connection,
  disabled,
  onRemoved,
}: {
  readonly connection: GitHubConnectionIdentity;
  readonly disabled: boolean;
  readonly onRemoved: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const remove = (): void => {
    setBusy(true);
    setFailed(false);
    void removeGitHubConnection(connection)
      .then(() => {
        onRemoved();
      })
      .catch((error: unknown) => {
        recordFailure(error);
        setFailed(true);
      })
      .finally(() => setBusy(false));
  };
  return (
    <>
      <div className="acx-actions">
        <Button type="button" variant="ghost" disabled={disabled || busy} onClick={remove}>
          {t("githubPods.removeUnusedConnection")}
        </Button>
      </div>
      {failed ? (
        <ConnectorMessage tone="danger">{t("githubPods.operationFailed")}</ConnectorMessage>
      ) : null}
    </>
  );
}

"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import type { UseWorkspaceResult } from "./hooks/useWorkspace.types";
import { localizedWindowTitle } from "./windows/WindowsRegistry";
import { relLabel } from "./windows/connectionUtils";
import type { AppWindow, ConnectingState, Connection } from "./windows/types";

interface ConnectAnnouncerProps {
  readonly outcome: UseWorkspaceResult["connectionOutcome"];
  readonly wins: readonly AppWindow[] | null;
  readonly connecting: ConnectingState | null;
  readonly conns: readonly Connection[];
}

// GEN-UI-KEYBOARD-011 — spell out the keyboard completion path so it is
// discoverable to screen-reader/keyboard users: Tab to a highlighted target
// window, then Enter (on the window or one of its connection ports) to
// complete, or Escape to cancel. Sighted users get the ws-connect-hint below.
function describeConnectStart(
  wins: readonly AppWindow[] | null,
  connecting: ConnectingState,
  t: I18nTranslate,
): string {
  const from = wins?.find((w) => w.id === connecting.from);
  const title =
    from === undefined ? t("workspace.connect.fallbackTitle") : localizedWindowTitle(t, from.type);
  return t("workspace.connect.start", { title });
}

function describeConnectEnd(
  wins: readonly AppWindow[] | null,
  conns: readonly Connection[],
  wasConnCount: number,
  t: I18nTranslate,
): string {
  if (conns.length <= wasConnCount) return t("workspace.connect.cancelled");
  const added = conns.at(-1);
  const a = added !== undefined ? wins?.find((w) => w.id === added.a) : undefined;
  const b = added !== undefined ? wins?.find((w) => w.id === added.b) : undefined;
  return a !== undefined && b !== undefined
    ? t("workspace.connect.connectedWith", { label: relLabel(a, b) })
    : t("workspace.connect.connected");
}

function describeConnectionOutcome(
  wins: readonly AppWindow[] | null,
  outcome: NonNullable<UseWorkspaceResult["connectionOutcome"]>,
  t: I18nTranslate,
): string {
  if (outcome.kind === "pending") return t("scope.connect.connecting");
  if (outcome.kind === "cancelled") return t("workspace.connect.cancelled");
  if (outcome.kind === "not-connected") return t("workspace.connect.notConnected");
  if (outcome.kind === "rejected") return t("scope.connect.error");
  const a = wins?.find((win) => win.id === outcome.fromId);
  const b = wins?.find((win) => win.id === outcome.toId);
  return a !== undefined && b !== undefined
    ? t("workspace.connect.connectedWith", { label: relLabel(a, b) })
    : t("workspace.connect.connected");
}

// The click-to-connect state machine is otherwise purely visual (crosshair
// cursor, rubber-band path, valid/invalid window rings). This visually-hidden
// live region announces start, completion and cancellation of a connect flow
// for screen-reader users (audit C298/C004).
export function ConnectAnnouncer({
  wins,
  connecting,
  conns,
  outcome,
}: ConnectAnnouncerProps): ReactNode {
  const t = useTranslate();
  const [message, setMessage] = useState("");
  const prevConnecting = useRef<ConnectingState | null>(null);
  const prevConnsLen = useRef(conns.length);
  const prevOutcome = useRef<UseWorkspaceResult["connectionOutcome"]>(undefined);

  useEffect(() => {
    const was = prevConnecting.current;
    prevConnecting.current = connecting;
    const wasLen = prevConnsLen.current;
    prevConnsLen.current = conns.length;
    if (
      outcome !== undefined &&
      prevOutcome.current !== outcome &&
      (outcome.kind !== "pending" || connecting === null)
    ) {
      prevOutcome.current = outcome;
      setMessage(describeConnectionOutcome(wins, outcome, t));
      return;
    }
    if (was === null && connecting !== null) {
      setMessage(describeConnectStart(wins, connecting, t));
      return;
    }
    if (was !== null && connecting === null) {
      setMessage(describeConnectEnd(wins, conns, wasLen, t));
    }
  }, [connecting, conns, wins, outcome, t]);

  return (
    <div className="sr-only" aria-live="polite">
      {message}
    </div>
  );
}

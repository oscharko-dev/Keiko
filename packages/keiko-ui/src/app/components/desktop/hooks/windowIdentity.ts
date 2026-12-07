import type { WindowType } from "../windows/WindowsRegistry";
import type { AppWindow } from "../windows/types";

/**
 * Window types that exist at most once per identity value: opening the same identity again focuses
 * the open window instead of stacking a duplicate. The value lives in the named cfg key.
 */
const WINDOW_IDENTITY_CFG_KEYS = {
  chat: "chatId",
  qiRun: "runId",
  // One Help window per topic: a second help click on the same window focuses the open guide.
  help: "topic",
} as const satisfies Partial<Record<WindowType, string>>;

export type IdentifiedWindowType = keyof typeof WINDOW_IDENTITY_CFG_KEYS;
export type WindowIdentityCfgKey = (typeof WINDOW_IDENTITY_CFG_KEYS)[IdentifiedWindowType];

export interface WindowIdentity {
  readonly type: IdentifiedWindowType;
  readonly key: WindowIdentityCfgKey;
  readonly value: string;
}

function isIdentifiedWindowType(type: WindowType): type is IdentifiedWindowType {
  return Object.hasOwn(WINDOW_IDENTITY_CFG_KEYS, type);
}

/** The identity a window of `type` with `cfg` carries, or `null` when it has none. */
export function windowIdentity(
  type: WindowType,
  cfg: AppWindow["cfg"] | undefined,
): WindowIdentity | null {
  if (!isIdentifiedWindowType(type)) return null;
  const key = WINDOW_IDENTITY_CFG_KEYS[type];
  const value = cfg?.[key];
  return typeof value === "string" && value.length > 0 ? { type, key, value } : null;
}

/** The open window that already carries `identity`, if any. */
export function findWindowByIdentity<W extends Pick<AppWindow, "type" | "cfg">>(
  wins: readonly W[],
  identity: WindowIdentity,
): W | undefined {
  return wins.find((win) => win.type === identity.type && win.cfg[identity.key] === identity.value);
}

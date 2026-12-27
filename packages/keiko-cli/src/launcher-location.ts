import { Buffer } from "node:buffer";
import { lstatSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import {
  assertShortcutDataContained,
  firstLinkOn,
  isNetworkPath,
  linkedShortcutProjectError,
} from "./launcher-paths.js";
import { isShortcutLocationToken, LauncherError } from "./launcher-platforms.js";
import {
  assertStartFolders,
  assertStateDirOutsideStartFolder,
  DEFAULT_STATE_DIR_NAME,
  resolveContainedStateDir,
} from "./state-paths.js";
import { assertShortcutGuardIndependent } from "./ui-lifecycle-guard.js";

const RENEW_SHORTCUT_STEPS =
  "From your project folder, run `keiko launcher remove` and then `keiko launcher install`.";
export const RENEW_SHORTCUT = `This shortcut names no data folder. ${RENEW_SHORTCUT_STEPS}`;
export const RENEW_WINDOWS_SCRIPT_SHORTCUT = `This shortcut relies on the Windows file association for its JavaScript file. With Windows Script Host it does not start Keiko. ${RENEW_SHORTCUT_STEPS}`;

export interface ShortcutDataFolders {
  readonly stateDir: string;
  readonly uiDataDir: string | null;
}

interface ShortcutLocation extends ShortcutDataFolders {
  readonly cwd: string;
  readonly usesDefaultState: boolean;
}

export interface ShortcutInvocation {
  readonly cwd: string;
  readonly startArgs: readonly string[];
}

function invalidLocation(): LauncherError {
  return new LauncherError(
    "SHORTCUT_LOCATION_INVALID",
    "keiko start: the shortcut's folder information is invalid. Renew the shortcut from your project folder.",
  );
}

function localAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" && isAbsolute(value) && !isNetworkPath(value) && !value.includes("\0")
  );
}

export function decodeShortcutLocation(token: string | undefined): ShortcutLocation {
  if (token === undefined || !isShortcutLocationToken(token)) throw invalidLocation();
  const bytes = Buffer.from(token, "base64url");
  if (bytes.toString("base64url") !== token) throw invalidLocation();
  let tuple: unknown;
  try {
    tuple = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw invalidLocation();
  }
  return parseLocationFields(tuple);
}

function parseLocationFields(tuple: unknown): ShortcutLocation {
  if (!Array.isArray(tuple) || tuple.length !== 4) throw invalidLocation();
  const [cwd, stateDir, usesDefaultState, uiDataDir] = tuple as readonly unknown[];
  if (
    !localAbsolutePath(cwd) ||
    !localAbsolutePath(stateDir) ||
    typeof usesDefaultState !== "boolean" ||
    (uiDataDir !== null && !localAbsolutePath(uiDataDir))
  )
    throw invalidLocation();
  return { cwd, stateDir, usesDefaultState, uiDataDir };
}

type ShortcutFolder = "project folder" | "state folder" | "UI data folder";

function linkedFolderError(label: ShortcutFolder): LauncherError {
  if (label === "project folder") return linkedShortcutProjectError();
  const setting = label === "state folder" ? "KEIKO_STATE_DIR" : "KEIKO_UI_DATA_DIR";
  return new LauncherError(
    "SHORTCUT_FOLDER_LINKED",
    `keiko: the ${label} uses a link. Set ${setting} to the real folder and try again.`,
  );
}

function checkDirectory(dir: string, label: ShortcutFolder, mustExist: boolean): void {
  const entry = lstatSync(dir, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink() === true) throw linkedFolderError(label);
  if (entry?.isDirectory() === true || (entry === undefined && !mustExist)) return;
  const problem = entry === undefined ? "missing" : "not a regular directory";
  throw new LauncherError(
    "SHORTCUT_FOLDER_UNAVAILABLE",
    `keiko launcher: the ${label} is ${problem}. Restore the folder, or delete the old shortcut and run keiko launcher install from your project folder.`,
  );
}

export function assertShortcutLocation(
  location: ShortcutLocation,
  home: string,
  mustExist: boolean,
): void {
  const { cwd, stateDir, usesDefaultState, uiDataDir } = location;
  if (
    !localAbsolutePath(cwd) ||
    (usesDefaultState && resolve(cwd, DEFAULT_STATE_DIR_NAME) !== stateDir)
  ) {
    throw invalidLocation();
  }
  if (process.platform === "win32" && firstLinkOn(cwd) !== undefined) {
    throw linkedShortcutProjectError();
  }
  assertShortcutDataContained(home, stateDir);
  resolveContainedStateDir(cwd, {}, home, stateDir);
  if (uiDataDir !== null) assertShortcutDataContained(home, uiDataDir);
  assertStateDirOutsideStartFolder(cwd, stateDir, { KEIKO_UI_DATA_DIR: uiDataDir ?? undefined });
  checkDirectory(cwd, "project folder", true);
  checkDirectory(stateDir, "state folder", mustExist);
  if (uiDataDir !== null) checkDirectory(uiDataDir, "UI data folder", true);
}

export function shortcutUiDataDir(env: EnvSource): string | null {
  return env.KEIKO_UI_DATA_DIR === "" ? null : (env.KEIKO_UI_DATA_DIR ?? null);
}

/** A shell-safe transport. Decoding it never grants authority to use a folder. */
export function shortcutLocationForInstall(
  cwd: string,
  stateDir: string,
  env: EnvSource,
  home: string,
): string {
  const usesDefaultState =
    !env.KEIKO_STATE_DIR && stateDir === resolve(cwd, DEFAULT_STATE_DIR_NAME);
  const uiDataDir = shortcutUiDataDir(env);
  assertShortcutLocation({ cwd, stateDir, usesDefaultState, uiDataDir }, home, false);
  assertShortcutGuardIndependent(stateDir, uiDataDir, home);
  return Buffer.from(JSON.stringify([cwd, stateDir, usesDefaultState, uiDataDir]), "utf8").toString(
    "base64url",
  );
}

export function recheckShortcutLocation(
  cwd: string,
  stateDir: string,
  env: EnvSource,
  home: string,
): void {
  assertShortcutLocation(
    { cwd, stateDir, usesDefaultState: false, uiDataDir: shortcutUiDataDir(env) },
    home,
    true,
  );
  assertStartFolders(cwd, stateDir, env);
}

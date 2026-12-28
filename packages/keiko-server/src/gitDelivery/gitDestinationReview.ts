// Where a push, fetch or pull goes, as a person reads it before they confirm: Chat's cards and the
// Git window's confirmation show one destination by one rule.
import {
  CHAT_GIT_DESTINATION_MAX_CHARS,
  markedCharacter,
  withHiddenCharactersMarked,
} from "@oscharko-dev/keiko-contracts/runtime/chat-tool-authority";
import { ambiguousRemoteAuthority, isAdmittedPushDestination } from "@oscharko-dev/keiko-git";
import {
  GitWorktreeReadError,
  readGitPushRemoteUrls,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import { domainToASCII } from "node:url";
import type { UiHandlerDeps } from "../deps.js";

/** The URLs Git resolves for a remote, or why they cannot be shown unambiguously. */
export type GitDestinations = readonly string[] | "too-long" | "ambiguous";

/** Why a destination is refused before anyone is asked. */
export type GitDestinationRefusal =
  "destination-too-long" | "destination-ambiguous" | "destination-not-allowed" | "no-remote";

/**
 * Where a push to this remote goes, as Git resolves it now: every push URL, read without a
 * credential. More addresses than one bounded read holds are too long to show; an answer that does
 * not read as addresses (an empty one, a carriage return) cannot be shown unambiguously.
 */
export async function readPushDestinations(
  read: Parameters<typeof readGitPushRemoteUrls>[0],
  remoteAlias: string,
): Promise<GitDestinations> {
  try {
    return await readGitPushRemoteUrls(read, remoteAlias);
  } catch (error) {
    if (!(error instanceof GitWorktreeReadError)) throw error;
    if (error.reason === "truncated") return "too-long";
    if (error.reason === undefined) return "ambiguous";
    throw error;
  }
}

// Git's own reading of a remote address: a URL has "scheme://"; otherwise a colon before the first
// slash makes it the scp form "[user@]host:path", unless it is a drive on Windows ("c:/x" is the
// ssh host "c" elsewhere); anything else is a local path. In the scp form the login ends at the
// first colon, unless it is bracketed ("[::1]:path", "user@[::1]:path"), and ssh connects to the
// host after the login's last "@".
const URL_FORM = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//u;
const CURL_URL = /^(?:https?|ftps?):\/\//iu;
const SCP_FORM = /^((?:[^/[\]]*@)?\[[^\]/]*\]|[^:/[\]]+):(.*)$/u;
const BRACKET = /[[\]]/u;
const DRIVE_PATH = /^[A-Za-z]:[\\/]/u;

const NON_ASCII = /[^\u0020-\u007E]/gu;
const PRINTABLE_ASCII = /^[\u0020-\u007E]*$/u;

/**
 * A push URL as a person reads it: host and path, never a user name, password, query or fragment.
 * A character that would hide or reorder the text shows as a mark naming its code point, so a
 * destination cannot hide or reorder its host. Undefined when Git's host cannot be shown
 * unambiguously.
 */
export function pushDestinationText(
  url: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  return destinationOf(url, platform);
}

/** Every character outside printable ASCII shown as its mark, in one pass. */
function withNonAsciiMarked(text: string): string {
  return text.replace(NON_ASCII, (character) => markedCharacter(character));
}

/**
 * A browser URL parser reads a backslash as "/" and drops a tab or a zero-width mark; Git passes
 * them on as written. Such a URL is read as Git reads it, so the card names no other host.
 */
function rewrittenByUrlParser(url: string): boolean {
  return url.includes("\\") || withHiddenCharactersMarked(url) !== url;
}

/**
 * An scp address with a bracket before its colon that is not a bracketed host: Git ends a host that
 * starts with "[" at the first "]", so the card could not name Git's host unambiguously.
 */
function strayScpBracket(url: string): boolean {
  const slash = url.indexOf("/");
  const authority = slash === -1 ? url : url.slice(0, slash);
  const colon = authority.indexOf(":");
  return colon !== -1 && BRACKET.test(authority.slice(0, colon));
}

function destinationOf(url: string, platform: NodeJS.Platform): string | undefined {
  if (URL_FORM.test(url)) return urlDestination(url);
  const scp = platform === "win32" && DRIVE_PATH.test(url) ? null : SCP_FORM.exec(url);
  if (scp === null) return strayScpBracket(url) ? undefined : withHiddenCharactersMarked(url);
  const [, login = "", path = ""] = scp;
  // "evil:x@github.com:team/r.git" goes to the host "evil": a path with an "@" of its own reads as
  // another login, so the card could not name Git's host unambiguously.
  if (path.includes("@")) return undefined;
  return `${asciiHost(login.slice(login.lastIndexOf("@") + 1))}:${withHiddenCharactersMarked(path)}`;
}

/** A "scheme://" address as the transport Git hands it to reads it. */
function urlDestination(url: string): string | undefined {
  if (ambiguousRemoteAuthority(url)) return undefined;
  if (!CURL_URL.test(url)) return sshHostAndPath(url);
  const parsed = rewrittenByUrlParser(url) ? null : URL.parse(url);
  if (parsed === null) return withNonAsciiMarked(hostAndPath(url));
  return parsed.host === "" ? parsed.pathname : parsed.host + parsed.pathname;
}

/**
 * A URL Git hands to ssh or its own transport, as they read it: the host is everything before the
 * first "/" after the login (the authority is unambiguous here), and the path is sent as written,
 * query and fragment included.
 */
function sshHostAndPath(url: string): string {
  const address = url.slice(url.indexOf("://") + 3);
  const slash = address.indexOf("/");
  const authority = slash === -1 ? address : address.slice(0, slash);
  const path = slash === -1 ? "" : address.slice(slash);
  return (
    asciiHost(authority.slice(authority.lastIndexOf("@") + 1)) + withHiddenCharactersMarked(path)
  );
}

/** A URL read as Git and curl read it: the login ends at the authority's last "@". */
function hostAndPath(url: string): string {
  const address = url.slice(url.indexOf("://") + 3);
  const authorityEnd = address.search(/[/?#]/u);
  const authority = authorityEnd === -1 ? address : address.slice(0, authorityEnd);
  const rest = address.slice(authority.lastIndexOf("@") + 1);
  const queryStart = rest.search(/[?#]/u);
  return queryStart === -1 ? rest : rest.slice(0, queryStart);
}

/**
 * A host as an address bar shows it: an international name in its ASCII form, so a look-alike
 * letter (a Cyrillic "і" in "gіthub.com") never reads as the host it imitates.
 */
function asciiHost(host: string): string {
  if (PRINTABLE_ASCII.test(host)) return host;
  const ascii = withHiddenCharactersMarked(host) === host ? domainToASCII(host) : "";
  return ascii === "" ? withNonAsciiMarked(host) : ascii;
}

export type GitDestinationReview =
  | { readonly urls: readonly string[]; readonly preview: string }
  | { readonly reason: GitDestinationRefusal };

/**
 * Every destination, in full: a push, fetch or pull to a destination the card cannot show whole and
 * unambiguously is refused, so the person never approves an address, or a second address, they
 * could not read.
 */
export function reviewDestinations(
  redactor: UiHandlerDeps["redactor"],
  urls: GitDestinations,
  direction: "push" | "fetch",
): GitDestinationReview {
  if (urls === "too-long") return { reason: "destination-too-long" };
  if (urls === "ambiguous") return { reason: "destination-ambiguous" };
  const shown = urls.map((url) => pushDestinationText(url));
  if (shown.includes(undefined)) return { reason: "destination-ambiguous" };
  // The push executor's own admission rule: an address it would refuse is refused before the card.
  if (direction === "push" && !urls.every((url) => isAdmittedPushDestination(url)))
    return { reason: "destination-not-allowed" };
  const redacted = redactor(shown.join(", "));
  const preview = typeof redacted === "string" ? redacted : "";
  if (preview === "") return { reason: "no-remote" };
  if (preview.length > CHAT_GIT_DESTINATION_MAX_CHARS) return { reason: "destination-too-long" };
  return { urls, preview };
}

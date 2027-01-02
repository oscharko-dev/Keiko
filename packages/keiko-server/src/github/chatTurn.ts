import type { EditorAgentGovernedAuthorityReference } from "@oscharko-dev/keiko-contracts";
import {
  isGitHubPausedSearchPage,
  type GitHubReviewLanguage,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import {
  parseGitHubPullLink,
  foreignGitHubPullLink,
  isBoundGitHubWebOrigin,
  githubRepositorySlug,
  type GitHubEverydayWriteInput,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ChatMessage } from "../store/index.js";
import type { UiHandlerDeps } from "../deps.js";
import { localConnectorPodOwnerDigest } from "../connector-pod-lifecycle.js";
import type { AcceptedJiraChatTurn } from "../atlassian/jiraChatAuthority.js";
import { chatApprovalContinuationIsLive } from "../chat-approval-continuation-state.js";
import { admitChatToolModelCall } from "../chat-tool-approvals.js";
import { bindChatToolCatalog, ChatToolTurn, requireChatToolModel } from "../chat-tool-turn.js";
import { chatTurnDeadlineSignal } from "../chat-tool-turn-deadline.js";
import { correlationIdOrUnknown } from "../correlation.js";
import type { ManagedProviderCatalog } from "../tool-catalog/managedProviderCatalog.js";
import type { GitHubCatalogConsumer, GitHubCatalogContext } from "./chatCatalogRuntime.js";
import {
  gitHubChatGuidance,
  githubCatalogAdmission,
  githubCatalogConsumer,
} from "./chatCatalogRuntime.js";
import {
  createGitHubChatAuthority,
  githubChatSubjectDigest,
  recordGitHubChatSourceError,
} from "./chatAuthority.js";
import type { ResolvedGitHubPod } from "./podRuntime.js";
import { createGitHubChatReviews } from "./chatReviews.js";
import { githubWriteTargetText } from "./chatWriteEffect.js";
import type { GitHubWaitForConsent } from "./reviewApproval.js";

import type { GitHubChatReviewRequest } from "./reviewIntent.js";

type GitHubTurnDeps = Pick<
  UiHandlerDeps,
  | "diagnostics"
  | "githubPods"
  | "githubChatCatalog"
  | "gatewayConfig"
  | "contextProfileForModel"
  | "contextProfile"
  | "store"
  | "serverPrincipal"
  | "agentAuthorityRegistry"
  | "autonomousDeliveryDeploymentCeiling"
  | "chatToolTurnBudget"
>;

type SourceAuthority = ReturnType<typeof createGitHubChatAuthority>;
type Minted = Extract<ReturnType<SourceAuthority["mint"]>, { ok: true }>;
type Prepared = Extract<ReturnType<SourceAuthority["prepare"]>, { ok: true }>;
interface ActiveGitHubSource {
  readonly context: GitHubCatalogContext;
  readonly authority: Minted;
  readonly sourceAuthority: SourceAuthority;
  readonly setReviewConsent: (wait: GitHubWaitForConsent) => void;
}
export interface GitHubChatSource {
  readonly managed: ManagedProviderCatalog<GitHubCatalogConsumer>;
  readonly reviewLanguage: GitHubReviewLanguage;
  readonly prepare: (turn: AcceptedJiraChatTurn) => Prepared | undefined;
  readonly accept: (
    turn: AcceptedJiraChatTurn,
    prepared: Prepared,
    reference: EditorAgentGovernedAuthorityReference,
  ) => void;
  readonly active: () => ActiveGitHubSource | undefined;
  readonly activateStandalone: (turn: AcceptedJiraChatTurn) => ActiveGitHubSource | undefined;
  readonly setReviewConsent: (wait: GitHubWaitForConsent) => void;
  readonly hasRead: () => boolean;
  /**
   * The chat's stored history holds a GitHub read from an earlier turn. Earlier answers and receipts
   * may carry that content to the model although the read itself is not replayed, so it counts like
   * a read in this turn: no write is offered or admitted on its strength.
   */
  readonly retainsObservations: () => boolean;
}

/** Any stored GitHub result counts, also one the bounded window or a summary may have reduced. */
function holdsGitHubObservation(message: ChatMessage): boolean {
  return (
    message.toolTranscript?.exchanges.some(
      (exchange) => exchange.result?.toolRef?.canonicalId.startsWith("keiko.github.") === true,
    ) === true
  );
}

/**
 * True while an earlier message of the Chat holds a GitHub result; the current one is excluded.
 * The stored history of earlier messages does not change during a turn, so the decision is read
 * once and reused: previewing every write tool of a prompt costs one history read, not one each.
 */
export function chatRetainsGitHubObservations(
  store: Pick<GitHubTurnDeps["store"], "listMessages">,
  message: Pick<ChatMessage, "id" | "chatId">,
): () => boolean {
  let decided: boolean | undefined;
  return (): boolean => {
    decided ??= store
      .listMessages(message.chatId)
      .some((entry) => entry.id !== message.id && holdsGitHubObservation(entry));
    return decided;
  };
}

const URL_TEXT = /https:\/\/[^\s<>()[\]"`]+/giu;
// A Markdown link and its label are one reference to the linked pull request.
// Bounded and without nested brackets, so the match cannot backtrack over a long message.
const MARKDOWN_LINK = /\[[^\][]{0,512}\]\(https:\/\/[^\s)]{1,2048}\)/giu;
// An owner is at most 39 characters and a repository at most 100. The bounds also keep the scan
// linear: without them a long run such as "a-a-a-…" is rescanned from every hyphen.
const SLUG_TEXT = /\b[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}\b/giu;
/** A message names at most this many distinct repositories that are compared with the link. */
const NAMED_REPOSITORIES_MAX = 64;
// "#8", "PR 8", "PR-8", "pull request no. 8", "Pull Request Nr. 8", "pull requests 8".
const NUMBER_WORD = String.raw`(?:#|prs?[\s-]{0,2}#?|pull(?:[\s-]+requests?)?\s{0,2}#?)\s{0,2}(?:(?:nr\.?|no\.?|number|nummer)\s{0,2})?`;

function escaped(text: string): string {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
}

// "primary's #7", "owner/name#7", "PR 7 in primary": a repository and the number in one phrase.
function pairs(prose: string, repository: string, number: number): boolean {
  const name = escaped(repository);
  const digits = String(number);
  const before = String.raw`(?<![a-z0-9._/-])${name}(?:['’]s)?[\s:,-]{0,3}${NUMBER_WORD}${digits}\b`;
  const after = String.raw`(?<![a-z0-9])${NUMBER_WORD}${digits}\s+(?:in|of|from|on|im|aus|von)\s+(?:the\s+|dem\s+)?${name}(?![a-z0-9_/-]|\.[a-z0-9_-])`;
  return new RegExp(`${before}|${after}`, "iu").test(prose);
}

/**
 * How a message's prose may name a repository: a text it may write, and the repositories that
 * text stands for. A bare name stands for every repository of the Pod that carries it, so a
 * repository and its fork under another owner share one entry.
 */
function repositoryCandidates(
  prose: string,
  pod: ResolvedGitHubPod,
): ReadonlyMap<string, ReadonlySet<string>> {
  const candidates = new Map<string, Set<string>>();
  const add = (text: string, slug: string): void => {
    const known = candidates.get(text);
    if (known === undefined) candidates.set(text, new Set([slug]));
    else known.add(slug);
  };
  for (const written of prose.match(SLUG_TEXT) ?? []) {
    if (candidates.size >= NAMED_REPOSITORIES_MAX) break;
    const slug = written.toLowerCase();
    add(slug, slug);
  }
  for (const { owner, name } of pod.pod.repositories) {
    const slug = `${owner}/${name}`.toLowerCase();
    add(slug, slug);
    add(name.toLowerCase(), slug);
  }
  return candidates;
}

interface PairedRepositories {
  /** The repositories the message pairs with the number, as lowercase slugs. */
  readonly repositories: readonly string[];
  /** The message pairs the number with a bare name that more than one repository carries. */
  readonly ambiguous: boolean;
}

/**
 * The repositories the message itself pairs with a pull number. A target exists only where a
 * repository and that number stand together; a caption, a link label or an unrelated
 * slash-separated phrase such as "CI/CD" names none. A bare name that two repositories of the Pod
 * share names neither of them: which one is read must not depend on the order they are stored in.
 */
function repositoriesPairedWith(
  prose: string,
  candidates: ReadonlyMap<string, ReadonlySet<string>>,
  number: number,
): PairedRepositories {
  const paired = new Set<string>();
  let ambiguous = false;
  for (const [text, slugs] of candidates) {
    if (!pairs(prose, text, number)) continue;
    const [only] = slugs;
    if (slugs.size === 1 && only !== undefined) paired.add(only);
    else ambiguous = true;
  }
  return { repositories: [...paired], ambiguous };
}

/** A message names at most this many further pull numbers whose repositories are looked up. */
const NAMED_NUMBERS_MAX = 16;

// A named number and what a person lists after it: "PRs 8, 9 and 10". Every quantifier is bounded.
const NUMBER_LIST = String.raw`\d{1,10}(?:\s{0,2}(?:,|and|und|&)\s{0,2}#?\d{1,10}){0,8}`;
// A word form such as "PR 8" must start a word, so "expr 8" names nothing. A "#" may follow a
// repository directly: "owner/name#8".
const NAMED_NUMBER = new RegExp(
  String.raw`(?:(?<![a-z0-9])${NUMBER_WORD}|#)(${NUMBER_LIST})\b`,
  "giu",
);

/** The other pull numbers the message itself names next to its links. */
function namedNumbers(content: string, linked: ReadonlySet<number>): readonly number[] {
  const prose = content.replaceAll(MARKDOWN_LINK, " ").replaceAll(URL_TEXT, " ");
  const named = new Set<number>();
  for (const [, list = ""] of prose.matchAll(NAMED_NUMBER)) {
    for (const digits of list.match(/\d{1,10}/gu) ?? []) {
      if (!linked.has(Number(digits))) named.add(Number(digits));
    }
  }
  return [...named];
}

const TRAILING_MARKS = new Set(["*", "_", "~", "'", '"', "”", "’", ".", ",", ";", ":", "!", "?"]);

// A link in a sentence or in Markdown emphasis ends in marks that are not part of it:
// "**https://…/pull/8**", "…/pull/8'", "…/pull/8...". They are cut before the link is read, so
// such a link binds like a bare one.
function withoutTrailingMarks(link: string): string {
  let end = link.length;
  while (end > 0 && TRAILING_MARKS.has(link.charAt(end - 1))) end -= 1;
  return link.slice(0, end);
}

const WORD_BREAK = /[^a-z0-9._/-]+/u;

/**
 * The repositories the message itself names, as lowercase slugs: a written `owner/name`, or a
 * repository of the Pod named by its slug or by a bare name no other repository of the Pod
 * carries. A read that names another repository than the linked one is about a repository the
 * person asked for only when it is among these.
 */
function namedRepositories(content: string, pod: ResolvedGitHubPod): readonly string[] {
  const prose = content.replaceAll(MARKDOWN_LINK, " ").replaceAll(URL_TEXT, " ").toLowerCase();
  const words = new Set(prose.split(WORD_BREAK));
  const named = new Set<string>();
  for (const slug of prose.match(SLUG_TEXT) ?? []) {
    if (named.size >= NAMED_REPOSITORIES_MAX) break;
    named.add(slug);
  }
  const carriers = new Map<string, number>();
  for (const { name } of pod.pod.repositories) {
    const bare = name.toLowerCase();
    carriers.set(bare, (carriers.get(bare) ?? 0) + 1);
  }
  for (const { owner, name } of pod.pod.repositories) {
    const slug = `${owner}/${name}`.toLowerCase();
    const bare = name.toLowerCase();
    // A bare name two repositories share names neither; only its written slug does.
    if (words.has(slug) || (words.has(bare) && carriers.get(bare) === 1)) named.add(slug);
  }
  return [...named];
}

type PullLink = NonNullable<ReturnType<typeof parseGitHubPullLink>>;

/**
 * The first pull request link of a message that belongs to another GitHub than the Pod's. A
 * message that also links a pull request of the Pod's own GitHub is answered from that one: the
 * foreign link is never resolved, and it no longer blocks the turn.
 */
export function foreignPullLink(
  content: string,
  pod: ResolvedGitHubPod,
): GitHubCatalogContext["foreignLink"] {
  const { foreign, ownSeen } = scanPullLinkHosts(content, pod);
  return ownSeen ? undefined : foreign;
}

/**
 * The foreign link that blocks a turn. A comment command ("Comment on PR #7: ...") names its write
 * target before the colon; what follows is the text to post, and a link to another GitHub inside
 * it is only text, so only the target part is scanned.
 */
export function foreignLinkOfTurn(
  content: string,
  pod: ResolvedGitHubPod,
): GitHubCatalogContext["foreignLink"] {
  return foreignPullLink(githubWriteTargetText(content), pod);
}

/**
 * A foreign link after a comment command's colon does not refuse the turn (only the write target
 * decides), but it is still not covered by the Pod: the model is told so wherever it stands.
 */
function foreignLinkBeyondWriteTarget(
  content: string,
  pod: ResolvedGitHubPod,
): GitHubCatalogContext["foreignLink"] {
  return foreignLinkOfTurn(content, pod) === undefined
    ? scanPullLinkHosts(content, pod).foreign
    : undefined;
}

/**
 * The first foreign pull request link of a message that also links one of the Pod's own GitHub.
 * The turn is answered from the own link, so this link is never read; it is named to the model
 * so Pod data is not presented as that other host's.
 */
export function foreignPullLinkBesideOwn(
  content: string,
  pod: ResolvedGitHubPod,
): GitHubCatalogContext["foreignLink"] {
  const { foreign, ownSeen } = scanPullLinkHosts(content, pod);
  return ownSeen ? foreign : undefined;
}

function scanPullLinkHosts(
  content: string,
  pod: ResolvedGitHubPod,
): { foreign: GitHubCatalogContext["foreignLink"]; ownSeen: boolean } {
  let foreign: GitHubCatalogContext["foreignLink"];
  let ownSeen = false;
  for (const [link] of content.matchAll(URL_TEXT)) {
    const text = withoutTrailingMarks(link);
    if (parseGitHubPullLink(text, pod.binding.endpoints) !== undefined) ownSeen = true;
    else foreign ??= foreignGitHubPullLink(text, pod.binding.endpoints);
  }
  return { foreign, ownSeen };
}

/** A message links at most this many distinct pull requests that are held as its targets. */
const LINKED_PULLS_MAX = 16;

/** The distinct pull requests a message links, in the order it writes them. */
function linkedPulls(content: string, pod: ResolvedGitHubPod): readonly PullLink[] {
  const found = new Map<string, PullLink>();
  for (const [link] of content.matchAll(URL_TEXT)) {
    if (found.size >= LINKED_PULLS_MAX) break;
    const reference = parseGitHubPullLink(withoutTrailingMarks(link), pod.binding.endpoints);
    if (reference !== undefined && reference.number <= 2_147_483_647)
      found.set(`${reference.repository}#${String(reference.number)}`, reference);
  }
  return [...found.values()];
}

const WRITE_REPOSITORY_LOCATION = /\b(?:in|im|on|of|from|aus|von|repository|repo)\s{1,8}/giu;
const WRITE_REPOSITORY_TARGET =
  /^(?:(?:the|dem|der)\s{1,8})?(?:(?:repository|repo)\s{1,8})?([a-z0-9][a-z0-9._/-]{0,163}\b)/iu;

function writeRepositoryLinks(content: string, pod: ResolvedGitHubPod): ReadonlySet<string> {
  const targets = new Set<string>();
  const root = new URL(pod.binding.endpoints.webUrl);
  const prefix = `${root.pathname.replace(/\/$/u, "")}/`;
  for (const [raw] of content.matchAll(URL_TEXT)) {
    const link = URL.parse(withoutTrailingMarks(raw));
    if (link === null || !isBoundGitHubWebOrigin(link, root) || !link.pathname.startsWith(prefix))
      continue;
    const slug = githubRepositorySlug(link.pathname.slice(prefix.length).replace(/\/$/u, ""));
    if (slug !== undefined) targets.add(slug);
  }
  return targets;
}

/** A branch name or label can contain a slash. Only a repository link or a location phrase names a write target. */
function writeRepositories(
  prose: string,
  candidates: ReadonlyMap<string, ReadonlySet<string>>,
  links: ReadonlySet<string>,
): ReadonlySet<string> | undefined {
  const targets = new Set(links);
  for (const match of prose.matchAll(WRITE_REPOSITORY_LOCATION)) {
    const target = WRITE_REPOSITORY_TARGET.exec(prose.slice(match.index + match[0].length));
    const slugs = candidates.get(target?.[1]?.toLowerCase() ?? "");
    if (slugs === undefined) continue;
    if (slugs.size !== 1) return undefined;
    for (const slug of slugs) targets.add(slug);
  }
  return targets;
}

function singleWriteTarget(targets: ReadonlySet<string>, slug: string): boolean {
  return targets.size === 1 && targets.has(slug);
}

/**
 * A numbered write can only address a repository the person paired with that number. This covers
 * both GitHub issue/PR links and ordinary text such as "PR 7 in team/service".
 */
export function writeTargetFor(
  content: string,
  pod: ResolvedGitHubPod,
): (input: GitHubEverydayWriteInput) => boolean {
  const targetText = githubWriteTargetText(content);
  const links = linkedPulls(targetText.replace(/\/issues\/(?=[1-9]\d*\b)/gu, "/pull/"), pod);
  const prose = targetText.replaceAll(MARKDOWN_LINK, " ").replaceAll(URL_TEXT, " ");
  const candidates = repositoryCandidates(prose, pod);
  const named = new Set([...links.map(({ number }) => number), ...namedNumbers(prose, new Set())]);
  const mentioned = writeRepositories(prose, candidates, writeRepositoryLinks(targetText, pod));
  return (input) => {
    const slug = `${input.repository.owner}/${input.repository.name}`.toLowerCase();
    if (mentioned === undefined) return false;
    const number = input.arguments.number;
    if (typeof number !== "number")
      return mentioned.size === 0 || singleWriteTarget(mentioned, slug);
    if (named.size > 0 && !named.has(number)) return false;
    const paired = repositoriesPairedWith(prose, candidates, number);
    if (paired.ambiguous) return false;
    const targets = new Set([
      ...paired.repositories,
      ...links.filter((link) => link.number === number).map(({ repository }) => repository),
    ]);
    if (targets.size > 0) return singleWriteTarget(targets, slug);
    // One repository named in prose selects it explicitly when no number is paired.
    if (mentioned.size > 0) return singleWriteTarget(mentioned, slug);
    return named.size === 0 || input.repository.id === pod.pod.defaultRepositoryId;
  };
}

// "PR #9 in owner/other": the repository a person wrote beside a further number is that number's
// target, not the Pod's default. A number written beside a name two repositories share is
// recorded with no repository: it has a target the message does not settle, so it must not fall
// back to the Pod's default.
function pairedNumbers(
  prose: string,
  candidates: ReadonlyMap<string, ReadonlySet<string>>,
  numbers: readonly number[],
): Record<string, readonly string[]> {
  const paired: Record<string, readonly string[]> = {};
  for (const number of numbers) {
    const { repositories, ambiguous } = repositoriesPairedWith(prose, candidates, number);
    if (repositories.length > 0 || ambiguous) paired[String(number)] = repositories;
  }
  return paired;
}

/**
 * The pull requests a message links, with what the message says about other targets. One link is
 * the target of the turn; several links are all kept, so each read can be held to one of them.
 */
export function explicitPull(
  content: string,
  pod: ResolvedGitHubPod,
): GitHubCatalogContext["explicitPull"] {
  const links = linkedPulls(content, pod);
  const [first] = links;
  if (first === undefined) return undefined;
  const prose = content.replaceAll(MARKDOWN_LINK, " ").replaceAll(URL_TEXT, " ");
  const candidates = repositoryCandidates(prose, pod);
  const linked = first.repository.toLowerCase();
  const numbers = namedNumbers(content, new Set(links.map((link) => link.number))).slice(
    0,
    NAMED_NUMBERS_MAX,
  );
  const several = links.length > 1;
  return {
    ...first,
    // A read of the one linked number is about the linked repository whatever repository the
    // model fills in, except for a repository the message itself pairs with that number.
    others: several
      ? []
      : repositoriesPairedWith(prose, candidates, first.number).repositories.filter(
          (slug) => slug !== linked,
        ),
    numbers,
    // With several links, a repository written beside a linked number is one more target of
    // that number, exactly as it is beside the one link of a message.
    paired: pairedNumbers(
      prose,
      candidates,
      several ? [...new Set([...links.map((link) => link.number), ...numbers])] : numbers,
    ),
    repositories: namedRepositories(content, pod),
    ...(several ? { links: links.map(({ repository, number }) => ({ repository, number })) } : {}),
  };
}

// What a result card puts into its follow-up message: the server-minted invocation of the stored
// read and the page it continues. An invocation id names exactly one exchange of the Chat; a
// provider's tool-call id does not.
const CONTINUATION =
  /\[github-continue:([A-Za-z0-9-]{1,64}):(page|cursor)=([A-Za-z0-9_+/=-]{1,512})\]/u;

type Continuation = Extract<
  NonNullable<GitHubCatalogContext["continuation"]>,
  { readonly operation: string }
>;
type StoredExchange = NonNullable<ChatMessage["toolTranscript"]>["exchanges"][number];
const UNRESOLVED = { unresolved: true } as const;

function continuationPointer(
  data: Readonly<Record<string, unknown>>,
  kind: string,
  value: string,
): CatalogJsonObject | undefined {
  if (kind === "cursor") return data.nextCursor === value ? { cursor: value } : undefined;
  return String(data.nextPage) === value && typeof data.nextPage === "number"
    ? { page: data.nextPage }
    : undefined;
}

/** The flat scalar arguments of a stored call; a read has no other kind. */
function storedArguments(call: StoredExchange["call"]): CatalogJsonObject {
  const kept: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(call.arguments)) {
    if (key === "operation") continue;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean")
      kept[key] = value;
  }
  return kept;
}

function resultRecord(exchange: StoredExchange): Readonly<Record<string, unknown>> | undefined {
  const result = exchange.result;
  if (result?.toolRef?.canonicalId.startsWith("keiko.github.") !== true) return undefined;
  if (result.status !== "completed" && !isGitHubPausedSearchPage(result)) return undefined;
  return plainRecord(result.data);
}

function plainRecord(data: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  return data as Readonly<Record<string, unknown>>;
}

/** One step back along a chain of continued reads. */
interface ChainLink {
  readonly exchange: StoredExchange;
  readonly operation: string;
  readonly repository: string;
  readonly pointer: CatalogJsonObject;
  /** The head and base a changed-file page was listed at; the continued page must match. */
  readonly snapshot?: { readonly head: string; readonly base: string };
  readonly reviewPageReference?: string;
  /** The message that asked for this read, and everything stored before it. */
  readonly asked: string;
  readonly before: readonly ChatMessage[];
}

/** The one stored exchange of the history with that server-minted invocation. */
function storedRead(
  history: readonly ChatMessage[],
  invocationId: string,
):
  | { readonly index: number; readonly owner: ChatMessage; readonly exchange: StoredExchange }
  | undefined {
  for (const [index, owner] of history.entries()) {
    const exchange = owner.toolTranscript?.exchanges.find(
      ({ result }) => result?.invocationId === invocationId,
    );
    if (exchange !== undefined) return { index, owner, exchange };
  }
  return undefined;
}

/** The operation and repository a completed GitHub read reports, when it offered that pointer. */
function offeredPage(
  exchange: StoredExchange,
  kind: string,
  value: string,
):
  | Pick<ChainLink, "operation" | "repository" | "pointer" | "snapshot" | "reviewPageReference">
  | undefined {
  const data = resultRecord(exchange);
  const pointer = data === undefined ? undefined : continuationPointer(data, kind, value);
  if (data === undefined || pointer === undefined) return undefined;
  const { operation, repository, revision: head, baseRevision: base, pageReference } = data;
  if (typeof operation !== "string" || typeof repository !== "string") return undefined;
  const snapshot =
    typeof head === "string" && typeof base === "string" ? { head, base } : undefined;
  return {
    operation,
    repository,
    pointer,
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(typeof pageReference === "string" ? { reviewPageReference: pageReference } : {}),
  };
}

// The read a message continues: the one exchange of an earlier message with that invocation, which
// must be a completed GitHub read that itself offered this page or cursor.
function chainLink(history: readonly ChatMessage[], content: string): ChainLink | undefined {
  const [, invocationId, kind, value] = CONTINUATION.exec(content) ?? [];
  if (invocationId === undefined || kind === undefined || value === undefined) return undefined;
  const stored = storedRead(history, invocationId);
  const offered = stored === undefined ? undefined : offeredPage(stored.exchange, kind, value);
  if (stored === undefined || offered === undefined) return undefined;
  return {
    ...offered,
    exchange: stored.exchange,
    asked: stored.owner.content,
    before: history.slice(0, stored.index),
  };
}

/**
 * The exact read a continuation message asks for. The arguments are those the provider used for the
 * first read of the chain: a later page's stored call may lack what the server restored, so the
 * chain is followed back to the read that was not itself a continuation of the same operation.
 * Every step leads to a strictly earlier message, so the walk ends, however long the chain is. A
 * reference that cannot be followed to that read yields nothing, and the turn then refuses.
 */
function resolveContinuation(
  history: readonly ChatMessage[],
  content: string,
): Continuation | undefined {
  const target = chainLink(history, content);
  if (target === undefined) return undefined;
  let root = target;
  while (CONTINUATION.test(root.asked)) {
    const earlier = chainLink(root.before, root.asked);
    if (earlier === undefined) return undefined;
    if (earlier.operation !== target.operation) break;
    root = earlier;
  }
  return {
    operation: target.operation,
    arguments: {
      ...storedArguments(root.exchange.call),
      ...(target.operation.startsWith("github.search-") && typeof target.pointer.cursor === "string"
        ? {}
        : { repository: target.repository }),
      ...target.pointer,
    },
    // The page the card shows belongs to this list; the provider refuses any other.
    ...(target.snapshot === undefined ? {} : { snapshot: target.snapshot }),
    ...(target.reviewPageReference === undefined
      ? {}
      : { reviewPageReference: target.reviewPageReference }),
  };
}

// An ordinary turn carries no reference and reads no history for this.
function continuationOf(
  deps: GitHubTurnDeps,
  message: ChatMessage,
): GitHubCatalogContext["continuation"] {
  if (!CONTINUATION.test(message.content)) return undefined;
  const stored = deps.store.listMessages(message.chatId);
  const index = stored.findIndex(({ id }) => id === message.id);
  const earlier = index === -1 ? stored : stored.slice(0, index);
  return resolveContinuation(earlier, message.content) ?? UNRESOLVED;
}

function currentPod(deps: GitHubTurnDeps, chatId: string): ResolvedGitHubPod | undefined {
  const chat = deps.store.findChatById(chatId);
  const podId = chat?.githubPodBinding?.podId;
  const actor = localConnectorPodOwnerDigest(deps);
  if (podId === undefined || actor === undefined) return undefined;
  const pod = deps.githubPods?.get(actor, podId);
  return pod === undefined ? undefined : deps.githubPods?.resolve(actor, pod.id, pod.generation);
}

function activeContext(
  deps: GitHubTurnDeps,
  turn: AcceptedJiraChatTurn,
  authority: Minted,
  signal: AbortSignal,
  pod: ResolvedGitHubPod,
  sourceAuthority: SourceAuthority,
): Pick<
  GitHubCatalogContext,
  | "current"
  | "runId"
  | "correlationId"
  | "authority"
  | "authorityExpiresAt"
  | "deadlineAt"
  | "signal"
  | "pod"
> {
  const { envelope, reference } = authority;
  return {
    runId: envelope.runId,
    correlationId: turn.correlationId,
    authority: reference.envelopeDigest,
    authorityExpiresAt: envelope.expiresAt,
    deadlineAt: envelope.expiresAt,
    signal: AbortSignal.any([
      signal,
      chatTurnDeadlineSignal(Date.parse(envelope.expiresAt) - Date.now()),
    ]),
    pod,
    current: () =>
      !signal.aborted &&
      chatApprovalContinuationIsLive(deps.store, turn.userMessageId) &&
      sourceAuthority.resolve(
        deps,
        turn.chatId,
        reference,
        new Date().toISOString(),
        turn.correlationId,
      ).ok,
  };
}

function textAllowance(deps: GitHubTurnDeps, modelId: string): number {
  const profile = deps.contextProfileForModel?.(modelId) ?? deps.contextProfile;
  return Math.min(48_000, Math.floor((profile?.effectiveInputBudget ?? 8192) / 3));
}

/**
 * Prepare the projection; register the GitHub scope only once the real source turn is accepted.
 * Every Chat turn passes here before its other sources are chosen. GitHub content is reachable only
 * through tools, so the Chat's binding alone decides: a model without them is refused with the
 * reason, whatever else the Chat is connected to, and never answers as if GitHub had been read.
 */
export async function prepareGitHubChatSource(
  deps: UiHandlerDeps,
  modelId: string,
  message: ChatMessage,
  signal: AbortSignal,
  correlationId: string | undefined,
  reviewRequest?: GitHubChatReviewRequest,
): Promise<GitHubChatSource | undefined> {
  if (deps.store.findChatById(message.chatId)?.githubPodBinding === undefined) return undefined;
  const catalog = deps.githubChatCatalog;
  if (catalog === undefined) {
    recordGitHubChatSourceError(
      deps.diagnostics,
      correlationIdOrUnknown(correlationId),
      "prepare",
      new Error("The selected GitHub catalog is unavailable."),
    );
    return undefined;
  }
  requireChatToolModel(deps, modelId, correlationIdOrUnknown(correlationId));
  try {
    const pod = currentPod(deps, message.chatId);
    if (pod === undefined) throw new Error("The selected GitHub Pod is unavailable.");
    const managed = await catalog.get();
    const reference = explicitPull(message.content, pod);
    const sourceAuthority = createGitHubChatAuthority(
      deps.diagnostics,
      correlationIdOrUnknown(correlationId),
    );
    const retained = chatRetainsGitHubObservations(deps.store, message);
    const targets = {
      message,
      reviewLanguage: reviewRequest?.uiLanguage ?? "en",
      publicationChoice: reviewRequest?.githubReviewPublication,
      explicit: reference,
      continuation: continuationOf(deps, message),
      retainsObservations: retained,
    };
    return scopedGitHubSource(deps, modelId, signal, pod, managed, targets, sourceAuthority);
  } catch (error) {
    recordGitHubChatSourceError(
      deps.diagnostics,
      correlationIdOrUnknown(correlationId),
      "prepare",
      error,
    );
    return undefined;
  }
}

function registerStandaloneGitHub(
  deps: GitHubTurnDeps,
  turn: AcceptedJiraChatTurn,
  prepared: Prepared,
): EditorAgentGovernedAuthorityReference | undefined {
  const registration = deps.agentAuthorityRegistry?.registerChat(
    prepared.envelope,
    prepared.envelope.deploymentCeiling,
    new Date(turn.nowMs).toISOString(),
    turn.correlationId,
  );
  return registration?.ok === true ? registration.authorityRef : undefined;
}

function preparedAuthority(
  deps: GitHubTurnDeps,
  turn: AcceptedJiraChatTurn,
  pod: ResolvedGitHubPod,
  sourceAuthority: SourceAuthority,
): Prepared | undefined {
  const digest = githubChatSubjectDigest(deps.store.findChatById(turn.chatId), pod.pod);
  const prepared = sourceAuthority.prepare(deps, turn);
  return prepared.ok && prepared.envelope.subject.configurationDigest === digest
    ? prepared
    : undefined;
}

/** What one turn's message and the chat's history establish before the model is asked. */
interface TurnFacts extends Pick<GitHubChatSource, "retainsObservations"> {
  readonly reviewLanguage: GitHubReviewLanguage;
  readonly publicationChoice: GitHubChatReviewRequest["githubReviewPublication"];
  readonly message: ChatMessage;
  readonly explicit: GitHubCatalogContext["explicitPull"];
  readonly continuation: GitHubCatalogContext["continuation"];
}

type ActiveContext = ReturnType<typeof activeContext>;

function reviewContext(
  deps: UiHandlerDeps,
  base: ActiveContext,
  authority: Minted,
  targets: TurnFacts,
  consent: () => GitHubWaitForConsent | undefined,
  observeRead: () => void,
  maxTextBytes: number,
): GitHubCatalogContext {
  const { pod, correlationId, current } = base;
  return {
    ...base,
    maxTextBytes,
    reviewLanguage: targets.reviewLanguage,
    observeRead,
    personalReviewTemplates: deps.store.markdownSkills.githubReviewTemplates,
    explicitPull: targets.explicit,
    foreignLink: foreignLinkOfTurn(targets.message.content, pod),
    writeTarget: writeTargetFor(targets.message.content, pod),
    continuation: targets.continuation,
    listSnapshots: new Map(),
    reviews: createGitHubChatReviews({
      deps,
      message: targets.message,
      effectiveMode: authority.envelope.effectiveMode,
      subject: authority.envelope.subject,
      authority: authority.reference,
      pod,
      correlationId,
      current,
      consent,
      reviewLanguage: targets.reviewLanguage,
      publicationChoice: targets.publicationChoice,
    }),
  };
}

function scopedGitHubSource(
  deps: UiHandlerDeps,
  modelId: string,
  signal: AbortSignal,
  pod: ResolvedGitHubPod,
  managed: GitHubChatSource["managed"],
  targets: TurnFacts,
  sourceAuthority: SourceAuthority,
): GitHubChatSource {
  let read = false;
  let active: ActiveGitHubSource | undefined;
  let reviewConsent: GitHubWaitForConsent | undefined;
  const setReviewConsent = (wait: GitHubWaitForConsent): void => {
    reviewConsent = wait;
  };
  const prepare = (turn: AcceptedJiraChatTurn): Prepared | undefined =>
    signal.aborted ? undefined : preparedAuthority(deps, turn, pod, sourceAuthority);
  function accept(
    turn: AcceptedJiraChatTurn,
    prepared: Prepared,
    reference: EditorAgentGovernedAuthorityReference,
  ): void {
    const authority: Minted = { ...prepared, reference };
    const base = activeContext(deps, turn, authority, signal, pod, sourceAuthority);
    const context = reviewContext(
      deps,
      base,
      authority,
      targets,
      () => reviewConsent,
      (): void => {
        read = true;
      },
      textAllowance(deps, modelId),
    );
    active = { context, authority, sourceAuthority, setReviewConsent };
  }
  return {
    managed,
    prepare,
    accept,
    active: () => active,
    setReviewConsent,
    activateStandalone: standaloneActivation(deps, prepare, accept, () => active),
    reviewLanguage: targets.reviewLanguage,
    hasRead: () => read,
    retainsObservations: targets.retainsObservations,
  };
}

function standaloneActivation(
  deps: GitHubTurnDeps,
  prepare: GitHubChatSource["prepare"],
  accept: GitHubChatSource["accept"],
  current: GitHubChatSource["active"],
): GitHubChatSource["activateStandalone"] {
  return (turn): ActiveGitHubSource | undefined => {
    const prepared = prepare(turn);
    if (prepared === undefined) return undefined;
    const reference = registerStandaloneGitHub(deps, turn, prepared);
    if (reference !== undefined) accept(turn, prepared, reference);
    return current();
  };
}

function foreignLinkGuidance(context: GitHubCatalogContext): string | undefined {
  return context.foreignLink === undefined
    ? undefined
    : `The person linked a pull request that belongs to a different GitHub than the one this Pod is bound to (${context.foreignLink.podHost}); the link is on ${context.foreignLink.linkHost}. Every GitHub read and change is refused. Tell the person this in their language, name only the hosts ${context.foreignLink.linkHost} and ${context.foreignLink.podHost}, and do not read any pull request number in the Pod's repositories.`;
}

/** The message also links a pull request of another GitHub; that link is not covered by the Pod. */
export function foreignLinkBesideOwnGuidance(
  context: GitHubCatalogContext,
  message: ChatMessage,
): string | undefined {
  const foreign =
    foreignPullLinkBesideOwn(message.content, context.pod) ??
    foreignLinkBeyondWriteTarget(message.content, context.pod);
  return foreign === undefined
    ? undefined
    : `The person also linked a pull request on ${foreign.linkHost}, a different GitHub than the one this Pod is bound to (${foreign.podHost}). That link is not covered: it is never read, and nothing you read from this Pod describes it. Say so in the person's language and never present data of the Pod's repositories as belonging to ${foreign.linkHost}.`;
}

export class GitHubChatToolTurn extends ChatToolTurn<GitHubCatalogContext> {
  constructor(
    private readonly github: ActiveGitHubSource,
    private readonly deps: UiHandlerDeps,
    message: ChatMessage,
    managed: GitHubChatSource["managed"],
  ) {
    const { context, authority } = github;
    super({
      deps,
      message,
      managed,
      context,
      correlationId: context.correlationId,
      budget: authority.envelope.budget,
      guidance: [
        gitHubChatGuidance(context.reviewLanguage ?? "en"),
        foreignLinkGuidance(context),
        foreignLinkBesideOwnGuidance(context, message),
        context.reviews?.guidance(),
      ]
        .filter(Boolean)
        .join(" "),
      setGitHubReviewConsent: github.setReviewConsent,
      githubPublication: () => context.reviews?.publication?.(),
      bind: (current, budgetPort, invocationRegistry) =>
        bindChatToolCatalog<GitHubCatalogConsumer>({
          deps,
          managed,
          context: current,
          consumerPort: githubCatalogConsumer,
          admission: githubCatalogAdmission(current),
          budgetPort,
          invocationRegistry,
        }),
    });
  }

  protected override admitAuthorityModelCall(): boolean {
    const { context, authority, sourceAuthority } = this.github;
    return (
      context.current() &&
      admitChatToolModelCall(
        {
          deps: this.deps,
          authority,
          correlationId: context.correlationId,
          message: { chatId: authority.envelope.subject.chatId },
        },
        sourceAuthority.reserve,
      )
    );
  }

  protected override observedMutation(): undefined {
    return undefined;
  }
}

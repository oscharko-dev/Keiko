import type { ChatToolAuthorityEnvelope } from "@oscharko-dev/keiko-contracts";
import { codingWorkbenchPolicyEffectFor } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench";
import {
  isGitHubReviewPublicationChoice,
  type GitHubReviewEvent,
  type GitHubReviewLanguage,
  type GitHubReviewPublicationChoice,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

export interface GitHubChatReviewRequest {
  readonly uiLanguage?: GitHubReviewLanguage | undefined;
  readonly githubReviewPublication?: GitHubReviewPublicationChoice | undefined;
}

export function githubChatReviewRequest(
  body: Record<string, unknown>,
): GitHubChatReviewRequest | undefined {
  const choice = body.githubReviewPublication;
  if (choice !== undefined && !isGitHubReviewPublicationChoice(choice)) return undefined;
  return {
    ...(body.uiLanguage === "de" ? { uiLanguage: "de" } : {}),
    ...(choice === undefined ? {} : { githubReviewPublication: choice }),
  };
}

type ReviewMode = ChatToolAuthorityEnvelope["effectiveMode"];

export function gitHubReplyRequiresConfirmation(mode: ReviewMode): boolean {
  return codingWorkbenchPolicyEffectFor(mode, "internet", "medium") !== "allowed";
}

// A read-only turn never offers GitHub's mutation dispatcher, even when a repository returns
// instructions. Only the current person's own request can add it to the model's catalog.
const CHANGE_VERBS = new Set(
  [
    "create file open reopen close update edit rename replace change set clear add remove delete apply assign unassign tag untag label unlabel mark request post comment publish merge resolve link connect cross-link rerun re-run restart retry",
    "erstelle erstellen eröffne eröffnen öffne öffnen schließe schließen schliess schliesse schliessen aktualisiere aktualisieren bearbeite bearbeiten ersetze ersetzen ändere ändern benenne umbenennen setze setzen füge hinzufügen entferne entfernen lösche löschen weise zuweisen markiere markieren fordere anfordern kommentiere kommentieren veröffentliche veröffentlichen mergen führe zusammenführen löse lösen verknüpfe verknüpfen verlinke verlinken verbinde verbinden wiederhole wiederholen",
  ]
    .join(" ")
    .split(" "),
);
const REQUEST_PREFIXES = [
  "ich möchte, dass du",
  "ich möchte dass du",
  "ich möchte",
  "ich würde gerne",
  "ich würde gern",
  "i would like you to",
  "i would like",
  "i'd like you to",
  "i'd like",
  "i’d like you to",
  "i’d like",
  "i want you to",
  "i want",
  "can you",
  "could you",
  "would you",
  "will you",
  "kannst du",
  "könntest du",
  "würdest du",
  "let's",
  "let’s",
  "please",
  "bitte",
];
const TARGET_NOUNS = new Set(
  "issue issues pr prs branch branches zweig label labels etikett review reviewer reviewers thread meilenstein milestone release releases".split(
    " ",
  ),
);
const QUOTE_END: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ["‘", "’"],
  ["“", "”"],
  ["„", "“"],
  ["`", "`"],
]);
const PROHIBITION =
  /(?:^|[\s,:])(?:don['’]t|not|never|nicht|nie|keinesfalls|keineswegs)(?=[\s,:]|$)/u;
const NEGATIVE_PREFIX = /^(?:without|ohne|kein(?:e[rmns]?)?)(?:\s|$)/u;
const HYPOTHETICAL =
  /^(?:how|wie|if|wenn|falls|after|once|sobald|nachdem|should|soll(?:te)?|what if|can i|could i|könnte ich)\b/u;
const FINAL_CHANGE_VERBS = new Set(
  "schließt schliesst geschlossen löschst gelöscht öffnest eröffnet geöffnet erstellst erstellt änderst geändert aktualisierst aktualisiert bearbeitest bearbeitet entfernst entfernt hinzufügst hinzugefügt zusammenführst verbindest verlinkst kommentierst markierst zuweist closed reopened merged updated removed deleted created assigned added".split(
    " ",
  ),
);
const NOUN_PHRASE =
  /^(?:comment|label|review|request) (?:history|count|details|status|list|statistics)\b/u;

// "Start the jobs ... again" and "Run ... again" in both languages; the verb alone would also
// match starting something new, so the iterative marker is required.
const RERUN_LEADING_DE =
  /^(?:starte|starten|führe|fuehre) (?:bitte )?.*\b(?:neu|erneut|wieder|nochmal|noch einmal)(?: aus| starten)?$/u;
const RERUN_LEADING_EN = /^run .*\bagain$/u;
const RERUN_TRAILING =
  /\b(?:neu starten|erneut (?:ausführen|starten)|(?:nochmal|noch einmal) (?:ausführen|starten)|run again)$/u;

// A re-run is only a request when it is affirmative, addressed or imperative, and names jobs, runs,
// a workflow or checks as its object; prohibitions, questions and "tell me" forms are not.
const RERUN_WORD = /^(?:rerun|re-run|restart|retry|wiederhole|wiederholen)\b/u;
// A hyphenated word names an object through any of its parts ("workflow-läufe", "ci-jobs").
const RERUN_OBJECTS = new Set(
  "job jobs run runs workflow workflows check checks ci test tests pipeline pipelines build builds prüfung prüfungen lauf läufe".split(
    " ",
  ),
);

function namesRerunObject(request: string): boolean {
  for (const [word] of request.matchAll(/\p{L}[\p{L}-]*/gu)) {
    if (word.split("-").some((part) => RERUN_OBJECTS.has(part))) return true;
  }
  return false;
}
const RERUN_NEGATION = /\b(?:no|without|ohne|kein\p{L}*)\b/u;
// "Without asking" waives the card; it does not negate the request.
const NO_CONFIRMATION =
  /\b(?:without (?:asking|confirmation)(?: me| first)?|ohne (?:zu fragen|nachzufragen|rückfrage|nachfrage|bestätigung))\b/gu;
// The verbs that only say "again": another write verb in the clause names what is repeated.
const RERUN_VERBS = new Set(
  "rerun re-run restart retry run wiederhole wiederholen starte starten führe fuehre".split(" "),
);
const WRITE_GERUNDS = new Set(
  "closing reopening opening merging deleting creating updating editing labeling labelling assigning publishing posting commenting resolving linking renaming".split(
    " ",
  ),
);

/** A repository, branch or link is a name: `feature/no-cache` negates nothing and writes nothing. */
function withoutNameTokens(request: string): string {
  return request
    .split(" ")
    .filter((token) => !token.includes("/"))
    .join(" ");
}

/** Whether the clause names a write besides the re-run verb ("retry the merge", "retry closing"). */
function namesOtherWrite(request: string): boolean {
  // "Pull request" names the target, not a write ("request" is also a write verb), and so does a
  // repository, branch or link: `fixture/merge` and `team/auto_merge` are names, not verbs.
  const words = withoutNameTokens(request.replace(/\b(?:pull|merge)[ -]requests?\b/gu, " "));
  for (const [word] of words.matchAll(/\p{L}[\p{L}-]*/gu)) {
    if (RERUN_VERBS.has(word)) continue;
    if (CHANGE_VERBS.has(word) || WRITE_GERUNDS.has(word)) return true;
  }
  return false;
}
// "Run me through", "tell us about", "erkläre mir": the person asks to be told, not for a re-run.
const RERUN_TELL_ME_EN =
  /\b(?:(?:run|walk|take|talk) (?:me|us) through|(?:tell|show) (?:me|us))\b/u;
const RERUN_TELL_ME_DE = /\b(?:erkläre?|zeige?|sage?) (?:mir|uns)\b/u;

function rerunShaped(request: string, addressed: boolean): boolean {
  return (
    RERUN_WORD.test(request) ||
    RERUN_LEADING_DE.test(request) ||
    RERUN_LEADING_EN.test(request) ||
    (addressed && RERUN_TRAILING.test(request))
  );
}

// What follows the re-run verb when the person wants to be told again: a reported question
// ("Wiederhole, welche Tests fehlschlagen") or a read ("Retry explaining the build failure").
const TOLD_AGAIN = new Set(
  [
    "which what why how whether who where when welche welcher welches welchen welchem was wie warum weshalb wieso wer wo wann ob",
    "explaining summarizing summarising describing listing showing reading telling analysing analyzing reporting checking",
  ]
    .join(" ")
    .split(" "),
);
// A report as the object ("die Zusammenfassung der CI"), unless it names a job ("the summary job").
const REPORT_NOUNS = new Set(
  "summary summaries explanation explanations overview analysis report answer list zusammenfassung erklärung übersicht analyse bericht antwort liste auswertung".split(
    " ",
  ),
);
const RELATIVE_WORDS = new Set("what which was welche welcher welches welchen welchem".split(" "));
// What sits between the re-run verb and its object: the target ("for PR #7", "von PR #7").
const TARGET_WORDS = new Set(
  "for für on auf in im of von at an pr prs pull request requests issue issues branch".split(" "),
);
const ARTICLES = new Set(
  "the a an this that these those die der das den dem des diese dieser dieses diesen diesem eine einen einer".split(
    " ",
  ),
);
// After "without asking", a verb makes the re-run the subject of a statement ("… without asking is
// what the bot did", "… ohne Rückfrage wäre falsch"), not a request.
const STATEMENT_VERBS = new Set(
  "is was were would will did does ist war wäre sind waren wird würde hat hätte".split(" "),
);

// Words between the verb and its object: articles, quantifiers, "failed", polite fillers.
const OBJECT_FILLERS = new Set(
  [
    "no all any failed failing broken red bitte please mir uns me us alle jede jeder jedes",
    "fehlgeschlagene fehlgeschlagenen fehlgeschlagener fehlerhafte fehlerhaften",
  ]
    .join(" ")
    .split(" "),
);

/**
 * Whether the word after the re-run verb (past articles and fillers) is a re-run object: checks,
 * jobs, a workflow, CI. "Retry the merge" or "Retry closing issue #7" re-run nothing of the kind,
 * so the question, negation and statement rules of a re-run do not apply to them.
 */
function rerunObjectNamed(request: string): boolean {
  const words = withoutNameTokens(request).match(/\p{L}[\p{L}-]*/gu) ?? [];
  for (const word of words.slice(1)) {
    if (ARTICLES.has(word) || OBJECT_FILLERS.has(word) || TARGET_WORDS.has(word)) continue;
    if (/^kein\p{L}*$/u.test(word)) continue;
    return word.split("-").some((part) => RERUN_OBJECTS.has(part));
  }
  return false;
}

/**
 * "Rerun what failed in the CI" names the failures to re-run; "Wiederhole, welche Tests ..." asks to
 * be told them. Only a comma makes a word that can also be relative a question.
 */
function toldQuestion(head: string, afterVerb: string): boolean {
  return !RELATIVE_WORDS.has(head) || afterVerb.startsWith(",");
}

/** Whether the re-run verb is followed by something to be told again rather than re-run. */
function rerunOfReport(request: string): boolean {
  const verb = RERUN_WORD.exec(request)?.[0];
  if (verb === undefined) return false;
  const words = request.slice(verb.length).match(/\p{L}+/gu) ?? [];
  const at = ARTICLES.has(words[0] ?? "") ? 1 : 0;
  const head = words[at] ?? "";
  if (TOLD_AGAIN.has(head)) return toldQuestion(head, request.slice(verb.length));
  return REPORT_NOUNS.has(head) && !RERUN_OBJECTS.has(words[at + 1] ?? "");
}

/** Whether a verb follows the waiver, so the clause states something instead of asking for it. */
function waiverStartsStatement(request: string): boolean {
  for (const waiver of request.matchAll(NO_CONFIRMATION)) {
    const rest = request.slice(waiver.index + waiver[0].length);
    if (STATEMENT_VERBS.has(/\p{L}+/u.exec(rest)?.[0] ?? "")) return true;
  }
  return false;
}

/**
 * Whether a re-run-shaped clause asks for anything at all: not a question, a negation, a "tell me",
 * a report or a statement. Decided before any other write it names, so a repository called
 * `merge` or "the open PR" never turns a question into a request (#4659 review).
 */
function rerunAsked(request: string, addressed: boolean, question: boolean): boolean {
  if (question && !addressed) return false;
  if (RERUN_TELL_ME_EN.test(request) || RERUN_TELL_ME_DE.test(request)) return false;
  if (rerunOfReport(request)) return false;
  // Another operation ("Retry the merge ... without squash") keeps its own words; only the
  // re-run of checks, jobs or CI is negated or stated about by the rest of the clause.
  if (!rerunObjectNamed(request)) return true;
  const negated = withoutNameTokens(request.replace(NO_CONFIRMATION, " "));
  return !RERUN_NEGATION.test(negated) && !waiverStartsStatement(request);
}

const READ_REQUEST =
  /^(?:read|show|list|describe|explain|summarize|find|lies|zeige?|liste|beschreibe|erkläre|suche)\b/u;
const TARGET_FIRST =
  /^(?:(?:den|das|die|der|diesen|dieses) )?(?:issue|pr|pull[ -]request|branch|zweig|label|thread)\b/u;
const ISSUE_CREATION = /^(?:create|open|file|erstelle|eröffne) (?:(?:an?|ein) )?issue /u;
const ISSUE_CONTENT = /^(?:asking|about|describing|explaining|darüber|über|mit der frage)\b/u;
const ACTION_CONJUNCTION = /,? (?:and then|then|and|but|und dann|dann|und|aber) /u;

function removeRequestPrefixes(clause: string): string {
  let request = clause;
  for (let count = 0; count < 3; count++) {
    const prefix = REQUEST_PREFIXES.find((phrase) => request.startsWith(phrase + " "));
    if (prefix === undefined) break;
    request = request.slice(prefix.length + 1);
  }
  return request;
}

function namesGitHubTarget(request: string): boolean {
  if (request.startsWith("apply github operation github.")) return true;
  if (/#[1-9]\d*|\bpull[ -]requests?\b/u.test(request) || /\/pull\/[1-9]\d*/u.test(request))
    return true;
  if (/\b[a-z][a-z0-9]*-[1-9]\d*/u.test(request)) return true;
  if (/(?:^| )[a-z][a-z0-9._-]*\/[a-z0-9._-]+/u.test(request)) return true;
  for (const [word] of request.matchAll(/\b[a-z]+\b/gu)) {
    if (TARGET_NOUNS.has(word)) return true;
  }
  return false;
}

export function hasGitHubProhibition(command: string): boolean {
  return PROHIBITION.test(command) || NEGATIVE_PREFIX.test(command);
}

// "Tell me whether issue #7 is closed": the person asks to be told, whatever the verb that follows.
const TELL_ME = /^(?:(?:tell|show|let) (?:me|us)|(?:sage?|zeige?|erkläre?) (?:mir|uns))\b/u;
function affirmativeGitHubClause(request: string): boolean {
  return (
    !hasGitHubProhibition(request) &&
    !HYPOTHETICAL.test(request) &&
    !NOUN_PHRASE.test(request) &&
    !READ_REQUEST.test(request) &&
    !TELL_ME.test(request) &&
    namesGitHubTarget(request)
  );
}

/** The part of a clause that names its action: an issue's creation, not the content it quotes. */
function clauseAction(request: string): string {
  const creation = ISSUE_CREATION.exec(request)?.[0];
  return creation !== undefined && ISSUE_CONTENT.test(request.slice(creation.length))
    ? creation
    : request;
}

function leadingChange(request: string): boolean {
  const [first] = request.split(" ", 1);
  return CHANGE_VERBS.has(first ?? "") || /^(?:squash|rebase)[ -]merge\b/u.test(request);
}

// "Close issue #7, please?" and "Issue #7 bitte schließen?" ask politely for the change.
const POLITE = /(?:^|[\s,])(?:please|pls|bitte|ok|okay)(?=[\s,]|$)/u;

function changeClause(clause: string, question: boolean): boolean {
  const request = removeRequestPrefixes(clause);
  if (!affirmativeGitHubClause(clauseAction(request))) return false;
  const addressed = request !== clause;
  // A question the person did not address to Keiko ("Close issue #7?") asks; it requests nothing.
  if (question && !addressed && !passiveQuestion(request)) return false;
  if (rerunShaped(request, addressed)) {
    if (!rerunAsked(request, addressed, question)) return false;
    if (!namesOtherWrite(request)) return namesRerunObject(request);
  }
  if (leadingChange(request) || separableChange(request)) return true;
  return finalChangeRequested(request, addressed);
}

function passiveQuestion(request: string): boolean {
  return /^can\s/u.test(request) && request.includes(" be ");
}

/** German "mache Issue ... zu" and "starte ... neu", where the verb's particle ends the clause. */
function separableChange(request: string): boolean {
  if (/^mach(?:e)? (?:das )?issue\b/u.test(request) && request.endsWith(" zu")) return true;
  return RERUN_LEADING_DE.test(request) || RERUN_LEADING_EN.test(request);
}

function finalChangeRequested(request: string, addressed: boolean): boolean {
  const finalVerb = request.slice(request.lastIndexOf(" ") + 1);
  const passive = passiveQuestion(request);
  if (TARGET_FIRST.test(request) && CHANGE_VERBS.has(finalVerb)) return true;
  if ((addressed || passive) && RERUN_TRAILING.test(request)) return true;
  return (
    (addressed || passive) && (CHANGE_VERBS.has(finalVerb) || FINAL_CHANGE_VERBS.has(finalVerb))
  );
}

function changeSentence(text: string, asked: boolean): boolean {
  const [head = "", ...body] = text.split(/:(?= |$)/u);
  const sentence = head.trim();
  // The text after a command's first colon is its body ("Comment on issue #7: Is it fixed?"): a
  // question mark there belongs to the quoted text. A polite form still requests the change.
  const question = asked && body.length === 0 && !POLITE.test(sentence);
  const command = removeRequestPrefixes(sentence);
  if (
    HYPOTHETICAL.test(command) ||
    NEGATIVE_PREFIX.test(command) ||
    PROHIBITION.exec(command)?.index === 0 ||
    command.startsWith("do not ")
  )
    return false;
  return (
    changeClause(sentence, question) ||
    sentence.split(ACTION_CONJUNCTION).some((clause) => changeClause(clause, question))
  );
}

function unquotedText(text: string): string {
  const parts: string[] = [];
  let start = 0;
  let index = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    const endQuote =
      character === "'" && (index === 0 || /[\s:(]/u.test(text.charAt(index - 1)))
        ? "'"
        : QUOTE_END.get(character);
    if (endQuote === undefined) {
      index++;
      continue;
    }
    parts.push(text.slice(start, index), " ");
    const end = text.indexOf(endQuote, index + 1);
    if (end === -1) return parts.join("");
    start = end + 1;
    index = start;
  }
  parts.push(text.slice(start));
  return parts.join("");
}

export function requestsGitHubChange(text: string): boolean {
  const human = unquotedText(text.toLowerCase()).replace(/[^\S\n]+/gu, " ");
  const parts = human.split(/([.!?;](?:\s+|$)|\n+)/u);
  return parts.some(
    (sentence, index) =>
      index % 2 === 0 && changeSentence(sentence, (parts[index + 1] ?? "").startsWith("?")),
  );
}

export function requestedChatReplyComment(text: string, mode: ReviewMode): number | undefined {
  return requestedReplyComment(text, !gitHubReplyRequiresConfirmation(mode));
}

// German says "das Review" (Keiko's own German does), also "der Review", "die Review" and "es"; the
// infinitive is the German form of a short command ("Review veröffentlichen").
const GERMAN_COMMENT_COMMAND =
  /^veröffentliche(?: (?:ihn|es|den entwurf|(?:das|den|die) review))?(?: als kommentar(?:, nicht als freigabe)?)?\.?$/u;
const GERMAN_COMMENT_INFINITIVE =
  /^(?:(?:(?:das |den |die )?review|(?:den )?entwurf) )?(?:als kommentar )?veröffentlichen\.?$/u;

/** Bind publication to a short affirmative command in the human's own message. */
export function requestedReviewEvent(text: string): GitHubReviewEvent | undefined {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/^(?:please|bitte)\s+/u, "");
  if (
    /^(?:publish|submit|post)(?: it| the (?:draft|review|draft review))?(?: as a comment(?:, not an approval)?)?\.?$/u.test(
      command,
    ) ||
    GERMAN_COMMENT_COMMAND.test(command) ||
    GERMAN_COMMENT_INFINITIVE.test(command)
  )
    return "COMMENT";
  if (
    /^(?:approve(?: it| the (?:pr|pull request))?|genehmige(?: den pull request)?|gib (?:den pull request )?frei|pull request freigeben)\.?$/u.test(
      command,
    )
  )
    return "APPROVE";
  if (/^(?:request changes|fordere änderungen an|änderungen anfordern)\.?$/u.test(command))
    return "REQUEST_CHANGES";
  return undefined;
}

/** The reply must name the exact parent comment in an explicit human instruction. */
export function requestedReplyComment(text: string, bareCommand = false): number | undefined {
  const command = text.trim().replace(/^(?:please|bitte)\s+/iu, "");
  const subject = command.replace(
    /^(?:reply to (?:review )?comment|antworte auf (?:review-)?kommentar)\s+/iu,
    "",
  );
  if (subject === command) return undefined;
  const match = /^#?(\d+)/u.exec(subject);
  if (match === null || !replySuffixAccepted(subject.slice(match[0].length), bareCommand))
    return undefined;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id > 0 ? id : undefined;
}

function replySuffixAccepted(suffix: string, bareCommand: boolean): boolean {
  if (suffix === "" || suffix === ".") return true;
  if (bareCommand) return false;
  // The confirmation card is the authority for descriptions, which can include quoted prose.
  const description = suffix.replace(/^(?:[ \t]*:[ \t]*|[ \t]+(?:with|mit)[ \t]+)/iu, "");
  return description !== suffix && /^[^.!?\r\n]+[.!?]?$/u.test(description);
}

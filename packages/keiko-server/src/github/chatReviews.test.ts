import { expect, it } from "vitest";
import {
  requestedChatReplyComment,
  requestedReplyComment,
  requestedReviewEvent,
  requestsGitHubChange,
} from "./reviewIntent.js";

it.each([
  "Create an issue without labels",
  "Erstelle ein Issue ohne Label",
  "Schließe Issue #5 und lösche nicht den Branch",
  "Close #5 and don't touch the PR",
  "Create an issue asking why the task did not run",
  "Close issue #7, but don't delete the branch",
  "Erstelle ein Issue darüber, warum der Test nicht lief",
  "Schließe Issue #7, aber lösche den Branch nicht",
  "Comment on #7: not reproducible on main",
  "Mach Issue #5 zu",
  "Update the title, description and base of PR #7.",
  "Ändere Titel, Beschreibung und Basis von PR #7.",
  "Rename issue #7 to ‘Do not reopen’.",
  "Rename issue #7 to 'Do not reopen'.",
])("admits an affirmative GitHub clause in %j", (command) => {
  expect(requestsGitHubChange(command)).toBe(true);
});

it.each([
  "Re-run the failed jobs on PR #12.",
  "Rerun failed jobs for pull request 12",
  "Restart the failed jobs of PR #12",
  "Retry the failed jobs on PR #12",
  "Run the failed jobs of PR #12 again.",
  "Can you rerun the failed jobs on PR #12?",
  "Please re-run the failed checks of PR #12",
  "Starte die fehlgeschlagenen Jobs von PR #12 neu.",
  "Starte bitte die fehlgeschlagenen Jobs von PR #12 neu",
  "Wiederhole die fehlgeschlagenen Jobs im PR #12",
  "Führe die fehlgeschlagenen Jobs von PR #12 erneut aus.",
  "Kannst du die fehlgeschlagenen Jobs von PR #12 neu starten?",
  "Starte die fehlgeschlagenen Jobs von PR #5 neu",
  "Rerun the failed jobs of PR #5",
  "Run the failed checks of PR #5 again",
  "Wiederhole die fehlgeschlagenen Checks von PR #5",
  "Starte mir bitte die fehlgeschlagenen Jobs von PR #5 neu",
  "Rerun the failed jobs of PR #5 for us",
  // #4659 review: CI and tests are what people re-run, another write verb names what is retried,
  // and "without asking" waives the card instead of negating the request.
  "Rerun CI on PR #7",
  "Rerun the tests on PR #7",
  "Starte die CI von PR #7 neu",
  "Retry the merge of PR #7",
  "Retry closing issue #7",
  "Wiederhole den Merge von PR #7",
  "Rerun the failed jobs of PR #7 without asking",
  "Starte die fehlgeschlagenen Jobs von PR #7 ohne Rückfrage neu",
  // A hyphenated object names what is re-run through any of its parts.
  "Starte die fehlgeschlagenen Workflow-Läufe von PR #7 neu",
  "Rerun the failed CI-jobs of PR #7",
  "Wiederhole die Prüfungen von PR #7",
  // A repository or branch name is a name: the re-run stays a re-run (#4659 review).
  "Rerun the failed jobs of workflow run 55 of PR #7 in fixture/merge",
  "Rerun the failed jobs of PR #7 on feature/close-dialog",
  "Rerun the summary job of PR #7",
  // #4659 review round 8: the question rules belong to a re-run of checks and jobs, not to the
  // retry of another write, and a name with "no" or "ohne" in it is a name, not a negation.
  "Retry closing issue #7 without a comment",
  "Retry the merge of PR #7 without squash",
  "Wiederhole das Zusammenführen von PR #7 ohne Squash",
  "Rerun what failed in the CI of PR #7",
  "Rerun the failed jobs of PR #7 on feature/no-cache",
  "Starte die fehlgeschlagenen Jobs von PR #7 auf fix/ohne-umlaute neu",
])("offers the write catalog for a re-run request in %j", (command) => {
  expect(requestsGitHubChange(command)).toBe(true);
});

it.each([
  "Do not re-run the failed jobs on PR #12.",
  "Don't rerun the failed jobs on PR #12",
  "Never restart the failed jobs of PR #12",
  "Starte die fehlgeschlagenen Jobs von PR #12 nicht neu.",
  "Wiederhole die fehlgeschlagenen Jobs im PR #12 nicht",
  "Führe die Jobs von PR #12 nicht erneut aus.",
  "How do I re-run the failed jobs on PR #12?",
  "If the checks fail, rerun the failed jobs on PR #12",
  "Wenn die Prüfung fehlschlägt, starte die Jobs von PR #12 neu",
  "Wie starte ich die fehlgeschlagenen Jobs von PR #12 neu?",
  "Why did the rerun on PR #12 fail?",
  "Show the re-run history of PR #12",
  "Zeige die Wiederholungen der Jobs von PR #12",
  "Explain the example ‘Re-run the failed jobs on PR #12’.",
  "Starte keine Jobs von PR #5 neu",
  "Rerun no jobs on PR #5",
  "Starten die Jobs von PR #5 automatisch neu?",
  "Run me through PR #5 again",
  "Run me through the failed jobs of PR #5 again",
  "Walk us through the failed checks of PR #5 again",
  "Retry reading PR #5",
  "Wiederhole die Zusammenfassung von PR #5",
  // #4659 review: a question stays a question whatever the repository is called, and every test
  // runs before another write verb in the clause is looked for.
  "Rerun the failed jobs of workflow run 55 of PR #7 in fixture/merge?",
  "Rerun the failed jobs of workflow run 55 of PR #7 in fixture/open?",
  "Rerun the failed jobs of workflow run 55 of PR #7 in team/auto_merge?",
  "Rerun the checks of the open PR #7?",
  "Retry the merge of PR #7?",
  "Rerun no checks on the open PR #7",
  // Asked to be told again, or a statement about a re-run, not a request for one.
  "Wiederhole, welche Tests in PR #7 fehlschlagen",
  "Wiederhole die Zusammenfassung der CI von PR #7",
  "Retry explaining the build failure of PR #7",
  "Rerun the jobs of PR #7 without asking is what the bot did yesterday",
  "Retry the checks of PR #7 ohne Rückfrage wäre falsch",
  "Retry closing issue #7 without a comment?",
  "Wiederhole das Zusammenführen von PR #7 ohne Squash?",
])("keeps a negated, conditional or question re-run out of the write catalog in %j", (command) => {
  expect(requestsGitHubChange(command)).toBe(false);
});

it.each([
  "If the checks pass, merge PR #7",
  "Wenn die Prüfungen grün sind, führe PR #7 zusammen",
  "Bitte keinesfalls Issue #5 schließen",
  "Schließe bitte Issue #5 nicht",
  "Nicht ausführen: Schließe Issue #5",
  "Mach Issue #5 bitte nicht zu",
  "Explain the example ‘Close issue #7’.",
  "Explain the example 'Close issue #7'.",
  "Explain these example commands: read issue #7 and delete the branch.",
])("keeps conditional or negated GitHub commands out of the write catalog in %j", (command) => {
  expect(requestsGitHubChange(command)).toBe(false);
});

it.each([
  "Publish it as a comment, do not approve",
  "Veröffentliche als Kommentar, nicht genehmigen",
  "Review nicht veröffentlichen",
  "Veröffentliche das Review noch nicht",
  "Soll ich das Review veröffentlichen?",
  "gib mir eine Zusammenfassung",
  "Approve it or request changes",
])("requires an unambiguous human publication command for %s", (content) => {
  expect(requestedReviewEvent(content)).toBeUndefined();
});

it.each([
  ["Publish it", "COMMENT"],
  ["Publish as a comment", "COMMENT"],
  ["Publish the draft as a comment, not an approval", "COMMENT"],
  ["Please approve the pull request.", "APPROVE"],
  ["Request changes", "REQUEST_CHANGES"],
  ["Veröffentliche als Kommentar", "COMMENT"],
  ["Veröffentliche den Entwurf als Kommentar, nicht als Freigabe.", "COMMENT"],
  // The product's own German calls it "das Review" ("Das Review wurde abgelehnt"); the lab walk of
  // #4659 W15 asked exactly this and Keiko never offered the publication.
  ["Veröffentliche das Review als Kommentar.", "COMMENT"],
  ["Bitte veröffentliche den Review.", "COMMENT"],
  ["Veröffentliche es als Kommentar", "COMMENT"],
  ["Review veröffentlichen", "COMMENT"],
  ["Als Kommentar veröffentlichen", "COMMENT"],
  ["Das Review als Kommentar veröffentlichen.", "COMMENT"],
  ["Änderungen anfordern", "REQUEST_CHANGES"],
  ["Genehmige den Pull Request", "APPROVE"],
  ["Fordere Änderungen an", "REQUEST_CHANGES"],
] as const)("accepts an explicit publication command %s", (content, event) => {
  expect(requestedReviewEvent(content)).toBe(event);
});

it("anchors a reply to the single comment named by the person", () => {
  expect(requestedReplyComment("Reply to review comment #42.")).toBe(42);
  expect(requestedReplyComment("Bitte antworte auf Review-Kommentar 42.")).toBe(42);
  expect(requestedReplyComment("Reply to comment 42: Please mention issue 13.")).toBe(42);
  expect(requestedReplyComment("Antworte auf Kommentar 42 mit Dank.")).toBe(42);
  expect(requestedReplyComment("Summarize comment 42 and tell me how to reply.")).toBeUndefined();
  expect(requestedReplyComment("Reply to comment 42 or 13.")).toBeUndefined();
});

it.each([
  "Reply to comment 42. For now, only draft a response.",
  "Reply to comment 42 with thanks. Keep it as a draft.",
  "Antworte auf Kommentar 42. Vorerst nur als Entwurf.",
  "Antworte auf Kommentar 42 mit Dank. Speichere nur einen Entwurf.",
])("requires the complete standalone reply command in %j", (command) => {
  expect(requestedReplyComment(command)).toBeUndefined();
  expect(requestedReplyComment(command, true)).toBeUndefined();
});

it.each(["Reply to comment 42.", "Bitte antworte auf Kommentar 42."])(
  "accepts the explicit Full access reply command %j",
  (command) => {
    expect(requestedReplyComment(command, true)).toBe(42);
  },
);

it.each([
  ["governed-assist", 42],
  ["supervised-coding", 42],
  ["autonomous-delivery", undefined],
] as const)("uses the confirmation boundary for Chat reply intent in %s", (mode, described) => {
  expect(requestedChatReplyComment("Reply to comment 42.", mode)).toBe(42);
  expect(requestedChatReplyComment("Reply to comment 42 with thanks.", mode)).toBe(described);
  expect(requestedChatReplyComment("Antworte auf Kommentar 42 mit Dank.", mode)).toBe(described);
  expect(requestedChatReplyComment("Reply to comment 42: do not publish the branch.", mode)).toBe(
    described,
  );
  expect(requestedChatReplyComment("Reply to comment 42: do not post secrets in logs.", mode)).toBe(
    described,
  );
  expect(requestedChatReplyComment("Antworte auf Kommentar 42: Bitte nicht senden.", mode)).toBe(
    described,
  );
});

it.each([
  "Reply to comment 42: only draft, do not send.",
  "Reply to comment 42 with thanks, but keep it as a draft.",
  "Reply to comment 42: just prepare it, I will send it myself.",
  "Antworte auf Kommentar 42 mit Dank, aber nur als Entwurf.",
])("admits ambiguous descriptions only in confirmation modes %j", (command) => {
  expect(requestedChatReplyComment(command, "governed-assist")).toBe(42);
  expect(requestedChatReplyComment(command, "supervised-coding")).toBe(42);
  expect(requestedChatReplyComment(command, "autonomous-delivery")).toBeUndefined();
});

// #4659 review round 8: a question without an addressed request is never a card-less write.
it.each([
  "Delete branch feature/x?",
  "Close issue #7?",
  "Lösche den Branch feature/x?",
  "Schließe Issue #7?",
  "Merge PR #7?",
  "Comment on issue #7?",
])("keeps the unaddressed question %j out of the write catalog", (command) => {
  expect(requestsGitHubChange(command)).toBe(false);
});

it.each([
  "Delete branch feature/x",
  "Close issue #7",
  "Can you delete branch feature/x?",
  "Please close issue #7?",
  "Kannst du Issue #7 schließen?",
  "Bitte lösche den Branch feature/x?",
])("still offers the write catalog for the request %j", (command) => {
  expect(requestsGitHubChange(command)).toBe(true);
});

// #4659 review round 9: the text after a command's first colon is its body, so a question mark
// inside a comment or an issue text never turns the command into an unaddressed question.
it.each([
  "Comment on issue #7: Is this still relevant?",
  "Kommentiere Issue #7: Wann kommt der Fix?",
  "Kommentiere PR #7: Bitte prüfen?",
  "Create an issue: why does the export fail?",
])("offers the write catalog for the command with a quoted question body %j", (command) => {
  expect(requestsGitHubChange(command)).toBe(true);
});

// A polite form is still a request; the card decides.
it.each(["Close issue #7, please?", "Close issue #7, ok?", "Issue #7 bitte schließen?"])(
  "offers the write catalog for the polite question form %j",
  (command) => {
    expect(requestsGitHubChange(command)).toBe(true);
  },
);

it.each(["Starte für PR #7 keine Jobs neu", "Rerun for PR #7 no checks"])(
  "keeps the negated re-run with a target before its object %j out of the write catalog",
  (command) => {
    expect(requestsGitHubChange(command)).toBe(false);
  },
);

it.each([
  "Should I close issue #7?",
  "Can you tell me whether issue #7 is closed?",
  "Is issue #7 closed?",
])("keeps the genuine question %j out of the write catalog", (command) => {
  expect(requestsGitHubChange(command)).toBe(false);
});

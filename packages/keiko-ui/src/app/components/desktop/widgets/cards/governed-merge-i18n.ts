import { useLocale } from "@/lib/i18n";

// Kept with the lazy Git window, like the other window-specific catalogs.
const EN = {
  checks: "Required checks have not passed. Check their status on GitHub, then run Preview again.",
  advisoryChecks: "Some optional checks failed. Review them on GitHub before you merge.",
  approvals:
    "This pull request needs more approvals. Ask its reviewers on GitHub, then run Preview again.",
  conflicts:
    "The branches have merge conflicts. Resolve them on GitHub or in Git, then run Preview again.",
  protection:
    "GitHub protects the base branch. Check its branch rules on GitHub before trying again.",
  queue: "This repository uses a merge queue. Open the pull request on GitHub to check the queue.",
  providerPolicy:
    "A GitHub rule blocks this merge. Check the rules on the pull request before trying again.",
  closed: "This pull request is closed. Open it again on GitHub or choose an open pull request.",
  alreadyMerged: "GitHub already merged this pull request.",
  draft:
    "This pull request is a draft. Mark it ready for review on GitHub before trying to merge it.",
  strategy: "Run Preview again to see which merge strategies are still available.",
  unknownReadiness:
    "Keiko could not tell whether this pull request is ready to merge. Check it on GitHub, then run Preview again.",
  providerError:
    "Keiko could not check the pull request on GitHub. Check the pull request details and your GitHub connection, then run Preview again.",
  ready: "The pull request is ready to merge.",
  approval: "Confirm the merge below to continue.",
  policy: "Keiko’s Git policy blocks this merge. Ask your administrator about the rule.",
  authority:
    "The current task can no longer merge this pull request. Open it on GitHub to review it.",
  checkout:
    "Another Git operation is using this checkout. Wait for it to finish, then run Preview again.",
  capability:
    "The GitHub connection does not support a step required for this merge. Ask your administrator to check the connection.",
  approvalExpired: "The merge approval expired. Run Preview and confirm the merge again.",
  approver:
    "This merge needs approval from an authorized reviewer. Ask your administrator who can approve it.",
  headChanged:
    "The commits to merge may have changed. Run Preview again to review the current commits.",
  rejected: "GitHub could not merge this pull request. Check it on GitHub, then run Preview again.",
  notFound:
    "GitHub could not find this pull request. Check its number and repository, then run Preview again.",
  access:
    "GitHub refused access for this merge. Ask a repository administrator to check the connection’s permissions.",
  rate: "GitHub asked Keiko to wait before sending more requests. Wait a little, then run Preview again.",
  network:
    "Keiko lost contact with GitHub during the merge. Check the pull request on GitHub before trying again.",
  timeout:
    "GitHub did not finish answering in time. Check the pull request on GitHub before trying again.",
  failed: "The merge did not complete. Check the pull request on GitHub before trying again.",
  blocked:
    "Keiko could not proceed with the merge. Review the pull request on GitHub, then run Preview again.",
  recovery: "The merge needs attention. Check what changed on GitHub before trying again.",
  merged: "GitHub merged the pull request.",
  branchDeleted: "Keiko deleted the head branch on GitHub.",
  branchKept: "Keiko did not delete the head branch on GitHub.",
  unknownStrategy: "Unknown merge strategy",
  chooseStrategy: "Choose a strategy",
  strategyUnchecked: "Run Preview to check which merge strategies are allowed.",
  strategyUnreadable: "Keiko could not verify the allowed merge strategies. Run Preview again.",
  noStrategy:
    "Keiko has no merge strategy it can use for this pull request. Check the repository’s merge settings on GitHub.",
  requestNext: "Check the pull request on GitHub, then run Preview again.",
  approveBaseChange: "This merge changes the base branch on GitHub.",
  missingCodeTask:
    "Keiko needs an authorized Code task to merge this version of the pull request here.",
  mergeUnavailable:
    "Keiko could not verify that this version of the pull request can be merged here. Check it on GitHub.",
  openPullRequest: "Open pull request on GitHub",
};

export type MergeMessageKey = keyof typeof EN;

const DE: Readonly<Record<MergeMessageKey, string>> = {
  checks:
    "Erforderliche Prüfungen sind noch nicht erfolgreich. Prüfe ihren Stand auf GitHub und öffne dann die Vorschau erneut.",
  advisoryChecks:
    "Einige optionale Prüfungen sind fehlgeschlagen. Sieh sie dir vor dem Merge auf GitHub an.",
  approvals:
    "Dieser Pull Request braucht weitere Freigaben. Bitte die Prüfer auf GitHub darum und öffne dann die Vorschau erneut.",
  conflicts:
    "Die Branches haben Merge-Konflikte. Löse sie auf GitHub oder in Git und öffne dann die Vorschau erneut.",
  protection:
    "GitHub schützt den Basis-Branch. Sieh dir seine Regeln auf GitHub an, bevor du es erneut versuchst.",
  queue:
    "Dieses Repository verwendet eine Merge-Warteschlange. Öffne den Pull Request auf GitHub, um die Warteschlange zu prüfen.",
  providerPolicy:
    "Eine GitHub-Regel blockiert diesen Merge. Sieh dir vor einem neuen Versuch die Regeln am Pull Request an.",
  closed:
    "Dieser Pull Request ist geschlossen. Öffne ihn auf GitHub wieder oder wähle einen offenen Pull Request.",
  alreadyMerged: "GitHub hat diesen Pull Request bereits zusammengeführt.",
  draft:
    "Dieser Pull Request ist ein Entwurf. Markiere ihn vor dem Merge auf GitHub als bereit zur Prüfung.",
  strategy: "Öffne die Vorschau erneut, um die noch verfügbaren Merge-Strategien zu sehen.",
  unknownReadiness:
    "Keiko konnte nicht feststellen, ob der Pull Request für den Merge bereit ist. Prüfe ihn auf GitHub und öffne dann die Vorschau erneut.",
  providerError:
    "Keiko konnte den Pull Request auf GitHub nicht prüfen. Prüfe die Angaben und die GitHub-Verbindung und öffne dann die Vorschau erneut.",
  ready: "Der Pull Request ist bereit für den Merge.",
  approval: "Bestätige unten den Merge, um fortzufahren.",
  policy: "Keikos Git-Regeln blockieren diesen Merge. Frage deine Administration nach der Regel.",
  authority:
    "Die aktuelle Aufgabe darf diesen Pull Request nicht mehr mergen. Öffne ihn zur Prüfung auf GitHub.",
  checkout:
    "Ein anderer Git-Vorgang verwendet diesen Checkout. Warte, bis er fertig ist, und öffne dann die Vorschau erneut.",
  capability:
    "Die GitHub-Verbindung unterstützt einen für den Merge erforderlichen Schritt nicht. Bitte deine Administration, die Verbindung zu prüfen.",
  approvalExpired:
    "Die Freigabe ist abgelaufen. Öffne die Vorschau und bestätige den Merge erneut.",
  approver:
    "Dieser Merge braucht die Freigabe einer berechtigten Person. Frage deine Administration, wer ihn freigeben kann.",
  headChanged:
    "Die Commits für diesen Merge haben sich möglicherweise geändert. Öffne die Vorschau erneut und prüfe die aktuellen Commits.",
  rejected:
    "GitHub konnte diesen Pull Request nicht mergen. Prüfe ihn auf GitHub und öffne dann die Vorschau erneut.",
  notFound:
    "GitHub konnte diesen Pull Request nicht finden. Prüfe Nummer und Repository und öffne dann die Vorschau erneut.",
  access:
    "GitHub hat diesen Merge wegen fehlender Berechtigungen abgelehnt. Bitte die Repository-Administration, die Verbindung zu prüfen.",
  rate: "GitHub hat Keiko gebeten, mit weiteren Anfragen zu warten. Warte kurz und öffne dann die Vorschau erneut.",
  network:
    "Beim Merge wurde die Verbindung zu GitHub unterbrochen. Prüfe den Pull Request auf GitHub, bevor du es erneut versuchst.",
  timeout:
    "GitHub hat nicht rechtzeitig geantwortet. Prüfe den Pull Request auf GitHub, bevor du es erneut versuchst.",
  failed:
    "Der Merge wurde nicht abgeschlossen. Prüfe den Pull Request auf GitHub, bevor du es erneut versuchst.",
  blocked:
    "Keiko konnte mit dem Merge nicht fortfahren. Prüfe den Pull Request auf GitHub und öffne dann die Vorschau erneut.",
  recovery:
    "Der Merge braucht deine Aufmerksamkeit. Prüfe vor einem neuen Versuch auf GitHub, was sich geändert hat.",
  merged: "GitHub hat den Pull Request zusammengeführt.",
  branchDeleted: "Keiko hat den Head-Branch auf GitHub gelöscht.",
  branchKept: "Keiko hat den Head-Branch auf GitHub nicht gelöscht.",
  unknownStrategy: "Unbekannte Merge-Strategie",
  chooseStrategy: "Strategie wählen",
  strategyUnchecked: "Öffne die Vorschau, um die erlaubten Merge-Strategien zu prüfen.",
  strategyUnreadable:
    "Keiko konnte die erlaubten Merge-Strategien nicht ermitteln. Öffne die Vorschau erneut.",
  noStrategy:
    "Keiko kann für diesen Pull Request keine Merge-Strategie verwenden. Prüfe auf GitHub die Merge-Einstellungen des Repositorys.",
  requestNext: "Prüfe den Pull Request auf GitHub und öffne dann die Vorschau erneut.",
  approveBaseChange: "Dieser Merge ändert den Basis-Branch auf GitHub.",
  missingCodeTask:
    "Keiko braucht eine berechtigte Code-Aufgabe, um diese Version des Pull Requests hier zu mergen.",
  mergeUnavailable:
    "Keiko konnte nicht prüfen, ob diese Version des Pull Requests hier gemergt werden kann. Prüfe sie auf GitHub.",
  openPullRequest: "Pull Request auf GitHub öffnen",
};

export function useMergeMessages(): Readonly<Record<MergeMessageKey, string>> {
  return useLocale() === "de" ? DE : EN;
}

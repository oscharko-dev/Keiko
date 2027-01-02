import { DE_AUTONOMY_MODE_LABELS } from "@/lib/autonomy-mode-labels";
import type { CodingWorkbenchMessageCatalog } from "./coding-workbench-i18n.en";

const FOLDER_CLEANUP =
  "Keiko entfernt nur leere Ordner, die es für diese Änderung angelegt hat und noch eindeutig erkennt. Behalte Dateien, die inzwischen dazugekommen sind.";

const EDITS_BLOCKED = `Keiko hat diesen Lauf beendet, weil sich eine Änderung nicht sicher anwenden ließ. Wenn eine Änderung nicht vollständig rückgängig gemacht wurde, prüfe den Arbeitsbereich vor jedem neuen Versuch. Änderungen können mehrmals hintereinander abgelehnt werden, wenn keine Coding Workbench für diesen Arbeitsbereich verbunden ist, der Zugriff fehlt oder eine Richtlinie den Pfad schützt. Behebe die Ursache und starte die Aufgabe erneut. ${FOLDER_CLEANUP}`;

export const DE_CODING_WORKBENCH_MESSAGES = {
  ...DE_AUTONOMY_MODE_LABELS,
  "codingWorkbench.progress.review": "Jetzt prüfen",
  "codingWorkbench.progress.refresh": "Status aktualisieren",
  "codingWorkbench.progress.answer": "Frage beantworten",
  "codingWorkbench.attach.preparing":
    "Deine Dateien werden noch vorbereitet. Sende gleich noch einmal.",
  "codingWorkbench.attach.rejected.empty": "Leere Datei. Füge eine Datei mit Inhalt hinzu.",
  "codingWorkbench.attach.rejected.unsupported":
    "Aus dieser Datei ließ sich kein Text lesen. Hänge sie in einem anderen Format an oder verweise mit @ auf eine Datei im Arbeitsbereich.",
  "codingWorkbench.attach.rejected.model":
    "Das gewählte Modell kann keine Bilder sehen. Wähle ein Modell, das Bilder annimmt, oder beschreibe das Bild in deinem Prompt.",
  "codingWorkbench.attach.rejected.model-changed":
    "Das gewählte Modell nimmt eine hinzugefügte Datei nicht an. Entferne diese Datei oder wähle ein Modell, das sie annimmt, und sende dann erneut.",
  "codingWorkbench.attach.rejected.dimensions":
    "Dieses Bild hat mehr als 8192 × 8192 Pixel. Hänge ein kleineres Bild an.",
  "codingWorkbench.attach.rejected.too-large":
    "Die Datei ist zu groß zum Anhängen und ließ sich nicht verkleinern. Hänge eine kleinere Datei an.",
  "codingWorkbench.attach.rejected.text-budget":
    "Der Text dieser Dateien ergibt zusammen mehr als 192 KiB für einen Prompt. Entferne eine Datei oder sende sie mit dem nächsten Prompt.",
  "codingWorkbench.attach.rejected.no-text":
    "Diese Datei enthält keinen lesbaren Text (etwa ein Scan oder ein Bild). Hänge das Bild als Bild an ein Modell an, das Bilder annimmt.",
  "codingWorkbench.attach.rejected.protected":
    "Diese Datei ist geschützt (Passwort oder Zertifikat) oder in einem alten Office-Format gespeichert. Speichere sie ohne Schutz oder in einem aktuellen Format und hänge sie erneut an.",
  "codingWorkbench.attach.rejected.run-budget":
    "Die Dateien ergeben zusammen mehr als 1 MiB für diese Aufgabe. Entferne eine Datei oder hänge eine kleinere an.",
  "codingWorkbench.attach.rejected.too-many":
    "Ein Prompt trägt höchstens 16 Dateien. Entferne eine Datei, um eine weitere anzuhängen.",
  "codingWorkbench.attach.rejected.damaged":
    "Diese Datei ist beschädigt, daher konnte kein Text daraus gelesen werden. Repariere sie oder exportiere sie neu und hänge sie dann an.",
  "codingWorkbench.attach.rejected.off": "Diese Eingabe nimmt gerade keine Dateien an.",
  "codingWorkbench.attach.rejected.unreadable":
    "Die Datei konnte nicht gelesen werden. Füge sie erneut hinzu.",
  "codingWorkbench.schedules.title": "Geplante Fortsetzungen",
  "codingWorkbench.schedules.loading": "Geplante Fortsetzungen werden gelesen…",
  "codingWorkbench.schedules.empty": "Für diese Aufgabe sind keine Fortsetzungen geplant.",
  "codingWorkbench.schedules.retry": "Erneut versuchen",
  "codingWorkbench.schedules.menuCount": "Geplante Fortsetzungen · {count}",
  "codingWorkbench.schedules.planned.one": "1 geplante Fortsetzung",
  "codingWorkbench.schedules.planned": "{count} geplante Fortsetzungen",
  "codingWorkbench.schedules.close": "Geplante Fortsetzungen schließen",
  "codingWorkbench.schedules.unnamed": "Geplante Fortsetzung",
  "codingWorkbench.schedules.next": "{label} · nächste {time}",
  "codingWorkbench.schedules.dueNow": "{label} · jetzt fällig",
  "codingWorkbench.schedules.paused": "{label} · pausiert",
  "codingWorkbench.schedules.done": "{label} · erledigt",
  "codingWorkbench.schedules.removed": "{label} · durch das Laufzeit-Update entfernt",
  "codingWorkbench.schedules.hold.run-active": "Wartet, bis ein Start möglich ist.",
  "codingWorkbench.schedules.hold.workspace-inactive": "Wartet auf den Workspace dieser Aufgabe.",
  "codingWorkbench.schedules.hold.retrying": "Keiko versucht es gleich erneut.",
  "codingWorkbench.schedules.hold.new-message":
    "Wartet auf deine nächste Nachricht in dieser Aufgabe.",
  "codingWorkbench.schedules.hold.unprotected-choice":
    "Wartet auf die Sandbox. Starte einen Lauf und entscheide, ob Keiko ohne sie fortfahren darf.",
  "codingWorkbench.schedules.wait.run-active":
    "{label} · fällig, wartet, bis ein Start möglich ist",
  "codingWorkbench.schedules.wait.workspace-inactive":
    "{label} · fällig, wartet auf den Workspace dieser Aufgabe",
  "codingWorkbench.schedules.wait.retrying": "{label} · fällig, versucht es gleich erneut",
  "codingWorkbench.schedules.wait.new-message":
    "{label} · fällig, wartet auf deine nächste Nachricht in dieser Aufgabe",
  "codingWorkbench.schedules.wait.unprotected-choice":
    "{label} · fällig, wartet auf die Sandbox. Starte einen Lauf, dann fragt Keiko, ob es ohne sie weitergehen soll.",
  "codingWorkbench.schedules.pause": "Pausieren",
  "codingWorkbench.schedules.resume": "Fortsetzen",
  "codingWorkbench.schedules.delete": "Löschen",
  "codingWorkbench.schedules.actionFor": "{action}: {label}",
  "codingWorkbench.schedules.waitsFor.run": "Wartet, bis der laufende Lauf fertig ist.",
  "codingWorkbench.schedules.waitsFor.undo":
    "Die Änderung wurde zurückgehalten, solange die letzte Anfrage rückgängig gemacht werden konnte. Versuche es erneut, sobald „Rückgängig machen“ nicht mehr angeboten wird, zum Beispiel wenn der nächste Lauf startet.",
  "codingWorkbench.schedules.error":
    "Die geplanten Fortsetzungen konnten nicht gelesen oder geändert werden. Bitte erneut versuchen.",
  "codingWorkbench.history.scheduled": "Geplante Fortsetzung",
  "codingWorkbench.history.runNote": "Hinweis zu einem Lauf",
  "codingWorkbench.history.title": "Coding-Verlauf",
  "codingWorkbench.history.action": "Verlauf",
  "codingWorkbench.history.taskMenu": "Aufgabenaktionen",
  "codingWorkbench.attention": "Eine Workbench braucht deine Aufmerksamkeit",
  "codingWorkbench.find.label": "Im Gespräch suchen",
  "codingWorkbench.menuReason.schedules":
    "Verfügbar, sobald eine Aufgabe mit ihrem Verlauf geladen ist.",
  "codingWorkbench.menuReason.inbox":
    "Nur während eine Aufgabe läuft und neue Nachrichten annimmt.",
  "codingWorkbench.menuReason.technical": "Noch keine technischen Ereignisse.",
  "codingWorkbench.menuReason.find": "Wähle zuerst ein Repository.",
  "codingWorkbench.menuReason.busy":
    "Verfügbar, sobald der aktuelle Lauf oder die Aktion beendet ist.",
  "codingWorkbench.menuReason.forkOpen": "Deine nächste Nachricht startet bereits eine Abzweigung.",
  "codingWorkbench.find.close": "Gesprächssuche schließen",
  "codingWorkbench.find.scope":
    "Durchsucht geladene Nachrichten. Lade frühere Nachrichten, um weiter zurück zu suchen.",
  "codingWorkbench.find.noMatches": "Keine passenden Nachrichten.",
  "codingWorkbench.currentRequest": "Aktuelle Anfrage",
  "codingWorkbench.shortcuts.label": "Tastenkürzel",
  "codingWorkbench.shortcuts.close": "Tastenkürzel schließen",
  "codingWorkbench.shortcuts.review": "Änderungen ansehen",
  "codingWorkbench.shortcuts.send": "Nachricht senden oder Lauf starten",
  "codingWorkbench.shortcuts.queue": "Nachricht einreihen, während ein Lauf arbeitet",
  "codingWorkbench.shortcuts.answer":
    "Eine Frage mit Einzelauswahl beantworten, außerhalb von Textfeldern",
  "codingWorkbench.shortcuts.decide": "Erlauben oder ablehnen, solange die Freigabe den Fokus hat",
  "codingWorkbench.shortcuts.line": "Zeilenumbruch einfügen",
  "codingWorkbench.shortcuts.confirmStop":
    "Dateien werden möglicherweise gerade geändert. Diesen Lauf anhalten?",
  "codingWorkbench.shortcuts.cancelStop": "Weiterlaufen lassen",
  "codingWorkbench.history.actionLabel": "Coding-Verlauf",
  "codingWorkbench.turnSummary.title": "Ergebnis",
  "codingWorkbench.turnSummary.files.one": "1 Datei geändert",
  "codingWorkbench.turnSummary.files": "{count} Dateien geändert",
  "codingWorkbench.turnSummary.open.one": "1 offene Änderung",
  "codingWorkbench.turnSummary.open": "{count} offene Änderungen",
  "codingWorkbench.turnSummary.undone": "Rückgängig gemacht",
  "codingWorkbench.turnSummary.stoppedAfter": "Angehalten nach {duration}",
  "codingWorkbench.turnSummary.lines.added": "Zeilen hinzugefügt: {count}",
  "codingWorkbench.turnSummary.lines.removed": "Zeilen entfernt: {count}",
  "codingWorkbench.turnSummary.files.more": "{count} weitere anzeigen",
  "codingWorkbench.turnSummary.files.fewer": "Weniger anzeigen",
  "codingWorkbench.turnSummary.files.unlisted":
    "Hier nicht aufgeführt: {count}. Unter „Änderungen ansehen“ steht jede offene Änderung.",
  "codingWorkbench.turnSummary.review": "Änderungen ansehen",
  "codingWorkbench.turnSummary.prepareCommit": "Commit vorbereiten",
  "codingWorkbench.turnSummary.prepareCommitPrompt":
    "Bereite für diese Änderungen einen Commit-Vorschlag vor. Warte vor dem Commit auf meine Prüfung.",
  "codingWorkbench.turnSummary.savedTask": "Gespeicherter Aufgabenentwurf",
  "codingWorkbench.turnSummary.request": "Anfrage aus der Zusammenfassung",
  "codingWorkbench.turnSummary.temporaryDraft":
    "Diese Anfrage gehört zu diesem Repository und Branch. Leere die Eingabe, um zum gespeicherten Entwurf zurückzukehren.",
  "codingWorkbench.turnSummary.earlierDraftPending":
    "Ein früherer Entwurf aus der Zusammenfassung muss noch gespeichert werden.",
  "codingWorkbench.turnSummary.earlierDraftReview": "Früheren Entwurf prüfen",
  "codingWorkbench.turnSummary.earlierDraftText": "Früherer Entwurf aus der Zusammenfassung",
  "codingWorkbench.turnSummary.draftBlocked": "Sende oder leere zuerst den Text im Eingabefeld.",
  "codingWorkbench.turnSummary.draftTitle": "Übernimmt die Anfrage in das Eingabefeld",
  "codingWorkbench.turnSummary.help": "Was tun?",
  "codingWorkbench.turnSummary.retry": "Erneut versuchen",
  "codingWorkbench.turnSummary.fix": "Beheben lassen",
  "codingWorkbench.turnSummary.openGit": "Git öffnen",
  "codingWorkbench.turnSummary.retryPrompt.run":
    "Der letzte Lauf endete vorzeitig. Mach mit meiner letzten Anfrage vom jetzigen Stand der Dateien aus weiter.",
  "codingWorkbench.turnSummary.retryPrompt.commit":
    "Der Commit ist nicht zustande gekommen. Versuche es noch einmal.",
  "codingWorkbench.turnSummary.retryPrompt.push":
    "Der Push ist nicht zustande gekommen. Versuche es noch einmal.",
  "codingWorkbench.turnSummary.retryPrompt.pullRequest":
    "Der Pull Request wurde nicht geöffnet. Versuche es noch einmal.",
  "codingWorkbench.turnSummary.fixPrompt":
    "Eine Prüfung ist fehlgeschlagen. Finde die Ursache, behebe sie und führe die Prüfung erneut aus.",
  "codingWorkbench.turnSummary.git.commitOnBranch": "Commit {sha} auf {branch}",
  "codingWorkbench.turnSummary.git.commit": "Commit {sha}",
  "codingWorkbench.turnSummary.git.noCommit": "Kein Commit in diesem Durchgang",
  "codingWorkbench.turnSummary.git.uncommitted.one": "1 Datei nicht committet",
  "codingWorkbench.turnSummary.git.uncommitted": "{count} Dateien nicht committet",
  "codingWorkbench.turnSummary.git.uncommittedBefore": "davon {count} von vorher",
  "codingWorkbench.turnSummary.git.uncounted":
    "nicht committete Dateien konnten nicht gezählt werden",
  "codingWorkbench.turnSummary.git.unreadable":
    "Keiko konnte den Commit-Stand nicht prüfen. Öffne Git, um den aktuellen Branch zu prüfen.",
  "codingWorkbench.turnSummary.check": "Prüfung",
  "codingWorkbench.turnSummary.checkPassed": "{verifier} bestanden",
  "codingWorkbench.turnSummary.checkFailed": "{verifier} fehlgeschlagen",
  "codingWorkbench.turnSummary.checkScriptChanged":
    "Beim Abschluss der Prüfung wich eine Skriptdefinition vom Beginn des Laufs ab.",
  "codingWorkbench.turnSummary.checkPartial": "{verifier} nur teilweise gelaufen",
  "codingWorkbench.turnSummary.checkNotRun": "{verifier} lief nicht",
  "codingWorkbench.turnSummary.checkNotRun.plural": "{verifier} liefen nicht",
  "codingWorkbench.turnSummary.checksNotRun": "Diese Prüfungen liefen nicht: {verifiers}",
  "codingWorkbench.turnSummary.noCheck": "Keine automatische Prüfung",
  "codingWorkbench.turnSummary.checkWhy.waiting-for-trust":
    "Du hast die Build-Dateien dieses Projekts noch nicht erlaubt.",
  "codingWorkbench.turnSummary.checkWhy.no-runnable-steps":
    "Keiko hat für diese Änderung keine gefunden.",
  "codingWorkbench.turnSummary.checkWhy.not-run":
    "Ein Schritt wurde übersprungen, abgelehnt oder abgebrochen.",
  "codingWorkbench.turnSummary.checkWhy.isolation-unavailable":
    "Keiko konnte die Prüfung auf diesem Computer nicht starten.",
  "codingWorkbench.turnSummary.checkWhy.runner-unavailable":
    "Keiko konnte das Prüfprogramm nicht starten.",
  "codingWorkbench.turnSummary.checkWhy.runner-refused":
    "Keiko hat die Prüfung abgelehnt, bevor sie ausgeführt wurde.",
  "codingWorkbench.turnSummary.checkWhy.scripts-refused":
    "Windows hat eine Skriptdatei nicht ausgeführt, die diese Prüfung braucht.",
  "codingWorkbench.turnSummary.checkWhy.dependencies-unavailable":
    "Die Abhängigkeiten des Projekts ließen sich nicht installieren.",
  "codingWorkbench.turnSummary.checkWhy.check-not-started":
    "Die Prüfung ließ sich nicht durchführen.",
  "codingWorkbench.turnSummary.checkWhy.no-check-run":
    "Keiko hat nach der letzten Änderung keine Prüfung gestartet.",
  "codingWorkbench.turnSummary.checkWhy.budget-exhausted":
    "Das Budget des Laufs war vor der Prüfung verbraucht.",
  "codingWorkbench.turnSummary.checkHelp.waiting-for-trust":
    "Prüfe erneut. Keiko fragt beim Start der Prüfung noch einmal; erlaube die Build-Dateien dort.",
  "codingWorkbench.turnSummary.checkHelp.isolation-unavailable":
    "Bitte deine IT, Keikos Hilfsprogramm freizugeben. Dann prüfe erneut.",
  "codingWorkbench.turnSummary.checkHelp.scripts-refused":
    "Meist verhindert das eine Regel deiner Organisation. Führe die Prüfung dort aus, wo Skriptdateien erlaubt sind, zum Beispiel in deiner Build-Pipeline.",
  "codingWorkbench.turnSummary.checkHelp.dependencies-unavailable":
    "Prüfe die Paketquelle in den Einstellungen. Unter macOS außerhalb von Docker oder Podman lässt Keiko deine vorhandenen node_modules unverändert, auch von anderen Plattformen. Bei einer Neuinstallation überspringt Keiko Prüfungen, wenn das Projekt Installationsskripte oder binding.gyp braucht oder Yarn oder pnpm verwendet.",
  "codingWorkbench.turnSummary.missed.commit": "Nicht committet",
  "codingWorkbench.turnSummary.missed.push": "Nicht gepusht",
  "codingWorkbench.turnSummary.missed.pullRequest": "Pull Request nicht geöffnet",
  "codingWorkbench.turnSummary.unconfirmed.commit": "Commit nicht bestätigt",
  "codingWorkbench.turnSummary.unconfirmed.push": "Push nicht bestätigt",
  "codingWorkbench.turnSummary.unconfirmed.pullRequest": "Pull Request nicht bestätigt",
  "codingWorkbench.turnSummary.missedWhy.approval-lapsed": "Die Genehmigung galt nicht mehr.",
  "codingWorkbench.turnSummary.missedWhy.changed":
    "Die Dateien oder der Branch haben sich inzwischen geändert.",
  "codingWorkbench.turnSummary.missedWhy.check-failed": "Eine Prüfung ist fehlgeschlagen.",
  "codingWorkbench.turnSummary.missedWhy.conflicts": "In Dateien stehen noch Merge-Konflikte.",
  "codingWorkbench.turnSummary.missedWhy.failed": "Git hat einen Fehler gemeldet.",
  "codingWorkbench.turnSummary.missedWhy.verification-unconfirmed":
    "Keiko konnte noch nicht bestätigen, dass alle Prozesse einer früheren Prüfung beendet sind. So lange wartet der Commit. Versuche ihn erneut. Hilft das nicht, starte den Rechner neu.",
  "codingWorkbench.turnSummary.missedWhy.verification-unreadable":
    "Eine frühere Prüfung wurde unterbrochen, und dieser Rechner sagt Keiko nicht, ob sie beendet ist, weil die Liste der laufenden Programme nicht verfügbar ist. Versuche den Commit erneut. Hilft das nicht, wähle am Rechner „Neu starten“, nicht „Herunterfahren“.",
  "codingWorkbench.turnSummary.missedWhy.verification-running":
    "In diesem Ordner läuft noch eine frühere Prüfung. Warte, bis sie fertig ist, und versuche den Commit dann erneut.",
  "codingWorkbench.turnSummary.missedWhy.git-busy":
    "Ein anderer Lauf oder Git-Schritt hat diesen Ordner gerade benutzt.",
  "codingWorkbench.turnSummary.missedWhy.git-refused":
    "Git oder eine Regel dieses Projekts hat es nicht zugelassen.",
  "codingWorkbench.turnSummary.missedWhy.verified-commit-required":
    "Keiko hat für diesen Lauf keinen geprüften Commit. Öffne Git, um deinen eigenen Commit zu veröffentlichen.",
  "codingWorkbench.turnSummary.missedWhy.remote-required":
    "Diesem Repository fehlt das Remote „origin“. Prüfe die Remotes in Git.",
  "codingWorkbench.turnSummary.missedWhy.github-origin-required":
    "Das Remote „origin“ muss auf ein Repository bei GitHub oder auf einem verbundenen GitHub-Server zeigen.",
  "codingWorkbench.turnSummary.missedWhy.github-connection-required":
    "Keiko braucht eine GitHub-Verbindung für dieses Repository.",
  "codingWorkbench.turnSummary.missedWhy.github-access":
    "Keiko hat für dieses Projekt keinen Zugang zu GitHub.",
  "codingWorkbench.turnSummary.missedWhy.message-rules":
    "Die Commit-Nachricht entspricht nicht den Regeln dieses Projekts.",
  "codingWorkbench.turnSummary.missedWhy.not-allowed": "Dieser Lauf durfte das nicht.",
  "codingWorkbench.turnSummary.missedWhy.not-approved": "Es wurde nicht genehmigt.",
  "codingWorkbench.turnSummary.missedWhy.not-reviewable":
    "Die Änderung ließ sich nicht vollständig zur Genehmigung zeigen.",
  "codingWorkbench.turnSummary.missedWhy.prepared":
    "Keiko hat es vorbereitet, aber nicht ausgeführt.",
  "codingWorkbench.turnSummary.missedWhy.protected-branch":
    "Keiko committet nicht auf einen geschützten Branch.",
  "codingWorkbench.turnSummary.missedWhy.signing": "Git konnte den Commit nicht signieren.",
  "codingWorkbench.turnSummary.missedWhy.unchecked":
    "Keine bestandene Prüfung deckt die Änderung ab.",
  "codingWorkbench.turnSummary.missedWhy.unconfirmed":
    "Es gibt keine Bestätigung, dass es geklappt hat.",
  "codingWorkbench.turnSummary.missedWhy.unknown": "Keiko konnte es nicht ausführen.",
  "codingWorkbench.turnSummary.missedWhy.unsaved": "Im Editor sind ungespeicherte Änderungen.",
  "codingWorkbench.turnSummary.missedHelp.git-refused": "Sieh dir den Branch im Git-Fenster an.",
  "codingWorkbench.turnSummary.missedHelp.not-allowed": "Mach es selbst im Git-Fenster.",
  "codingWorkbench.turnSummary.missedHelp.not-reviewable": "Prüfe und committe sie im Git-Fenster.",
  "codingWorkbench.turnSummary.missedHelp.unsaved":
    "Speichere die Dateien im Editor. Dann versuche es erneut.",
  "codingWorkbench.turnSummary.missedHelp.protected-branch":
    "Nimm einen eigenen Branch für die Aufgabe.",
  "codingWorkbench.turnSummary.missedHelp.signing":
    "Prüfe die Signatur-Einrichtung von Git. Dann versuche es erneut.",
  "codingWorkbench.turnSummary.missedHelp.github-origin-required":
    "In Git kannst du „origin“ prüfen. Auch ein Ziel ohne Pull Requests kann einen Push annehmen.",
  "codingWorkbench.turnSummary.missedHelp.github-connection-required":
    "Prüfe die GitHub-Verbindung in den Knowledge Pods. Sie muss dieses Repository enthalten.",
  "codingWorkbench.turnSummary.missedHelp.github-access":
    "Prüfe die GitHub-Verbindung in Knowledge Pods und in den Einstellungen. Dann versuche es erneut.",
  "codingWorkbench.turnSummary.missedHelp.unconfirmed":
    "Sieh im Git-Fenster nach, bevor du es erneut versuchst.",
  "codingWorkbench.turnSummary.runFailed": "Lauf fehlgeschlagen",
  "codingWorkbench.turnSummary.failureWhy.provider-failed":
    "Der Modelldienst hat die Antwort nicht abgeschlossen.",
  "codingWorkbench.turnSummary.failureWhy.stream-incomplete":
    "Die Verbindung zum Modell ist während der Antwort abgebrochen.",
  "codingWorkbench.turnSummary.failureWhy.turn-rejected":
    "Das Modell hat die Anfrage nicht angenommen.",
  "codingWorkbench.turnSummary.failureWhy.context-overflow":
    "Das Gespräch war für das Modell zu lang.",
  "codingWorkbench.turnSummary.failureWhy.output-exhausted":
    "Das Modell hat seine Antwortlänge verbraucht, bevor es fertig war.",
  "codingWorkbench.turnSummary.failureWhy.empty-answer":
    "Das Modell hat eine leere Antwort geschickt.",
  "codingWorkbench.turnSummary.failureWhy.invalid-tool-call":
    "Das Modell hat einen Schritt geschickt, den Keiko nicht ausführen kann.",
  "codingWorkbench.turnSummary.failureWhy.provider-unavailable": "Das Modell war nicht erreichbar.",
  "codingWorkbench.turnSummary.failureWhy.time-limit": "Der Lauf hat sein Zeitlimit erreicht.",
  "codingWorkbench.turnSummary.failureWhy.budget-used":
    "Das Budget des Laufs für Werkzeugaufrufe oder Änderungen war verbraucht.",
  "codingWorkbench.turnSummary.failureWhy.edits-refused":
    "Die Änderungen des Modells passten nicht zu den Dateien.",
  "codingWorkbench.verification.incomplete": "Fertig, nicht vollständig geprüft",
  "codingWorkbench.verification.recheckPrompt":
    "Führe die Prüfung „{verifier}“ für diese Änderungen erneut aus.",
  "codingWorkbench.verification.recheckAllPrompt":
    "Führe die Prüfung des Projekts für diese Änderungen aus.",
  "codingWorkbench.verification.recheck": "Erneut prüfen",
  "codingWorkbench.verification.checkNow": "Jetzt prüfen",
  "codingWorkbench.verification.continue": "Fortsetzen",
  "codingWorkbench.activity.technicalDetails": "Technische Details",
  "codingWorkbench.activity.expandAnswer": "Alle anzeigen ({count} Zeilen)",
  "codingWorkbench.activity.foldAnswer": "Weniger Zeilen anzeigen",
  "codingWorkbench.history.new": "Neue Aufgabe",
  "codingWorkbench.newWorkbench": "Weitere Workbench öffnen",
  "codingWorkbench.slotUnavailable.title": "Coding Workbench {number} ist nicht verfügbar",
  "codingWorkbench.slotUnavailable.body":
    "Keiko erlaubt gerade weniger Coding Workbenches gleichzeitig, als dieses Layout enthält. Schließe dieses Fenster und arbeite in einer anderen Workbench weiter.",
  "codingWorkbench.history.retry": "Erneut versuchen",
  "codingWorkbench.history.draftHeld":
    "Öffne die ursprüngliche Aufgabe im Verlauf, um den gespeicherten Entwurf fortzusetzen, oder wähle Neue Aufgabe.",
  "codingWorkbench.history.noBranch": "Ordner",
  "codingWorkbench.history.search": "Coding-Aufgaben suchen",
  "codingWorkbench.history.filter": "Aufgabenstatus",
  "codingWorkbench.history.active": "Aktiv",
  "codingWorkbench.history.completed": "Abgeschlossen",
  "codingWorkbench.history.error":
    "Die Coding-Aufgabe konnte nicht geladen oder aktualisiert werden. Versuche es über den Coding-Verlauf erneut.",
  "codingWorkbench.history.preview":
    "Der Arbeitsbereich konnte nicht geöffnet werden. Der Verlauf ist schreibgeschützt. Versuche es erneut, um die Aufgabe fortzusetzen.",
  "codingWorkbench.history.back": "Zurück zur Workbench",
  "codingWorkbench.history.previewEmpty": "Für diese Aufgabe sind keine Nachrichten gespeichert.",
  "codingWorkbench.history.previewTools":
    "Öffne den Arbeitsbereich der Aufgabe, um die Werkzeugdetails zu sehen.",
  "codingWorkbench.history.loading": "Aufgabe wird geladen…",
  "codingWorkbench.history.newWaiting": "Neue Aufgabe wird nach Abschluss der Prüfungen geöffnet…",
  "codingWorkbench.history.listError":
    "Die Aufgabenliste konnte nicht geladen werden. Versuche es mit Aktualisieren erneut.",
  "codingWorkbench.history.renameError":
    "Die Aufgabe konnte nicht umbenannt werden. Versuche es erneut.",
  "codingWorkbench.history.listLoading": "Aufgaben werden geladen…",
  "codingWorkbench.history.refresh": "Aktualisieren",
  "codingWorkbench.history.empty":
    "Noch keine gespeicherten Aufgaben. Starte oder importiere eine Aufgabe.",
  "codingWorkbench.history.emptyView":
    "Keine Aufgaben in dieser Ansicht. Wechsle den Tab, um andere Aufgaben zu sehen.",
  "codingWorkbench.history.noMatches": "Keine Aufgaben passen zu deiner Suche in dieser Ansicht.",
  "codingWorkbench.history.clearSearch": "Suche zurücksetzen",
  "codingWorkbench.history.taskTitle": "Aufgabentitel",
  "codingWorkbench.history.save": "Speichern",
  "codingWorkbench.history.cancel": "Abbrechen",
  "codingWorkbench.history.rename": "Umbenennen",
  "codingWorkbench.history.exportJson": "Als JSON exportieren",
  "codingWorkbench.history.exportMarkdown": "Als Markdown exportieren",
  "codingWorkbench.history.exportHint":
    "Speichert eine bereinigte Kopie dieser Aufgabe auf deinem Gerät. Es wird nichts hochgeladen.",
  "codingWorkbench.history.exporting": "Export wird vorbereitet…",
  "codingWorkbench.history.exportError":
    "Die Aufgabe konnte nicht exportiert werden. Bitte erneut versuchen.",
  "codingWorkbench.history.import": "Aufgabe importieren",
  "codingWorkbench.history.importFile": "Datei der Coding-Aufgabe",
  "codingWorkbench.history.importHint":
    "Importiert eine mit „Als JSON exportieren“ gespeicherte Aufgabe oder ein OpenCode-Sitzungsprotokoll von deinem Gerät in diesen Arbeitsbereich. Die Datei bleibt auf diesem Computer.",
  "codingWorkbench.history.importing": "Aufgabe wird importiert…",
  "codingWorkbench.history.importPartial":
    "Ältere Nachrichten wurden ausgelassen. Importiert wurden die {count} neuesten Nachrichten.",
  "codingWorkbench.history.importInvalid":
    "Diese Datei ist kein Export einer Coding-Aufgabe und kein OpenCode-Sitzungsprotokoll.",
  "codingWorkbench.history.importUnsupported":
    "Diese Datei wurde von einer neueren Keiko-Version exportiert.",
  "codingWorkbench.history.importTooLarge": "Diese Datei ist zu groß für den Import.",
  "codingWorkbench.history.importEmpty": "Diese Datei enthält keinen Verlauf zum Importieren.",
  "codingWorkbench.history.importNoWorkspace":
    "Öffne zuerst einen Arbeitsbereich. Die Aufgabe wird in den aktiven Arbeitsbereich importiert.",
  "codingWorkbench.history.importError":
    "Die Aufgabe konnte nicht importiert werden. Bitte erneut versuchen.",
  "codingWorkbench.history.completedNotice":
    "Diese Aufgabe ist abgeschlossen. Deine nächste Nachricht öffnet sie wieder und setzt diesen Verlauf fort.",
  "codingWorkbench.runContext.freshSession.previous-session-not-kept":
    "Dieser Lauf hat mit einer neuen Sitzung begonnen, weil die Sitzung des vorherigen Laufs nicht behalten wurde.",
  "codingWorkbench.runContext.freshSession.wake-predecessor-fenced":
    "Eine geplante Fortsetzung ist möglicherweise schon angelaufen. Keiko hält die bisherige Sitzung geschlossen und wiederholt die geplante Fortsetzung nicht automatisch. Dieser Lauf hat mit einer neuen Sitzung begonnen.",
  "codingWorkbench.runContext.freshSession.runtime-changed":
    "Dieser Lauf hat mit einer neuen Sitzung begonnen, weil sich Coding-Laufzeit oder Modell seit dem vorherigen Lauf geändert haben.",
  "codingWorkbench.runContext.freshSession.workspace-changed":
    "Dieser Lauf hat mit einer neuen Sitzung begonnen, weil sich der Arbeitsbereich seit dem vorherigen Lauf geändert hat.",
  "codingWorkbench.runContext.freshSession.previous-session-unusable":
    "Dieser Lauf hat mit einer neuen Sitzung begonnen, weil die Sitzung des vorherigen Laufs nicht wieder geöffnet werden konnte.",
  "codingWorkbench.runContext.freshSession.memory-changed":
    "Dieser Lauf hat mit einer neuen Sitzung begonnen, weil eine Erinnerung der vorherigen Sitzung vergessen, geändert oder in diesem Lauf nicht genutzt wird.",
  "codingWorkbench.runContext.freshSession.model-keeps-no-history":
    "Dieser Lauf hat mit einer neuen Sitzung begonnen, weil sich das Denken des gewählten Modells nicht in eine fortgesetzte Sitzung mitnehmen lässt.",
  "codingWorkbench.runContext.freshSession.historyAvailable":
    "Das frühere Gespräch findest du im Coding-Verlauf.",
  "codingWorkbench.runContext.freshSession.historyDispatched":
    "Die neue Sitzung hat einen Auszug aus deinem früheren Gespräch erhalten.",
  "codingWorkbench.runContext.freshSession.workspaceKept":
    "Alle Änderungen im Arbeitsbereich bleiben erhalten.",
  "codingWorkbench.runContext.freshSessionShort.previous-session-not-kept":
    "Neue Sitzung, da die vorige nicht gespeichert ist",
  "codingWorkbench.runContext.freshSessionShort.wake-predecessor-fenced":
    "Neue Sitzung nach einem möglichen geplanten Start",
  "codingWorkbench.runContext.freshSessionShort.runtime-changed":
    "Neue Sitzung nach Laufzeit- oder Modellwechsel",
  "codingWorkbench.runContext.freshSessionShort.workspace-changed":
    "Neue Sitzung nach Wechsel des Arbeitsbereichs",
  "codingWorkbench.runContext.freshSessionShort.previous-session-unusable":
    "Neue Sitzung, da sich die vorige nicht öffnen lässt",
  "codingWorkbench.runContext.freshSessionShort.memory-changed":
    "Neue Sitzung nach einer Änderung in Memory",
  "codingWorkbench.runContext.freshSessionShort.model-keeps-no-history":
    "Neue Sitzung, da das Modell nicht fortsetzen kann",
  "codingWorkbench.history.importedNotice":
    "„{title}“ wurde aus einer Datei importiert. Deine nächste Nachricht setzt sie als neue Aufgabe fort, die diesen Verlauf behält und „{title}“ nicht verändert.",
  "codingWorkbench.history.finish": "Aufgabe abschließen",
  "codingWorkbench.history.fork": "Aufgabe abzweigen",
  "codingWorkbench.history.showEarlier": "Frühere Nachrichten anzeigen ({count} ausgeblendet)",
  "codingWorkbench.history.loadEarlier": "Frühere Nachrichten laden",
  "codingWorkbench.history.earlierFailed":
    "Frühere Nachrichten konnten nicht geladen werden. Erneut versuchen.",
  "codingWorkbench.history.forkFrom": "Ab hier abzweigen",
  "codingWorkbench.history.forkNotice":
    "Deine nächste Nachricht startet eine neue Aufgabe, die von „{title}“ abzweigt. Die neue Aufgabe behält diesen Verlauf bis zum Abzweigungspunkt und verändert „{title}“ nicht.",
  "codingWorkbench.history.forkNoticeBefore":
    "Deine nächste Nachricht startet eine neue Aufgabe, die von „{title}“ abzweigt, direkt vor der gewählten Nachricht. Die neue Aufgabe behält den Verlauf bis dahin und verändert „{title}“ nicht.",
  "codingWorkbench.history.forkNoticeWorkspace":
    "Deine nächste Nachricht startet eine neue Aufgabe im Arbeitsbereich „{workspace}“, fortgesetzt aus „{title}“. Die neue Aufgabe behält diesen Verlauf und verändert „{title}“ nicht.",
  "codingWorkbench.history.continueIn": "In „{workspace}“ fortsetzen",
  "codingWorkbench.history.forkCancel": "Abzweigung abbrechen",
  "codingWorkbench.history.location": "Speicherort des Aufgaben-Arbeitsbereichs",
  "codingWorkbench.history.transcript": "Bisheriger Verlauf",
  "codingWorkbench.history.truncated":
    "Es werden nur die zuletzt gespeicherten Nachrichten angezeigt.",
  "codingWorkbench.history.you": "Du",
  "codingWorkbench.history.agent": "Coding-Agent",
  "codingWorkbench.history.keiko": "Hinweis von Keiko",
  "codingWorkbench.journey.title": "Issue-Übergabe",
  "codingWorkbench.journey.state.awaiting-ready-approval":
    "Freigabe für Review-Bereitschaft erforderlich",
  "codingWorkbench.journey.state.keiko-technical-ready": "Technische Keiko-Arbeit bereit",
  "codingWorkbench.journey.state.ready-for-human-review": "Bereit für menschliches Review",
  "codingWorkbench.journey.state.awaiting-human-requirements":
    "Menschliche Review-Anforderungen sind noch offen",
  "codingWorkbench.journey.state.merged-awaiting-issue-closure":
    "Zusammengeführt; Issue-Abschluss ausstehend",
  "codingWorkbench.journey.state.completed": "Issue-Ablauf abgeschlossen",
  "codingWorkbench.journey.state.blocked": "Übergabe blockiert",
  "codingWorkbench.journey.state.cancelled": "Übergabe abgebrochen",
  "codingWorkbench.journey.state.recovery-required": "Abgleich der Übergabe erforderlich",
  "codingWorkbench.journey.state.stale": "Übergabe-Beobachtung ist veraltet",
  "codingWorkbench.journey.staleHelp":
    "Dies sind datierte Beobachtungen. Aktualisiere den Status, bevor du dich auf aktuelle Bereitschaft oder Issue-Abschluss verlässt.",
  "codingWorkbench.journey.refresh": "Beobachteten Status aktualisieren",
  "codingWorkbench.journey.unavailable":
    "Der Übergabestatus dieses Pull Requests wurde noch nicht beobachtet.",
  "codingWorkbench.journey.proposeReady": "Anfrage zur Review-Bereitschaft prüfen",
  "codingWorkbench.journey.readyHelp":
    "Prüfe den Wechsel vom Entwurf zur Review-Bereitschaft, bevor du ihn einmalig freigibst.",
  "codingWorkbench.journey.proposeReadyPending":
    "Der Freigabepfad für die Review-Bereitschaft ist noch nicht verfügbar.",
  "codingWorkbench.journey.changedFiles": "{count} geänderte Dateien",
  "codingWorkbench.journey.changedFiles.one": "1 geänderte Datei",
  "codingWorkbench.journey.changedFilesTruncated":
    "(mehr Dateien geändert, als aufgelistet werden können)",
  "codingWorkbench.journey.busy": "Übergabestatus wird aktualisiert…",
  "codingWorkbench.journey.actionError.refresh":
    "Statusaktualisierung fehlgeschlagen ({reason}). Die gespeicherten Beobachtungen bleiben sichtbar.",
  "codingWorkbench.journey.actionError.propose-ready":
    "Die Anfrage zur Review-Bereitschaft ist fehlgeschlagen ({reason}). Aktualisiere den beobachteten Status vor einem neuen Versuch.",
  "codingWorkbench.journey.issueLink": "Issue #{number}",
  "codingWorkbench.journey.prLink": "Pull Request #{number}",
  "codingWorkbench.journey.ci": "Technische Prüfungen",
  "codingWorkbench.journey.checkCounts":
    "{passed} von {total} erforderlichen Prüfungen bestanden · {failed} beratende Fehler",
  "codingWorkbench.journey.description": "Keiko-PR-Beschreibung",
  "codingWorkbench.journey.description.current": "Beschreibung ist aktuell",
  "codingWorkbench.journey.description.partial": "Teilweise Beschreibung angewendet",
  "codingWorkbench.journey.description.fallback": "Ersatzbeschreibung angewendet",
  "codingWorkbench.journey.description.stale": "Bestätigung der Beschreibung ist veraltet",
  "codingWorkbench.journey.description.blocked": "Anwendung der Beschreibung blockiert",
  "codingWorkbench.journey.description.failed": "Anwendung der Beschreibung fehlgeschlagen",
  "codingWorkbench.journey.description.unavailable": "Beschreibungsstatus nicht verfügbar",
  "codingWorkbench.journey.descriptionApplied": "Beschreibung auf den beobachteten PR angewendet",
  "codingWorkbench.journey.descriptionUnconfirmed":
    "Aktuelle Anwendung der Beschreibung ist nicht bestätigt",
  "codingWorkbench.journey.completeness.complete": "Vollständigkeit: vollständig",
  "codingWorkbench.journey.completeness.partial":
    "Vollständigkeit: teilweise. Einige Änderungsdetails konnten nicht beschrieben werden.",
  "codingWorkbench.journey.completeness.fallback":
    "Vollständigkeit: Ersatz. Die Beschreibung verwendet eine eingeschränkte Ersatzzusammenfassung.",
  "codingWorkbench.journey.remoteUnknown":
    "Aktuelle PR-, Review- und Issue-Fakten konnten nicht beobachtet werden.",
  "codingWorkbench.journey.review.approved": "Menschliches Review freigegeben",
  "codingWorkbench.journey.review.changes-requested": "Reviewer haben Änderungen angefordert",
  "codingWorkbench.journey.review.review-required": "Menschliches Review erforderlich",
  "codingWorkbench.journey.review.unknown": "Menschlicher Review-Status unbekannt",
  "codingWorkbench.journey.conversations": "Review-Unterhaltungen",
  "codingWorkbench.journey.conversationCounts":
    "{unresolved} ungelöst · {resolved} gelöst · {total} insgesamt",
  "codingWorkbench.journey.merge": "Beobachteter Merge-Zeitpunkt",
  "codingWorkbench.journey.notMerged": "Merge nicht beobachtet",
  "codingWorkbench.journey.issueState": "Beobachteter Issue-Status",
  "codingWorkbench.journey.issue.open": "Issue offen",
  "codingWorkbench.journey.issue.closed": "Issue geschlossen",
  "codingWorkbench.journey.closedAt": "Beobachteter Issue-Abschlusszeitpunkt",
  "codingWorkbench.journey.reason.ready-approval-required":
    "Die beobachtete Revision kann zur einmaligen Freigabe der Review-Bereitschaft vorgeschlagen werden.",
  "codingWorkbench.journey.reason.technical-ready":
    "Die technische Arbeit ist bereit; Review- und Merge-Anforderungen bleiben getrennt.",
  "codingWorkbench.journey.reason.human-review-ready":
    "Der beobachtete PR ist bereit für menschliches Review.",
  "codingWorkbench.journey.reason.required-reviews-missing":
    "Erforderliche menschliche Freigaben fehlen noch.",
  "codingWorkbench.journey.reason.changes-requested":
    "Angeforderte Review-Änderungen sind noch offen.",
  "codingWorkbench.journey.reason.unresolved-conversations":
    "Die verbleibenden Review-Unterhaltungen müssen geklärt werden.",
  "codingWorkbench.journey.reason.review-visibility-unknown":
    "Die Review-Sichtbarkeit ist unvollständig; die Review-Bereitschaft ist daher unbekannt.",
  "codingWorkbench.journey.reason.issue-closure-pending":
    "Der Merge wurde beobachtet, aber das gebundene Issue ist noch offen.",
  "codingWorkbench.journey.reason.merge-and-closure-observed":
    "Sowohl der PR-Merge als auch der Abschluss des gebundenen Issues wurden beobachtet.",
  "codingWorkbench.journey.reason.closed-unmerged":
    "Der PR wurde ohne beobachteten Merge geschlossen.",
  "codingWorkbench.journey.reason.issue-closed-without-merge":
    "Das Issue wurde ohne beobachteten PR-Merge geschlossen.",
  "codingWorkbench.journey.reason.retargeted":
    "Das PR-Ziel entspricht nicht mehr dem akzeptierten Standardbranch.",
  "codingWorkbench.journey.reason.head-changed":
    "Der PR-Stand hat sich seit der akzeptierten Lieferung geändert.",
  "codingWorkbench.journey.reason.readiness-unavailable":
    "Die CI-Bereitschaft wurde nicht bestätigt.",
  "codingWorkbench.journey.reason.readiness-stale": "Aktualisiere die veraltete CI-Beobachtung.",
  "codingWorkbench.journey.reason.checks-not-ready":
    "Erforderliche technische Prüfungen sind noch nicht bereit.",
  "codingWorkbench.journey.reason.description-unavailable":
    "Die angewendete PR-Beschreibung wurde nicht beobachtet.",
  "codingWorkbench.journey.reason.description-stale":
    "Die Beschreibung hat keine aktuelle Revisionsbestätigung mehr.",
  "codingWorkbench.journey.reason.description-not-applied":
    "Die ausgewählte Beschreibung wurde im PR-Text noch nicht bestätigt.",
  "codingWorkbench.journey.reason.provider-unavailable":
    "Provider-Fakten konnten nicht bestätigt werden.",
  "codingWorkbench.journey.reason.authority-denied":
    "Die aktuelle Berechtigung erlaubt diesen Übergabeschritt nicht.",
  "codingWorkbench.journey.reason.observation-superseded":
    "Eine neuere Beobachtung hat diese Statusabfrage ersetzt.",
  "codingWorkbench.journey.reason.cancelled": "Der Übergabeschritt wurde abgebrochen.",
  "codingWorkbench.journey.reason.ready-effect-uncertain":
    "Der Bereitschaftswechsel konnte nicht bestätigt werden. Aktualisiere den Status zum Abgleich mit dem tatsächlichen PR-Zustand.",
  "codingWorkbench.ci.title": "CI-Status",
  "codingWorkbench.ci.state.technical-ready": "Technische Prüfungen bestanden",
  "codingWorkbench.ci.state.pending": "CI-Prüfungen ausstehend",
  "codingWorkbench.ci.state.failed": "CI-Prüfungen fehlgeschlagen",
  "codingWorkbench.ci.state.blocked": "CI-Beobachtung blockiert",
  "codingWorkbench.ci.state.unknown": "CI-Status unbekannt",
  "codingWorkbench.ci.state.stale": "CI-Beobachtung ist veraltet",
  "codingWorkbench.ci.state.unobserved": "Noch keine CI-Beobachtung",
  "codingWorkbench.ci.help":
    "Technische Prüfungen, Entwurfsstatus und menschliches Review sind getrennt. Diese Beobachtung erlaubt keinen Merge.",
  "codingWorkbench.ci.staleHelp":
    "Historische Beobachtung. Eine neue Beobachtung in einem aktiven Lauf muss die aktuellen Prüfungen bestätigen.",
  "codingWorkbench.ci.required": "Erforderliche Prüfungen",
  "codingWorkbench.ci.advisory": "Informative Prüfungen",
  "codingWorkbench.ci.count.total": "Gesamt",
  "codingWorkbench.ci.count.passed": "Bestanden",
  "codingWorkbench.ci.count.failed": "Fehlgeschlagen",
  "codingWorkbench.ci.count.pending": "Ausstehend",
  "codingWorkbench.ci.count.blocked": "Blockiert",
  "codingWorkbench.ci.count.unknown": "Unbekannt",
  "codingWorkbench.ci.head": "Beobachteter Commit",
  "codingWorkbench.ci.observedAt": "Beobachtet am",
  "codingWorkbench.ci.expiresAt": "Gültig bis",
  "codingWorkbench.ci.completeness": "Beobachtungsumfang",
  "codingWorkbench.ci.complete": "Vollständig",
  "codingWorkbench.ci.incomplete": "Unvollständig — CI-Status kann nicht bestätigt werden",
  "codingWorkbench.ci.pullRequest": "Pull Request",
  "codingWorkbench.ci.draft": "Entwurfsstatus",
  "codingWorkbench.ci.isDraft": "Pull-Request-Entwurf",
  "codingWorkbench.ci.notDraft": "Kein Entwurf",
  "codingWorkbench.ci.humanReview": "Menschliches Review",
  "codingWorkbench.ci.reviewUnknown": "Review-Sichtbarkeit ist unbekannt",
  "codingWorkbench.ci.reviewCounts":
    "{approved} genehmigt · {required} erforderlich · {changes} Änderungswünsche",
  "codingWorkbench.ci.pr.open": "Offen",
  "codingWorkbench.ci.pr.closed": "Geschlossen",
  "codingWorkbench.ci.pr.merged": "Zusammengeführt",
  "codingWorkbench.ci.conflict": "Merge-Konflikte",
  "codingWorkbench.ci.conflict.clear": "Kein beobachteter Konflikt",
  "codingWorkbench.ci.conflict.conflicting": "Konflikte müssen behoben werden",
  "codingWorkbench.ci.conflict.unknown": "Konfliktstatus unbekannt",
  "codingWorkbench.ci.baseCurrency": "Basisrevision",
  "codingWorkbench.ci.base.current": "Aktuell",
  "codingWorkbench.ci.base.behind": "Hinter dem Basisbranch",
  "codingWorkbench.ci.base.unknown": "Aktualität der Basis unbekannt",
  "codingWorkbench.ci.reason.required-checks-passed":
    "Die beobachteten erforderlichen Prüfungen wurden bestanden.",
  "codingWorkbench.ci.reason.required-checks-pending":
    "Erforderliche Prüfungen sind noch nicht abgeschlossen.",
  "codingWorkbench.ci.reason.required-checks-failed":
    "Erforderliche Prüfungen haben Fehler gemeldet.",
  "codingWorkbench.ci.reason.required-checks-blocked":
    "Erforderliche Prüfungen können nicht fortgesetzt werden.",
  "codingWorkbench.ci.reason.required-checks-unknown":
    "Ergebnisse erforderlicher Prüfungen sind unvollständig oder unbekannt.",
  "codingWorkbench.ci.reason.pull-request-closed": "Der Pull Request ist nicht mehr offen.",
  "codingWorkbench.ci.reason.merge-conflict": "Die beobachtete Revision hat Merge-Konflikte.",
  "codingWorkbench.ci.reason.base-outdated": "Der Basisbranch hat sich geändert.",
  "codingWorkbench.ci.reason.merge-context-unknown":
    "Der aktuelle Merge-Kontext konnte nicht bestätigt werden.",
  "codingWorkbench.ci.reason.repair-budget-exhausted":
    "Das Budget zur CI-Reparatur ist ausgeschöpft.",
  "codingWorkbench.ci.reason.authority-denied":
    "Die aktuelle Berechtigung erlaubt diese Beobachtung nicht.",
  "codingWorkbench.ci.reason.auth-required": "Eine GitHub-Authentifizierung ist erforderlich.",
  "codingWorkbench.ci.reason.invalid-binding":
    "Die akzeptierte Pull-Request-Bindung konnte nicht bestätigt werden.",
  "codingWorkbench.ci.reason.cancelled": "Die Beobachtung wurde abgebrochen.",
  "codingWorkbench.ci.reason.provider-forbidden":
    "Der Anbieter hat das Lesen dieser Prüfungen nicht erlaubt.",
  "codingWorkbench.ci.reason.provider-not-found":
    "Der Anbieter konnte den angeforderten Prüfungskontext nicht bereitstellen.",
  "codingWorkbench.ci.reason.rate-limited": "Der Anbieter hat Anfragen vorübergehend begrenzt.",
  "codingWorkbench.ci.reason.provider-unavailable":
    "Der Anbieter ist vorübergehend nicht verfügbar.",
  "codingWorkbench.ci.reason.timeout": "Das Zeitlimit der Beobachtung wurde erreicht.",
  "codingWorkbench.ci.reason.pagination-exhausted": "Die Beobachtung hat ihr Seitenlimit erreicht.",
  "codingWorkbench.ci.reason.output-truncated": "Die Beobachtung hat ihr Ausgabelimit erreicht.",
  "codingWorkbench.ci.reason.malformed-response":
    "Die Antwort des Anbieters konnte nicht validiert werden.",
  "codingWorkbench.ci.reason.visibility-unknown":
    "Die Sichtbarkeit erforderlicher Prüfungen konnte nicht bestätigt werden.",
  "codingWorkbench.ci.reason.requirements-ambiguous":
    "Die erforderlichen Prüfungen konnten nicht eindeutig bestimmt werden.",
  "codingWorkbench.ci.reason.revision-changed":
    "Die Pull-Request-Revision hat sich während der Beobachtung geändert.",

  "codingWorkbench.status.checking": "Prüfe",
  "codingWorkbench.header.eyebrow": "Coding",
  "codingWorkbench.header.summary":
    "Starte und beaufsichtige einen gesteuerten Coding-Lauf. Autorität und Ergebnisse bleiben serverseitig.",
  "codingWorkbench.info.open": "Informationen zur Coding Workbench öffnen",
  "codingWorkbench.info.details": "Details",
  "codingWorkbench.info.label": "Informationen",
  "codingWorkbench.info.title": "Informationen zur Coding Workbench",
  "codingWorkbench.info.issue": "GitHub-Issue",
  "codingWorkbench.info.failure": "Fehler beim Lauf",
  "codingWorkbench.info.project": "Projekt",
  "codingWorkbench.info.repositoryStatus": "Repository-Status",
  "codingWorkbench.info.repository.git": "Git-Repository",
  "codingWorkbench.info.repository.notGit": "Kein Git-Repository",
  "codingWorkbench.info.repository.unavailable": "Nicht gemeldet",
  "codingWorkbench.info.repositoryBranch": "Repository-Branch",
  "codingWorkbench.info.targetBranch": "Ziel-Branch",
  "codingWorkbench.info.taskBranch": "Task-Branch",
  "codingWorkbench.info.runState": "Laufstatus",
  "codingWorkbench.info.model": "Modell",
  "codingWorkbench.info.agent": "Agent",
  "codingWorkbench.info.toolProfile": "Tool-Profil",
  "codingWorkbench.info.toolProfile.native": "Native OpenCode-Tools",
  "codingWorkbench.info.toolProfile.mappedPlan":
    "In Planen liest Keiko das Projekt. In Bauen kann Keiko im gewählten Modus Dateien ändern und Projektprüfungen anfordern. Prüfungen können mit den Datei- und Netzwerkrechten deines Kontos laufen.",
  "codingWorkbench.info.toolProfile.mapped":
    "Keiko kann Dateien ändern, wenn der gewählte Modus es erlaubt. Welche Projektprüfungen möglich sind, hängt von der Ausführungsumgebung ab. Planen ist nicht verfügbar.",
  "codingWorkbench.info.modelReadiness": "Modellbereitschaft",
  "codingWorkbench.info.modelReadiness.verified": "Geprüft",
  "codingWorkbench.info.modelReadiness.partial": "Teilweise geprüft",
  "codingWorkbench.info.modelReadiness.failed": "Prüfung fehlgeschlagen",
  "codingWorkbench.info.modelReadiness.unverified": "Nicht geprüft",
  "codingWorkbench.info.runtime": "Runtime-Verifikation",
  "codingWorkbench.info.runtimeVersion": "OpenCode-Runtime",
  "codingWorkbench.info.runtimeVersion.value": "{version} · {origin}",
  "codingWorkbench.info.runtimeVersion.pinned":
    "{version} · {origin} · diese Keiko-Version erwartet {pinned}",
  "codingWorkbench.info.runtimeOrigin.portable-release": "Keiko-Release",
  "codingWorkbench.info.runtimeOrigin.npm-runtime-package": "npm-Runtime-Paket",
  "codingWorkbench.info.runtimeOrigin.dev-checkout": "Entwicklungs-Checkout",
  "codingWorkbench.info.latestRelease": "Neuestes Keiko-Release",
  "codingWorkbench.info.latestRelease.checking": "Wird geprüft…",
  "codingWorkbench.info.latestRelease.current": "{version} ist installiert und aktuell",
  "codingWorkbench.info.latestRelease.available":
    "{version} ist verfügbar. Installiere es unter Updates; es bringt seine eigene OpenCode-Runtime mit.",
  "codingWorkbench.info.latestRelease.unknown":
    "Unbekannt: Die Update-Prüfung hat die Release-Quelle nicht erreicht",
  "codingWorkbench.info.contextWindow": "Kontextfenster",
  "codingWorkbench.info.context.meter": "Kontextfenster zu {percent} % belegt",
  "codingWorkbench.info.context.used": "Belegter Input",
  "codingWorkbench.info.context.messages": "Konversationsnachrichten",
  "codingWorkbench.info.context.system": "System- und Entwicklerkontext",
  "codingWorkbench.info.context.tools": "Tool-Definitionen",
  "codingWorkbench.info.context.adjustment": "Provider-Abrechnungsanpassung",
  "codingWorkbench.info.context.reserve": "Output-Reserve",
  "codingWorkbench.info.context.free": "Freier Input-Bereich",
  "codingWorkbench.info.context.current": "Aktueller Kontext-Input",
  "codingWorkbench.info.context.cumulative": "Kumulativer Run-Input",
  "codingWorkbench.info.context.runBudget": "Run-Input-Budget",
  "codingWorkbench.info.context.compactions": "Gemeldete Kompaktierungen",
  "codingWorkbench.info.notReported": "Von der Runtime nicht gemeldet",
  "codingWorkbench.info.health.healthy": "in Ordnung",
  "codingWorkbench.info.health.degraded": "eingeschränkt",
  "codingWorkbench.info.health.drifted": "außerhalb von Keiko geändert",
  "codingWorkbench.info.health.locked-out": "gesperrt",
  "codingWorkbench.info.health.missing": "fehlt",
  "codingWorkbench.info.health.unknown": "nicht geprüft",
  "codingWorkbench.info.none": "Keine",
  "codingWorkbench.mode.eyebrow": "Autonomie",
  "codingWorkbench.mode.unconfirmed": "Warten auf Serverbestätigung",
  "codingWorkbench.mode.governed-assist.short":
    "Liest und sucht. Änderungen und Projektprüfungen brauchen Genehmigung.",
  "codingWorkbench.mode.governed-assist.description":
    "Keiko liest und sucht im Rahmen der Aufgabenbefugnis und fragt vor Dateiänderungen und Projektprüfungen. Commit, Push und Pull Request brauchen jeweils eine separate Genehmigung. Dateien wie .env und private Schlüssel bleiben beim direkten Dateizugriff von Keiko geschützt.",
  "codingWorkbench.mode.supervised-coding.short":
    "Routineänderungen und vorgesehene Projektprüfungen sind möglich.",
  "codingWorkbench.mode.supervised-coding.description":
    "Keiko kann im Rahmen der Aufgabenbefugnis Routineänderungen vornehmen und vorgesehene Projektprüfungen anfordern. Bei anderen Aktionen kann Keiko um Genehmigung bitten. Commit, Push und Pull Request brauchen jeweils eine separate Genehmigung. Dateien wie .env und private Schlüssel bleiben beim direkten Dateizugriff von Keiko geschützt.",
  "codingWorkbench.mode.autonomous-delivery.short":
    "Arbeitet ohne Rückfrage im Rahmen der Aufgabenbefugnis.",
  "codingWorkbench.mode.autonomous-delivery.description":
    "Keiko kann im Rahmen der bestätigten Aufgabenbefugnis ohne Rückfrage arbeiten. Das gilt auch für erlaubte Netzwerkzugriffe. Für eine angenommene Coding-Aufgabe kann Keiko im selben Rahmen committen, pushen und einen Pull-Request-Entwurf öffnen. Für einen Merge ist eine separate Genehmigung erforderlich. Dateien wie .env und private Schlüssel bleiben beim direkten Dateizugriff von Keiko geschützt.",
  "codingWorkbench.task.eyebrow": "Aufgabe",
  "codingWorkbench.task.title": "Begrenzte Coding-Aufgabe beschreiben",
  "codingWorkbench.task.instructions": "Aufgabenanweisungen",
  "codingWorkbench.task.placeholder": "Was soll Keiko hier tun?",
  "codingWorkbench.task.placeholder.followUp": "Antwort oder nächste Änderung…",
  "codingWorkbench.task.help":
    "Aufgabentext ist eine flüchtige Absicht. Start wird erst freigeschaltet, wenn alle Bereitschaftsprüfungen bestätigt sind.",
  "codingWorkbench.task.starting": "Wird gestartet…",
  "codingWorkbench.task.deferred": "Startet, sobald die Prüfungen abgeschlossen sind",
  "codingWorkbench.task.cancelStart": "Start abbrechen",
  "codingWorkbench.task.startCancelled.by-person": "Start abgebrochen",
  "codingWorkbench.task.startCancelled.draft-changed":
    "Start abgebrochen: Der Aufgabentext hat sich geändert. Starte noch einmal.",
  "codingWorkbench.task.startCancelled.selection-changed":
    "Start abgebrochen: Der Modus oder eine andere Auswahl für diesen Lauf hat sich geändert. Prüfe das und starte noch einmal.",
  "codingWorkbench.task.startCancelled.workspace-changed":
    "Start abgebrochen: Ordner, Zweig, Modell oder Denkstufe haben sich geändert. Starte noch einmal.",
  "codingWorkbench.task.startCancelled.blocked":
    "Start abgebrochen: Ein Start ist noch nicht möglich.",
  "codingWorkbench.task.startCancelled.window-closed": "Start abgebrochen",
  "codingWorkbench.task.start": "Coding-Lauf starten",
  "codingWorkbench.composer.pause": "Lauf pausieren",
  "codingWorkbench.composer.taskBranchMoved":
    "Diese Aufgabe war auf {taskBranch}. Der Checkout steht jetzt auf {nextBranch}. Bestätige den aktuellen Branch oder wähle den Branch der Aufgabe, bevor du fortfährst.",
  "codingWorkbench.composer.taskBranchDetached":
    "Diese Aufgabe war auf {taskBranch}. Der Checkout hat aktuell keinen lokalen Branch. Wähle einen Branch, bevor du fortfährst.",
  "codingWorkbench.composer.taskBranchContinue": "Auf {branch} fortfahren",
  "codingWorkbench.composer.taskBranchConfirmFailed":
    "Der Branch konnte nicht bestätigt werden. Aktualisiere den Checkout und versuche es erneut.",
  "codingWorkbench.composer.taskBranchActiveSchedules":
    "Pausiere die aktiven geplanten Fortsetzungen dieser Aufgabe, bevor du auf einem anderen Branch fortfährst.",
  "codingWorkbench.composer.resume": "Lauf fortsetzen",
  "codingWorkbench.composer.send": "Rückfrage senden",
  "codingWorkbench.composer.sendNow": "Jetzt senden",
  "codingWorkbench.composer.sendNow.help":
    "Jetzt senden: Die Nachricht erreicht die laufende Aufgabe in ihrem nächsten Schritt (Enter)",
  "codingWorkbench.composer.queue": "Nachricht einreihen",
  "codingWorkbench.composer.queue.help":
    "Einreihen: Die Nachricht wird nach der aktuellen Arbeit der laufenden Aufgabe zugestellt (Strg oder Cmd+Enter)",
  "codingWorkbench.composer.blocked.emptyMessage": "Schreibe zuerst eine Nachricht.",
  "codingWorkbench.composer.delivery.steer":
    "Nachricht gesendet. Sie erreicht die laufende Aufgabe in ihrem nächsten Schritt.",
  "codingWorkbench.composer.delivery.queue":
    "Nachricht eingereiht. Sie wird nach der aktuellen Arbeit der laufenden Aufgabe zugestellt.",
  "codingWorkbench.composer.delivery.failed":
    "Die Nachricht wurde nicht gesendet; dein Text bleibt erhalten. Die Aufgabe ist möglicherweise gerade fertig geworden, eine referenzierte Datei ist nicht mehr verfügbar, oder diese Laufzeit nimmt während der Arbeit keine Nachrichten an.",
  "codingWorkbench.composer.references.label": "Referenzierte Dateien",
  "codingWorkbench.composer.references.remove": "Verweis auf {path} entfernen",
  "codingWorkbench.composer.references.picker.title": "Eine Aufgabendatei referenzieren",
  "codingWorkbench.composer.references.picker.results": "Passende Aufgabendateien",
  "codingWorkbench.composer.references.picker.option": "{path} referenzieren",
  "codingWorkbench.composer.references.picker.agent": "Agent {name} erwähnen",
  "codingWorkbench.composer.references.picker.agentKind": "Agent",
  "codingWorkbench.composer.skills.title": "Einen Skill verwenden",
  "codingWorkbench.composer.skills.results": "Skills dieser Aufgabe",
  "codingWorkbench.composer.skills.option": "Skill {name} verwenden",
  "codingWorkbench.composer.skills.found":
    "Verfügbare Skills: {count}. Wähle mit den Pfeiltasten und bestätige mit Enter.",
  "codingWorkbench.composer.skills.loading": "Skills werden geladen...",
  "codingWorkbench.composer.skills.empty": "Keine passenden Skills.",
  "codingWorkbench.composer.skills.none": "Diese Aufgabe bietet keine Skills an.",
  "codingWorkbench.composer.skills.error": "Skills konnten nicht geladen werden.",
  "codingWorkbench.composer.skills.retry": "Erneut versuchen",
  "codingWorkbench.composer.references.picker.active": "{name}, {position} von {total}",
  "codingWorkbench.composer.references.picker.hint":
    "Tippe, um die Dateien der Aufgabe zu durchsuchen.",
  "codingWorkbench.composer.references.picker.searching": "Dateien werden gesucht...",
  "codingWorkbench.composer.references.picker.found":
    "{count} Dateien gefunden. Wähle mit den Pfeiltasten und referenziere mit Enter.",
  "codingWorkbench.composer.references.picker.empty": "Keine passenden Dateien.",
  "codingWorkbench.composer.references.picker.error":
    "Die Dateisuche ist fehlgeschlagen. Tippe erneut, um es noch einmal zu versuchen.",
  "codingWorkbench.composer.references.picker.limit":
    "In einer Nachricht können höchstens {count} Dateien referenziert werden.",
  "codingWorkbench.composer.commands.title": "Einen Slash-Befehl ausführen",
  "codingWorkbench.composer.commands.results": "Passende Befehle",
  "codingWorkbench.composer.commands.option": "Befehl /{name} ausführen",
  "codingWorkbench.composer.commands.active": "/{name}, {position} von {total}",
  "codingWorkbench.composer.commands.loading": "Befehle werden geladen...",
  "codingWorkbench.composer.commands.found":
    "Verfügbare Befehle: {count}. Wähle mit den Pfeiltasten und bestätige mit Enter.",
  "codingWorkbench.composer.commands.empty": "Keine passenden Befehle.",
  "codingWorkbench.composer.commands.none": "Diese Aufgabe bietet keine Slash-Befehle an.",
  "codingWorkbench.composer.commands.error": "Die Befehle konnten nicht geladen werden.",
  "codingWorkbench.composer.commands.retry": "Erneut versuchen",
  "codingWorkbench.composer.commands.init.description":
    "Geführte Einrichtung der AGENTS.md für dieses Repository",
  "codingWorkbench.composer.commands.review.description":
    "Änderungen prüfen [commit|branch|pr]; standardmäßig die nicht committeten Änderungen",
  "codingWorkbench.composer.model.label": "Coding-Modell",
  "codingWorkbench.composer.model.selected": "Coding-Modell: {model}",
  "codingWorkbench.composer.model.menu": "Coding-Modell auswählen",
  "codingWorkbench.composer.model.none": "Kein Coding-Modell verfügbar",
  "codingWorkbench.composer.source.label": "Modellquelle",
  "codingWorkbench.composer.source.menu": "Modellquelle auswählen",
  "codingWorkbench.composer.effort.label": "Reasoning-Stufe",
  "codingWorkbench.composer.effort.minimal": "Minimal",
  "codingWorkbench.composer.effort.low": "Niedrig",
  "codingWorkbench.composer.effort.medium": "Mittel",
  "codingWorkbench.composer.effort.high": "Hoch",
  "codingWorkbench.composer.effort.xhigh": "Extra hoch",
  "codingWorkbench.composer.authority.label": "Rechte für diesen Lauf",
  "codingWorkbench.composer.authority.ceiling":
    "{requested} liegt über der Berechtigungsgrenze dieser Installation, daher starten Läufe mit {ceiling}.",
  "codingWorkbench.composer.authority.error.hydrate":
    "Die Rechte konnten nicht geladen werden. „Um Genehmigung bitten“ bleibt ausgewählt.",
  "codingWorkbench.composer.authority.error.persist":
    "Die Rechte konnten nicht gespeichert werden. Die vorherige Auswahl bleibt aktiv.",
  "codingWorkbench.composer.place.fromBranch": "von {branch}",
  "codingWorkbench.composer.place.show": "Projekt, Ort und Branch zeigen",
  "codingWorkbench.composer.place.hide": "Projekt, Ort und Branch ausblenden",
  "codingWorkbench.composer.agent.label": "Was Keiko tut",
  "codingWorkbench.composer.agent.build": "Bauen",
  "codingWorkbench.composer.agent.plan": "Planen",
  "codingWorkbench.composer.agent.build.description":
    "Keiko ändert Dateien und führt Befehle im gewählten Modus aus.",
  "codingWorkbench.composer.agent.plan.description":
    "Keiko soll das Projekt analysieren und einen Plan vorschlagen. Die gewählten Rechte gelten weiterhin.",
  "codingWorkbench.composer.agent.custom.description":
    "Ein Primär-Agent, den dieses Repository definiert; er arbeitet im gewählten Modus.",
  "codingWorkbench.composer.enterIgnored":
    "Die Frage, die du gerade beantwortet hast, ist nicht mehr offen. Enter hat hier deshalb nichts ausgelöst. Klicke in dieses Feld oder verlasse es und komm zurück, dann wirkt Enter wieder.",
  "codingWorkbench.composer.draft": "Entwurf",
  "codingWorkbench.composer.draftClear": "Leeren",
  "codingWorkbench.composer.draftCleared": "Entwurf geleert",
  "codingWorkbench.composer.draftUndo": "Rückgängig",
  "codingWorkbench.composer.help":
    "Pausiere den Lauf, um die Rückfrage zu senden. Für diesen Lauf ist keine Warteschlange verfügbar.",
  "codingWorkbench.composer.taskSeedWaiting":
    "Eine Aufgabe aus dem Chat wartet auf dieses Fenster. Es zeigt noch einen Lauf; drücke „Neue Aufgabe“, um die Aufgabe in das Eingabefeld zu übernehmen.",
  "codingWorkbench.composer.taskSeedUnread":
    "Eine Aufgabe aus dem Chat wartet, weil dieses Fenster seinen Coding-Lauf nicht lesen konnte.",
  "codingWorkbench.composer.taskSeedStatusRetry": "Status erneut prüfen",
  "codingWorkbench.composer.taskSeedTooLong":
    "Die Chat-Übergabe überschreitet das Limit für Aufgaben in der Werkbank. Kürze sie oder wähle den Text aus, den du hinzufügen möchtest.",
  "codingWorkbench.composer.taskSeedWouldOverflow":
    "Die Chat-Übergabe und dein Entwurf überschreiten zusammen das Aufgabenlimit. Kürze einen der Texte und wähle aus, was du hinzufügen möchtest.",
  "codingWorkbench.composer.taskSeedReviewReady":
    "Die Chat-Übergabe wartet. Prüfe den Text und füge ihn deinem Entwurf hinzu, wenn du so weit bist.",
  "codingWorkbench.composer.taskSeedEdit": "Chat-Übergabe prüfen",
  "codingWorkbench.composer.taskSeedText": "Text aus dem Chat zum Hinzufügen",
  "codingWorkbench.composer.taskSeedSpace": "Platz in deinem Aufgabenentwurf: {count} Zeichen.",
  "codingWorkbench.composer.taskSeedAdd": "Zum Entwurf hinzufügen",
  "codingWorkbench.composer.taskSeedSourceLoading": "Chat-Übergabe wird wiederhergestellt …",
  "codingWorkbench.composer.taskSeedSaveFailed":
    "Keiko konnte deine Auswahl nicht speichern. Die Übergabe bleibt offen.",
  "codingWorkbench.composer.taskSeedSourceUnavailable":
    "Keiko konnte diese Chat-Übergabe nicht wiederherstellen.",
  "codingWorkbench.composer.taskSeedSlotUnavailable":
    "Diese Workbench konnte die Chat-Übergabe nicht erneut zur Prüfung öffnen. Du kannst es erneut versuchen oder in Chat eine neue Übergabe starten.",
  "codingWorkbench.composer.taskSeedSourceRetry": "Chat-Übergabe erneut laden",
  "codingWorkbench.composer.taskSeedDismiss": "Chat-Übergabe verwerfen",
  "codingWorkbench.composer.workspaceMismatch":
    "Dieser Lauf behält die Autorität des Arbeitsbereichs, in dem er gestartet wurde; dieser ist nicht mehr der aktive. Das Informationspanel und der Laufstatus beschreiben weiterhin diesen Lauf. Wechsle über die Workspace-Auswahl oben zurück, um seine Dateien zu prüfen oder zu bearbeiten.",
  "codingWorkbench.composer.blocked.busy": "Keiko verarbeitet gerade eine Runtime-Aktion.",
  "codingWorkbench.composer.blocked.emptyStart": "Beschreibe zuerst, was Keiko tun soll.",
  "codingWorkbench.composer.blocked.undoOpen":
    "Ein Rückgängig oder Wiederherstellen ist nicht abgeschlossen. Schließe es ab oder schließe den Hinweis dazu.",
  "codingWorkbench.composer.blocked.emptyFollowUp": "Schreibe zuerst eine Rückfrage.",
  "codingWorkbench.composer.blocked.commandsLoading":
    "Keiko lädt noch die Befehle dieser Aufgabe. Sende gleich noch einmal.",
  "codingWorkbench.composer.blocked.pauseDecision":
    "Dieser pausierte Lauf wartet auf eine erforderliche Entscheidung. Nutze die oben angezeigte Entscheidungsaktion.",
  "codingWorkbench.composer.blocked.notReady":
    "Keiko ist noch nicht startbereit. Prüfe die Workbench-Informationen oben.",
  "codingWorkbench.composer.blocked.pairingFailed":
    "Keiko konnte diese Browsersitzung nicht prüfen.",
  "codingWorkbench.pairing.recheck": "Browsersitzung erneut prüfen",
  "codingWorkbench.composer.blocked.pairing":
    "Keiko prüft noch, ob diese Browsersitzung gekoppelt ist.",
  "codingWorkbench.composer.blocked.unpaired":
    "Dieser Browser ist nicht verbunden; Keiko kann hier keinen Coding-Lauf starten. Wähle „Browser verbinden“ und versuche es erneut.",
  "codingWorkbench.composer.blocked.modelSource": "Keiko prüft noch die Modellquelle.",
  "codingWorkbench.composer.blocked.workspace": "Keiko prüft noch den Task-Workspace.",
  "codingWorkbench.composer.blocked.runtime": "Keiko prüft noch die Coding-Runtime.",
  "codingWorkbench.composer.blocked.run": "Keiko prüft noch den aktuellen Laufstatus.",
  "codingWorkbench.composer.blocked.modelSourceUnavailable":
    "Die Modellquelle ist gerade nicht nutzbar. Prüfe sie unter Einstellungen > Modelle.",
  "codingWorkbench.composer.blocked.modelSourceUnreachable":
    "Keiko konnte das Modell-Gateway bei der letzten Prüfung nicht erreichen. Prüfe die Verbindung unter Einstellungen > Modelle.",
  "codingWorkbench.composer.blocked.workspaceUnbound":
    "Wähle das Repository oder den Ordner, in dem Keiko arbeiten soll.",
  "codingWorkbench.composer.blocked.workspaceUnhealthy":
    "Der Task-Workspace kann gerade keinen Lauf aufnehmen (Zustand: {health}). Prüfe den Ordner oder wähle ein anderes Repository oder einen anderen Ordner.",
  "codingWorkbench.composer.blocked.runActive":
    "Ein Coding-Lauf ist noch aktiv. Warte, bis er endet, oder halte ihn zuerst an.",
  "codingWorkbench.composer.blocked.runDecision":
    "Der aktuelle Coding-Lauf wartet auf deine Entscheidung. Beantworte zuerst seine Anfrage.",
  "codingWorkbench.composer.blocked.modelSelection":
    "Es ist noch kein Coding-Modell ausgewählt. Keiko wählt eines aus, sobald ein Modell bereit ist. Erscheint keines, wähle eines über Coding-Modell auswählen oder aktiviere zuerst ein Modell unter Einstellungen > Modelle.",
  "codingWorkbench.editorBridge.reconnecting":
    "Bearbeitungen sind pausiert: Die Editor-Bridge wird neu verbunden.",
  "codingWorkbench.questions.sectionLabel": "Laufzeitfragen",
  "codingWorkbench.questions.eyebrow": "Eingabe erforderlich",
  "codingWorkbench.questions.title": "Laufzeitfragen",
  "codingWorkbench.questions.help":
    "Der Lauf bleibt pausiert, bis du antwortest oder ablehnst. Fragetext ist flüchtig und wird niemals gespeichert.",
  "codingWorkbench.questions.ready": "{count} Fragesatz wartet auf deine Eingabe.",
  "codingWorkbench.questions.loading": "Suche nach Laufzeitfragen…",
  "codingWorkbench.questions.empty": "Keine ausstehenden Laufzeitfragen.",
  "codingWorkbench.questions.offline": "Der Fragedienst ist offline.",
  "codingWorkbench.questions.error": "Fragen konnten nicht aktualisiert werden.",
  "codingWorkbench.questions.unchecked":
    "Keiko konnte nicht prüfen, ob dieser Lauf eine Frage an dich hat.",
  "codingWorkbench.questions.stale": "Fragestatus geändert. Erneut prüfen, um fortzufahren.",
  "codingWorkbench.questions.submitting": "Deine Antwort wird übermittelt…",
  "codingWorkbench.questions.terminal": "Der Coding-Lauf ist beendet.",
  "codingWorkbench.questions.unpaired":
    "Dieser Browser ist nicht verbunden, daher kann die Frage nicht angezeigt werden. Wähle „Browser verbinden“, um weiterzuarbeiten.",
  "codingWorkbench.pairing.unpaired":
    "Dieser Browser ist nicht verbunden. Wähle „Browser verbinden“, um weiterzuarbeiten.",
  "codingWorkbench.questions.answerFailed":
    "Deine Antwort wurde nicht angenommen ({code}). Die Frage ist weiterhin offen — sende sie erneut.",
  "codingWorkbench.questions.answerRejected":
    "Wähle für jede Frage eine der aufgeführten Optionen. Gib freien Text nur ein, wenn eine eigene Antwort angeboten wird. Die Frage ist weiterhin offen ({code}).",
  "codingWorkbench.questions.rejectFailed":
    "Das Ablehnen der Frage wurde nicht angenommen ({code}). Die Frage ist weiterhin offen — versuche es erneut.",
  "codingWorkbench.questions.retry": "Erneut prüfen",
  "codingWorkbench.questions.requestTitle": "Die Laufzeit benötigt deine Eingabe",
  "codingWorkbench.changes.linesMayHaveChanged":
    "Diese Zeilen können sich geändert haben, seit du sie ausgewählt hast. Prüfe sie, bevor du sie zum Entwurf hinzufügst.",
  "codingWorkbench.changes.linesChecked": "Zeilen geprüft",
  "codingWorkbench.questions.closeUnsent":
    "Diese Workbench schließen und deine noch nicht gesendeten Antworten verwerfen?",
  "codingWorkbench.questions.required": "Beantworte jede Frage vor dem Senden.",
  "codingWorkbench.questions.answer": "Antwort senden",
  "codingWorkbench.questions.reject": "Frage ablehnen",
  "codingWorkbench.questions.multipleHint": "Alle zutreffenden auswählen.",
  "codingWorkbench.questions.customLabel": "Eigene Antwort für {header}",
  "codingWorkbench.setup.eyebrow": "Workspace",
  "codingWorkbench.repository.choose": "Coding-Repository auswählen",
  "codingWorkbench.repository.chooseBranch": "Coding-Branch auswählen",
  "codingWorkbench.repository.label": "Repository",
  "codingWorkbench.repository.branchLabel": "Branch",
  "codingWorkbench.repository.locationLabel": "Arbeitsort",
  "codingWorkbench.repository.locationLocal": "Lokal",
  "codingWorkbench.repository.locationWorktree": "Neuer lokaler Worktree",
  "codingWorkbench.repository.locationBinding": "Gewählten Checkout vorbereiten…",
  "codingWorkbench.repository.holdStarting":
    "Der Arbeitsbereich ist schreibgeschützt, solange ein Coding-Lauf startet.",
  "codingWorkbench.repository.holdUndo":
    "Der Arbeitsbereich ist schreibgeschützt, solange du Änderungen eines Coding-Laufs rückgängig machen kannst.",
  "codingWorkbench.repository.holdOther":
    "Der Arbeitsbereich ist schreibgeschützt, solange ein anderer Coding-Vorgang ihn nutzt.",
  "codingWorkbench.repository.holdRecheck": "Erneut prüfen",
  "codingWorkbench.repository.locationError":
    "Der gewählte Checkout konnte nicht geöffnet werden. Wähle den Branch in Git und versuche es erneut.",
  "codingWorkbench.repository.worktreeLostTitle": "Dieser Worktree ist nicht mehr verfügbar",
  "codingWorkbench.repository.worktreeLostBody":
    "Diese Coding Workbench hat den Worktree nicht mehr, in dem sie gearbeitet hat. Wähle, wo der nächste Lauf arbeitet. Lokal ist dein eigener Ordner.",
  "codingWorkbench.repository.worktreeLostBodyWorktreeOnly":
    "Diese Coding Workbench hat den Worktree nicht mehr, in dem sie gearbeitet hat. Der nächste Lauf braucht einen neuen.",
  "codingWorkbench.repository.startPlaceTitle": "Wo soll der nächste Lauf arbeiten?",
  "codingWorkbench.repository.startPlaceWorktreeOnly":
    "Keiko konnte den bisherigen Worktree dieses Fensters nicht zuordnen. Beginne mit einem neuen Worktree.",
  "codingWorkbench.repository.startPlaceBody":
    "In deinem eigenen Ordner arbeitet Keiko hier erst, wenn du es wählst. Lokal ist dein eigener Ordner.",
  "codingWorkbench.repository.startFolderTitle": "Direkt in diesem Ordner arbeiten?",
  "codingWorkbench.repository.startFolderBody":
    "Keiko hat hier kein Git-Repository gefunden, darum gibt es keinen Worktree. Lokal ist dein eigener Ordner. Du kannst auch ein Repository wählen.",
  "codingWorkbench.repository.startFolderBodyNoGit":
    "Git ist nicht installiert, darum gibt es keinen Worktree. Lokal ist dein eigener Ordner.",
  "codingWorkbench.repository.newPlaceTitle": "Der neue Worktree ist noch nicht bereit",
  "codingWorkbench.repository.newPlaceBody":
    "Keiko ist noch nicht auf den neuen Worktree gewechselt, darum startet nichts.",
  "codingWorkbench.repository.newPlaceKeepPrevious": "Bisherigen verwenden",
  "codingWorkbench.repository.worktreeLostNew": "Neuer Worktree",
  "codingWorkbench.repository.worktreeLostLocal": "Lokal arbeiten",
  "codingWorkbench.repository.locationUnregistered":
    "Keiko findet diesen Ordner nicht mehr unter den hinzugefügten Ordnern. Füge ihn erneut hinzu und versuche es dann noch einmal.",
  "codingWorkbench.repository.locationRunActive":
    "Ein Coding-Lauf ist noch aktiv, in diesem oder in einem anderen Repository. Öffne diesen Lauf in der Coding Workbench und wähle „Lauf anhalten“, dann „Erneut versuchen“.",
  "codingWorkbench.repository.locationUnbound":
    "Verbinde dieses Repository in Git erneut und wähle dann „Erneut versuchen“.",
  "codingWorkbench.repository.gitCommandFailed":
    "Der Git-Befehl zum Lesen der Branches ist fehlgeschlagen. Versuche es erneut.",
  "codingWorkbench.repository.locationGitUnreadable":
    "Git konnte diesen Checkout nicht öffnen. Prüfe, ob Git installiert ist und ob du den obersten Ordner des Repositorys gewählt hast, und versuche es dann erneut.",
  "codingWorkbench.repository.locationUnsafe":
    "Git öffnet dieses Repository nicht, weil sein Ordner einem anderen Konto gehört. Wähle ein Repository, dessen Ordner dir gehört.",
  "codingWorkbench.repository.cloneAction": "Repository klonen…",
  "codingWorkbench.repository.openFolderAction": "Ordner öffnen…",
  "codingWorkbench.repository.removeAction": "Repository entfernen…",
  "codingWorkbench.repository.removeTitle": "{name} aus Keiko entfernen?",
  "codingWorkbench.repository.removeBody":
    "Keiko nimmt dieses Repository aus seiner Liste und löscht seine Chats endgültig. Das lässt sich nicht rückgängig machen. Der Ordner und seine Dateien bleiben auf deiner Festplatte.",
  "codingWorkbench.repository.removeWithTasksBody":
    "Dieses Repository hat noch Coding-Aufgaben. Beim Entfernen werden sie zusammen mit seinen Chats endgültig aus dem Coding-Verlauf gelöscht. Das lässt sich nicht rückgängig machen. Der Ordner und seine Dateien bleiben auf deiner Festplatte.",
  "codingWorkbench.repository.removeUnavailableNote":
    "Keiko findet diesen Ordner gerade nicht. Liegt er auf einem Laufwerk, das nicht verbunden ist, verbinde es zuerst. Hast du den Ordner verschoben, füge ihn mit „Ordner öffnen…“ an seinem neuen Ort hinzu: Seine Chats bleiben bei diesem Eintrag, und beim Entfernen des Eintrags werden sie endgültig gelöscht.",
  "codingWorkbench.repository.removeMemoryNote":
    "Was Keiko sich zu diesem Repository gemerkt hat, bleibt gespeichert. Fügst du den Ordner später vom selben Ort wieder hinzu, nutzt Keiko es wieder.",
  "codingWorkbench.repository.removeConfirm": "Entfernen",
  "codingWorkbench.repository.removeWithTasksConfirm": "Mit Coding-Aufgaben entfernen",
  "codingWorkbench.repository.removeWithTasksCheck": "Auch seine Coding-Aufgaben endgültig löschen",
  "codingWorkbench.repository.removeCancel": "Abbrechen",
  "codingWorkbench.repository.removeClose": "Schließen",
  "codingWorkbench.repository.removed": "{name} wurde aus Keiko entfernt.",
  "codingWorkbench.repository.removing": "Wird entfernt…",
  "codingWorkbench.repository.removeFailed":
    "Keiko konnte dieses Repository nicht entfernen. Versuche es erneut.",
  "codingWorkbench.repository.removeTimeout":
    "Keiko hat nicht rechtzeitig eine Antwort bekommen. Das Repository kann im Hintergrund noch entfernt werden; prüfe die Repository-Liste oder versuche es erneut.",
  "codingWorkbench.repository.removeMultiRoot":
    "Dieses Repository ist ein Ordner eines Arbeitsbereichs mit mehreren Ordnern und lässt sich hier nicht entfernen. Entferne es zuerst in Dateien aus diesem Arbeitsbereich.",
  "codingWorkbench.repository.removeNotPaired":
    "Zum Löschen des Coding-Verlaufs muss dieser Browser verbunden sein, daher wurde nichts entfernt. Schließe diesen Dialog, wähle „Browser verbinden“ und entferne das Repository erneut.",
  "codingWorkbench.repository.removeRunActive":
    "Ein Coding-Lauf dieses Repositorys ist noch aktiv. Öffne diesen Lauf in der Coding Workbench und wähle „Lauf anhalten“ und entferne das Repository dann. Wird kein Lauf angezeigt, starte Keiko neu.",
  "codingWorkbench.repository.removeOptionHint": "{path} · wähle es, um es aus Keiko zu entfernen",
  "codingWorkbench.repository.search": "Repositories suchen",
  "codingWorkbench.repository.searchBranch": "Branches suchen",
  "codingWorkbench.repository.noMatches": "Keine passenden Repositories.",
  "codingWorkbench.repository.noBranchMatches": "Keine passenden Branches.",
  "codingWorkbench.repository.noBranch": "Kein Branch",
  "codingWorkbench.repository.loading": "Repositories werden geladen…",
  "codingWorkbench.repository.none": "Repository auswählen",
  "codingWorkbench.repository.noProject": "Noch kein Projekt gewählt: Wähle einen Ordner.",
  "codingWorkbench.repository.chooseFolder": "Ordner wählen",
  "codingWorkbench.repository.unavailable": "nicht verfügbar",
  "codingWorkbench.repository.unavailableHelp":
    "Keiko findet den Ordner dieses Repositorys nicht. Wurde er verschoben, wähle „Ordner öffnen…“ und dann den neuen Ort. Um dieses Repository zu vergessen, wähle es in der Repository-Liste und bestätige.",
  "codingWorkbench.repository.changedHelp":
    "Der Ordner hinter diesem Repository hat sich verändert, seit Keiko ihn verbunden hat, zum Beispiel weil er gelöscht und neu geklont wurde. Wähle „Repository erneut verbinden“, um ihn wieder zu nutzen.",
  "codingWorkbench.repository.unregisteredHelp":
    "Dieser Ordner gehört nicht mehr zu den Repositories von Keiko. Wähle ein anderes Repository oder „Ordner öffnen…“, um ihn erneut hinzuzufügen.",
  "codingWorkbench.repository.reconnect": "Repository erneut verbinden",
  "codingWorkbench.repository.reconnectFailed":
    "Keiko konnte dieses Repository nicht erneut verbinden. Öffne Git, verbinde es dort erneut und wähle es dann noch einmal.",
  "codingWorkbench.repository.reconnecting": "Verbinde neu…",
  "codingWorkbench.repository.reconnectChoiceFailed":
    "Dieser Ordner konnte nicht erneut verbunden werden. Prüfe ihn in Git.",
  "codingWorkbench.repository.changedReason":
    "Seit dem Hinzufügen geändert. Wenn du ihn auswählst, wird der Ordner erneut verbunden.",
  "codingWorkbench.repository.gitUnavailableHelp":
    "Der Git-Status dieses Ordners konnte nicht gelesen werden – möglicherweise ist er kein Git-Repository. Öffne Git, um das zu prüfen.",
  "codingWorkbench.repository.folderModeHint":
    "Kein Git-Repository: Keiko bearbeitet, führt aus und prüft hier, ohne Commits oder Pushes.",
  "codingWorkbench.repository.folderModeHintNoGit":
    "Git ist nicht installiert: Keiko bearbeitet, führt aus und prüft hier, ohne Commits oder Pushes.",
  "codingWorkbench.repository.folderModeUnsupported":
    "Auf dieser Installation führt Keiko eine Coding-Aufgabe nur in einem neuen Worktree eines Git-Repositorys aus und kann daher nicht in diesem Ordner arbeiten. Wähle ein Git-Repository.",
  "codingWorkbench.repository.folderModeUnsupportedNoGit":
    "Git ist nicht installiert. Auf dieser Installation führt Keiko eine Coding-Aufgabe nur in einem neuen Worktree aus, und der braucht Git. Installiere Git und starte Keiko danach neu.",
  "codingWorkbench.repository.deniedHelp":
    "Keiko darf diesen Ordner nicht lesen: Sein Ort ist aus Sicherheitsgründen von der Leseoberfläche ausgeschlossen, etwa weil er im eigenen Zustandsordner eines Werkzeugs liegt, oder der Zugriff wurde verweigert. Das ist eine Richtlinienentscheidung, kein fehlendes Git-Repository. Wähle ein Repository außerhalb dieses Orts oder öffne Git, um die Ablehnung zu sehen.",
  "codingWorkbench.repository.deniedBlocker":
    "Keiko darf diesen Ordner nicht lesen. Wähle ein Repository an einem anderen Ort.",
  "codingWorkbench.repository.loadError":
    "Repositories konnten nicht geladen werden. Aktualisiere die Liste und versuche es erneut.",
  "codingWorkbench.repository.retryLoad": "Erneut versuchen",
  "codingWorkbench.repository.manage": "Git öffnen",
  "codingWorkbench.setup.title": "Code-Einrichtung",
  "codingWorkbench.setup.help":
    "Bereite einen gesteuerten Aufgabenarbeitsbereich für das ausgewählte Repository vor.",
  "codingWorkbench.setup.folderHelp":
    "Öffne den ausgewählten Ordner für Keiko. Keiko arbeitet ohne Branch direkt in diesem Ordner.",
  "codingWorkbench.setup.folderBindFailed":
    "Der Ordner konnte nicht für den Workbench geöffnet werden. Prüfe, ob er noch verfügbar ist, und versuche es erneut.",
  "codingWorkbench.setup.repositoryNotConnected":
    "Dieses Repository ist in Git nicht verfügbar. Verbinde es dort erneut und wähle es dann aus.",
  "codingWorkbench.setup.repositoryCatalogUnavailable":
    "Keiko konnte dieses Repository in Git nicht prüfen. Versuche es erneut.",
  "codingWorkbench.setup.submit": "Workspace binden",
  "codingWorkbench.setup.binding": "Wird gebunden…",
  "codingWorkbench.setup.verifying": "Wird verifiziert…",
  "codingWorkbench.setup.reconcileFailed":
    "Der Workspace konnte nicht verifiziert werden. Die Reconciliation hat keinen sauberen, passenden Checkout bestätigt, daher bleibt der Lauf nicht verfügbar. Prüfe das Repository und versuche es erneut.",
  "codingWorkbench.setup.branchConflict":
    "Der Aufgabenbranch für diesen Coding-Lauf existiert bereits. Entferne den früheren Branch oder den zugehörigen verwalteten Arbeitsbereich. Alternativ kannst du einen anderen Zielbranch wählen.",
  "codingWorkbench.setup.invalidBaseBranch":
    "Der Zielbranch existiert in diesem Repository nicht. Gib einen lokal auflösbaren Branch an, zum Beispiel den ausgecheckten Branch.",
  "codingWorkbench.setup.invalidRequest":
    "Keiko kann diesen Repository-Pfad oder Zielbranch so nicht verwenden. Branch-Namen dürfen nur Buchstaben, Ziffern und die Zeichen . _ - / ( ) + @ = , enthalten. Wähle einen anderen Branch oder benenne ihn um und binde dann erneut.",
  "codingWorkbench.setup.missingRepository":
    "Der Repository-Pfad liegt in keinem lokalen Git-Repository. Gib den Pfad eines vorhandenen Checkouts an.",
  "codingWorkbench.setup.unsafePath":
    "In diesem Ordner kann Keiko nicht arbeiten: Er liegt außerhalb der erlaubten Ordner oder enthält Keikos eigenes Programm oder seine Daten. Wähle einen anderen Ordner.",
  "codingWorkbench.setup.lockContention":
    "Eine andere Aktion hält diesen Task Workspace gerade. Warte einen Moment und versuche es dann erneut.",
  "codingWorkbench.setup.provisioningFailed":
    "Keiko konnte den verwalteten Task Workspace für dieses Repository nicht anlegen. Repository-Pfad und Zielbranch wurden akzeptiert; das Aktivitätsprotokoll enthält die Ursache.",
  "codingWorkbench.setup.provisioningUnavailable":
    "Verwaltete Task Workspaces sind auf dieser Installation nicht konfiguriert, daher kann kein Workspace gebunden werden.",
  "codingWorkbench.setup.repairRequired":
    "Für dieses Repository und diesen Branch existiert bereits ein verwalteter Workspace, den Keiko nicht erneut verifizieren konnte: {finding}. Die Reparatur {effect}. Keiko kann den ursprünglichen Worktree nicht von einem Ersatz am selben Pfad unterscheiden; die Freigabe registriert also, was dort auf der Festplatte liegt — prüfe den Worktree zuerst unter „Task Workspaces“, wenn seine Herkunft unklar ist.",
  "codingWorkbench.setup.repairEffect.reconcilePointer":
    "registriert den vorhandenen Worktree an Ort und Stelle neu; nichts wird gelöscht",
  "codingWorkbench.setup.repairEffect.recreateWorktree":
    "entfernt die veraltete Worktree-Registrierung und baut den Worktree aus seinem Aufgabenbranch neu auf; committete Arbeit auf dem Branch bleibt erhalten",
  "codingWorkbench.setup.repairEffect.releaseStaleLock":
    "gibt die veraltete Sperre einer abgebrochenen Aktion frei; der Worktree bleibt unberührt",
  "codingWorkbench.setup.repairEffect.acceptMovedHead":
    "übernimmt den aktuellen Commit des Worktrees als verifizierten HEAD; HEAD wurde außerhalb von Keiko bewegt, und weder das Repository noch die Festplatte werden verändert",
  "codingWorkbench.setup.repairEffect.generic":
    "wendet die von Keiko für diesen Befund empfohlene Wiederherstellungsstrategie an",
  "codingWorkbench.setup.boundRefreshFailed":
    "Der Workspace wurde gebunden, aber diese Ansicht konnte nicht aktualisiert werden. Öffne „Task Workspaces“ und nutze „Aktualisieren“.",
  "codingWorkbench.setup.operatorRequired":
    "Für dieses Repository und diesen Branch existiert bereits ein verwalteter Workspace, den Keiko nicht automatisch reparieren kann: {finding}. Prüfe ihn im Task-Workspaces-Panel und versuche es dann erneut.",
  "codingWorkbench.setup.repairFailed":
    "Die Reparatur wurde nicht abgeschlossen. Aktualisiere die Task Workspaces und versuche es erneut.",
  "codingWorkbench.setup.findingUnknown": "sein Zustand konnte nicht erneut verifiziert werden",
  "codingWorkbench.gatewayService.unqualified":
    "Dieser Keiko-Build kann unter Windows keine Coding-Läufe starten. Diese brauchen das Windows-Runtime-Gateway, das nur ein freigegebenes Keiko-Paket nutzen kann. Ein anderes Repository zu wählen, ändert daran nichts.",
  "codingWorkbench.installVolume.notLocal":
    "Coding-Läufe können nicht starten, weil Keiko in einem Netzwerkordner oder einem umgeleiteten Ordner installiert ist. Installiere Keiko auf einem lokalen Laufwerk dieses Computers.",
  "codingWorkbench.installVolume.unverified":
    "Keiko konnte seinen Installationsordner gerade nicht prüfen, weil Windows nicht geantwortet hat. Versuch es gleich noch einmal; wenn es so bleibt, starte Keiko neu.",
  "codingWorkbench.runtime.outdated":
    "Coding-Läufe können nicht starten, weil die mit diesem Keiko installierte Coding-Engine eine ältere Version ist, die Keiko nicht mehr freigibt. Aktualisiere Keiko auf die neueste Version.",
  "codingWorkbench.runtime.disabled":
    "Coding-Läufe sind in der Konfiguration dieser Installation deaktiviert. Bitte den Betreiber, die Coding-Runtime zu aktivieren und Keiko neu zu starten.",
  "codingWorkbench.runtime.platformUnqualified":
    "Keiko hat für diese Installation keine Coding-Runtime gefunden. Die Coding Workbench läuft unter Windows (x64) und macOS, mit einem Keiko-Paket, das die Coding-Runtime enthält. Chat und die anderen Fenster funktionieren wie gewohnt.",
  "codingWorkbench.runtime.npmRuntimePackageMissing":
    "Dieses Keiko wurde mit npm installiert, und das Coding-Runtime-Paket für diesen Computer fehlt. Installiere stattdessen das Keiko-Desktop-Paket für diesen Computer (unter Windows: keiko-windows-x64-setup.exe von der Keiko-Release-Seite); es bringt die Coding-Runtime mit.",
  "codingWorkbench.runtime.managedRuntimePackageMissing":
    "Dieser Keiko-Ordner bringt keine Coding-Runtime für diesen Computer mit, deshalb läuft die Coding Workbench hier nicht. Chat und die anderen Fenster funktionieren wie gewohnt. Deine Administration kann ein Keiko-Paket bereitstellen, das die Coding-Runtime enthält.",
  "codingWorkbench.runtime.portableRuntimeUnverified":
    "Diese Keiko-Desktop-Installation konnte ihre mitgelieferte Coding-Runtime nicht prüfen. Aktualisiere Keiko über „Updates prüfen“ oder lade keiko-windows-x64-setup.exe erneut von der Keiko-Release-Seite.",
  "codingWorkbench.runtime.managedRuntimeUnverified":
    "Dieses Keiko konnte seine mitgelieferte Coding-Runtime nicht prüfen, deshalb läuft die Coding Workbench hier nicht. Möglicherweise fehlt eine Datei oder wurde verändert, zum Beispiel durch Sicherheitssoftware. Chat und die anderen Fenster funktionieren wie gewohnt. Deine Administration kann ein frisches Keiko-Paket bereitstellen.",
  "codingWorkbench.runtime.developmentRefused":
    "Die Entwicklungs-Runtime konnte für diesen Checkout nicht aktiviert werden. Prüfe das Dev-Setup und den Ablehnungsgrund im Aktivitätsprotokoll und starte Keiko danach neu.",
  "codingWorkbench.runtime.payloadMissing":
    "In dieser Installation fehlen Dateien, die die Coding-Runtime benötigt. Repariere oder installiere Keiko mit dem zugehörigen Runtime-Paket neu und starte Keiko danach neu.",
  "codingWorkbench.runtime.payloadUnapproved":
    "Die installierte Coding-Runtime ist für diese Keiko-Version nicht freigegeben. Aktualisiere oder installiere Keiko mit der für diese Version vorgesehenen Runtime neu und starte Keiko danach neu.",
  "codingWorkbench.runtime.payloadUnverified":
    "Keiko konnte die Integrität seiner Coding-Runtime-Dateien nicht bestätigen. Repariere oder installiere Keiko aus einem vertrauenswürdigen Paket neu und starte Keiko danach neu.",
  "codingWorkbench.runtime.secureReadUnavailable":
    "Die für Coding-Läufe erforderliche geschützte Dateilesefunktion ist nicht verfügbar. Repariere oder installiere Keiko mit dem zugehörigen Runtime-Paket neu und starte Keiko danach neu.",
  "codingWorkbench.runtime.loopbackUnavailable":
    "Die lokale Verbindung der Coding-Runtime ist nicht richtig konfiguriert. Bitte den Betreiber, den lokalen Server-Port von Keiko zu prüfen und Keiko neu zu starten.",
  "codingWorkbench.setup.repairAndBind": "Reparieren und binden",
  "codingWorkbench.setup.repairing": "Wird repariert…",
  "codingWorkbench.setup.runtimeUnavailable":
    "Auf dieser Installation kann kein Coding-Lauf gestartet werden. Du kannst weiterhin einen Workspace binden. Prüfe die Startdiagnose im Aktivitätsprotokoll, bevor du die Installation änderst.",
  "codingWorkbench.setup.runtimeEvaluation":
    "Diese Installation nutzt eine ungeprüfte Evaluations-Runtime. Keiko hat keine Apple- oder Microsoft-Codesignatur bestätigt. Keiko prüft die Runtime-Dateien anhand der erwarteten Hashwerte.",
  "codingWorkbench.readiness.modelSource.label": "Modellquelle",
  "codingWorkbench.readiness.modelSource.select": "Verfügbare Quelle auswählen",
  "codingWorkbench.readiness.workspace.label": "Aufgabenarbeitsbereich",
  "codingWorkbench.readiness.workspace.none": "Kein aktiver Aufgabenarbeitsbereich",
  "codingWorkbench.readiness.eventStream.label": "Ereignisstrom",
  "codingWorkbench.readiness.runtime.label": "Coding-Runtime",
  "codingWorkbench.readiness.runtime.pending": "Coding-Runtime wird geprüft…",
  "codingWorkbench.readiness.runtime.verified": "Plattformgeprüft — signierte Runtime",
  "codingWorkbench.readiness.runtime.evaluation":
    "Ungeprüfte Evaluations-Runtime — Plattformsignatur unbestätigt",
  "codingWorkbench.readiness.runtime.unavailable": "Coding-Runtime nicht verfügbar",
  "codingWorkbench.timeline.details": "Laufdetails",
  "codingWorkbench.timeline.technicalEvents": "Technische Ereignisse",
  "codingWorkbench.timeline.closeTechnicalEvents": "Technische Ereignisse schließen",
  "codingWorkbench.activity.group.read": "{count} Dateien gelesen",
  "codingWorkbench.activity.group.read.one": "1 Datei gelesen",
  "codingWorkbench.activity.group.search": "{count} Suchen ausgeführt",
  "codingWorkbench.activity.group.search.one": "1 Suche ausgeführt",
  "codingWorkbench.activity.group.edit": "{count} Dateien bearbeitet",
  "codingWorkbench.activity.group.edit.one": "1 Datei bearbeitet",
  "codingWorkbench.activity.group.command": "{count} Befehle ausgeführt",
  "codingWorkbench.activity.group.command.one": "1 Befehl ausgeführt",
  "codingWorkbench.activity.group.git": "{count} Git-Schritte ausgeführt",
  "codingWorkbench.activity.group.git.one": "1 Git-Schritt ausgeführt",
  "codingWorkbench.activity.group.web": "{count} Seiten abgerufen",
  "codingWorkbench.activity.group.web.one": "1 Seite abgerufen",
  "codingWorkbench.activity.group.plan": "Aufgabenliste {count}-mal aktualisiert",
  "codingWorkbench.activity.group.plan.one": "Aufgabenliste aktualisiert",
  "codingWorkbench.activity.group.other": "{count} weitere Schritte",
  "codingWorkbench.activity.group.other.one": "1 weiterer Schritt",
  "codingWorkbench.timeline.title": "Aktivität",
  "codingWorkbench.timeline.listLabel": "Coding-Lauf-Ereigniszeitleiste",
  "codingWorkbench.timeline.tool.git_status": "Git-Status",
  "codingWorkbench.timeline.tool.repository_search": "Repository-Suche",
  "codingWorkbench.timeline.tool.workspace_discover": "Workspace-Erkennung",
  "codingWorkbench.timeline.tool.workspace_read": "Datei lesen",
  "codingWorkbench.timeline.tool.read": "Datei lesen",
  "codingWorkbench.timeline.tool.glob": "Dateien suchen",
  "codingWorkbench.timeline.tool.grep": "In Dateien suchen",
  "codingWorkbench.timeline.tool.list": "Ordner auflisten",
  "codingWorkbench.timeline.tool.edit": "Datei bearbeiten",
  "codingWorkbench.timeline.tool.write": "Datei schreiben",
  "codingWorkbench.timeline.tool.patch": "Patch anwenden",
  "codingWorkbench.timeline.tool.execute": "Werkzeug ausgeführt",
  "codingWorkbench.timeline.tool.execute_command": "Befehl ausgeführt",
  "codingWorkbench.timeline.tool.execute_schedule": "Geplante Aufgabe",
  "codingWorkbench.timeline.tool.mcp": "MCP-Aktion",
  "codingWorkbench.timeline.tool.unknown": "Werkzeug",
  "codingWorkbench.timeline.tool.shell": "Shell-Befehl",
  "codingWorkbench.timeline.tool.webfetch": "Webabruf",
  "codingWorkbench.timeline.tool.websearch": "Websuche",
  "codingWorkbench.timeline.tool.skill": "Skill",
  "codingWorkbench.timeline.tool.subagent": "Subagent",
  "codingWorkbench.timeline.tool.todo": "Aufgabenliste",
  "codingWorkbench.timeline.tool.question": "Rückfrage",
  "codingWorkbench.timeline.tool.changeset_edit": "Datei bearbeiten",
  "codingWorkbench.timeline.tool.changeset_edit.many": "{count} Dateien bearbeiten",
  "codingWorkbench.timeline.tool.verification": "Prüfung ausführen",
  "codingWorkbench.timeline.tool.research_fetch": "Recherche-Abruf",
  "codingWorkbench.timeline.tool.skill_discover": "Skill-Erkennung",
  "codingWorkbench.timeline.tool.keiko_skill": "Skill",
  "codingWorkbench.timeline.tool.child_agent": "Untergeordneter Agent",
  "codingWorkbench.timeline.tool.git_diff": "Git-Diff",
  "codingWorkbench.timeline.tool.git_stage": "Git-Staging",
  "codingWorkbench.timeline.tool.git_unstage": "Git-Staging aufheben",
  "codingWorkbench.timeline.tool.git_commit": "Git-Commit",
  "codingWorkbench.timeline.tool.git_push": "Git-Push",
  "codingWorkbench.timeline.tool.pull_request": "Pull Request",
  "codingWorkbench.timeline.tool.git_execute": "Git-Vorgang",
  "codingWorkbench.timeline.tool.git_sync": "Git-Synchronisierung",
  "codingWorkbench.timeline.tool.git_branch": "Aufgaben-Branch anlegen",
  "codingWorkbench.timeline.tool.ci_status": "CI-Status",
  "codingWorkbench.changes.title": "Änderungen",
  "codingWorkbench.changes.filePicker": "Geänderte Dateien",
  "codingWorkbench.changes.goToFile": "Zur Datei",
  "codingWorkbench.changes.viewed": "Angesehen",
  "codingWorkbench.changes.addReferences": "Zum Entwurf hinzufügen ({count})",
  "codingWorkbench.changes.selected": "Ausgewählte Zeilen",
  "codingWorkbench.changes.editComment": "Kommentar bearbeiten",
  "codingWorkbench.changes.notesTooLong":
    "Kürze die Kommentare oder füge weniger Zeilen zum Entwurf hinzu.",
  "codingWorkbench.changes.commentOn": "Kommentar zu {reference}",
  "codingWorkbench.changes.keepComment": "Kommentar übernehmen",
  "codingWorkbench.changes.removeLine": "Diese Zeile entfernen",
  "codingWorkbench.changes.cancelComment": "Abbrechen",
  "codingWorkbench.changes.commentHint":
    "Kommentare bleiben in dieser Ansicht, bis du sie zum Aufgabenentwurf hinzufügst.",
  "codingWorkbench.changes.discardPrompt": "Kommentare und Auswahl verwerfen?",
  "codingWorkbench.changes.discardAll": "Alle verwerfen",
  "codingWorkbench.changes.keepEditing": "Weiter bearbeiten",
  "codingWorkbench.changes.clearReferences": "Auswahl leeren",
  "codingWorkbench.changes.diff.fileRegion": "Diff für {path}",
  "codingWorkbench.changes.idle": "Starte einen Lauf, um seine Workspace-Änderungen zu prüfen.",
  "codingWorkbench.changes.loading": "Neueste begrenzte Änderungen werden geladen…",
  "codingWorkbench.changes.bindingLost":
    "Die Aufgaben-Workspace-Bindung des Laufs ist nicht mehr verfügbar. Es wird kein Diff angezeigt.",
  "codingWorkbench.changes.noRepositoryTitle": "Keine Liste der geänderten Dateien",
  "codingWorkbench.changes.noRepositoryBody": "Dieser Ordner ist kein Git-Repository.",
  "codingWorkbench.changes.unavailable": "Änderungen sind nicht verfügbar",
  "codingWorkbench.changes.unavailableLine":
    "Dieser Browser ist möglicherweise nicht verbunden; es wird kein veralteter Diff angezeigt.",
  "codingWorkbench.changes.unpaired":
    "Dieser Browser ist nicht verbunden, daher wird kein Diff angezeigt. Wähle „Browser verbinden“, um den Aufgaben-Workspace dieses Laufs zu lesen.",
  "codingWorkbench.changes.error": "Änderungen konnten nicht aktualisiert werden",
  "codingWorkbench.changes.asOf": "Stand {head}",
  "codingWorkbench.changes.empty":
    "Dieser Lauf enthält in dieser Revision keine Workspace-Änderungen.",
  "codingWorkbench.changes.changedFiles": "{count} geänderte Dateien",
  "codingWorkbench.changes.changedFiles.one": "1 geänderte Datei",
  "codingWorkbench.changes.changedFilesShowing":
    "{count} von {total} geänderten Dateien werden angezeigt",
  "codingWorkbench.changes.virtualInstructions":
    "Liste der geänderten Dateien fokussieren und dann mit Pfeil- oder Bild-auf- und Bild-ab-Tasten scrollen.",
  "codingWorkbench.changes.filesTruncated":
    "Es wurden mehr Dateien geändert, als hier aufgelistet werden können. Es werden nur die ersten angezeigt.",
  "codingWorkbench.changes.fileState.conflicted": "Mit Konflikt",
  "codingWorkbench.changes.fileState.untracked": "Nicht versioniert",
  "codingWorkbench.changes.fileState.stagedAndUnstaged": "Vorgemerkt und nicht vorgemerkt",
  "codingWorkbench.changes.fileState.staged": "Vorgemerkt",
  "codingWorkbench.changes.fileState.unstaged": "Nicht vorgemerkt",
  "codingWorkbench.changes.resize": "Breite der Dateiliste anpassen",
  "codingWorkbench.changes.diff.title": "Diff der ausgewählten Datei",
  "codingWorkbench.changes.diff.open": "Datei-Diff öffnen",
  "codingWorkbench.changes.diff.close": "Änderungen schließen",
  "codingWorkbench.changes.diff.region": "Laufbezogenes Datei-Diff",
  "codingWorkbench.changes.diff.loading": "Diff der ausgewählten Datei wird geladen…",
  "codingWorkbench.changes.diff.empty": "Für diese geänderte Datei ist kein Text-Diff verfügbar.",
  "codingWorkbench.changes.diff.gitError": "Git konnte diese Datei nicht vergleichen.",
  "codingWorkbench.changes.diff.error": "Der Git-Diff der ausgewählten Datei ist nicht verfügbar",
  "codingWorkbench.changes.diff.truncated":
    "Das Diff ist unvollständig. Die Vorschau hat ihre Größenbegrenzung erreicht.",
  "codingWorkbench.diffWindow.preview":
    "Vorschau: {rows} Zeilen · {size} · Dateien: {files}. Wähle eine Datei oder Seite, um bis zu {page} Zeilen auf einmal zu lesen.",
  "codingWorkbench.diffWindow.notice":
    "Dieses Diff ist groß: {rows} Zeilen in {files} Dateien, insgesamt {size}. Es wird jeweils nur eine Datei mit bis zu {page} ihrer Zeilen angezeigt, nichts wird ausgelassen. Wähle eine Datei oder eine Seite, um den Rest zu lesen.",
  "codingWorkbench.diffWindow.files": "Dateien in diesem Diff",
  "codingWorkbench.diff.openInEditor": "{path} im Editor öffnen",
  "codingWorkbench.diffWindow.previewMeta": "{added} {removed} · Vorschau: {size} · {rows} Zeilen",
  "codingWorkbench.diffWindow.fileMeta": "{added} {removed} · {size} · {rows} Zeilen",
  "codingWorkbench.diffWindow.fileMetaBinary": "Binärdatei",
  "codingWorkbench.diffWindow.position":
    "Datei {file} von {files}, Zeilen {from} bis {to} von {rows}",
  "codingWorkbench.diffWindow.positionEmpty": "Datei {file} von {files}, keine Textzeilen",
  "codingWorkbench.diffWindow.pages": "Seiten dieser Datei",
  "codingWorkbench.diffWindow.previous": "Vorherige Zeilen",
  "codingWorkbench.diffWindow.next": "Nächste Zeilen",
  "codingWorkbench.diffWindow.pageOf": "Seite {page} von {pages}",
  "codingWorkbench.changes.diff.addedLine": "Hinzugefügte Zeile",
  "codingWorkbench.changes.diff.deletedLine": "Gelöschte Zeile",
  "codingWorkbench.changes.diff.contextLine": "Kontextzeile",
  "codingWorkbench.changes.diff.metadataLine": "Diff-Metadaten",
  "codingWorkbench.changes.diff.hunkHeader": "Hunk-Kopfzeile",
  "codingWorkbench.changes.diff.hunkTruncated":
    "Dieser Hunk ist unvollständig, weil das begrenzte Diff gekürzt wurde.",
  "codingWorkbench.changes.diff.fileTruncated":
    "Dieses Datei-Diff ist unvollständig, weil das begrenzte Diff gekürzt wurde.",
  "codingWorkbench.changes.diff.binaryFile": "Binärdatei — kein Text-Diff verfügbar.",
  "codingWorkbench.changes.diff.previousPath": " (zuvor {path})",
  "codingWorkbench.changes.diff.elevatedReview": "Erweiterte Prüfung",
  "codingWorkbench.richContent.math.region": "Formel",
  "codingWorkbench.richContent.diff.region": "In der Modellantwort gezeigtes Diff",
  "codingWorkbench.richContent.diff.unnamedFile": "Diff",
  "codingWorkbench.richContent.diagram.title": "Diagramm-Quelltext",
  "codingWorkbench.richContent.diagram.region": "Diagramm",
  "codingWorkbench.richContent.diagram.note":
    "Das Diagramm konnte nicht gezeichnet werden. Sein Quelltext wird so gezeigt, wie er geschrieben ist.",
  "codingWorkbench.activity.reasoningBoundary":
    "Diese Zeitleiste zeigt die Konversation, die Arbeitsaktivität und, wenn das Modell sie liefert, seine Überlegungen; sie sind ungeprüft und werden weder im Verlauf noch in Nachweisen gespeichert.",
  "codingWorkbench.activity.reasoning.title": "Überlegungen",
  "codingWorkbench.activity.reasoning.thinking": "Denkt nach…",
  "codingWorkbench.activity.status.idle": "Noch kein Lauf gestartet.",
  "codingWorkbench.activity.status.loading": "Aktivität wird verbunden…",
  "codingWorkbench.activity.status.live": "Live.",
  "codingWorkbench.activity.status.paused": "Pausiert.",
  "codingWorkbench.activity.status.recovery": "Eingriff erforderlich.",
  "codingWorkbench.activity.status.ended": "Lauf beendet.",
  "codingWorkbench.activity.status.unavailable": "Aktivität nicht verbunden.",
  "codingWorkbench.activity.status.disconnected": "Verbindung getrennt.",
  "codingWorkbench.activity.status.offline": "Aktivität offline.",
  "codingWorkbench.activity.status.error": "Aktivität nicht verfügbar.",
  "codingWorkbench.activity.retry": "Aktivität erneut verbinden",
  "codingWorkbench.activity.truncated": "Aktivität gekürzt.",
  "codingWorkbench.activity.dropped": "{count} Aktualisierung(en) ausgelassen.",
  "codingWorkbench.activity.truncationMark": "Text gekürzt",
  "codingWorkbench.activity.messageShed": "Der Text dieser Nachricht wird nicht mehr angezeigt.",
  "codingWorkbench.activity.outputLimitReached":
    "Diese Antwort hat das Ausgabelimit des Modells erreicht und wurde abgeschnitten.",
  "codingWorkbench.activity.answerLoading": "Der Rest wird geladen …",
  "codingWorkbench.activity.textReadFailed": "Der Rest konnte nicht geladen werden.",
  "codingWorkbench.activity.textRetry": "Erneut versuchen",
  "codingWorkbench.activity.role.user": "Du",
  "codingWorkbench.activity.role.assistant": "Coding-Agent",
  "codingWorkbench.activity.role.keiko": "Hinweis von Keiko",
  "codingWorkbench.activity.tool": "Tool-Aktivität: {tool}",
  "codingWorkbench.activity.toolCount": "{count} Aufrufe",
  "codingWorkbench.activity.toolState.pending": "Ausstehend",
  "codingWorkbench.activity.toolState.running": "Wird ausgeführt",
  "codingWorkbench.activity.toolState.succeeded": "Erfolgreich",
  "codingWorkbench.activity.toolState.failed": "Fehlgeschlagen",
  "codingWorkbench.activity.toolState.exited": "Beendet mit Code {code}",
  "codingWorkbench.activity.toolState.waiting-for-trust": "Wartet auf Freigabe",
  "codingWorkbench.activity.toolState.no-runnable-steps": "Nichts auszuführen",
  "codingWorkbench.activity.toolState.not-run": "Nicht ausgeführt",
  "codingWorkbench.activity.toolState.isolation-unavailable": "Hier nicht möglich",
  "codingWorkbench.activity.toolState.runner-unavailable": "Prüfprogramm nicht verfügbar",
  "codingWorkbench.activity.toolState.runner-refused": "Prüfung abgelehnt",
  "codingWorkbench.activity.toolState.scripts-refused": "Hier nicht möglich",
  "codingWorkbench.activity.toolState.dependencies-unavailable": "Abhängigkeiten fehlen",
  "codingWorkbench.activity.toolState.not-done": "Nicht durchgeführt",
  "codingWorkbench.activity.toolState.prepared": "Vorbereitet",
  "codingWorkbench.activity.toolState.committed": "Committet",
  "codingWorkbench.activity.toolState.carried-out": "Erledigt",
  "codingWorkbench.activity.toolState.waiting-for-approval": "Wartet auf Freigabe",
  "codingWorkbench.activity.toolState.denied": "Abgelehnt",
  "codingWorkbench.activity.toolState.cancelled": "Abgebrochen",
  "codingWorkbench.activity.plan.title": "Aktueller Plan",
  "codingWorkbench.activity.plan.truncated": "Ein Teil dieses Plans wurde ausgelassen.",
  "codingWorkbench.activity.plan.progress": "{completed}/{total} abgeschlossen",
  "codingWorkbench.activity.planState.pending": "Ausstehend",
  "codingWorkbench.activity.planState.active": "In Bearbeitung",
  "codingWorkbench.activity.planState.completed": "Abgeschlossen",
  "codingWorkbench.activity.planState.cancelled": "Abgebrochen",
  "codingWorkbench.source.gateway.label": "Keiko Gateway",
  "codingWorkbench.source.codex.label": "ChatGPT/Codex-Abonnement",
  "codingWorkbench.source.unavailableReason.missing-config":
    "Es ist kein Gateway konfiguriert. Konfiguriere das Keiko Gateway unter Einstellungen → Modelle.",
  "codingWorkbench.source.unavailableReason.missing-provider":
    "Die Gateway-Konfiguration nennt keinen Modellanbieter. Ergänze einen unter Einstellungen → Modelle.",
  "codingWorkbench.source.unavailableReason.missing-credentials":
    "Der konfigurierte Anbieter hat keine Zugangsdaten. Aktualisiere sie unter Einstellungen → Modelle.",
  "codingWorkbench.source.unavailableReason.non-chat":
    "Kein konfiguriertes Modell ist ein Chat-Modell. Ergänze ein chatfähiges Modell unter Einstellungen → Modelle.",
  "codingWorkbench.source.unavailableReason.no-tool-calling":
    "Die Tool-Calling-Prüfung hat kein Tool-Calling gefunden, das zum Coden nötig ist. Wähle oder ergänze ein anderes Modell, oder prüfe das letzte Ergebnis unter Einstellungen → Modelle.",
  "codingWorkbench.source.unavailableReason.non-workflow-eligible":
    "Das Chat-Modell mit Tool-Calling ist nicht workflow-fähig. Aktiviere die Workflow-Eignung unter Einstellungen → Modelle.",
  "codingWorkbench.source.unavailableReason.non-coding-capable":
    "Das konfigurierte Chat-Modell ist nicht codingfähig.",
  "codingWorkbench.source.unavailableReason.deployment-policy-disabled":
    "Die Bereitstellungsrichtlinie deaktiviert die Gateway-Quelle der Coding-Runtime.",
  "codingWorkbench.source.unavailableReason.subscription-source":
    "Die Abo-Quelle ist ausgewählt; das Gateway wird nicht verwendet.",
  "codingWorkbench.source.unavailableReason.model-context-window-insufficient":
    "Das Kontextfenster des konfigurierten Modells ist für einen Coding-Lauf zu klein (mindestens 32.000 Tokens). Keiko hat es automatisch geprüft und konnte 32.000 Tokens nicht bestätigen. Wähle ein größeres Modell oder lass das Gateway max_input_tokens für dieses Modell angeben.",
  "codingWorkbench.source.unavailableReason.model-verification-pending":
    "Keiko prüft dieses Modell noch beim Gateway. Die Workbench aktualisiert sich von selbst, sobald die Prüfung abgeschlossen ist.",
  "codingWorkbench.source.unavailableReason.conversation-not-ready":
    "Dieses Modell ist nicht aktiviert oder hat seine Bereitschaftsprüfung nicht bestanden. Aktiviere es in Einstellungen > Modelle oder wähle ein anderes aktiviertes Modell.",
  "codingWorkbench.source.unavailableReason.tool-calling-unverified":
    "Das Gateway hat noch nicht bestätigt, dass dieses Modell Tools aufrufen kann. Wähle Tool-Aufrufe prüfen, um es jetzt zu prüfen, oder wähle ein anderes bereites Modell.",
  "codingWorkbench.source.unavailableReason.tool-calling-unverified-unselected":
    "Das Gateway hat noch nicht bestätigt, dass ein Modell Tools aufrufen kann. Wähle ein Modell für diese Aufgabe, dann prüft Keiko es.",
  "codingWorkbench.source.unavailableReason.conversation-not-activated":
    "{model} ist in dieser Sitzung noch nicht aktiviert.",
  "codingWorkbench.source.unavailableReason.conversation-check-failed":
    "{model} hat die Bereitschaftsprüfung nicht bestanden.",
  "codingWorkbench.source.unavailableReason.conversation-request-failed":
    "Keiko konnte das Gateway nicht erreichen, um {model} zu aktivieren.",
  "codingWorkbench.modelActivation.action": "{model} aktivieren",
  "codingWorkbench.setupHint.memory-refused.title":
    "Gespeicherte Modelleinstellungen nicht verwendet",
  "codingWorkbench.setupHint.memory-refused.body":
    "Keiko kann die gespeicherte Datei nicht verwenden, denn sie gehört nicht deinem Konto, andere können sie ändern oder Keiko kann sie nicht öffnen. Das kann passieren, wenn Keiko als Administrator gestartet wurde. Keiko hat sie nicht verändert. Aktiviere ein Modell neu. Keiko behält die alte Datei neben der neuen.",
  "codingWorkbench.setupHint.choose-model.title": "Richte ein Modell ein, um loszulegen",
  "codingWorkbench.setupHint.choose-model.body":
    "Keiko braucht ein Modell aus deinem Gateway, bevor es mit Code arbeiten kann.",
  "codingWorkbench.setupHint.choose-model.bodyWithPath":
    "Keiko braucht ein Modell aus deinem Gateway, bevor es mit Code arbeiten kann. Füge eins unter Einstellungen > Modelle hinzu.",
  "codingWorkbench.setupHint.activate-model.title": "Aktiviere ein Modell, um loszulegen",
  "codingWorkbench.setupHint.activate-model.body":
    "Deine Modelle sind eingerichtet. Aktiviere eins, dann kann Keiko loslegen.",
  "codingWorkbench.setupHint.activate-model.bodyWithPath":
    "Deine Modelle sind eingerichtet. Aktiviere eins unter Einstellungen > Modelle, dann kann Keiko loslegen.",
  "codingWorkbench.setupHint.choose-another-model.title":
    "Wähle ein anderes Modell, um fortzufahren",
  "codingWorkbench.setupHint.choose-another-model.body":
    "Das Modell, das du gewählt hast, ist nicht mehr verfügbar. Wähle ein anderes für die nächste Aufgabe.",
  "codingWorkbench.setupHint.action.choose-model": "Modell einrichten",
  "codingWorkbench.setupHint.action.activate-model": "Modell aktivieren",
  "codingWorkbench.setupHint.action.choose-another-model": "Modell wählen",
  "codingWorkbench.setupHint.action.choose-repository": "Repository wählen",
  "codingWorkbench.composer.model.setup.choose-model": "Modell wählen",
  "codingWorkbench.composer.model.setup.choose-another-model": "Modell wählen",
  "codingWorkbench.composer.model.setup.activate-model": "Modell aktivieren",
  "codingWorkbench.modelActivation.settings": "Details unter Einstellungen > Modelle",
  "codingWorkbench.toolCheck.wait":
    "Die letzte Prüfung blieb ohne Ergebnis. Nach einer kurzen Pause kannst du erneut prüfen.",
  "codingWorkbench.toolCheck.retry": "Tool-Aufrufe prüfen in {seconds} s",
  "codingWorkbench.toolCheck.action": "Tool-Aufrufe prüfen",
  "codingWorkbench.toolCheck.pending":
    "Keiko prüft, ob {model} Tools aufrufen kann. Du kannst deinen Entwurf weiter bearbeiten.",
  "codingWorkbench.modelSource.gateway": "Keiko Gateway",
  "codingWorkbench.modelSource.openaiGateway": "OpenAI über Gateway",
  "codingWorkbench.modelSource.codexSubscription": "ChatGPT/Codex-Abonnement",
  "codingWorkbench.auth.label": "Abonnementauthentifizierung",
  "codingWorkbench.auth.cardTitle": "Beim Codex-Abonnement anmelden",
  "codingWorkbench.auth.cardHelp":
    "Ein Coding-Lauf über das ChatGPT/Codex-Abonnement kann erst starten, wenn diese Installation angemeldet ist. Aktualisiere den Status nach der Anmeldung oder bereite unten eine serverseitig freigegebene Einrichtungsmethode vor.",
  "codingWorkbench.auth.refresh": "Authentifizierung aktualisieren",
  "codingWorkbench.auth.setupMethods": "Servergenehmigte Einrichtungsmethoden",
  "codingWorkbench.auth.setupMethodsGroup": "Codex-Authentifizierungseinrichtungsmethoden",
  "codingWorkbench.auth.preparing": "Wird vorbereitet…",
  "codingWorkbench.auth.prepare": "{method} vorbereiten",
  "codingWorkbench.auth.noMethod": "Für diese Umgebung ist keine Einrichtungsmethode genehmigt.",
  "codingWorkbench.auth.setupUnavailable":
    "Der Einrichtungsplan ist nicht verfügbar. Wähle eine genehmigte Methode zum erneuten Versuch.",
  "codingWorkbench.auth.planReady": "Einrichtungsplan bereit",
  "codingWorkbench.auth.planDetail": "{method} · Befehl: {command} · Geheimeingabe: {secretInput}.",
  "codingWorkbench.auth.secretRequired": "über verwaltete Standardeingabe erforderlich",
  "codingWorkbench.auth.secretNotRequired": "nicht erforderlich",
  "codingWorkbench.auth.planHelp":
    "Die verwaltete Runtime-Anmeldefähigkeit ist in diesem Build nicht verfügbar. Dieser Browser bereitet nur den inhaltsfreien Einrichtungsplan vor und startet niemals den Befehl.",
  "codingWorkbench.auth.method.browser": "Browser-Anmeldung",
  "codingWorkbench.auth.method.deviceCode": "Gerätecode-Anmeldung",
  "codingWorkbench.auth.method.accessToken": "Zugriffstoken-Anmeldung",
  "codingWorkbench.auth.status.connected": "Verbunden",
  "codingWorkbench.auth.status.required": "Anmeldung erforderlich",
  "codingWorkbench.auth.status.expired": "Sitzung abgelaufen",
  "codingWorkbench.auth.status.revoked": "Sitzung widerrufen",
  "codingWorkbench.auth.status.failedLogin": "Vorherige Anmeldung fehlgeschlagen",
  "codingWorkbench.auth.status.disabledDeployment": "Durch Bereitstellung deaktiviert",
  "codingWorkbench.auth.status.unavailableEnvironment": "In dieser Umgebung nicht verfügbar",
  "codingWorkbench.auth.status.unavailableRelease": "In dieser Version nicht verfügbar",
  "codingWorkbench.auth.status.unavailable": "Authentifizierung nicht verfügbar",
  "codingWorkbench.controls.eyebrow": "Operatorsteuerung",
  "codingWorkbench.controls.help":
    "Die Auslieferung folgt dem serverbestätigten Modus und dem validierten Authority Envelope. Merge bleibt separat genehmigungspflichtig.",
  "codingWorkbench.controls.stop": "Lauf anhalten",
  "codingWorkbench.controls.resumeMode.label": "Autonomie beim Fortsetzen",
  "codingWorkbench.controls.resumeMode.help":
    "Setze den Lauf mit dem serverbestätigten aktuellen oder einem strengeren Modus fort. Eine Erweiterung ist nicht verfügbar.",
  "codingWorkbench.approval.readOn": "Weiterlesen",
  "codingWorkbench.approval.readOnHint":
    "Erlauben geht, sobald du das Ende der Karte gesehen hast.",
  "codingWorkbench.approval.partShown":
    "Angezeigt: Teil {page} von {pages}. Betroffene Dateien: {files}.",
  "codingWorkbench.approval.otherPages": "Weitere Seiten",
  "codingWorkbench.approval.answers": "Antworten",
  "codingWorkbench.approval.expired": "Diese Freigabeanfrage ist abgelaufen.",
  "codingWorkbench.approval.editUnconfirmedTitle": "Diese Prüfung ist abgeschlossen.",
  "codingWorkbench.approval.editUnconfirmed":
    "Keiko konnte das Ergebnis nicht bestätigen. Prüfe die Dateien, bevor du Keiko um einen neuen Versuch bittest.",
  "codingWorkbench.approval.editExpiredTitle":
    "Die Anfrage für diese Dateiänderung ist abgelaufen.",
  "codingWorkbench.approval.editExpired":
    "Prüfe die Dateien, bevor du Keiko um einen neuen Versuch bittest.",
  "codingWorkbench.trust.expired":
    "Die Anfrage, den Build-Dateien für diesen Lauf zu vertrauen, ist abgelaufen.",
  "codingWorkbench.approval.eyebrow": "Genehmigung erforderlich",
  "codingWorkbench.approval.details": "Details",
  "codingWorkbench.approval.facts": "Genehmigungsdetails",
  "codingWorkbench.approval.permissionKind": "Berechtigungsart",
  "codingWorkbench.approval.actionClass": "Aktionsklasse",
  "codingWorkbench.approval.action": "Aktion",
  "codingWorkbench.approval.scope": "Geltungsbereich",
  "codingWorkbench.approval.commandClass": "Befehlsklasse",
  "codingWorkbench.approval.connectorScopes": "Connector-Bereiche",
  "codingWorkbench.approval.risk": "Risiko",
  "codingWorkbench.approval.policyReason": "Richtliniengrund",
  "codingWorkbench.approval.reasonCode": "Grundcode",
  "codingWorkbench.approval.expires": "Läuft ab",
  "codingWorkbench.approval.notSpecified": "Nicht angegeben",
  "codingWorkbench.approval.notApplicable": "Nicht anwendbar",
  "codingWorkbench.approval.noneRequested": "Nicht angefordert",
  "codingWorkbench.approval.unspecified": "Nicht spezifiziert",
  "codingWorkbench.approval.kind.workspace-write": "Workspace-Schreibzugriff",
  "codingWorkbench.approval.kind.command-execution": "Befehlsausführung",
  "codingWorkbench.approval.kind.network-egress": "Ausgehender Netzwerkzugriff",
  "codingWorkbench.approval.kind.connector-access": "Connector-Zugriff",
  "codingWorkbench.approval.kind.delivery-substrate": "Auslieferung",
  "codingWorkbench.approval.actionClass.workspace-read": "Workspace-Lesezugriff",
  "codingWorkbench.approval.actionClass.workspace-write": "Workspace-Schreibzugriff",
  "codingWorkbench.approval.actionClass.command-execution": "Befehlsausführung",
  "codingWorkbench.approval.actionClass.verification": "Verifizierung",
  "codingWorkbench.approval.actionClass.connector-access": "Connector-Zugriff",
  "codingWorkbench.approval.actionClass.network-egress": "Ausgehender Netzwerkzugriff",
  "codingWorkbench.approval.actionClass.delivery-substrate": "Auslieferung",
  "codingWorkbench.approval.risk.low": "Niedrig",
  "codingWorkbench.approval.risk.medium": "Mittel",
  "codingWorkbench.approval.risk.high": "Hoch",
  "codingWorkbench.approval.risk.critical": "Kritisch",
  "codingWorkbench.approval.actionKind.file-edit": "Dateibearbeitung",
  "codingWorkbench.approval.actionKind.git-stage": "Änderungen vormerken",
  "codingWorkbench.approval.actionKind.git-unstage": "Vormerkung zurücknehmen",
  "codingWorkbench.approval.actionKind.git-fetch": "Vom Remote abrufen",
  "codingWorkbench.approval.actionKind.git-pull": "Vom Remote vorspulen (Fast-Forward)",
  "codingWorkbench.approval.actionKind.git-branch": "Aufgaben-Branch anlegen und wechseln",
  "codingWorkbench.approval.actionKind.verification-command": "Verifikationsbefehl",
  "codingWorkbench.approval.actionKind.ci-observe": "CI-Statusabfrage",
  "codingWorkbench.approval.actionKind.connector-read": "Connector-Lesezugriff",
  "codingWorkbench.approval.actionKind.research": "Recherche",
  "codingWorkbench.approval.actionKind.commit": "Commit",
  "codingWorkbench.approval.actionKind.push": "Push",
  "codingWorkbench.approval.actionKind.pull-request": "Pull Request",
  "codingWorkbench.approval.actionKind.merge": "Merge",
  "codingWorkbench.approval.actionKind.connector-write": "Schreibzugriff über Connector",
  "codingWorkbench.approval.actionKind.external-write": "Externer Schreibzugriff",
  "codingWorkbench.approval.actionKind.system-mutation": "Systemänderung",
  "codingWorkbench.approval.policyReason.scoped-file-edit":
    "Dateibearbeitung innerhalb des Aufgabenumfangs",
  "codingWorkbench.approval.policyReason.out-of-scope-file-edit":
    "Dateibearbeitung außerhalb des Aufgabenumfangs",
  "codingWorkbench.approval.policyReason.allowlisted-verification-command":
    "Freigegebener Verifikationsbefehl",
  "codingWorkbench.approval.policyReason.unknown-command-denied": "Unbekannter Befehl abgelehnt",
  "codingWorkbench.approval.policyReason.mutating-command-denied": "Verändernder Befehl abgelehnt",
  "codingWorkbench.approval.policyReason.approval-required": "Freigabe erforderlich",
  "codingWorkbench.approval.policyReason.approval-proof-missing": "Freigabenachweis fehlt",
  "codingWorkbench.approval.policyReason.approval-proof-stale": "Freigabenachweis veraltet",
  "codingWorkbench.approval.policyReason.approval-proof-accepted": "Freigabenachweis akzeptiert",
  "codingWorkbench.approval.policyReason.operator-denied": "Vom Operator abgelehnt",
  "codingWorkbench.approval.policyReason.operator-stopped": "Vom Operator angehalten",
  "codingWorkbench.approval.policyReason.redacted-failure": "Fehler (Details redigiert)",
  "codingWorkbench.approval.connectorScope.source-control.read": "Quellcodeverwaltung (lesen)",
  "codingWorkbench.approval.connectorScope.source-control.write": "Quellcodeverwaltung (schreiben)",
  "codingWorkbench.approval.connectorScope.issue-tracker.read": "Issue-Tracker (lesen)",
  "codingWorkbench.approval.connectorScope.issue-tracker.write": "Issue-Tracker (schreiben)",
  "codingWorkbench.approval.connectorScope.issue-tracker.admin": "Verwaltung der Jira-Instanz",
  "codingWorkbench.approval.connectorScope.knowledge-base.read": "Wissensbasis (lesen)",
  "codingWorkbench.approval.connectorScope.knowledge-base.write": "Wissensbasis (schreiben)",
  "codingWorkbench.approval.research.title": "Ziel der Recherche",
  "codingWorkbench.approval.research.host": "Öffentliche Domain",
  "codingWorkbench.approval.research.requestLine": "Angefragter Pfad und Suchtext",
  "codingWorkbench.approval.research.loading": "Ziel wird geladen …",
  "codingWorkbench.approval.research.unavailable":
    "Ziel nicht abrufbar. Ist dieser Browser nicht verbunden, wähle „Browser verbinden“, um es vor der Entscheidung zu sehen.",
  "codingWorkbench.approval.research.retry": "Ziel erneut laden",
  "codingWorkbench.draftDelivery.title": "Repository-Übermittlung",
  "codingWorkbench.draftDelivery.phase.push-proposed": "Push wartet auf Freigabe",
  "codingWorkbench.draftDelivery.phase.pushing": "Push läuft",
  "codingWorkbench.draftDelivery.phase.pushed": "Commit übertragen",
  "codingWorkbench.draftDelivery.phase.pr-proposed": "Pull-Request-Entwurf wartet auf Freigabe",
  "codingWorkbench.draftDelivery.phase.creating-pr": "Pull-Request-Entwurf wird erstellt",
  "codingWorkbench.draftDelivery.phase.draft-created": "Pull-Request-Entwurf erstellt",
  "codingWorkbench.draftDelivery.phase.recovery-required": "Übermittlung muss abgeglichen werden",
  "codingWorkbench.draftDelivery.reason.approval-required":
    "Die gespeicherte Vorlage benötigt vor der Übermittlung die passende Freigabe.",
  "codingWorkbench.draftDelivery.reason.in-flight":
    "Der Vorgang wurde gestartet. Sein Ergebnis auf dem Server ist noch nicht bestätigt.",
  "codingWorkbench.draftDelivery.reason.completed":
    "Das Ergebnis auf dem Server wurde für diesen gespeicherten Übermittlungsschritt bestätigt.",
  "codingWorkbench.draftDelivery.reason.authority-denied":
    "Die akzeptierte Berechtigung erlaubt diese Übermittlung nicht mehr.",
  "codingWorkbench.draftDelivery.reason.remote-drift":
    "Der Zustand auf dem Server weicht vom freigegebenen Ziel ab und muss geprüft werden.",
  "codingWorkbench.draftDelivery.reason.issue-drift":
    "Die akzeptierte Issue-Bindung hat sich geändert. Die Übermittlung muss geprüft werden.",
  "codingWorkbench.draftDelivery.reason.provider-failed":
    "Der Anbieter hat den Vorgang nicht bestätigt. Vor einem erneuten Versuch muss der Zustand auf dem Server geprüft werden.",
  "codingWorkbench.draftDelivery.reason.github-connection-required":
    "Prüfe in den Knowledge Pods, dass genau eine aktuelle GitHub-Verbindung dieses Repository enthält, und versuche es dann erneut.",
  "codingWorkbench.draftDelivery.reason.github-access-required":
    "Für einen Pull Request braucht Keiko den GitHub-Issue-Zugriff. Schalte ihn in den Einstellungen für dieses Repository ein, bevor du es erneut versuchst.",
  "codingWorkbench.draftDelivery.reason.ambiguous-remote":
    "Das Ergebnis auf dem Server konnte dieser Aufgabe nicht eindeutig zugeordnet werden.",
  "codingWorkbench.draftDelivery.reason.approval-invalid":
    "Die Freigabe fehlt, ist abgelaufen oder passt nicht zu dieser Vorlage.",
  "codingWorkbench.draftDelivery.reason.payload-changed":
    "Die vorgesehene Übermittlung hat sich seit der Prüfung geändert.",
  "codingWorkbench.draftDelivery.reason.restart-reconciliation":
    "Die Übermittlung wurde unterbrochen. Vor dem Fortsetzen muss der Zustand auf dem Server geprüft werden.",
  "codingWorkbench.draftDelivery.reason.preflight-failed":
    "Die Voraussetzungen für die Übermittlung waren nicht erfüllt.",
  "codingWorkbench.draftDelivery.pendingApprovalHint":
    "Reagiere auf die ausstehende Berechtigungsanfrage, um diese Übermittlung zu erlauben oder abzulehnen.",
  "codingWorkbench.draftDelivery.pullRequest": "Pull Request #{number}",
  "codingWorkbench.draftDelivery.remoteState": "Zuletzt beobachteter PR-Status",
  "codingWorkbench.draftDelivery.remoteHead": "Zuletzt beobachteter PR-Commit",
  "codingWorkbench.draftDelivery.remoteBase": "Zuletzt beobachteter PR-Basis-Commit",
  "codingWorkbench.draftDelivery.remote.open": "Offen",
  "codingWorkbench.draftDelivery.remote.closed": "Geschlossen",
  "codingWorkbench.draftDelivery.remote.draft": "Entwurf",
  "codingWorkbench.draftDelivery.remote.notDraft": "Kein Entwurf",
  "codingWorkbench.draftDelivery.details": "Gespeichertes Übermittlungsziel",
  "codingWorkbench.draftDelivery.repository": "Repository",
  "codingWorkbench.draftDelivery.server": "GitHub-Server",
  "codingWorkbench.draftDelivery.remoteName": "Remote-Ziel",
  "codingWorkbench.draftDelivery.issue": "Akzeptiertes Issue",
  "codingWorkbench.draftDelivery.headRef": "Feature-Branch",
  "codingWorkbench.draftDelivery.headSha": "Freigegebener Commit",
  "codingWorkbench.draftDelivery.baseRef": "Ziel-Branch",
  "codingWorkbench.draftDelivery.baseSha": "Freigegebener Basis-Commit",
  "codingWorkbench.draftDelivery.proposal": "Vorlage",
  "codingWorkbench.draftDelivery.recordedAt": "Erfasst am",
  "codingWorkbench.descriptionStatus.title": "Entwurf der Pull-Request-Beschreibung",
  "codingWorkbench.descriptionStatus.state.current": "Entwurf bereit",
  "codingWorkbench.descriptionStatus.state.stale": "Entwurf veraltet",
  "codingWorkbench.descriptionStatus.state.partial": "Entwurf teilweise erstellt",
  "codingWorkbench.descriptionStatus.state.fallback": "Entwurf ohne Modell erstellt",
  "codingWorkbench.descriptionStatus.state.blocked": "Entwurf blockiert",
  "codingWorkbench.descriptionStatus.state.failed": "Entwurfserstellung fehlgeschlagen",
  "codingWorkbench.descriptionStatus.reason.generated":
    "Aus dem zuletzt verifizierten Commit erstellt.",
  "codingWorkbench.descriptionStatus.reason.partial-generated":
    "Mit teilweise ausgelassenen Belegen erstellt.",
  "codingWorkbench.descriptionStatus.reason.fallback-generated":
    "Deterministisch erstellt; das Modell war nicht verfügbar.",
  "codingWorkbench.descriptionStatus.reason.fallback-output-refused":
    "Deterministisch erstellt; die Antwort des Modells wurde als unsicher oder ungültig abgelehnt.",
  "codingWorkbench.descriptionStatus.reason.stale-snapshot":
    "Die Änderung hat sich seit der Entwurfserstellung weiterentwickelt.",
  "codingWorkbench.descriptionStatus.reason.expired":
    "Der erzeugte Entwurf wird nicht mehr vorgehalten. Die Änderung selbst ist unverändert.",
  "codingWorkbench.descriptionStatus.reason.authority-expired":
    "Die Berechtigung ist vor Beginn der Erstellung abgelaufen.",
  "codingWorkbench.descriptionStatus.reason.model-egress-denied":
    "Das Modell war für diesen Versuch nicht autorisiert.",
  "codingWorkbench.descriptionStatus.reason.budget-exhausted":
    "Derzeit laufen zu viele Entwurfserstellungen gleichzeitig.",
  "codingWorkbench.descriptionStatus.reason.github-connection-required":
    "Keiko hat für dieses Repository keine nutzbare GitHub-Verbindung. Prüfe sie in den Knowledge Pods. Keiko erstellt die Beschreibung bei der nächsten Änderung.",
  "codingWorkbench.descriptionStatus.reason.interrupted":
    "Die Erstellung wurde unterbrochen und muss bei der nächsten Änderung wiederholt werden.",
  "codingWorkbench.descriptionStatus.reason.provider-failed":
    "Der Beschreibungsdienst ist bei der Erstellung dieses Entwurfs fehlgeschlagen.",
  "codingWorkbench.descriptionStatus.head": "Head-Commit",
  "codingWorkbench.descriptionStatus.generation": "Generation",
  "codingWorkbench.descriptionStatus.review": "Exakten Entwurf prüfen",
  "codingWorkbench.descriptionStatus.write": "Beschreibung verfassen",
  "codingWorkbench.descriptionStatus.unavailable":
    "Dieser gespeicherte Entwurf ist nicht mehr verfügbar. Aktualisiere den Laufstatus.",
  "codingWorkbench.commitResult.title": "Commit-Ergebnis",
  "codingWorkbench.commitResult.head": "Erstellter Commit",
  "codingWorkbench.commitResult.findings": "Git-Prüfungen",
  "codingWorkbench.commitResult.redCheck.projectRoot": "Projektwurzel",
  "codingWorkbench.commitResult.redCheck.title":
    "Fehlgeschlagen und seither nicht bestanden: {checks}",
  "codingWorkbench.commitResult.status.succeeded": "Commit erstellt",
  "codingWorkbench.commitResult.status.approval-required": "Commit wartet auf Freigabe",
  "codingWorkbench.commitResult.status.blocked": "Commit blockiert",
  "codingWorkbench.commitResult.status.failed": "Commit fehlgeschlagen",
  "codingWorkbench.commitResult.status.recovery-required": "Commit erfordert Wiederherstellung",
  "codingWorkbench.commitResult.status.verification-failed": "Commit-Verifizierung fehlgeschlagen",
  "codingWorkbench.commitResult.status.drift": "Commit-Vorschlag hat sich geändert",
  "codingWorkbench.commitResult.reason.approval-required":
    "Prüfe den vorgeschlagenen Commit vor der Entscheidung.",
  "codingWorkbench.commitResult.reason.approval-invalid":
    "Die Freigabe passt nicht mehr zu diesem Vorschlag. Fordere eine neue Prüfung an.",
  "codingWorkbench.commitResult.reason.authority-denied":
    "Die aktuelle Berechtigung erlaubt diesen Commit nicht.",
  "codingWorkbench.commitResult.reason.verification-unconfirmed":
    "Keiko konnte noch nicht bestätigen, dass alle Prozesse einer früheren Prüfung beendet sind. So lange wartet der Commit. Versuche ihn erneut. Hilft das nicht, starte den Rechner neu.",
  "codingWorkbench.commitResult.reason.verification-unreadable":
    "Eine frühere Prüfung wurde unterbrochen, und dieser Rechner sagt Keiko nicht, ob sie beendet ist, weil die Liste der laufenden Programme nicht verfügbar ist. Versuche den Commit erneut. Hilft das nicht, wähle am Rechner „Neu starten“, nicht „Herunterfahren“.",
  "codingWorkbench.commitResult.reason.verification-running":
    "In diesem Ordner läuft noch eine frühere Prüfung. Warte, bis sie fertig ist, und versuche den Commit dann erneut.",
  "codingWorkbench.commitResult.reason.checkout-busy":
    "Ein anderer Coding-Lauf oder Git-Vorgang verwendet diesen Checkout. Warte, bis er fertig ist, und versuche denselben Commit erneut.",
  "codingWorkbench.commitResult.reason.verification-missing":
    "Führe die erforderliche Verifizierung aus, bevor du diesen Commit vorschlägst.",
  "codingWorkbench.commitResult.reason.buffers-dirty":
    "Geöffnete Dateien haben ungespeicherte Änderungen im Editor, die sich nicht vormerken lassen. Speichere sie, verifiziere die vorgemerkte Änderung und schlage den Commit dann erneut vor.",
  "codingWorkbench.commitResult.reason.candidate-not-staged":
    "Ein Teil der Änderung ist noch nicht vorgemerkt. Merke ihn vor, verifiziere die vorgemerkte Änderung und schlage den Commit dann erneut vor.",
  "codingWorkbench.commitResult.reason.verification-failed":
    "Die erforderliche Verifizierung war nicht erfolgreich.",
  "codingWorkbench.commitResult.reason.earlier-check-failed":
    "Lass Keiko den Fehler beheben und erneut prüfen. Sobald die Prüfung besteht, lass Keiko noch einmal committen.",
  "codingWorkbench.commitResult.reason.verification-stale":
    "Die Verifizierung passt nicht mehr zur vorgemerkten Änderung. Verifiziere sie erneut.",
  "codingWorkbench.commitResult.reason.candidate-drift":
    "Die vorgemerkte Änderung passt nicht mehr zu diesem Vorschlag. Fordere eine neue Prüfung an.",
  "codingWorkbench.commitResult.reason.repository-drift":
    "Das Repository hat sich seit der Prüfung geändert. Prüfe seinen aktuellen Zustand.",
  "codingWorkbench.commitResult.reason.message-policy":
    "Die Commit-Nachricht erfüllt die Nachrichtenrichtlinie nicht.",
  "codingWorkbench.commitResult.reason.review-incomplete":
    "Die vorgemerkte Änderung konnte nicht vollständig geprüft werden.",
  "codingWorkbench.commitResult.reason.issue-directive":
    "Die Commit-Nachricht enthält eine nicht unterstützte Anweisung zum Schließen eines Issues.",
  "codingWorkbench.commitResult.reason.conflict-markers":
    "Die vorgemerkte Änderung enthält ungelöste Konfliktmarkierungen.",
  "codingWorkbench.commitResult.reason.policy-block":
    "Die Git-Richtlinie hat diesen Commit verhindert. Prüfe den folgenden Befund.",
  "codingWorkbench.commitResult.reason.preflight-block":
    "Eine Git-Prüfung hat diesen Commit verhindert. Prüfe die folgenden Befunde.",
  "codingWorkbench.commitResult.reason.execution-failed":
    "Git konnte diesen Commit nicht erstellen.",
  "codingWorkbench.commitResult.reason.signing-failed":
    "Git konnte diesen Commit nicht signieren. Prüfe deine Git-Signatureinrichtung und committe dann erneut.",
  "codingWorkbench.commitResult.reason.execution-uncertain":
    "Das Commit-Ergebnis ist unklar. Gleiche den Repository-Zustand vor einem weiteren Versuch ab.",
  "codingWorkbench.commitResult.reason.restart-reconciliation":
    "Dieser Commit muss nach einem Neustart abgeglichen werden.",
  "codingWorkbench.commitResult.reason.completed":
    "Der erstellte Commit entspricht dem geprüften vorgemerkten Baum.",
  "codingWorkbench.commitResult.preflight.detached-head": "Kein Branch ist ausgecheckt",
  "codingWorkbench.commitResult.preflight.branch-already-exists": "Der Branch existiert bereits",
  "codingWorkbench.commitResult.preflight.base-branch-missing": "Der Basis-Branch fehlt",
  "codingWorkbench.commitResult.preflight.switch-target-missing": "Der Ziel-Branch fehlt",
  "codingWorkbench.commitResult.preflight.no-changes-to-stage":
    "Keine Änderungen zum Vormerken vorhanden",
  "codingWorkbench.commitResult.preflight.nothing-staged-to-unstage":
    "Keine vorgemerkten Änderungen zum Zurücknehmen vorhanden",
  "codingWorkbench.commitResult.preflight.nothing-staged-to-commit":
    "Für diesen Commit sind keine Änderungen vorgemerkt",
  "codingWorkbench.commitResult.preflight.untracked-files-impacted":
    "Nicht verfolgte Dateien wären betroffen",
  "codingWorkbench.commitResult.preflight.no-upstream-configured":
    "Kein Upstream-Branch ist konfiguriert",
  "codingWorkbench.commitResult.preflight.nothing-to-push": "Keine Commits zum Pushen vorhanden",
  "codingWorkbench.commitResult.preflight.non-fast-forward": "Der Remote-Verlauf ist abgewichen",
  "codingWorkbench.commitResult.preflight.remote-alias-missing": "Der Remote-Alias fehlt",
  "codingWorkbench.commitResult.preflight.remote-unreachable": "Das Remote ist nicht erreichbar",
  "codingWorkbench.commitResult.preflight.operation-in-progress":
    "Eine Git-Operation läuft bereits",
  "codingWorkbench.commitResult.preflight.no-operation-to-abort":
    "Keine Git-Operation kann abgebrochen werden",
  "codingWorkbench.commitResult.preflight.recovery-target-unset":
    "Kein Wiederherstellungsziel ist festgelegt",
  "codingWorkbench.commitResult.preflight.dirty-worktree-impacts-recovery":
    "Workspace-Änderungen verhindern eine sichere Wiederherstellung",
  "codingWorkbench.commitResult.preflight.verified-commit-drifted":
    "Der überprüfte Commit stimmt nicht mehr mit dem aktuellen Stand des Branches überein",
  "codingWorkbench.commitResult.preflight.source-branch-not-checked-out":
    "Der für diesen Push angegebene Branch ist nicht der ausgecheckte Branch",
  "codingWorkbench.commitResult.messageViolation.empty-subject": "Die Commit-Betreffzeile ist leer",
  "codingWorkbench.commitResult.messageViolation.missing-conventional-prefix":
    'Der Betreffzeile fehlt ein Conventional-Commit-Präfix (zum Beispiel "feat: ")',
  "codingWorkbench.commitResult.messageViolation.disallowed-type":
    "Der Conventional-Commit-Typ gehört nicht zu den erlaubten Typen",
  "codingWorkbench.commitResult.messageViolation.subject-too-long":
    "Die Betreffzeile überschreitet die maximale Länge",
  "codingWorkbench.commitResult.messageViolation.missing-issue-key":
    "Der Nachricht fehlt ein erforderlicher Issue-Schlüssel",
  "codingWorkbench.commitResult.messageViolation.missing-signoff":
    "Der Nachricht fehlt ein erforderlicher Signed-off-by-Trailer",
  "codingWorkbench.commitResult.messageViolation.message-too-large":
    "Die Commit-Nachricht ist zu groß (mehr als 64 KiB)",
  "codingWorkbench.approval.commit.message": "Geprüfte Commit-Nachricht",
  "codingWorkbench.approval.commit.binding": "Exakte Commit-Bindung",
  "codingWorkbench.approval.commit.proposal": "Vorschlag",
  "codingWorkbench.approval.commit.checks": "Bestandene Prüfungen für diesen vorgemerkten Stand",
  "codingWorkbench.commitResult.checks": "Bestandene Prüfungen für den Stand dieses Commits",
  "codingWorkbench.approval.commit.verification": "Verifizierungsnachweis",
  "codingWorkbench.approval.commit.base": "Basis-Commit",
  "codingWorkbench.approval.commit.parent": "Übergeordneter Commit",
  "codingWorkbench.approval.commit.tree": "Digest des vorgemerkten Baums",
  "codingWorkbench.approval.commit.messageDigest": "Nachrichten-Digest",
  "codingWorkbench.approval.commit.files": "Vorgemerkte Dateien für diesen Commit",
  "codingWorkbench.approval.delivery.target": "Geprüftes Übermittlungsziel",
  "codingWorkbench.approval.delivery.loading": "Übermittlungsprüfung wird geladen…",
  "codingWorkbench.approval.delivery.unavailable":
    "Die Übermittlungsprüfung ist nicht verfügbar. Erneut laden oder diese Anfrage ablehnen.",
  "codingWorkbench.approval.delivery.retry": "Übermittlungsprüfung erneut laden",
  "codingWorkbench.approval.delivery.title": "Geprüfter Pull-Request-Titel",
  "codingWorkbench.approval.delivery.body": "Geprüfte Pull-Request-Beschreibung",
  "codingWorkbench.approval.delivery.pushHelp":
    "Diesen exakten Commit und Branch für einen Push in das angezeigte Repository freigeben. Das Erstellen eines Pull Requests erfordert eine eigene Freigabe.",
  "codingWorkbench.approval.delivery.prHelp":
    "Einen Draft Pull Request mit diesem exakten Titel, dieser Beschreibung und diesem Ziel freigeben. Diese Freigabe führt den Pull Request nicht zusammen.",
  "codingWorkbench.approval.commit.help":
    "Die Freigabe gilt einmalig für diese geprüfte Nachricht und vorgemerkte Änderung. Ein geänderter Vorschlag erfordert eine erneute Prüfung.",
  "codingWorkbench.approval.gitBranch.title": "Aufgaben-Branch {branch} anlegen und wechseln",
  "codingWorkbench.approval.gitBranch.branch": "Anzulegender Branch",
  "codingWorkbench.approval.changes.title": "Dateien, die diese Änderung schreiben würde",
  "codingWorkbench.approval.changes.files": "Dateien",
  "codingWorkbench.approval.changes.lines": "Zeilen",
  "codingWorkbench.approval.changes.lineCounts": "+{added} / -{deleted}",
  "codingWorkbench.approval.changes.truncated":
    "Es werden nur die ersten {shown} von {total} Dateien aufgeführt.",
  "codingWorkbench.approval.changes.scope": "Umfang: {scope}",
  "codingWorkbench.approval.changes.scopeWorkspace": "Umfang: gesamter Arbeitsbereich (.)",
  "codingWorkbench.approval.changes.countsUnavailable":
    "Genaue Zeilenzahlen sind für diese Änderung nicht verfügbar.",
  "codingWorkbench.approval.changes.loading": "Geänderte Dateien werden geladen …",
  "codingWorkbench.approval.changes.unavailable":
    "Geänderte Dateien nicht abrufbar. Ist dieser Browser nicht verbunden, wähle „Browser verbinden“, um sie vor der Entscheidung zu sehen.",
  "codingWorkbench.approval.changes.retry": "Geänderte Dateien erneut laden",
  "codingWorkbench.approval.help":
    "Unverarbeitete Befehle, Prompts, Diffs und Dateiinhalte bleiben verborgen.",
  "codingWorkbench.approval.verification.title": "Was „Einmal erlauben“ ausführt",
  "codingWorkbench.approval.verification.commands": "Befehle, die Keiko ausführt",
  "codingWorkbench.approval.verification.help":
    "Der Befehl wird so gezeigt, wie Keiko ihn ausführt; Zugangsdaten sind maskiert.",
  "codingWorkbench.approval.verification.truncated":
    "Ein sehr langer Befehl wird abgeschnitten und endet mit …",
  "codingWorkbench.approval.verification.loading": "Der Befehl wird ermittelt …",
  "codingWorkbench.approval.verification.deferred.targeted-test":
    "Keiko führt nach der Freigabe die Tests für die geänderte Datei aus.",
  "codingWorkbench.approval.verification.deferred.package-selection":
    "Keiko wählt nach der Freigabe den Testbefehl des Pakets.",
  "codingWorkbench.approval.verification.deferred.host-setup":
    "Was hier ausgeführt wird, hängt von der Einrichtung dieses Computers ab; Keiko entscheidet nach der Freigabe.",
  "codingWorkbench.approval.verification.unavailable":
    "Keiko konnte den Befehl nicht ermitteln, daher wird nur die Art der Prüfung gezeigt.",
  "codingWorkbench.approval.native.title": "Was Keiko ausführen möchte",
  "codingWorkbench.approval.native.help": "Erlaubt genau diese Aktion einmal.",
  "codingWorkbench.approval.native.help.shell":
    "Führt diesen Befehl einmal im Aufgaben-Workspace aus.",
  "codingWorkbench.approval.native.help.worktreeRemove":
    "Löscht diesen Worktree-Ordner einmal, auch nie committete Änderungen darin.",
  "codingWorkbench.approval.native.help.internet":
    "Erlaubt diese eine Internetanfrage. Internetzugriff gibt es nur im Modus Vollzugriff.",
  "codingWorkbench.approval.native.help.execute":
    "Führt dieses Code-Mode-Programm einmal in der Skript-Sandbox von OpenCode aus.",
  "codingWorkbench.approval.native.help.worktree":
    "Legt einen neuen Aufgaben-Workspace auf eigenem Branch an; dieser Lauf bleibt hier.",
  "codingWorkbench.approval.native.help.jira": "Nimmt genau diese Änderung in Jira vor, einmalig.",
  "codingWorkbench.approval.native.help.mcp": "Ruft dieses MCP-Tool einmal auf.",
  "codingWorkbench.approval.native.help.githubThread":
    "Markiert genau diese Review-Diskussion auf GitHub einmal als erledigt. Sonst ändert sich nichts, und die Diskussion lässt sich auf GitHub wieder öffnen.",
  "codingWorkbench.approval.native.githubThread.repository": "Repository",
  "codingWorkbench.approval.native.githubThread.pullRequest": "Pull Request",
  "codingWorkbench.approval.native.githubThread.thread": "Review-Diskussion",
  "codingWorkbench.approval.native.githubThread.file": "Datei",
  "codingWorkbench.approval.native.githubThread.line": "Zeile",
  "codingWorkbench.approval.native.githubThread.author": "Autor",
  "codingWorkbench.approval.native.githubThread.excerpt": "Anfang des ersten Kommentars",
  "codingWorkbench.approval.native.githubThread.excerptShortened":
    "Der Kommentar ist hier gekürzt.",
  "codingWorkbench.approval.native.help.schedule":
    "Ändert, wann Keiko diese Aufgabe selbst fortsetzt, im Modus, den du dafür gewählt hast.",
  "codingWorkbench.approval.native.resources": "Angeforderter Befehl, Pfade oder Adressen",
  "codingWorkbench.approval.native.mcpTool": "Angefordertes MCP-Tool",
  "codingWorkbench.approval.native.noResources":
    "Weder Befehl noch Pfad noch Adresse wurde genannt.",
  "codingWorkbench.approval.native.nothingNamed":
    "Die Genehmigung ist gesperrt, weil diese Anfrage weder Befehl noch Pfad noch Adresse nennt. Ablehnen lässt Keiko weiterarbeiten.",
  "codingWorkbench.approval.native.loading": "Angeforderte Aktion wird geladen…",
  "codingWorkbench.approval.native.unavailable":
    "Die angeforderte Aktion ist nicht abrufbar. Ist dieser Browser nicht verbunden, wähle „Browser verbinden“, um sie vor der Entscheidung zu sehen.",
  "codingWorkbench.approval.native.retry": "Angeforderte Aktion erneut laden",
  "codingWorkbench.approval.native.edit.titleOne": "Darf Keiko diese Datei ändern?",
  "codingWorkbench.approval.native.edit.title": "Darf Keiko diese {count} Dateien ändern?",
  "codingWorkbench.approval.native.edit.region": "Die Änderung, die Keiko schreiben würde",
  "codingWorkbench.approval.native.edit.help":
    "Keiko schreibt genau diese Änderung, einmal. Speichert vorher jemand anderes eine der Dateien, schreibt Keiko nichts.",
  "codingWorkbench.approval.native.edit.helpOne":
    "Keiko schreibt genau diese Änderung, einmal. Speichert vorher jemand anderes die Datei, schreibt Keiko nichts.",
  "codingWorkbench.approval.native.edit.masked":
    "Passwörter und Schlüssel sind hier verdeckt. Keiko führt die Änderung unverändert aus, auch an den verdeckten Stellen.",
  "codingWorkbench.approval.native.edit.open": "Groß öffnen",
  "codingWorkbench.approval.native.edit.close": "Änderung schließen",
  "codingWorkbench.approval.native.edit.added": "neue Datei",
  "codingWorkbench.approval.native.edit.deleted": "wird gelöscht",
  "codingWorkbench.approval.native.edit.noLines": "Es ändert sich keine Zeile.",
  "codingWorkbench.approval.native.edit.notShown":
    "Diese Änderung lässt sich nicht anzeigen und deshalb nicht genehmigen. Ablehnen lässt Keiko weiterarbeiten.",
  "codingWorkbench.approval.native.permission.shell": "Shell-Befehl",
  "codingWorkbench.approval.native.permission.edit": "Dateiänderung",
  "codingWorkbench.approval.native.permission.write": "Dateiänderung",
  "codingWorkbench.approval.native.permission.patch": "Dateiänderung",
  "codingWorkbench.approval.native.permission.webfetch": "Webabruf",
  "codingWorkbench.approval.native.permission.websearch": "Websuche",
  "codingWorkbench.approval.native.permission.execute": "Code-Mode-Skript",
  "codingWorkbench.approval.native.permission.worktree": "Neuer Task-Workspace",
  "codingWorkbench.approval.native.permission.worktreeRemove": "Worktree-Ordner löschen",
  "codingWorkbench.approval.native.permission.jira": "Jira-Änderung",
  "codingWorkbench.approval.native.permission.githubReview": "Review veröffentlichen?",
  "codingWorkbench.approval.native.permission.githubReply": "Antwort veröffentlichen?",
  "codingWorkbench.approval.native.permission.githubThread": "Review-Diskussion erledigen",
  "codingWorkbench.approval.native.permission.schedule": "Geplante Fortsetzung",
  "codingWorkbench.approval.native.permission.mcp": "MCP-Aktion",
  "codingWorkbench.approval.native.permission.other": "Native Aktion",
  "codingWorkbench.approval.native.label.native-shell": "Nativer Shell-Befehl",
  "codingWorkbench.approval.native.label.native-edit": "Native Dateiänderung",
  "codingWorkbench.approval.native.label.native-egress": "Nativer Internetzugriff",
  "codingWorkbench.approval.native.label.native-execute": "Natives Code-Mode-Skript",
  "codingWorkbench.approval.native.label.native-read": "Natives Lesen",
  "codingWorkbench.approval.native.label.native-mcp": "Native MCP-Aktion",
  "codingWorkbench.approval.native.label.native-schedule": "Nativer Zeitplan",
  "codingWorkbench.approval.evidenceRequired":
    "Die Genehmigung bleibt gesperrt, bis geladen ist, was diese Anfrage berühren würde. Wiederhole diesen Abruf oder lehne die Anfrage ab.",
  "codingWorkbench.approval.approve": "Einmal erlauben",
  "codingWorkbench.approval.deny": "Ablehnen",
  "codingWorkbench.changesetReview.eyebrow": "Änderungsprüfung",
  "codingWorkbench.changesetReview.title": "Vorgeschlagene Dateiänderung prüfen",
  "codingWorkbench.changesetReview.help":
    "Der Task ist pausiert, damit du diese genaue Änderung vor dem Schreiben bestätigen kannst.",
  "codingWorkbench.changesetReview.empty": "Es wurde keine überprüfbare Änderung erzeugt.",
  "codingWorkbench.changesetReview.approve": "Änderung übernehmen",
  "codingWorkbench.changesetReview.deny": "Änderung ablehnen",
  "codingWorkbench.changesetReview.retry": "Erneut versuchen",
  "codingWorkbench.changesetReview.deliveryFailed":
    "Diese Entscheidung konnte dem Task nicht bestätigt werden. Bitte erneut versuchen.",
  "codingWorkbench.changesetReview.deliveryFailedCode":
    "Diese Entscheidung konnte dem Task nicht bestätigt werden ({code}). Die Änderung wurde nicht geschrieben — bitte erneut versuchen.",
  "codingWorkbench.recovery.openAction":
    "Diese Aktion war noch offen, als der Lauf endete: {action}. Prüfe zuerst ihr Ergebnis. Keiko sendet sie nie von selbst erneut.",
  "codingWorkbench.recovery.settled": "Alle Aktionen dieses Laufs waren beendet.",
  "codingWorkbench.recovery.goOn":
    "Deine bisherigen Änderungen bleiben im Ordner. Du kannst sofort weiterarbeiten: Deine nächste Nachricht startet einen neuen Lauf.",
  "codingWorkbench.recovery.programsTitle": "Ein Programm dieses Laufs läuft vielleicht noch",
  "codingWorkbench.recovery.resultStands":
    "Das Ergebnis des Laufs gilt und du kannst sofort weiterarbeiten.",
  "codingWorkbench.recovery.programsOpen":
    "Keiko konnte nicht bestätigen, dass alle Programme dieses Laufs beendet sind. Eines davon kann noch Dateien in diesem Ordner ändern. Ein neuer Worktree hält deine nächste Aufgabe getrennt.",
  "codingWorkbench.recovery.close": "Hinweis schließen",
  "codingWorkbench.recovery.title": "Der Lauf wurde unterbrochen",
  "codingWorkbench.recovery.summary":
    "Keiko weiß nicht, ob die letzte Aktion durchgegangen ist, zum Beispiel eine Änderung in Jira oder eine Dateiänderung. Prüfe zuerst dort das Ergebnis. Keiko sendet sie nie von selbst erneut.",
  "codingWorkbench.recovery.retry": "Als neuen Lauf wiederholen",
  "codingWorkbench.recovery.retryPending": "Ein neuer Lauf wird gestartet …",
  "codingWorkbench.recovery.cancelRetry": "Wiederholung abbrechen",
  "codingWorkbench.recovery.newTask": "Neue Aufgabe starten",
  "codingWorkbench.recovery.retryUnavailable":
    "Keiko kann die Einstellungen, mit denen dieser Lauf gestartet wurde, nicht mehr lesen. Er lässt sich von hier aus nicht wiederholen.",
  "codingWorkbench.recovery.observedNoAction":
    "Laut Keikos Aktivitätsprotokoll hatte keine Aktion begonnen.",
  "codingWorkbench.recovery.retryMode": "Die Wiederholung verwendet den Modus {mode}.",
  "codingWorkbench.recovery.retryConnectors":
    "Der Zugriff aus dem vorherigen Lauf umfasst {access}.",
  "codingWorkbench.recovery.retryJiraPod": "den ausgewählten Jira Pod",
  "codingWorkbench.recovery.retryGitHubPod": "den ausgewählten GitHub Pod",
  "codingWorkbench.recovery.retryKnowledgePods": "die ausgewählten Wissensbereiche",
  "codingWorkbench.recovery.retryMcpAll": "alle aktivierten MCP-Server",
  "codingWorkbench.recovery.retryMcpSelected": "ausgewählte MCP-Server ({count})",
  "codingWorkbench.recovery.retryMemoryOn": "Projekt-Memory ist aktiviert.",
  "codingWorkbench.recovery.retryMemoryOff": "Projekt-Memory ist deaktiviert.",
  "codingWorkbench.recovery.retryChangeSelection":
    "Starte eine neue Aufgabe, um die Auswahl zu ändern.",
  "codingWorkbench.recovery.retryHint":
    "Um die Aufgabe als neuen Lauf zu wiederholen, beschreibe sie im Feld darunter. Eine Wiederholung nutzt die Konnektoren und die Memory-Wahl, mit denen dieser Lauf gestartet wurde; für eine andere Auswahl starte eine neue Aufgabe.",
  "codingWorkbench.header.notReady": "Nicht startbereit",
  "codingWorkbench.header.readyEvaluation": "Start — ungeprüfte Evaluations-Runtime",
  "codingWorkbench.runState.idle": "Bereit zum Starten",
  "codingWorkbench.runState.unavailable": "Runtime nicht verfügbar",
  "codingWorkbench.runState.starting": "Wird gestartet",
  "codingWorkbench.runState.ready": "Runtime bereit",
  "codingWorkbench.runState.running": "Wird ausgeführt",
  "codingWorkbench.runState.paused": "Pausiert",
  "codingWorkbench.runState.awaiting-approval": "Genehmigung erforderlich",
  "codingWorkbench.runState.stopping": "Wird angehalten",
  "codingWorkbench.runState.succeeded": "Erfolgreich",
  "codingWorkbench.runStatus.finished": "Lauf beendet",
  "codingWorkbench.runStatus.missedStep": "Fertig, ein Schritt ist noch offen",
  "codingWorkbench.runStatus.missedSteps": "Fertig, {count} Schritte sind noch offen",
  "codingWorkbench.runState.failed": "Fehlgeschlagen",
  "codingWorkbench.runState.cancelled": "Angehalten",
  "codingWorkbench.runState.taken-over": "Übernommen",
  "codingWorkbench.runState.recovery-required": "Unterbrochen",
  "codingWorkbench.runStatus.memoryWait.memory-pressure":
    "Es ist wenig Arbeitsspeicher frei. Der Lauf startet, sobald genug da ist, spätestens nach einer Minute. Andere Apps zu schließen hilft, oder brich ab.",
  "codingWorkbench.runStatus.memoryWait.os-memory-pressure":
    "Das Betriebssystem meldet hohen Speicherdruck. Keiko prüft weiter. Es kann helfen, andere Apps zu schließen.",
  "codingWorkbench.runStatus.memoryWait.in-flight-starts":
    "Wartet, bis die anderen Läufe gestartet sind.",
  "codingWorkbench.runStatus.memoryWait.observation-unavailable":
    "Der freie Arbeitsspeicher konnte nicht ermittelt werden. Keiko versucht es erneut und startet den Lauf spätestens nach einer Minute.",
  "codingWorkbench.runStatus.elapsed": "Läuft seit {duration}",
  "codingWorkbench.runStatus.duration": "Dauer {duration}",
  "codingWorkbench.runStatus.duration.seconds": "{seconds} s",
  "codingWorkbench.runStatus.duration.minutes": "{minutes} Min. {seconds} s",
  "codingWorkbench.runStatus.duration.hours": "{hours} Std. {minutes} Min.",
  "codingWorkbench.runStatus.phase.model": "Wartet auf das Modell",
  "codingWorkbench.runStatus.nativeRetry": "OpenCode-Versuch {attempt} geplant für {scheduledAt}",
  "codingWorkbench.runStatus.phase.subagents": "Wartet auf {count} Unteragenten",
  "codingWorkbench.runStatus.phase.subagents.one": "Wartet auf 1 Unteragenten",
  "codingWorkbench.runStatus.phase.mcp": "Wartet auf den Start von {count} MCP-Servern",
  "codingWorkbench.runStatus.phase.mcp.one": "Wartet auf den Start von 1 MCP-Server",
  "codingWorkbench.runStatus.phase.gateway": "Modell-Gateway nicht erreichbar, neuer Versuch",
  "codingWorkbench.runStatus.phase.verifier": "Führt eine Prüfung aus",
  "codingWorkbench.runStatus.phase.tool": "Führt ein Werkzeug aus",
  "codingWorkbench.runStatus.phase.decision": "Wartet auf deine Entscheidung",
  "codingWorkbench.runStatus.readiness": "Bereitschaftsdetails",
  "codingWorkbench.runStatus.agent.plan": "Plan-Agent",
  "codingWorkbench.unprotectedChoice.run.title": "Ohne Windows-Sandbox ausführen?",
  "codingWorkbench.unprotectedChoice.run.blocked":
    "keiko-runtime-supervisor.exe startet auf diesem Rechner nicht, der Lauf hätte deshalb die Datei- und Netzwerkrechte deines Kontos. Dein Modus gilt weiter. Ein Ja gilt für jeden Lauf in jedem Fenster, bis Keiko neu gestartet wird. Ist die Datei blockiert, kann deine IT sie erlauben.",
  "codingWorkbench.unprotectedChoice.run.unanswered":
    "Die Prüfung von keiko-runtime-supervisor.exe bekam innerhalb einer Minute keine Antwort, der Lauf hätte deshalb die Datei- und Netzwerkrechte deines Kontos. Dein Modus gilt weiter. Ein Ja gilt für jeden Lauf in jedem Fenster, bis Keiko neu gestartet wird. Antwortet das Programm noch richtig, nutzen spätere Starts die Sandbox.",
  "codingWorkbench.unprotectedChoice.check.title":
    "Projektprüfungen ohne Windows-Sandbox ausführen?",
  "codingWorkbench.unprotectedChoice.check.blocked":
    "Dieser Rechner startet das Programm nicht, das Projektprüfungen abschirmt. Sie hätten deshalb die Datei- und Netzwerkrechte deines Kontos. Ein Ja gilt für alle Projektprüfungen in jedem Fenster, bis Keiko neu gestartet wird. Der Lauf wartet auf deine Antwort.",
  "codingWorkbench.unprotectedChoice.check.unanswered":
    "Die Startprüfung des Programms, das Projektprüfungen abschirmt, bekam innerhalb einer Minute keine Antwort. Die Projektprüfungen hätten deshalb die Datei- und Netzwerkrechte deines Kontos. Ein Ja gilt für alle Projektprüfungen in jedem Fenster, bis Keiko neu gestartet wird. Der Lauf wartet auf deine Antwort.",
  "codingWorkbench.unprotectedChoice.lost":
    "Deine Antwort kam nicht bei Keiko an. Bitte antworte noch einmal.",
  "codingWorkbench.unprotectedChoice.late.title": "Eine Projektprüfung war schon gestartet",
  "codingWorkbench.unprotectedChoice.late.body":
    "Ein anderes Fenster hat sie vor deiner Antwort erlaubt, dein Nein hat sie nicht aufgehalten. Sie startete mit den Datei- und Netzwerkrechten deines Kontos. Weitere Projektprüfungen dieses Laufs starten nicht ohne Windows-Sandbox.",
  "codingWorkbench.unprotectedChoice.lostNo.title": "Dein Nein kam nicht bei Keiko an",
  "codingWorkbench.unprotectedChoice.lostNo.body":
    "Hat ein anderes Fenster es erlaubt, laufen Projektprüfungen dieses Laufs ohne Windows-Sandbox und mit den Datei- und Netzwerkrechten deines Kontos. Sende dein Nein noch einmal, damit keine weitere startet.",
  "codingWorkbench.unprotectedChoice.lostNo.lost": "Dein Nein kam auch diesmal nicht an.",
  "codingWorkbench.unprotectedChoice.lostNo.again": "Nein noch einmal senden",
  "codingWorkbench.unprotectedChoice.allow": "Ohne Sandbox ausführen",
  "codingWorkbench.unprotectedChoice.run.decline": "Nicht starten",
  "codingWorkbench.unprotectedChoice.check.decline": "Nicht ausführen",
  "codingWorkbench.protection.windows.title": "Dieser Lauf arbeitet ohne Windows-Sandbox",
  "codingWorkbench.protection.windows.body":
    "Er hat die Datei- und Netzwerkrechte deines Kontos, der gewählte Modus gilt weiter. Ist keiko-runtime-supervisor.exe blockiert, kann deine IT das erlauben.",
  "codingWorkbench.protection.windows.detail": String.raw`Keikos Hilfsprogramm für die Sandbox, keiko-runtime-supervisor.exe, war bei diesem Lauf nicht verfügbar. Der Lauf hat deshalb die Datei- und Netzwerkrechte deines Kontos. Modus, Freigaben und Prüfprotokoll gelten weiter. Du musst nichts tun. Falls deine Organisation das Programm blockiert, kann deine IT es über den Hash der Datei freigeben, der sich mit einem Update ändern kann. Die Datei liegt im Ordner runtime\native der Keiko-Installation. Keiko startet eine geprüfte Kopie davon aus einem temporären Ordner, deshalb reicht eine Regel für den Pfad nicht.`,
  "codingWorkbench.protection.commands.title": "Unter Windows laufen Befehle ohne Sandbox",
  "codingWorkbench.protection.commands.body":
    "Das Modell führt Befehle mit den Rechten deines Windows-Kontos aus. Der gewählte Modus bestimmt weiterhin, wann Keiko um Freigabe fragt.",
  "codingWorkbench.protection.unanswered.body":
    "Die Prüfung vor dem Start des Sandbox-Hilfsprogramms bekam innerhalb einer Minute keine Antwort. Der Lauf hat die Datei- und Netzwerkrechte deines Kontos, der gewählte Modus gilt weiter.",
  "codingWorkbench.protection.unanswered.detail": String.raw`Keikos Prüfung vor dem Start des Sandbox-Hilfsprogramms hat innerhalb einer Minute keine Antwort bekommen. Der Lauf hat deshalb die Datei- und Netzwerkrechte deines Kontos. Modus, Freigaben und Prüfprotokoll gelten weiter. Du musst nichts tun: Sobald das Hilfsprogramm die Prüfung richtig beantwortet, nutzt der nächste Lauf wieder die Sandbox. Bleibt es dabei, frag deine IT, ob die Anwendungskontrolle keiko-runtime-supervisor.exe im Ordner runtime\native der Keiko-Installation oder Windows PowerShell aufhält.`,
  "codingWorkbench.protection.macos.title": "Die macOS-Sandbox grenzt diesen Lauf ein",
  "codingWorkbench.protection.macos.body":
    "Keiko kann nicht unabhängig bestätigen, wann die Prozesse des Laufs enden. Du musst nichts tun.",
  "codingWorkbench.protection.link": "So schützt Keiko Läufe",
  "codingWorkbench.protection.newTab": "(öffnet einen neuen Tab)",
  "codingWorkbench.protection.close": "Hinweis schließen",
  "codingWorkbench.runStatus.answeredWithoutTools":
    "Das Modell hat geantwortet, ohne Werkzeuge zu nutzen. Es wurden keine Dateien geändert und keine Befehle ausgeführt.",
  "codingWorkbench.runStatus.stopCause.server-shutdown-waiting":
    "Keiko wurde geschlossen, während dieser Lauf auf deine Freigabe wartete. Prüfe den Arbeitsbereich, bevor du die Aufgabe erneut startest.",
  "codingWorkbench.runStatus.stopCause.server-shutdown-working":
    "Keiko wurde geschlossen, während dieser Lauf arbeitete. Bereits begonnene Änderungen sind möglicherweise unvollständig. Starte die Aufgabe erneut, um fortzufahren.",
  "codingWorkbench.runStatus.verificationGapDetail.unchanged-after-continuation":
    "Die Prüfung schlägt weiterhin fehl, und dieser Lauf hat daran nach der Aufforderung durch Keiko nichts geändert. Sie kann schon vor diesem Lauf fehlgeschlagen sein.",
  "codingWorkbench.resourceStatus.unavailable": "Nicht verfügbar",
  "codingWorkbench.announcement.runChecking": "Laufstatus wird geprüft.",
  "codingWorkbench.announcement.answerNeeded": "Deine Antwort wird benötigt",
  "codingWorkbench.announcement.noActiveRun": "Kein aktiver Coding-Lauf.",
  "codingWorkbench.announcement.setupReady": "Authentifizierungseinrichtungsplan bereit.",
  "codingWorkbench.announcement.setupChecking": "Authentifizierungseinrichtungsplan wird geprüft.",
  "codingWorkbench.announcement.setupUnavailable":
    "Authentifizierungseinrichtungsplan nicht verfügbar.",
  "codingWorkbench.announcement.modelSource.checking": "Modellquelle wird geprüft.",
  "codingWorkbench.announcement.modelSource.refreshFailed":
    "Aktualisierung der Modellquelle fehlgeschlagen.",
  "codingWorkbench.announcement.modelSource.unavailable": "Modellquelle nicht verfügbar.",
  "codingWorkbench.announcement.modelSource.ready": "Modellquelle bereit.",
  "codingWorkbench.announcement.modelSource.notSelected": "Modellquelle nicht ausgewählt.",
  "codingWorkbench.announcement.modelSource.notChecked": "Modellquelle nicht geprüft.",
  "codingWorkbench.announcement.workspace.checking": "Arbeitsbereich wird geprüft.",
  "codingWorkbench.announcement.workspace.refreshFailed":
    "Aktualisierung des Arbeitsbereichs fehlgeschlagen.",
  "codingWorkbench.announcement.workspace.unavailable": "Arbeitsbereich nicht verfügbar.",
  "codingWorkbench.announcement.workspace.ready": "Arbeitsbereich bereit.",
  "codingWorkbench.announcement.workspace.notSelected": "Arbeitsbereich nicht ausgewählt.",
  "codingWorkbench.announcement.workspace.notChecked": "Arbeitsbereich nicht geprüft.",
  "codingWorkbench.announcement.runtime.checking": "Runtime wird geprüft.",
  "codingWorkbench.announcement.runtime.refreshFailed":
    "Aktualisierung der Runtime fehlgeschlagen.",
  "codingWorkbench.announcement.runtime.unavailable": "Runtime nicht verfügbar.",
  "codingWorkbench.announcement.runtime.ready": "Runtime bereit.",
  "codingWorkbench.announcement.runtime.notSelected": "Runtime nicht ausgewählt.",
  "codingWorkbench.announcement.runtime.notChecked": "Runtime nicht geprüft.",
  "codingWorkbench.announcement.runtime.evaluation":
    "Runtime verfügbar als ungeprüfte Evaluations-Runtime. Plattformsignatur unbestätigt.",
  "codingWorkbench.announcement.authenticationNotSelected":
    "Abonnementauthentifizierung nicht ausgewählt.",
  "codingWorkbench.announcement.authenticationChecking": "Authentifizierung wird geprüft.",
  "codingWorkbench.announcement.authenticationUnavailable": "Authentifizierung nicht verfügbar.",
  "codingWorkbench.announcement.authenticationReady": "Authentifizierung bereit.",
  "codingWorkbench.announcement.authenticationRequired": "Authentifizierung erforderlich.",
  "codingWorkbench.announcement.authenticationNotChecked": "Authentifizierung nicht geprüft.",
  "codingWorkbench.event.runtime-started": "Runtime gestartet",
  "codingWorkbench.event.runtime-stopped": "Runtime angehalten",
  "codingWorkbench.event.runtime-health": "Runtime-Zustand geändert",
  "codingWorkbench.event.task-submitted": "Aufgabe übermittelt",
  "codingWorkbench.event.observation-streamed": "Runtime-Beobachtung",
  "codingWorkbench.event.permission-requested": "Berechtigung angefordert",
  "codingWorkbench.event.diff-summarized": "Diff zusammengefasst",
  "codingWorkbench.event.verification-summarized": "Verifizierung zusammengefasst",
  "codingWorkbench.event.artifact-produced": "Artefakt erstellt",
  "codingWorkbench.event.research-performed": "Recherche durchgeführt",
  "codingWorkbench.event.skill-invoked": "Skill aufgerufen",
  "codingWorkbench.event.child-run-started": "Unteragent gestartet",
  "codingWorkbench.event.child-run-completed": "Unteragent abgeschlossen",
  "codingWorkbench.event.operator-decision": "Deine Entscheidung nötig",
  "codingWorkbench.event.failure-redacted": "Fehler gemeldet",
  "codingWorkbench.event.native-retry-changed": "OpenCode-Wiederholungsstatus aktualisiert",
  "codingWorkbench.event.native-subagents-changed": "Unteragenten-Aktivität aktualisiert",
  "codingWorkbench.event.native-mcp-starting-changed": "MCP-Serverstart aktualisiert",
  "codingWorkbench.event.native-agent-models-refused":
    "Agenten-Modelleinstellungen nicht verwendet",
  "codingWorkbench.event.native-project-agents-refused": "Nicht alles aus dem Projekt angeboten",
  "codingWorkbench.projectItems.unsupported":
    "In diesem Lauf nicht angeboten. {items} Du kannst benötigte Anweisungen direkt in die Aufgabe schreiben.",
  "codingWorkbench.projectItems.agent": "Agenten: {names}.",
  "codingWorkbench.projectItems.command": "Befehle: {names}.",
  "codingWorkbench.projectItems.skill": "Skills: {names}.",
  "codingWorkbench.projectAgents.restriction":
    "In diesem Lauf nicht angeboten: {names}. Der Projekt-Agent legt eigene Berechtigungs- oder Werkzeugregeln fest, die Keiko nicht umsetzen kann. Entferne diese Einstellungen beim Agenten, um ihn zu nutzen; dann bestimmt der Modus des Laufs, was er darf.",
  "codingWorkbench.projectAgents.reserved-name":
    "In diesem Lauf nicht verwendet: {names}. Der Name ist reserviert. Gib deinem Agenten im Projekt einen anderen Namen, um ihn zu nutzen.",
  "codingWorkbench.projectAgents.invalid-name":
    "In diesem Lauf nicht angeboten: {names}. Ein Agentenname beginnt mit einem Buchstaben und darf Kleinbuchstaben, Ziffern und einzelne Bindestriche enthalten, höchstens 48 Zeichen. Benenne ihn im Projekt um.",
  "codingWorkbench.projectAgents.limit":
    "In diesem Lauf nicht angeboten: {names}. Ein Lauf übernimmt nur eine begrenzte Anzahl und Größe von Projekt-Agenten. Entferne die, die du nicht brauchst.",
  "codingWorkbench.projectAgents.unreadable":
    "In diesem Lauf nicht angeboten: {names}. Keiko konnte die Definition des Agenten oder die OpenCode-Konfiguration des Projekts (opencode.json oder opencode.jsonc) nicht lesen. Prüfe sie im Projekt und starte dann eine neue Aufgabe.",
  "codingWorkbench.agentModels.replaced":
    "Diese Agenten laufen mit einem anderen Modell, weil Keiko kein aktives Coding-Modell mit dem gewünschten Namen hat: {agents}. Aktiviere das Modell in den Einstellungen oder gib dem Agenten eines, das Keiko hat, und starte dann eine neue Aufgabe.",
  "codingWorkbench.agentModels.item": "{agent} (gewünscht: {wanted}, benutzt: {used})",
  "codingWorkbench.agentModels.unreadableModel": "ein nicht lesbarer Modellname",
  "codingWorkbench.agentModels.unusualModel": "ein anderes Modell",
  "codingWorkbench.event.agentModelsRefused":
    "{count} Agenten-Modelleinstellungen in der Konfiguration wurden nicht verwendet: Entweder ist ein Agentenname ungültig, oder es gibt den Agenten in diesem Lauf nicht.",
  "codingWorkbench.event.agentModelsRefused.one":
    "1 Agenten-Modelleinstellung in der Konfiguration wurde nicht verwendet: Entweder ist der Agentenname ungültig, oder es gibt den Agenten in diesem Lauf nicht.",
  "codingWorkbench.event.model-gateway-retrying": "Modell-Gateway nicht erreichbar, neuer Versuch",
  "codingWorkbench.event.model-gateway-recovered": "Modell-Gateway antwortet wieder",
  "codingWorkbench.event.model-gateway-retry-stopped": "Wiederholung beim Modell-Gateway beendet",
  "codingWorkbench.event.detail": "Seq. {sequence} · Rev. {revision}",
  "codingWorkbench.event.detailFailure": "Seq. {sequence} · Rev. {revision} · Fehler: {failure}",
  "codingWorkbench.event.failure.edits-blocked": EDITS_BLOCKED,
  "codingWorkbench.event.failure.edit-retries-exhausted":
    "Keiko hat den Lauf beendet, weil die Änderungen des Modells mehrmals hintereinander abgelehnt wurden, etwa weil sie nicht mehr zur Datei passten. Starte die Aufgabe erneut, formuliere sie um oder teile sie auf, oder wähle ein anderes Modell; deine bisherigen Änderungen bleiben im Aufgaben-Arbeitsbereich.",
  "codingWorkbench.event.failure.authority-budget-exceeded":
    "Keiko hat den Lauf beendet, weil sein Budget für Werkzeugaufrufe oder geänderte Bytes verbraucht war und das Modell weiter danach fragte. Das ist ein Limit, kein Fehler. Deine bisherigen Änderungen bleiben im Aufgaben-Arbeitsbereich: Starte die Aufgabe als neuen Lauf mit frischem Budget erneut oder teile sie in kleinere Aufgaben auf.",
  "codingWorkbench.event.failure.runtime":
    "Der Lauf wurde nach den angezeigten Aktionen unerwartet beendet. Deine bisherigen Änderungen sind noch da. Schicke deine nächste Nachricht, um weiterzumachen. Passiert es wieder, erstelle unten einen Fehlerbericht und gib ihn an deinen Support weiter.",
  "codingWorkbench.event.failure.invalid-intent":
    "Keiko hat die Aufgabe abgelehnt, bevor sie lief, zum Beispiel weil eine mit @ referenzierte Datei fehlt, außerhalb des Arbeitsbereichs liegt oder geschützt ist, weil eine angehängte Datei kein Bild oder PDF ist, das das gewählte Modell annimmt, oder weil der Slash-Befehl nicht verfügbar ist. Prüfe die referenzierten und angehängten Dateien und den Befehl und starte die Aufgabe dann erneut.",
  "codingWorkbench.event.failure.workspace-unqualified":
    "Keiko sperrt diesen Ordner, um die eigene Installation vor Änderungen zu schützen. Wähle einen Projektordner außerhalb der Keiko-Installation und starte die Aufgabe dann erneut.",
  "codingWorkbench.event.failure.runtime-supervisor-grants-acl":
    "Keiko konnte den Coding-Lauf auf diesem Windows-Computer nicht starten, weil Windows Keiko nicht erlaubt hat, seinen eigenen Ordner zu nutzen. Verschiebe oder kopiere den Keiko-Ordner in einen Ordner, der dir gehört, zum Beispiel in deinen eigenen Benutzerordner, und starte die Aufgabe dann erneut. Geht das nicht, bitte deine Administration um Hilfe.",
  "codingWorkbench.event.failure.runtime-supervisor-grants-directory":
    "Keiko konnte den Coding-Lauf auf diesem Windows-Computer nicht starten, weil es einen Ordner nicht öffnen konnte, den es braucht. Prüfe, ob der Keiko-Ordner noch existiert und in einem Ordner liegt, der dir gehört, zum Beispiel in deinem eigenen Benutzerordner, und starte die Aufgabe dann erneut. Hilft das nicht, bitte deine Administration um Hilfe.",
  "codingWorkbench.event.failure.runtime-supervisor-grants-capability":
    "Keiko konnte den Coding-Lauf auf diesem Windows-Computer nicht starten, weil Windows dem Lauf nicht erlaubt hat, den Aufgabenordner zu lesen. Prüfe, ob der Ordner noch auf einem Laufwerk dieses Computers existiert und du ihn öffnen darfst, und starte die Aufgabe dann erneut. Hilft das nicht, bitte deine Administration um Hilfe.",
  "codingWorkbench.event.failure.runtime-supervisor-gateway-connect":
    "Keiko konnte den Coding-Lauf auf diesem Windows-Computer nicht starten, weil der Windows-Dienst, den Keiko für Coding-Läufe braucht, nicht geantwortet hat. Wähle oben in der Coding Workbench Reparieren, falls angeboten, und starte die Aufgabe dann erneut. Hilft das nicht, bitte deine Administration um Hilfe.",
  "codingWorkbench.event.failure.runtime-supervisor-gateway-admit":
    "Keiko konnte den Coding-Lauf auf diesem Windows-Computer nicht starten, weil der Windows-Dienst, den Keiko für Coding-Läufe braucht, ihn nicht angenommen hat. Wähle oben in der Coding Workbench Reparieren, falls angeboten, und starte die Aufgabe dann erneut. Hilft das nicht, bitte deine Administration um Hilfe.",
  "codingWorkbench.event.failure.runtime-supervisor-no-desktop":
    "Keiko konnte den Coding-Lauf auf diesem Windows-Computer nicht starten, weil Keiko nicht in einer angemeldeten Desktop-Sitzung gestartet wurde, zum Beispiel über eine Remote-Shell oder als Dienst. Starte Keiko auf dem Desktop eines angemeldeten Windows-Benutzers und starte die Aufgabe dann erneut.",
  "codingWorkbench.event.failure.runtime-supervisor-image-path":
    "Keiko konnte den Coding-Lauf auf diesem Windows-Computer nicht starten, weil der Pfad des Keiko-Ordners zu lang ist. Verschiebe den Keiko-Ordner an einen kürzeren Pfad, zum Beispiel direkt unter deinen Benutzerordner, und starte Keiko und die Aufgabe dann erneut.",
  "codingWorkbench.event.failure.runtime-supervisor-refused":
    "Keiko konnte die Aufgabe auf diesem Windows-Computer nicht starten. Bitte dein IT-Team zu prüfen, ob die Anwendungssteuerung Keiko erlaubt, OpenCode zu starten. Versuche es danach erneut.",
  "codingWorkbench.event.failure.runtime-path-lookup-denied":
    "Windows hat eine Ordnerabfrage verweigert, die Keiko zum Start des Coding-Laufs auf diesem Windows-Computer benötigt. Erstelle unten einen Fehlerbericht und gib ihn an deinen Support weiter.",
  "codingWorkbench.event.failure.generic":
    "Dieser Schritt konnte nicht abgeschlossen werden. Versuche es erneut. Tritt der Fehler wieder auf, erstelle unten einen Fehlerbericht und gib ihn an deinen Support weiter.",
  "codingWorkbench.event.failure.envelope-duration-exhausted":
    "Der Lauf hat sein Zeitlimit aufgebraucht – wie lange ein Lauf arbeiten darf –, deshalb endete er, bevor die Aufgabe erledigt war. Das ist ein Limit, kein Fehler. Deine bisherigen Änderungen bleiben im Aufgaben-Arbeitsbereich: Starte die Aufgabe als neuen Lauf mit frischem Zeitlimit erneut oder teile sie in kleinere Aufgaben auf. Das Limit wird mit KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES eingestellt, bis höchstens 480 Minuten; das ist auch der Standard. Keiko liest die Einstellung nur beim Start: Nach einer Änderung muss Keiko neu gestartet werden.",
  "codingWorkbench.event.failure.native-memory-bound":
    "Keiko hat den Lauf beendet, weil seine Prozesse das Speicherlimit erreicht haben.",
  "codingWorkbench.event.failure.native-process-bound":
    "Keiko hat den Lauf beendet, weil die Höchstzahl gleichzeitig laufender Prozesse erreicht wurde.",
  "codingWorkbench.event.failure.native-resource-monitor-unavailable":
    "Keiko konnte die Ressourcenüberwachung für diesen Lauf nicht bestätigen.",
  "codingWorkbench.event.failure.session-read-unavailable":
    "Die gespeicherte Sitzung war nicht verfügbar. Starte die Aufgabe erneut.",
  "codingWorkbench.event.failure.session-read-timeout":
    "Das Laden der gespeicherten Sitzung dauerte zu lange. Starte die Aufgabe erneut.",
  "codingWorkbench.event.failure.session-read-incomplete":
    "Beim Laden der gespeicherten Sitzung erhielt Keiko eine unvollständige Antwort. Starte die Aufgabe erneut.",
  "codingWorkbench.event.failure.session-read-invalid":
    "Beim Laden der gespeicherten Sitzung erhielt Keiko eine ungültige Antwort. Starte die Aufgabe erneut.",
  "codingWorkbench.event.failure.session-read-oversized":
    "Die Antwort beim Laden der gespeicherten Sitzung war zu groß. Starte eine neue Aufgabe.",
  "codingWorkbench.event.failure.output-limit-reached":
    "Das Modell hat das Ausgabekontingent eines Schritts aufgebraucht, meist weil es lange nachgedacht hat, bevor es geantwortet oder ein Werkzeug genutzt hat. Deshalb hat Keiko den Lauf beendet. Deine bisherigen Änderungen bleiben im Aufgaben-Arbeitsbereich. Starte die Aufgabe erneut oder teile sie in kleinere Schritte auf. Tritt es wieder auf, wähle ein anderes Modell oder bitte deine Administration, das Ausgabelimit des Modells zu erhöhen.",
  "codingWorkbench.event.failure.output-exhausted-repeated":
    "Der Lauf wurde beendet, weil das Modell sein gesamtes Ausgabebudget erneut verbraucht hat, ohne ein Werkzeug aufzurufen oder zu antworten – auch nach einem Reparaturversuch. Meist verbraucht das Modell dieses Budget mit Reasoning. Lass das Gateway ein größeres max_output_tokens für dieses Modell melden oder wähle ein Modell mit geringerem Reasoning-Anteil, und starte die Aufgabe dann erneut; deine bisherigen Änderungen bleiben im Aufgaben-Arbeitsbereich.",
  "codingWorkbench.event.stopped":
    "Dieser Lauf wurde angehalten. Nichts ist fehlgeschlagen, und deine bisherigen Änderungen bleiben im Aufgaben-Arbeitsbereich.",
  "codingWorkbench.event.failure.provider-unavailable":
    "Das Modell war nicht erreichbar, auch nach mehreren Versuchen. Prüfe, ob das Modell-Gateway läuft, und starte die Aufgabe dann erneut. Deine Änderungen bleiben erhalten. Deine Administration kann die Wartezeit mit der Gateway-Einstellung codingOutageWindowMs verlängern.",
  "codingWorkbench.event.failure.model-turn-failed":
    "Der Lauf endete, weil sein letzter Modellschritt fehlgeschlagen ist. Starte die Aufgabe erneut; deine bisherigen Änderungen bleiben im Aufgaben-Arbeitsbereich.",
  "codingWorkbench.event.failure.verification-not-evidenced":
    "Die Änderung ist nicht vollständig geprüft: Eine Prüfung ist fehlgeschlagen, lief nicht oder lief vor der letzten Änderung. Sieh dir die letzte Prüfung an und prüfe dann erneut.",
  "codingWorkbench.event.failure.verificationGap.no-check-run":
    "Nach der letzten Änderung lief keine Prüfung. Lass Keiko prüfen, oder nenne im Eingabefeld, welche Prüfung laufen soll.",
  "codingWorkbench.event.failure.verificationGap.check-failed":
    "Nach der letzten Änderung ist eine Prüfung fehlgeschlagen. Lass Keiko die Ursache beheben, oder beschreibe die Korrektur im Eingabefeld.",
  "codingWorkbench.event.failure.verificationGap.check-not-started":
    "Die Prüfung ließ sich nicht durchführen. Der Schritt darüber nennt den Grund. Ist er behoben, prüfe erneut.",
  "codingWorkbench.event.failure.verificationGap.budget-exhausted":
    "Das Budget des Laufs war vor der Prüfung verbraucht. Starte erneut, um die Änderung zu prüfen.",
  "codingWorkbench.event.runFailed": "Coding-Lauf fehlgeschlagen",
  "codingWorkbench.event.turnFailure.provider-failed":
    "Der Modellanbieter hat diesen Schritt abgelehnt. Prüfe Gateway-Konfiguration und Bereitschaft des gewählten Modells und versuche es erneut.",
  "codingWorkbench.event.turnFailure.stream-incomplete":
    "Der Antwort-Stream des Modells endete vor Abschluss des Schritts. Prüfe die Verbindung zum Anbieter und versuche es erneut.",
  "codingWorkbench.event.turnFailure.turn-rejected":
    "Das Modell oder eine Schutzprüfung der Workbench hat diesen Schritt abgelehnt. Prüfe die Gateway- und Berechtigungsdiagnose des Runs und passe Modell, Aufgabe oder Berechtigungen vor einem erneuten Versuch an.",
  "codingWorkbench.event.turnFailure.output-exhausted":
    "Das Modell hat sein gesamtes Ausgabebudget verbraucht, bevor eine Antwort entstand – meist durch Reasoning. Lass das Gateway ein größeres max_output_tokens für dieses Modell melden oder wähle ein Modell mit geringerem Reasoning-Anteil, und versuche es erneut.",
  "codingWorkbench.event.turnFailure.empty-answer":
    "Das Modell hat diesen Schritt ohne Text und ohne Werkzeugaufruf beendet. Der Anbieter hat geantwortet, es ist also kein Verbindungsproblem. Versuche den Schritt erneut; wiederholt es sich, formuliere die Aufgabe um oder wähle ein anderes Modell.",
  "codingWorkbench.event.turnFailure.invalid-tool-call":
    "Das Modell hat bei keinem Versuch ein Werkzeug gültig aufgerufen: Entweder passten die Argumente nicht zum Werkzeug, oder es hat den Aufruf nur als Text geschrieben. Der Anbieter hat geantwortet, es ist also kein Verbindungsproblem. Versuche den Schritt erneut; wiederholt es sich, formuliere die Aufgabe um oder wähle ein anderes Modell.",
  "codingWorkbench.event.turnFailure.context-overflow":
    "Das Gespräch war für dieses Modell zu lang. Starte eine neue Coding-Aufgabe, kürze die Aufgabe oder ihre Anhänge oder wähle ein Modell mit größerem Kontextfenster.",
  "codingWorkbench.event.turnCause.context-overflow": "Das Gespräch ist für dieses Modell zu lang.",
  "codingWorkbench.event.turnCause.provider-failed":
    "Das Modell-Gateway hat diesen Schritt nicht abgeschlossen.",
  "codingWorkbench.event.turnCause.stream-incomplete":
    "Der Antwortstream des Modells endete, bevor dieser Schritt abgeschlossen war.",
  "codingWorkbench.event.turnCause.turn-rejected":
    "Das Modell oder eine Workbench-Sicherheitsprüfung hat diesen Schritt nicht angenommen.",
  "codingWorkbench.event.turnCause.output-exhausted":
    "Das Modell hat sein Ausgabebudget verbraucht, bevor dieser Schritt abgeschlossen war.",
  "codingWorkbench.event.turnCause.empty-answer":
    "Das Modell hat diesen Schritt ohne Antwort oder Tool-Aufruf beendet.",
  "codingWorkbench.event.turnCause.invalid-tool-call":
    "Das Modell hat für diesen Schritt keinen gültigen Tool-Aufruf erzeugt.",
  "codingWorkbench.event.turnProgress.active": "Die Aufgabe läuft weiter.",
  "codingWorkbench.event.turnProgress.gateway-retrying":
    "Keiko versucht den Aufruf des Modell-Gateways automatisch erneut.",
  "codingWorkbench.verification.result": "{verifier}: {status}",
  "codingWorkbench.verification.resultScriptChanged":
    "{verifier}: {status} (Skriptdefinition wich vom Laufbeginn ab)",
  "codingWorkbench.verification.verifier.test": "Tests",
  "codingWorkbench.verification.verifier.targeted-test": "Gezielte Tests",
  "codingWorkbench.verification.verifier.typecheck": "Typprüfung",
  "codingWorkbench.verification.verifier.lint": "Lint",
  "codingWorkbench.verification.verifier.build": "Build",
  "codingWorkbench.verification.status.passed": "Bestanden",
  "codingWorkbench.verification.status.failed": "Fehlgeschlagen",
  "codingWorkbench.verification.status.partial": "Teilweise",
  "codingWorkbench.verification.status.notRun": "Nicht gelaufen",
  "codingWorkbench.verification.status.incomplete": "Unvollständig",
  "codingWorkbench.verification.checks":
    "Prüfungen: {passed} bestanden, {failed} nicht erfolgreich, {skipped} übersprungen",
  "codingWorkbench.verification.checksWithBlocked":
    "Prüfungen: {passed} bestanden, {failed} nicht erfolgreich, {blocked} blockiert, {skipped} übersprungen",
  "codingWorkbench.verification.duration": "Dauer: {duration}",
  "codingWorkbench.activity.readBytes": "Gelesen: {bytes} Bytes",
  "codingWorkbench.activity.readFacts": "Gelesen: {bytes} Bytes · Ganze Datei: {lines} Zeilen",
  "codingWorkbench.activity.returnedPaths": "Zurückgegebene Pfade: {count}",
  "codingWorkbench.activity.memoryRecallCount": "Zurückgegebene Erinnerungen: {count}.",
  "codingWorkbench.activity.memoryRecallNone": "Es wurde keine Erinnerung zurückgegeben.",
  "codingWorkbench.activity.editBusy":
    "Die Datei ist belegt. Schließe andere Programme, die die Datei verwenden, und versuche es erneut.",
  "codingWorkbench.activity.editUnknown":
    "Die Änderung ist fehlgeschlagen. Schließe andere Programme, die die Datei verwenden, prüfe die Schreibrechte und versuche es erneut.",
  "codingWorkbench.activity.editRefusalNotUtf8":
    "Die Datei blieb unverändert. Prüfe, ob sie als UTF-8-Text gespeichert ist.",
  "codingWorkbench.activity.editRefusal.DIRTY":
    "Die Datei enthält ungespeicherte Änderungen. Speichere sie, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.VERSION_MISMATCH":
    "Die Datei hat sich seit dem Lesen geändert. Bitte Keiko, sie erneut zu lesen.",
  "codingWorkbench.activity.editRefusal.CONTENT_HASH_MISMATCH":
    "Die Datei hat sich seit dem Lesen geändert. Bitte Keiko, sie erneut zu lesen.",
  "codingWorkbench.activity.editRefusal.NO_ACTIVE_SESSION":
    "Für diesen Lauf ist keine Workbench verbunden. Öffne diese Aufgabe erneut und lass sie geöffnet.",
  "codingWorkbench.activity.editRefusal.NO_ACTIVE_BRIDGE":
    "Die Verbindung zur Workbench wurde getrennt. Öffne diese Aufgabe erneut und lass sie geöffnet.",
  "codingWorkbench.activity.editRefusal.INVALID_EDITS":
    "Die Änderung passte nicht zur Datei. Fordere einen neuen Vorschlag an.",
  "codingWorkbench.activity.editRefusal.OUT_OF_SCOPE":
    "Diese Aufgabe darf die Datei nicht ändern. Prüfe Ordner und Berechtigungen.",
  "codingWorkbench.activity.editRefusal.DECOMPOSE_PER_ROOT":
    "Die Änderung betrifft mehrere Ordner. Fordere für jeden Ordner eine eigene Änderung an.",
  "codingWorkbench.activity.editRefusal.PRECONDITION_REQUIRED":
    "Die Dateiversion fehlt. Bitte Keiko, die Datei zuerst zu lesen.",
  "codingWorkbench.activity.editRefusal.POLICY_DENIED":
    "Keiko hat diese Änderung blockiert. Prüfe die Berechtigungen der Aufgabe.",
  "codingWorkbench.activity.editRefusal.APPROVAL_REQUIRED":
    "Diese Änderung braucht deine Freigabe. Fordere einen neuen Vorschlag zur Prüfung an.",
  "codingWorkbench.activity.editRefusal.TIMED_OUT":
    "Der Editor hat nicht rechtzeitig geantwortet. Prüfe die Dateien, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.QUEUE_FULL":
    "Die Warteschlange ist voll. Schließe zuerst die offenen Prüfungen ab.",
  "codingWorkbench.activity.editRefusal.CANCELLED": `Die Änderung wurde abgebrochen. Prüfe die Dateien, bevor du fortfährst. ${FOLDER_CLEANUP}`,
  "codingWorkbench.activity.editRefusal.PROVIDER_UNAVAILABLE":
    "Der Editor ist nicht verfügbar. Öffne diese Aufgabe erneut und prüfe die Dateien.",
  "codingWorkbench.activity.editRefusal.UNSUPPORTED_OPERATION":
    "Der Editor kann dies nicht ändern. Prüfe den Auftrag.",
  "codingWorkbench.activity.editRefusal.LIMIT_EXCEEDED":
    "Die Änderung war zu groß. Bitte um kleinere Änderungen.",
  "codingWorkbench.activity.editRefusal.DUPLICATE_ACTION":
    "Diese Änderung wurde bereits angefordert. Prüfe das frühere Ergebnis.",
  "codingWorkbench.activity.editRefusal.MUTATION_IN_FLIGHT":
    "Eine andere Änderung steht noch aus. Warte auf ihr Ergebnis.",
  "codingWorkbench.activity.editRefusal.RESPONSE_TOO_LARGE":
    "Die Antwort des Editors war zu groß. Prüfe die Dateien, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.TRANSPORT_FAILURE":
    "Die Verbindung zum Editor ist fehlgeschlagen. Prüfe die Dateien, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.REDIRECT_BLOCKED":
    "Keiko hat eine Umleitung des Editors blockiert. Prüfe die Dateien, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.EDIT_SESSION_LOOKUP_FAILED":
    "Keiko konnte die Editorsitzung nicht prüfen. Keine Änderung wurde gesendet. Öffne diese Aufgabe erneut.",
  "codingWorkbench.activity.editRefusal.EDIT_TRANSPORT_ERROR":
    "Keiko konnte den Editor nicht erreichen. Prüfe die Dateien, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.EDIT_PREPARE_FAILED":
    "Die Änderung konnte nicht vorbereitet werden. Prüfe den Vorschlag.",
  "codingWorkbench.activity.editRefusal.WORKSPACE_ACCESS_LOST":
    "Keiko hat den Zugriff auf den Arbeitsordner verloren. Verbinde ihn erneut.",
  "codingWorkbench.activity.editRefusal.EDIT_ROLLBACK_INCOMPLETE":
    "Einige Dateien konnten nicht wiederhergestellt werden. Prüfe den Arbeitsbereich, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.EDIT_IDENTITY_MISMATCH":
    "Die Änderung passt nicht zum Lauf oder zur Sitzung. Öffne diese Aufgabe erneut.",
  "codingWorkbench.activity.editRefusal.EDIT_LEASE_REFUSED":
    "Die Schreibfreigabe fehlte. Prüfe die Berechtigungen der Aufgabe.",
  "codingWorkbench.activity.editRefusal.EDIT_WORKSPACE_UNAVAILABLE":
    "Der Arbeitsordner ist nicht verfügbar. Verbinde ihn erneut.",
  "codingWorkbench.activity.editRefusal.EDIT_OUTSIDE_WORKSPACE":
    "Die Datei liegt außerhalb des Arbeitsbereichs. Prüfe den gewählten Ordner.",
  "codingWorkbench.activity.editRefusal.EDIT_REVIEW_REQUIRED":
    "Die Änderung braucht deine Freigabe und liegt noch nicht zur Prüfung vor. Fordere einen neuen Vorschlag an.",
  "codingWorkbench.activity.editRefusal.EDIT_WRITE_BUSY":
    "Eine andere Änderung wird noch gespeichert. Warte, bis sie fertig ist.",
  "codingWorkbench.activity.editRefusal.EDIT_VALIDATION_FAILED":
    "Die letzte Prüfung hat die Änderung abgelehnt. Prüfe die aktuellen Dateien.",
  "codingWorkbench.activity.editOpenFile":
    "Keiko hat keine Datei geändert. Die Datei ist in einem anderen Programm geöffnet. Schließe sie dort vor einem neuen Versuch.",
  "codingWorkbench.activity.retained.inFolder":
    "Einige Dateien konnten nicht wiederhergestellt werden. Keiko hat deine ursprüngliche Datei als {name} im Ordner {folder} behalten. Übernimm daraus, was fehlt, bevor du sie löschst. Auch andere Dateien mit dem Namen „.keiko-remove…“ können Originale sein.",
  "codingWorkbench.activity.retained.inProject":
    "Einige Dateien konnten nicht wiederhergestellt werden. Keiko hat deine ursprüngliche Datei als {name} in diesem Projekt behalten. Übernimm daraus, was fehlt, bevor du sie löschst. Auch andere Dateien mit dem Namen „.keiko-remove…“ können Originale sein.",
  "codingWorkbench.activity.leftover.edit": "Keiko hat keine Datei geändert.",
  "codingWorkbench.activity.leftover.read": "Keiko hat die Datei nicht gelesen.",
  "codingWorkbench.activity.leftover.inFolder":
    "Eine frühere Änderung hat die temporäre Datei {name} im Ordner {folder} hinterlassen, und Keiko kann sie noch nicht entfernen.",
  "codingWorkbench.activity.leftover.inProject":
    "Eine frühere Änderung hat die temporäre Datei {name} in diesem Projekt hinterlassen, und Keiko kann sie noch nicht entfernen.",
  "codingWorkbench.activity.leftover.next":
    "Schließe andere Programme, die ihren Ordner verwenden, und bitte Keiko dann um einen neuen Versuch. Kommt die Meldung wieder, speichere eine Kopie der temporären Datei an einem anderen Ort und lösche dann die temporäre Datei.",
  "codingWorkbench.activity.editOpenFileRestored":
    "Keiko hat die Dateien wiederhergestellt. Die Datei ist in einem anderen Programm geöffnet. Schließe sie dort vor einem neuen Versuch.",
  "codingWorkbench.activity.editRefusal.EDIT_WRITE_NOT_APPLIED":
    "Keiko hat keine Datei geändert. Prüfe den Ordnerzugriff und ob eine andere App eine Datei sperrt.",
  "codingWorkbench.activity.editRefusal.EDIT_LEASE_ROLLED_BACK":
    "Die Schreibfreigabe endete. Keiko hat die Dateien wiederhergestellt. Prüfe den Zugriff.",
  "codingWorkbench.activity.editRefusal.EDIT_CANCELLED_ROLLED_BACK": `Änderung abgebrochen. Keiko hat die Dateien wiederhergestellt. Prüfe die Dateien. ${FOLDER_CLEANUP}`,
  "codingWorkbench.activity.editRefusal.EDIT_WRITE_ROLLED_BACK":
    "Das Schreiben ist fehlgeschlagen. Keiko hat die Dateien wiederhergestellt. Prüfe sie, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.EDIT_COMMIT_FAILED":
    "Keiko konnte die Änderungen nicht gemeinsam speichern. Prüfe die Dateien.",
  "codingWorkbench.activity.editRefusal.EDIT_RESULT_UNAVAILABLE":
    "Es ist unklar, ob die Änderung angewendet wurde. Prüfe die Dateien.",
  "codingWorkbench.activity.editRefusal.EDIT_REVIEW_FAILED":
    "Die Prüfung ist ohne klares Ergebnis fehlgeschlagen. Prüfe die Dateien.",
  "codingWorkbench.activity.editPrepare.workspace-access-lost":
    "Keiko hat den Zugriff auf den Arbeitsordner verloren. Verbinde ihn erneut.",
  "codingWorkbench.activity.editPrepare.cancelled":
    "Die Vorbereitung wurde abgebrochen. Prüfe die Aufgabe, bevor du fortfährst.",
  "codingWorkbench.activity.editPrepare.guard-denied":
    "Dieser Lauf darf keine Dateien mehr ändern. Prüfe seine Berechtigungen.",
  "codingWorkbench.activity.editPrepare.changeset-invalid":
    "Die vorgeschlagenen Änderungen waren ungültig. Fordere einen neuen Vorschlag an.",
  "codingWorkbench.activity.editPrepare.binding-unavailable":
    "Keiko konnte die Änderung diesem Lauf und Arbeitsbereich nicht zuordnen. Öffne diese Aufgabe erneut.",
  "codingWorkbench.activity.editPrepare.editor-context-unavailable":
    "Keiko konnte die Änderung diesem Lauf und Arbeitsbereich nicht zuordnen. Öffne diese Aufgabe erneut.",
  "codingWorkbench.activity.editPrepare.lease-unavailable":
    "Keiko erhielt keine Schreibfreigabe. Prüfe die Berechtigungen der Aufgabe.",
  "codingWorkbench.activity.editPrepare.replacement-read-failed":
    "Keiko konnte die Datei nicht lesen. Prüfe die Datei und ihre Berechtigungen.",
  "codingWorkbench.activity.editRead.unsupported-platform":
    "Der Dateizugriff wird auf diesem System nicht unterstützt. Prüfe die Datei manuell.",
  "codingWorkbench.activity.editRead.workspace-unavailable":
    "Der Arbeitsordner ist nicht verfügbar. Verbinde ihn erneut.",
  "codingWorkbench.activity.editRead.artifact-unverified":
    "Keiko konnte das Leseprogramm nicht überprüfen. Prüfe die Installation.",
  "codingWorkbench.activity.editRead.busy":
    "Das Leseprogramm war ausgelastet. Warte, bis der Lesevorgang abgeschlossen ist.",
  "codingWorkbench.activity.editRead.cancelled":
    "Das Lesen wurde abgebrochen. Prüfe die Aufgabe, bevor du fortfährst.",
  "codingWorkbench.activity.editRead.timeout":
    "Das Lesen dauerte zu lange. Prüfe, ob die Datei erreichbar ist.",
  "codingWorkbench.activity.editRead.process-failed":
    "Das Leseprogramm wurde unerwartet beendet. Prüfe die Installation.",
  "codingWorkbench.activity.editRead.protocol-invalid":
    "Das Leseprogramm lieferte eine ungültige Antwort. Prüfe die Installation.",
  "codingWorkbench.activity.editRead.denied":
    "Der Lesezugriff auf die Datei wurde verweigert. Prüfe ihre Berechtigungen.",
  "codingWorkbench.activity.editRead.not-found":
    "Die Datei wurde nicht gefunden. Prüfe den gewählten Ordner und den Dateinamen.",
  "codingWorkbench.activity.editRead.not-text":
    "Die Datei enthält keinen gültigen UTF-8-Text. Prüfe die Zeichenkodierung.",
  "codingWorkbench.activity.editRead.too-large":
    "Die Datei überschreitet das Leselimit. Prüfe sie manuell.",
  "codingWorkbench.activity.editRead.unstable":
    "Die Datei hat sich beim Lesen geändert. Warte, bis sie gespeichert ist.",
  "codingWorkbench.activity.editRead.exception":
    "Ein Lesefehler hat die Änderung unterbrochen. Prüfe die Datei manuell.",
  "codingWorkbench.activity.editRead.postflight-refused":
    "Die Prüfung nach dem Lesen ist fehlgeschlagen. Prüfe die Datei und ihre Berechtigungen.",
  "codingWorkbench.activity.editRead.preflight-refused":
    "Die Prüfung vor dem Lesen ist fehlgeschlagen. Prüfe die Datei und ihre Berechtigungen.",
  "codingWorkbench.activity.editRead.response-too-large":
    "Das Leseprogramm lieferte zu viele Daten. Prüfe die Datei manuell.",
  "codingWorkbench.activity.editRefusal.EDIT_MUTATION_FAILED":
    "Die Änderung ist fehlgeschlagen. Prüfe die Dateien, bevor du fortfährst.",
  "codingWorkbench.activity.editRefusal.ci-observation-required":
    "Diese Änderung erfordert das aktuelle CI-Ergebnis. Prüfe zuerst dieses Ergebnis.",
  "codingWorkbench.activity.affectedFile": "Betroffene Datei: {path}",
  "codingWorkbench.activity.failureOrigin.keiko-refused": "Keiko hat blockiert",
  "codingWorkbench.activity.failureOrigin.approval-declined": "Von dir abgelehnt",
  "codingWorkbench.activity.failureOrigin.approval-expired": "Nicht rechtzeitig entschieden",
  "codingWorkbench.activity.failure.not-run": "Keiko hat diesen Schritt nicht ausgeführt.",
  "codingWorkbench.activity.failureOrigin.command-failed": "Befehl fehlgeschlagen",
  "codingWorkbench.activity.failureOrigin.tool-error": "Werkzeug-Fehler",
  "codingWorkbench.activity.failureOrigin.timed-out": "Zeitüberschreitung",
  "codingWorkbench.activity.failureOrigin.invalid-arguments": "Ungültige Argumente",
  "codingWorkbench.activity.failureOrigin.cancelled": "Abgebrochen",
  "codingWorkbench.activity.failure.command-failed":
    "Der Befehl wurde nicht erfolgreich abgeschlossen (beendet mit Code {code}).",
  "codingWorkbench.activity.failure.command-failed-unknown":
    "Der Befehl wurde nicht erfolgreich abgeschlossen.",
  "codingWorkbench.activity.failure.tool-error":
    "Das Werkzeug konnte diesen Schritt nicht ausführen.",
  "codingWorkbench.activity.failure.keiko-refused": "Keiko hat diesen Schritt nicht zugelassen.",
  "codingWorkbench.activity.failure.timed-out": "Der Befehl hat sein Zeitlimit überschritten.",
  "codingWorkbench.activity.failure.invalid-arguments":
    "Die Argumente des Aufrufs waren nicht lesbar, das Werkzeug lief nicht.",
  "codingWorkbench.activity.failure.cancelled": "Dieser Schritt wurde abgebrochen.",
  "codingWorkbench.activity.failure.agentRetries":
    "Keiko sieht dieses Ergebnis und kann darauf aufbauen.",
  "codingWorkbench.activity.refusalCause.approval-declined": "Du hast ihn abgelehnt.",
  "codingWorkbench.activity.refusalCause.approval-expired": "Niemand hat rechtzeitig entschieden.",
  "codingWorkbench.runStatus.failedCommands": "{count} Befehle fehlgeschlagen",
  "codingWorkbench.runStatus.failedCommands.one": "1 Befehl fehlgeschlagen",
  "codingWorkbench.stream.jumpToLatest": "Zum Neuesten",
  "codingWorkbench.stream.jumpToLatestNew": "{count} neue Schritte · Zum Neuesten",
  "codingWorkbench.stream.jumpToLatestNew.one": "1 neuer Schritt · Zum Neuesten",
  "codingWorkbench.activity.firstStep.waiting": "Warte auf den ersten Schritt des Modells…",
  "codingWorkbench.activity.firstStep.slow": "Läuft noch — das Modell antwortet langsam.",
  "codingWorkbench.activity.failedTimes": "In diesem Lauf {count}-mal fehlgeschlagen",
  "codingWorkbench.activity.took": "Dauer {duration}",
  "codingWorkbench.activity.commandRow.exit": "Exit {code}",
  "codingWorkbench.activity.commandRow.lines": "{count} Zeilen",
  "codingWorkbench.activity.commandRow.lines.one": "1 Zeile",
  "codingWorkbench.activity.commandRow.loading": "Befehl wird geladen …",
  "codingWorkbench.activity.commandRow.unavailable":
    "Befehl und Ausgabe dieses Aufrufs sind nicht mehr verfügbar.",
  "codingWorkbench.activity.commandRow.readFailed":
    "Befehl und Ausgabe konnten nicht geladen werden.",
  "codingWorkbench.activity.commandRow.retry": "Erneut laden",
  "codingWorkbench.activity.toolDetailReleased":
    "Die Werkzeugdetails wurden aus diesem Fenster entfernt.",
  "codingWorkbench.activity.stepRow.unavailable":
    "Die Details dieses Schritts sind nicht mehr verfügbar.",
  "codingWorkbench.activity.stepRow.readFailed":
    "Die Details dieses Schritts konnten nicht geladen werden.",
  "codingWorkbench.activity.commandRow.noOutput": "Keine Ausgabe",
  "codingWorkbench.activity.commandRow.error": "Fehlermeldung",
  "codingWorkbench.activity.commandRow.modelSaw": "Modell erhielt {kept} von {total} Zeilen",
  "codingWorkbench.activity.commandRow.modelSawStart": "Modell erhielt nur den Anfang",
  "codingWorkbench.activity.prompt": "Auftrag",
  "codingWorkbench.activity.input": "Eingabe",
  "codingWorkbench.activity.agentMessage": "Meldung an Keiko",
  "codingWorkbench.activity.subagentReport": "Bericht",
  "codingWorkbench.activity.output": "Ausgabe",
  "codingWorkbench.activity.changeStat": "Zeilen hinzugefügt: {added}, entfernt: {removed}",
  "codingWorkbench.activity.diffRegion": "Diff dieser Dateiänderung",
  "codingWorkbench.activity.hiddenLines": "{count} Zeilen ausgeblendet",
  "codingWorkbench.activity.hiddenLines.one": "1 Zeile ausgeblendet",
  "codingWorkbench.activity.linesShortened": "Lange Zeilen wurden gekürzt.",
  "codingWorkbench.activity.textShortened": "Der Text wurde gekürzt.",
  "codingWorkbench.activity.detailOmitted": "Die Details dieses Aufrufs sind nicht mehr verfügbar.",
  "codingWorkbench.activity.outputShortened.hint":
    "Das Modell hat nur den Anfang dieses Ergebnisses gesehen; der Rest blieb außerhalb seines Kontexts.",
  "codingWorkbench.activity.outputShortened.hintLines":
    "Das Modell hat die ersten {kept} von {total} Zeilen dieses Ergebnisses gesehen; der Rest blieb außerhalb seines Kontexts.",
  "codingWorkbench.activity.verification.passed": "Die Prüfung ist bestanden.",
  "codingWorkbench.activity.verification.failed-check": "Die Prüfung ist fehlgeschlagen.",
  "codingWorkbench.activity.git.prepared":
    "Hier vorbereitet; es ist keine weitere Entscheidung nötig.",
  "codingWorkbench.activity.git.waiting-for-approval":
    "Wartet auf eine Entscheidung, bevor dieser Schritt ausgeführt wird.",
  "codingWorkbench.activity.git.verification-failed":
    "Nicht committet: Die Verifizierung der vorgemerkten Änderung ist fehlgeschlagen. Behebe die fehlgeschlagene Prüfung, verifiziere erneut und committe dann.",
  "codingWorkbench.activity.git.verification-missing":
    "Nicht committet: Noch keine bestandene Verifizierung deckt die vorgemerkte Änderung ab. Verifiziere die vorgemerkte Änderung und committe dann.",
  "codingWorkbench.activity.git.not-staged":
    "Nicht committet: Ein Teil der Änderung ist noch nicht vorgemerkt. Merke die ganze Änderung vor, verifiziere die vorgemerkte Änderung und committe dann.",
  "codingWorkbench.activity.git.unsaved-changes":
    "Nicht committet: Im Editor geöffnete Dateien enthalten ungespeicherte Änderungen. Speichere sie, verifiziere die vorgemerkte Änderung und committe dann.",
  "codingWorkbench.activity.git.blocked":
    "Nicht durchgeführt: Die Richtlinien- oder Berechtigungsprüfung von Keiko hat diesen Schritt abgelehnt.",
  "codingWorkbench.activity.git.commit-protected-branch":
    "Nicht durchgeführt: Dieser Lauf arbeitet auf einem geschützten Branch wie main oder dev, und Keiko committet dort nicht. Nutze einen Aufgaben-Branch.",
  "codingWorkbench.activity.git.branch-invalid-name":
    "Nicht durchgeführt: Dies ist kein Branch-Name, den Keiko anlegt. Verwende Buchstaben, Ziffern, '-', '_', '.' und '/'.",
  "codingWorkbench.activity.git.branch-protected-name":
    "Nicht durchgeführt: Keiko legt keinen Aufgaben-Branch mit geschütztem Namen wie main oder dev an.",
  "codingWorkbench.activity.git.branch-exists":
    "Nicht durchgeführt: Ein Branch mit diesem Namen existiert bereits. Keiko verschiebt, setzt zurück oder löscht keinen bestehenden Branch.",
  "codingWorkbench.activity.git.branch-not-on-base":
    "Nicht durchgeführt: Dieser Lauf arbeitet bereits auf einem Aufgaben-Branch. Keiko legt einen Aufgaben-Branch nur vom Basis-Branch aus an.",
  "codingWorkbench.activity.git.branch-not-local-checkout":
    "Nicht durchgeführt: Keiko legt einen Aufgaben-Branch nur in einem lokalen Checkout an, und dieser Arbeitsbereich ist keiner.",
  "codingWorkbench.activity.git.branch-executable-filters":
    "Nicht durchgeführt: Dieser Checkout hat ausführbare Git-Filter, daher wechselt Keiko seinen Branch nicht.",
  "codingWorkbench.activity.git.branch-preflight":
    "Nicht durchgeführt: Git meldet einen Repository-Zustand, der den Branch blockiert, zum Beispiel einen laufenden Merge.",
  "codingWorkbench.activity.git.verified-commit-required":
    "Keiko hat für diesen Lauf keinen geprüften Commit. Öffne Git, um deinen eigenen Commit zu veröffentlichen.",
  "codingWorkbench.activity.git.remote-required":
    "Diesem Repository fehlt das Remote „origin“. Prüfe die Remotes in Git.",
  "codingWorkbench.activity.git.github-origin-required":
    "Das Remote „origin“ muss auf ein Repository bei GitHub oder auf einem verbundenen GitHub-Server zeigen.",
  "codingWorkbench.activity.git.github-connection-required":
    "Keiko braucht eine GitHub-Verbindung für dieses Repository.",
  "codingWorkbench.activity.git.changed":
    "Nicht durchgeführt: Die Änderung oder das Repository hat sich verändert, nachdem dieser Schritt vorgeschlagen wurde.",
  "codingWorkbench.activity.git.not-done":
    "Nicht durchgeführt: Der Schritt ist fehlgeschlagen oder sein Ergebnis ist unklar.",
  "codingWorkbench.event.detailOutcome": "Ergebnis: {outcome}.",
  "codingWorkbench.event.detailUntrustedContent":
    "Nicht vertrauenswürdiger Inhalt: Die abgerufene Seite wurde als Daten isoliert, nicht als Anweisungen.",
  "codingWorkbench.outcomeLabel.accepted": "Angenommen",
  "codingWorkbench.outcomeLabel.denied": "Abgelehnt",
  "codingWorkbench.outcomeLabel.unavailable": "Nicht verfügbar",
  "codingWorkbench.outcomeLabel.limit-reached": "Limit erreicht",
  "codingWorkbench.outcomeLabel.stopped": "Angehalten",
  "codingWorkbench.research.chipLabel": "Internet · Nur Recherche",
  "codingWorkbench.research.facts": "Fakten zur Recherche-Berechtigung",
  "codingWorkbench.research.scope": "Geltungsbereich",
  "codingWorkbench.research.scopeValue": "Nur öffentliche Recherche",
  "codingWorkbench.research.domains": "Erlaubte Domains",
  "codingWorkbench.research.expiry": "Läuft ab",
  "codingWorkbench.research.revoke": "Widerrufen",
  "codingWorkbench.research.revoking": "Wird widerrufen…",
  "codingWorkbench.research.revokeLabel":
    "Internet-Recherche-Berechtigung für diesen Lauf und seine Unteragenten widerrufen",
  "codingWorkbench.skills.summary": "Freigegebene Skills ({count})",
  "codingWorkbench.skills.ready": "Bereit",
  "codingWorkbench.skills.category.repositoryAnalysis": "Repository-Analyse",
  "codingWorkbench.skills.category.publicResearch": "Öffentliche Recherche",
  "codingWorkbench.skills.category.documentationLookup": "Dokumentationssuche",
  "codingWorkbench.skills.reason.disabled": "Deaktiviert",
  "codingWorkbench.skills.reason.incompatible": "Nicht kompatibel",
  "codingWorkbench.skills.reason.handlerUnavailable": "Kein Handler",
  "codingWorkbench.skills.reason.authorityDenied": "Berechtigung verweigert",
  "codingWorkbench.skills.unavailable": "Die freigegebenen Skills konnten nicht gelesen werden.",
  "codingWorkbench.skills.retry": "Erneut versuchen",
  "codingWorkbench.skills.reason.budgetExhausted": "Budget erschöpft",
  "codingWorkbench.mcp.summary": "MCP-Server ({count})",
  "codingWorkbench.mcp.selectionHelp":
    "Die nächste Aufgabe nutzt nur die hier eingeschalteten Server.",
  "codingWorkbench.memories.summary": "Genutzte Erinnerungen ({count})",
  "codingWorkbench.memories.help":
    "Dieser Lauf hat diese Erinnerungen aus MemoriaViva genutzt. Ändern oder vergessen kannst du sie in MemoriaViva.",
  "codingWorkbench.memories.summaryPartial": "Genutzte Erinnerungen ({count}+)",
  "codingWorkbench.memories.partial": "{count} bestätigt. Die Liste ist vielleicht unvollständig.",
  "codingWorkbench.memories.unavailable":
    "Keiko kann nicht feststellen, ob dieser Lauf Erinnerungen genutzt hat.",
  "codingWorkbench.memories.unlisted":
    "Dieser Lauf hat vielleicht Erinnerungen genutzt, die diese Liste nicht zeigen kann.",
  "codingWorkbench.memories.noneListed":
    "Keine Erinnerung, die dieser Lauf genutzt hat, ist jetzt aufgeführt.",
  "codingWorkbench.memories.summaryChecking": "Genutzte Erinnerungen",
  "codingWorkbench.memories.checking": "Keiko prüft, welche Erinnerungen dieser Lauf genutzt hat …",
  "codingWorkbench.memories.unpaired":
    "Kopple diese Browser-Sitzung, um die Erinnerungen wieder zu sehen.",
  "codingWorkbench.memories.withdrawn":
    "Eine Erinnerung, die dieser Lauf genutzt hat, wird nicht mehr aufgeführt. Sie wurde vergessen oder geändert, oder Memory wurde ausgeschaltet.",
  "codingWorkbench.memories.viaStart": "Zum Start",
  "codingWorkbench.memories.viaRecall": "Während des Laufs abgefragt",
  "codingWorkbench.mcp.status.connected": "Verbunden",
  "codingWorkbench.mcp.status.needsAuthorization": "Autorisierung erforderlich",
  "codingWorkbench.mcp.status.failed": "Nicht verbunden",
  "codingWorkbench.mcp.status.disabled": "Deaktiviert",
  "codingWorkbench.mcp.status.pending": "Verbindet",
  "codingWorkbench.mcp.authorize": "Autorisieren",
  "codingWorkbench.mcp.authorizeLabel": "MCP-Server {server} autorisieren",
  "codingWorkbench.mcp.openAuthorization": "Autorisierungsseite öffnen",
  "codingWorkbench.mcp.authorizing": "Warte auf die Autorisierung im Browser …",
  "codingWorkbench.mcp.cancel": "Abbrechen",
  "codingWorkbench.mcp.authorized": "Autorisiert. Der Server verbindet sich jetzt.",
  "codingWorkbench.mcp.authorizationFailed":
    "Die Autorisierung wurde nicht abgeschlossen. Versuche es erneut.",
  "codingWorkbench.mcp.authorizationExpired":
    "Die Autorisierung ist abgelaufen. Versuche es erneut.",
  "codingWorkbench.mcp.refused.urlRefused":
    "Keiko hat eine Autorisierungsseite zurückgehalten, die nicht zum erwarteten Aussteller gehört.",
  "codingWorkbench.mcp.refused.unavailable":
    "Der Server kann gerade nicht autorisiert werden. Versuche es gleich erneut.",
  "codingWorkbench.mcp.refused.connected": "Der Server ist bereits verbunden.",
  "codingWorkbench.mcp.refused.notOauth": "Dieser Server autorisiert nicht über OAuth.",
  "codingWorkbench.mcp.refused.failed": "Die Autorisierung konnte nicht gestartet werden.",
  "codingWorkbench.mcp.unavailable": "Die MCP-Server konnten nicht gelesen werden.",
  "codingWorkbench.mcp.retry": "Erneut versuchen",
  "codingWorkbench.announcement.researchActive": "Internet-Recherche-Berechtigung aktiv.",
  "codingWorkbench.alert.actionFailedCode":
    "Die angeforderte Runtime-Aktion ist fehlgeschlagen ({code}). Prüfe den Live-Zustand und versuche es erneut.",
  "codingWorkbench.alert.startRefusedModelUnavailable":
    "Das gewählte Modell ist für einen Coding-Lauf gerade nicht zugelassen ({code}). Führe unter Einstellungen → Modelle die Bereitschaftsprüfung dafür aus oder wähle ein Modell, das die Prüfung heute bestanden hat, und starte erneut.",
  "codingWorkbench.alert.startRefusedModelWindow":
    "Das Kontextfenster des gewählten Modells ist für einen Coding-Lauf zu klein (mindestens 32.000 Tokens; {code}). Keiko konnte 32.000 Tokens dafür nicht bestätigen. Wähle ein größeres Modell oder lass das Gateway max_input_tokens für dieses Modell angeben und starte dann erneut.",
  "codingWorkbench.alert.startRefusedModelVerificationPending":
    "Keiko prüft das Kontextfenster des gewählten Modells gerade beim Gateway ({code}). Bei einem ausgelasteten Gateway kann das einige Minuten dauern; starte erneut, sobald die Prüfung abgeschlossen ist.",
  "codingWorkbench.alert.startFailedTaskHistory":
    "Keiko konnte diese Aufgabe nicht speichern, deshalb endete der Lauf, bevor er begann, und nichts wurde geändert ({code}). Deine Nachricht steht noch im Eingabefeld: Starte erneut. Tritt das wieder auf, erstelle einen Fehlerbericht und gib ihn an deinen Support weiter.",
  "codingWorkbench.alert.startEndedModelChanged":
    "Das Modell hat gewechselt, während es geprüft wurde, deshalb wurde kein Lauf gestartet ({code}). Wähle das gewünschte Modell und starte erneut.",
  "codingWorkbench.alert.startRefusedWorkspaceLocation":
    "Unter Windows führt Keiko keine Coding-Aufgabe in einem ganzen Laufwerk, deinem Benutzerordner selbst oder einem Ordner mit Keikos eigenen Daten aus, weil die Aufgabe sonst alles darunter lesen könnte ({code}). Wähle einen Projektordner darin oder „Neuer lokaler Worktree“ und starte erneut.",
  "codingWorkbench.alert.startHeldUnprotected":
    "Ohne Windows-Sandbox braucht Keiko vor dem Start deine Antwort ({code}). Starte erneut und wähle.",
  "codingWorkbench.alert.startRefusedWorkspaceVolume":
    "Keiko legt seine Worktrees auf einem anderen Laufwerk als Windows ab, auf dem die Windows-Sandbox keine Coding-Aufgabe ausführen kann ({code}). Ein Betreiber muss KEIKO_STATE_DIR auf einen Ordner in deinem Benutzerordner auf dem Windows-Laufwerk, meist C:, setzen und Keiko neu starten. Vorhandene Daten werden dabei nicht verschoben.",
  "codingWorkbench.alert.startRefusedWorkspaceUnqualified":
    "Das gebundene Repository konnte für einen Coding-Lauf nicht qualifiziert werden ({code}). Wähle das Repository erneut über „Browse…“, damit sein echter Pfad gebunden wird, und starte erneut.",
  "codingWorkbench.alert.startRefusedSelectionMismatch":
    "Das Repository, das du siehst, ist nicht das, das Keiko für diesen Start geöffnet hatte, deshalb wurde nichts gestartet und nichts geändert ({code}). Keiko versucht jetzt, das angezeigte Repository zu öffnen. Prüfe seinen Namen und drücke erneut auf Start, sobald es geöffnet ist.",
  "codingWorkbench.alert.startRefusedKnowledgePodUnavailable":
    "Es wurde nichts gestartet ({code}). Ein ausgewählter Knowledge Pod ist nicht mehr verfügbar. Aktualisiere ihn im Pods-Menü oder entferne ihn aus dieser Aufgabe und starte dann erneut.",
  "codingWorkbench.alert.startRefusedJiraPodUnavailable":
    "Es wurde nichts gestartet ({code}). Der gewählte Jira Pod ist nicht bereit oder nicht mehr verfügbar. Prüfe ihn im Pods-Menü oder entferne ihn aus dieser Aufgabe und starte dann erneut.",
  "codingWorkbench.alert.startRefusedGitHubPodUnavailable":
    "Es wurde nichts gestartet ({code}). Der gewählte GitHub Pod ist nicht bereit oder nicht mehr verfügbar. Prüfe ihn im Pods-Menü oder entferne ihn aus dieser Aufgabe und starte dann erneut.",
  "codingWorkbench.alert.startRefusedPodRuntime":
    "Es wurde nichts gestartet ({code}). Diese Coding-Runtime kann keine Pods verwenden. Schalte die Pods für diese Aufgabe aus und starte dann erneut.",
  "codingWorkbench.alert.startRefusedRetryWidened":
    "Nichts wurde gestartet ({code}). Dieser erneute Versuch verlangt einen weiteren Zugriffsmodus, als dem unterbrochenen Lauf zuletzt erlaubt war. Wiederhole ihn in diesem oder einem engeren Modus, oder starte eine neue Aufgabe.",
  "codingWorkbench.alert.startRefusedRetryPredecessorUnreadable":
    "Nichts wurde gestartet ({code}). Keiko kann nicht mehr lesen, womit der unterbrochene Lauf gestartet wurde, deshalb lässt er sich nicht erneut versuchen. Starte stattdessen eine neue Aufgabe.",
  "codingWorkbench.alert.startRefusedRetryBindingUnavailable":
    "Es wurde nichts gestartet ({code}). Ein Pod oder MCP-Server, mit dem dieser Lauf gestartet wurde, ist nicht mehr so verfügbar wie damals. Stelle ihn wieder her (Pods unter Knowledge Pods, MCP-Server in den Einstellungen) und versuche es erneut, oder starte eine neue Aufgabe, um andere zu wählen.",
  "codingWorkbench.alert.startRefusedRetryBindingChanged":
    "Es wurde nichts gestartet ({code}). Ein Pod oder MCP-Server, mit dem dieser Lauf gestartet wurde, hat sich geändert oder ist so nicht mehr nutzbar, deshalb lässt sich dieser Lauf nicht erneut versuchen. Starte eine neue Aufgabe, um neu zu wählen.",
  "codingWorkbench.alert.startRefusedMcpRuntime":
    "Es wurde nichts gestartet ({code}). Diese Coding-Laufzeit kann keine konfigurierten MCP-Server verwenden. Starte erneut ohne ausgewählte MCP-Server.",
  "codingWorkbench.alert.startRefusedMcpServerUnavailable":
    "Es wurde nichts gestartet ({code}). Ein für diese Aufgabe ausgewählter MCP-Server ist nicht mehr so verfügbar, wie er gewählt wurde: Er wurde in den Einstellungen ausgeschaltet, entfernt oder geändert. Öffne Connectors, entferne ihn oder wähle ihn erneut und starte dann noch einmal.",
  "codingWorkbench.alert.startRefusedMcpServerNameReserved":
    "Es wurde nichts gestartet ({code}). Ein für diese Aufgabe ausgewählter MCP-Server trägt einen Namen, den Keiko für eigene Werkzeuge nutzt (keiko-memory, keiko-knowledge, keiko-github). Benenne diesen Server in den Einstellungen um und starte dann erneut.",
  "codingWorkbench.alert.startRefusedExpectedWorkspaceMissing":
    "Dieses Fenster ist veraltet und hat nicht mitgeteilt, welches Repository es zeigt, deshalb wurde nichts gestartet und nichts geändert ({code}). Lade dieses Fenster neu und drücke dann erneut auf Start.",
  "codingWorkbench.alert.startRefusedBranchChanged":
    "Der Branch dieses Repositorys wurde außerhalb von Keiko auf {branch} gewechselt, nachdem das Fenster ihn zuletzt gelesen hatte, deshalb wurde nichts gestartet und nichts geändert ({code}). Keiko hat den Checkout erneut gelesen und zeigt jetzt {branch}. Prüfe den Branch und drücke erneut auf Start.",
  "codingWorkbench.alert.startRefusedActiveRun":
    "Prüfe den aktuellen Lauf und versuche es erneut ({code}).",
  "codingWorkbench.hold.runtime-slot-held":
    "Keiko kann das Aufräumen nach dem letzten Lauf noch nicht bestätigen. Versuche es später erneut ({code}).",
  "codingWorkbench.hold.action-finishing":
    "Die vorige Aufgabe ist beendet, aber eine ihrer Aktionen läuft in diesem Ordner noch aus. Der Ordner wird von selbst frei. Versuche es gleich noch einmal oder wähle einen anderen Branch oder Worktree ({code}).",
  "codingWorkbench.hold.run-executing":
    "Ein Coding-Lauf ist noch aktiv. Warte, bis er endet, oder halte ihn an ({code}).",
  "codingWorkbench.hold.run-starting": "Ein Coding-Lauf startet. Warte auf seinen Status ({code}).",
  "codingWorkbench.hold.undo-open":
    "In diesem Ordner ist ein Vorgang offen. Öffne die frühere Aufgabe. Mach die Änderungen vollständig rückgängig oder stelle sie wieder her. Du kannst auch den Hinweis schließen ({code}).",
  "codingWorkbench.hold.task-held-elsewhere":
    "Diese Aufgabe wird anderweitig verwendet. Versuche es später erneut ({code}).",
  "codingWorkbench.hold.checkout-switching":
    "Warte, bis der Checkout-Wechsel abgeschlossen ist, und versuche es erneut ({code}).",
  "codingWorkbench.alert.startRefusedIssueContext":
    "Keiko konnte das Issue, an das diese Aufgabe gebunden ist, nicht lesen ({code}). Prüfe, ob du noch im Issue-Tracker angemeldet bist und das Issue noch existiert, und starte dann erneut.",
  "codingWorkbench.alert.startRefusedDrift":
    "Das, was du freigegeben hast, passt nicht mehr zu Aufgabe, Ordner, Branch oder Limits, wie sie jetzt sind ({code}). Prüfe die Aufgabe und drücke erneut auf Start, damit sie neu freigegeben wird.",
  "codingWorkbench.alert.startRefusedGitUnavailable":
    "Git hat Keikos Prüfung dieses Repositorys nicht beantwortet, deshalb wurde keine Aufgabe gestartet ({code}). Prüfe, ob „git status“ in diesem Repository in einem Terminal auf diesem Computer funktioniert, und starte dann erneut. Wenn ja, erstelle einen Fehlerbericht und gib ihn an deinen Support weiter.",
  "codingWorkbench.alert.startRefusedAuthorityExpired":
    "Deine Freigabe für diese Aufgabe ist abgelaufen ({code}). Drücke erneut auf Start, um sie neu freizugeben.",
  "codingWorkbench.alert.startRefusedAuthorityReplayed":
    "Diese Freigabe wurde schon für einen anderen Start verwendet und gilt nicht zweimal ({code}). Drücke erneut auf Start, um sie neu freizugeben.",
  "codingWorkbench.alert.startRefusedAuthorityBudget":
    "Die Aufgabe verlangt mehr, als die freigegebenen Limits erlauben ({code}). Mache die Aufgabe kleiner oder wähle einen anderen Modus und starte dann erneut.",
  "codingWorkbench.alert.startRefusedApprovalActivation":
    "Keiko konnte deine Freigabe nicht aktivieren ({code}). Drücke erneut auf Start. Passiert es wieder, erstelle einen Fehlerbericht und gib ihn an deinen Support weiter.",
  "codingWorkbench.alert.startRefusedReplayCap":
    "Für diesen Lauf wurden zu viele wiederholte Anfragen gesendet ({code}). Warte einen Moment und starte die Aufgabe dann erneut.",
  "codingWorkbench.alert.startRefusedEditsBlocked": `${EDITS_BLOCKED} ({code})`,
  "codingWorkbench.alert.actionFailedSupportId": "Support-ID: {correlationId}.",
  "codingWorkbench.alert.authenticationRefreshFailed":
    "Authentifizierung konnte nicht aktualisiert werden.",
  "codingWorkbench.alert.authenticationSetupRefreshFailed":
    "Authentifizierungseinrichtung konnte nicht aktualisiert werden.",
  "codingWorkbench.alert.modelSourceRefreshFailed":
    "Modellquelle konnte nicht aktualisiert werden.",
  "codingWorkbench.alert.refreshModels": "Modelle aktualisieren",
  "codingWorkbench.alert.runtimeRefreshFailed": "Runtime konnte nicht aktualisiert werden.",
  "codingWorkbench.alert.runtimeUnqualified":
    "Auf dieser Installation kann kein Coding-Lauf gestartet werden. Prüfe die Startdiagnose im Aktivitätsprotokoll, bevor du die Installation änderst.",
  "codingWorkbench.alert.workspaceRefreshFailed":
    "Arbeitsbereich konnte nicht aktualisiert werden.",
  "codingWorkbench.alert.workspaceBindFailed":
    "Der Workspace konnte nicht gebunden werden. Prüfe Repository-Pfad und Zielbranch.",
  "codingWorkbench.alert.runRefreshFailed": "Lauf konnte nicht aktualisiert werden.",
  "codingWorkbench.alert.eventStreamRefreshFailed":
    "Ereignisstrom konnte nicht aktualisiert werden.",
  "codingWorkbench.status.eventStreamWaitingForConnection": "Warten auf eine freie Verbindung.",
  "codingWorkbench.status.eventStreamWaitingForConnectionElsewhere":
    "Warten auf eine freie Verbindung. Ein anderes Keiko-Fenster belegt Verbindungen.",
  "codingWorkbench.status.eventStreamReconnecting":
    "Die Live-Aktualisierung wurde unterbrochen. Verbindung zum Ereignisstrom wird wiederhergestellt…",
  "codingWorkbench.issue.resolving": "Verlinktes Issue wird gelesen…",
  "codingWorkbench.issue.error.multiple-issues":
    "Dieser Prompt nennt mehrere Issues. Wähle ein Haupt-Issue für diese Aufgabe und sende ihn erneut.",
  "codingWorkbench.issue.retry": "Erneut versuchen",
  "codingWorkbench.diff.commentOnLine.added": "Zeile {line} in {path} kommentieren",
  "codingWorkbench.diff.commentOnLine.removed": "Entfernte Zeile {line} in {path} kommentieren",
  "codingWorkbench.diff.lineReference.added": "{code}",
  "codingWorkbench.diff.lineReference.removed": "{code} (entfernte Zeile {line})",
  "codingWorkbench.diff.lineReference.toolAdded": "{code} (aus der Änderung eines Tool-Aufrufs)",
  "codingWorkbench.diff.lineReference.toolRemoved":
    "{code} (entfernte Zeile {line}, aus der Änderung eines Tool-Aufrufs)",
  "codingWorkbench.jiraIssue.hint":
    "Die Aufgabe nennt das Jira-Issue {key}. Mit dem Jira Pod „{pod}“ kann Keiko es lesen.",
  "codingWorkbench.jiraIssue.use": "Diesen Jira Pod verwenden",
  "codingWorkbench.issue.cancel": "Abbrechen",
  "codingWorkbench.issue.accepted": "Issue {issue} · Basis {baseRef}",
  "codingWorkbench.issue.error.invalid-reference":
    "Das ist keine GitHub-Issue-Referenz. Gib eine Issue-URL oder #Nummer aus diesem Repository ein; Pull-Request-URLs und andere Hosts werden abgelehnt.",
  "codingWorkbench.issue.error.repository-mismatch":
    "Das Issue gehört zu einem anderen Repository als dem unter diesem Pfad. Ändere den Repository-Pfad oder öffne den Git-Client, um zu diesem Repository zu wechseln oder es zu klonen. Keiko leitet niemals stillschweigend um.",
  "codingWorkbench.issue.error.auth-required":
    "Der GitHub-Issue-Zugriff ist für dieses Repository nicht aktiviert. Aktiviere ihn hier und starte die Vorschau erneut.",
  "codingWorkbench.issue.enableAccess": "GitHub-Issue-Zugriff aktivieren",
  "codingWorkbench.issue.error.issue-unavailable":
    "Das Issue konnte nicht gelesen werden. Es ist möglicherweise geschlossen, übertragen, gelöscht, ein Pull Request oder außerhalb des Zugriffs dieser Installation.",
  "codingWorkbench.issue.error.read-transient-failure":
    "GitHub war gerade nicht erreichbar (ein Rate-Limit oder ein vorübergehender Fehler). Das liegt nicht am Issue selbst — versuche es gleich noch einmal.",
  "codingWorkbench.issue.error.clone-failed":
    "Das Repository konnte nicht geklont werden. Es wurde kein Lauf gestartet und kein Ziel überschrieben. Prüfe den Git-Client und versuche es erneut.",
  "codingWorkbench.issue.error.authority-denied":
    "Die aktuelle Autorität erlaubt es nicht, einen Lauf an dieses Issue zu binden. Prüfe den Autonomiemodus und versuche es erneut.",
  "codingWorkbench.issue.error.cancelled":
    "Die Issue-Aufnahme wurde abgebrochen. Es wurde kein Lauf gestartet.",
  "codingWorkbench.issue.error.repository-not-connected":
    "Keiko hat unter diesem Pfad kein verbundenes GitHub-Repository gefunden. Liegt es auf dem GitHub-Server deiner Firma, prüfe in den Knowledge Pods, dass genau eine aktuelle Verbindung dorthin das Repository in einem GitHub Pod enthält, und sende deinen Auftrag erneut.",
  "codingWorkbench.issue.error.unknown-repository":
    "Öffne dieses Repository zuerst in der Workbench und lade dann die Vorschau des Issues.",
  "codingWorkbench.issue.error.unknown":
    "Die Issue-Vorschau ist fehlgeschlagen. Prüfe den Live-Zustand und versuche es erneut.",
  "codingWorkbench.issue.supportId": "Support-ID: {correlationId}.",
  "codingWorkbench.githubAccess.title": "GitHub-Issue-Zugriff",
  "codingWorkbench.githubAccess.description":
    "Erlaubt Keiko, die GitHub-Issues, Pull Requests und CI-Prüfungen dieses Repositorys zu lesen und Pull Requests dafür zu öffnen, über die GitHub-Verbindung in den Knowledge Pods. Die Einstellung gilt für diesen lokalen Checkout.",
  "codingWorkbench.githubAccess.toggle": "Lesen von GitHub-Issues für dieses Repository erlauben",
  "codingWorkbench.githubAccess.repositoryId": "Repository-ID",
  "codingWorkbench.githubAccess.noRepository":
    "Öffne ein Repository als Projekt, um seinen GitHub-Issue-Zugriff zu verwalten.",
  "codingWorkbench.githubAccess.loading": "GitHub-Issue-Zugriff wird geladen…",
  "codingWorkbench.githubAccess.enabled": "Aktiviert",
  "codingWorkbench.githubAccess.disabled": "Deaktiviert",
  "codingWorkbench.githubAccess.error.hydrate":
    "Der GitHub-Issue-Zugriff konnte nicht geladen werden. Das Lesen bleibt deaktiviert, bis er bestätigt ist.",
  "codingWorkbench.githubAccess.error.persist":
    "Der GitHub-Issue-Zugriff konnte nicht gespeichert werden. Die zuvor serverseitig bestätigte Einstellung bleibt aktiv.",
  "codingWorkbench.githubAccess.error.conflict":
    "Der GitHub-Issue-Zugriff wurde an anderer Stelle geändert. Der aktuelle Serverzustand wurde neu geladen; prüfe ihn und versuche es erneut.",
  "codingWorkbench.githubAccess.error.unknown-repository":
    "Dieser Pfad ist kein geöffnetes Projekt. Öffne das Repository als Projekt, bevor du seinen GitHub-Issue-Zugriff änderst.",
  "codingWorkbench.trust.restrictedNotice":
    "Um ihre Arbeit zu prüfen, muss Keiko die Build-Dateien dieses Repositorys ausführen (zum Beispiel pom.xml oder package.json). Erlaube das, sobald du diesem Repository vertraust.",
  "codingWorkbench.trust.runWaitingNotice":
    "Dieser Run wartet auf dich. Um seine Arbeit zu prüfen, muss Keiko die Build-Dateien dieses Repositorys ausführen (zum Beispiel pom.xml oder package.json). Erlaube das, sobald du diesem Repository vertraust; nur du kannst das entscheiden. Der Run läuft von selbst weiter, sobald du entschieden hast.",
  "codingWorkbench.trust.driftNotice":
    "Du vertraust diesem Repository bereits, aber diese Aufgabe hat die package.json in dessen oberstem Ordner geändert. Erlaube das, sobald du die Änderung angesehen hast; nur du kannst das entscheiden.",
  "codingWorkbench.trust.allow": "Build-Dateien dieses Repositorys vertrauen",
  "codingWorkbench.trust.allowing": "Wird freigegeben…",
  "codingWorkbench.revert.region": "Letzte Anfrage",
  "codingWorkbench.revert.summary":
    "Deine letzte Anfrage hat {count} Dateien geändert (+{additions} / -{deletions}).",
  "codingWorkbench.revert.summary.one":
    "Deine letzte Anfrage hat 1 Datei geändert (+{additions} / -{deletions}).",
  "codingWorkbench.revert.summary.index":
    "Deine letzte Anfrage hat die Vormerkung von {count} Dateien geändert; kein Dateiinhalt hat sich geändert.",
  "codingWorkbench.revert.summary.index.one":
    "Deine letzte Anfrage hat die Vormerkung von 1 Datei geändert; kein Dateiinhalt hat sich geändert.",
  "codingWorkbench.revert.summary.index.incomplete":
    "Deine letzte Anfrage hat Vorgemerktes geändert, aber Keiko konnte nicht jeden Pfad erfassen. Rückgängig machen lässt alles Vorgemerkte, wie es ist; prüfe danach das Git-Fenster.",
  "codingWorkbench.revert.staged":
    "{count} Dateien sind wieder auf dem Stand vor deiner letzten Anfrage.",
  "codingWorkbench.revert.staged.one":
    "1 Datei ist wieder auf dem Stand vor deiner letzten Anfrage.",
  "codingWorkbench.revert.staged.index":
    "Was deine letzte Anfrage vorgemerkt hat, ist wieder im früheren Zustand; kein Dateiinhalt hat sich geändert.",
  "codingWorkbench.revert.staged.index.partial":
    "Was deine letzte Anfrage vorgemerkt hat, ist für {count} Dateien wieder im früheren Zustand.",
  "codingWorkbench.revert.staged.index.partial.one":
    "Was deine letzte Anfrage vorgemerkt hat, ist für 1 Datei wieder im früheren Zustand.",
  "codingWorkbench.revert.staged.index.none":
    "Deine letzte Anfrage ist rückgängig gemacht, aber keine Vormerkung wurde zurückgenommen und kein Dateiinhalt hat sich geändert.",
  "codingWorkbench.revert.staged.live":
    "Stelle die Änderungen wieder her oder halte den Lauf an, um das Rückgängigmachen beizubehalten. Bis dahin startet in diesem Lauf keine neue Aufgabe.",
  "codingWorkbench.revert.staged.settled":
    "Bis zu deiner nächsten Anfrage kannst du die Änderungen wiederherstellen, höchstens 30 Minuten nach dem Lauf.",
  "codingWorkbench.revert.sessionOnly":
    "Wenn du Keiko schließt, kannst du diese Änderungen hier nicht mehr rückgängig machen oder wiederherstellen. Das gilt auch, wenn du eine Sicherung von .keiko einspielst.",
  "codingWorkbench.revert.staged.restoreUnavailable":
    "Das Rückgängigmachen ist vorgemerkt. Keiko konnte den für die Wiederherstellung nötigen Dateizustand nicht bestätigen.",
  "codingWorkbench.revert.staged.keepUndo":
    "Halte den Lauf an, um das Rückgängigmachen beizubehalten.",
  "codingWorkbench.revert.unavailable.windows": "Unter Windows gibt es kein Rückgängig.",
  "codingWorkbench.revert.unavailable.title": "Du kannst diese Änderungen nicht rückgängig machen",
  "codingWorkbench.revert.unavailable.state-path-too-long":
    "Der Pfad von Keikos Datenordner ist zu lang, um die früheren Dateiversionen zu speichern.",
  "codingWorkbench.revert.damaged.title": "Prüfe deine Dateien, bevor du fortfährst",
  "codingWorkbench.revert.unavailable.undo-record-damaged":
    "Die Aufzeichnung zum Rückgängigmachen oder Wiederherstellen ist beschädigt. Keiko kann nicht feststellen, welche Dateien geändert wurden. Prüfe sie in Git und schließe dann diesen Hinweis.",
  "codingWorkbench.revert.unavailable.turn-not-recorded":
    "Keiko konnte die Änderungen für diese Anfrage nicht aufzeichnen.",
  "codingWorkbench.revert.unavailable.keiko-restarted":
    "Nach dem Neustart von Keiko kannst du die letzte Anfrage nicht mehr rückgängig machen.",
  "codingWorkbench.revert.unavailable.run-stopped":
    "Der Lauf wurde angehalten. Du kannst die letzte Anfrage nicht mehr rückgängig machen.",
  "codingWorkbench.revert.undo": "Letzte Anfrage rückgängig machen",
  "codingWorkbench.revert.undo.short": "Rückgängig machen",
  "codingWorkbench.revert.undo.confirm":
    "{count} Dateien gehen auf den Stand vor deiner letzten Anfrage zurück.",
  "codingWorkbench.revert.undo.confirm.one":
    "1 Datei geht auf den Stand vor deiner letzten Anfrage zurück.",
  "codingWorkbench.revert.undo.confirm.index":
    "Was deine letzte Anfrage vorgemerkt hat, geht auf den früheren Zustand zurück.",
  "codingWorkbench.revert.undo.confirm.live":
    "Arbeitet Keiko noch, hält es zuerst an. Solange der Lauf offen bleibt, kannst du die Änderungen wiederherstellen.",
  "codingWorkbench.revert.undo.confirm.settled":
    "Bis zu deiner nächsten Anfrage kannst du die Änderungen wiederherstellen, höchstens 30 Minuten nach dem Lauf.",
  "codingWorkbench.revert.undo.confirm.stops": "Arbeitet Keiko noch, hält es zuerst an.",
  "codingWorkbench.revert.undo.selection": "Änderungen von Keiko rückgängig machen.",
  "codingWorkbench.revert.undo.unattributed":
    "Diese Dateien können auch deine Änderungen enthalten. Wähle jede Datei aus, die du zurücksetzen möchtest. Nicht ausgewählte und nicht aufgeführte Dateien bleiben wie sie sind. Wenn du eine Datei auswählst, lässt sich danach vielleicht nichts wiederherstellen.",
  "codingWorkbench.revert.undo.confirmAction": "Jetzt rückgängig machen",
  "codingWorkbench.revert.restore": "Änderungen wiederherstellen",
  "codingWorkbench.revert.restore.confirm":
    "Die Dateien erhalten wieder den Inhalt, den Keiko geschrieben hat. Hast du eine von ihnen seit dem Rückgängigmachen bearbeitet, wird nichts überschrieben und alles bleibt, wie es ist.",
  "codingWorkbench.revert.restore.confirmAction": "Jetzt wiederherstellen",
  "codingWorkbench.revert.cancel": "Abbrechen",
  "codingWorkbench.revert.refused.checkout-busy":
    "Ein anderer Git-Schritt läuft gerade in diesem Ordner, zum Beispiel dein Commit oder Push. Es wurde nichts geändert. Versuche es gleich noch einmal.",
  "codingWorkbench.revert.refused.files-changed":
    "Keiko hat keine Datei geändert, weil es nicht sicher weiß, ob seitdem eine davon geändert wurde, zum Beispiel durch dich, einen Befehl oder einen anderen Lauf. Sieh dir die Änderungen an und passe von Hand an, was du brauchst.",
  "codingWorkbench.revert.refused.index-changed":
    "Keiko hat keine Datei geändert: Der Git-Index wurde seitdem geändert. Sieh dir die Änderungen in Git an und passe von Hand an, was du brauchst.",
  "codingWorkbench.revert.refused.nothing-left":
    "Das Rückgängigmachen oder Wiederherstellen passt nicht mehr, weil sich der Stand inzwischen geändert hat. Keine Datei wurde verändert. Sieh nach, welche Aktion jetzt angeboten wird.",
  "codingWorkbench.revert.refused.not-possible":
    "Die Änderungen dieses Laufs kann Keiko nicht zurücknehmen. Keine Datei wurde verändert; nimm sie mit Git oder im Editor zurück.",
  "codingWorkbench.revert.refused.other":
    "Keiko konnte nichts rückgängig machen oder wiederherstellen, weil sich der Lauf inzwischen geändert hat. Keine Datei wurde verändert. Prüfe den aktuellen Stand und versuche es erneut.",
  "codingWorkbench.revert.busy": "Wird angewendet…",
  "codingWorkbench.revert.unsettled.sendRefused": "Senden ist gesperrt, bis das geklärt ist.",
  "codingWorkbench.revert.unsettled":
    "Das Rückgängigmachen ist nicht abgeschlossen: Die Dateien zeigen weder den Stand vor noch nach deiner letzten Anfrage, deshalb hält Keiko neue Nachrichten zurück. Stelle einen der beiden Stände wieder her und sende erneut, oder halte den Lauf an, um weiterzuarbeiten.",
  "codingWorkbench.revert.interrupted.undo.title": "Rückgängig nicht abgeschlossen",
  "codingWorkbench.revert.interrupted.restore.title": "Wiederherstellen nicht abgeschlossen",
  "codingWorkbench.revert.interrupted.undo.text":
    "Dieses Rückgängig blieb auf halbem Weg stehen. Dateien mit dem Stand vor deiner letzten Anfrage: {written} von {total}.",
  "codingWorkbench.revert.interrupted.restore.text":
    "Das Wiederherstellen blieb auf halbem Weg stehen. Dateien, die die Änderungen wieder haben: {written} von {total}.",
  "codingWorkbench.revert.interrupted.unclear":
    "Dateien mit keinem der beiden Stände: {count}. Diese Dateien können halb geschrieben oder seitdem geändert worden sein. Keiko lässt sie, wie sie sind; sieh sie dir in Git oder im Editor an.",
  "codingWorkbench.revert.interrupted.byHand":
    "Dateien, die Keiko nicht selbst schreiben kann: {count}. Hole sie mit Git oder im Editor zurück.",
  "codingWorkbench.revert.interrupted.close": "Schließen und nicht mehr zeigen",
  "codingWorkbench.revert.interrupted.undo.staged":
    "Was die Anfrage in Git vorgemerkt hat, ist vielleicht noch vorgemerkt. Sieh im Git-Fenster nach.",
  "codingWorkbench.revert.interrupted.restore.staged":
    "Was die Anfrage in Git vorgemerkt hatte, ist vielleicht nicht mehr vorgemerkt. Sieh im Git-Fenster nach.",
  "codingWorkbench.revert.interrupted.undo.filesDone.title": "Rückgängig fertig, Git prüfen",
  "codingWorkbench.revert.interrupted.restore.filesDone.title":
    "Wiederherstellen fertig, Git prüfen",
  "codingWorkbench.revert.interrupted.undo.filesDone.text":
    "Alle Dateien haben den Stand vor deiner letzten Anfrage.",
  "codingWorkbench.revert.interrupted.restore.filesDone.text":
    "Alle Dateien haben die Änderungen wieder.",
  "codingWorkbench.revert.interrupted.undo.finish": "Rückgängig abschließen",
  "codingWorkbench.revert.interrupted.restore.finish": "Wiederherstellen abschließen",
  "codingWorkbench.revert.interrupted.files": "Dateien zeigen",
  "codingWorkbench.revert.interrupted.files.outstanding": "Noch zu schreiben: {count}",
  "codingWorkbench.revert.interrupted.files.byHand": "Selbst zurückholen: {count}",
  "codingWorkbench.revert.interrupted.files.unclear": "Selbst prüfen: {count}",
  "codingWorkbench.revert.interrupted.files.written": "Schon geschrieben: {count}",
  "codingWorkbench.revert.index.restored":
    "Was sie vorgemerkt hat, ist wieder nicht vorgemerkt, wie zuvor.",
  "codingWorkbench.revert.index.partial":
    "Einige vorgemerkte Änderungen blieben bestehen. Ob sie von dir oder von Keiko stammen, ließ sich nicht unterscheiden. Prüfe das Git-Fenster, bevor du committest.",
  "codingWorkbench.revert.index.changed-after-turn":
    "Die vorgemerkten Änderungen blieben, wie sie sind, weil sich die Vormerkung nach der Anfrage geändert hat. Prüfe das Git-Fenster, bevor du committest: Dateien können noch vorgemerkt sein.",
  "codingWorkbench.revert.index.head-moved":
    "Die vorgemerkten Änderungen blieben, wie sie sind, weil seitdem ein Commit entstanden ist. Prüfe das Git-Fenster, bevor du pushst.",
  "codingWorkbench.revert.index.index-flags-changed":
    "Git-Einstellungen einer Datei (zum Beispiel skip-worktree) haben sich nach der Anfrage geändert, deshalb hat Keiko ihre Vormerkung nicht angefasst. Prüfe das Git-Fenster, bevor du committest.",
  "codingWorkbench.revert.index.unavailable":
    "Keiko konnte die Vormerkung nicht lesen oder ändern, Dateien können daher noch vorgemerkt sein. Prüfe das Git-Fenster, bevor du committest.",
  "codingWorkbench.inbox.region": "Nachrichten, die auf diese Aufgabe warten",
  "codingWorkbench.inbox.title": "Posteingang",
  "codingWorkbench.inbox.empty": "Für diese Aufgabe warten keine Nachrichten.",
  "codingWorkbench.inbox.loading": "Wartende Nachrichten werden gelesen…",
  "codingWorkbench.inbox.inactive":
    "Wartende Nachrichten sind während eines laufenden Schritts verfügbar.",
  "codingWorkbench.inbox.close": "Posteingang schließen",
  "codingWorkbench.inbox.summary": "{count} Nachrichten warten auf die laufende Aufgabe.",
  "codingWorkbench.inbox.summary.one": "1 Nachricht wartet auf die laufende Aufgabe.",
  "codingWorkbench.inbox.delivery.steer": "Jetzt senden",
  "codingWorkbench.inbox.delivery.steer.help":
    "Sie erreicht die laufende Aufgabe in ihrem nächsten Schritt.",
  "codingWorkbench.inbox.delivery.queue": "Eingereiht",
  "codingWorkbench.inbox.delivery.queue.help":
    "Sie wird nach der aktuellen Arbeit der laufenden Aufgabe zugestellt.",
  "codingWorkbench.inbox.emptyPreview": "Nachricht ohne Text",
  "codingWorkbench.inbox.sendNow": "Jetzt senden",
  "codingWorkbench.inbox.sendNow.item": "Jetzt senden: {text}",
  "codingWorkbench.inbox.cancel": "Abbrechen",
  "codingWorkbench.inbox.cancel.item": "Nachricht abbrechen: {text}",
  "codingWorkbench.inbox.busy": "Wird angewendet…",
  "codingWorkbench.inbox.error":
    "Die wartenden Nachrichten konnten nicht gelesen werden. Möglicherweise erreichen sie die laufende Aufgabe trotzdem noch.",
  "codingWorkbench.inbox.retry": "Erneut versuchen",
} satisfies CodingWorkbenchMessageCatalog;

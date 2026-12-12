import type { MessageCatalog } from "./i18n-messages.en";
export const DE_MESSAGES = {
  "chat.pendingCancellation.unconfirmed":
    "Der Abbruch konnte nicht bestätigt werden. Versuche erneut, die Antwort zu stoppen.",
  "chat.pendingObservation.unknown":
    "Der Status dieser Prüfung ist unbekannt. Lade die Seite neu, um ihn erneut zu prüfen.",
  "grounded.uncertainty.memoryKind": "Gedächtniskontext",
  "grounded.files.capabilityUnattached":
    "Dieses Modell liefert selbst keine verlässlichen Quellenangaben. Dieser Antwort wurden keine Quellenangaben angehängt.",
  "grounded.promptCounters.one":
    "{citations} Quellenangabe · {inPrompt} Dateien im Prompt · {ranking} nach Relevanz oder Budget ausgelassen · {eligibility} nicht zulässig",
  "grounded.promptCounters.other":
    "{citations} Quellenangaben · {inPrompt} Dateien im Prompt · {ranking} nach Relevanz oder Budget ausgelassen · {eligibility} nicht zulässig",
  "grounded.promptCounters.unrecorded": "nicht erfasst",
  "grounded.retrieval.semantic": "Semantische Suche wurde verwendet.",
  "grounded.retrieval.lexical": "Die Suche verwendete nur Textabgleiche.",
  "grounded.retrieval.reranker":
    "Die Relevanzverfeinerung war nicht verfügbar; die ursprüngliche Rangfolge wurde verwendet.",
  "grounded.retrieval.scopeApplied": "Der Ordnerkontext wurde einbezogen.",
  "grounded.retrieval.scopeOverflow": "Der Ordnerkontext überschritt die Kapazität der Anfrage.",
  "grounded.retrieval.scopeRefused":
    "Zusätzlicher Kontext aus dem gesamten Ordner wurde für diese Anfrage nicht verwendet.",
  "grounded.retrieval.scopeIncomplete": "Der Ordner konnte nicht vollständig untersucht werden.",
  "grounded.retrieval.lowConfidence": "Es wurde kein verlässlicher Belegtreffer gefunden.",
  "grounded.files.inspection": "Verbundene Belege prüfen",
  "grounded.files.inspect": "Dateien prüfen",
  "grounded.files.assembled": "Für diese Antwort zusammengestellte Dateien",
  "grounded.files.omitted": "Ausgelassene Dateien",
  "grounded.files.path": "Datei relativ zum Scope",
  "grounded.files.lines": "Zeilen",
  "grounded.files.bytes": "Bytes der Ausschnitte",
  "grounded.files.reason": "Grund",
  "grounded.files.scope": "Scope: {scope}",
  "grounded.files.root": "Verbundener Stammordner",
  "grounded.files.loading": "Belege werden geladen…",
  "grounded.files.failed":
    "Belege konnten nicht geladen werden. Zum erneuten Versuch den Abschnitt schließen und wieder öffnen.",
  "grounded.files.manifestBoundary":
    "Dies sind die vor der Prompt-Anpassung erfassten Dateien der Suche. Der Prompt-Zähler oben erfasst, wie viele Dateien das Modell tatsächlich erreichten.",
  "grounded.files.boundedDetail":
    "Das Manifest enthält eine begrenzte Liste der Auslassungen. Die Zusammenfassung zeigt die vollständig erfasste Anzahl.",
  "grounded.files.capability": "Dieses Modell zitiert nicht selbst; Keiko hängt Belege an.",
  "grounded.files.copy": "Kopieren",
  "grounded.files.copyPath": "Pfad kopieren: {path}",
  "grounded.files.copied": "Pfad kopiert.",
  "grounded.files.copyFailed": "Kopieren fehlgeschlagen. Den Pfad auswählen und manuell kopieren.",
  "grounded.uncertainty.warningReference": "Siehe den Zitierhinweis oben.",
  "grounded.uncertainty.memoryContext": "Die Antwort nutzte Gedächtniskontext ohne Quellenangabe.",
  "grounded.coverage.file":
    "Diese Antwort bezieht sich auf die verbundene Datei. Sie konnte nicht vollständig durchsucht werden (erfasste Ausschlüsse: {detail}).",
  "grounded.reference.cited": "Zitierter Beleg",
  "grounded.reference.readUncited": "Gelesen, nicht zitiert",
  "grounded.reference.unknown": "Lesestatus unbekannt",
  "grounded.reference.unread": "Nicht gelesen",
  "editor.taskWorkspaceAccess.checking": "Verbindung zum Aufgabenarbeitsbereich wird hergestellt…",
  "editor.taskWorkspaceAccess.checkingDescription":
    "Keiko prüft, ob dieser Browser auf den lokalen Arbeitsbereich zugreifen kann.",
  "editor.taskWorkspaceAccess.unpairedTitle": "Browsersitzung nicht gekoppelt",
  "editor.taskWorkspaceAccess.unpairedDescription":
    "Das ausgewählte Projekt ist verfügbar, aber dieser Browser hat keine Launcher-Berechtigung für private Task-Workspace-Inhalte. Starte Keiko über den Launcher neu.",
  "editor.taskWorkspaceAccess.title":
    "Der Aufgabenarbeitsbereich ist in diesem Browser nicht verfügbar",
  "editor.taskWorkspaceAccess.description":
    "Starte Keiko über das Startprogramm neu. Alternativ kannst du oben im Arbeitskontext einen Ordner oder ein Repository auswählen.",
  "editor.taskWorkspaceAccess.retry": "Erneut prüfen",
  "editor.multiRoot.label": "Mehrwurzel-Editor",
  "editor.multiRoot.switcher": "Editor-Arbeitsbereichswurzeln",
  "editor.multiRoot.error":
    "Die fokussierte Arbeitsbereichswurzel konnte nicht aktualisiert werden.",

  "app.skipToContent": "Zum Inhalt springen",
  "app.workspaceHeading": "Keiko-Arbeitsbereich",
  "workspace.zoomOut": "Herauszoomen",
  "workspace.zoomIn": "Hineinzoomen",
  "workspace.fitToWindows": "Arbeitsbereich an Fenster anpassen",
  "workspace.zoomReset": "{percent}% - zurücksetzen",
  "workspace.reset": "Zurücksetzen",
  "header.workspaceZoom": "Arbeitsbereich-Zoom",
  "header.tileAll": "Alle Fenster kacheln",
  "header.lockLayout": "Anordnung sperren",
  "header.unlockLayout": "Anordnung entsperren",
  "header.splitFront": "Vordere Fenster teilen",
  "header.cascade": "Fenster stapeln",
  "rail.primaryNavigation": "Primäre Arbeitsbereichsnavigation",
  "rail.newChat": "Neuer Chat",
  "rail.files": "Dateien",
  "rail.codingHistory": "Coding History",
  "window.type.codingHistory.title": "Coding History",
  "window.type.codingHistory.desc": "Coding-Aufgaben fortsetzen",
  "rail.chatHistory": "Chatverlauf",
  "rail.memoria": "MemoriaViva",
  "rail.quality": "Quality Intelligence",
  "rail.promptEnhancer": "Prompt Enhancer",
  "rail.coding": "Coding Workbench",
  "rail.localKnowledge": "Lokales Wissen",
  "rail.editor": "Editor",
  "editor.empty.opening": "Wird geöffnet…",
  "supportReport.globalFailure": "Keiko hat einen Fehler festgestellt.",
  "supportReport.readinessUnavailable": "Fehlerberichte können derzeit unvollständig sein.",
  "memory.readiness.withheld": "Memory nicht verfügbar",
  "memory.readiness.migrationFailed":
    "Memory ist bis zur Reparatur des lokalen Tresors nicht verfügbar. Chat bleibt verfügbar. Behebe die Ursache und starte Keiko neu.",
  "memory.readiness.unreadable":
    "Der gespeicherte Memory-Tresor konnte nicht geöffnet werden. Prüfe den verfügbaren Schlüssel und starte Keiko neu. Chat bleibt verfügbar.",
  "credentialCustody.exposed":
    "Der Schlüssel, der deine gespeicherten Zugangsdaten schützt, war für ein anderes Konto auf diesem Computer lesbar. Keiko hat ihn jetzt geschützt, die Zugangsdaten können aber gelesen worden sein. Ersetze sie: Erstelle ein neues Jira-Token und verbinde den Jira Pod neu, und ersetze den Gateway-Schlüssel unter Einstellungen > Modelle.",
  "credentialCustody.unattested":
    "Keiko konnte nicht prüfen, ob deine gespeicherten Zugangsdaten vor anderen Konten auf diesem Computer geschützt sind. Sie funktionieren weiter. Bitte deine Administration, Windows PowerShell für dein Konto zuzulassen, und starte Keiko danach neu.",
  "supportReport.create": "Fehlerbericht erstellen",
  "supportReport.creating": "Bericht wird erstellt…",
  "supportReport.download": "Bericht herunterladen",
  "supportReport.expired": "Der Download-Link ist abgelaufen. Bericht erneut erstellen.",
  "supportReport.regenerate": "Bericht erneut erstellen",
  "supportReport.limitedReady": "Eingeschränkter Bericht bereit (Serverdiagnosen fehlen).",
  "supportReport.saved": "Bericht bereit. Lade ihn herunter und sende ihn an den Support.",
  "supportReport.failed": "Bericht nicht verfügbar. Erneut versuchen.",
  "supportReport.sessionDenied": "Bericht in diesem Browser nicht verfügbar. Erneut erstellen.",
  "supportReport.serviceUnavailable":
    "Bericht nicht verfügbar. Prüfen, ob Keiko lokal läuft, dann erneut versuchen.",
  "supportReport.rateLimited": "Bitte eine Minute warten, dann diesen Bericht erneut erstellen.",
  "editor.projectRestricted": "Arbeitsbereichsskripte sind nicht verfügbar.",
  "git.error.moduleLoadFailed":
    "Git konnte nicht geladen werden. Lade Keiko neu und versuche es erneut.",
  "editor.runtime.loadFailed": "Datei konnte nicht geöffnet werden.",
  "editor.runtime.retry": "Erneut versuchen",

  "editor.command.openProblems": "Probleme öffnen",
  "editor.command.openFileHistory": "Dateiverlauf öffnen",
  "editor.command.runFileTests": "Tests für Datei ausführen",
  "editor.command.runTypecheck": "Typprüfung ausführen",
  "editor.command.runLint": "Lint-Prüfung ausführen",
  "editor.command.runBuild": "Build ausführen",
  "editor.command.cancelVerification": "Verifizierung abbrechen",
  "editor.command.trustWorkspaceScripts": "Arbeitsbereichsskripten vertrauen",
  "editor.command.revokeWorkspaceScriptTrust": "Vertrauen in Arbeitsbereichsskripte widerrufen",
  "settings.profiles.reset": "Auf Standard zurücksetzen",
  "settings.profiles.portabilityTitle": "Profilübertragung",
  "settings.profiles.portabilityDescription":
    "Exportiere ein serverseitig bereinigtes Profil oder prüfe jede Einstellung vor dem Import als neues Profil.",
  "settings.profiles.export": "Ausgewähltes Profil exportieren",
  "settings.profiles.importFile": "Profildatei importieren",
  "settings.profiles.switchAfterImport": "Nach Import wechseln",
  "settings.profiles.proposedName": "Neues Profil: {name}",
  "settings.profiles.setting": "Einstellung",
  "settings.profiles.disposition": "Änderung",
  "settings.profiles.value": "Wert oder Grund",
  "settings.profiles.disposition.add": "Hinzufügen",
  "settings.profiles.disposition.change": "Ändern",
  "settings.profiles.disposition.noOp": "Keine Änderung",
  "settings.profiles.disposition.rejected": "Abgelehnt",
  "settings.profiles.applyImport": "Import anwenden",
  "settings.profiles.exported": "Profil exportiert.",
  "settings.profiles.exportedRedacted":
    "Profil mit {count} entfernten unsicheren Werten exportiert.",
  "settings.profiles.imported": "Profil als neues Profil importiert.",
  "settings.profiles.fileTooLarge": "Die Profildatei überschreitet das Importlimit von 64 KiB.",
  "settings.profiles.invalid": "Der Profilimport konnte nicht validiert oder angewendet werden.",
  "settings.profiles.stale": "Profile wurden nach der Vorschau geändert. Prüfe die Datei erneut.",
  "boundRoot.pickerLabel": "{surface}-Root",
  "boundRoot.surface.problems": "Probleme",
  "boundRoot.surface.debug": "Debug",
  "boundRoot.surface.terminal": "Terminal",
  "boundRoot.surface.commands": "Befehle",
  "boundRoot.surface.runtime": "Laufzeit",
  "boundRoot.surface.governedGit": "Git",
  "boundRoot.surface.governedPullRequest": "Pull Request",
  "boundRoot.surface.governedMerge": "Merge",
  "boundRoot.surface.containerStatus": "Container",
  "boundRoot.denied.title": "Arbeitsbereichs-Root wählen",
  "boundRoot.denied.rootBindingRequired":
    "Dieses Fenster arbeitet auf genau einem Arbeitsbereichs-Root, und es wurde keiner gewählt. Der fokussierte Root wird nie automatisch verwendet — wähle oben einen Root, um fortzufahren.",
  "boundRoot.denied.placeholder": "Kein Root gewählt",
  "workspaceTrust.title": "Arbeitsbereichsvertrauen",
  "workspaceTrust.restrictedMode": "Eingeschränkter Modus",
  "workspaceTrust.trustedMode": "Vertrauenswürdiger Arbeitsbereich",
  "workspaceTrust.unavailable": "Arbeitsbereichsvertrauen nicht verfügbar",
  "workspaceTrust.manage": "Arbeitsbereichsvertrauen verwalten",
  "workspaceTrust.loading": "Serverseitigen Vertrauensstatus laden…",
  "workspaceTrust.retry": "Erneut versuchen",
  "workspaceTrust.loadFailed":
    "Das Arbeitsbereichsvertrauen konnte nicht sicher gelesen werden. Ausführungsfunktionen bleiben nicht verfügbar.",
  "workspaceTrust.updateFailed":
    "Der Server hat die Vertrauensänderung nicht bestätigt. Dieser Arbeitsbereich bleibt eingeschränkt.",
  "workspaceTrust.updateFailedTrusted":
    "Der Server hat die Vertrauensänderung nicht bestätigt. Dieser Arbeitsbereich bleibt vertrauenswürdig.",
  "workspaceTrust.errorCode": "Fehlercode: {code}",
  "workspaceTrust.supportId": "Support-ID: {correlationId}",
  "workspaceTrust.banner.editor":
    "Arbeitsbereichsskripte, Sprachserver und Agentenausführung bleiben für diese Wurzel nicht verfügbar.",
  "workspaceTrust.banner.commands":
    "Vom Repository definierte Befehle bleiben deaktiviert, bis dieser Wurzel vertraut wird.",
  "workspaceTrust.banner.languages":
    "Verwaltete Sprachserver bleiben deaktiviert, bis dieser Wurzel vertraut wird.",
  "workspaceTrust.reason.humanGrant":
    "Das Vertrauen wurde ausdrücklich für den aktuellen Arbeitsbereich erteilt.",
  "workspaceTrust.reason.derivedFromTrustedRoot": "Vom freigegebenen Repository abgeleitet.",
  "workspaceTrust.reason.humanRevocation":
    "Das Vertrauen wurde ausdrücklich für diesen Arbeitsbereich widerrufen.",
  "workspaceTrust.reason.identityChanged":
    "Das Vertrauen ist abgelaufen, weil sich die Arbeitsbereichsidentität geändert hat.",
  "workspaceTrust.reason.manifestChanged":
    "Das Vertrauen ist abgelaufen, weil sich das Arbeitsbereichsmanifest geändert hat.",
  "workspaceTrust.reason.trustBasisChanged":
    "Das Vertrauen ist abgelaufen, weil sich das Arbeitsbereichsmanifest geändert hat.",
  "workspaceTrust.reason.policy":
    "Die Bereitstellungsrichtlinie verlangt, dass dieser Arbeitsbereich eingeschränkt bleibt.",
  "workspaceTrust.reason.stateUnavailable":
    "Für diesen Arbeitsbereich ist keine aktuelle servervalidierte Vertrauensfreigabe verfügbar.",
  "workspaceTrust.dialog.grantTitle": "Diesem Arbeitsbereich vertrauen?",
  "workspaceTrust.dialog.grantBody":
    "Vertrauen erlaubt Arbeitsbereichsskripte, Sprachserver und Agentenausführung für diese Wurzel. Vom Repository definierter Code kann mit der von der Richtlinie erlaubten Berechtigung ausgeführt werden.",
  "workspaceTrust.dialog.revokeTitle": "Vertrauen für diesen Arbeitsbereich widerrufen?",
  "workspaceTrust.dialog.revokeBody":
    "Der Widerruf stoppt oder deaktiviert Arbeitsbereichsskripte, Sprachserver und Agentenausführung für diese Wurzel.",
  "workspaceTrust.dialog.cancel": "Abbrechen",
  "workspaceTrust.dialog.trust": "Arbeitsbereich vertrauen",
  "workspaceTrust.dialog.revoke": "Vertrauen widerrufen",
  "workspaceTrust.dialog.waiting": "Auf Server warten…",
  "workspaceTrust.action.trust": "Vertrauen",
  "workspaceTrust.action.revoke": "Widerrufen",
  "workspaceTrust.management.description":
    "Prüfen Sie jede registrierte Wurzel und treffen Sie eine ausdrückliche Vertrauensentscheidung. Vertrauensentscheidungen werden vom lokalen Server gespeichert und durchgesetzt.",
  "workspaceTrust.management.digestHelp":
    "Eine Freigabe ist an die aktuelle Arbeitsbereichsidentität und das Manifest gebunden. Keiko kehrt in den eingeschränkten Modus zurück, wenn sich eines davon ändert.",
  "workspaceTrust.management.empty": "Keine registrierten Arbeitsbereichswurzeln verfügbar.",
  "workspaceTrust.settings.description":
    "Prüfen oder widerrufen Sie das Ausführungsvertrauen registrierter Arbeitsbereichswurzeln.",
  "workspaceTrust.settings.open": "Arbeitsbereichsvertrauen öffnen",
  "rail.figma": "Figma-Snapshot",
  "rail.lightMode": "Heller Modus",
  "rail.darkMode": "Dunkler Modus",
  "rail.settings": "Einstellungen",
  "common.optional": "optional",
  "common.loading": "Lädt…",
  "workspace.restore.failed":
    "Dein Arbeitsbereich konnte nicht geöffnet werden. Prüfe, ob Keiko läuft, und versuche es erneut. Deine gespeicherten Fenster wurden nicht verändert.",
  "window.chunkStalled": "Dieses Fenster wurde nicht fertig geladen.",
  "common.cancel": "Abbrechen",
  "common.retry": "Erneut versuchen",
  "common.dismissError": "Fehler ausblenden",
  "common.status": "Status",
  "common.save": "Speichern",
  "common.saving": "Speichere…",
  "common.delete": "Löschen",
  "common.continue": "Weiter",
  "common.browse": "Durchsuchen",
  "common.working": "Wird ausgeführt…",
  "common.tryAgain": "Erneut versuchen",
  "common.dismiss": "Ausblenden",
  "common.on": "an",
  "common.off": "aus",
  "common.close": "Schließen",
  "common.advanced": "erweitert",
  "gatewaySetup.loading.title": "Modell-Gateway-Einrichtung wird vorbereitet",
  "gatewaySetup.loading.description":
    "Die lokalen Einrichtungsfelder werden geladen. Es wurde noch keine Anbieteranfrage gestartet.",
  "gatewaySetup.loading.error": "Die Einrichtungsfelder konnten nicht geladen werden.",
  "gatewaySetup.workflowEligibleModels": "Für Coding-Workflows freigegebene Modelle",
  "gatewaySetup.workflowEligibleModelsPlaceholder":
    "Ausdrücklich freigegebene Coding-Modellnamen einfügen, einen pro Zeile",
  "gatewaySetup.unusable.unsupported":
    " Nicht verwendet (vom Gateway deklarierter Modus): {models}.",
  "gatewaySetup.unusable.dropped":
    " Embedding-Prüfung fehlgeschlagen, nicht gespeichert: {models}.",
  "gatewaySetup.unusable.unverified":
    " Übernommen, aber als Embedding-Modell nicht verifiziert: {models}.",
  "gatewaySetup.unusable.unverifiedChat":
    " Übernommen, aber als Chat-Modell nicht verifiziert: {models}. Wähle eines in Chat oder im Coding Workbench, um es zu prüfen, oder verifiziere es unter Einstellungen > Modelle.",
  // Der Undo-Stapel der Shell zeichnet ausschließlich Panel-Umschaltungen auf — kein Verschieben,
  // Skalieren, Maximieren oder Schließen von Fenstern erreicht ihn.
  "shell.command.undo.target": "Rückgängig: {target}",
  "shell.command.undo.panelOnly": "Rückgängig (nur Panel-Änderungen)",
  "shell.command.redo.target": "Wiederherstellen: {target}",
  "shell.command.redo.panelOnly": "Wiederherstellen (nur Panel-Änderungen)",
  "workspace.selection.none": "Keine Arbeitsbereichsfenster ausgewählt",
  "workspace.binding.restoreVerificationFailed":
    "Der aktive Task-Workspace hat die erneute Verifizierung nicht bestanden. Binden Sie ihn neu, bevor Sie einen Coding-Lauf starten.",
  "workspace.binding.provisionFailed":
    "Der Task Workspace konnte nicht verifiziert und aktiviert werden. Prüfe das Repository und versuche es erneut.",
  "workspace.binding.repairOperatorRequired":
    "Diese Wiederherstellung braucht zuerst einen Operator. Prüfe den verwalteten Worktree und wiederhole dann die Reparatur.",
  "workspace.selection.one": "1 Arbeitsbereichsfenster ausgewählt",
  "workspace.selection.many": "{count} Arbeitsbereichsfenster ausgewählt",
  "workspace.clipboard.copied.one": "1 Fenster kopiert",
  "workspace.clipboard.copied.many": "{count} Fenster kopiert",
  "workspace.clipboard.cut.one": "1 Fenster ausgeschnitten",
  "workspace.clipboard.cut.many": "{count} Fenster ausgeschnitten",
  "workspace.clipboard.pasted.one": "1 Fenster eingefügt",
  "workspace.clipboard.pasted.many": "{count} Fenster eingefügt",
  "workspace.clipboard.skipped.one": "1 ausgewähltes Fenster übersprungen (nicht duplizierbar)",
  "workspace.clipboard.skipped.many":
    "{count} ausgewählte Fenster übersprungen (nicht duplizierbar)",
  "workspace.clipboard.overflow.one": "1 weiteres Fenster passte nicht in diese Kopie",
  "workspace.clipboard.overflow.many": "{count} weitere Fenster passten nicht in diese Kopie",
  "workspace.clipboard.noSelection": "Wählen Sie zuerst ein oder mehrere Fenster aus",
  "workspace.clipboard.nothingToPaste":
    "Nichts zum Einfügen — kopieren oder schneiden Sie zuerst Fenster aus",
  "workspace.clipboard.workspaceFull": "Der Arbeitsbereich hat keinen Platz für weitere Fenster",
  "workspace.clipboard.noneEligible":
    "Die ausgewählten Fenster können nicht dupliziert werden — Chat- und Einzelinstanz-Fenster sind ausgenommen",
  "workspace.window.selectedLabel": "{label} — ausgewählt",
  "workspace.surface": "Arbeitsbereich",
  "workspace.connectHint": "Klicke ein hervorgehobenes Fenster an - Esc bricht ab",
  "shell.error.title": "Keiko konnte den Arbeitsbereich nicht öffnen",
  "shell.error.body":
    "Der Desktop ist beim Rendern fehlgeschlagen, daher konnte nichts angezeigt werden. Deine Projekte, Chats und Dateien sind unverändert.",
  "shell.error.hint":
    "Meist liegt es an einer gespeicherten Tastenkürzel-Anpassung, die bei jedem Start erneut angewendet wird. Setze die gespeicherten Tastenkürzel zurück, um sie zu entfernen, oder lade neu, wenn der Fehler einmalig war.",
  "shell.error.resetShortcuts": "Gespeicherte Tastenkürzel zurücksetzen und neu laden",
  "shell.error.reload": "Keiko neu laden",
  "shell.error.resetFailed":
    "Die gespeicherten Tastenkürzel konnten nicht zurückgesetzt werden. Lade neu, um es erneut zu versuchen, oder bearbeite die gespeicherten Einstellungen außerhalb von Keiko.",
  "window.error.title": "Fenster konnte nicht geladen werden.",
  "window.error.body": "Bitte erneut versuchen.",
  "window.error.chunkTitle": "Ein Teil von Keiko konnte nicht geladen werden",
  "window.error.chunkBody":
    "Keiko wurde wahrscheinlich aktualisiert, während diese Seite offen war. Lade Keiko neu, um die aktuelle Version zu laden; deine Fenster werden danach wiederhergestellt.",
  "window.tooSmall.title": "Zu klein für {label}",
  "window.tooSmall.body": "Vergrößere das Fenster oder zoome den Inhalt heraus",
  "window.connectPort.title": "Mit einem anderen Fenster verbinden",
  "window.connectPort.aria": "{title} über die {edge}-Kante verbinden",
  "window.edge.top": "obere",
  "window.edge.right": "rechte",
  "window.edge.bottom": "untere",
  "window.edge.left": "linke",
  // Issue: German locale coverage. Window-type display copy lives HERE, not as literals in
  // WindowsRegistry.ts — the launcher grid, the New Window dialog, the workspace command list
  // and the window chrome all resolve it through `localizedWindowTitle`/`localizedWindowDesc`, so
  // one locale switch moves every surface instead of leaving an English name behind.
  "window.type.chat.title": "Chat",
  "window.type.chat.desc": "Mit Keiko sprechen",
  "window.type.chatHistory.title": "Chatverlauf",
  "window.type.chatHistory.desc": "Konversationen verwalten",
  "window.type.memoria.title": "MemoriaViva",
  "window.type.memoria.desc": "Kontrollierten Speicher prüfen",
  "window.type.files.title": "Dateien",
  "window.type.files.desc": "Ordner durchsuchen",
  "window.type.editor.title": "Editor",
  "window.type.editor.desc": "Ordner oder Datei öffnen",
  "window.type.browser.title": "Browser",
  "window.type.browser.desc": "URL öffnen",
  "window.type.terminal.title": "Terminal",
  "window.type.terminal.desc": "Befehle ausführen",
  "window.type.commands.title": "Aufgaben",
  "window.type.commands.desc": "Test-, Build- und Run-Aufgaben ausführen",
  "window.type.runtime.title": "Laufzeit",
  "window.type.runtime.desc": "Laufzeit, Git, Aufgaben und Audit",
  "window.type.coding.title": "Coding Workbench",
  "window.type.coding.desc": "Coding-Agenten steuern",
  "window.type.containerStatus.title": "Container",
  "window.type.containerStatus.desc": "Status und Diagnose der Container-Engine",
  "window.type.review.title": "Review",
  "window.type.review.desc": "Vorgeschlagenes Diff prüfen",
  "window.type.agents.title": "Agenten",
  "window.type.agents.desc": "Coding-Agent auswählen",
  "window.type.integ.title": "Connector-Verwaltung",
  "window.type.integ.desc": "Serververwaltete Connectoren, Bereiche, Sync und Freigaben verwalten",
  "window.type.settings.title": "Einstellungen",
  "window.type.settings.desc": "Voreinstellungen",
  "window.type.workspaceTrust.title": "Workspace Trust",
  "window.type.workspaceTrust.desc": "Restricted Mode pro Arbeitsbereich verwalten",
  "window.type.updates.title": "Updates",
  "window.type.updates.desc": "Verfügbare Updates prüfen",
  "window.type.project.title": "Projekt",
  "window.type.project.desc": "Projektbaum",
  "window.type.search.title": "Suche",
  "window.type.search.desc": "Arbeitsbereich durchsuchen",
  "window.type.plugins.title": "Plug-ins",
  "window.type.plugins.desc": "Plug-ins und Werkzeuge",
  "window.type.automations.title": "Automatisierungen",
  "window.type.automations.desc": "Workflow-Automatisierungen",
  "window.type.mobile.title": "Keiko Mobile",
  "window.type.mobile.desc": "Mobiler Begleiter",
  "mobile.previewNotice": "Vorschau — Kopplung noch nicht verdrahtet",
  "mobile.subtitle": "Mobiler Begleiter — noch nicht verfügbar.",

  "window.type.inspector.title": "Inspektor",
  "window.type.inspector.desc": "Arbeitsbereich inspizieren",
  "window.type.activity.title": "Aktivität",
  "window.type.activity.desc": "Aktivitätsverlauf",
  "activity.timeline.label": "Aktivitätsverlauf",
  "activity.empty.title": "Noch keine Aktivität.",
  "activity.empty.description":
    "Starte eine Coding-Aufgabe, um ihre Runtime-Ereignisse hier zu sehen.",
  "activity.actor.workspace": "Arbeitsbereich",
  "activity.event.unknown": "Runtime-Aktivität",
  "activity.event.runtimeStarted": "Runtime gestartet",
  "activity.event.runtimeStopped": "Runtime angehalten",
  "activity.event.runtimeHealth": "Runtime-Zustand geändert",
  "activity.event.taskSubmitted": "Aufgabe übermittelt",
  "activity.event.observationStreamed": "Runtime-Beobachtung empfangen",
  "activity.event.permissionRequested": "Freigabe angefordert",
  "activity.event.diffSummarized": "Diff-Zusammenfassung erfasst",
  "activity.event.verificationSummarized": "Verifizierungszusammenfassung erfasst",
  "activity.event.artifactProduced": "Auslieferungsartefakt erstellt",
  "activity.event.researchPerformed": "Kontrollierte Recherche abgeschlossen",
  "activity.event.skillInvoked": "Skill-Aufruf abgeschlossen",
  "activity.event.childRunStarted": "Untergeordneter Lauf gestartet",
  "activity.event.childRunCompleted": "Untergeordneter Lauf abgeschlossen",
  "activity.event.operatorDecision": "Deine Entscheidung nötig",
  "activity.event.operatorDecisionAccepted": "Deine Entscheidung wurde übernommen",
  "activity.event.operatorDecisionDenied": "Deine Entscheidung hat die Anfrage abgelehnt",
  "activity.event.operatorDecisionUnavailable": "Die Entscheidung konnte nicht getroffen werden",
  "activity.event.operatorDecisionExpired": "Das Entscheidungsfenster ist abgelaufen",
  "activity.event.operatorDecisionStopped": "Die Entscheidung endete mit dem Lauf",
  "activity.event.failureRedacted": "Runtime-Fehler erfasst",
  "activity.event.modelGatewayRetrying": "Modell-Gateway nicht erreichbar, neuer Versuch",
  "activity.event.modelGatewayRecovered": "Modell-Gateway antwortet wieder",
  "activity.event.modelGatewayRetryStopped": "Wiederholung beim Modell-Gateway beendet",
  "activity.kind.step": "Schritt",
  "activity.kind.approval": "Freigabe angefordert",
  "activity.kind.approved": "Freigegeben",
  "activity.kind.rejected": "Abgelehnt",
  "activity.kind.stopped": "Angehalten",
  "activity.kind.open": "Geöffnet",
  "activity.kind.run": "Lauf",
  "activity.kind.delivery": "Auslieferung",
  "window.type.notifications.title": "Benachrichtigungen",
  "window.type.notifications.desc": "Hinweise und Updates prüfen",
  "notifications.empty": "Noch keine Benachrichtigungen.",
  "notifications.previewNotice": "Vorschau — noch keine Benachrichtigungsquelle verdrahtet",
  "automations.status.preview": "Vorschau",
  "plugins.mcp.previewHeader": "Vorschau — kein Server verbunden",
  "plugins.mcp.rowStatusPreview": "Vorschau",
  "voiceDialog.interrupt.action": "Unterbrechen",
  "voiceDialog.interrupt.ariaLabel": "Assistenten unterbrechen",
  "voiceDialog.interrupt.unavailableHint": "Nur verfügbar, während der Assistent spricht",

  "window.type.resources.title": "Ressourcen",
  "window.type.resources.desc": "Geteilte Assets & Referenzen — bald verfügbar.",
  "window.type.connector.title": "Knowledge Pod",
  "window.type.connector.desc": "Knowledge-Pod-Quelle auswählen",
  "window.type.localKnowledge.title": "Lokales Wissen",
  "window.type.localKnowledge.desc": "Knowledge Pods verwalten",
  "window.type.problems.title": "Probleme",
  "window.type.problems.desc": "Diagnosen und fehlgeschlagene Verifizierungen",
  "window.type.debug.title": "Debug",
  "window.type.debug.desc": "Zustand der kontrollierten Debug-Sitzung",
  "window.type.quality.title": "Quality Intelligence",
  "window.type.quality.desc": "Testfälle entwerfen und prüfen",
  "window.type.promptEnhancer.title": "Prompt Enhancer",
  "window.type.promptEnhancer.desc":
    "Einen rohen Prompt in einen kontrollierten, prüfbaren Enhanced Prompt überführen",
  "window.type.qiRun.title": "QI-Lauf",
  "window.type.qiRun.desc": "Generierte Testfälle",
  "window.type.relationships.title": "Beziehungen",
  "window.type.relationships.desc": "Beziehungsgraph inspizieren",
  "window.type.figma.title": "Figma-Snapshot",
  "window.type.figma.desc": "Figma-Snapshots verwalten",
  "window.type.figmaView.title": "Figma-Ansicht",
  "window.type.figmaView.desc": "Eingegrenzte Figma-Screen-Ansicht prüfen",
  "window.type.figmaJson.title": "Figma-JSON",
  "window.type.figmaJson.desc": "Eingegrenztes Figma-Screen-IR-JSON prüfen",
  "window.type.figmaImage.title": "Figma-Bild",
  "window.type.figmaImage.desc": "Eingegrenztes Figma-Screen-Rendering prüfen",
  "window.type.pdfCitationPreview.title": "PDF-Vorschau",
  "window.type.pdfCitationPreview.desc": "Geprüfte PDF-Vorschau in Keiko lesen",
  "window.type.help.title": "Hilfe",
  "window.type.help.desc": "Anleitung zu einem Keiko-Fenster",
  "help.window.title": "Hilfe · {label}",
  "help.button.aria": "Hilfe zu {label}",
  "help.tooltip.eyebrow": "Hilfe · {label}",
  "help.tooltip.heading": "Was kann ich hier tun?",
  "help.tooltip.open": "Klick öffnet die ganze Anleitung",
  "help.guide.eyebrow": "Anleitung · {label}",
  "help.guide.contents": "Schritte dieser Anleitung",
  "help.guide.figure": "Abb. {number} · {caption}",
  "help.guide.noteLabel": "Gut zu wissen.",
  "help.guide.otherTopics": "Weitere Anleitungen",
  "help.guide.askChat": "Im Chat nachfragen",
  "help.guide.chooseTitle": "Anleitung wählen",
  "help.topic.chat.title": "Mit Keiko chatten",
  "help.topic.chat.summary":
    "Sprechen Sie mit einem Modell, auf Wunsch gestützt auf Ihre Knowledge Pods oder Dateien.",
  "help.topic.chat.point1": "Fragen stellen und Antworten erhalten",
  "help.topic.chat.point2": "Antworten auf Pods oder verbundene Dateien stützen",
  "help.topic.chat.point3": "Dokumente und Bilder anfügen",
  "help.topic.chat.lead":
    "Das Chat-Fenster ist ein Gespräch mit einem Modell, das Sie aktiviert haben. Keiko kann die Antwort auf Knowledge Pods oder ein verbundenes Dateien-Fenster stützen und zeigt, woher die Antwort stammt.",
  "help.topic.chat.step1.title": "Modell wählen",
  "help.topic.chat.step1.body":
    "Öffnen Sie im Eingabebereich die Modellauswahl (Modell wechseln) und wählen Sie eines Ihrer aktivierten Modelle. Ohne aktiviertes Modell verweist der Chat auf Einstellungen > Modelle.",
  "help.topic.chat.step1.caption": "Ein Chat mit dem Eingabebereich unten",
  "help.topic.chat.step2.title": "Quellen wählen",
  "help.topic.chat.step2.body":
    "Wählen Sie im Quellenmenü Nur Modell, Live-Dateikontext oder einen bereiten Knowledge Pod oder ein Pod Set. Live-Dateikontext steht bereit, sobald ein Dateien-Fenster mit dem Chat verbunden ist.",
  "help.topic.chat.step3.title": "Bei Bedarf Dateien anfügen",
  "help.topic.chat.step3.body":
    "Nutzen Sie Datei anfügen oder ziehen Sie Dateien in den Eingabebereich. Für Modelle, die ein Format nicht selbst lesen, liest Keiko den Text des Dokuments; Bilder brauchen ein Modell, das Bilder liest.",
  "help.topic.chat.step4.title": "Fragen und senden",
  "help.topic.chat.step4.body":
    "Geben Sie Ihre Frage in Frag Keiko… ein und senden Sie sie. Während die Antwort entsteht, können Sie sie mit Antwort abbrechen stoppen.",
  "help.topic.chat.step4.caption": "Der Eingabebereich mit Modellauswahl und Senden",
  "help.topic.chat.step5.title": "Mit der Antwort arbeiten",
  "help.topic.chat.step5.body":
    "Prüfen Sie die angegebenen Quellen, stellen Sie eine Rückfrage oder erzeugen Sie mit Antwort neu generieren eine neue Antwort.",
  "help.topic.chat.note":
    "Konnektoren wie MCP-Server oder Jira- und GitHub-Pods schalten Sie im Menü Konnektoren ein. Die Einstellung Zugriff legt fest, ob Keiko fragt, bevor ein Konnektor handelt. Ein ausgeschalteter Konnektor wird dem Modell nie angeboten.",
  "help.topic.files.title": "Dateien durchsuchen und öffnen",
  "help.topic.files.summary":
    "Durchsuchen Sie einen Ordner, sehen Sie Dateien an und öffnen Sie sie im Editor.",
  "help.topic.files.point1": "Beliebigen Ordner öffnen und durchsuchen",
  "help.topic.files.point2": "Dateien schreibgeschützt ansehen",
  "help.topic.files.point3": "Dateien anlegen, umbenennen und löschen",
  "help.topic.files.lead":
    "Das Dateien-Fenster zeigt den Baum eines Ordners auf Ihrem Computer. Sie sehen Dateien schreibgeschützt an, verwalten Dateien und Ordner und übergeben eine Datei an den Editor, wenn Sie sie ändern möchten.",
  "help.topic.files.step1.title": "Ordner öffnen",
  "help.topic.files.step1.body":
    "Geben Sie den Pfad des Ordners in das Pfadfeld ein und wählen Sie Öffnen. Der Baum des Ordners erscheint.",
  "help.topic.files.step1.caption": "Das Dateien-Fenster mit einem Ordnerbaum",
  "help.topic.files.step2.title": "Datei ansehen",
  "help.topic.files.step2.body":
    "Klappen Sie Ordner auf und klicken Sie auf eine Datei. Die Vorschau ist schreibgeschützt, beim Ansehen ändert sich nichts.",
  "help.topic.files.step3.title": "Im Editor bearbeiten",
  "help.topic.files.step3.body":
    "Wählen Sie Im Editor öffnen, um die Datei in einem Editor-Fenster zu ändern.",
  "help.topic.files.step4.title": "Dateien verwalten",
  "help.topic.files.step4.body":
    "Nutzen Sie in der Werkzeugleiste Neue Datei, Neuer Ordner und Ordner aktualisieren. Das Menü Dateiaktionen bietet Umbenennen, Duplizieren und Löschen; vor dem Löschen fragt Keiko nach.",
  "help.topic.files.step5.title": "Mit einem Chat verbinden",
  "help.topic.files.step5.body":
    "Verbinden Sie das Dateien-Fenster mit einem Chat-Fenster, damit der Chat Live-Dateikontext als Quelle nutzen kann.",
  "help.topic.files.note":
    "Geheime und erzeugte Pfade wie .env-Dateien, Schlüssel, node_modules oder .git werden nie angezeigt. Große Ordner zeigen zuerst die ersten Einträge, lange Dateien werden nur bis zu einer Größengrenze angezeigt.",
  "help.topic.chatHistory.title": "Chats finden und verwalten",
  "help.topic.chatHistory.summary":
    "Finden, öffnen, umbenennen, löschen und wiederherstellen Sie Ihre Chats.",
  "help.topic.chatHistory.point1": "Alle Chats durchsuchen",
  "help.topic.chatHistory.point2": "Einen Chat dort fortsetzen, wo Sie aufgehört haben",
  "help.topic.chatHistory.point3": "Chats löschen und wiederherstellen",
  "help.topic.chatHistory.lead":
    "Der Chatverlauf listet Ihre Gespräche. Sie finden einen Chat über Titel, Modell oder Branch, öffnen ihn wieder und halten die Liste übersichtlich.",
  "help.topic.chatHistory.step1.title": "Suchen",
  "help.topic.chatHistory.step1.body":
    "Geben Sie einen Begriff in Suchen ein. Die Liste vergleicht Titel, Modellname und Branch.",
  "help.topic.chatHistory.step1.caption": "Der Chatverlauf mit dem Suchfeld über der Liste",
  "help.topic.chatHistory.step2.title": "Reiter wählen",
  "help.topic.chatHistory.step2.body":
    "Aktiv zeigt Ihre aktuellen Chats, Gelöscht die entfernten. Jeder Reiter zeigt, wie viele Chats er enthält.",
  "help.topic.chatHistory.step3.title": "Chat öffnen",
  "help.topic.chatHistory.step3.body":
    "Klicken Sie auf einen Chat, um ihn in einem Chat-Fenster fortzusetzen. Neu beginnt einen neuen Chat.",
  "help.topic.chatHistory.step4.title": "Umbenennen",
  "help.topic.chatHistory.step4.body":
    "Wählen Sie Umbenennen, ändern Sie den Titel und bestätigen Sie mit Speichern oder der Eingabetaste. Esc bricht ab.",
  "help.topic.chatHistory.step5.title": "Löschen und wiederherstellen",
  "help.topic.chatHistory.step5.body":
    "Löschen verschiebt einen Chat in den Reiter Gelöscht. Markieren Sie mehrere Chats, um sie gemeinsam zu löschen. Im Reiter Gelöscht wählen Sie Wiederherstellen oder löschen den Chat endgültig.",
  "help.topic.chatHistory.note":
    "Löschen im Reiter Aktiv lässt sich rückgängig machen. Endgültiges Löschen im Reiter Gelöscht fragt vorher nach und entfernt den Chat mit seinen gespeicherten Nachrichten dauerhaft.",
  "help.topic.codingHistory.title": "Coding-Aufgaben fortsetzen",
  "help.topic.codingHistory.summary":
    "Finden Sie eine Coding-Aufgabe wieder, setzen Sie sie fort oder exportieren und importieren Sie sie.",
  "help.topic.codingHistory.point1": "Coding-Aufgaben durchsuchen",
  "help.topic.codingHistory.point2": "Eine Aufgabe in der Coding Workbench fortsetzen",
  "help.topic.codingHistory.point3": "Aufgaben exportieren und importieren",
  "help.topic.codingHistory.lead":
    "Die Coding History listet die Aufgaben, die Sie dem Coding-Agenten gegeben haben. Sie öffnen eine Aufgabe wieder, benennen sie um oder bringen sie als Export auf einen anderen Computer.",
  "help.topic.codingHistory.step1.title": "Suchen und filtern",
  "help.topic.codingHistory.step1.body":
    "Geben Sie einen Begriff in Coding-Aufgaben suchen ein; die Liste vergleicht Titel, Projektpfad und Branch. Aktiv und Abgeschlossen grenzen die Liste ein.",
  "help.topic.codingHistory.step1.caption": "Die Coding History mit Suchfeld und beiden Reitern",
  "help.topic.codingHistory.step2.title": "Aufgabe fortsetzen",
  "help.topic.codingHistory.step2.body":
    "Klicken Sie auf eine Aufgabe, um sie in der Coding Workbench zu öffnen. Neue Aufgabe beginnt eine neue.",
  "help.topic.codingHistory.step3.title": "Umbenennen",
  "help.topic.codingHistory.step3.body":
    "Wählen Sie Umbenennen und geben Sie der Aufgabe einen klaren Titel mit bis zu 100 Zeichen.",
  "help.topic.codingHistory.step4.title": "Exportieren",
  "help.topic.codingHistory.step4.body":
    "Als JSON exportieren oder Als Markdown exportieren speichert eine bereinigte Kopie auf Ihrem Computer. Es wird nichts hochgeladen.",
  "help.topic.codingHistory.step5.title": "Importieren",
  "help.topic.codingHistory.step5.body":
    "Aufgabe importieren liest einen Keiko-JSON-Export oder ein OpenCode-Transkript in den geöffneten Arbeitsbereich. Aktualisieren lädt die Liste neu.",
  "help.topic.codingHistory.note":
    "Ein Import bleibt auf Ihrem Computer und braucht einen geöffneten Arbeitsbereich. Keiko lehnt zu große, ungültige oder von einer neueren Keiko-Version erstellte Dateien ab und lässt bei langen Aufgaben unter Umständen ältere Nachrichten weg.",
  "help.topic.memoria.title": "Prüfen, was Keiko sich merkt",
  "help.topic.memoria.summary":
    "Sehen, prüfen und korrigieren Sie, was Keiko sich aus Ihren Gesprächen merkt.",
  "help.topic.memoria.point1": "Erinnerungen finden und filtern",
  "help.topic.memoria.point2": "Eine Erinnerung annehmen, korrigieren oder vergessen",
  "help.topic.memoria.point3": "Festlegen, wann Keiko vor dem Merken fragt",
  "help.topic.memoria.lead":
    "MemoriaViva ist Keikos kontrollierter Speicher. Er zeigt die Fakten und Vorlieben, die Keiko aus Ihren Gesprächen übernommen hat, und Sie entscheiden, was bleibt, was sich ändert und was vergessen wird.",
  "help.topic.memoria.step1.title": "Erinnerungen finden",
  "help.topic.memoria.step1.body":
    "Geben Sie einen Begriff in Erinnerungen suchen ein und grenzen Sie die Liste mit den Filtern Bereich, Typ, Status und Sensitivität ein.",
  "help.topic.memoria.step1.caption": "MemoriaViva mit den Filtern über den Erinnerungen",
  "help.topic.memoria.step2.title": "Erinnerung öffnen",
  "help.topic.memoria.step2.body":
    "Klicken Sie auf eine Erinnerung, um ihre Details zu sehen: Status, Konfidenz, Quelle und Sensitivität.",
  "help.topic.memoria.step3.title": "Über Vorschläge entscheiden",
  "help.topic.memoria.step3.body":
    "Eine Erinnerung mit dem Status Vorgeschlagen wartet auf Sie. Akzeptieren behält sie, Ablehnen verwirft sie.",
  "help.topic.memoria.step4.title": "Korrigieren und ordnen",
  "help.topic.memoria.step4.body":
    "Bearbeiten oder korrigieren Sie eine Erinnerung, heften Sie sie oben an oder archivieren Sie sie, wenn sie nicht mehr aktuell ist.",
  "help.topic.memoria.step5.title": "Vergessen oder löschen",
  "help.topic.memoria.step5.body":
    "Erinnerung vergessen nimmt sie aus dem Abruf und verhindert, dass sie wiederkommt. Datensatz löschen entfernt den Datensatz selbst. Beides fragt vorher nach.",
  "help.topic.memoria.step6.title": "Erinnerungsautonomie festlegen",
  "help.topic.memoria.step6.body":
    "Unter Erinnerungsautonomie wählen Sie, wie Erinnerungen behandelt werden, die auf Prüfung warten: Um Freigabe bitten, Überwachter Workspace oder Vollzugriff.",
  "help.topic.memoria.note":
    "Wenn Sie Keiko im Chat sagen, dass es sich etwas merken oder etwas vergessen soll, geschieht das in jedem Modus sofort. Routine-Erinnerungen werden sofort genutzt; Ihre Bereitstellung kann sie zur Prüfung zurückhalten oder den wählbaren Modus begrenzen.",
  "help.topic.quality.title": "Testfälle erzeugen und prüfen",
  "help.topic.quality.summary":
    "Erzeugen Sie Testfälle aus Anforderungen, Dateien oder Knowledge Pods und prüfen Sie sie.",
  "help.topic.quality.point1": "Testfälle aus einer Quelle erzeugen",
  "help.topic.quality.point2": "Jeden Testfall prüfen",
  "help.topic.quality.point3": "Die freigegebenen Testfälle exportieren",
  "help.topic.quality.lead":
    "Quality Intelligence macht aus Anforderungen, Dateien, Ordnern oder Knowledge Pods Testfälle. Jeder Lauf öffnet sich als QI-Lauf, in dem Sie die Testfälle prüfen und die freigegebenen exportieren.",
  "help.topic.quality.step1.title": "Quelle wählen",
  "help.topic.quality.step1.body":
    "Wählen Sie unter Neuer Lauf den Quellentyp: Anforderungen, Ordner, Datei, Knowledge Pod oder Knowledge Pod Set. Fügen Sie die Anforderungen ein oder wählen Sie den Pfad mit Durchsuchen.",
  "help.topic.quality.step1.caption": "Ein neuer Lauf mit eingefügten Anforderungen",
  "help.topic.quality.step2.title": "Optionen setzen",
  "help.topic.quality.step2.body":
    "Geben Sie der Quelle bei Bedarf ein Label und wählen Sie ein Policy-Profil und einen Seed für wiederholbare Ergebnisse.",
  "help.topic.quality.step3.title": "Erzeugen",
  "help.topic.quality.step3.body":
    "Wählen Sie Testfälle generieren. Während der Lauf arbeitet, bricht dieselbe Schaltfläche ihn ab; danach öffnet sich der QI-Lauf.",
  "help.topic.quality.step4.title": "Prüfen",
  "help.topic.quality.step4.body":
    "Tragen Sie einen Anzeigenamen für Audit-Notizen ein und geben Sie jeden Testfall frei, lehnen Sie ihn ab oder fordern Sie Änderungen an. Erneut öffnen hebt eine endgültige Entscheidung auf.",
  "help.topic.quality.step5.title": "Exportieren",
  "help.topic.quality.step5.body":
    "Wählen Sie unter Export ein Format und Herunterladen oder Vorschau. Nur freigegebene ist vorausgewählt.",
  "help.topic.quality.note":
    "Läufe werden nach einer Aufbewahrungsfrist automatisch gelöscht, und nur die neuesten bleiben erhalten; das legen Sie in der Aufbewahrungsrichtlinie für neue Läufe fest. Exporte nach Jira, qTest, Xray, Polarion oder Quality Center sind Vorschauen, bis ein Konnektor eingerichtet ist.",
  "help.topic.promptEnhancer.title": "Einen Prompt verbessern",
  "help.topic.promptEnhancer.summary":
    "Machen Sie aus einem rohen Prompt einen strukturierten Prompt mit Sicherheitsprüfung.",
  "help.topic.promptEnhancer.point1": "Einen rohen Prompt strukturieren",
  "help.topic.promptEnhancer.point2": "Klärungsfragen oder ausdrückliche Annahmen erhalten",
  "help.topic.promptEnhancer.point3": "Das Ergebnis kopieren",
  "help.topic.promptEnhancer.lead":
    "Der Prompt Enhancer macht aus einer groben Aufgabenbeschreibung einen strukturierten Prompt und prüft ihn, bevor Sie ihn verwenden. Er arbeitet ohne Modell; ein Modell kann das Ergebnis weiter verbessern.",
  "help.topic.promptEnhancer.step1.title": "Aufgabe beschreiben",
  "help.topic.promptEnhancer.step1.body": "Geben Sie Ihren rohen Prompt in Roher Prompt ein.",
  "help.topic.promptEnhancer.step1.caption": "Der Prompt Enhancer mit einem rohen Prompt",
  "help.topic.promptEnhancer.step2.title": "Art der Verbesserung wählen",
  "help.topic.promptEnhancer.step2.body":
    "Wählen Sie bei Bedarf ein Profil und legen Sie fest, ob fehlende Informationen zu Klärungsfragen oder zu ausdrücklichen Annahmen werden.",
  "help.topic.promptEnhancer.step3.title": "Bei Bedarf ein Modell wählen",
  "help.topic.promptEnhancer.step3.body":
    "Unter Verbesserungsmodell behalten Sie Nur deterministisch oder wählen ein Modell. Scheitert das Modell, nutzt Keiko das deterministische Ergebnis.",
  "help.topic.promptEnhancer.step4.title": "Verbessern und prüfen",
  "help.topic.promptEnhancer.step4.body":
    "Wählen Sie Prompt verbessern. Lesen Sie die Sicherheitsprüfung: Ein zur Prüfung markierter Prompt braucht eine menschliche Prüfung, ein abgelehnter Prompt darf nicht verwendet werden.",
  "help.topic.promptEnhancer.step5.title": "Ergebnis kopieren",
  "help.topic.promptEnhancer.step5.body":
    "Gerenderten Prompt kopieren legt das Ergebnis in die Zwischenablage. Leeren beginnt von vorn.",
  "help.topic.promptEnhancer.note":
    "In diesem Fenster wird nichts gespeichert; Leeren oder Schließen verwirft den Inhalt. Um den Prompt auf Dateien zu stützen, verbinden Sie ein Dateien-Fenster.",
  "help.topic.coding.title": "Mit der Coding Workbench arbeiten",
  "help.topic.coding.summary":
    "Geben Sie einem Coding-Agenten eine Aufgabe in einem Repository und prüfen Sie, was er tut.",
  "help.topic.coding.point1": "Repository und Branch binden",
  "help.topic.coding.point2": "Festlegen, wie viel der Agent darf",
  "help.topic.coding.point3": "Freigaben und Änderungen prüfen",
  "help.topic.coding.lead":
    "Die Coding Workbench gibt einem Coding-Agenten eine Aufgabe in einem Repository oder Ordner Ihrer Wahl. Der gewählte Modus legt fest, was der Agent ohne Rückfrage darf; Sie prüfen seine Freigaben, Änderungen und das Ergebnis.",
  "help.topic.coding.step1.title": "Arbeitsbereich binden",
  "help.topic.coding.step1.body":
    "Wählen Sie unter Code-Einrichtung das Repository und den Branch und dann Workspace binden.",
  "help.topic.coding.step1.caption": "Die Coding Workbench mit gebundenem Repository",
  "help.topic.coding.step2.title": "Modell wählen",
  "help.topic.coding.step2.body":
    "Wählen Sie das Coding-Modell und, falls angeboten, die Reasoning-Stufe. Das Modell muss die Prüfung der Tool-Aufrufe bestanden haben.",
  "help.topic.coding.step3.title": "Rechte für den Lauf wählen",
  "help.topic.coding.step3.body":
    "Wählen Sie unter Rechte für diesen Lauf Um Genehmigung bitten, Überwachter Workspace oder Vollzugriff. Modi oberhalb der Grenze Ihrer Installation sind nicht wählbar.",
  "help.topic.coding.step4.title": "Aufgabe beschreiben und starten",
  "help.topic.coding.step4.body":
    "Beschreiben Sie, was Keiko in diesem Projekt tun soll, und wählen Sie Coding-Lauf starten.",
  "help.topic.coding.step4.caption": "Das Aufgabenfeld mit Modell und Befugnis darunter",
  "help.topic.coding.step5.title": "Freigaben beantworten",
  "help.topic.coding.step5.body":
    "Braucht der Agent eine Erlaubnis, erscheint eine Freigabekarte. Wählen Sie Einmal genehmigen oder Ablehnen.",
  "help.topic.coding.step6.title": "Abschließen",
  "help.topic.coding.step6.body":
    "Verfolgen Sie den Lauf und seine Änderungen. Wenn Sie fertig sind, schließen Sie die Aufgabe ab oder beginnen eine neue; die Coding History bewahrt sie auf.",
  "help.topic.coding.note":
    "Geheime Dateien und Dateien außerhalb des Arbeitsbereichs sind in keinem Modus zugänglich. Commit, Push und Pull Request führt Keiko aus, nicht der Agent; ein Merge braucht immer eine eigene Freigabe. Ein Ordner ohne Git erlaubt keine Commits oder Pushes.",
  "help.topic.governedGit.title": "Committen, pushen und Pull Requests öffnen",
  "help.topic.governedGit.summary":
    "Prüfen Sie Änderungen, committen und pushen Sie und öffnen oder mergen Sie Pull Requests nach Richtlinie.",
  "help.topic.governedGit.point1": "Änderungen prüfen und vormerken",
  "help.topic.governedGit.point2": "Committen und pushen",
  "help.topic.governedGit.point3": "Pull Requests öffnen und mergen",
  "help.topic.governedGit.lead":
    "Das Git-Fenster ist die Zentrale eines Repositorys. Sie prüfen Änderungen, committen sie, gleichen mit dem Remote ab und öffnen die Bereiche Pull Request und Merge. Jeder Schritt wird gegen die Richtlinie geprüft.",
  "help.topic.governedGit.step1.title": "Repository verbinden",
  "help.topic.governedGit.step1.body":
    "Ist noch kein Repository verbunden, wählen Sie Repository verbinden oder Aus URL klonen.",
  "help.topic.governedGit.step2.title": "Änderungen vormerken",
  "help.topic.governedGit.step2.body":
    "Wählen Sie im Reiter Änderungen die Dateien aus, die Sie committen möchten, oder wählen Sie Alle vormerken.",
  "help.topic.governedGit.step2.caption":
    "Das Git-Fenster mit einer vorgemerkten und einer offenen Änderung",
  "help.topic.governedGit.step3.title": "Committen",
  "help.topic.governedGit.step3.body":
    "Schreiben Sie eine Zusammenfassung oder lassen Sie Keiko mit Mit Keiko erzeugen einen Entwurf schreiben, und committen Sie in den aktuellen Branch. Auf einem geschützten Branch erstellen Sie zuerst einen Branch.",
  "help.topic.governedGit.step4.title": "Pushen",
  "help.topic.governedGit.step4.body":
    "Wählen Sie Pushen oder für einen neuen Branch Upstream veröffentlichen. Keiko pusht nie mit Gewalt und prüft jeden Push gegen die Richtlinie.",
  "help.topic.governedGit.step5.title": "Pull Request öffnen",
  "help.topic.governedGit.step5.body":
    "Wählen Sie Pull Request erstellen, prüfen Sie Vorschau und Titel und erstellen oder aktualisieren Sie den Pull Request. Jedes Erstellen oder Aktualisieren fragt nach Ihrer Freigabe.",
  "help.topic.governedGit.step6.title": "Mergen",
  "help.topic.governedGit.step6.body":
    "Wählen Sie Mergen, geben Sie die Pull-Request-Nummer ein, prüfen Sie die Vorschau, wählen Sie eine Strategie und mergen Sie. Ein Merge mit hohem Risiko braucht Ihre ausdrückliche Bestätigung.",
  "help.topic.governedGit.note":
    "Branch wechseln und Pull fragen vorher nach. Ein Entwurf der Commit-Nachricht braucht ein aktiviertes Modell. Ihr Repository kann signierte Commits verlangen oder Pushes auf geschützte Branches sperren.",
  "help.topic.editor.title": "Dateien bearbeiten",
  "help.topic.editor.summary":
    "Öffnen Sie einen Projektordner, bearbeiten Sie Dateien und kehren Sie zu einer früheren Version zurück.",
  "help.topic.editor.point1": "Einen Projektordner öffnen",
  "help.topic.editor.point2": "Dateien bearbeiten und speichern",
  "help.topic.editor.point3": "Frühere Versionen vergleichen und wiederherstellen",
  "help.topic.editor.lead":
    "Der Editor ist ein Dateieditor für einen Projektordner. Sie bearbeiten Dateien selbst, teilen die Ansicht und haben einen lokalen Dateiverlauf mit Wiederherstellungspunkten.",
  "help.topic.editor.step1.title": "Ordner öffnen",
  "help.topic.editor.step1.body":
    "Wählen Sie Ordner auswählen oder geben Sie den Pfad zum Projektordner ein und wählen Sie Öffnen.",
  "help.topic.editor.step2.title": "Datei wählen",
  "help.topic.editor.step2.body":
    "Wählen Sie eine Datei im Projektbaum. Projektbaum anzeigen oder ausblenden schaltet den Baum um.",
  "help.topic.editor.step2.caption": "Der Editor mit Projektbaum und geöffneter Datei",
  "help.topic.editor.step3.title": "Bearbeiten und speichern",
  "help.topic.editor.step3.body":
    "Nehmen Sie Ihre Änderungen vor und wählen Sie Speichern. Weitere Dateiaktionen bietet Formatieren und Neu laden.",
  "help.topic.editor.step4.title": "Ansicht teilen",
  "help.topic.editor.step4.body":
    "Teilen Sie eine Datei nach rechts oder nach unten, um an zwei Stellen gleichzeitig zu arbeiten.",
  "help.topic.editor.step5.title": "Dateiverlauf nutzen",
  "help.topic.editor.step5.body":
    "Öffnen Sie den Dateiverlauf, um eine frühere Version mit der aktuellen zu vergleichen oder sie wiederherzustellen. Vor dem Wiederherstellen sichert Keiko die aktuelle Datei als Wiederherstellungspunkt.",
  "help.topic.editor.note":
    "Schließen Sie eine Datei mit ungespeicherten Änderungen, fragt der Editor, ob Sie speichern, verwerfen oder abbrechen möchten. Ändert sich eine geöffnete Datei auf dem Datenträger, wählen Sie, welche Version gilt. Workspace Trust kann Skripte des Arbeitsbereichs einschränken.",
  "help.topic.localKnowledge.title": "Knowledge Pods anlegen und nutzen",
  "help.topic.localKnowledge.summary":
    "Indexieren Sie lokale Ordner und Dokumente als Knowledge Pods für Chat und Quality Intelligence.",
  "help.topic.localKnowledge.point1": "Einen Knowledge Pod anlegen",
  "help.topic.localKnowledge.point2": "Ordner oder Dokumente verbinden und indexieren",
  "help.topic.localKnowledge.point3": "Pods als Quelle nutzen",
  "help.topic.localKnowledge.lead":
    "In Lokales Wissen legen Sie Knowledge Pods an und pflegen sie: indexierte lokale Ordner oder Dokumente, die Chat und Quality Intelligence als Quelle nutzen können. Das Fenster Knowledge Pod wählt einen bereiten Pod oder ein Pod Set als Quelle.",
  "help.topic.localKnowledge.step1.title": "Pod anlegen",
  "help.topic.localKnowledge.step1.body":
    "Wählen Sie Knowledge Pod erstellen, geben Sie einen Namen ein und bestätigen Sie. Die Details des Pods öffnen sich.",
  "help.topic.localKnowledge.step1.caption": "Lokales Wissen mit einem Knowledge Pod",
  "help.topic.localKnowledge.step2.title": "Quelle verbinden",
  "help.topic.localKnowledge.step2.body":
    "Wählen Sie unter Knowledgequelle verbinden einen Ordner oder Dokumente und dann Verbinden.",
  "help.topic.localKnowledge.step3.title": "Indexieren",
  "help.topic.localKnowledge.step3.body":
    "Wählen Sie Jetzt indexieren. Der Zustand zeigt Bereit, sobald der Pod genutzt werden kann.",
  "help.topic.localKnowledge.step4.title": "Pods kombinieren",
  "help.topic.localKnowledge.step4.body":
    "Erstellen Sie ein Knowledge Pod Set, um mehrere Pods gemeinsam zu nutzen, oder fügen Sie einen Pod als Karte zum Arbeitsbereich hinzu.",
  "help.topic.localKnowledge.step5.title": "Als Quelle nutzen",
  "help.topic.localKnowledge.step5.body":
    "Wählen Sie den Pod in einem Chat als Quelle. Im Fenster Knowledge Pod wählen Sie ihn aus der Quellenliste.",
  "help.topic.localKnowledge.note":
    "Pods werden lokal gespeichert. Auch Jira- und GitHub-Pods legen Sie hier an. Das Trennen einer Quelle und das Löschen eines Sets fragen vorher nach, beim Löschen eines Pods geben Sie seinen Namen ein.",
  "help.topic.figma.title": "Figma-Screens erfassen",
  "help.topic.figma.summary":
    "Erfassen Sie die Screens eines Figma-Boards als gespeicherten Snapshot und nutzen Sie sie als Quelle.",
  "help.topic.figma.point1": "Einen Figma-Frame oder -Abschnitt erfassen",
  "help.topic.figma.point2": "Einen Screen als Bild oder Struktur ansehen",
  "help.topic.figma.point3": "Screens als Quelle für Quality Intelligence nutzen",
  "help.topic.figma.lead":
    "Das Fenster Figma-Snapshot erfasst die Screens eines Abschnitts eines Figma-Boards als gespeicherten Snapshot, der sich danach nicht mehr ändert. Sie sehen einzelne Screens an und nutzen sie als Quelle für Quality Intelligence.",
  "help.topic.figma.step1.title": "Link in Figma kopieren",
  "help.topic.figma.step1.body":
    "Wählen Sie in Figma einen Frame oder Abschnitt und kopieren Sie den Link mit Copy link to selection.",
  "help.topic.figma.step2.title": "Board-Link einfügen",
  "help.topic.figma.step2.body":
    "Fügen Sie den Link in Board-Link ein. Vor dem ersten Snapshot eines Boards bestätigen Sie, dass das eingerichtete Figma-Token nur lesen darf.",
  "help.topic.figma.step2.caption": "Das Figma-Fenster mit dem Feld für den Board-Link",
  "help.topic.figma.step3.title": "Snapshot erstellen",
  "help.topic.figma.step3.body": "Wählen Sie Snapshot. Große Boards können einige Minuten dauern.",
  "help.topic.figma.step4.title": "Screen ansehen",
  "help.topic.figma.step4.body":
    "Klicken Sie auf einen Screen, um ihn in einer Figma-Ansicht zu öffnen. Dort prüfen oder kopieren Sie sein JSON oder ziehen ihn als eigenes JSON- oder Bild-Fenster heraus.",
  "help.topic.figma.step5.title": "Als Quelle nutzen",
  "help.topic.figma.step5.body":
    "Wählen Sie Zum Arbeitsbereich hinzufügen, um einen Screen zur Quelle für Quality Intelligence zu machen. Erneut Snapshot erstellen erfasst den aktuellen Stand des Boards.",
  "help.topic.figma.note":
    "Keiko braucht ein Figma-Zugriffstoken mit reinem Leserecht, das Sie in der Einrichtung des Modell-Gateways eintragen. Das Token bleibt auf dem Server und erreicht die Seite nie. Erzeugter Code ist nur ein Vorschlag und wird nie automatisch angewendet.",
  "help.topic.settings.title": "Keiko einrichten",
  "help.topic.settings.summary":
    "Verbinden Sie Modelle und MCP-Server und legen Sie Sprache, Editor und Sicherheit fest.",
  "help.topic.settings.point1": "Modelle verbinden und aktivieren",
  "help.topic.settings.point2": "MCP-Server hinzufügen",
  "help.topic.settings.point3": "Sprache, Editor und Sicherheit festlegen",
  "help.topic.settings.lead":
    "In den Einstellungen verbinden Sie Keiko mit Ihren Modellen und Werkzeugen und legen fest, wie es sich verhält. Jeder Reiter umfasst einen Bereich.",
  "help.topic.settings.step1.title": "Modelle verbinden",
  "help.topic.settings.step1.body":
    "Verbinden Sie im Reiter Modelle Ihr Modell-Gateway mit Adresse und Zugriffstoken, prüfen Sie die Bereitschaft und aktivieren Sie die Modelle, die Sie nutzen möchten. Zugangsdaten werden lokal gespeichert und nie an die Seite zurückgegeben.",
  "help.topic.settings.step1.caption": "Der Reiter Modelle mit einem aktivierten Modell",
  "help.topic.settings.step2.title": "MCP-Server hinzufügen",
  "help.topic.settings.step2.body":
    "Fügen Sie im Reiter MCP Server hinzu oder importieren Sie sie als JSON. Chat und Coding Workbench können sie dann nutzen.",
  "help.topic.settings.step3.title": "Allgemeines einstellen",
  "help.topic.settings.step3.body":
    "Wählen Sie im Reiter Allgemein die Sprache, die Assistenzstimme, den Hintergrund des Arbeitsbereichs und den Umgang mit Updates.",
  "help.topic.settings.step4.title": "Editor einrichten",
  "help.topic.settings.step4.body":
    "Die Reiter Editor, Sprachen und Debugging enthalten Editor-Einstellungen, Tastenkürzel, Snippets, Language Server und das Debugging.",
  "help.topic.settings.step5.title": "Sicherheit prüfen",
  "help.topic.settings.step5.body":
    "Im Reiter Sicherheit verwalten Sie Browser-Freigaben, legen unter Autonomie und Governance den Autonomiemodus fest und öffnen Workspace Trust. Ein Modus oberhalb der Grenze Ihrer Bereitstellung ist nicht wählbar.",
  "help.topic.settings.note":
    "Knowledge Pods und ihre Jira- und GitHub-Verbindungen richten Sie nicht hier ein, sondern in Lokales Wissen. Ein aktiviertes Modell bleibt über Neustarts hinweg aktiv, solange sich seine Konfiguration nicht ändert.",
  "window.type.governedGit.title": "Git",
  "window.type.governedGit.desc": "Branch anlegen, stagen, committen und veröffentlichen",
  "window.type.governedPullRequest.title": "Pull Request",
  "window.type.governedPullRequest.desc": "Review-fähigen PR nach Richtlinie öffnen",
  "window.type.governedMerge.title": "Merge",
  "window.type.governedMerge.desc": "Review-fähigen PR nach Richtlinie mergen",
  "window.field.title": "Titel",
  "window.field.folder": "Ordner",
  "window.field.filePath": "Dateipfad",
  "window.field.url": "URL",
  "window.field.projectPath": "Projektpfad",
  "window.field.workingDirectory": "Arbeitsverzeichnis",
  "window.field.previewState": "Vorschauzustand",
  "window.field.runId": "Lauf-ID",
  "window.field.headBranch": "Quell-Branch",
  "window.placeholder.chatTitle": "Konversation benennen",
  "window.placeholder.folderPath": "/absoluter/ordner/pfad",
  "window.placeholder.relativeFilePath": "optionaler relativer Dateipfad",
  "window.placeholder.url": "https://…",
  "window.placeholder.runId": "z. B. r-2026-06-01-…",
  "window.default.chatTitle": "Neuer Chat",
  "window.zoomOut": "Inhalt von {label} herauszoomen",
  "window.zoomReset": "{percent}% — Zoom des Inhalts von {label} zurücksetzen",
  "window.zoomIn": "Inhalt von {label} hineinzoomen",
  "window.controls": "Fenstersteuerung für {label}",
  "window.minimize": "{label}-Fenster minimieren",
  "window.restore": "{label}-Fenster wiederherstellen",
  "window.fullscreen": "{label}-Fenster im Vollbild",
  "window.close": "{label}-Fenster schließen",
  "workspace.connect.fallbackTitle": "Fenster",
  "workspace.connect.start":
    "Verbindung ausgehend von {title}. Wechsle mit Tab zu einem hervorgehobenen Fenster und bestätige mit Enter auf dem Fenster oder einem seiner Verbindungspunkte. Escape bricht ab.",
  "workspace.connect.cancelled": "Verbindung abgebrochen",
  "workspace.connect.notConnected": "Verbindung konnte nicht hergestellt werden.",
  "workspace.connect.connected": "Verbunden",
  "workspace.connect.connectedWith": "Verbunden: {label}",
  "newWindow.title": "Neues {label}-Fenster",
  "newWindow.open": "{label} öffnen",
  "newWindow.empty": "Füge deinem Arbeitsbereich ein neues {label}-Fenster hinzu.",
  "newWindow.unexpectedError": "Etwas ist schiefgelaufen.",
  "nativeDialog.busy": "Ein nativer Dialog ist bereits geöffnet. Schließe ihn zuerst.",
  "nativeDialog.unsupported":
    "Native Dialoge sind auf dieser Plattform nicht verfügbar. Gib den Pfad manuell ein.",
  "nativeDialog.selectFolder": "Ordner auswählen",
  "command.group.create": "Erstellen",
  "command.group.tools": "Werkzeuge",
  "command.group.layout": "Layout",
  "command.group.view": "Ansicht",
  "command.group.edit": "Bearbeiten",
  "command.group.commands": "Befehle",
  "command.group.editor": "Editor",
  "command.new": "{label} erstellen",
  "command.open": "{label} öffnen",
  "command.openEditorSettings": "Editor-Einstellungen öffnen",
  "command.toggleTheme": "Hellen / dunklen Modus umschalten",
  "command.undo": "Rückgängig (nur Fenster- und Panel-Änderungen)",
  "command.undoLabelled": "Rückgängig: {label}",
  "command.redo": "Wiederherstellen (nur Fenster- und Panel-Änderungen)",

  // #3591: Gateway-Fehler auf den Desktop-Chat-Oberflächen (format-error.ts). Ein langsames Gateway
  // ist kein defektes Gateway, und keiner der Texte macht die Größe der Anfrage verantwortlich.
  "chat.modelSelectionUnavailable":
    "Das ausgewählte Modell ist vorübergehend nicht verfügbar. Wähle ein anderes verfügbares Modell oder warte auf seine Wiederherstellung.",
  "chat.error.modelNotReady.title": "Modellprüfung erforderlich",
  "chat.error.modelNotReady.message":
    "Die Bereitschaftsprüfung für das ausgewählte Modell fehlt, ist nicht mehr gültig oder ist fehlgeschlagen.",
  "chat.error.modelNotReady.remediation":
    "Öffne Einstellungen > Modelle, führe die Bereitschaftsprüfung für das ausgewählte Modell aus und sende deine Nachricht anschließend erneut.",
  "chat.error.modelNotReady.action": "Modellprüfung öffnen",
  "chat.error.capabilityUnavailable.title": "Modellfunktion nicht verfügbar",
  "chat.error.capabilityUnavailable.message":
    "Das ausgewählte Modell kann die benötigten Chat-Funktionen derzeit nicht ausführen.",
  "chat.error.capabilityUnavailable.remediation":
    "Wähle ein verfügbares Chat-Modell, das die benötigten Funktionen unterstützt.",
  "chat.error.scopeChanged.title": "Verbundene Quellen wurden geändert",
  "chat.error.scopeChanged.message":
    "Die verbundenen Quellen haben sich zwischenzeitlich geändert. Die Anfrage wurde nicht mit einer veralteten Quellenliste ausgeführt.",
  "chat.error.scopeChanged.remediation":
    "Prüfe die aktuellen Quellen des Chats und sende deine Anfrage anschließend erneut.",
  "chat.error.jiraAuthentication.title": "Jira-Anmeldung fehlgeschlagen",
  "chat.error.jiraAuthentication.message":
    "Jira hat das Token dieser Verbindung abgelehnt. Es ist möglicherweise abgelaufen oder widerrufen worden.",
  "chat.error.jiraAuthentication.remediation":
    "Öffne das Fenster Lokales Wissen, ersetze das Token am Jira Pod und verifiziere die Verbindung. Dieser Chat und sein Entwurf bleiben erhalten. Prüfe vor einer weiteren Änderung den Stand in Jira.",
  "chat.error.knowledgePodUnavailable.title": "Knowledge Pod nicht verfügbar",
  "chat.error.knowledgePodUnavailable.message":
    "Der gewählte Knowledge Pod existiert nicht mehr oder wird gerade gelöscht. Wähle einen anderen Knowledge Pod.",
  "chat.error.knowledgePodUnavailable.remediation":
    "Die Liste wurde aktualisiert. Wähle daraus einen Knowledge Pod.",
  "chat.error.knowledgeStoreUnavailable.title": "Knowledge Pods können nicht geprüft werden",
  "chat.error.knowledgeStoreUnavailable.message":
    "Der Knowledge-Pod-Speicher ist nicht verfügbar, die Auswahl konnte daher nicht geprüft werden. Versuche es gleich noch einmal.",
  "chat.error.knowledgeStoreUnavailable.remediation":
    "Falls das bestehen bleibt, starte Keiko neu.",
  "chat.error.jiraPodUnavailable.title": "Jira Pod nicht mehr verfügbar",
  "chat.error.jiraPodUnavailable.message":
    "Der an diesen Chat gebundene Jira Pod ist nicht mehr verfügbar. Wähle erneut einen Jira Pod.",
  "chat.error.jiraPodUnavailable.remediation":
    "Öffne das Menü Konnektoren über der Unterhaltung, schalte einen Jira Pod ein und sende deine Nachricht erneut.",
  "chat.error.jiraPodVerification.title": "Jira Pod muss geprüft werden",
  "chat.error.jiraPodVerification.message":
    "Der Jira Pod muss erneut geprüft werden, bevor dieser Chat ihn nutzen kann. Prüfe ihn im Fenster Lokales Wissen.",
  "chat.error.jiraPodVerification.remediation":
    "Öffne das Fenster Lokales Wissen, prüfe die Jira-Verbindung und sende deine Nachricht dann erneut.",
  "chat.error.jiraPodConnectionChanged.title": "Jira-Verbindung geändert",
  "chat.error.jiraPodConnectionChanged.message":
    "Die Jira-Verbindung hat sich geändert, nachdem dieser Chat seinen Jira Pod gewählt hat. Wähle den Jira Pod erneut.",
  "chat.error.jiraPodConnectionChanged.remediation":
    "Öffne das Menü Konnektoren über der Unterhaltung, schalte den Jira Pod erneut ein und sende deine Nachricht dann erneut.",
  "chat.error.gatewayTimeout.title": "Das Modell-Gateway hat nicht rechtzeitig geantwortet",
  "chat.error.gatewayTimeout.message":
    "Das Modell-Gateway hat die Anfrage nicht innerhalb von Keikos Wartezeit abgeschlossen. Keiko wartet bei einem langsamen Gateway minutenlang; das bedeutet in der Regel, dass das Gateway oder das Modell hängt – nicht, dass die Anfrage zu groß war.",
  "chat.error.gatewayTimeout.remediation":
    "Versuche es erneut oder prüfe in den Einstellungen Gateway-URL, Proxy und Deployment, wenn es wiederholt auftritt.",
  "chat.error.gatewayOutputExhausted.title": "Das Modell hat sein Ausgabebudget aufgebraucht",
  "chat.error.gatewayOutputExhausted.message":
    "Das Modell hat sein gesamtes Ausgabebudget verbraucht, bevor eine Antwort entstand – meist durch Reasoning. Lass das Gateway ein größeres max_output_tokens für dieses Modell melden oder wähle ein Modell mit geringerem Reasoning-Anteil, und versuche es erneut.",
  "chat.error.gatewayOutputExhausted.remediation":
    "Erhöhe in den Einstellungen die maximalen Ausgabe-Tokens des Modells oder wechsle zu einem Modell mit geringerem Reasoning-Anteil, und versuche es erneut.",
  "chat.error.streamStalled.title": "Verbindung zur Antwort unterbrochen",
  "chat.error.streamStalled.message":
    "Die Verbindung zu Keiko hat eine Minute lang nichts mehr geliefert. Die Antwort wurde abgebrochen.",
  "chat.error.streamStalled.remediation":
    "Sende die Nachricht erneut. Tritt es wiederholt auf, prüfe Netzwerk, Proxy oder ob Keiko neu gestartet wurde.",
  "chat.error.contextOverflow.title": "Anfrage größer als das Kontextfenster",
  "chat.error.contextOverflow.message":
    "Die Anfrage überschreitet das Kontextfenster des Modells. Meldet der Anbieter sein Fenster, übernimmt Keiko es.",
  "chat.error.contextOverflow.remediation":
    "Kürze die Nachricht oder wähle ein Modell mit größerem Kontextfenster.",
  "chat.error.attemptAdmission.title": "Versuchsgrenze der Anfrage erreicht",
  "chat.error.attemptAdmission.message":
    "Keiko hat weitere Modellversuche gestoppt, um die Grenzen dieser Anfrage einzuhalten. Ein früherer Versuch kann Tokens verwendet haben, obwohl keine Antwort empfangen wurde.",
  "chat.error.attemptAdmission.remediation":
    "Prüfe das Modell-Gateway, bevor du eine neue Anfrage sendest.",
  "chat.error.attachmentOversized.message":
    "Angehängte Inhalte sind zu groß. Kürze oder entferne sie.",
  "chat.error.group.retry.title": "Bitte versuche es noch einmal",
  "chat.error.group.retry.message":
    "Das hat gerade nicht geklappt. Das ist meistens nur vorübergehend.",
  "chat.error.group.retry.remediation":
    "Sende deine Nachricht gleich noch einmal. Tritt es wiederholt auf, gib die Support-ID an die Person weiter, die Keiko betreibt.",
  "chat.error.group.stopped.title": "Angehalten",
  "chat.error.group.stopped.message": "Diese Antwort wurde angehalten.",
  "chat.error.group.stopped.remediation":
    "Sende deine Nachricht noch einmal, wenn du doch eine Antwort möchtest.",
  "chat.error.group.inProgress.title": "Eine Antwort wird noch geschrieben",
  "chat.error.group.inProgress.message": "Dieser Chat arbeitet noch an der vorherigen Nachricht.",
  "chat.error.group.inProgress.remediation":
    "Warte, bis die Antwort fertig ist, oder halte sie an, und sende deine Nachricht dann.",
  "chat.error.group.modelDeclined.title": "Das Modell hat diese Anfrage abgelehnt",
  "chat.error.group.modelDeclined.message":
    "Das Modell hat sich entschieden, diese Anfrage nicht zu beantworten. Dieselbe Anfrage noch einmal zu senden führt zum selben Ergebnis.",
  "chat.error.group.modelDeclined.remediation": "Formuliere die Anfrage um oder frage anders.",
  "chat.error.group.gatewaySignIn.title": "Das Modell-Gateway hat die Anmeldung abgelehnt",
  "chat.error.group.gatewaySignIn.message":
    "Der Zugangsschlüssel, mit dem sich Keiko beim Modell-Gateway anmeldet, wurde nicht akzeptiert.",
  "chat.error.group.gatewaySignIn.remediation":
    "Das kann nur die Person beheben, die das Modell-Gateway betreibt: Die Anmeldung (API-Schlüssel) muss in den Einstellungen erneuert werden.",
  "chat.error.group.proxyUnreachable.title": "Der Proxy ist nicht erreichbar",
  "chat.error.group.proxyUnreachable.message":
    "Keiko erreicht den Proxy nicht, der zum Modell-Gateway führt.",
  "chat.error.group.proxyUnreachable.remediation":
    "Bitte die Person, die das Netzwerk betreibt, die Proxy-Adresse zu prüfen und ob der Proxy läuft.",
  "chat.error.group.proxySignIn.title": "Der Proxy verlangt eine Anmeldung",
  "chat.error.group.proxySignIn.message":
    "Der Proxy vor dem Modell-Gateway hat Keikos Anmeldung abgelehnt oder verlangt eine.",
  "chat.error.group.proxySignIn.remediation":
    "Bitte die Person, die das Netzwerk betreibt, um die Proxy-Zugangsdaten und trage sie in den Einstellungen ein.",
  "chat.error.group.proxyFailed.title": "Die Verbindung über den Proxy ist gescheitert",
  "chat.error.group.proxyFailed.message":
    "Der Proxy konnte die Verbindung zum Modell-Gateway nicht aufbauen.",
  "chat.error.group.proxyFailed.remediation":
    "Versuche es noch einmal. Tritt es wiederholt auf, bitte die Person, die das Netzwerk betreibt, Proxy und Gateway-Adresse zu prüfen.",
  "chat.error.group.proxyBlocked.title": "Der Proxy blockiert das Modell-Gateway",
  "chat.error.group.proxyBlocked.message":
    "Eine Regel des Proxys blockiert die Verbindung zum Modell-Gateway.",
  "chat.error.group.proxyBlocked.remediation":
    "Das Netzwerkteam muss diese Verbindung freigeben; Änderungen in Keiko helfen nicht.",
  "chat.error.group.gatewayCertificate.title": "Dem Zertifikat des Gateways wird nicht vertraut",
  "chat.error.group.gatewayCertificate.message":
    "Die gesicherte Verbindung zum Modell-Gateway ist gescheitert, weil sein Zertifikat nicht akzeptiert wird.",
  "chat.error.group.gatewayCertificate.remediation":
    "Bitte die Person, die das Modell-Gateway betreibt, die passende Zertifizierungsstelle in den Gateway-Einstellungen zu hinterlegen.",
  "chat.error.group.configChanged.title": "Die Modelleinstellungen haben sich geändert",
  "chat.error.group.configChanged.message":
    "Die Einstellungen des Modell-Gateways haben sich geändert, während deine Nachricht gesendet wurde.",
  "chat.error.group.configChanged.remediation": "Sende deine Nachricht noch einmal.",
  "chat.error.group.configInvalid.title": "Die Konfiguration des Modell-Gateways ist ungültig",
  "chat.error.group.configInvalid.message":
    "Keiko kann die eingestellten Gateway-Einstellungen nicht verwenden.",
  "chat.error.group.configInvalid.remediation":
    "Bitte die Person, die das Modell-Gateway betreibt, die Konfiguration unter Einstellungen > Modelle zu korrigieren.",
  "chat.error.group.modelUnavailable.title": "Dieses Modell ist nicht verfügbar",
  "chat.error.group.modelUnavailable.message":
    "Das Modell-Gateway kennt das gewählte Modell nicht.",
  "chat.error.group.modelUnavailable.remediation": "Wähle im Modellwähler ein anderes Modell.",
  "chat.error.group.noModel.title": "Es ist kein Modell eingerichtet",
  "chat.error.group.noModel.message": "Keiko hat kein Modell, mit dem es antworten kann.",
  "chat.error.group.noModel.remediation": "Richte unter Einstellungen > Modelle eines ein.",
  "chat.error.group.tooLarge.title": "Die Anfrage ist zu groß",
  "chat.error.group.tooLarge.remediation":
    "Verkleinere den gewählten Bereich oder entferne große Anhänge und sende sie dann erneut.",
  "chat.error.group.unsupported.title": "Das lässt sich hier nicht verwenden",
  "chat.error.group.unsupported.remediation":
    "Entferne den Anhang oder wähle ein anderes Modell oder eine andere Option.",
  "chat.error.group.invalidPath.title": "Der Ordner oder die Datei lässt sich nicht verwenden",
  "chat.error.group.invalidPath.remediation":
    "Wähle in Dateien einen anderen Ordner oder eine andere Datei.",
  "chat.error.group.reload.title": "Etwas hat sich geändert – lade neu",
  "chat.error.group.reload.message":
    "Der Chat, das Projekt oder eine Auswahl hat sich geändert, während du gearbeitet hast.",
  "chat.error.group.reload.remediation":
    "Lade die Chat-Ansicht neu und sende deine Nachricht dann erneut.",
  "chat.error.group.chatClosed.title": "Dieser Chat liegt im Papierkorb",
  "chat.error.group.chatClosed.message":
    "In einen Chat im Papierkorb lassen sich keine Nachrichten senden.",
  "chat.error.group.chatClosed.remediation": "Stelle den Chat wieder her oder öffne einen anderen.",
  "chat.error.group.regenerateRefused.title": "Diese Antwort lässt sich nicht neu erzeugen",
  "chat.error.group.regenerateRefused.message":
    "Neu erzeugen ist nicht möglich, solange ein Ordner, ein Knowledge Pod, Jira oder Git-Änderungen verbunden sind.",
  "chat.error.group.regenerateRefused.remediation":
    "Sende die Frage noch einmal als neue Nachricht.",
  "chat.error.group.other.title": "Das hat nicht geklappt",
  "chat.error.group.other.remediation":
    "Versuche es noch einmal. Tritt es wiederholt auf, gib die Support-ID an die Person weiter, die Keiko betreibt.",

  // Editor-agent surface messages live in the lazy `editor-agent-i18n.ts` namespace so opening the
  // workspace shell does not preload editor-only translations. Issue #2120 added the localized
  // agent-presence-indicator labels to that lazy namespace (EN/DE) rather than this shell catalog.
  // M7 editor personalization messages likewise live in the lazy `settings-i18n.ts` namespace;
  // this catalog touch records the required German-copy review without preloading editor settings.
  // The Epic #2092 audit follow-up (verification-target scoping in EditorRuntimeWidget.tsx, tab-
  // eviction correctness in ProblemsPanel.tsx) is purely behavioral and introduces no new strings;
  // Problems-panel text lives in the lazy `problems-i18n.ts` namespace, also unaffected.
  // Governed-debug panel, gutter, prompt, command, status, and accessibility text lives in the
  // existing lazy `debugging-i18n.ts` EN/DE catalog so dormant debugging stays out of the shell.
  // The Epic #2096 audit follow-up added the accessible breakpoint-text dialog, the keyboard-
  // reachable breakpoint inventory, the current-execution-line gutter marker, the exception-pause
  // announcement, and the setVariable side-effect disclosure to that same lazy `debugging-i18n.ts`
  // namespace, so no new shell-catalog keys are introduced here either.
  // The Epic #2093 audit follow-up (unavailable-repository contract-shape fix in gitRoutes.ts,
  // wiring the previously-dead EditorAgentSessionSnapshot.gitContextSummary producer in
  // EditorRuntimeWidget.tsx) is likewise purely behavioral and introduces no new strings; the
  // source-control labels it touches live in the lazy `editor-source-control-i18n.ts` namespace.
  // The Epic #2095 audit follow-up added the AI-assist activation confirm dialog's
  // confirmTitle/confirmAccept/confirmDecline keys to the lazy `settings-i18n.ts` namespace
  // (replacing a window.confirm() call) rather than this shell catalog.

  "chat.voice": "Spracheingabe",

  "chat.error.supportId": "Support-ID: {correlationId}",

  "chat.grounding.sourceLimit":
    "Quellenlimit erreicht — dieser Chat hat bereits {connectedCount} von {cap} verbundenen Quellen. Trenne eine Quelle, bevor du eine weitere verbindest.",
  "chat.grounding.readyChatRequired":
    "Öffne ein bereites Chatfenster, bevor du eine Quelle verbindest.",
  "chat.grounding.localFolderRequired":
    "Wähle einen lokalen Ordner aus, bevor du ihn mit dem Chat verbindest.",
  "chat.grounding.scopeOwnershipMissing":
    "Diese Quellenverbindung lässt sich nicht eindeutig wiederherstellen. Du kannst die Verbindung entfernen und die Quellen des Chats behalten.",
  "chat.grounding.forgetConnection": "Nur Verbindung entfernen; Chatquellen behalten",
  "chat.grounding.recoveryRequired":
    "Die Wiederherstellung des Chat-Groundings ist fehlgeschlagen. Lade den Chat neu, bevor du eine weitere Quelle verbindest.",
  "chat.grounding.timeoutBlocked":
    "Das Chat-Grounding ist nach einer Zeitüberschreitung blockiert. Lade den Chat neu, bevor du es erneut versuchst.",
  "chat.grounding.connectSourceFailed":
    "Keiko konnte diese Quelle nicht verbinden. Prüfe, ob sie noch verfügbar ist, und versuche es erneut.",
  "chat.grounding.sourceUpdatePending":
    "Verbundene Quellen werden aktualisiert. Dein Entwurf bleibt erhalten.",
  "chat.grounding.sourceUpdateFailed":
    "Die Quellen konnten nicht aktualisiert werden. Verbinde die Quelle vor dem Senden erneut; dein Entwurf bleibt erhalten.",
  "chat.grounding.connectKnowledgeFailed":
    "Keiko konnte diese Wissensquelle nicht verbinden. Prüfe, ob sie noch verfügbar ist, und versuche es erneut.",
  "chat.grounding.gitChangeSavedRefreshUnavailable":
    "Git-Änderung gespeichert. Die Chat-Ansicht konnte nicht vollständig aktualisiert werden.",
  "chat.grounding.connectGitChangeFailed":
    "Keiko konnte diese Git-Änderung nicht verbinden. Prüfe, ob Repository und Branches noch verfügbar sind, und versuche es erneut.",

  "memoria.settings.mode.hydrateError":
    "Der Erinnerungsautonomiemodus konnte nicht geladen werden. Wartende Erinnerungen bleiben Vorschläge.",
  "memoria.settings.mode.persistError":
    "Der Erinnerungsautonomiemodus konnte nicht gespeichert werden. Der vorherige Modus bleibt aktiv.",

  "footer.status": "Arbeitsbereich-Status",
  "footer.version": "Keiko-Version {version}",
  "footer.versionLoading": "Version wird geladen",
  "footer.versionUnavailable": "Version nicht verfügbar",
  "footer.windowSingular": "{count} Fenster",
  "footer.windowPlural": "{count} Fenster",
  "footer.openWindows": "Offene Fenster",
  "footer.minimized": "Minimiert",
  "footer.fullscreen": "Vollbild",
  "footer.visible": "Sichtbar",
  "footer.restore": "Wiederherstellen",
  "footer.focus": "Fokussieren",
  "footer.windowAction": "{action} {title}-Fenster{suffix}",
  "settings.title": "Einstellungen",
  "updates.notice.loadFailed":
    "Der Update-Hinweis konnte nicht geladen werden. Öffne Updates zum Prüfen.",
  "updates.versionUnknown": "unbekannt",

  "updates.status.current": "Keiko ist aktuell",
  "updates.status.available": "Update verfügbar",
  "updates.status.critical": "Kritisches Update verfügbar",
  "updates.status.unavailable": "Update-Status nicht verfügbar",
  "updates.status.releaseUnavailable": "Update-Prüfung nicht verfügbar",
  "updates.status.installing": "Update wird installiert",
  "updates.status.restart": "Neustart erforderlich",
  "updates.status.success": "Update installiert",
  "updates.status.failed": "Update fehlgeschlagen",

  "updates.remediation.none": "Keine Aktion erforderlich",
  "updates.remediation.restart": "Neustart erforderlich",
  "updates.remediation.repair": "Lokale Statusreparatur",
  "updates.remediation.reindex": "Lokales Wissen neu indexieren",
  "updates.remediation.migration": "Migration erforderlich",
  "updates.remediation.manualReview": "Prüfung erforderlich",

  "updates.manual.copySelected": "Text ausgewählt. Nutze deinen System-Kopierbefehl.",

  "updates.manual.copyFailed":
    "Kopieren fehlgeschlagen. Wähle den Text aus und kopiere ihn manuell.",

  "updates.actionStatus.notNeeded": "Nicht erforderlich",
  "updates.actionStatus.pending": "Ausstehend",
  "updates.actionStatus.running": "Läuft",
  "updates.actionStatus.completed": "Abgeschlossen",
  "updates.actionStatus.failed": "Fehlgeschlagen",
  "updates.actionStatus.deferred": "Aufgeschoben",
  "updates.actionStatus.manualReview": "Prüfung erforderlich",
  "updates.featureState.ready": "Bereit",
  "updates.featureState.degraded": "Eingeschränkt",
  "updates.featureState.unavailable": "Nicht verfügbar",
  "updates.featureState.manualReview": "Prüfung erforderlich",
  "updates.phase.preparing": "Update wird vorbereitet",
  "updates.phase.running": "Update wird installiert",
  "updates.phase.restartRequired": "Neustart erforderlich",
  "updates.phase.succeeded": "Update installiert",
  "updates.phase.failed": "Update fehlgeschlagen",
  "updates.phase.cancelled": "Update abgebrochen",
  "select.placeholder": "Option auswählen",
  "workspace.empty.newChat": "Neuen Chat beginnen",
  "workspace.notice.dismiss": "Arbeitsbereichshinweis schließen",
  "workspace.windowLimitReached":
    "Im Arbeitsbereich sind bereits {limit} Fenster geöffnet. Schließe ein Fenster und versuche es erneut.",
  "workspace.empty.description": "Der Workspace ist leer. Öffne ein Fenster, um zu beginnen.",
  "workspace.empty.title": "Leerer Workspace",
  "workspace.empty.subtitle": "Fenster öffnen und loslegen",
  "scope.pill.connectedFolder": "Verbundener Ordner",
  "scope.pill.folder": "Ordner: {name}",
  "scope.pill.repositoryScope": "Verbundener Stammordner",
  "scope.pill.connectedFile": "Verbundene Datei",
  "scope.pill.file": "Datei: {name}",
  "scope.pill.filesConnected": "{count} Dateien verbunden",
  "connection.noFolder": "kein Ordner ausgewählt",
  "connection.uses": "verwendet {name}",
  "connection.usesFiles": "verwendet {count} Dateien",
  "connection.usesKnowledge": "verwendet Wissen",
  "connection.usesGitChange": "verwendet Git-Änderung",
  "connection.usesJson": "verwendet JSON",
  "connection.usesImage": "verwendet Bild",
  "connection.usesView": "verwendet Ansicht",
  "connection.usesSnapshot": "verwendet Snapshot",
  "connection.runsIn": "läuft in",
  "connection.usesTools": "verwendet Werkzeuge",
  "connection.reviews": "prüft",
  "connection.browses": "durchsucht",
  "connection.delegates": "delegiert",
  "connection.connected": "verbunden",
  "connection.metadata": "Verbindung: {label}",
  "connection.root": "Wurzel: {value}",
  "connection.path": "Pfad: {value}",
  "connection.knowledge": "Wissen: {value}",
  "connection.confirmAria":
    "Entfernen der Verbindung bestätigen: {label}. Zum Entfernen erneut aktivieren.",
  "connection.activeAria":
    "{label} — {intensity} Datenaustausch läuft. Zum Entfernen der Verbindung aktivieren.",
  "connection.removeAria": "Verbindung entfernen: {label}",
  "connection.light": "leichter",
  "connection.heavy": "intensiver",
  "connection.confirmTitle": "Zum Entfernen erneut klicken: {label}",
  "connection.armTitle": "Einmal klicken, um das Entfernen vorzubereiten.",
  "connection.removeQuestion": "Entfernen?",
  "connection.cancelled": "Entfernen abgebrochen — die Verbindung wurde nicht entfernt.",
  "chat.grounding.help":
    "Keiko sucht für quellenbezogene Antworten in den verbundenen Quellen und kennzeichnet allgemeines Wissen als eigene Einschätzung. Das Modell hat keine Datei-Werkzeuge. Öffne eine Datei in Dateien oder erwähne sie mit @, um sie in den Bereich aufzunehmen.",
  "scope.missing.add": "Datei in den Bereich aufnehmen",
  "scope.missing.folder": "Verbundener Ordner",
  "scope.missing.chooseFolder": "Verbundenen Ordner auswählen",
  "scope.missing.title": "Fehlende Belege",
  "scope.missing.count": "Keiko hat {count} gemeldete Datei(en) nicht gelesen.",
  "scope.missing.help": "So funktioniert die Suche in verbundenen Dateien",
  "scope.missing.followUp":
    "Bitte prüfe @{path} und beantworte die vorherige Frage mit dieser Datei.",
  "scope.missing.failed": "Die Datei konnte nicht in den Bereich aufgenommen werden.",
  "scope.pill.filesInFolder": "{count} Dateien in {name}",
  "scope.pill.accessibleWithPath": "{label} ({path})",
  "scope.disconnect.error": "Scope konnte nicht getrennt werden.",
  "scope.disconnect.aria": "{label} vom Chat trennen",
  "scope.disconnect.title": "{label} vom Chat trennen",
  "scope.disconnect.titleWithPath": "{label} vom Chat trennen ({path})",
  "scope.announcement.removed": "Verbundener Scope wurde entfernt.",
  "scope.announcement.updated.one": "Verbundener Scope aktualisiert: 1 Quelle.",
  "scope.announcement.updated.many": "Verbundener Scope aktualisiert: {count} Quellen.",
  // Issue #3400 (epic #3384) — git-change scope pill (GitChangeScopePill.tsx).

  "scope.budget.pressure.low": "Niedrig",
  "scope.budget.pressure.moderate": "Mittel",
  "scope.budget.pressure.high": "Hoch",
  "scope.budget.pressure.exceeded": "Überschritten",
  "scope.budget.summary": "Letzter Grounding-Lauf: {tokens} Tokens, {files} Dateien",
  "scope.connect.update": "Verbundenen Scope aktualisieren",
  "scope.connect.repository": "Repository verbinden",
  "scope.connect.folder": "Ordner verbinden",
  "scope.connect.chat": "Mit Chat verbinden",
  "scope.connect.error": "Scope konnte nicht verbunden werden.",
  "scope.connect.limitReached":
    "Quellenlimit erreicht ({connected}/{cap}). Trenne zuerst eine Quelle.",
  "scope.connect.targetAria": "{label}: {target}",
  "scope.connect.selectFirst": "Wähle zuerst einen Ordner oder eine Datei aus",
  "scope.connect.selectFirstSentence": "Wähle zuerst einen Ordner oder eine Datei aus.",
  "scope.connect.noSelectionAria": "Mit Chat verbinden (keine Auswahl)",
  "scope.connect.connecting": "Wird verbunden…",

  "taskWorkspace.marker.worktree-missing": "Worktree fehlt",
  "taskWorkspace.marker.gitdir-mismatch": "Git-Zeiger-Abweichung",
  "taskWorkspace.marker.pointer-stale": "Git-Zeiger fehlt",
  "taskWorkspace.marker.identity-schema-retired": "Identitätsschema veraltet",
  "taskWorkspace.marker.identity-unsupported": "Erstellungszeit nicht unterstützt",
  "taskWorkspace.marker.head-moved": "HEAD verschoben",
  "taskWorkspace.marker.branch-deleted": "Branch gelöscht",
  "taskWorkspace.marker.uncommitted-changes": "Uncommittete Änderungen",
  "taskWorkspace.marker.lock-stale": "Veraltete Sperre",
  "taskWorkspace.marker.path-escape": "Pfad verlässt verwalteten Bereich",

  // Graph-Health-Panel (#542): Ein begrenzter Scan darf niemals Fehlerfreiheit bescheinigen —
  // deshalb trennt der Text „fehlerfrei“ von „unvollständig – nicht aussagekräftig“, und jede
  // Zahl aus einer abgeschnittenen Kategorie ist als Untergrenze formuliert.

  // Wiederherstellung der Relationship-Liste (error-and-denial-ux.md §„Bounded-query-exceeded UX“:
  // Das Banner einer abgelehnten Abfrage bietet einen Reset, damit ein vergifteter Ansichtszustand
  // keine Sackgasse ist).

  // Begrenzte Impact-Analyse (#542): Ein fehlgeschlagener Walk muss das sagen, statt einen
  // Gedankenstrich und ein dauerhaftes „Loading…“ zu zeigen.

  // Epic #2093 source-control copy is intentionally feature-local so the editor remains lazy.
  // Issue #2150: Workspace.tsx/WindowFrame.tsx changed but added no new
  // user-facing strings — check:ui-i18n flags any edit to a file that uses
  // useTranslate() regardless of the diff, so this file is touched to
  // satisfy that fail-closed gate with no new keys.

  // Issue #2245 (Epic #2238) — Atlassian-Connector-Oberflächen (Einrichtung, Sync, Freigaben).

  // The voice-dialogue composer motion update adds no user-facing copy; this
  // catalog touch records the required German-copy review for ChatWindow.tsx.
  // The SonarCloud cognitive-complexity refactor (S3776) reflows JSX in
  // ChatWindow.tsx, GatewaySetupDialog.tsx, UpdateWindow.tsx, EditorDiffSurface.tsx,
  // GitClientWindow.tsx, FigmaSnapshotWindow.tsx, QiRunCard.tsx, RunLauncher.tsx, and
  // HealthScanFindings.tsx without changing any user-facing copy; this catalog touch
  // records the required German-copy review.
  // Neue i18n-Schlüssel für das Quality-Widgets-Retrofit: AgentRunWidget, FilePreview,
  // FilesWidget, PdfCitationPreviewWindow, ReviewWidget, FigmaSnapshotWindow.

  // Abgeschlossene Fetch-/Pull- und Push-Ergebnisse. Satzfragmente: Sie werden als {status} in
  // "gitClientWindow.sync.operationStatus" eingesetzt. Ein fehlgeschlagenes Ergebnis wird zusätzlich
  // als Fehler dargestellt und angesagt — siehe git-client/sync-outcome.ts.

  // Zugängliche Namen der benannten <section>-Landmarks aus Welle #2721. Sie standen als
  // fest verdrahtetes Englisch auf den role="region"-Elementen, die diese Sections ersetzen;
  // ein Screenreader liest sie vor, also gehören sie wie jeder andere Nutzertext in den Katalog.
  "runtimeHubWidget.auditMetadataAria": "Laufzeit-Audit-Metadaten",
  "installBanner.regionAria": "Keiko installieren",
  "markdown.codeBlock.regionAria": "Codeblock: {language}",
  "markdown.codeBlock.languageText": "Text",
  "connectorPicker.sets.notReadyNotice":
    "{count} Knowledge Pod Sets sind nicht bereit für Antwort-Grounding und werden nicht aufgeführt.",
  // "abgerufen", nicht "indexiert": diese Zahl zählt die vom Crawler akzeptierten Seiten, nicht die
  // im Index gelandeten — dafür ist `manualPod.progress.index` zuständig (0.3.0-Audit).
  "manualPod.progress.crawl": "{accepted} Seiten abgerufen, {denied} Links übersprungen",
  "manualPod.progress.index": "{processed} von {total} Seiten indexiert",
  "manualPod.progress.gaps": "{failed} Seiten fehlgeschlagen, {skipped} Seiten übersprungen",
  "manualPod.progress.gapsTitle": "Was ausgelassen wurde",
  "manualPodRefresh.button": "Handbuch aktualisieren",
  "manualPodRefresh.confirm.body": "Dieses HTML-Handbuch neu crawlen und neu indexieren?",
  "manualPodRefresh.confirm.cancel": "Abbrechen",
  "manualPodRefresh.confirm.confirm": "Handbuch aktualisieren",
  "manualPodRefresh.progress.running": "Handbuch wird aktualisiert…",
  "manualPodRefresh.state.succeeded": "Handbuch aktualisiert",
  "manualPodRefresh.state.partial": "Handbuch mit Lücken aktualisiert; einige Seiten fehlen",
  "manualPodRefresh.state.failed":
    "Aktualisierung fehlgeschlagen; das vorherige Handbuch bleibt unverändert",
  // GovernedPullRequestCard's Description panel (preview -> approve -> apply, epic #3384 #3399).

  "attachment.notice.readFailed":
    "„{name}“ konnte nicht gelesen werden — die Datei wird übersprungen. Deine Nachricht wird ohne sie gesendet.",
  "attachment.notice.budgetExhausted":
    "„{name}“ wird nicht gesendet — das Anhang-Limit von {limit} war bereits durch frühere Dateien aufgebraucht.",
  "attachment.notice.countExceeded":
    "„{name}“ wird nicht gesendet — nur die ersten {max} Dokumente werden übernommen.",
  "attachment.notice.nonTextDocument":
    "Aus „{name}“ konnte kein Text extrahiert werden — deine Nachricht wird ohne Dokumenttext gesendet, und das Modell erhält die Datei selbst nicht.",
  "attachment.notice.noTextLayer":
    "„{name}“ enthält keinen lesbaren Text (etwa ein Scan oder ein Bild) — deine Nachricht wird ohne die Datei gesendet. Hänge das Bild als Bild an ein Modell an, das Bilder annimmt.",
  "attachment.notice.protectedDocument":
    "„{name}“ ist passwortgeschützt — deine Nachricht wird ohne die Datei gesendet. Entferne den Schutz und hänge sie erneut an.",
  "attachment.notice.imageUndeliverable":
    "„{name}“ wird nicht gesendet — das Modell erhält in dieser Unterhaltung keine Bildanhänge. Beschreibe stattdessen in deiner Nachricht, worauf es ankommt.",
  "settings.models.retrievalEmbeddingUnavailable":
    "Retrieval-Embedding: bestanden (Modellidentität in diesem Bericht nicht verfügbar)",
  "settings.models.retrievalEmbeddingIdentity": "Retrieval-Embedding-Modell: {modelId}{shape}",
  "settings.models.retrievalEmbeddingDimensions": " ({dimensions} Dimensionen)",
  "permControl.keikoMode": "Keiko-Modus",
  "permControl.zeroStandingRights": "Keine Dauerrechte · Keiko steuert",
  "permControl.legacyAccessMode": "Älterer Zugriffsmodus",
  "permControl.askEveryAction": "Jede Aktion nachfragen",
  "permControl.fullAccess": "Vollzugriff",
  "permControl.noteKeiko":
    "Standardmäßig keine Rechte. Im manuellen Modus genehmigen Sie; im autonomen Modus steuert Keiko nach Richtlinie.",
  "permControl.noteLegacyFull": "Älterer Modus: Der Agent handelt ohne Rückfrage.",
  "permControl.noteLegacyAsk": "Älterer Modus: Sie genehmigen jede privilegierte Aktion.",
} satisfies MessageCatalog;
